/**
 * Nitro Address API: the addresses Nitro holds for a phone number, latest first.
 *
 *   POST https://t.makehook.ws/jsv2/address/lucira   { "phone": ["919876543210"] }
 *
 * Required env (server only, never send these to the browser):
 *   NITRO_ADDRESS_API_KEY, NITRO_ADDRESS_API_SECRET
 *
 * Calls are billed by usage, so answers (also "no address") are kept in memory for a while.
 * Only call this with a number the customer proved by OTP (lib/verifiedPhones.js).
 */

const ENDPOINT = 'https://t.makehook.ws/jsv2/address/lucira';
const TIMEOUT_MS = 4000;
const TTL_MS = 30 * 60 * 1000;
const ERROR_TTL_MS = 60 * 1000;
const MAX_CACHE = 2000;
const cache = new Map(); // mobile -> { promise, exp }

const text = (value, max) =>
  (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

/** One Nitro address as the website's address form uses it, or null when it can't be delivered to. */
function toFormAddress(row) {
  const country = text(row?.country, 20).toLowerCase();
  const zip = String(row?.pincode ?? '').trim();
  const address1 = text(row?.address_line_1, 255) || text(row?.complete_address, 255);
  if (country && !['in', 'ind', 'india'].includes(country)) return null;
  if (!address1 || !/^[1-9]\d{5}$/.test(zip)) return null;
  // Nitro's email is left out on purpose: the website would save it on the customer's account.
  return {
    firstName: text(row.first_name, 60),
    lastName: text(row.last_name, 60),
    address1,
    address2: text(row.address_line_2, 255),
    city: text(row.city, 80),
    province: text(row.state, 80),
    zip,
    country: 'India',
  };
}

/** The latest usable address in a Nitro response for this mobile, or null. */
function pickAddress(data, mobile) {
  const result = (Array.isArray(data?.results) ? data.results : []).find((r) => last10(r?.phone) === last10(mobile));
  // Only an exact match is certain to be this customer.
  if (!result || (result.match_type && result.match_type !== 'exact')) return null;
  const rows = (Array.isArray(result.address_data) ? result.address_data : []).filter(Boolean);
  rows.sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
  for (const row of rows) {
    const address = toFormAddress(row);
    if (address) return address;
  }
  return null;
}

async function request(mobile) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': process.env.NITRO_ADDRESS_API_KEY,
      'X-API-Secret': process.env.NITRO_ADDRESS_API_SECRET,
    },
    body: JSON.stringify({ phone: [mobile] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Nitro address API answered ${res.status}`);
  return pickAddress(await res.json(), mobile);
}

const isConfigured = () => Boolean(process.env.NITRO_ADDRESS_API_KEY && process.env.NITRO_ADDRESS_API_SECRET);

/** Latest address for "91XXXXXXXXXX", or null. Never throws: checkout works without it. */
function getNitroAddress(mobile) {
  const hit = cache.get(mobile);
  if (hit && hit.exp > Date.now()) return hit.promise;

  const entry = { exp: Date.now() + TTL_MS };
  entry.promise = request(mobile).catch((err) => {
    entry.exp = Date.now() + ERROR_TTL_MS;
    console.error('[Nitro address] Lookup failed:', err.message); // never log the phone or address
    return null;
  });
  cache.delete(mobile);
  cache.set(mobile, entry);
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return entry.promise;
}

module.exports = { getNitroAddress, isConfigured, pickAddress };
