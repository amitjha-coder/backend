/**
 * Server-side pricing for Lock & Key (DGRP): never trust the browser for money.
 *
 * priceVariantForDgrp(variantGid) returns what the server says a variant costs and weighs,
 * using the same sources as the cart (lib/cartPricing.js repriceItems): the variant's
 * DI-GoldPrice variant_config priced with lib/priceEngine.js and the shop's metal rates, plus the
 * live Shopify variant price (what the product page shows and checkout charges).
 *
 * currentRateForPurity(purity) is today's gold rate for that purity from the same metal rates,
 * so the locked rate and today's rate are always compared like for like (14KT vs 14KT).
 */

const { shopifyAdminFetch, getShopPricingData } = require('./shopify');
const { calculatePriceBreakup } = require('./priceEngine');

const VARIANT_QUERY = `
  query ($id: ID!) {
    node(id: $id) {
      ... on ProductVariant {
        id
        sku
        title
        price
        variant_config: metafield(namespace: "DI-GoldPrice", key: "variant_config") { value }
        product { id title handle productType tags collections(first: 50) { nodes { handle } } }
      }
    }
  }
`;

/** Same rule as the product page's isGoldCoinProduct (ProductPageClient.jsx): coins/bars/bullion. */
function isGoldCoin(product = {}) {
  const tags = (product.tags || []).map((t) => String(t).toLowerCase().replace(/[-_]/g, ' '));
  const handles = (product.collections?.nodes || []).map((c) => String(c?.handle || '').toLowerCase());
  const title = String(product.title || '').toLowerCase();
  const handle = String(product.handle || '').toLowerCase();
  const type = String(product.productType || '').toLowerCase();
  return (
    handles.some((h) => h.includes('gold-coin')) ||
    tags.some((s) => s.includes('gold coin') || s === 'coin' || s === 'coins' || s.includes('gold bar') || s.includes('gold bullion')) ||
    title.includes('coin') || handle.includes('coin') || type.includes('coin')
  );
}

/**
 * { ok: true, variantId, sku, title, productId, productTitle, shopifyPrice, breakupTotal,
 *   metalWeight, ratePerGram, purity, metalType, isDiamond, diamondCarat }
 * or { ok: false, status, error }.
 */
async function priceVariantForDgrp(variantGid) {
  let node;
  try {
    const data = await shopifyAdminFetch(VARIANT_QUERY, { id: variantGid });
    node = data?.node;
  } catch {
    return { ok: false, status: 503, error: 'Could not check the price right now. Please try again.' };
  }
  if (!node?.id) return { ok: false, status: 400, error: 'Product variant not found' };
  if (isGoldCoin(node.product)) return { ok: false, status: 400, error: 'Lock & Key is not available on gold coins' };

  let config = null;
  try {
    config = node.variant_config?.value ? JSON.parse(node.variant_config.value) : null;
  } catch {
    config = null;
  }
  if (!config) {
    return { ok: false, status: 400, error: 'Gold weight is not available for this piece, so Lock & Key cannot be booked' };
  }

  let breakup;
  try {
    const { metalRates, stonePricingDB } = await getShopPricingData();
    breakup = calculatePriceBreakup(config, metalRates, stonePricingDB);
  } catch {
    return { ok: false, status: 503, error: 'Could not check the price right now. Please try again.' };
  }

  const metalType = String(breakup?.metal?.metal_type || config.metal_type || '').toLowerCase();
  const metalWeight = Number(breakup?.metal?.weight || 0);
  const ratePerGram = Number(breakup?.metal?.rate_per_gram || 0);
  if (metalType.includes('platinum') || metalType === 'plt' || metalType.includes('silver')) {
    return { ok: false, status: 400, error: 'Lock & Key is available on gold jewelry only' };
  }
  if (!(metalWeight > 0)) {
    return { ok: false, status: 400, error: 'Gold weight is not available for this piece, so Lock & Key cannot be booked' };
  }
  if (!(ratePerGram > 0)) {
    return { ok: false, status: 503, error: 'Today\'s gold rate is not available. Please try again later.' };
  }

  return {
    ok: true,
    variantId: node.id,
    sku: node.sku || '',
    title: node.title || '',
    productId: node.product?.id || '',
    productTitle: node.product?.title || '',
    shopifyPrice: Number(node.price || 0),
    breakupTotal: Number(breakup.total || 0),
    metalWeight,
    ratePerGram,
    goldPrice: Number(breakup?.metal?.cost || 0),
    makingCharges: Number(breakup?.making_charges?.final || 0),
    diamondCharges: Number(breakup?.diamond?.final || 0),
    gst: Number(breakup?.gst?.amount || 0),
    purity: breakup.metal.purity || config.purity || '',
    metalType: breakup.metal.metal_type || config.metal_type || 'Gold',
    isDiamond: Number(breakup?.diamond?.final || 0) > 0 || Number(breakup?.diamond?.pcs || 0) > 0,
    diamondPcs: Number(breakup?.diamond?.pcs || 0),
    diamondCarat: Number(breakup?.diamond?.carat || 0),
  };
}

