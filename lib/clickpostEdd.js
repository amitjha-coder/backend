/**
 * ClickPost Expected Date of Delivery (EDD) v2 — Predicted SLA Service
 *
 * Calls ClickPost's `POST https://ds.clickpost.in/api/v2/predicted_sla_api/`
 * with Lucira's credentials, gated by Lucira's approved Mongo `pincodes` master
 * list so uninsured/invalid pincodes are never promised delivery.
 *
 * Cached in-memory per (pickupPincode, dropPincode, cpId) for 6 hours with a
 * strict timeout so slow ClickPost responses never degrade PDP or checkout.
 */

const { getServerCache, stableCacheKey } = require('./cache');

const CLICKPOST_EDD_URL = 'https://ds.clickpost.in/api/v2/predicted_sla_api/';
const DEFAULT_PICKUP_PINCODE = String(process.env.CLICKPOST_DEFAULT_PICKUP_PINCODE || '400062').trim();
const EDD_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const EDD_TIMEOUT_MS = 3500;

function cleanPincode(raw) {
  const pin = String(raw || '').replace(/\D/g, '').slice(0, 6);
  return /^\d{6}$/.test(pin) ? pin : '';
}

function titleCaseCity(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

// Thrown, not returned: getServerCache keeps returned values for 6 hours but never
// keeps a rejection, so a temporary failure is retried on the next request.
function eddFailure(reason) {
  return Object.assign(new Error(`ClickPost EDD: ${reason}`), { reason });
}

async function fetchLiveClickpostEdd({ pickupPincode, dropPincode, cpId = null }) {
  const username = process.env.CLICKPOST_USERNAME || '';
  const key = process.env.CLICKPOST_API_KEY || process.env.CLICKPOST_KEY || '';
  if (!username || !key) {
    return { eddAvailable: false, reason: 'not_configured' };
  }

  const payload = {
    pickup_pincode: pickupPincode,
    drop_pincode: dropPincode,
    ...(cpId ? { optional: { cp_id: Number(cpId) } } : {}),
  };

  const url = `${CLICKPOST_EDD_URL}?username=${encodeURIComponent(username)}&key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify([payload]),
    signal: AbortSignal.timeout(EDD_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw eddFailure(`http_${res.status}`);
  }

  const json = await res.json().catch(() => null);
  const first = Array.isArray(json?.result) ? json.result[0] : json?.result;
  if (/not serviceable/i.test(json?.meta?.message || '')) {
    return { eddAvailable: false, reason: 'no_courier' };
  }
  if (!json?.meta?.success || !first) {
    throw eddFailure('no_result');
  }
  // No courier has data for this route, so ClickPost sends the same generic range
  // for every such city. That is not a date to promise a shopper.
  if (first.fallback_edd === true) {
    return { eddAvailable: false, reason: 'fallback_estimate' };
  }

  const rawMin = Number(first.predicted_sla_min);
  const rawMax = Number(first.predicted_sla_max);
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax) || rawMax <= 0) {
    return { eddAvailable: false, reason: 'invalid_sla' };
  }

  const minDays = Math.max(1, Math.round(rawMin));
  const maxDays = Math.max(minDays, Math.round(rawMax));
  const fastestAccount = Array.isArray(first.account_map) && first.account_map.length > 0
    ? [...first.account_map].sort((a, b) => Number(a.max_sla || 99) - Number(b.max_sla || 99))[0]
    : null;

  return {
    eddAvailable: true,
    minDays,
    maxDays,
    courierPartnerId: first.min_sla_cp_id || fastestAccount?.courier_partner || null,
    courierName: fastestAccount?.account_name || null,
    sourceModel: first.source_edd_model || 'ClickPost EDD',
  };
}

/**
 * Fetches cached ClickPost EDD for a drop pincode, gated by Mongo `pincodes`.
 */
async function getClickpostEdd(db, { dropPincode, pickupPincode = DEFAULT_PICKUP_PINCODE, cpId = null } = {}) {
  const drop = cleanPincode(dropPincode);
  const pickup = cleanPincode(pickupPincode) || DEFAULT_PICKUP_PINCODE;
  const parsedCpId = cpId && /^\d+$/.test(String(cpId).trim()) ? Number(cpId) : null;

  if (!drop) {
    return { serviceable: false, eddAvailable: false, reason: 'invalid_pincode', dropPincode: '', pickupPincode: pickup };
  }

  // Gate deliverability on Lucira's approved insured pincode master list
  let pincodeDoc = null;
  if (db) {
    pincodeDoc = await getServerCache(
      stableCacheKey(['pincode-master', drop]),
      async () => (await db.collection('pincodes').findOne({ pincode: drop })) || null,
      { ttlMs: 10 * 60 * 1000 }
    );
    if (!pincodeDoc) {
      return {
        serviceable: false,
        eddAvailable: false,
        reason: 'pincode_not_serviceable',
        dropPincode: drop,
        pickupPincode: pickup,
        city: '',
      };
    }
  }

  const city = titleCaseCity(pincodeDoc?.city || '');

  try {
    const edd = await getServerCache(
      stableCacheKey(['clickpost-edd-v2', pickup, drop, parsedCpId || 'all']),
      () => fetchLiveClickpostEdd({ pickupPincode: pickup, dropPincode: drop, cpId: parsedCpId }),
      { ttlMs: EDD_CACHE_TTL_MS }
    );

    if (!edd?.eddAvailable) {
      return {
        serviceable: true,
        eddAvailable: false,
        reason: edd?.reason || 'unavailable',
        dropPincode: drop,
        pickupPincode: pickup,
        city,
        minDays: null,
        maxDays: null,
      };
    }

    return {
      serviceable: true,
      eddAvailable: true,
      reason: null,
      dropPincode: drop,
      pickupPincode: pickup,
      city,
      minDays: edd.minDays,
      maxDays: edd.maxDays,
      courierPartnerId: edd.courierPartnerId,
      courierName: edd.courierName,
    };
  } catch (err) {
    return {
      serviceable: true,
      eddAvailable: false,
      reason: err?.reason || 'timeout_or_error',
      dropPincode: drop,
      pickupPincode: pickup,
      city,
      minDays: null,
      maxDays: null,
    };
  }
}

module.exports = {
  DEFAULT_PICKUP_PINCODE,
  cleanPincode,
  titleCaseCity,
  getClickpostEdd,
};
