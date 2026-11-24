/**
 * Website customer authentication for customer-facing routes (Lock & Key / DGRP).
 *
 * The website sends the Shopify customer access token as "Authorization: Bearer <token>"
 * (lucira-frontend src/lib/api.js apiFetch). We resolve it with the Storefront API, the same
 * check routes/customer.js uses, and cache the answer briefly so each page load doesn't call
 * Shopify again.
 *
 * Responses (the website logs the customer out on any 401, so 401 is reserved for a token
 * Shopify says is invalid):
 *   401  token missing, or Shopify says it is invalid / expired
 *   403  "simulated_" token (issued by routes/auth.js when Shopify could not create a real one):
 *        it cannot be verified, so Lock & Key asks the customer to sign in again, without a logout
 *   503  Shopify could not be reached: try again (never logs the customer out mid-payment)
 */

const { shopifyStorefrontFetch } = require('./shopify');

const CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 30 * 1000;
const MAX_CACHE = 2000;
const cache = new Map(); // token -> { customer, exp }

const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const numericId = (id) => String(id || '').split('/').pop().replace(/\D/g, '');

class ShopifyUnavailableError extends Error {}

function getBearer(request) {
  const header = request.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/**
 * { id, email, phone } for a valid customer token, null when Shopify says the token is invalid.
 * Throws ShopifyUnavailableError when Shopify cannot be reached (not cached).
 */
async function resolveCustomer(token) {
  if (!token) return null;
  const hit = cache.get(token);
  if (hit && hit.exp > Date.now()) return hit.customer;

  let data;
  try {
    data = await shopifyStorefrontFetch(`
      query($t: String!) { customer(customerAccessToken: $t) { id email phone } }
    `, { t: token });
  } catch (err) {
    throw new ShopifyUnavailableError(err?.message || 'Shopify unavailable');
  }
  const c = data?.customer;
  const customer = c?.id ? { id: c.id, email: String(c.email || '').toLowerCase().trim(), phone: c.phone || '' } : null;
  cache.set(token, { customer, exp: Date.now() + (customer ? CACHE_TTL_MS : NEGATIVE_TTL_MS) });
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return customer;
}

/** Fastify hook: require a signed-in website customer; sets request.customer. */
async function requireCustomer(request, reply) {
  const token = getBearer(request);
  if (!token) return reply.code(401).send({ error: 'Please sign in to continue' });
  if (token.startsWith('simulated_')) {
    return reply.code(403).send({ error: 'Please sign out and sign in again to use Lock & Key' });
  }
  let customer;
  try {
    customer = await resolveCustomer(token);
  } catch (err) {
    if (err instanceof ShopifyUnavailableError) {
      return reply.code(503).send({ error: 'We could not confirm your login right now. Please try again in a moment.' });
    }
    throw err;
  }
  if (!customer) return reply.code(401).send({ error: 'Please sign in again to continue' });
  request.customer = customer;
}

const hasUserId = (plan) => Boolean(numericId(plan?.customer?.user_id));

/**
 * True when the plan belongs to this customer. Plans saved with a Shopify customer id must match
 * that id. Only older plans without one fall back to the plan's customer phone / email (never the
 * typed delivery details, which anyone could fill in with someone else's number).
 */
function ownsPlan(customer, plan) {
  if (!customer || !plan) return false;
  const pc = plan.customer || {};
  if (hasUserId(plan)) return numericId(pc.user_id) === numericId(customer.id);
  const phone = last10(customer.phone);
  if (phone.length === 10 && last10(pc.mobile) === phone) return true;
  const email = customer.email;
  return Boolean(email) && String(pc.email || '').toLowerCase().trim() === email;
}

/** Mongo filter for all plans of this customer (same rules as ownsPlan). */
function plansFilterFor(customer) {
  const or = [];
  const cid = numericId(customer.id);
  if (cid) {
    or.push({ 'customer.user_id': customer.id }, { 'customer.user_id': cid }, { 'customer.user_id': `gid://shopify/Customer/${cid}` });
  }
  const legacy = [];
  const phone = last10(customer.phone);
  if (phone.length === 10) {
    for (const v of [phone, `+91${phone}`, `91${phone}`]) legacy.push({ 'customer.mobile': v });
  }
  if (customer.email) legacy.push({ 'customer.email': customer.email });
  if (legacy.length) or.push({ $and: [{ 'customer.user_id': { $in: [null, ''] } }, { $or: legacy }] });
  return { $or: or };
}

module.exports = { requireCustomer, resolveCustomer, ownsPlan, plansFilterFor, getBearer, ShopifyUnavailableError };
