// Run: node --test test/   (no database or network)
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCsv, parseRows, planImport, withCoverage, cleanSettings, DEFAULT_SETTINGS } = require('../lib/expressDeliveryList');

const HEAD = 'PINCODE,City,State,ZONE,VALUE CAPEX,DELIVERY,REVERSE PICK-UP,6 HOURS TAT,ACTIVE';
const parse = (...lines) => parseRows(parseCsv([HEAD, ...lines].join('\r\n')));

test('reads quoted commas, BOM and rupee formatting', () => {
  const r = parseRows(parseCsv(`\uFEFF${HEAD}\n560034,"Koramangala V, Vii Block",Karnataka,Metro,"5,00,000",YES,YES,yes,Y\n\n`));
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].city, 'Koramangala V, Vii Block');
  assert.equal(r.records[0].valueCapex, 500000);
  assert.equal(r.records[0].active, true);
});
test('reports bad rows with their line number and keeps the good ones', () => {
  const r = parse(
    '400066,MUMBAI,MH,METRO,500000,YES,YES,YES,YES',
    '',
    '4000,MUMBAI,MH,METRO,500000,YES,YES,YES,YES',
    '400001,MUMBAI,MH,METRO,abc,YES,YES,YES,YES',
    '400002,MUMBAI,MH,METRO,500000,YES,YES,MAYBE,YES',
    '400003,MUMBAI,MH,METRO,500000,YES,YES,YES,YES',
    '400003,MUMBAI,MH,METRO,500000,YES,YES,YES,NO'
  );
  assert.deepEqual(r.records.map((x) => x.pincode), ['400066']);
  assert.deepEqual(r.problems.map((x) => x.row), [4, 5, 6, 8]);
});
test('refuses another sheet', () => {
  assert.match(parseRows(parseCsv('Pincode,City,Serviceable\n400066,Mumbai,Yes')).error, /Missing column: DELIVERY, 6 HOURS TAT, ACTIVE/);
});
test('full list switches off what is missing, but not rows it could not read', () => {
  const existing = ['400066', '400002', '400009'].map((pincode) => ({ pincode, active: true })).concat({ pincode: '400010', active: false });
  const r = parse('400066,MUMBAI,MH,METRO,500000,YES,YES,YES,YES', '400002,MUMBAI,MH,METRO,1,YES,YES,MAYBE,YES', '400077,MUMBAI,MH,METRO,1,YES,YES,YES,YES');
  const plan = planImport(r.records, r.problems, existing, 'replace');
  assert.deepEqual([plan.added.length, plan.changed.length, plan.switchedOff], [1, 1, ['400009']]);
  assert.deepEqual(planImport(r.records, r.problems, existing, 'update').switchedOff, []);
});
test('coverage status per pincode', () => {
  const stores = [{ code: 'BO1', name: 'Borivali', type: 'store', status: 'open', latitude: 19.2226574, longitude: 72.8617494 }];
  const on = { active: true, delivery: true, sixHoursTat: true };
  const docs = [
    { pincode: '400066', ...on, latitude: 19.2307, longitude: 72.8567 },
    { pincode: '302001', ...on, latitude: 26.9, longitude: 75.8 },
    { pincode: '226000', ...on, latitude: null, longitude: null },
    { pincode: '400067', ...on, active: false, latitude: 19.2, longitude: 72.8 },
  ];
  assert.deepEqual(withCoverage(docs, stores, DEFAULT_SETTINGS).map((d) => d.status), ['ready', 'out_of_range', 'no_location', 'off']);
});
test('settings are checked', () => {
  for (const bad of [{ radiusKm: 0 }, { endTime: '09:00' }, { startTime: 'x' }, { stores: { 'a.b': { enabled: true } } }]) {
    assert.ok(cleanSettings({ ...DEFAULT_SETTINGS, ...bad }).error);
  }
  assert.ok(cleanSettings(undefined).error);
  assert.deepEqual(cleanSettings({ ...DEFAULT_SETTINGS, stores: { BO1: { radiusKm: '' }, HO: { enabled: true, radiusKm: '12' } } }).settings.stores, {
    HO: { enabled: true, radiusKm: 12 },
  });
});
