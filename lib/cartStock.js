/**
 * Live Store Stock Reconciliation for Cart & Checkout
 *
 * Cart items remember `inStock`, `orderStatus` ("RTS"/"MTO") and `_Store Code`
 * from when they were added. If a shopper returns hours or days later after the
 * last piece at that store was sold, paying with the stale snapshot would create
 * an RTS order against a store with 0 stock (and stamp the wrong dispatch date /
 * 24-Hour Delivery label).
 *
 * This module checks live store inventory from `${DASHBOARD_API_URL}/api/public/variant-stock`
 * on cart read (short cache) and right before payment/order creation (`fresh: true`),
 * reassigning to another store that still holds stock or flipping the line to MTO
 * (clearing `_Store Code` / `_Store Name` and recalculating the MTO `_Shipping Date`).
 */

const { getServerCache, stableCacheKey } = require('./cache');

const INSURANCE_VARIANT_NUMERIC = '47709366026458';
const FREE_GIFT_NUMERIC_IDS = new Set(['47753346973914', '47661824082138', '48414958715098']);
const DASHBOARD_TIMEOUT_MS = 5000;
const CART_STOCK_CACHE_TTL_MS = 30 * 1000;
const DISPATCH_SETTINGS_TTL_MS = 60 * 1000;
const MAX_STOCK_AGE_MS = 36 * 60 * 60 * 1000;

const DEFAULT_DISPATCH = {
  timezone: 'Asia/Kolkata',
  madeToOrder: { leadDays: 12, bufferDays: 3 },
};

function dashboardUrl() {
  return String(process.env.DASHBOARD_API_URL || '').trim().replace(/\/+$/, '');
}

function numericVariantId(id) {
  const m = String(id ?? '').trim().match(/^(?:gid:\/\/shopify\/\w+\/)?(\d+)$/);
  return m ? m[1] : '';
}

function isByjItem(item = {}) {
  return Boolean(
    item.properties?.['_byj_preview'] ||
    item.properties?.['_byj_parent'] ||
    item.properties?.['_byj_group_id']
  );
}

function isNonStockItem(item = {}) {
  if (item.isFreeGift) return true;
  const numId = numericVariantId(item.variantId);
  if (!numId || numId === INSURANCE_VARIANT_NUMERIC || FREE_GIFT_NUMERIC_IDS.has(numId)) return true;
  if (/insurance/i.test(String(item.title || ''))) return true;
  return false;
}

function isItemCurrentlyRts(item = {}) {
  if (isByjItem(item)) return false;
  if (item.orderStatus === 'RTS') return true;
  if (item.orderStatus === 'MTO') return false;
  if (item.properties?.['Order Status'] === 'RTS' || item.properties?.['_Order Status'] === 'RTS') return true;
  if (item.properties?.['Order Status'] === 'MTO' || item.properties?.['_Order Status'] === 'MTO') return false;
  return item.inStock === true || item.inStock === 'true' || item.inStock === 1;
}

function zonedDateParts(date, timezone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const bag = {};
    for (const { type, value } of parts) bag[type] = value;
    return {
      year: Number(bag.year),
      month: Number(bag.month) - 1,
      day: Number(bag.day),
    };
  } catch {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth(),
      day: date.getUTCDate(),
    };
  }
}

function computeMtoShippingDate(dispatchCfg = DEFAULT_DISPATCH, { leadTime, now = new Date() } = {}) {
  const tz = dispatchCfg?.timezone || DEFAULT_DISPATCH.timezone;
  const mto = dispatchCfg?.madeToOrder || DEFAULT_DISPATCH.madeToOrder;
  const parsedLead = parseInt(leadTime, 10);
  const leadDays = !Number.isNaN(parsedLead) && parsedLead > 0
    ? parsedLead
    : (Number(mto.leadDays) > 0 ? Number(mto.leadDays) : 12);
  const bufferDays = Number(mto.bufferDays) > 0 ? Number(mto.bufferDays) : 3;
  const totalDays = leadDays + bufferDays;

  const parts = zonedDateParts(now, tz);
  const d = new Date(Date.UTC(parts.year, parts.month, parts.day));
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCDate(d.getUTCDate() + totalDays);
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);

  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

