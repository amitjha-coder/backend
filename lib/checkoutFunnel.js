/**
 * Checkout funnel report — PDP view -> ATC click -> added -> cart -> checkout
 * -> shipping -> pay now -> purchase, read from GA4 with Shopify orders as the
 * exact purchase count.
 *
 * Which GA4 signal backs each stage (verified against property 478308692):
 *   view_item          productView dataLayer push on the PDP
 *   atc_click          promoClick creative_name "add to cart cta" — GA4 stores
 *                      promoClick as select_promotion, so it is read through
 *                      the item-promotion dimensions. promo_id names the button:
 *                      "header sticky cta" / "pdp page cta" / "bottom sticky cta".
 *                      It fires BEFORE the login gate, so atc_click vs
 *                      add_to_cart is the cost of the guest login wall.
 *   add_to_cart        addToCart push, only after the item is really in the cart
 *   view_cart          cart page
 *   begin_checkout     "Proceed to checkout" (fires on shipping page mount; its
 *                      companion "Begin checkout cta" promoClick is 1:1 with it)
 *   add_shipping_info  "Continue to payment" click on the shipping page
 *   add_payment_info   "Pay now" click on the payment page
 *   purchase           success page — UNDER-COUNTS (headless checkout loses
 *                      some), so Shopify website orders are returned alongside.
 *
 * "clicks" = event count, "sessions" = sessions in which the event fired.
 * Sessions are distinct counts: they are never summed across days or buttons,
 * every total is its own GA4 query.
 */

const { ga4RunReport, isGa4Configured } = require('./ga4');
const { shopifyAdminRestFetch } = require('./shopify');
const { getServerCache, invalidateCache } = require('./cache');
const { CHANNEL_GROUP_DIMS, GROUP_NAMES, RULES, UNMATCHED, classifyChannelGroup } = require('./channelGroups');

const FUNNEL_EVENTS = [
  'view_item',
  'add_to_cart',
  'view_cart',
  'begin_checkout',
  'add_shipping_info',
  'add_payment_info',
  'purchase',
  // Not a funnel step — reported per segment beside the funnel (Signups column).
  'signup',
];

// Discovery and intent signals around the funnel — totals only (KPI strip).
const DISCOVERY_EVENTS = ['view_search_results', 'view_item_list', 'select_item', 'add_to_wishlist', 'remove_from_cart', 'login'];

const ATC_CREATIVE = 'add to cart cta';

// Session-scoped dimensions the breakdown table can split by. All of them are
// compatible with both the event report and the item-promotion report.
const BREAKDOWNS = {
  channel: 'sessionDefaultChannelGroup',
  sourceMedium: 'sessionSourceMedium',
  campaign: 'sessionCampaignName',
  device: 'deviceCategory',
  city: 'city',
  newVsReturning: 'newVsReturning',
  landingPage: 'landingPage',
};

// Breakdowns built here from several GA4 dimensions rather than read from one:
// each GA4 row is mapped to a group by `keyOf` and the rows of a group are
// added up. Sessions add up because every dimension is session-scoped (a
// session has one source / medium / campaign). Lucira's own channel grouping
// lives in lib/channelGroups.js.
const DERIVED_BREAKDOWNS = {
  channelGroup: {
    dims: CHANNEL_GROUP_DIMS,
    keyOf: classifyChannelGroup,
    groups: GROUP_NAMES, // always listed, even at zero
    rules: RULES,
    other: UNMATCHED, // pinned last, kept out of the insights
    members: 8, // top source / medium / campaign rows kept per group
  },
};
// Rows a 4-dimension report can return (GA4 caps a request at 250k). One
// month is ~1.3k source x medium x campaign combos, x8 funnel events.
const DERIVED_LIMIT = 250000;

// Same app filter as GET /api/admin/orders: the headless storefront app, plus
// blank app_id (admin/manual). 283870494721 is the Gokwik theme checkout.
const WEBSITE_APP_ID = '307193511937';

