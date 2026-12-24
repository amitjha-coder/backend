/**
 * 6-hour (express) delivery: can this piece reach this pincode in 6 hours?
 *
 * WHERE THE DATA COMES FROM
 * -------------------------
 *   • express_delivery_pincodes (Mongo) — the courier's list, imported from
 *     Dashboard → Pincodes → 6-Hour Delivery.
 *   • settings { key: 'express_delivery' } (Mongo) — master switch, radius, order
 *     hours and per-store overrides, edited on the same dashboard tab.
 *   • Stores and pieces per store — our Postgres (store_inventory), read through the
 *     store system's public API (DASHBOARD_API_URL): the same data as the website's
 *     store locator and product page. Shopify's stock per location is never used; it
 *     can place a piece at a store that does not have it.
 *
 * THE RULE (all must hold)
 * ------------------------
 *   1. the switch is on;
 *   2. the pincode is in the list, active, with delivery and the 6-hour TAT;
 *   3. a store that is open and allowed to send express orders holds the piece and
 *      is within its radius of the pincode (straight-line distance);
 *   4. the price is not above the pincode's value limit ("VALUE CAPEX").
 *
 * The browser never decides: it only shows what this returns. Anything unknown (no
 * map location, no price, old or unreachable stock) means "not eligible", because a
 * missing badge costs less than a promise the store cannot keep.
 */

const { getServerCache, stableCacheKey, invalidateCache } = require('./cache');
const { shopifyAdminFetch } = require('./shopify');

const PINCODES_COLLECTION = 'express_delivery_pincodes';
const SETTINGS_KEY = 'express_delivery';

const DEFAULT_SETTINGS = {
  enabled: false,
  radiusKm: 25,
  startTime: '10:30', // India time: orders placed from here…
  endTime: '15:30',   // …to here can arrive the same day (stores close at 21:30)
  excludeSundays: true,
  stores: {},         // { "<store code>": { enabled, radiusKm } }
};

const CONFIG_TTL_MS = 60 * 1000;
const STOCK_TTL_MS = 60 * 1000;
const PRICE_TTL_MS = 5 * 60 * 1000;
const DASHBOARD_TIMEOUT_MS = 6000;
// Store stock is synced from the ERP. Older than this, the piece may be gone.
const MAX_STOCK_AGE_MS = 36 * 60 * 60 * 1000;
const MAX_VARIANTS = 250;

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* ------------------------------------------------------------ pure helpers ---- */

const validPoint = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;

function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

const numericId = (id) => {
  const m = String(id ?? '').trim().match(/^(?:gid:\/\/shopify\/\w+\/)?(\d+)$/);
  return m ? m[1] : '';
};

function parseVariantIds(raw) {
  return [...new Set(String(raw || '').split(',').map(numericId).filter(Boolean))].slice(0, MAX_VARIANTS);
}

function toMinutes(hhmm, fallback) {
  const m = String(hhmm || '').match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : toMinutes(fallback);
}

function normaliseSettings(doc) {
  const radius = Number(doc?.radiusKm);
  return {
    enabled: doc?.enabled === true,
    radiusKm: radius > 0 ? radius : DEFAULT_SETTINGS.radiusKm,
    startTime: doc?.startTime || DEFAULT_SETTINGS.startTime,
    endTime: doc?.endTime || DEFAULT_SETTINGS.endTime,
    excludeSundays: doc?.excludeSundays !== false,
    stores: doc?.stores && typeof doc.stores === 'object' ? doc.stores : {},
  };
}

/**
 * Can an order placed now go out for the 6-hour promise, and if not, when next?
 * India has no daylight saving, so a fixed +5:30 offset is exact.
 */
