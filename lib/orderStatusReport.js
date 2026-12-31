/**
 * Data behind the dashboard's Order Status page. READ-ONLY: only Shopify queries, ClickPost
 * track calls, ERP invoice lookups and database finds. (Do not use GET /api/clickpost/track here: it writes to
 * order_statuses and can mark orders delivered in Shopify.)
 *
 * One snapshot per date range is built and cached, then every tab, search and page is served from it.
 * Rules: lib/orderStatusRules.js
 */

const { shopifyAdminFetch } = require('./shopify');
const { getServerCache, invalidateCache } = require('./cache');
const dgrpDb = require('./dgrpDb');
const { findInvoicesForOrders } = require('./ornaverseInvoice');
const { customerStatus, customerStage, isBeforeDispatch } = require('./customerOrderStatus');
const { courierStage, shopifyStage, shopifyLabel, ourStage, tabFor, compare, canSyncShopify } = require('./orderStatusRules');

const SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const MIN_REFRESH_MS = 60 * 1000; // Refresh within a minute of the last build returns the same snapshot
const DELIVERED_TTL_MS = 24 * 60 * 60 * 1000;
const NOT_FOUND_TTL_MS = 60 * 60 * 1000;
const CLICKPOST_GIVE_UP = 3; // failed calls in a row before a check stops asking ClickPost
const CLICKPOST_BATCH = 15; // ClickPost's own limit of AWBs per call
const CLICKPOST_PARALLEL = 4;
const DAY_OPTIONS = [30, 90, 180];

// Orders the ERP creates for store sales. Without an AWB they were handed over at the counter: nothing to check.
const ERP_SOURCE = '283870494721';

const orderNumberOf = (value) => String(value || '').replace(/^[#\s]+/, '').replace(/rvp$/i, '').trim();

// Forward ClickPost courier ids by name (same ids as routes/clickpost.js).
const REVERSE_CP_IDS = new Set([165, 28, 221, 172, 327, 713]);
const FORWARD_CP_IDS = [['sequel', 29], ['bluedart', 5], ['alservice', 197], ['bvc', 146], ['naplog', 763], ['radiant', 566]];
function forwardCpId(id, courierName, url) {
  const fromUrl = String(url || '').match(/[?&]cp_?id=(\d+)/i)?.[1];
  const known = [fromUrl, id].map(Number).find((n) => n > 0 && !REVERSE_CP_IDS.has(n));
  if (known) return known;
  const name = String(courierName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return FORWARD_CP_IDS.find(([key]) => name.includes(key))?.[1] || null;
}

const toIso = (value) => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};
/** ClickPost times are IST with no offset ("2026-12-21 13:09:37"). */
const istToIso = (value) => {
  const m = String(value || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  return toIso(m ? `${m[1]}T${m[2]}+05:30` : value);
};

async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// ---------------------------------------------------------------- Shopify

const ORDER_FIELDS = `
      id name createdAt processedAt cancelledAt sourceName tags displayFulfillmentStatus displayFinancialStatus
      fulfillments(first: 10) {
        status displayStatus createdAt updatedAt deliveredAt
        trackingInfo(first: 3) { number company url }
      }
      lineItems(first: 20) { nodes { title unfulfilledQuantity customAttributes { key value } } }`;
const ORDER_QUERY = `query OrderStatusOrder($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`;
const ORDERS_QUERY = `query OrderStatusReport($after: String, $q: String!) {
  orders(first: 100, after: $after, query: $q, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes { ${ORDER_FIELDS} }
  }
}`;

async function fetchOrders(days) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const orders = [];
  let after = null;
  do {
    const data = await shopifyAdminFetch(ORDERS_QUERY, { after, q: `created_at:>=${since}` }, { priority: 'background' });
    orders.push(...data.orders.nodes);
    after = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
  } while (after);
  return orders;
}

/** One entry per parcel (orders can ship from several places), or one entry when there is no AWB. */
function shipmentsOf(order, ourRow) {
  const live = order.fulfillments.filter((f) => f.status === 'SUCCESS');
  const byAwb = new Map();
  for (const f of live) {
    for (const t of f.trackingInfo || []) {
      const awb = String(t.number || '').trim();
      if (!awb) continue;
      const entry = byAwb.get(awb) || { awb, courierName: t.company || '', cpId: forwardCpId(null, t.company, t.url), fulfillments: [] };
      entry.fulfillments.push(f);
      byAwb.set(awb, entry);
    }
  }
  if (byAwb.size) return [...byAwb.values()];

  const ourAwb = ourRow && !ourRow.is_rvp && !ourRow.isReverse ? String(ourRow.clickpost_waybill || ourRow.waybill || '').trim() : '';
  return [{
    awb: ourAwb,
    courierName: ourAwb ? ourRow.courier_name || '' : '',
    cpId: ourAwb ? forwardCpId(ourRow.clickpost_courier_partner_id || ourRow.courier_partner_id, ourRow.courier_name) : null,
    fulfillments: live,
  }];
}

// ---------------------------------------------------------------- ClickPost

const trackCache = new Map(); // key -> { value, until }
const readTrack = (key) => {
  const hit = trackCache.get(key);
  if (!hit) return undefined;
  if (hit.until > Date.now()) return hit.value;
  trackCache.delete(key);
  return undefined;
};
function saveTrack(key, value) {
  // Only final answers are kept between snapshots; moving parcels are always asked again.
  const ttl = !value ? NOT_FOUND_TTL_MS : value.stage === 'delivered' ? DELIVERED_TTL_MS : 0;
  if (ttl) trackCache.set(key, { value, until: Date.now() + ttl });
}

/** Returns ClickPost's result map ({} when it does not know the shipment). Throws when it cannot be reached. */
async function track(params) {
  const qs = new URLSearchParams({
    username: process.env.CLICKPOST_USERNAME || '',
    key: process.env.CLICKPOST_API_KEY || process.env.CLICKPOST_KEY || '',
    ...params,
  });
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`https://api.clickpost.in/api/v2/track-order/?${qs}`, { signal: AbortSignal.timeout(10000) });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.meta?.success) return body.result || {};
      // An unknown order number is answered with 400 "Wrong Parameters: reference_number ...".
      if (res.status === 400 && /reference_number/i.test(body?.meta?.message || '')) return {};
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      // Never surface the URL: it carries the API key.
      if (attempt >= 3) throw new Error(`ClickPost request failed (${err.name})`);
      await new Promise((r) => setTimeout(r, attempt * 500));
    }
  }
}

