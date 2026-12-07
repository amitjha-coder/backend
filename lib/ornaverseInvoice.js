// Customer invoice download for website orders — the same OrnaVerse flow the
// POS uses to print invoices, run server-side with the backend's own service
// account (ORN_USERNAME / ORN_PASSWORD).
//
// WHY A COOKIE SESSION AND NOT lib/ornaverse.js's BEARER TOKEN:
// OrnaVerse's report engine (/Print/Render and FastReport's /_fr/* endpoints)
// only accepts its own ASP.NET cookie session — the same one OrnaVerse's web
// client gets from /Account/Login. The POS (src/lib/ornaverse/session.js)
// authenticates exactly this way. The login dance is:
//   1. GET  /Account/Login            → antiforgery cookie + CSRF-TOKEN
//   2. POST /Account/Login (JSON)     → auth cookies (none = bad credentials)
//   3. GET  /  with the auth cookies  → a fresh CSRF-TOKEN bound to the
//      signed-in identity (the pre-login one is rejected with an empty 400)
// Every later call sends the cookie jar + X-CSRF-TOKEN.
//
// WHERE WEBSITE INVOICES LIVE (confirmed live 2026-11-14):
//   Website orders become OrnaVerse MarketPlace orders (HO-EORD-…), and are
//   invoiced as MarketPlace invoices (document 77, HO-LJ-MM-YY-NNNNN). Those
//   carry the Shopify order id as `marketplace_order_id` (and the order
//   number as `marketplace_order_no`). A small number of website orders are
//   billed at a store instead, as POS invoices (document 54) carrying the
//   Shopify id as `external_order_id` — checked as a fallback.
//
// FLOW FOR ONE DOWNLOAD:
//   <Source>/Invoice/List  EqualityFilter { marketplace_order_id | external_order_id }
//     → the posted (document_status 1) invoice's transaction_id
//   Print/Render  key=<source report key>, opt={"transaction_id":…}, that
//     source's "New Invoice Format" report from DocumentReports/List
//     → FastReport HTML carrying a reportId
//   _fr/preview.exportReport?reportId=…&exportFormat=pdf
//     → the finished PDF, streamed to the customer.
//
// Only the "New Invoice Format" report is ever offered on the website.
// Cancelled invoices (document_status 2) are skipped — OrnaVerse can't render
// them anyway ("An error occurred while generating the report").

const WEBSITE_REPORT_NAME = 'New Invoice Format';
// Fallback report configs if DocumentReports/List is unreachable — values
// confirmed live on 2026-11-14.
const SOURCES = {
  marketplace: {
    listEndpoint: 'Services/MarketPlace/Invoice/List',
    documentId: 77,
    orderIdField: 'marketplace_order_id',
    orderNoField: 'marketplace_order_no',
    reportFallback: {                       // report_id 109
      report_key: 'MarketPlace.MarketPlaceInvoice',
      report_file: 'MarketPlace_Invoice With Header.frx',
      report_folder: 'Common',
      report_sub_folder: '',
    },
  },
  pos: {
    listEndpoint: 'Services/POS/Invoice/List',
    documentId: 54,
    orderIdField: 'external_order_id',
    orderNoField: null,
    reportFallback: {                       // report_id 107
      report_key: 'POS.Invoice',
      report_file: 'Invoice_Lucira With Header Format 2.frx',
      report_folder: 'Common',
      report_sub_folder: '',
    },
  },
};
const DOCUMENT_STATUS_POSTED = 1;
const SESSION_MAX_AGE_MS = 20 * 60 * 1000;      // proactively re-login well before OrnaVerse's own expiry
const REPORT_CACHE_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;

let session = null;          // { cookie, csrf, createdAt }
let loginInFlight = null;    // dedupes concurrent logins
const reportCache = {};      // source → { report, at }

function upstreamBase() {
  const tokenUrl = process.env.ORN_TOKEN_URL;
  if (!tokenUrl) throw new Error('ORN_TOKEN_URL is not configured');
  return tokenUrl.replace(/\/connect\/token\/?$/, '').replace(/\/+$/, '');
}

function timeoutSignal(ms = REQUEST_TIMEOUT_MS) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

