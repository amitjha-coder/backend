// Run: node --test test/authProfile.test.js   (no database, network or Shopify)
const test = require('node:test');
const assert = require('node:assert/strict');

// Fake Shopify, put in place before the route loads the real client.
let shop;
const taken = () => { throw new Error('REST API 422: {"errors":{"email":["has already been taken"]}}'); };
const shopifyPath = require.resolve('../lib/shopify');
require.cache[shopifyPath] = {
  id: shopifyPath, filename: shopifyPath, loaded: true,
  exports: {
    shopifyAdminFetch: async (query) => {
      if (query.includes('customerGenerateAccountActivationUrl')) {
        return { customerGenerateAccountActivationUrl: { accountActivationUrl: 'https://shop/activate/1' } };
      }
      const node = shop.customer && { ...shop.customer };
      return query.includes('customer(id:') ? { customer: node } : { customers: { edges: node ? [{ node }] : [] } };
    },
    shopifyAdminRestFetch: async (path, _params, { method, body }) => {
      const { customer } = JSON.parse(body);
      shop.writes.push({ path, method, customer });
      if (shop.down) throw new Error('REST API 503: upstream');
      if (customer.email === 'taken@example.com') taken();
      if (!customer.email && !shop.customer?.email) {
        throw new Error('REST API 422: {"errors":{"base":["Requires an email address when setting an account."]}}');
      }
      if (shop.customer) {
        if (customer.email) shop.customer.email = customer.email;
        if (customer.first_name) shop.customer.firstName = customer.first_name;
      }
      if (customer.password) {
        shop.password = customer.password;
        // As seen on the real store: email + password together leaves it disabled.
        if (!customer.email && !shop.staysDisabled) shop.enabled = true;
      }
      return { data: { customer: { id: 9, ...customer } } };
    },
    shopifyStorefrontFetch: async (query, { input, password }) => query.includes('customerActivateByUrl') ? {
      customerActivateByUrl: { customerAccessToken: password === shop.password ? { accessToken: 'activated-token' } : null },
    } : ({
      customerAccessTokenCreate: shop.enabled && input.password === shop.password && input.email === shop.customer.email
        ? { customerAccessToken: { accessToken: 'real-token' }, userErrors: [] }
        : { userErrors: [{ message: 'Unidentified customer' }] },
    }),
  },
};
const optiPath = require.resolve('../lib/optiphoenix');
require.cache[optiPath] = { id: optiPath, filename: optiPath, loaded: true, exports: { saveOptiPhoenix() {} } };
global.fetch = async () => ({ text: async () => '{}', json: async () => ({}) });

function fakeCollection() {
  const docs = [];
  const find = (f) => docs.find((d) => Object.entries(f).every(([k, v]) => d[k] === v));
  return {
    docs,
    findOne: async (f) => find(f) || null,
    insertOne: async (d) => docs.push(d),
    deleteOne: async (f) => { const i = docs.indexOf(find(f)); if (i >= 0) docs.splice(i, 1); },
    updateOne: async (f, { $set = {}, $unset = {} }) => {
      let d = find(f);
      if (!d) docs.push((d = { _id: docs.length + 1, ...f }));
      Object.assign(d, $set);
      for (const k of Object.keys($unset)) delete d[k];
    },
  };
}

const PHONE = '919800000001';
async function setup(customer, { savedPassword } = {}) {
  shop = { customer, writes: [], password: savedPassword, enabled: !!savedPassword };
  const cols = {};
  const db = { collection: (n) => (cols[n] ||= fakeCollection()) };
  const app = require('fastify')();
  app.decorate('mongo', { db });
  await app.register(require('../routes/auth'));
  db.collection('otps').docs.push({ _id: 1, mobile: PHONE, otp: '1234', expiresAt: new Date(Date.now() + 60000) });
  if (savedPassword) db.collection('customers').docs.push({ _id: 1, mobile: PHONE, password: savedPassword });
  const post = async (url, payload) => {
    const res = await app.inject({ method: 'POST', url, payload: { mobile: `+${PHONE}`, ...payload } });
    return { code: res.statusCode, body: res.json() };
  };
  return { post, db, verify: (extra) => post('/verify-otp', { otp: '1234', canCompleteProfile: true, ...extra }) };
}
const storeCustomer = (extra) => ({ id: 'gid://shopify/Customer/7', firstName: 'Test', lastName: '', email: null, phone: `+${PHONE}`, ...extra });

