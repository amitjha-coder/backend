/**
 * GET /api/order-status/admin — dashboard "Order Status" page. Read-only.
 * POST /api/order-status/admin/sync — "Sync to Shopify" button. WRITES to Shopify: marks one delivered order
 *   Fulfilled + Delivered (lib/shopifyFulfillment.js, also used by the ClickPost webhook). Body: { id, days }
 * Compares Shopify, ClickPost and our own order_statuses (rules: lib/orderStatusRules.js).
 *
 * Query: tab=dispatch|ofd|delivered, result=match|in_progress|needs_update|mismatch|not_checked, search, page, limit (max 100), days=30|90|180, force=1
 */
const { requireDashboardRole } = require('../lib/adminAuth');
const { RULES_TEXT } = require('../lib/orderStatusRules');
const { DAY_OPTIONS, getSnapshot, dropSnapshot, pageOf } = require('../lib/orderStatusReport');
const { markShopifyOrderDelivered } = require('../lib/shopifyFulfillment');
const { syncDeliveredOrderToMongo } = require('../lib/clickpostDeliveredScheduler');

const rangeOf = (days) => (DAY_OPTIONS.includes(Number(days)) ? Number(days) : 90);

const TABS = ['dispatch', 'ofd', 'delivered'];
const RESULTS = ['match', 'in_progress', 'needs_update', 'mismatch', 'not_checked'];

module.exports = async function (fastify) {
  // Same roles as the dashboard's Orders and Lock & Key pages.
  fastify.addHook('onRequest', requireDashboardRole(['admin', 'cro']));

  fastify.get('/admin', async (request, reply) => {
    const { tab, result, search, page, limit, days, force } = request.query;
    const range = rangeOf(days);
    let snapshot;
    try {
      snapshot = await getSnapshot(fastify.mongo?.db, range, { force: force === '1', log: request.log });
    } catch (err) {
      request.log.error(`[Order Status] ${err.message}`);
      return reply.code(502).send({ error: 'Could not read orders from Shopify. Try again in a minute.' });
    }
    return {
      days: range,
      checkedAt: snapshot.checkedAt,
      storeSales: snapshot.storeSales,
      unreachable: snapshot.unreachable,
      rules: RULES_TEXT,
      ...pageOf(snapshot, {
        tab: TABS.includes(tab) ? tab : 'dispatch',
        result: RESULTS.includes(result) ? result : '',
        search: String(search || '').slice(0, 60),
        page: Math.max(1, parseInt(page, 10) || 1),
        limit: Math.min(100, Math.max(1, parseInt(limit, 10) || 25)),
      }),
    };
  });

  fastify.post('/admin/sync', async (request, reply) => {
    const { id, days } = request.body || {};
    const range = rangeOf(days);
    let snapshot;
    try {
      snapshot = await getSnapshot(fastify.mongo?.db, range, { log: request.log });
    } catch (err) {
      request.log.error(`[Order Status] sync: ${err.message}`);
      return reply.code(502).send({ error: 'Could not read orders from Shopify. Nothing was changed. Try again in a minute.' });
    }
    // What to write comes from our own check, never from the browser.
    const row = snapshot.rows.find((r) => r.id === id);
    if (!row?.sync) return reply.code(409).send({ error: 'This order does not need a sync any more. Refresh the page.' });

    let result;
    try {
      result = await markShopifyOrderDelivered({
        orderNumber: row.orderNumber, waybill: row.sync.awb, courierName: row.courierName, deliveredAt: row.courier.at,
      });
    } catch (err) {
      request.log.error(`[Order Status] sync #${row.orderNumber}: ${err.message}`);
      dropSnapshot(range); // part of it may have been saved, so check again
      return reply.code(502).send({ error: `Shopify did not accept the update for #${row.orderNumber}: ${err.message}` });
    }
    if (!result.ok) return reply.code(409).send({ error: `#${row.orderNumber} was not synced: ${result.skipped}` });
    request.log.info(`[Order Status] #${row.orderNumber} synced to Shopify from the dashboard`);

    try {
      await syncDeliveredOrderToMongo(fastify.mongo?.db, {
        orderNumber: row.orderNumber,
        waybill: row.sync.awb,
        courierName: row.courierName,
        deliveredAt: row.courier?.at,
        shopifySyncResult: result,
        source: 'order-status-dashboard',
      });
    } catch (err) {
      request.log.warn(`[Order Status] mongo order_statuses sync failed for #${row.orderNumber}: ${err.message}`);
    }

    try {
      await snapshot.refreshOrder(row.orderNumber);
    } catch (err) {
      request.log.warn(`[Order Status] refresh #${row.orderNumber}: ${err.message}`);
      dropSnapshot(range);
    }
    return { ok: true, orderNumber: row.orderNumber };
  });
};
