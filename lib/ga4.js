/**
 * GA4 Data API adapter (dependency-free)
 *
 * WHY: the storefront is headless (Next.js on Vercel), so Shopify's own web
 * analytics is blind to it (~468 sessions/30d recorded vs real traffic). The
 * behavioral source of truth is Google Analytics, which already receives the
 * full ecommerce event set through GTM (see lucira-frontend/src/lib/gtm.js).
 * This adapter reads per-product behavior straight from GA4's items report:
 * view_item / add_to_cart / purchase counts by item id.
 *
 * Auth: Google service account, JWT-bearer OAuth flow, signed with Node's
 * built-in crypto (RS256) — no npm dependency, matching this repo's rule of
 * not adding deps (no deploy tooling for dependency changes on Hostinger).
 *
 * SETUP (until these exist, isGa4Configured() is false and callers fall back
 * to the first-party beacon + cart data):
 *   1. Google Cloud console -> create a service account, download JSON key.
 *   2. GA4 Admin -> property Access Management -> add the service account
 *      email as Viewer.
 *   3. .env:
 *        GA4_PROPERTY_ID=123456789
 *        GA4_SERVICE_ACCOUNT_JSON=<the raw JSON key, single line>
 *      (or GA4_SERVICE_ACCOUNT_FILE=/path/to/key.json)
 *
 * Local development: GA4_SERVICE_ACCOUNT_FILE may instead point at a Google
 * OAuth user login (an "authorized_user" JSON, e.g. from
 * `gcloud auth application-default login` with the analytics.readonly scope),
 * so a developer PC can read GA4 without the server's service-account key.
 */

const crypto = require('crypto');
const fs = require('fs');
const { getServerCache } = require('./cache');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DATA_API = 'https://analyticsdata.googleapis.com/v1beta';

// ---------------------------------------------------------------------------
// Every GA4 call is on a deadline.
//
// This is not defensive dressing — it is the fix for a real outage. On 22 Sep
// 2026 the store-wide pass reached 130 of 1,055 collections in seven minutes
// and then stopped dead for fifteen hours: no error, no heartbeat, nothing in
// the run record. Every SHOPIFY call is already bounded (fetchWithRetry aborts
// at 60s), but these four GA4 calls used a raw fetch() with no signal, so a
// single stalled request never settled. getServerCache dedupes on the in-flight
// promise, which turns one hung request into every later caller waiting on it
// forever — which is also why, on an earlier occasion, four separate rules all
// unblocked within the same second.
//
// A timeout turns that into a caught error, and the callers already fall back:
// getGa4Windows drops to first-party signals, and getMetricMaps returns empty
// maps rather than hanging.
// ---------------------------------------------------------------------------
const TOKEN_TIMEOUT_MS = 15000;
const REPORT_TIMEOUT_MS = 60000; // the 90-day item report is genuinely large

// ---------------------------------------------------------------------------
// GA4 allows only 10 concurrent Data API requests per property (shared by
// every job hitting it). The checkout funnel alone asks for ~25 reports in one
// Promise.all, which returned 429 RESOURCE_EXHAUSTED "Exhausted concurrent
// requests quota". So every Data API call goes through a small queue, and a
// concurrency 429 is retried with backoff. Other 429s (daily / hourly token
// quotas) are not retried: waiting a few seconds will not clear them.
// ---------------------------------------------------------------------------
const GA4_MAX_CONCURRENT = Math.max(1, Number(process.env.GA4_MAX_CONCURRENT) || 5);
const GA4_CONCURRENCY_RETRIES = 4;
let ga4Active = 0;
const ga4Waiting = [];