/**
 * True when the browser's price matches the server's price (within ₹1). The live Shopify price is
 * what the product page shows and checkout charges, so it is the price when it exists; the
 * computed breakup total is only used when Shopify has no price (customers can't pick the lower).
 */
function priceMatches(clientPrice, priced) {
  const p = Number(clientPrice || 0);
  const server = Number(priced.shopifyPrice) > 0 ? Number(priced.shopifyPrice) : Number(priced.breakupTotal);
  return server > 0 && Math.abs(server - p) <= 1;
}

/** Today's gold rate per gram for a purity such as "14KT" or "14K" (null when unavailable: never guessed). */
async function currentRateForPurity(purity) {
  // Normalize "14KT" / "18KT" / "14K Gold" -> "14k" / "18k" to match shop metalRates keys (gold_price_14k).
  const normalized = String(purity || '').toLowerCase().replace(/\s+/g, '');
  const karatMatch = normalized.match(/^(\d+)kt?/) || normalized.match(/(\d+)kt?/);
  const puritySlug = karatMatch ? `${karatMatch[1]}k` : normalized.replace(/kt$/, 'k');
  const key = `gold_price_${puritySlug}`;
  try {
    const { metalRates } = await getShopPricingData();
    const rate = Number(metalRates?.[key]);
    return rate > 0 ? Math.round(rate) : null;
  } catch {
    return null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const FREE_CANCEL_WINDOW_MS = 48 * 60 * 60 * 1000;
const DEFAULT_GRACE_DAYS = 10;

function getDgrpGraceDays() {
  if (process.env.DGRP_GRACE_DAYS === undefined || process.env.DGRP_GRACE_DAYS === '') {
    return DEFAULT_GRACE_DAYS;
  }
  const g = Number.parseInt(process.env.DGRP_GRACE_DAYS, 10);
  return Number.isFinite(g) && g >= 0 ? g : DEFAULT_GRACE_DAYS;
}

/** Calendar day in IST as a UTC midnight timestamp, so day boundaries ignore server timezone. */
function istDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const [y, m, day] = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).split('-').map(Number);
  return Date.UTC(y, m - 1, day);
}

/** End of the due day in IST (23:59:59.999 IST) for an installment due date. */
function dueEndMsIST(dueDate) {
  const dueDay = istDay(dueDate);
  if (dueDay === null) return null;
  return dueDay + DAY_MS - IST_OFFSET_MS - 1;
}

/** End of the grace period day in IST (23:59:59.999 IST) for an installment due date. */
function graceEndMsIST(dueDate, graceDays = getDgrpGraceDays()) {
  const dueDay = istDay(dueDate);
  if (dueDay === null) return null;
  return dueDay + (graceDays + 1) * DAY_MS - IST_OFFSET_MS - 1;
}

function isInstallmentPastDue(ins, now = new Date()) {
  if (!ins || Number(ins.installment_number) < 1 || ins.status !== 'pending' || !ins.due_date) {
    return false;
  }
  const endMs = dueEndMsIST(ins.due_date);
  return endMs !== null && now.getTime() > endMs;
}

function isInstallmentPastGrace(ins, now = new Date(), graceDays = getDgrpGraceDays()) {
  if (!ins || Number(ins.installment_number) < 1 || ins.status !== 'pending' || !ins.due_date) {
    return false;
  }
  const endMs = graceEndMsIST(ins.due_date, graceDays);
  return endMs !== null && now.getTime() > endMs;
}

/**
 * Plan-level defaulter check (Rule #5): once any monthly installment misses its 10-day IST grace
 * window (or was previously settled as a defaulter), the plan is marked as a defaulter.
 */
function isPlanDefaulted(plan, now = new Date(), graceDays = getDgrpGraceDays()) {
  if (plan?.is_defaulter) return true;
  const list = Array.isArray(plan?.installments) ? plan.installments : [];
  return list.some((ins) => {
    if (Number(ins?.installment_number) < 1) return false;
    if (ins.is_defaulter) return true;
    return isInstallmentPastGrace(ins, now, graceDays);
  });
}

