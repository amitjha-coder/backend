/**
 * Periodic ClickPost Delivered -> Shopify + Mongo Sync Scheduler
 *
 * ClickPost tracking webhooks do not fire for every order (and some rebooked
 * shipments live under `#orderNumber` without a saved AWB in Shopify/Mongo).
 * This lightweight scheduler runs every 30 minutes on recent orders using the
 * verified Order Status snapshot rules (`canSyncShopify`), marking delivered
 * forward shipments Fulfilled + Delivered in Shopify and updating `order_statuses`
 * so Website, App, Shopify, and Dashboard stay consistent automatically.
 *
 * Turn off with CLICKPOST_DELIVERED_SCHEDULER=false or SHOPIFY_SYNC_DELIVERED=false.
 */

const { getSnapshot, dropSnapshot, DAY_OPTIONS } = require('./orderStatusReport');
const { markShopifyOrderDelivered, isSyncEnabled } = require('./shopifyFulfillment');

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const STARTUP_DELAY_MS = 2 * 60 * 1000;     // 2 minutes after server boot
const MAX_PER_RUN = 25;
const GAP_MS = 350;

let running = false;
let timer = null;

function isSchedulerEnabled() {
  if (!isSyncEnabled()) return false;
  return String(process.env.CLICKPOST_DELIVERED_SCHEDULER ?? 'true').trim().toLowerCase() !== 'false';
}

/**
 * Updates `order_statuses` to Delivered so Website & App My Orders match Shopify
 * right after a ClickPost delivered sync (whether via scheduler or Dashboard Sync).
 */
async function syncDeliveredOrderToMongo(
  db,
  { orderNumber, waybill = '', courierName = '', deliveredAt = null, shopifySyncResult = null, source = 'clickpost-delivered-scheduler' } = {}
) {
  if (!db || !orderNumber) return false;
  const cleanNum = String(orderNumber).replace(/^[#\s]+/, '').trim();
  if (!/^\d+$/.test(cleanNum)) return false;

  const query = {
    $or: [
      { orderNumber: cleanNum },
      { orderNumber: `#${cleanNum}` },
      { documentNo: `#${cleanNum}` },
      { documentNo: cleanNum },
    ],
  };

  const existing = await db.collection('order_statuses').findOne(query);
  const now = new Date();
  const updateFields = {
    orderNumber: cleanNum,
    status: 'Delivered',
    reason_status_description: 'Shipment successfully delivered',
    clickpost_status_bucket: 6,
    clickpost_status_description: 'Delivered',
    is_rvp: false,
    isReverse: false,
    updatedAt: now,
  };

  if (!existing?.documentNo) {
    updateFields.documentNo = `#${cleanNum}`;
  }
  if (waybill) {
    updateFields.waybill = String(waybill);
    updateFields.clickpost_waybill = String(waybill);
  }
  if (courierName) {
    updateFields.courier_name = String(courierName);
  }
  if (deliveredAt) {
    updateFields.clickpost_latest_status = {
      ...(existing?.clickpost_latest_status || {}),
      status: 'Delivered',
      remark: 'Shipment successfully delivered',
      timestamp: deliveredAt,
      clickpost_status_bucket: 6,
      clickpost_status_description: 'Delivered',
    };
  }
  if (shopifySyncResult) {
    updateFields.shopify_delivered_sync = {
      ...shopifySyncResult,
      waybill: String(waybill || ''),
      source,
      at: now,
    };
  }

  await db.collection('order_statuses').updateOne(
    existing ? { _id: existing._id } : { orderNumber: cleanNum },
    { $set: updateFields },
    { upsert: true }
  );
  return true;
}

async function runClickpostDeliveredSync(db, { days = 30, limit = MAX_PER_RUN, log = console } = {}) {
  if (!db) return { skipped: 'no_db', synced: 0, failed: 0 };
  if (!isSyncEnabled()) return { skipped: 'disabled', synced: 0, failed: 0 };
  if (running) return { skipped: 'already_running', synced: 0, failed: 0 };

  running = true;
  let synced = 0;
  let failed = 0;
  const syncedOrders = [];

  try {
    const snapshot = await getSnapshot(db, days, { force: true, log });
    // Only sync rows where ClickPost confirmed Delivered and canSyncShopify approved them.
    const candidates = (snapshot?.rows || [])
      .filter((r) => r.tab === 'delivered' && r.result === 'needs_update' && r.sync)
      .slice(0, limit);

    if (!candidates.length) {
      return { synced: 0, failed: 0, syncedOrders };
    }

    for (const row of candidates) {
      try {
        const res = await markShopifyOrderDelivered({
          orderNumber: row.orderNumber,
          waybill: row.sync.awb,
          courierName: row.courierName,
          deliveredAt: row.courier?.at,
        });

        if (res?.ok) {
          await syncDeliveredOrderToMongo(db, {
            orderNumber: row.orderNumber,
            waybill: row.sync.awb,
            courierName: row.courierName,
            deliveredAt: row.courier?.at,
            shopifySyncResult: res,
            source: 'clickpost-delivered-scheduler',
          });
          synced += 1;
          syncedOrders.push(`#${row.orderNumber}`);
        } else {
          log?.warn?.(`[ClickpostDeliveredScheduler] Skipped #${row.orderNumber}: ${res?.skipped || 'unknown'}`);
        }
      } catch (err) {
        failed += 1;
        log?.error?.(`[ClickpostDeliveredScheduler] Failed #${row.orderNumber}: ${err.message}`);
      }

      if (GAP_MS > 0) {
        await new Promise((r) => setTimeout(r, GAP_MS));
      }
    }

    if (synced > 0) {
      for (const d of DAY_OPTIONS) dropSnapshot(d);
      log?.info?.(`[ClickpostDeliveredScheduler] Synced ${synced} delivered order(s) to Shopify + Mongo: ${syncedOrders.join(', ')}`);
    }

    return { synced, failed, syncedOrders };
  } catch (err) {
    log?.error?.(`[ClickpostDeliveredScheduler] Run failed: ${err.message}`);
    return { synced, failed: failed + 1, error: err.message, syncedOrders };
  } finally {
    running = false;
  }
}

function startClickpostDeliveredScheduler(db, log = console) {
  if (!isSchedulerEnabled()) {
    log?.info?.('[ClickpostDeliveredScheduler] Disabled via env');
    return;
  }
  if (timer) return;

  const intervalMs = Math.max(5 * 60 * 1000, Number(process.env.CLICKPOST_DELIVERED_SYNC_INTERVAL_MS) || DEFAULT_INTERVAL_MS);

  const tick = () => {
    runClickpostDeliveredSync(db, { days: 30, limit: MAX_PER_RUN, log }).catch((err) => {
      log?.error?.(`[ClickpostDeliveredScheduler] Tick error: ${err.message}`);
    });
  };

  setTimeout(() => {
    tick();
    timer = setInterval(tick, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }, STARTUP_DELAY_MS).unref?.();

  log?.info?.(`[ClickpostDeliveredScheduler] Scheduled every ${Math.round(intervalMs / 60000)} min (first run in 2 min)`);
}

module.exports = {
  syncDeliveredOrderToMongo,
  runClickpostDeliveredSync,
  startClickpostDeliveredScheduler,
};
