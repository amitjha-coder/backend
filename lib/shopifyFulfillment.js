/**
 * Shopify fulfilment sync for ClickPost "Delivered".
 *
 * When ClickPost reports a forward shipment as Delivered:
 *   1. every open fulfillment order of the Shopify order is fulfilled
 *      (with the ClickPost waybill as tracking, customer NOT notified), so the
 *      order shows "Fulfilled" in Shopify;
 *   2. a DELIVERED fulfillment event is added, so the fulfilment shows "Delivered".
 *
 * Safe to call repeatedly: already-fulfilled orders only get the DELIVERED event,
 * and fulfilments that are already Delivered are left alone.
 *
 * Needs the Admin API token to have write_merchant_managed_fulfillment_orders
 * (and write_third_party_fulfillment_orders if a fulfilment app holds the stock),
 * plus write_fulfillments / read_orders.
 *
 * Turn off with SHOPIFY_SYNC_DELIVERED=false.
 */

const { shopifyAdminFetch } = require('./shopify');

const FULFILLABLE_STATUSES = new Set(['OPEN', 'IN_PROGRESS']);
const inFlight = new Set();

function isSyncEnabled() {
  return String(process.env.SHOPIFY_SYNC_DELIVERED ?? 'true').trim().toLowerCase() !== 'false';
}