async function loadDispatchConfig(db) {
  if (!db) return DEFAULT_DISPATCH;
  try {
    return await getServerCache(
      stableCacheKey(['cart-stock-dispatch-config']),
      async () => {
        const doc = await db.collection('settings').findOne({ key: 'dispatch_settings' });
        if (!doc) return DEFAULT_DISPATCH;
        return {
          timezone: doc.timezone || DEFAULT_DISPATCH.timezone,
          madeToOrder: {
            leadDays: Number(doc.madeToOrder?.leadDays) > 0 ? Number(doc.madeToOrder.leadDays) : 12,
            bufferDays: Number(doc.madeToOrder?.bufferDays) > 0 ? Number(doc.madeToOrder.bufferDays) : 3,
          },
        };
      },
      { ttlMs: DISPATCH_SETTINGS_TTL_MS, maxEntries: 5 }
    );
  } catch {
    return DEFAULT_DISPATCH;
  }
}

async function fetchLiveVariantStock(variantIds, { fresh = false } = {}) {
  const base = dashboardUrl();
  if (!base || !variantIds.length) return null;

  const sorted = [...new Set(variantIds)].sort();
  const runFetch = async () => {
    const res = await fetch(`${base}/api/public/variant-stock?variants=${sorted.join(',')}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(DASHBOARD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`variant-stock HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data?.stores) || !data?.variants || typeof data.variants !== 'object') {
      throw new Error('variant-stock invalid payload');
    }
    return data;
  };

  if (fresh) return runFetch();

  return getServerCache(
    stableCacheKey(['cart-live-variant-stock', sorted]),
    runFetch,
    { ttlMs: CART_STOCK_CACHE_TTL_MS }
  );
}

function cleanMtoProperties(props = {}, newShippingDate) {
  const next = { ...(props || {}) };
  delete next['_Store Code'];
  delete next['_Store Name'];
  delete next['_Order Status'];
  delete next['Delivery Type'];
  next['Order Status'] = 'MTO';
  if (newShippingDate && next['_Shipping Date']) {
    next['_Shipping Date'] = newShippingDate;
  }
  return next;
}

/**
 * Reconciles cart items against live dashboard store inventory.
 *
 * @param {Array} items
 * @param {{ db?: object, fresh?: boolean, fetchStock?: Function, now?: Date }} [options]
 * @returns {Promise<{ items: Array, changed: boolean, flippedToMto: Array, reassignedStores: Array, skipped?: string }>}
 */