function readCourier(hit) {
  if (hit?.additional?.is_rvp) return null; // return pickup, not the delivery
  const status = courierStage(hit?.latest_status);
  return status && {
    ...status,
    at: istToIso(hit.latest_status.timestamp || hit.latest_status.created_at),
    courierName: hit.additional?.courier_partner_name || '',
    live: { bucket: Number(hit.latest_status.clickpost_status_bucket), desc: hit.latest_status.clickpost_status_description || '' },
  };
}

/** False while the courier only has a booking, or it was cancelled. */
const hasMoved = (courier) => Boolean(courier) && !['booked', 'cancelled'].includes(courier.stage);

/**
 * Fills shipment.courier, and shipment.courierError when ClickPost could not be reached.
 * shipment.live is the answer the website's order page gets: it asks for the saved AWB, and for the plain
 * order number only when that AWB is unknown, so it does not find a parcel that was sent again.
 */
async function addCourierStatuses(shipments) {
  // When ClickPost is down, stop early instead of retrying for every order.
  let failures = 0;
  const ask = async (params) => {
    if (failures >= CLICKPOST_GIVE_UP) throw new Error('ClickPost is not responding');
    try {
      const result = await track(params);
      failures = 0;
      return result;
    } catch (err) {
      failures += 1;
      throw err;
    }
  };

  const groups = new Map(); // cpId -> awb -> shipments
  for (const s of shipments) {
    if (!s.awb || !s.cpId) continue;
    const cached = readTrack(`awb:${s.cpId}:${s.awb}`);
    if (cached !== undefined) { s.courier = cached; continue; }
    if (!groups.has(s.cpId)) groups.set(s.cpId, new Map());
    const awbs = groups.get(s.cpId);
    awbs.set(s.awb, [...(awbs.get(s.awb) || []), s]);
  }
  const batches = [];
  for (const [cpId, awbs] of groups) {
    const list = [...awbs];
    for (let i = 0; i < list.length; i += CLICKPOST_BATCH) batches.push({ cpId, list: list.slice(i, i + CLICKPOST_BATCH) });
  }
  await pool(batches, CLICKPOST_PARALLEL, async ({ cpId, list }) => {
    try {
      const result = await ask({ waybill: list.map(([awb]) => awb).join(','), cp_id: String(cpId) });
      for (const [awb, items] of list) {
        const courier = readCourier(result[awb]);
        saveTrack(`awb:${cpId}:${awb}`, courier);
        for (const s of items) s.courier = courier;
      }
    } catch {
      for (const [, items] of list) for (const s of items) s.courierError = true;
    }
  });

  // Ask by order number when there is no AWB, ClickPost does not know it, or that AWB was never picked up:
  // the parcel is often booked again with a new AWB that Shopify and our record do not have.
  // Only safe for single-parcel orders.
  for (const s of shipments) s.live = s.courier?.live || null;
  const byOrder = shipments.filter((s) => !hasMoved(s.courier) && !s.courierError && s.only && !s.order.cancelledAt);
  await pool(byOrder, CLICKPOST_PARALLEL, async (s) => {
    try {
      // ClickPost holds some orders as "4489" and others as "#4489".
      for (const ref of [s.orderNumber, `#${s.orderNumber}`]) {
        const key = `ref:${ref}`;
        let found = readTrack(key);
        if (found === undefined) {
          found = readCourier(Object.values(await ask({ reference_number: ref }))[0]);
          saveTrack(key, found);
        }
        if (ref === s.orderNumber) s.live = s.live || found?.live || null;
        if (hasMoved(found)) {
          s.resent = Boolean(s.courier); // an earlier booking was never picked up
          s.courier = found;
          return;
        }
        s.courier = s.courier || found;
      }
    } catch {
      s.courierError = true;
    }
  });
}