test('store account without email: OTP, then email, then logged in to the same account', async () => {
  const { post, verify, db } = await setup(storeCustomer());
  const first = await verify();
  assert.equal(first.body.status, 'PROFILE_REQUIRED');
  assert.deepEqual(first.body.missing, ['email']);
  assert.equal(shop.writes.length, 0);

  const done = await post('/complete-profile', { profileToken: first.body.profileToken, email: ' Test@Example.com ' });
  assert.equal(done.body.status, 'LOGIN');
  assert.equal(done.body.accessToken, 'real-token');
  assert.equal(done.body.user.id, 'gid://shopify/Customer/7');
  assert.equal(done.body.user.email, 'test@example.com');
  assert.equal(shop.writes.length, 2);
  assert.ok(shop.writes.every((w) => w.path === 'customers/7.json'));
  assert.ok(shop.writes[0].customer.email && !shop.writes[0].customer.password);
  assert.ok(shop.writes[1].customer.password && !shop.writes[1].customer.email);
  assert.equal(db.collection('otps').docs.length, 0);

  // The next login is the normal one.
  db.collection('otps').docs.push({ _id: 2, mobile: PHONE, otp: '1234', expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await verify()).body.accessToken, 'real-token');
  assert.equal(shop.writes.length, 2);
});
test('an email used by another account is refused in plain words, and another can be tried', async () => {
  const { post, verify } = await setup(storeCustomer());
  const { profileToken } = (await verify()).body;
  const bad = await post('/complete-profile', { profileToken, email: 'taken@example.com' });
  assert.equal(bad.code, 409);
  assert.match(bad.body.error, /already linked to another account/);
  assert.equal((await post('/complete-profile', { profileToken, email: 'ok@example.com' })).body.status, 'LOGIN');
});
test('no email is saved without the token from a verified OTP', async () => {
  const { post, verify, db } = await setup(storeCustomer());
  assert.equal((await post('/complete-profile', { profileToken: 'x', email: 'a@example.com' })).code, 400);
  const { profileToken } = (await verify()).body;
  assert.equal((await post('/complete-profile', { profileToken: 'wrong', email: 'a@example.com' })).code, 400);
  assert.equal((await post('/complete-profile', { profileToken, email: 'nope' })).code, 400);
  assert.equal((await verify()).code, 400, 'the OTP works once');
  db.collection('otps').docs[0].profileExpiresAt = new Date(Date.now() - 1);
  assert.equal((await post('/complete-profile', { profileToken, email: 'a@example.com' })).code, 400);
  assert.equal(shop.writes.length, 0);
});
test('an account left disabled is activated at the next login', async () => {
  const { verify } = await setup(storeCustomer({ email: 'a@example.com' }), { savedPassword: 'pw' });
  shop.enabled = false;
  assert.equal((await verify()).body.accessToken, 'real-token');
  const stuck = await setup(storeCustomer({ email: 'a@example.com' }), { savedPassword: 'pw' });
  Object.assign(shop, { enabled: false, staysDisabled: true });
  assert.equal((await stuck.verify()).body.accessToken, 'activated-token');
});
test('a missing name is asked for and saved too', async () => {
  const { post, verify } = await setup(storeCustomer({ firstName: null }));
  const first = await verify();
  assert.deepEqual(first.body.missing, ['email', 'firstName']);
  const done = await post('/complete-profile', { profileToken: first.body.profileToken, email: 'a@example.com', firstName: 'Asha', lastName: 'Rao' });
  assert.equal(done.body.user.first_name, 'Asha');
});
test('an email added by the store meanwhile is kept', async () => {
  const { post, verify } = await setup(storeCustomer());
  const { profileToken } = (await verify()).body;
  shop.customer.email = 'store@example.com';
  const done = await post('/complete-profile', { profileToken, email: 'other@example.com' });
  assert.equal(done.body.user.email, 'store@example.com');
});
test('customers with an email and new customers are unchanged', async () => {
  const a = await setup(storeCustomer({ email: 'old@example.com' }), { savedPassword: 'pw' });
  assert.equal((await a.verify()).body.accessToken, 'real-token');
  assert.equal(shop.writes.length, 0);
  const b = await setup(null);
  assert.equal((await b.verify()).body.status, 'REGISTER_REQUIRED');
});
test('raw Shopify errors never reach the customer', async () => {
  const old = await setup(storeCustomer());
  const page = await old.verify({ canCompleteProfile: undefined });
  assert.equal(page.code, 409);
  const down = await setup(storeCustomer({ email: 'old@example.com' }));
  shop.down = true;
  const failed = await down.verify();
  assert.equal(failed.code, 502);
  const reg = await setup(null);
  const dup = await reg.post('/register', { firstName: 'A', email: 'taken@example.com' });
  for (const r of [page, failed, dup]) assert.doesNotMatch(r.body.error, /REST API|\{/);
  assert.match(dup.body.error, /already linked/);
});