/**
 * Multi-default & overdue breakdown for customer UX and Admin CRO follow-up.
 */
function getDefaultSummary(plan, now = new Date(), graceDays = getDgrpGraceDays()) {
  const list = (Array.isArray(plan?.installments) ? plan.installments : [])
    .filter((ins) => Number(ins?.installment_number) >= 1);
  let overdueCount = 0;
  let pendingPastGraceCount = 0;
  let defaultedInstallmentCount = 0;
  let inGraceCount = 0;

  for (const ins of list) {
    const pastDue = isInstallmentPastDue(ins, now);
    const pastGrace = isInstallmentPastGrace(ins, now, graceDays);
    if (pastDue) overdueCount += 1;
    if (pastGrace) pendingPastGraceCount += 1;
    if (pastDue && !pastGrace) inGraceCount += 1;
    if (ins.is_defaulter || pastGrace) defaultedInstallmentCount += 1;
  }

  return {
    is_defaulter: isPlanDefaulted(plan, now, graceDays),
    overdue_count: overdueCount,
    in_grace_count: inGraceCount,
    pending_past_grace_count: pendingPastGraceCount,
    defaulted_installment_count: defaultedInstallmentCount,
  };
}

/**
 * Payable amount for one monthly installment:
 * - Non-defaulter: scheduled base installment at locked gold rate.
 * - Defaulter (this installment missed its 10-day grace OR an earlier installment defaulted):
 *   max(lockedRate, todayRate) applies on this installment's gold-weight share.
 */
function computeInstallmentPayable(plan, ins, todayRate, now = new Date(), graceDays = getDgrpGraceDays()) {
  const baseAmount = Number(ins?.amount || 0);
  const lockedRate = Number(plan?.financials?.locked_gold_rate || 0) || null;
  if (Number(ins?.installment_number) < 1 || !ins?.due_date) {
    return {
      isDefaulter: false,
      baseAmount,
      defaultRateSurcharge: 0,
      payableAmount: baseAmount,
      appliedGoldRate: lockedRate,
      graceEndIso: null,
    };
  }
  const endMs = graceEndMsIST(ins.due_date, graceDays);
  const dueEndMs = dueEndMsIST(ins.due_date);
  const graceEndIso = endMs !== null ? new Date(endMs).toISOString() : null;
  const dueEndIso = dueEndMs !== null ? new Date(dueEndMs).toISOString() : null;
  const isDefaulter = isPlanDefaulted(plan, now, graceDays);
  if (!isDefaulter) {
    return {
      isDefaulter: false,
      baseAmount,
      defaultRateSurcharge: 0,
      payableAmount: baseAmount,
      appliedGoldRate: lockedRate,
      graceEndIso,
      dueEndIso,
    };
  }
  const maxRate = lockedRate && todayRate ? Math.max(lockedRate, todayRate) : (todayRate || lockedRate);
  const rateIncrease = lockedRate && maxRate && maxRate > lockedRate ? maxRate - lockedRate : 0;
  const metalWeight = Number(plan?.product?.metal_weight || 0);
  const tenure = Math.max(1, Number(plan?.financials?.installment_tenure_months || 6));
  const monthlyGoldWeight = metalWeight > 0 ? (metalWeight * 0.9) / tenure : 0;
  const defaultRateSurcharge = rateIncrease > 0 && monthlyGoldWeight > 0
    ? Math.round(monthlyGoldWeight * rateIncrease)
    : 0;
  return {
    isDefaulter: true,
    baseAmount,
    defaultRateSurcharge,
    payableAmount: baseAmount + defaultRateSurcharge,
    appliedGoldRate: maxRate,
    graceEndIso,
    dueEndIso,
  };
}

/**
 * Pure pre-closure calculation (Rules #3, #4, #5):
 * - Remaining base principal is summed from unpaid pending installments so earlier defaulter
 *   surcharges never reduce remaining base balance.
 * - Non-defaulter + rate dropped: lower-rate savings deducted, 0 penalty.
 * - Defaulter: lower-rate benefit does NOT apply; if todayRate > lockedRate, higher rate applies
 *   to the remaining unpaid gold-weight share (matching paying each remaining installment today).
 */