async function reconcileCartStock(items = [], { db = null, fresh = false, fetchStock = fetchLiveVariantStock, now = new Date() } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { items: items || [], changed: false, flippedToMto: [], reassignedStores: [] };
  }

  // Collect variants for regular items that currently claim RTS or carry a store code.
  const rtsVariantIds = [];
  for (const item of items) {
    if (isNonStockItem(item) || isByjItem(item)) continue;
    const numId = numericVariantId(item.variantId);
    if (!numId) continue;
    if (isItemCurrentlyRts(item) || item.properties?.['_Store Code'] || item.properties?.['_Store Name']) {
      rtsVariantIds.push(numId);
    }
  }

  if (rtsVariantIds.length === 0) {
    return { items, changed: false, flippedToMto: [], reassignedStores: [] };
  }

  let stockData = null;
  try {
    stockData = await fetchStock(rtsVariantIds, { fresh });
  } catch (err) {
    console.warn('[cartStock] Live store stock check unavailable, keeping cart items as-is:', err.message);
    return { items, changed: false, flippedToMto: [], reassignedStores: [], skipped: 'fetch_failed' };
  }

  if (!stockData) {
    return { items, changed: false, flippedToMto: [], reassignedStores: [], skipped: 'unconfigured' };
  }

  if (stockData.lastSync && (now.getTime() - new Date(stockData.lastSync).getTime()) > MAX_STOCK_AGE_MS) {
    console.warn('[cartStock] Dashboard store stock lastSync is stale (>36h), skipping stock flip');
    return { items, changed: false, flippedToMto: [], reassignedStores: [], skipped: 'stale_sync' };
  }

  const dispatchCfg = await loadDispatchConfig(db);
  const storeNameByCode = new Map();
  for (const s of stockData.stores || []) {
    if (s?.code) storeNameByCode.set(String(s.code), String(s.name || s.displayName || s.code));
  }

  // Track remaining stock per (variantId, storeCode) so multiple lines for the same
  // variant in one cart cannot double-claim the last available piece.
  const remainingByVariant = new Map();
  for (const numId of new Set(rtsVariantIds)) {
    const rawByStore = stockData.variants?.[numId]?.byStore || {};
    const copy = {};
    for (const [code, qty] of Object.entries(rawByStore)) {
      const n = Number(qty || 0);
      if (n > 0) copy[code] = n;
    }
    remainingByVariant.set(numId, copy);
  }

  let changed = false;
  const flippedToMto = [];
  const reassignedStores = [];

  const updatedItems = items.map((item) => {
    if (isNonStockItem(item)) return item;

    // BYJ pieces are always MTO and should never carry store stock metadata.
    if (isByjItem(item)) {
      const hadStaleRts = item.inStock === true || item.inStock === 'true' || item.orderStatus === 'RTS' ||
        Boolean(item.properties?.['_Store Code'] || item.properties?.['_Store Name'] || item.properties?.['Order Status'] === 'RTS');
      if (!hadStaleRts) return item;
      changed = true;
      const mtoDate = computeMtoShippingDate(dispatchCfg, { leadTime: item.leadTime, now });
      return {
        ...item,
        inStock: false,
        orderStatus: 'MTO',
        shippingDate: mtoDate,
        properties: cleanMtoProperties(item.properties, mtoDate),
      };
    }

    const currentlyRts = isItemCurrentlyRts(item);
    const hasStoreMeta = Boolean(item.properties?.['_Store Code'] || item.properties?.['_Store Name']);
    if (!currentlyRts) {
      if (!hasStoreMeta && item.properties?.['Order Status'] !== 'RTS') return item;
      changed = true;
      return {
        ...item,
        inStock: false,
        orderStatus: 'MTO',
        properties: cleanMtoProperties(item.properties, item.shippingDate),
      };
    }

    const numId = numericVariantId(item.variantId);
    const qty = Math.max(1, Number(item.quantity || 1));
    const storeStock = remainingByVariant.get(numId) || {};
    const preferredCode = String(item.properties?.['_Store Code'] || '').trim();

    // 1. Preferred store still has enough free pieces -> keep RTS at same store.
    if (preferredCode && Number(storeStock[preferredCode] || 0) >= qty) {
      storeStock[preferredCode] -= qty;
      return item;
    }

    // 2. Another store has enough free pieces -> keep RTS, reassign store code & name.
    const candidates = Object.entries(storeStock)
      .filter(([, count]) => Number(count) >= qty)
      .sort((a, b) => Number(b[1]) - Number(a[1]));

    if (candidates.length > 0) {
      const [bestCode] = candidates[0];
      storeStock[bestCode] -= qty;
      const bestName = storeNameByCode.get(bestCode) || bestCode;
      changed = true;
      reassignedStores.push({
        variantId: item.variantId,
        sku: item.sku || '',
        fromStore: preferredCode || null,
        toStore: bestCode,
      });
      return {
        ...item,
        inStock: true,
        orderStatus: 'RTS',
        properties: {
          ...(item.properties || {}),
          'Order Status': 'RTS',
          '_Store Code': bestCode,
          '_Store Name': bestName,
        },
      };
    }

    // 3. No store holds enough free stock -> flip cleanly to MTO & clear store reservation.
    changed = true;
    const mtoDate = computeMtoShippingDate(dispatchCfg, { leadTime: item.leadTime, now });
    flippedToMto.push({
      variantId: item.variantId,
      sku: item.sku || '',
      title: item.title || '',
      previousStore: preferredCode || null,
      shippingDate: mtoDate,
    });
    return {
      ...item,
      inStock: false,
      orderStatus: 'MTO',
      shippingDate: mtoDate,
      properties: cleanMtoProperties(item.properties, mtoDate),
    };
  });

  return { items: updatedItems, changed, flippedToMto, reassignedStores };
}

module.exports = {
  reconcileCartStock,
  computeMtoShippingDate,
  cleanMtoProperties,
};