// ---------------------------------------------------------------- our database

/** order number -> the order_statuses row the website and app use. Same lookup as routes/customer.js GET /orders. */
async function fetchOurRows(db, orders) {
  const numbers = orders.map((o) => orderNumberOf(o.name));
  const hashed = numbers.map((n) => `#${n}`);
  const returns = numbers.map((n) => `${n}RVP`);
  const workflows = await db.collection('order_workflows').find(
    { $or: [{ orderNumber: { $in: [...numbers, ...hashed] } }, { orderId: { $in: orders.map((o) => Number(o.id.split('/').pop())) } }] },
    { projection: { orderNumber: 1, documentNo: 1 } }
  ).toArray();
  const numberOfDocument = new Map();
  for (const w of workflows) if (w.documentNo && w.orderNumber) numberOfDocument.set(w.documentNo, orderNumberOf(w.orderNumber));

  const rows = await db.collection('order_statuses').find(
    {
      $or: [
        { orderNumber: { $in: [...numbers, ...returns] } },
        { documentNo: { $in: [...hashed, ...numbers, ...numberOfDocument.keys()] } },
        { reference_number: { $in: returns } },
      ],
    },
    {
      projection: {
        orderNumber: 1, documentNo: 1, documentDate: 1, awb: 1, clickpost_latest_status: 1, status: 1, reason_status_description: 1, updatedAt: 1, is_rvp: 1, isReverse: 1,
        waybill: 1, clickpost_waybill: 1, courier_name: 1, courier_partner_id: 1, clickpost_courier_partner_id: 1,
        clickpost_status_bucket: 1, clickpost_status_description: 1,
      },
    }
  ).toArray();
  const byNumber = new Map();
  for (const row of rows) {
    const number = orderNumberOf(numberOfDocument.get(row.documentNo) || row.orderNumber || row.documentNo);
    if (!byNumber.has(number) || row.clickpost_status_bucket != null || row.is_rvp) byNumber.set(number, row);
  }
  return byNumber;
}

/** order name -> { status } for Lock & Key plans. */
async function fetchPlans(orderNames) {
  if (!dgrpDb.getPool()) return new Map();
  const plans = await dgrpDb.findPlansByOrderRefs({ orderNames, excludeCancelled: true });
  return new Map(plans.map((p) => [p.shopify_order_name, { status: p.financials?.status }]));
}

/** Posted ERP invoices by Shopify order id. Asked again when the ERP does not answer the first time. */
async function fetchInvoices(orderIds) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await findInvoicesForOrders(orderIds);
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
}

// ---------------------------------------------------------------- snapshot