/** "#3321" / "3321" → "3321"; anything that isn't a plain Shopify order number → null. */
function toShopifyOrderNumber(value) {
  const s = String(value || '').replace(/^[#\s]+/, '').trim();
  return /^\d+$/.test(s) ? s : null;
}

function userErrorText(errors) {
  return (errors || []).map((e) => e?.message).filter(Boolean).join('; ');
}

async function findOrder(orderNumber) {
  const data = await shopifyAdminFetch(
    `query DeliveredSyncFindOrder($q: String!) {
      orders(first: 5, query: $q) {
        nodes {
          id
          name
          cancelledAt
          displayFulfillmentStatus
          fulfillments(first: 20) {
            id
            status
            displayStatus
            trackingInfo(first: 5) { number }
          }
          fulfillmentOrders(first: 20) {
            nodes {
              id
              status
              assignedLocation {
                location { id }
              }
              supportedActions { action }
            }
          }
        }
      }
    }`,
    { q: `name:${orderNumber}` },
    { priority: 'background' }
  );
  const nodes = data?.orders?.nodes || [];
  // Search is fuzzy; only accept the exact order.
  return nodes.find((o) => String(o.name || '').replace(/^#/, '') === orderNumber) || null;
}

/**
 * fulfillmentCreate replaced fulfillmentCreateV2 in newer Admin API versions.
 * Try the new mutation first and fall back to V2 if this API version doesn't have it.
 */
async function createFulfillment(fulfillmentOrderIds, tracking) {
  const fulfillment = {
    lineItemsByFulfillmentOrder: fulfillmentOrderIds.map((id) => ({ fulfillmentOrderId: id })),
    notifyCustomer: false,
  };
  if (tracking.number) {
    fulfillment.trackingInfo = {
      number: tracking.number,
      ...(tracking.company ? { company: tracking.company } : {}),
      ...(tracking.url ? { url: tracking.url } : {}),
    };
  }

  try {
    const data = await shopifyAdminFetch(
      `mutation DeliveredSyncFulfillmentCreate($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment { id status }
          userErrors { field message }
        }
      }`,
      { fulfillment },
      { priority: 'background' }
    );
    const res = data?.fulfillmentCreate;
    if (res?.userErrors?.length) throw new Error(userErrorText(res.userErrors));
    return res?.fulfillment || null;
  } catch (err) {
    const msg = String(err?.message || '');
    const missingMutation = /fulfillmentCreate|FulfillmentInput|doesn't exist|undefinedField|Field .* doesn't exist/i.test(msg)
      && !/fulfillment order|line item|quantity|access denied/i.test(msg);
    if (!missingMutation) throw err;
  }

  const data = await shopifyAdminFetch(
    `mutation DeliveredSyncFulfillmentCreateV2($fulfillment: FulfillmentV2Input!) {
      fulfillmentCreateV2(fulfillment: $fulfillment) {
        fulfillment { id status }
        userErrors { field message }
      }
    }`,
    { fulfillment },
    { priority: 'background' }
  );
  const res = data?.fulfillmentCreateV2;
  if (res?.userErrors?.length) throw new Error(userErrorText(res.userErrors));
  return res?.fulfillment || null;
}

async function addDeliveredEvent(fulfillmentId, happenedAt) {
  const data = await shopifyAdminFetch(
    `mutation DeliveredSyncEvent($fulfillmentEvent: FulfillmentEventInput!) {
      fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) {
        fulfillmentEvent { id status }
        userErrors { field message }
      }
    }`,
    {
      fulfillmentEvent: {
        fulfillmentId,
        status: 'DELIVERED',
        ...(happenedAt ? { happenedAt } : {}),
      },
    },
    { priority: 'background' }
  );
  const res = data?.fulfillmentEventCreate;
  if (res?.userErrors?.length) throw new Error(userErrorText(res.userErrors));
  return res?.fulfillmentEvent || null;
}

/** ClickPost sends IST timestamps with no offset ("2026-12-28 18:08:39"). */
function parseDeliveredAt(value) {
  if (!value) return new Date().toISOString();
  const s = String(value).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  const d = new Date(m ? `${m[1]}T${m[2]}+05:30` : s);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

/**
 * Marks the Shopify order fulfilled + delivered.
 * @returns {Promise<{ok: boolean, skipped?: string, orderId?: string, created?: string|null, delivered?: string[]}>}
 */
async function markShopifyOrderDelivered({ orderNumber, waybill, courierName, trackingUrl, deliveredAt } = {}) {
  if (!isSyncEnabled()) return { ok: false, skipped: 'disabled (SHOPIFY_SYNC_DELIVERED=false)' };

  const number = toShopifyOrderNumber(orderNumber);
  if (!number) return { ok: false, skipped: `not a Shopify order number: ${orderNumber}` };
  if (inFlight.has(number)) return { ok: false, skipped: 'already syncing' };
  inFlight.add(number);

  try {
    const order = await findOrder(number);
    if (!order) return { ok: false, skipped: `order #${number} not found in Shopify` };
    if (order.cancelledAt) return { ok: false, skipped: `order #${number} is cancelled in Shopify`, orderId: order.id };

    const happenedAt = parseDeliveredAt(deliveredAt);

    // 1. Fulfil whatever is still open, grouped by assigned location
    //    (Shopify rejects a single fulfillmentCreate spanning multiple locations).
    const openFulfillmentOrders = (order.fulfillmentOrders?.nodes || [])
      .filter((fo) => FULFILLABLE_STATUSES.has(fo.status))
      .filter((fo) => (fo.supportedActions || []).some((a) => a.action === 'CREATE_FULFILLMENT'));

    const byLocation = new Map();
    for (const fo of openFulfillmentOrders) {
      const locKey = fo.assignedLocation?.location?.id || fo.id;
      if (!byLocation.has(locKey)) byLocation.set(locKey, []);
      byLocation.get(locKey).push(fo.id);
    }

    const createdFulfillments = [];
    for (const foIds of byLocation.values()) {
      const createdOne = await createFulfillment(foIds, {
        number: waybill ? String(waybill) : '',
        company: courierName || '',
        url: trackingUrl || '',
      });
      if (createdOne?.id) createdFulfillments.push(createdOne);
    }
    const created = createdFulfillments[0] || null;

    // 2. Mark fulfilments delivered: include any existing successful fulfilment(s)
    //    (matching this waybill, or all successful ones) AND every fulfilment just created
    //    (including multi-location orders where jewelry + Insurance live at different locations).
    const existing = (order.fulfillments || []).filter((f) => f.status === 'SUCCESS');
    const byWaybill = waybill
      ? existing.filter((f) => (f.trackingInfo || []).some((t) => String(t.number || '') === String(waybill)))
      : [];
    const existingTargets = byWaybill.length ? byWaybill : existing;

    const targetMap = new Map();
    for (const f of existingTargets) {
      targetMap.set(f.id, f);
    }
    for (const c of createdFulfillments) {
      if (!targetMap.has(c.id)) {
        targetMap.set(c.id, { id: c.id, displayStatus: null });
      }
    }
    const targets = Array.from(targetMap.values());

    const delivered = [];
    for (const f of targets) {
      if (f.displayStatus === 'DELIVERED') continue;
      await addDeliveredEvent(f.id, happenedAt);
      delivered.push(f.id);
    }

    if (!createdFulfillments.length && !targets.length) {
      return { ok: false, skipped: `order #${number} has nothing to fulfil and no fulfilment to mark delivered`, orderId: order.id };
    }
    return {
      ok: true,
      orderId: order.id,
      created: created?.id || null,
      createdAll: createdFulfillments.map((c) => c.id),
      delivered,
    };
  } finally {
    inFlight.delete(number);
  }
}

module.exports = { markShopifyOrderDelivered, toShopifyOrderNumber, isSyncEnabled };
