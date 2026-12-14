// Store credits a website customer can use — credit notes (POS returns), exchange and buyback credit,
// advances paid against orders, scheme balances — read live from OrnaVerse with the backend's service
// session (same one as lib/ornaverseInvoice.js).
//
// CUSTOMER LINK (confirmed live 2026-12-07): OrnaVerse customers carry the Shopify customer id as
// `external_customer_id`, so `POS/Customer/List` with that EqualityFilter finds exactly the right
// party. Mobile numbers are NOT used: one mobile can belong to several OrnaVerse parties, which would
// show another person's credit.
//
// CREDITS: `POS/POSReceiptsSelect/List { party_id }` is the list OrnaVerse's own POS offers when a
// credit is applied or refunded — every open credit with its original amount and remaining
// `balance_amount`. Only rows with a balance left are shown.

const { servicesCall, renderReportPdf } = require('./ornaverseInvoice');

const CACHE_MS = 10 * 60 * 1000;
const partyCache = new Map();   // shopifyCustomerId → { partyId, at }
let companyCache = null;        // { byId: Map, at }
const reportCache = new Map();  // documentId → { report, at }

// What the customer sees for each OrnaVerse document type.
const CREDIT_TYPES = {
  55: { type: 'credit_note', label: 'Credit Note', hint: 'From a return' },
  56: { type: 'exchange', label: 'Exchange Credit', hint: 'From an exchange' },
  97: { type: 'buyback', label: 'Buyback Credit', hint: 'From a buyback' },
  57: { type: 'advance', label: 'Advance', hint: 'Advance paid at the store' },
  125: { type: 'scheme', label: 'Scheme Balance', hint: 'Gold savings scheme' },
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function findPartyId(shopifyCustomerId) {
  const key = String(shopifyCustomerId);
  const hit = partyCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.partyId;
  const data = await servicesCall('Services/POS/Customer/List', {
    Take: 5,
    EqualityFilter: { external_customer_id: Number(shopifyCustomerId) },
  });
  const rows = (data?.Entities || []).filter((e) => String(e.external_customer_id) === key);
  // Ambiguous (several parties claim the same Shopify id) → show nothing rather than guess.
  const partyId = rows.length === 1 ? rows[0].party_id : null;
  if (rows.length > 1) console.warn(`[ornaverseCredits] ${rows.length} OrnaVerse parties share Shopify customer ${key} — not shown`);
  partyCache.set(key, { partyId, at: Date.now() });
  return partyId;
}

async function storeNames() {
  if (companyCache && Date.now() - companyCache.at < CACHE_MS * 6) return companyCache.byId;
  try {
    const data = await servicesCall('Services/Administration/Company/List', { Take: 0 });
    // Customers know the store, not the legal entity: HO's legal name becomes "Lucira Jewelry – Head Office".
    const friendly = (c) => {
      if (c.company_code === 'HO') return 'Lucira Jewelry – Head Office';
      const name = c.mailing_name || c.company_name || '';
      if (!/divinecarat/i.test(name)) return name;
      // e.g. "Divinecarat Lifestyles Private Limited (Kondapur)" → "Lucira Jewelry – Kondapur"
      const place = (c.company_name || '').match(/\(([^)]+)\)/)?.[1];
      return place ? `Lucira Jewelry – ${place}` : 'Lucira Jewelry';
    };
    const byId = new Map((data?.Entities || []).map((c) => [c.company_id, friendly(c)]));
    companyCache = { byId, at: Date.now() };
    return byId;
  } catch (err) {
    console.warn('[ornaverseCredits] Company/List failed:', err.message);
    return companyCache?.byId ?? new Map();
  }
}

/** The printable report for a document type: the "(With Header)" format when there is one. */
async function reportFor(documentId) {
  const hit = reportCache.get(documentId);
  if (hit && Date.now() - hit.at < CACHE_MS * 6) return hit.report;
  const data = await servicesCall('Services/Administration/DocumentReports/List', { document_id: documentId, is_disabled: false });
  const reports = data?.Entities || [];
  const report = reports.find((r) => /with header/i.test(r.report_name || '')) ?? reports[0] ?? null;
  reportCache.set(documentId, { report, at: Date.now() });
  return report;
}

/**
 * Open credits for a Shopify customer.
 * @returns {Promise<{ linked: boolean, total: number, credits: object[] }>}
 */
async function getCustomerCredits(shopifyCustomerId) {
  const partyId = await findPartyId(shopifyCustomerId);
  if (!partyId) return { linked: false, total: 0, credits: [] };

  const [data, stores, history] = await Promise.all([
    servicesCall('Services/POS/POSReceiptsSelect/List', { party_id: partyId }),
    storeNames(),
    // Context only (notes on receipts, which order an advance is attached to) — never blocks the list.
    servicesCall('Services/Reports/CustomerHistory/GetPartyTransactions', { party_id: partyId }).catch((err) => {
      console.warn('[ornaverseCredits] GetPartyTransactions failed:', err.message);
      return null;
    }),
  ]);
  const receiptNotes = new Map((history?.Receipts || []).map((r) => [r.transaction_id, r.narration || null]));
  // An advance attached to an order shows up in that order's receipt_details (ref_transaction_id = the advance).
  const linkedOrders = new Map();
  for (const o of [...(history?.Orders || []), ...(history?.Invoices || [])]) {
    for (const rd of o.receipt_details || []) {
      if (rd.ref_transaction_id) {
        linkedOrders.set(rd.ref_transaction_id, {
          documentNo: o.document_no,
          kind: o.document_id === 53 ? 'order' : 'invoice',
          total: round2(o.net_amount),
          due: round2(o.balance_amount),
          deliveryDate: o.delivery_date || null,
        });
      }
    }
  }
  const credits = (data?.Entities || [])
    .filter((r) => r.party_id === partyId && round2(r.balance_amount) > 0)
    .map((r) => {
      const kind = CREDIT_TYPES[r.document_id] ?? { type: 'other', label: r.document_name || 'Credit', hint: null };
      return {
        id: r.transaction_id,
        documentId: r.document_id,
        documentNo: r.document_no,
        documentDate: r.document_date,
        type: kind.type,
        label: kind.label,
        hint: kind.hint,
        amount: round2(r.amount),
        balance: round2(r.balance_amount),
        store: stores.get(r.company_id) ?? null,
        note: receiptNotes.get(r.transaction_id) || null,
        linkedTo: linkedOrders.get(r.transaction_id) ?? null,
        downloadable: r.document_id !== 125,
      };
    })
    .sort((a, b) => new Date(b.documentDate) - new Date(a.documentDate));

  return { linked: true, total: round2(credits.reduce((t, c) => t + c.balance, 0)), credits };
}

/** PDF of one of the customer's own credits (refused for any document that isn't in their list). */
async function renderCreditPdf(shopifyCustomerId, transactionId) {
  const { credits } = await getCustomerCredits(shopifyCustomerId);
  const credit = credits.find((c) => String(c.id) === String(transactionId));
  if (!credit) {
    const err = new Error('Credit not found');
    err.statusCode = 404;
    throw err;
  }
  const report = await reportFor(credit.documentId);
  if (!report) {
    const err = new Error('No printable format for this credit');
    err.statusCode = 404;
    throw err;
  }
  return { pdf: await renderReportPdf(report, credit.id), credit };
}

module.exports = { getCustomerCredits, renderCreditPdf };