function orderWindow(settings, now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const start = toMinutes(settings.startTime, DEFAULT_SETTINGS.startTime);
  const end = toMinutes(settings.endTime, DEFAULT_SETTINGS.endTime);
  const works = (offset) => !(settings.excludeSundays && (ist.getUTCDay() + offset) % 7 === 0);

  const openNow = works(0) && minutes >= start && minutes < end;
  let offset = 0;
  if (!openNow) {
    offset = works(0) && minutes < start ? 0 : 1;
    while (!works(offset)) offset += 1;
  }
  // An open page asks again at this moment, so it never shows the promise past the cut-off.
  const changesInMinutes = openNow ? end - minutes : offset * 24 * 60 + start - minutes;
  return {
    openNow,
    changesInSeconds: changesInMinutes * 60 - ist.getUTCSeconds(),
    startTime: settings.startTime,
    endTime: settings.endTime,
    nextDay: offset === 0 ? 'today' : offset === 1 ? 'tomorrow' : DAY_NAMES[(ist.getUTCDay() + offset) % 7],
  };
}

// Every store on the store locator may send express orders until it is switched off.
const isStoreAllowed = (store, settings) => settings.stores[store.code]?.enabled !== false;

const storeRadiusKm = (code, settings) => {
  const own = Number(settings.stores[code]?.radiusKm);
  return own > 0 ? own : settings.radiusKm;
};