function computePrecloseBreakdown(plan, todayRate, now = new Date(), graceDays = getDgrpGraceDays()) {
  const lockedRate = Number(plan?.financials?.locked_gold_rate) || null;
  const metalWeight = Number(plan?.product?.metal_weight || 0);
  const originalPrice = Number(plan?.financials?.original_product_price || 0);
  const totalPaid = Number(plan?.financials?.total_paid || 0);
  const tenure = Math.max(1, Number(plan?.financials?.installment_tenure_months || 6));
  const installments = Array.isArray(plan?.installments) ? plan.installments : [];
  const monthly = installments.filter((i) => Number(i?.installment_number) >= 1);
  const unpaidMonthly = monthly.filter((i) => i.status === 'pending');

  const remainingBasePending = monthly.length > 0
    ? unpaidMonthly.reduce((sum, i) => sum + Number(i.amount || 0), 0)
    : Math.max(0, originalPrice - totalPaid);
  const priorSurcharges = monthly
    .filter((i) => i.status === 'paid')
    .reduce((sum, i) => sum + Number(i.default_rate_surcharge || 0), 0);

  const planDefaulted = isPlanDefaulted(plan, now, graceDays);
  const weightMissing = !(metalWeight > 0);

  if (planDefaulted) {
    const appliedGoldRate = lockedRate && todayRate ? Math.max(lockedRate, todayRate) : (todayRate || lockedRate);
    const rateIncrease = lockedRate && appliedGoldRate && appliedGoldRate > lockedRate
      ? appliedGoldRate - lockedRate
      : 0;
    const remainingGoldWeight = !weightMissing ? (metalWeight * 0.9 * unpaidMonthly.length) / tenure : 0;
    const defaultRateSurcharge = rateIncrease > 0 && remainingGoldWeight > 0
      ? Math.round(remainingGoldWeight * rateIncrease)
      : 0;
    const adjustedPrice = originalPrice + priorSurcharges + defaultRateSurcharge;
    const pending = Math.max(0, remainingBasePending + defaultRateSurcharge);
    return {
      todayRate,
      lockedRate,
      metalWeight,
      originalPrice,
      totalPaid,
      remainingBasePending,
      isDefaulter: true,
      rateDropped: false,
      weightMissing,
      goldSavings: 0,
      defaultRateSurcharge,
      appliedGoldRate,
      adjustedPrice,
      pending,
    };
  }

  const rateDropped = Boolean(todayRate && lockedRate && todayRate < lockedRate);
  const goldSavings = rateDropped && !weightMissing ? Math.round(metalWeight * (lockedRate - todayRate)) : 0;
  const appliedGoldRate = rateDropped ? todayRate : lockedRate;
  const adjustedPrice = Math.max(0, originalPrice - goldSavings);
  const pending = Math.max(0, remainingBasePending - goldSavings);
  return {
    todayRate,
    lockedRate,
    metalWeight,
    originalPrice,
    totalPaid,
    remainingBasePending,
    isDefaulter: false,
    rateDropped,
    weightMissing,
    goldSavings,
    defaultRateSurcharge: 0,
    appliedGoldRate,
    adjustedPrice,
    pending,
  };
}

/**
 * Cancellation fee & refund breakdown (Rule #6):
 * - Free cancellation within 48 hours of booking (fee = 0, full refund of total_paid).
 * - After 48 hours: 10% of original_product_price deducted as cancellation fee; remainder refunded.
 */
function computeCancellationBreakdown(plan, at = new Date()) {
  const bookedAt = plan?.created_at ? new Date(plan.created_at) : null;
  const cancelAt = at instanceof Date ? at : new Date(at);
  const validBooked = Boolean(bookedAt && !Number.isNaN(bookedAt.getTime()));
  const validCancel = !Number.isNaN(cancelAt.getTime());
  const within48h = validBooked && validCancel && (cancelAt.getTime() - bookedAt.getTime()) <= FREE_CANCEL_WINDOW_MS;
  const originalPrice = Number(plan?.financials?.original_product_price || 0);
  const totalPaid = Number(plan?.financials?.total_paid || 0);
  const cancellationFee = within48h ? 0 : Math.round(originalPrice * 0.10);
  const refundAmount = Math.max(0, totalPaid - cancellationFee);
  return {
    within_48h: within48h,
    cancellation_fee: cancellationFee,
    refund_amount: refundAmount,
    free_cancel_until: validBooked ? new Date(bookedAt.getTime() + FREE_CANCEL_WINDOW_MS).toISOString() : null,
  };
}

module.exports = {
  priceVariantForDgrp,
  priceMatches,
  currentRateForPurity,
  DAY_MS,
  IST_OFFSET_MS,
  FREE_CANCEL_WINDOW_MS,
  getDgrpGraceDays,
  istDay,
  dueEndMsIST,
  graceEndMsIST,
  isInstallmentPastDue,
  isInstallmentPastGrace,
  isPlanDefaulted,
  getDefaultSummary,
  computeInstallmentPayable,
  computePrecloseBreakdown,
  computeCancellationBreakdown,
};