function parseSetCookies(response) {
  const raw = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  const pairs = new Map();
  let csrf = null;
  for (const entry of raw) {
    for (const chunk of String(entry).split(/,(?=[^;=]+?=)/)) {
      const pair = chunk.split(';')[0].trim();
      if (!pair || !pair.includes('=')) continue;
      const [name, ...rest] = pair.split('=');
      pairs.set(name.trim(), pair);
      if (name.trim() === 'CSRF-TOKEN') csrf = rest.join('=');
    }
  }
  return { pairs, csrf };
}

async function login() {
  const { ORN_USERNAME, ORN_PASSWORD } = process.env;
  if (!ORN_USERNAME || !ORN_PASSWORD) throw new Error('ORN_USERNAME / ORN_PASSWORD are not configured');
  const base = upstreamBase();

  const loginPage = await fetch(`${base}/Account/Login`, { redirect: 'manual', signal: timeoutSignal() });
  const page = parseSetCookies(loginPage);

  const res = await fetch(`${base}/Account/Login`, {
    method: 'POST',
    redirect: 'manual',
    signal: timeoutSignal(),
    headers: {
      'Content-Type': 'application/json',
      Cookie: [...page.pairs.values()].join('; '),
      ...(page.csrf ? { 'X-CSRF-TOKEN': page.csrf } : {}),
    },
    body: JSON.stringify({ username: ORN_USERNAME, password: ORN_PASSWORD }),
  });
  const auth = parseSetCookies(res);
  if (auth.pairs.size === 0) {
    let detail = '';
    try { const body = await res.json(); detail = body?.Error?.Message || body?.Error?.Code || ''; } catch { /* empty body */ }
    throw new Error(`OrnaVerse login failed${detail ? `: ${detail}` : ''}`);
  }

  const jar = new Map(page.pairs);
  for (const [k, v] of auth.pairs) jar.set(k, v);

  // Fresh CSRF token bound to the signed-in identity.
  const home = await fetch(`${base}/`, {
    redirect: 'manual',
    signal: timeoutSignal(),
    headers: { Cookie: [...jar.values()].join('; ') },
  });
  const authed = parseSetCookies(home);
  for (const [k, v] of authed.pairs) jar.set(k, v);

  return {
    cookie: [...jar.values()].join('; '),
    csrf: authed.csrf ?? auth.csrf ?? page.csrf,
    createdAt: Date.now(),
  };
}

async function getSession({ forceNew = false } = {}) {
  if (!forceNew && session && Date.now() - session.createdAt < SESSION_MAX_AGE_MS) return session;
  if (!loginInFlight) {
    loginInFlight = login()
      .then((s) => { session = s; return s; })
      .finally(() => { loginInFlight = null; });
  }
  return loginInFlight;
}

function isLoginPage(text) {
  return /<title>\s*Login to your account\s*<\/title>/i.test(text || '');
}

function sessionHeaders(s, extra = {}) {
  return { Cookie: s.cookie, ...(s.csrf ? { 'X-CSRF-TOKEN': s.csrf } : {}), ...extra };
}

/**
 * Runs `doFetch(session)` and retries once with a brand-new login if
 * OrnaVerse says the session is no longer valid (401/400/login page/redirect).
 */
async function withSession(doFetch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await getSession({ forceNew: attempt > 0 });
    const res = await doFetch(s);
    const expired = res.status === 401 || res.status === 400 || (res.status >= 300 && res.status < 400);
    if (!expired) return res;
    if (attempt === 0) { session = null; continue; }
    return res;
  }
  return null;
}