async function buildSnapshot(db, days, log) {
  const orders = await fetchOrders(days);
  const failed = [];
  const orFail = (name, promise) => promise.catch((err) => {
    log?.error(`[Order Status] ${name}: ${err.message}`);
    failed.push(name);
    return new Map();
  });
  const [ourRows, plans] = await Promise.all([
    orFail('our database', db ? fetchOurRows(db, orders) : Promise.reject(new Error('not connected'))),
    orFail('Lock & Key plans', fetchPlans(orders.map((o) => o.name))),
  ]);

  let storeSales = 0;
  const shipments = [];
  const parcelsByOrder = new Map(); // order number -> its shipments
  const parcelsOf = (order, ourRow) => {
    const orderNumber = orderNumberOf(order.name);
    const parcels = shipmentsOf(order, ourRow).map((s, i, all) => ({ ...s, order, orderNumber, ourRow, only: all.length === 1, courier: null }));
    parcelsByOrder.set(orderNumber, parcels);
    return parcels;
  };
  for (const order of orders) {
    const list = parcelsOf(order, ourRows.get(orderNumberOf(order.name)) || null);
    if (order.sourceName === ERP_SOURCE && !list[0].awb) { storeSales++; continue; }
    if (order.cancelledAt && !list[0].awb) continue;
    shipments.push(...list);
  }
  // As on the website, an ERP invoice moves an order to Invoice or Dispatch. Only asked where it can matter.
  const needsInvoice = (order, ourRow) => isBeforeDispatch(customerStatus(order, ourRow));
  const invoiceIds = shipments.filter((s) => needsInvoice(s.order, s.ourRow)).map((s) => s.order.id);
  const [invoices] = await Promise.all([
    orFail('ERP invoices', fetchInvoices(invoiceIds)),
    addCourierStatuses(shipments),
  ]);

  const rowOf = (s) => {
    const { order, ourRow, courier } = s;
    const fulfillment = s.fulfillments.find((f) => f.displayStatus === 'DELIVERED') || s.fulfillments[0] || null;
    const stage = shopifyStage(fulfillment);
    const shopify = {
      ...stage,
      label: shopifyLabel(stage, order.displayFulfillmentStatus),
      partial: order.displayFulfillmentStatus === 'PARTIALLY_FULFILLED',
      at: toIso(fulfillment?.deliveredAt || fulfillment?.updatedAt || fulfillment?.createdAt),
    };
    // Our record holds one parcel per order, so with several parcels it only speaks for its own AWB.
    const ourAwb = String(ourRow?.clickpost_waybill || ourRow?.waybill || '').trim();
    const ownRow = s.only || ourAwb === s.awb;
    const ours = ownRow ? ourStage(ourRow) : null;
    const invoice = invoices.get(order.id.split('/').pop()) || null;
    // What customers see. My Orders uses our saved record; the order page also asks the courier about the saved AWB.
    const myOrders = failed.includes('our database') ? null : customerStatus(order, ourRow, { invoice });
    const orderPage = myOrders && s.live && (!ourAwb || ourAwb === s.awb) ? customerStatus(order, ourRow, { live: s.live, invoice }) : myOrders;
    const plan = plans.get(order.name) || null;

    const tab = tabFor({
      courier, shopify, ours, plan, hasAwb: Boolean(s.awb),
      fullyFulfilled: order.displayFulfillmentStatus === 'FULFILLED',
    });
    if (!tab) return null;

    // Lock & Key plans live in their own database; losing it only affects Lock & Key orders.
    const isLockAndKey = Boolean(plan) || order.tags.some((t) => /dgrp|lock & key/i.test(t));
    // The ERP is only asked about orders not dispatched on the website, so losing it only affects those.
    const affects = { 'Lock & Key plans': isLockAndKey, 'ERP invoices': needsInvoice(order, ourRow) };
    const unreachable = failed.filter((name) => affects[name] ?? true);
    if (s.courierError) unreachable.unshift('ClickPost');

    const checked = compare({
      courier, shopify, website: myOrders && ownRow ? customerStage(myOrders) : null,
      plan, hasAwb: Boolean(s.awb), cancelledAt: order.cancelledAt, unreachable,
    });
    const openItems = order.lineItems.nodes.filter((l) => l.unfulfilledQuantity > 0).map((l) => l.title);
    const syncable = canSyncShopify({
      couriers: parcelsByOrder.get(s.orderNumber).map((p) => p.courier),
      shopify, fullyFulfilled: order.displayFulfillmentStatus === 'FULFILLED', cancelledAt: order.cancelledAt, result: checked.result,
    });

    return {
      id: `${s.orderNumber}-${s.awb || 'none'}`,
      orderNumber: s.orderNumber,
      shopifyId: order.id.split('/').pop(),
      createdAt: order.createdAt,
      awb: s.awb,
      awbReplaced: Boolean(s.resent && s.awb), // the saved AWB was never picked up; the status is from a newer parcel
      courierName: s.courierName || courier?.courierName || '',
      tab,
      lockAndKey: isLockAndKey,
      courier: courier && { label: courier.label, at: courier.at },
      shopify: {
        label: order.cancelledAt ? 'Cancelled' : shopify.label,
        at: order.cancelledAt || shopify.at,
        // Lines still open on a partially fulfilled order
        open: !order.cancelledAt && order.displayFulfillmentStatus === 'PARTIALLY_FULFILLED' ? openItems : [],
      },
      // Set when "Sync to Shopify" can be used: the items it will fulfil, and the AWB that was delivered.
      // ClickPost does not tell the AWB of a parcel found by order number, so that one stays empty.
      sync: syncable ? { items: openItems, awb: s.only && !s.resent ? s.awb : '' } : null,
      website: myOrders && { label: myOrders, at: toIso(ourRow?.updatedAt), orderPage: orderPage === myOrders ? '' : orderPage },
      updatedAt: [courier?.at, order.cancelledAt || shopify.at, ourRow?.updatedAt].filter(Boolean).map(toIso).sort().pop() || null,
      ...checked,
    };
  };
  const rows = shipments.map(rowOf).filter(Boolean);

  /** Reads one order again from Shopify and Mongo after a sync and replaces its rows, so the page need not check every order. */
  const refreshOrder = async (orderNumber) => {
    const before = parcelsByOrder.get(orderNumber);
    const { order } = await shopifyAdminFetch(ORDER_QUERY, { id: before[0].order.id });
    let latestOurRow = before[0].ourRow;
    if (db) {
      try {
        const refreshedMap = await fetchOurRows(db, [order]);
        latestOurRow = refreshedMap.get(orderNumber) || latestOurRow;
      } catch (_) {}
    }
    const fresh = parcelsOf(order, latestOurRow);
    for (const s of fresh) {
      const same = before.find((p) => p.awb === s.awb);
      Object.assign(s, { courier: (same || before[0]).courier, live: (same || before[0]).live, resent: Boolean(same?.resent) });
    }
    const first = rows.findIndex((r) => r.orderNumber === orderNumber);
    const count = rows.filter((r) => r.orderNumber === orderNumber).length;
    rows.splice(first, count, ...fresh.map(rowOf).filter(Boolean));
  };

  if (shipments.some((s) => s.courierError)) failed.push('ClickPost');
  return { checkedAt: new Date().toISOString(), rows, storeSales, unreachable: failed, refreshOrder };
}

