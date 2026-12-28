/**
 * Sync ClickPost "Delivered" -> Shopify (fulfilled + delivered) and MongoDB order_statuses.
 *
 * Preview (default, writes nothing except the plan file):
 *   node scripts/sync-clickpost-delivered.js --plan <plan.json>
 *
 * Apply (only the "ready" orders in an already reviewed plan, each re-checked live first):
 *   node scripts/sync-clickpost-delivered.js --plan <plan.json> --apply [--only 4200,4201]
 *
 * An order is "ready" only when ClickPost's status bucket is 6 (Delivered) on a forward shipment.
 * Cancelled, refunded, returned and split orders are never applied; they are listed for review.
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { MongoClient } = require('mongodb');
const { shopifyAdminFetch } = require('../lib/shopify');
const { markShopifyOrderDelivered } = require('../lib/shopifyFulfillment');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
};
const APPLY = process.argv.includes('--apply');
const PLAN = arg('--plan');
const ONLY = arg('--only')?.split(',').map((s) => s.trim());

const DELIVERED = 6;
const CP = { sequel: 29, bluedart: 5, sequelReverse: 165 };
const OPEN = new Set(['OPEN', 'IN_PROGRESS', 'SCHEDULED', 'ON_HOLD']);
const isInsurance = (title) => /insurance/i.test(title || '');

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const n = i++;
      out[n] = await fn(items[n]);
    }
  }));
  return out;
}

/** Returns the tracking object, or null when ClickPost has none. Throws on network errors. */
async function clickpost(params) {
  const qs = new URLSearchParams({
    username: process.env.CLICKPOST_USERNAME,
    key: process.env.CLICKPOST_API_KEY || process.env.CLICKPOST_KEY,
    ...params,
  });
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`https://api.clickpost.in/api/v2/track-order/?${qs}`, { signal: AbortSignal.timeout(15000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const hit = json?.result && Object.values(json.result)[0];
      return hit?.latest_status ? hit : null;
    } catch (err) {
      // Never surface the URL: it carries the API key.
      if (attempt >= 3) throw new Error(`ClickPost request failed (${err.name}: ${String(err.message).slice(0, 40)})`);
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
}

function cpIdFromUrl(url) {
  const m = String(url || '').match(/[?&]cp_?id=(\d+)/i);
  return m ? Number(m[1]) : null;
}

async function trackOrder(number, rows, order) {
  const shipments = new Map();
  const add = (waybill, company, cpId) => {
    const key = String(waybill || '').trim();
    if (!key) return;
    const s = shipments.get(key) || { company: '', cpIds: [] };
    s.company = s.company || company || '';
    if (cpId) s.cpIds.push(Number(cpId));
    shipments.set(key, s);
  };
  for (const f of order.fulfillments || []) {
    if (f.status !== 'SUCCESS') continue;
    for (const t of f.trackingInfo || []) add(t.number, t.company, cpIdFromUrl(t.url));
  }
  for (const r of rows) {
    add(r.clickpost_waybill || r.waybill, r.courier_name, r.clickpost_courier_partner_id || r.courier_partner_id);
  }

  const results = [];
  for (const [waybill, s] of shipments) {
    const byName = /blue\s*dart/i.test(s.company) ? CP.bluedart : /sequel/i.test(s.company) ? CP.sequel : null;
    // 165 is the reverse-pickup account, so never use it for a delivery.
    const ids = [...new Set([...s.cpIds, byName].filter((id) => id && id !== CP.sequelReverse))];
    for (const cpId of ids) {
      const hit = await clickpost({ waybill, cp_id: String(cpId) });
      if (hit) {
        results.push({ waybill, cpId, courier: s.company, hit });
        break;
      }
    }
  }
  if (!results.length) {
    const hit = await clickpost({ reference_number: number });
    if (hit) {
      results.push({
        waybill: hit.waybill || hit.additional?.waybill || '',
        cpId: hit.additional?.courier_partner_id || null,
        courier: hit.additional?.courier_partner_name || rows[0]?.courier_name || '',
        hit,
      });
    }
  }
  return results;
}

/** ClickPost timestamps are IST with no offset ("2026-12-21 13:09:37"). */
function istToIso(ts) {
  const m = String(ts || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  const d = new Date(m ? `${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}+05:30` : ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function fetchShopifyOrders(numbers) {
  const batches = [];
  for (let i = 0; i < numbers.length; i += 10) batches.push(numbers.slice(i, i + 10));
  const found = new Map();
  await pool(batches, 3, async (batch) => {
    const data = await shopifyAdminFetch(
      `query DeliveredSyncPreview($q: String!) {
        orders(first: 20, query: $q) {
          nodes {
            name cancelledAt displayFinancialStatus displayFulfillmentStatus returnStatus
            fulfillments(first: 5) { status displayStatus trackingInfo(first: 2) { number company url } }
            fulfillmentOrders(first: 4) {
              nodes { status supportedActions { action } lineItems(first: 8) { nodes { remainingQuantity lineItem { title } } } }
            }
          }
        }
      }`,
      { q: batch.map((n) => `name:${n}`).join(' OR ') }
    );
    for (const o of data.orders.nodes) {
      const n = o.name.replace(/^#/, '');
      if (batch.includes(n)) found.set(n, o);
    }
  });
  return found;
}

/** Decides what to do with one order. action: ready | db_only | review | not_delivered | done */
function decide(order, rows, tracks) {
  const live = order.fulfillments.filter((f) => f.status === 'SUCCESS');
  const openLines = order.fulfillmentOrders.nodes
    .filter((fo) => OPEN.has(fo.status))
    .flatMap((fo) => fo.lineItems.nodes.flatMap((l) => Array(l.remainingQuantity).fill(l.lineItem.title)));
  const openGoods = openLines.filter((t) => !isInsurance(t));
  const base = { shopify: order.displayFulfillmentStatus, shipment: live.map((f) => f.displayStatus).join(',') || 'none', openItems: openLines };

  if (!tracks.length) return { action: 'not_delivered', reason: 'not found in ClickPost', ...base };
  const states = tracks.map((t) => `${t.hit.latest_status.clickpost_status_bucket} ${t.hit.latest_status.clickpost_status_description}`);
  const deliveredTracks = tracks.filter((t) => Number(t.hit.latest_status.clickpost_status_bucket) === DELIVERED);
  if (!deliveredTracks.length) return { action: 'not_delivered', reason: `ClickPost: ${states.join(', ')}`, ...base };

  const t = deliveredTracks[0];
  const deliveredAt = istToIso(t.hit.latest_status.timestamp);
  const info = {
    ...base, waybill: String(t.waybill || ''), cpId: t.cpId, courier: t.courier, deliveredAt,
    latest: t.hit.latest_status,
  };
  const review = (reason) => ({ action: 'review', reason, ...info });

  if (tracks.some((x) => x.hit.additional?.is_rvp)) return review('reverse pickup shipment');
  if (order.cancelledAt) return review('cancelled in Shopify');
  if (/REFUNDED|VOIDED/.test(order.displayFinancialStatus || '')) return review(`payment ${order.displayFinancialStatus}`);
  if (order.returnStatus && order.returnStatus !== 'NO_RETURN') return review(`return status ${order.returnStatus}`);
  if (rows.some((r) => r.is_rvp || r.isReverse || r.reverse_waybill)) return review('has a reverse pickup in our records');
  if (rows.some((r) => /cancel/i.test(`${r.status} ${r.reason_status_description}`))) return review('marked cancelled in our records');
  if (deliveredTracks.length !== tracks.length) return review(`split shipment: ${states.join(', ')}`);
  if (!deliveredAt || new Date(deliveredAt) > new Date()) return review('no usable delivery time from ClickPost');
  if (live.length && openGoods.length) return review(`other items not shipped yet: ${openGoods.join('; ')}`);
  if (!live.length && openGoods.length > 1) return review(`${openGoods.length} items, none fulfilled yet; confirm all were in this parcel`);
  if (order.fulfillmentOrders.nodes.some((fo) => fo.status === 'ON_HOLD' || fo.status === 'SCHEDULED')) return review('fulfilment on hold or scheduled');
  if (!live.length && !openLines.length) return review('nothing to fulfil in Shopify');

  const shopifyDone = live.length > 0 && live.every((f) => f.displayStatus === 'DELIVERED') && !openLines.length;
  const dbDone = rows.length > 0 && rows.every((r) => Number(r.clickpost_status_bucket) === DELIVERED && r.status === 'Delivered');
  if (shopifyDone && dbDone) return { action: 'done', reason: 'already delivered everywhere', ...info };
  if (shopifyDone) return { action: 'db_only', reason: 'Shopify already delivered; our record is behind', ...info };
  return { action: 'ready', reason: 'mark delivered', ...info };
}

async function evaluate(col, numbers) {
  const rowsBy = new Map(numbers.map((n) => [n, []]));
  for (const r of await col.find({ orderNumber: { $in: numbers } }).toArray()) rowsBy.get(r.orderNumber).push(r);
  const orders = await fetchShopifyOrders(numbers);
  return pool(numbers, 8, async (number) => {
    const order = orders.get(number);
    const rows = rowsBy.get(number);
    const ours = rows.map((r) => r.status).join(',');
    if (!order) return { number, ours, action: 'review', reason: 'not found in Shopify' };
    try {
      return { number, ours, ...decide(order, rows, await trackOrder(number, rows, order)) };
    } catch (err) {
      return { number, ours, action: 'error', reason: err.message };
    }
  });
}

async function applyOne(col, item) {
  const sync = { waybill: item.waybill, at: new Date(), source: 'sync-clickpost-delivered' };
  if (item.action === 'ready') {
    const result = await markShopifyOrderDelivered({
      orderNumber: item.number,
      waybill: item.waybill,
      courierName: item.courier,
      trackingUrl: item.waybill
        ? `https://lucirajewelry.clickpost.in/en?waybill=${encodeURIComponent(item.waybill)}&source=dashboard${item.cpId ? `&cp_id=${item.cpId}` : ''}`
        : '',
      deliveredAt: item.deliveredAt,
    });
    if (!result.ok) throw new Error(result.skipped || 'Shopify did not accept the update');
    Object.assign(sync, result);
  } else {
    Object.assign(sync, { ok: true, skipped: 'already delivered in Shopify' });
  }
  await col.updateMany({ orderNumber: item.number }, {
    $set: {
      status: 'Delivered',
      reason_status_description: item.latest.remark || 'Shipment successfully delivered',
      clickpost_latest_status: item.latest,
      clickpost_status_bucket: DELIVERED,
      clickpost_status_description: 'Delivered',
      ...(item.waybill ? { waybill: item.waybill, clickpost_waybill: item.waybill } : {}),
      ...(item.cpId ? { courier_partner_id: item.cpId, clickpost_courier_partner_id: item.cpId } : {}),
      shopify_delivered_sync: sync,
      updatedAt: new Date(),
    },
  });
}

async function main() {
  if (!PLAN) throw new Error('--plan <file> is required');
  const client = await new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 }).connect();
  try {
    const col = client.db('shopify-app').collection('order_statuses');

    if (!APPLY) {
      const numbers = (await col.distinct('orderNumber', { orderNumber: /^\d+$/ }))
        .filter((n) => !ONLY || ONLY.includes(n));
      const items = await evaluate(col, numbers);
      items.sort((a, b) => a.number - b.number);
      fs.writeFileSync(PLAN, JSON.stringify({ createdAt: new Date(), items }, null, 2));
      const counts = {};
      for (const i of items) counts[i.action] = (counts[i.action] || 0) + 1;
      console.log('PREVIEW ONLY - nothing written to Shopify or MongoDB');
      console.log('checked', items.length, JSON.stringify(counts));
      return;
    }

    const approved = JSON.parse(fs.readFileSync(PLAN, 'utf8')).items
      .filter((i) => (i.action === 'ready' || i.action === 'db_only') && (!ONLY || ONLY.includes(i.number)));
    const fresh = await evaluate(col, approved.map((i) => i.number));
    let ok = 0;
    await pool(fresh, 4, async (item) => {
      const was = approved.find((a) => a.number === item.number);
      // Apply only what was reviewed: same action and same parcel.
      if (item.action !== was.action || item.waybill !== was.waybill) {
        console.log(`SKIP #${item.number}: changed since preview (${was.action} -> ${item.action}: ${item.reason})`);
        return;
      }
      try {
        await applyOne(col, item);
        ok++;
        console.log(`OK   #${item.number}`);
      } catch (err) {
        console.log(`FAIL #${item.number}: ${err.message}`);
      }
    });
    console.log(`Applied ${ok} of ${approved.length}`);
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Sync failed:', String(err.message).replace(/\/\/[^@\s]*@/g, '//***@'));
    process.exitCode = 1;
  });
}

module.exports = { decide, istToIso, cpIdFromUrl };