async function servicesCall(endpoint, body) {
  const base = upstreamBase();
  const res = await withSession((s) => fetch(`${base}/${endpoint}`, {
    method: 'POST',
    redirect: 'manual',
    signal: timeoutSignal(),
    headers: sessionHeaders(s, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  if (isLoginPage(text)) { session = null; throw new Error(`OrnaVerse session rejected on ${endpoint}`); }
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok || data?.Error) {
    const err = new Error(data?.Error?.Message || `OrnaVerse ${endpoint} failed (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** A source's "New Invoice Format" report config (cached; falls back to known values). */
async function getWebsiteInvoiceReport(sourceKey = 'marketplace') {
  const source = SOURCES[sourceKey];
  if (!source) throw new Error(`Unknown invoice source: ${sourceKey}`);
  const cached = reportCache[sourceKey];
  if (cached && Date.now() - cached.at < REPORT_CACHE_MS) return cached.report;
  try {
    const data = await servicesCall('Services/Administration/DocumentReports/List', {
      document_id: source.documentId,
      is_disabled: false,
    });
    const match = (data?.Entities || []).find(
      (r) => String(r.report_name || '').trim().toLowerCase() === WEBSITE_REPORT_NAME.toLowerCase()
    );
    if (match) {
      reportCache[sourceKey] = { report: match, at: Date.now() };
      return match;
    }
    console.warn(`[ornaverseInvoice] "${WEBSITE_REPORT_NAME}" not configured for ${sourceKey} — using fallback config`);
  } catch (err) {
    console.warn(`[ornaverseInvoice] DocumentReports/List (${sourceKey}) failed — using fallback config:`, err.message);
  }
  return source.reportFallback;
}

async function findInSource(sourceKey, numericId, orderNumber) {
  const source = SOURCES[sourceKey];
  const matchesOrder = (e) =>
    (numericId && Number(e[source.orderIdField]) === numericId) ||
    (orderNumber && source.orderNoField && String(e[source.orderNoField] || '').replace(/^[#\s]+/, '') === orderNumber);

  const lookups = [];
  if (numericId) lookups.push({ [source.orderIdField]: numericId });
  if (orderNumber && source.orderNoField) lookups.push({ [source.orderNoField]: orderNumber });

  for (const filter of lookups) {
    const data = await servicesCall(source.listEndpoint, { Take: 10, EqualityFilter: filter });
    const posted = (data?.Entities || [])
      .filter((e) => matchesOrder(e) && e.document_status === DOCUMENT_STATUS_POSTED)
      .sort((a, b) => (b.transaction_id || 0) - (a.transaction_id || 0));
    if (posted[0]) return posted[0];
  }
  return null;
}

/**
 * The posted (non-cancelled) OrnaVerse invoice for a website order, or null.
 * Looks in MarketPlace invoices first (where website orders are invoiced),
 * then POS invoices (website orders billed at a store).
 * @param {string|number} shopifyOrderId numeric Shopify order id (or its gid)
 * @param {string|number} [orderNumber] Shopify order number, e.g. 3701
 * @returns {Promise<{source:string, transactionId:number, documentNo:string, documentDate:string}|null>}
 */
async function findInvoiceForOrder(shopifyOrderId, orderNumber) {
  const parsedId = Number(String(shopifyOrderId || '').split('/').pop());
  const numericId = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : null;
  const orderNo = orderNumber != null ? String(orderNumber).replace(/^[#\s]+/, '').trim() || null : null;
  if (!numericId && !orderNo) return null;

  for (const sourceKey of ['marketplace', 'pos']) {
    const inv = await findInSource(sourceKey, numericId, orderNo);
    if (inv) {
      return {
        source: sourceKey,
        transactionId: inv.transaction_id,
        documentNo: inv.document_no,
        documentDate: inv.document_date || null,
      };
    }
  }
  return null;
}

/**
 * Batch version for the orders list: one OrnaVerse call per source instead of
 * one per order. Returns Map<numericShopifyOrderId(string), {source, documentNo, documentDate}>
 * containing only orders that have a posted invoice.
 * @param {(string|number)[]} shopifyOrderIds
 */
async function findInvoicesForOrders(shopifyOrderIds) {
  const ids = [...new Set((shopifyOrderIds || [])
    .map((v) => Number(String(v || '').split('/').pop()))
    .filter((n) => Number.isFinite(n) && n > 0))];
  const found = new Map();
  if (ids.length === 0) return found;

  for (const sourceKey of ['marketplace', 'pos']) {
    const remaining = ids.filter((id) => !found.has(String(id)));
    if (remaining.length === 0) break;
    const source = SOURCES[sourceKey];
    const data = await servicesCall(source.listEndpoint, {
      Take: 500,
      Criteria: [[source.orderIdField], 'in', [remaining]],
    });
    const posted = (data?.Entities || [])
      .filter((e) => e.document_status === DOCUMENT_STATUS_POSTED)
      .sort((a, b) => (a.transaction_id || 0) - (b.transaction_id || 0)); // latest wins below
    for (const e of posted) {
      const key = String(Number(e[source.orderIdField]));
      if (!remaining.includes(Number(key))) continue;
      found.set(key, { source: sourceKey, documentNo: e.document_no, documentDate: e.document_date || null });
    }
  }
  return found;
}

/**
 * Renders the invoice in the "New Invoice Format" and returns it as a PDF.
 * @param {number} transactionId
 * @param {'marketplace'|'pos'} [sourceKey] where findInvoiceForOrder found it
 * @returns {Promise<Buffer>}
 */
async function renderInvoicePdf(transactionId, sourceKey = 'marketplace') {
  return renderReportPdf(await getWebsiteInvoiceReport(sourceKey), transactionId);
}

/** Any OrnaVerse document report ({ report_key, report_file, report_folder, report_sub_folder }) as a PDF. */
async function renderReportPdf(report, transactionId) {
  const base = upstreamBase();
  const form = new URLSearchParams({
    key: report.report_key,
    opt: JSON.stringify({ transaction_id: transactionId }),
    reportFile: report.report_file,
    reportFolder: report.report_folder ?? '',
    reportSubFolder: report.report_sub_folder ?? '',
  }).toString();

  // Render + export must use the SAME session: the reportId lives in that
  // session's FastReport cache.
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await getSession({ forceNew: attempt > 0 });
    const renderRes = await fetch(`${base}/Print/Render`, {
      method: 'POST',
      redirect: 'manual',
      signal: timeoutSignal(30000),
      headers: sessionHeaders(s, { 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: form,
    });
    const html = await renderRes.text();

    if (renderRes.status === 401 || renderRes.status === 400 || isLoginPage(html)) {
      session = null;
      continue;
    }
    if (html.trim() === 'An error occurred while generating the report') {
      throw new Error('OrnaVerse could not generate this report');
    }
    if (renderRes.status >= 400) throw new Error(`OrnaVerse Print/Render failed (HTTP ${renderRes.status})`);

    const reportId = html.match(/reportId=([0-9a-f]+)/i)?.[1];
    if (!reportId) throw new Error('OrnaVerse Print/Render returned no reportId');

    const pdfRes = await fetch(
      `${base}/_fr/preview.exportReport?reportId=${encodeURIComponent(reportId)}&exportFormat=pdf`,
      { headers: sessionHeaders(s), signal: timeoutSignal(30000) }
    );
    const pdf = Buffer.from(await pdfRes.arrayBuffer());
    if (!pdfRes.ok || pdf.subarray(0, 5).toString() !== '%PDF-') {
      throw new Error(`OrnaVerse PDF export failed (HTTP ${pdfRes.status})`);
    }
    return pdf;
  }
  throw new Error('OrnaVerse session could not be established for report rendering');
}

// ─────────────────────────────────────────────────────────────────────────────
// Ordered vs delivered specs (weights / diamonds) per item
//
// Ordered  = MarketPlace order line (the item master values the order was
//            placed with — what Inventory/OrderFulfilment shows).
// Delivered = the invoice line, as actually weighed at invoicing.
// Each MarketPlace invoice line names its order line via
// order_transaction_item_id, so items pair exactly (also for multi-item orders).
// Units: gross/net weight in grams, diamond weight in carats.
// ─────────────────────────────────────────────────────────────────────────────

const isInsuranceLine = (l) =>
  /^LJ-INS-/i.test(String(l?.item_code || '')) || /insurance/i.test(String(l?.item_name || ''));

const round = (v, dp = 3) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null;
};

const specsOf = (l) => (l ? {
  pieces: round(l.pieces, 0),
  grossWeight: round(l.weight),
  netWeight: round(l.net_weight),
  diamondPieces: round(l.diamond_pieces, 0),
  diamondWeight: round(l.diamond_weight),
} : null);

const diffOf = (ordered, delivered) => {
  if (!ordered || !delivered) return null;
  const d = (k, dp = 3) => (ordered[k] == null || delivered[k] == null ? null : round(delivered[k] - ordered[k], dp));
  return {
    grossWeight: d('grossWeight'),
    netWeight: d('netWeight'),
    diamondPieces: d('diamondPieces', 0),
    diamondWeight: d('diamondWeight'),
  };
};

/** The live (non-cancelled) MarketPlace order for a Shopify order, or null. */
async function findMarketplaceOrder(numericId, orderNo) {
  const lookups = [];
  if (numericId) lookups.push({ marketplace_order_id: numericId });
  if (orderNo) lookups.push({ marketplace_order_no: orderNo });
  for (const filter of lookups) {
    const data = await servicesCall('Services/MarketPlace/Order/List', { Take: 10, EqualityFilter: filter });
    const live = (data?.Entities || [])
      .filter((e) => e.document_status !== 2 && (
        (numericId && Number(e.marketplace_order_id) === numericId) ||
        (orderNo && String(e.marketplace_order_no || '').replace(/^[#\s]+/, '') === orderNo)))
      .sort((a, b) => (b.transaction_id || 0) - (a.transaction_id || 0));
    if (live[0]) return live[0];
  }
  return null;
}

/**
 * Per-item ordered vs delivered specs for a website order.
 * @param {string|number} shopifyOrderId
 * @param {string|number} [orderNumber]
 * @param {{source:string, transactionId:number}|null} [invoice] result of findInvoiceForOrder, if already known
 * @returns {Promise<{orderDocumentNo:string|null, invoiceDocumentNo:string|null, items: Array}>}
 */
async function getOrderSpecs(shopifyOrderId, orderNumber, invoice) {
  const parsedId = Number(String(shopifyOrderId || '').split('/').pop());
  const numericId = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : null;
  const orderNo = orderNumber != null ? String(orderNumber).replace(/^[#\s]+/, '').trim() || null : null;
  const inv = invoice === undefined ? await findInvoiceForOrder(numericId, orderNo) : invoice;

  const [orderHead, invoiceEntity] = await Promise.all([
    findMarketplaceOrder(numericId, orderNo),
    inv
      ? servicesCall(`Services/${inv.source === 'pos' ? 'POS' : 'MarketPlace'}/Invoice/Retrieve`, { EntityId: inv.transactionId })
          .then((d) => d?.Entity || null)
      : Promise.resolve(null),
  ]);
  const orderEntity = orderHead
    ? (await servicesCall('Services/MarketPlace/Order/Retrieve', { EntityId: orderHead.transaction_id }))?.Entity || null
    : null;

  const orderLines = (orderEntity?.line_items || []).filter((l) => !isInsuranceLine(l));
  const invoiceLines = (invoiceEntity?.line_items || []).filter((l) => !isInsuranceLine(l));
  const invoiceByOrderLine = new Map(
    invoiceLines.filter((l) => l.order_transaction_item_id).map((l) => [l.order_transaction_item_id, l])
  );
  const usedInvoiceLines = new Set();

  const items = orderLines.map((ol) => {
    // Exact pairing via order_transaction_item_id; fall back to same item code.
    let il = invoiceByOrderLine.get(ol.transaction_item_id) || null;
    if (!il) il = invoiceLines.find((l) => !usedInvoiceLines.has(l) && l.item_code && l.item_code === ol.item_code) || null;
    if (il) usedInvoiceLines.add(il);
    const ordered = specsOf(ol);
    const delivered = specsOf(il);
    return {
      itemCode: ol.item_code || il?.item_code || null,
      itemName: ol.item_name || il?.item_name || null,
      ordered,
      delivered,
      difference: diffOf(ordered, delivered),
    };
  });

  // Invoice lines with no order line (e.g. a website order billed at a store): delivered only.
  for (const il of invoiceLines) {
    if (usedInvoiceLines.has(il)) continue;
    items.push({
      itemCode: il.item_code || null,
      itemName: il.item_name || null,
      ordered: null,
      delivered: specsOf(il),
      difference: null,
    });
  }

  return {
    orderDocumentNo: orderEntity?.document_no || orderHead?.document_no || null,
    invoiceDocumentNo: invoiceEntity?.document_no || null,
    items,
  };
}

module.exports = {
  servicesCall,
  renderReportPdf,
  getOrderSpecs,
  findInvoiceForOrder,
  findInvoicesForOrders,
  renderInvoicePdf,
  getWebsiteInvoiceReport,
};