const lastBuilt = new Map(); // days -> time
const incomplete = new Set(); // days whose snapshot is missing ClickPost, our database or the ERP

/** The next page load checks everything again. */
const dropSnapshot = (days) => invalidateCache(`order-status-report:${days}`);

async function getSnapshot(db, days, { force = false, log } = {}) {
  const key = `order-status-report:${days}`;
  // A snapshot with a source missing is rebuilt after a minute, not kept for the full ten.
  if ((force || incomplete.has(days)) && Date.now() - (lastBuilt.get(days) || Date.now()) > MIN_REFRESH_MS) {
    invalidateCache(key);
    lastBuilt.delete(days);
  }
  return getServerCache(key, async () => {
    const snapshot = await buildSnapshot(db, days, log);
    lastBuilt.set(days, Date.now());
    if (snapshot.unreachable.some((name) => name !== 'Lock & Key plans')) incomplete.add(days);
    else incomplete.delete(days);
    return snapshot;
  }, { ttlMs: SNAPSHOT_TTL_MS });
}

/** Counts, filter and page of a snapshot. Counts follow the search, so a search shows which tab the order is in. */
function pageOf(snapshot, { tab = 'dispatch', result = '', search = '', page = 1, limit = 25 } = {}) {
  const term = String(search).replace(/[#\s]/g, '').toLowerCase();
  const found = term
    ? snapshot.rows.filter((r) => r.orderNumber.includes(term) || r.awb.toLowerCase().includes(term))
    : snapshot.rows;
  const counts = {};
  for (const id of ['dispatch', 'ofd', 'delivered']) {
    const inTab = found.filter((r) => r.tab === id);
    counts[id] = {
      total: inTab.length,
      mismatch: inTab.filter((r) => r.result === 'mismatch').length,
      needsUpdate: inTab.filter((r) => r.result === 'needs_update').length,
      notChecked: inTab.filter((r) => r.result === 'not_checked').length,
    };
  }
  const list = found.filter((r) => r.tab === tab && (!result || r.result === result));
  const pages = Math.max(1, Math.ceil(list.length / limit));
  const current = Math.min(page, pages);
  return { counts, total: list.length, page: current, pages, limit, rows: list.slice((current - 1) * limit, current * limit) };
}

module.exports = { DAY_OPTIONS, getSnapshot, dropSnapshot, pageOf, shipmentsOf, addCourierStatuses, forwardCpId, istToIso };
