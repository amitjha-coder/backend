/**
 * Website customer authentication for customer-facing routes (Lock & Key / DGRP).
 *
 * The website sends the Shopify customer access token as "Authorization: Bearer <token>"
 * (lucira-frontend src/lib/api.js apiFetch). We resolve it with the Storefront API, the same
 * check routes/customer.js uses, and cache the answer briefly so each page load doesn't call
 * Shopify again. Tokens starting with "simulated_" (issued by routes/auth.js when Shopify could not
 * create a real token) cannot be verified, so those customers are asked to sign in again.
 */

const { shopifyStorefrontFetch } = require('./shopify');

const CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 30 * 1000;
const MAX_CACHE = 2000;
const cache = new Map(); // token -> { customer, exp }

const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const numericId = (id) => String(id || '').split('/').pop().replace(/\D/g, '');

function getBearer(request) {
  const header = request.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/** { id, email, phone } for a valid customer token, else null. */
async function resolveCustomer(token) {
  if (!token || token.startsWith('simulated_')) return null;
  const hit = cache.get(token);
  if (hit && hit.exp > Date.now()) return hit.customer;

  let customer = null;
  try {
    const data = await shopifyStorefrontFetch(`
      query($t: String!) { customer(customerAccessToken: $t) { id email phone } }
    `, { t: token });
    const c = data?.customer;
    if (c?.id) customer = { id: c.id, email: String(c.email || '').toLowerCase().trim(), phone: c.phone || '' };
  } catch {
    return null; // Shopify error: don't cache, let the next request retry
  }
  cache.set(token, { customer, exp: Date.now() + (customer ? CACHE_TTL_MS : NEGATIVE_TTL_MS) });
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return customer;
}

/** Fastify hook: require a signed-in website customer; sets request.customer. */
async function requireCustomer(request, reply) {
  const customer = await resolveCustomer(getBearer(request));
  if (!customer) return reply.code(401).send({ error: 'Please sign in again to continue' });
  request.customer = customer;
}

/** True when the plan belongs to this customer (Shopify customer id, then phone, then email). */
function ownsPlan(customer, plan) {
  if (!customer || !plan) return false;
  const pc = plan.customer || {};
  const ship = plan.shipping_address || {};
  const cid = numericId(customer.id);
  if (cid && numericId(pc.user_id) === cid) return true;
  const phone = last10(customer.phone);
  if (phone && phone.length === 10 && (last10(pc.mobile) === phone || last10(ship.mobile) === phone)) return true;
  const email = customer.email;
  if (email && (String(pc.email || '').toLowerCase().trim() === email || String(ship.email || '').toLowerCase().trim() === email)) return true;
  return false;
}

/** Mongo filter for all plans of this customer (same identity rules as ownsPlan). */
function plansFilterFor(customer) {
  const or = [];
  const cid = numericId(customer.id);
  if (cid) {
    or.push({ 'customer.user_id': customer.id }, { 'customer.user_id': cid }, { 'customer.user_id': `gid://shopify/Customer/${cid}` });
  }
  const phone = last10(customer.phone);
  if (phone.length === 10) {
    for (const v of [phone, `+91${phone}`, `91${phone}`]) {
      or.push({ 'customer.mobile': v }, { 'shipping_address.mobile': v });
    }
  }
  if (customer.email) or.push({ 'customer.email': customer.email }, { 'shipping_address.email': customer.email });
  return { $or: or };
}

module.exports = { requireCustomer, resolveCustomer, ownsPlan, plansFilterFor, getBearer };