/** Stores that may send an express order to this point, nearest first. */
function storesInRange(stores, point, settings) {
  return (stores || [])
    .map((s) => {
      if (!isStoreAllowed(s, settings) || s.status !== 'open' || !validPoint(s.latitude, s.longitude)) return null;
      const km = distanceKm(point.lat, point.lng, s.latitude, s.longitude);
      return km <= storeRadiusKm(s.code, settings) ? { code: s.code, name: s.name, distanceKm: Math.round(km * 10) / 10 } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

/** Nearest in-range store holding the variant, or null. */
const storeForVariant = (inRange, byStore) => inRange.find((s) => Number(byStore?.[s.code]) > 0) || null;

/* ------------------------------------------------------------- data access ---- */

const SETTINGS_CACHE_KEY = stableCacheKey(['express-delivery-settings']);

const readSettings = async (db) => normaliseSettings(await db.collection('settings').findOne({ key: SETTINGS_KEY }));

const getSettings = (db) => getServerCache(SETTINGS_CACHE_KEY, () => readSettings(db), { ttlMs: CONFIG_TTL_MS });

async function saveSettings(db, settings, username) {
  await db.collection('settings').updateOne(
    { key: SETTINGS_KEY },
    { $set: { ...settings, updatedAt: new Date(), updatedBy: username } },
    { upsert: true }
  );
  invalidateCache(SETTINGS_CACHE_KEY); // other server instances follow within a minute
  return readSettings(db);
}

function getExpressPincode(db, pincode) {
  return getServerCache(
    stableCacheKey(['express-delivery-pincode', pincode]),
    async () => (await db.collection(PINCODES_COLLECTION).findOne({ pincode })) || null,
    { ttlMs: CONFIG_TTL_MS }
  );
}

const dashboardUrl = () => String(process.env.DASHBOARD_API_URL || '').trim().replace(/\/+$/, '');

const fromDashboardStore = (s) => ({
  code: s.code,
  name: s.display_name || s.name,
  city: s.city || '',
  type: s.type || 'store',
  status: s.status || 'open',
  latitude: Number(s.latitude),
  longitude: Number(s.longitude),
});

async function storeSystem(path) {
  if (!dashboardUrl()) throw new Error('DASHBOARD_API_URL is not set, so store stock cannot be read');
  const res = await fetch(`${dashboardUrl()}/api/public/${path}`, { signal: AbortSignal.timeout(DASHBOARD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`store system ${path.split('?')[0]}: ${res.status}`);
  return res.json();
}

/** @returns {Promise<{ lastSync: string|null, stores: object[], variants: Record<string, Record<string, number>> }>} */
function getStock(ids) {
  const sorted = [...ids].sort();
  return getServerCache(
    stableCacheKey(['express-delivery-stock', sorted]),
    async () => {
      const data = await storeSystem(`variant-stock?variants=${sorted.join(',')}`);
      if (!Array.isArray(data?.stores) || !data?.variants) throw new Error('store system variant-stock: bad response');
      return {
        lastSync: data.lastSync || null,
        stores: data.stores.map(fromDashboardStore),
        variants: Object.fromEntries(Object.entries(data.variants).map(([id, v]) => [id, v?.byStore || {}])),
      };
    },
    { ttlMs: STOCK_TTL_MS }
  );
}

/** Every store with its map location, for the dashboard's coverage view. */
function getStores() {
  return getServerCache(
    stableCacheKey(['express-delivery-stores']),
    async () => {
      const { stores } = await storeSystem('stores');
      if (!stores?.length) throw new Error('store system stores: empty');
      return stores.map(fromDashboardStore);
    },
    { ttlMs: PRICE_TTL_MS }
  );
}

const toGid = (id) => `gid://shopify/ProductVariant/${id}`;

function getPrices(ids) {
  return getServerCache(
    stableCacheKey(['express-delivery-prices', [...ids].sort()]),
    async () => {
      const data = await shopifyAdminFetch(
        'query ExpressVariantPrices($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id price } } }',
        { ids: ids.map(toGid) }
      );
      return Object.fromEntries((data?.nodes || []).filter((n) => n?.id).map((n) => [numericId(n.id), Number(n.price)]));
    },
    { ttlMs: PRICE_TTL_MS }
  );
}

/* ---------------------------------------------------------------- decision ---- */

/**
 * @returns {Promise<{ pincode, serviceable: boolean, reason: string|null,
 *   deliveryHours?: number, window?: object, variants: Record<string, { store: object }> }>}
 *   `variants` holds only the eligible ones. `reason` explains an empty result.
 */
async function checkExpressDelivery(db, { pincode, variantIds, now = new Date() }, deps = { getStock, getPrices }) {
  const no = (reason) => ({ pincode, serviceable: false, reason, variants: {} });

  const settings = await getSettings(db);
  if (!settings.enabled) return no('disabled');

  const row = await getExpressPincode(db, pincode);
  if (!row || row.active !== true || row.delivery !== true || row.sixHoursTat !== true) return no('pincode_not_covered');

  const point = { lat: Number(row.latitude), lng: Number(row.longitude) };
  if (!validPoint(point.lat, point.lng)) return no('pincode_has_no_location');

  const stock = await deps.getStock(variantIds);
  if (stock.lastSync && now - new Date(stock.lastSync) > MAX_STOCK_AGE_MS) return no('stock_too_old');

  const inRange = storesInRange(stock.stores, point, settings);
  const candidates = {};
  for (const id of variantIds) {
    const store = storeForVariant(inRange, stock.variants[id]);
    if (store) candidates[id] = { store };
  }
  const ids = Object.keys(candidates);
  if (!ids.length) return no('no_stock_nearby');

  const limit = Number(row.valueCapex);
  let variants = candidates;
  if (limit > 0) {
    const prices = await deps.getPrices(ids);
    variants = Object.fromEntries(ids.filter((id) => prices[id] > 0 && prices[id] <= limit).map((id) => [id, candidates[id]]));
    if (!Object.keys(variants).length) return no('above_value_limit');
  }

  return {
    pincode,
    serviceable: true,
    reason: null,
    deliveryHours: Number(row.deliveryHours) || 6,
    window: orderWindow(settings, now),
    variants,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  PINCODES_COLLECTION,
  checkExpressDelivery,
  parseVariantIds,
  readSettings,
  saveSettings,
  getStores,
  validPoint,
  isStoreAllowed,
  storeRadiusKm,
  // exported for tests
  distanceKm,
  normaliseSettings,
  orderWindow,
  storesInRange,
};