async function withGa4Slot(fn) {
  if (ga4Active >= GA4_MAX_CONCURRENT) await new Promise((resolve) => ga4Waiting.push(resolve));
  ga4Active++;
  try {
    return await fn();
  } finally {
    ga4Active--;
    const next = ga4Waiting.shift();
    if (next) next();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function isConcurrencyQuota429(res) {
  if (res.status !== 429) return false;
  try {
    return /concurrent/i.test(await res.clone().text());
  } catch {
    return false;
  }
}

async function ga4Fetch(url, options, timeoutMs = REPORT_TIMEOUT_MS) {
  if (!String(url).startsWith(DATA_API)) return ga4FetchOnce(url, options, timeoutMs);
  for (let attempt = 0; ; attempt++) {
    const res = await withGa4Slot(() => ga4FetchOnce(url, options, timeoutMs));
    if (attempt >= GA4_CONCURRENCY_RETRIES || !(await isConcurrencyQuota429(res))) return res;
    // 1s, 2s, 4s, 8s plus jitter, so queued callers don't retry in lockstep.
    await sleep(1000 * 2 ** attempt + Math.random() * 500);
  }
}

async function ga4FetchOnce(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`GA4 request timed out after ${timeoutMs}ms: ${String(url).slice(0, 80)}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';

function loadServiceAccount() {
  try {
    if (process.env.GA4_SERVICE_ACCOUNT_JSON) {
      return JSON.parse(process.env.GA4_SERVICE_ACCOUNT_JSON);
    }
    if (process.env.GA4_SERVICE_ACCOUNT_FILE) {
      return JSON.parse(fs.readFileSync(process.env.GA4_SERVICE_ACCOUNT_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('[GA4] Service account credentials unreadable:', err.message);
  }
  return null;
}

function isGa4Configured() {
  return Boolean(process.env.GA4_PROPERTY_ID && loadServiceAccount());
}

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Billing / quota project for OAuth user logins (Google requires it on API
// calls made with user credentials). Service accounts bill their own project.
let ga4QuotaProject = null;

function ga4Headers(token) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(ga4QuotaProject ? { 'x-goog-user-project': ga4QuotaProject } : {})
  };
}

// OAuth user login (local development) -> access token via its refresh token.
async function userAccessToken(cred) {
  const res = await ga4Fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: cred.client_id,
      client_secret: cred.client_secret,
      refresh_token: cred.refresh_token
    })
  }, TOKEN_TIMEOUT_MS);
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    // error / error_description only — never echo the request back.
    throw new Error(`GA4 OAuth refresh failed: ${data.error || res.status} ${data.error_description || ''}`.trim());
  }
  ga4QuotaProject = cred.quota_project_id || null;
  return data.access_token;
}

// Service-account JWT (or a local OAuth user login) -> short-lived access
// token (cached just under 1h).
async function getAccessToken() {
  return getServerCache('ga4:access-token', async () => {
    const sa = loadServiceAccount();
    if (!sa) throw new Error('GA4 service account not configured');
    if (sa.type === 'authorized_user') return userAccessToken(sa);

    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({
      iss: sa.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600
    }));
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const signature = b64url(signer.sign(sa.private_key));

    const res = await ga4Fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claims}.${signature}`
      })
    }, TOKEN_TIMEOUT_MS);
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(`GA4 token exchange failed: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return data.access_token;
  }, { ttlMs: 50 * 60 * 1000 });
}

/**
 * GA4 item_id -> Shopify PRODUCT id.
 *
 * VERIFIED against the live property (478308692), where THREE id formats
 * coexist because different tags populate item_id differently:
 *   1. variant SKU      "LJ-CH0018-18YGPG-16"   <- dominant for view_item /
 *                                                  add_to_cart (most traffic)
 *   2. sales-channel id "shopify_ZZ_9141315829978_48114041749722"
 *                       i.e. shopify_{country}_{productId}_{variantId}
 *   3. bare product id  "9141315829978"          <- purchase events
 *
 * Two traps, both of which fail SILENTLY (zeros, no error):
 *   - "last numeric run" yields the VARIANT id for format 2, matching nothing.
 *   - the same fallback turns SKU "LJ-CH0018-18YGPG-16" into "16", inventing a
 *     product id that may collide with a real one. So unknown shapes are
 *     DROPPED, never guessed.
 *
 * skuIndex (Map of UPPERCASED sku -> numeric product id) resolves format 1;
 * build it with getSkuIndex() in lib/recoSignals.js. Variant-level rows are
 * summed into their product by the caller — one product's views across all
 * its metal colours and sizes, which is exactly what the engine wants.
 */
function ga4ItemIdToProductId(rawId, skuIndex) {
  const s = String(rawId == null ? '' : rawId).trim();
  if (!s) return '';

  // 2. shopify_{CC}_{productId}_{variantId}
  const feed = s.match(/^shopify_[A-Za-z]{2,3}_(\d+)_(\d+)$/);
  if (feed) return feed[1];

  // 3. bare numeric product id
  if (/^\d+$/.test(s)) return s;

  // gid://shopify/Product/123
  const gid = s.match(/^gid:\/\/shopify\/Product\/(\d+)$/);
  if (gid) return gid[1];

  // 1. variant SKU
  if (skuIndex) {
    const hit = skuIndex.get(s.toUpperCase());
    if (hit) return hit;
  }

  // Unknown shape — drop it rather than guess a wrong product.
  return '';
}

/**
 * Per-item behavior for the trailing `days` window.
 * Returns Map<numericProductId, {views, atc, purchases, revenue}>.
 * Only views and atc are consumed by the engine — orders and revenue always
 * come from Shopify (exact, all channels); purchases/revenue are kept here
 * only for the diagnostics in check-ga4.js.
 */
// One paginated itemId report, restricted to a single event.
async function fetchByEvent(days, eventName, metricName) {
  const propertyId = process.env.GA4_PROPERTY_ID;
  const token = await getAccessToken();

  const rows = [];
  let offset = 0;
  const limit = 10000;
  // 10 pages x 10k rows. The 90-day view_item report already returns ~52k item
  // rows on this property, which fills 6 — and hitting the cap does not error,
  // it just drops the least-viewed tail. Four spare pages is cheap insurance
  // against a growing catalogue losing items with no signal anywhere.
  for (let page = 0; page < 10; page++) {
    const res = await ga4Fetch(`${DATA_API}/properties/${propertyId}:runReport`, {
      method: 'POST',
      headers: ga4Headers(token),
      body: JSON.stringify({
        dateRanges: [{ startDate: `${days}daysAgo`, endDate: 'today' }],
        dimensions: [{ name: 'itemId' }],
        metrics: [{ name: metricName }],
        // Restrict to the one event that legitimately produces this metric.
        dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: eventName } } },
        limit,
        offset
      })
    }, REPORT_TIMEOUT_MS);
    const data = await res.json();
    if (!res.ok) throw new Error(`GA4 runReport failed: ${JSON.stringify(data.error || data).slice(0, 200)}`);
    for (const row of data.rows || []) rows.push(row);
    const total = Number(data.rowCount) || 0;
    offset += limit;
    if (offset >= total) break;
  }
  return rows;
}

/**
 * Per-item behaviour for the trailing `days` window.
 * Returns Map<numericProductId, {views, atc}>.
 *
 * Views come ONLY from `view_item` and add-to-carts ONLY from `add_to_cart`,
 * each pinned with an explicit eventName filter. This matters more than it
 * looks: the property also fires `view_item_list` (collection-page
 * impressions) carrying 3.1M item views in 30 days — roughly 6x the 528k real
 * product views. GA4 keeps those in a different metric (`itemsViewedInList`),
 * so the unfiltered read happened to be correct, but one GTM change could
 * start folding listing impressions into product views and inflate every
 * ranking ~7x with no error anywhere. The filter makes that impossible.
 *
 * Orders and revenue are deliberately NOT read from GA4 — Shopify is the exact
 * source for money (GA4 recorded 62 purchase events in 30 days against far
 * more real orders, because a headless checkout does not reliably fire them).
 */
async function fetchItemMetrics(days, skuIndex) {
  const [viewRows, atcRows] = await Promise.all([
    fetchByEvent(days, 'view_item', 'itemsViewed'),
    fetchByEvent(days, 'add_to_cart', 'itemsAddedToCart')
  ]);

  const map = new Map();
  const fold = (rows, key) => {
    for (const row of rows) {
      const nid = ga4ItemIdToProductId(row.dimensionValues?.[0]?.value || '', skuIndex);
      if (!nid) continue;
      const n = Number(row.metricValues?.[0]?.value) || 0;
      if (!n) continue;
      const prev = map.get(nid) || { views: 0, atc: 0 };
      prev[key] += n;
      map.set(nid, prev);
    }
  };
  fold(viewRows, 'views');
  fold(atcRows, 'atc');
  return map;
}

// Cached windows for the rules engine. TTL 1h — nightly runs and previews
// share the same pull; GA4 data itself lags real time by a few hours anyway.
// `windows` comes from the caller (lib/recoSignals.js owns the list) rather
// than being imported — recoSignals requires this module, so importing it back
// would be a cycle. The default keeps this callable on its own.
async function getGa4Windows(skuIndex, windows = [3, 7, 30, 90]) {
  if (!isGa4Configured()) return null;
  try {
    const entries = await Promise.all(windows.map((d) =>
      getServerCache(`ga4:items:${d}d`, () => fetchItemMetrics(d, skuIndex), { ttlMs: 60 * 60 * 1000 })
        .then((map) => ['d' + d, map])
    ));
    return Object.fromEntries(entries);
  } catch (err) {
    console.error('[GA4] Falling back to first-party signals:', err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// PER-DAY item behaviour — the Smart Collections performance view.
//
// Same eventName-pinned reports as fetchByEvent, with `date` as a second
// dimension, so each row is (day, item, count) and history can be rebuilt for
// any trailing window instead of only the rolling 3/7/30d totals. The `date`
// dimension is in the GA property's own timezone (IST for this property),
// which matches the IST day-bucketing used everywhere else in the backend.
// ---------------------------------------------------------------------------
async function fetchDailyByEvent(days, eventName, metricName) {
  const propertyId = process.env.GA4_PROPERTY_ID;
  const token = await getAccessToken();

  const rows = [];
  let offset = 0;
  const limit = 10000;
  for (let page = 0; page < 12; page++) { // days x items rows; 120k cap
    const res = await ga4Fetch(`${DATA_API}/properties/${propertyId}:runReport`, {
      method: 'POST',
      headers: ga4Headers(token),
      body: JSON.stringify({
        dateRanges: [{ startDate: `${days}daysAgo`, endDate: 'today' }],
        dimensions: [{ name: 'date' }, { name: 'itemId' }],
        metrics: [{ name: metricName }],
        dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: eventName } } },
        limit,
        offset
      })
    }, REPORT_TIMEOUT_MS);
    const data = await res.json();
    if (!res.ok) throw new Error(`GA4 daily runReport failed: ${JSON.stringify(data.error || data).slice(0, 200)}`);
    for (const row of data.rows || []) rows.push(row);
    const total = Number(data.rowCount) || 0;
    offset += limit;
    if (offset >= total) break;
  }
  return rows;
}

/**
 * Returns { views, atc }, each Map<'YYYY-MM-DD', Map<numericProductId, n>>,
 * for the trailing `days` window. Null when GA4 is not configured or the
 * report fails — callers fall back or record zeros, never crash.
 */
async function getGa4DailyMaps(skuIndex, days) {
  if (!isGa4Configured()) return null;
  try {
    // The cache key carries whether the SKU index was available: without it
    // the dominant item_id format (variant SKUs) is dropped and the result is
    // near-empty — caching that under the same key would starve every later
    // call for the TTL even after the index finishes building.
    return await getServerCache('ga4:daily:' + days + (skuIndex ? ':sku' : ':nosku'), async () => {
      const [viewRows, atcRows] = await Promise.all([
        fetchDailyByEvent(days, 'view_item', 'itemsViewed'),
        fetchDailyByEvent(days, 'add_to_cart', 'itemsAddedToCart')
      ]);
      const fold = (rows) => {
        const byDate = new Map();
        for (const row of rows) {
          const raw = row.dimensionValues?.[0]?.value || ''; // '20260903'
          const date = raw.length === 8 ? raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6, 8) : null;
          const nid = ga4ItemIdToProductId(row.dimensionValues?.[1]?.value || '', skuIndex);
          const n = Number(row.metricValues?.[0]?.value) || 0;
          if (!date || !nid || !n) continue;
          if (!byDate.has(date)) byDate.set(date, new Map());
          const m = byDate.get(date);
          m.set(nid, (m.get(nid) || 0) + n);
        }
        return byDate;
      };
      return { views: fold(viewRows), atc: fold(atcRows) };
    }, { ttlMs: 6 * 60 * 60 * 1000 });
  } catch (err) {
    console.error('[GA4] Daily maps unavailable:', err.message);
    return null;
  }
}

// Raw report passthrough — used by check-ga4.js to diagnose GTM/GA4 wiring.
async function ga4RunReport(body) {
  const propertyId = process.env.GA4_PROPERTY_ID;
  const token = await getAccessToken();
  const res = await ga4Fetch(`${DATA_API}/properties/${propertyId}:runReport`, {
    method: 'POST',
    headers: ga4Headers(token),
    body: JSON.stringify(body)
  }, REPORT_TIMEOUT_MS);
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data.error || data).slice(0, 300));
  return data;
}

module.exports = { isGa4Configured, getGa4Windows, getGa4DailyMaps, ga4RunReport, ga4ItemIdToProductId };
