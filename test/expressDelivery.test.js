// Run: node --test test/expressDelivery.test.js   (no database or network)
const test = require('node:test');
const assert = require('node:assert/strict');
const { clearAllCache } = require('../lib/cache');
const { checkExpressDelivery, orderWindow, normaliseSettings, parseVariantIds } = require('../lib/expressDelivery');

const BORIVALI = { code: 'BO1', name: 'Borivali', type: 'store', status: 'open', latitude: 19.2226574, longitude: 72.8617494 };
const CHEMBUR = { code: 'CS1', name: 'Chembur', type: 'store', status: 'open', latitude: 19.05762, longitude: 72.9007 };
const MALAD = { code: 'HO', name: 'Malad', type: 'head_office', status: 'open', latitude: 19.17437, longitude: 72.84454 };
const PIN = { pincode: '400066', active: true, delivery: true, sixHoursTat: true, deliveryHours: 6, valueCapex: 500000, latitude: 19.2307, longitude: 72.8567 };
const NOON = new Date('2026-12-23T06:30:00Z'); // Wednesday 12:00 IST

async function run({ settings = {}, pin = PIN, stores = [BORIVALI, CHEMBUR, MALAD], variants = { 1: { BO1: 1 } }, prices = { 1: 50000, 2: 50000 }, lastSync = NOON, ids = ['1', '2'], now = NOON } = {}) {
  clearAllCache();
  const db = { collection: (n) => ({ findOne: async () => (n === 'settings' ? { enabled: true, ...settings } : pin) }) };
  return checkExpressDelivery(db, { pincode: '400066', variantIds: ids, now }, {
    getStock: async () => ({ stores, variants, lastSync }),
    getPrices: async () => prices,
  });
}

test('eligible only for the variant held by a nearby store', async () => {
  const r = await run();
  assert.equal(r.serviceable, true);
  assert.deepEqual(Object.keys(r.variants), ['1']);
  assert.equal(r.variants[1].store.code, 'BO1');
});
test('off by default and when switched off', async () => {
  assert.equal(normaliseSettings(null).enabled, false);
  assert.equal((await run({ settings: { enabled: false } })).reason, 'disabled');
});
test('pincode missing, inactive or without the 6-hour TAT', async () => {
  for (const pin of [null, { ...PIN, active: false }, { ...PIN, sixHoursTat: false }, { ...PIN, delivery: false }]) {
    assert.equal((await run({ pin })).reason, 'pincode_not_covered');
  }
});
test('pincode without a map location', async () => {
  assert.equal((await run({ pin: { ...PIN, latitude: null, longitude: undefined } })).reason, 'pincode_has_no_location');
});
test('store out of radius, and a per-store radius that reaches', async () => {
  const far = { variants: { 1: { CS1: 1 } }, settings: { radiusKm: 10 } };
  assert.equal((await run(far)).reason, 'no_stock_nearby');
  const r = await run({ ...far, settings: { radiusKm: 10, stores: { CS1: { radiusKm: 30 } } } });
  assert.equal(r.variants[1].store.code, 'CS1');
});
test('nearest of several stores is chosen', async () => {
  assert.equal((await run({ variants: { 1: { CS1: 5, BO1: 1 } } })).variants[1].store.code, 'BO1');
});
test('closed or switched-off store; Malad sends orders unless switched off', async () => {
  assert.equal((await run({ stores: [{ ...BORIVALI, status: 'temporarily_closed' }] })).reason, 'no_stock_nearby');
  assert.equal((await run({ settings: { stores: { BO1: { enabled: false } } } })).reason, 'no_stock_nearby');
  assert.equal((await run({ variants: { 1: { HO: 3 } } })).variants[1].store.code, 'HO');
  assert.equal((await run({ variants: { 1: { HO: 3 } }, settings: { stores: { HO: { enabled: false } } } })).reason, 'no_stock_nearby');
});
test('value limit: equal passes, above or unknown price fails', async () => {
  assert.equal((await run({ prices: { 1: 500000 } })).serviceable, true);
  assert.equal((await run({ prices: { 1: 500001 } })).reason, 'above_value_limit');
  assert.equal((await run({ prices: {} })).reason, 'above_value_limit');
});
test('stock not synced for too long', async () => {
  assert.equal((await run({ lastSync: '2026-12-20T00:00:00Z' })).reason, 'stock_too_old');
});
test('order hours in India time, Sundays skipped', () => {
  const s = normaliseSettings({});
  const at = (iso) => { const w = orderWindow(s, new Date(iso)); return [w.openNow, w.nextDay]; };
  assert.deepEqual(at('2026-12-23T05:00:00Z'), [true, 'today']);     // Wed 10:30
  assert.deepEqual(at('2026-12-23T04:59:00Z'), [false, 'today']);    // Wed 10:29
  assert.deepEqual(at('2026-12-23T10:00:00Z'), [false, 'tomorrow']); // Wed 15:30
  assert.deepEqual(at('2026-12-26T12:00:00Z'), [false, 'Monday']);   // Sat evening
  assert.deepEqual(at('2026-12-27T06:30:00Z'), [false, 'tomorrow']); // Sunday noon
  assert.equal(orderWindow(normaliseSettings({ excludeSundays: false }), new Date('2026-12-27T06:30:00Z')).openNow, true);
});
test('seconds until the order hours open or close', () => {
  const s = normaliseSettings({});
  assert.equal(orderWindow(s, new Date('2026-12-23T09:59:30Z')).changesInSeconds, 30);
  assert.equal(orderWindow(s, new Date('2026-12-26T12:00:00Z')).changesInSeconds, 41 * 3600); // Sat 17:30 -> Mon 10:30
});
test('variant ids are cleaned and de-duplicated', () => {
  assert.deepEqual(parseVariantIds('gid://shopify/ProductVariant/12, 12,abc,34;x'), ['12']);
});
test('store system down or not set: an error, never Shopify stock', async (t) => {
  const { getStores } = require('../lib/expressDelivery');
  const before = process.env.DASHBOARD_API_URL;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    return { ok: false, status: 502 };
  });
  t.after(() => {
    if (before === undefined) delete process.env.DASHBOARD_API_URL;
    else process.env.DASHBOARD_API_URL = before;
  });
  delete process.env.DASHBOARD_API_URL;
  await assert.rejects(getStores(), /DASHBOARD_API_URL is not set/);
  process.env.DASHBOARD_API_URL = 'https://stores.test';
  await assert.rejects(getStores(), /502/);
  assert.deepEqual(calls, ['https://stores.test/api/public/stores']);
});
