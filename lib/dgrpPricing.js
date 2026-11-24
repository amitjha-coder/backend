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
        product { id title }
      }
    }
  }
`;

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
    purity: breakup.metal.purity || config.purity || '',
    metalType: breakup.metal.metal_type || config.metal_type || 'Gold',
    isDiamond: Number(breakup?.diamond?.final || 0) > 0 || Number(breakup?.diamond?.pcs || 0) > 0,
    diamondCarat: Number(breakup?.diamond?.carat || 0),
  };
}

/** True when the browser's price matches a price the server computes itself (within ₹1). */
function priceMatches(clientPrice, priced) {
  const p = Number(clientPrice || 0);
  return [priced.shopifyPrice, priced.breakupTotal].some((s) => Number(s) > 0 && Math.abs(Number(s) - p) <= 1);
}

/** Today's gold rate per gram for a purity such as "14KT" (null when unavailable: never guessed). */
async function currentRateForPurity(purity) {
  const key = `gold_price_${String(purity || '').toLowerCase().replace(/\s+/g, '')}`;
  try {
    const { metalRates } = await getShopPricingData();
    const rate = Number(metalRates?.[key]);
    return rate > 0 ? Math.round(rate) : null;
  } catch {
    return null;
  }
}

module.exports = { priceVariantForDgrp, priceMatches, currentRateForPurity };