const eventFilter = {
  filter: { fieldName: 'eventName', inListFilter: { values: FUNNEL_EVENTS } },
};
const atcFilter = {
  filter: {
    fieldName: 'itemPromotionCreativeName',
    stringFilter: { matchType: 'EXACT', value: ATC_CREATIVE },
  },
};

const num = (v) => Number(v) || 0;
const gaDate = (raw) => (raw && raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}` : raw);
const emptyStage = () => ({ clicks: 0, sessions: 0 });
// Adds a row's counts onto a stage. Plain dimensions give one row per key, so
// this only sums for derived breakdowns, where many rows share a group.
const addStage = (stage, row) => ({
  clicks: (stage?.clicks || 0) + num(row.metricValues[0].value),
  sessions: (stage?.sessions || 0) + num(row.metricValues[1].value),
});

function eventReport(range, dims, limit = 10000) {
  return ga4RunReport({
    dateRanges: [range],
    dimensions: [...dims.map((name) => ({ name })), { name: 'eventName' }],
    metrics: [{ name: 'eventCount' }, { name: 'sessions' }],
    dimensionFilter: eventFilter,
    limit,
  });
}

function atcReport(range, dims, limit = 10000) {
  return ga4RunReport({
    dateRanges: [range],
    dimensions: dims.map((name) => ({ name })),
    metrics: [{ name: 'itemsClickedInPromotion' }, { name: 'sessions' }],
    dimensionFilter: atcFilter,
    limit,
  });
}

// rows of [...dims, eventName] -> Map<dimKey, {stageKey: {clicks, sessions}}>
function foldEvents(data, dimCount, keyOf = (vals) => vals.join('|')) {
  const out = new Map();
  for (const row of data.rows || []) {
    const vals = (row.dimensionValues || []).map((d) => d.value);
    const key = dimCount ? keyOf(vals.slice(0, dimCount)) : '';
    const ev = vals[dimCount];
    if (!out.has(key)) out.set(key, {});
    out.get(key)[ev] = addStage(out.get(key)[ev], row);
  }
  return out;
}

function foldAtc(data, dimCount, keyOf = (vals) => vals.join('|')) {
  const out = new Map();
  for (const row of data.rows || []) {
    const vals = (row.dimensionValues || []).map((d) => d.value);
    const key = dimCount ? keyOf(vals.slice(0, dimCount)) : '';
    out.set(key, addStage(out.get(key), row));
  }
  return out;
}

function stagesFrom(events = {}, atc) {
  const s = { atc_click: atc || emptyStage() };
  for (const ev of FUNNEL_EVENTS) s[ev] = events[ev] || emptyStage();
  return s;
}

// Paid, non-cancelled website orders in [start, end] (IST calendar days).
async function fetchWebsiteOrders(start, end) {
  const orders = [];
  let sinceId = 0;
  for (let page = 0; page < 20; page++) {
    const params = {
      status: 'any',
      financial_status: 'paid,partially_paid',
      limit: 250,
      created_at_min: `${start}T00:00:00+05:30`,
      created_at_max: `${end}T23:59:59+05:30`,
      fields: 'id,created_at,app_id,cancelled_at,cancel_reason,total_price,note_attributes',
    };
    if (sinceId) params.since_id = sinceId;
    const { data } = await shopifyAdminRestFetch('orders.json', params);
    const batch = data.orders || [];
    orders.push(...batch);
    if (batch.length < 250) break;
    sinceId = Math.max(...batch.map((o) => o.id));
  }
  return orders.filter((o) => {
    const appId = String(o.app_id || '');
    const cancelled = !!o.cancelled_at || !!o.cancel_reason;
    return (appId === WEBSITE_APP_ID || appId === '' || appId === 'null') && !cancelled;
  });
}

function summariseOrders(orders) {
  const daily = {};
  const gateways = {};
  let revenue = 0;
  for (const o of orders) {
    // created_at is already in the shop timezone (IST), so the date prefix is
    // the IST calendar day — the same bucketing GA4 uses for this property.
    const day = String(o.created_at).slice(0, 10);
    const amount = num(o.total_price);
    revenue += amount;
    daily[day] = daily[day] || { orders: 0, revenue: 0 };
    daily[day].orders += 1;
    daily[day].revenue += amount;
    const gw = (o.note_attributes || []).find((a) => a.name === 'payment_gateway')?.value || 'Other';
    gateways[gw] = gateways[gw] || { orders: 0, revenue: 0 };
    gateways[gw].orders += 1;
    gateways[gw].revenue += amount;
  }
  return { orders: orders.length, revenue: Math.round(revenue), daily, gateways };
}

async function safeOrders(start, end) {
  try {
    return summariseOrders(await fetchWebsiteOrders(start, end));
  } catch (err) {
    console.error('[Funnel] Shopify orders unavailable:', err.message);
    return null;
  }
}

function shiftDays(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function previousRange(start, end) {
  const len = Math.round((new Date(`${end}T00:00:00Z`) - new Date(`${start}T00:00:00Z`)) / 86400000) + 1;
  return { startDate: shiftDays(start, -len), endDate: shiftDays(start, -1) };
}

// The checkout pages themselves (page_view based). Reaching a page and clicking
// its CTA are different things — /checkout/cart is opened by ~2x the sessions
// that fire view_cart — so the page card reports both.
const CHECKOUT_PAGES = ['/checkout/cart', '/checkout/shipping', '/checkout/payment', '/success', '/failure'];

async function buildPages(range) {
  const data = await ga4RunReport({
    dateRanges: [range],
    dimensions: [{ name: 'pagePath' }],
    metrics: [{ name: 'screenPageViews' }, { name: 'sessions' }, { name: 'userEngagementDuration' }, { name: 'totalUsers' }],
    dimensionFilter: { filter: { fieldName: 'pagePath', inListFilter: { values: CHECKOUT_PAGES } } },
  });
  const out = {};
  for (const path of CHECKOUT_PAGES) out[path] = { views: 0, sessions: 0, users: 0, engagementSec: 0 };
  for (const row of data.rows || []) {
    const m = row.metricValues.map((v) => num(v.value));
    out[row.dimensionValues[0].value] = { views: m[0], sessions: m[1], engagementSec: m[2], users: m[3] };
  }
  return out;
}

// Sum of each event's `value` param (cart value in INR) — the money passing
// through each step. Repeated events (Pay now retries) repeat their value, so
// the page divides by event count to get an average cart value.
async function buildValues(range) {
  const data = await ga4RunReport({
    dateRanges: [range],
    dimensions: [{ name: 'eventName' }],
    metrics: [{ name: 'eventValue' }, { name: 'eventCount' }],
    dimensionFilter: eventFilter,
  });
  const out = {};
  for (const row of data.rows || []) {
    out[row.dimensionValues[0].value] = { value: Math.round(num(row.metricValues[0].value)), count: num(row.metricValues[1].value) };
  }
  return out;
}

// Per product: ATC clicks (promo_name is the product title) joined by name to
// the GA4 item metrics. Shows which products attract clicks but never get
// added, and which get added but stall at checkout.
const NON_PRODUCT_ITEMS = new Set(['Insurance']);

async function buildProducts(range, limit = 30) {
  const [promo, adds] = await Promise.all([
    ga4RunReport({
      dateRanges: [range],
      dimensions: [{ name: 'itemPromotionName' }],
      metrics: [{ name: 'itemsClickedInPromotion' }],
      dimensionFilter: atcFilter,
      orderBys: [{ metric: { metricName: 'itemsClickedInPromotion' }, desc: true }],
      limit,
    }),
    ga4RunReport({
      dateRanges: [range],
      dimensions: [{ name: 'itemName' }],
      metrics: [{ name: 'itemsAddedToCart' }],
      orderBys: [{ metric: { metricName: 'itemsAddedToCart' }, desc: true }],
      limit,
    }),
  ]);
  const clicks = new Map((promo.rows || []).map((r) => [r.dimensionValues[0].value, num(r.metricValues[0].value)]));
  const names = [...new Set([...clicks.keys(), ...(adds.rows || []).map((r) => r.dimensionValues[0].value)])]
    .filter((n) => n && n !== '(not set)' && !NON_PRODUCT_ITEMS.has(n));
  if (!names.length) return [];

  const items = await ga4RunReport({
    dateRanges: [range],
    dimensions: [{ name: 'itemName' }],
    metrics: [{ name: 'itemsViewed' }, { name: 'itemsAddedToCart' }, { name: 'itemsCheckedOut' }, { name: 'itemsPurchased' }],
    dimensionFilter: { filter: { fieldName: 'itemName', inListFilter: { values: names } } },
    limit: names.length,
  });
  const byName = new Map((items.rows || []).map((r) => [r.dimensionValues[0].value, r.metricValues.map((v) => num(v.value))]));
  return names.map((name) => {
    const m = byName.get(name) || [0, 0, 0, 0];
    return { name, views: m[0], atcClicks: clicks.get(name) || 0, added: m[1], checkedOut: m[2], purchased: m[3] };
  }).sort((a, b) => b.atcClicks - a.atcClicks || b.added - a.added);
}

async function discoveryReport(range) {
  const data = await ga4RunReport({
    dateRanges: [range],
    dimensions: [{ name: 'eventName' }],
    metrics: [{ name: 'eventCount' }, { name: 'sessions' }],
    dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: DISCOVERY_EVENTS } } },
  });
  const out = {};
  for (const ev of DISCOVERY_EVENTS) out[ev] = emptyStage();
  for (const row of data.rows || []) {
    out[row.dimensionValues[0].value] = { clicks: num(row.metricValues[0].value), sessions: num(row.metricValues[1].value) };
  }
  return out;
}

async function buildSummary(range) {
  const [ev, atc, atcByCta, traffic, discovery] = await Promise.all([
    eventReport(range, []),
    atcReport(range, []),
    atcReport(range, ['itemPromotionId']),
    trafficReport(range, []),
    discoveryReport(range),
  ]);
  const totals = stagesFrom(foldEvents(ev, 0).get(''), foldAtc(atc, 0).get(''));
  const ctas = {};
  for (const [cta, v] of foldAtc(atcByCta, 1)) ctas[cta] = v;
  return { totals, ctas, traffic: traffic.get('') || { sessions: 0, users: 0 }, discovery };
}

// Sign-in prompts, first-party (user_tracking). Each prompt logs a `<x>_view`
// row when shown; REGISTER / LOGIN rows carry the prompt that produced them in
// `rewardSource`. Views are counted as distinct sessions (two-stage group, so
// ~100k scratch-card sessions never build one giant array). Counts only — the
// REGISTER rows hold names / emails / phones, none of which leave this query.
const PROMPT_VIEW_TYPES = {
  atc_login_view: 'atc_login',
  scratch_card_view: 'scratch_card',
  spin_wheel_view: 'spin_wheel',
  unlock_coupon_view: 'unlock_coupon',
  cart_login_view: 'cart_login',
};

async function countPrompts(db, start, end) {
  if (!db) return null;
  const timestamp = { $gte: new Date(`${start}T00:00:00+05:30`), $lt: new Date(`${shiftDays(end, 1)}T00:00:00+05:30`) };
  try {
    const col = db.collection('user_tracking');
    const [views, auth] = await Promise.all([
      col.aggregate([
        { $match: { type: { $in: Object.keys(PROMPT_VIEW_TYPES) }, timestamp } },
        { $group: { _id: { type: '$type', session: '$sessionId' }, n: { $sum: 1 } } },
        { $group: { _id: '$_id.type', sessions: { $sum: 1 }, views: { $sum: '$n' } } },
      ], { allowDiskUse: true }).toArray(),
      col.aggregate([
        { $match: { type: { $in: ['REGISTER', 'LOGIN'] }, timestamp } },
        { $group: { _id: { type: '$type', source: '$rewardSource' }, n: { $sum: 1 } } },
      ]).toArray(),
    ]);
    const out = {};
    const slot = (key) => (out[key] = out[key] || { views: 0, sessions: 0, signups: 0, logins: 0 });
    for (const v of views) Object.assign(slot(PROMPT_VIEW_TYPES[v._id]), { views: v.views, sessions: v.sessions });
    for (const a of auth) slot(a._id.source || 'unknown')[a._id.type === 'REGISTER' ? 'signups' : 'logins'] += a.n;
    return out;
  } catch (err) {
    console.error('[Funnel] Sign-in prompts unavailable:', err.message);
    return null;
  }
}

// First-party signups: REGISTER rows the storefront writes to user_tracking
// (routes/tracking.js). They carry no source/device, so they give the exact
// website total that GA4's per-segment `signup` counts are checked against.
async function countDbSignups(db, start, end) {
  if (!db) return null;
  try {
    return await db.collection('user_tracking').countDocuments({
      type: 'REGISTER',
      timestamp: { $gte: new Date(`${start}T00:00:00+05:30`), $lt: new Date(`${shiftDays(end, 1)}T00:00:00+05:30`) },
    });
  } catch (err) {
    console.error('[Funnel] DB signups unavailable:', err.message);
    return null;
  }
}

async function buildDaily(range) {
  const [ev, atc] = await Promise.all([eventReport(range, ['date']), atcReport(range, ['date'])]);
  const evMap = foldEvents(ev, 1, (v) => gaDate(v[0]));
  const atcMap = foldAtc(atc, 1, (v) => gaDate(v[0]));
  const days = [];
  for (let d = range.startDate; d <= range.endDate; d = shiftDays(d, 1)) {
    days.push({ date: d, stages: stagesFrom(evMap.get(d), atcMap.get(d)) });
  }
  return days;
}

// All sessions (no event filter) — the denominator for signup rate and the
// "sessions" rate mode. Without dims it is the site total. `onRow` sees each
// raw row (derived breakdowns use it to list a group's top members). Users are
// only exact per plain-dimension key; a derived group's user sum can double
// count, and nothing reads it.
async function trafficReport(range, dims, { keyOf = (vals) => vals.join('|'), limit = 10000, onRow } = {}) {
  const data = await ga4RunReport({
    dateRanges: [range],
    dimensions: dims.map((name) => ({ name })),
    metrics: [{ name: 'sessions' }, { name: 'totalUsers' }],
    limit,
  });
  const out = new Map();
  for (const row of data.rows || []) {
    const vals = (row.dimensionValues || []).map((d) => d.value);
    const key = dims.length ? keyOf(vals) : '';
    const cur = out.get(key) || { sessions: 0, users: 0 };
    const sessions = num(row.metricValues[0].value);
    out.set(key, { sessions: cur.sessions + sessions, users: cur.users + num(row.metricValues[1].value) });
    if (onRow) onRow(key, vals, sessions);
  }
  return out;
}

/**
 * Segment x stage rows for the breakdown table. `spec` is a plain GA4
 * dimension ({ dims: [name] }) or a derived breakdown (DERIVED_BREAKDOWNS),
 * which also gets every group listed, its rule, and its top members.
 */
async function buildBreakdown(range, spec, maxRows = 100) {
  const { dims, keyOf, groups, rules, other, members: memberCount } = spec;
  const limit = keyOf ? DERIVED_LIMIT : 10000;
  // group -> Map<"source|medium|campaign", member>. Merged on those three:
  // GA4's default channel (the 4th dim) can split one campaign across rows,
  // e.g. a YouTube campaign under both Paid Video and Paid Search.
  const members = new Map();
  const onRow = memberCount
    ? (key, vals, sessions) => {
      if (!members.has(key)) members.set(key, new Map());
      const id = vals.slice(0, 3).join('|');
      const m = members.get(key).get(id) || { source: vals[0], medium: vals[1], campaign: vals[2], sessions: 0 };
      m.sessions += sessions;
      members.get(key).set(id, m);
    }
    : undefined;
  const [ev, atc, traffic] = await Promise.all([
    eventReport(range, dims, limit),
    atcReport(range, dims, limit),
    trafficReport(range, dims, { keyOf, limit, onRow }),
  ]);
  const evMap = foldEvents(ev, dims.length, keyOf);
  const atcMap = foldAtc(atc, dims.length, keyOf);
  const keys = new Set([...(groups || []), ...evMap.keys(), ...atcMap.keys()]);
  const rows = [...keys].map((key) => ({
    key,
    sessions: traffic.get(key)?.sessions || 0,
    stages: stagesFrom(evMap.get(key), atcMap.get(key)),
    ...(rules ? { rule: rules[key] } : {}),
    ...(other && key === other ? { other: true } : {}),
    ...(memberCount
      ? { members: [...(members.get(key)?.values() || [])].sort((a, b) => b.sessions - a.sessions).slice(0, memberCount) }
      : {}),
  }));
  // Rank by funnel entry (ATC-click sessions), then product views, then
  // sessions; a derived breakdown's catch-all row always goes last.
  rows.sort((a, b) =>
    !!a.other - !!b.other ||
    b.stages.atc_click.sessions - a.stages.atc_click.sessions ||
    b.stages.view_item.sessions - a.stages.view_item.sessions ||
    b.sessions - a.sessions);
  return { rows: rows.slice(0, maxRows), totalRows: rows.length, ...(groups ? { groups } : {}) };
}

/**
 * Full report for the admin Checkout Funnel page. Cached 10 min per
 * (range, breakdown) — GA4 itself lags a few hours, and the page re-requests
 * on every filter change.
 */
async function getCheckoutFunnel({ start, end, breakdown = 'channel', fresh = false, db = null }) {
  if (!isGa4Configured()) throw new Error('GA4 is not configured on the backend');
  const derived = Object.hasOwn(DERIVED_BREAKDOWNS, breakdown) ? DERIVED_BREAKDOWNS[breakdown] : null;
  const breakdownKey = derived || Object.hasOwn(BREAKDOWNS, breakdown) ? breakdown : 'channel';
  const dimension = derived ? derived.dims.join('+') : BREAKDOWNS[breakdownKey];
  const spec = derived || { dims: [dimension] };
  const range = { startDate: start, endDate: end };
  const prev = previousRange(start, end);

  const cacheKey = `funnel:${start}:${end}:${breakdownKey}`;
  if (fresh) invalidateCache(cacheKey);
  return getServerCache(cacheKey, async () => {
    const [current, previous, daily, breakdownRows, devices, orders, prevOrders, pages, prevPages, values, products, dbSignups, prevDbSignups, prompts, prevPrompts] = await Promise.all([
      buildSummary(range),
      buildSummary(prev),
      buildDaily(range),
      buildBreakdown(range, spec),
      dimension === BREAKDOWNS.device ? null : buildBreakdown(range, { dims: [BREAKDOWNS.device] }, 5),
      safeOrders(start, end),
      safeOrders(prev.startDate, prev.endDate),
      buildPages(range),
      buildPages(prev),
      buildValues(range),
      buildProducts(range),
      countDbSignups(db, start, end),
      countDbSignups(db, prev.startDate, prev.endDate),
      countPrompts(db, start, end),
      countPrompts(db, prev.startDate, prev.endDate),
    ]);
    return {
      range: { start, end },
      previousRange: { start: prev.startDate, end: prev.endDate },
      totals: current.totals,
      previousTotals: previous.totals,
      traffic: current.traffic,
      previousTraffic: previous.traffic,
      signups: { db: dbSignups, previousDb: prevDbSignups },
      prompts,
      previousPrompts: prevPrompts,
      discovery: current.discovery,
      previousDiscovery: previous.discovery,
      ctas: current.ctas,
      previousCtas: previous.ctas,
      daily,
      breakdown: { key: breakdownKey, dimension, ...breakdownRows },
      devices: (devices || breakdownRows).rows,
      orders,
      previousOrders: prevOrders,
      pages,
      previousPages: prevPages,
      values,
      products,
      generatedAt: new Date().toISOString(),
    };
  }, { ttlMs: 10 * 60 * 1000 });
}

module.exports = { getCheckoutFunnel, BREAKDOWNS, DERIVED_BREAKDOWNS };
