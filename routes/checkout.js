/**
 * Checkout and Payment Routes (Fastify)
 * Handles Razorpay and checkout webhooks
 */

const crypto = require('crypto');
const { shopifyAdminFetch, shopifyAdminRestFetch } = require('../lib/shopify');
const { repriceItems, getFreeGiftOffer, isTierLive, tierTriggerMet, giftLineDiscount } = require('../lib/cartPricing');
const { reconcileCartStock } = require('../lib/cartStock');
const { createPhonePePayment, getPhonePeOrderStatus } = require('../lib/phonepe');
const { saveOptiPhoenix } = require('../lib/optiphoenix');
const { checkExpressDelivery } = require('../lib/expressDelivery');

function toSubunits(amount) {
  const numericAmount = Number(amount || 0);
  return Math.round(numericAmount * 100);
}

function buildPaymentMethod(body = {}, draftTotal = 0) {
  const method = body?.paymentMethod || {};
  const requestedType = method?.type === "partial_cod" ? "partial_cod" : (method?.type === "phonepe" ? "phonepe" : "razorpay");
  const grandTotal = Number(draftTotal || 0);

  // Fallback to full payment if total is invalid
  if (grandTotal <= 0) {
    return { type: requestedType, prepaidAmount: 0, codAmount: 0, grandTotal: 0 };
  }

  // BUSINESS RULE: Partial COD is only allowed if Grand Total <= ₹50,000.
  // Split: 20% Advance (Prepaid), 80% COD.
  const MAX_PARTIAL_COD_TOTAL = 50000;

  if (requestedType === "phonepe") {
    return {
      type: "phonepe",
      prepaidAmount: grandTotal,
      codAmount: 0,
      grandTotal,
    };
  }

  if (requestedType !== "partial_cod" || grandTotal > MAX_PARTIAL_COD_TOTAL) {
    return {
      type: "razorpay",
      prepaidAmount: grandTotal,
      codAmount: 0,
      grandTotal,
    };
  }

  const prepaidAmount = Math.round(grandTotal * 0.2);
  const codAmount = grandTotal - prepaidAmount;

  return {
    type: "partial_cod",
    prepaidAmount,
    codAmount,
    grandTotal,
  };
}

function normalizeVariantId(variantId = "") {
  const value = String(variantId || "").trim();
  if (!value) return "";
  return value.includes("gid://shopify/ProductVariant/")
    ? value
    : `gid://shopify/ProductVariant/${value}`;
}

function getNumericShopifyId(gid = "") {
  return String(gid || "").match(/\d+$/)?.[0] || "";
}

function asMoney(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? amount.toFixed(2) : "0.00";
}

function normalizePhone(value = "") {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("91") && digits.length === 12) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  return value.startsWith("+") ? value : `+${digits}`;
}

function formatCompanyWithGstin(company = "", gstin = "") {
  const trimmedCompany = String(company || "").trim();
  const trimmedGstin = String(gstin || "").trim().toUpperCase();

  if (trimmedCompany && trimmedGstin) {
    return `${trimmedCompany} | GSTIN: ${trimmedGstin}`;
  }

  if (trimmedGstin) {
    return `GSTIN: ${trimmedGstin}`;
  }

  return trimmedCompany;
}

function buildMailingAddress(address = null) {
  if (!address) return null;

  return {
    firstName: address.firstName || "",
    lastName: address.lastName || "",
    company: formatCompanyWithGstin(address.company, address.gstin),
    address1: address.address1 || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || "",
    zip: address.zip || "",
    country: address.country || "",
    phone: normalizePhone(address.phone || ""),
  };
}

function buildRestMailingAddress(address = null) {
  if (!address) return null;

  return {
    first_name: address.firstName || "",
    last_name: address.lastName || "",
    company: formatCompanyWithGstin(address.company, address.gstin),
    address1: address.address1 || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || "",
    zip: String(address.zip || ""),
    country: address.country || "",
    phone: normalizePhone(address.phone || ""),
  };
}

function resolveOrderStatus(item = {}) {
  if (item.orderStatus === "RTS" || item.orderStatus === "MTO") {
    return item.orderStatus;
  }
  if (item.properties?.["Order Status"] === "RTS" || item.properties?.["Order Status"] === "MTO") {
    return item.properties["Order Status"];
  }
  if (item.properties?.["_Order Status"] === "RTS" || item.properties?.["_Order Status"] === "MTO") {
    return item.properties["_Order Status"];
  }
  if (item.properties?.["_byj_preview"]) {
    return "MTO";
  }
  const isRTS = (item.inStock === true || item.inStock === "true" || item.inStock === 1);
  return isRTS ? "RTS" : "MTO";
}

function isPickupOrder({ shippingAddress, deliveryMethod } = {}) {
  return (
    deliveryMethod === "pickup" ||
    shippingAddress?.delivery_method === "pickup" ||
    Boolean(shippingAddress?.isStore || shippingAddress?.shopifyLocationId || shippingAddress?.storeCode)
  );
}

function isStandardRtsDeliveryItem(item = {}, { isFreeGift = false, isPickup = false } = {}) {
  if (isPickup || isFreeGift) return false;
  const vId = String(item.variantId || "");
  if (vId.includes("47753346973914") || vId.includes("47661824082138") || vId.includes("48414958715098")) {
    return false;
  }
  if (/insurance/i.test(String(item.title || ""))) return false;
  return resolveOrderStatus(item) === "RTS";
}

function isExpressEligibleLineItem(item = {}, { isFreeGift = false } = {}) {
  if (isFreeGift) return false;
  const vId = String(item.variantId || "");
  if (vId.includes("47753346973914") || vId.includes("47661824082138") || vId.includes("48414958715098")) {
    return false;
  }
  if (/insurance/i.test(String(item.title || ""))) return false;
  if (String(item.engravingText || item.engraving || item.properties?.EngravingText || "").trim()) {
    return false;
  }
  if (item.properties?._byj_preview) return false;
  if (resolveOrderStatus(item) !== "RTS") return false;
  return Boolean(getNumericShopifyId(item.variantId));
}

async function resolveOrderExpressDelivery(db, { items = [], shippingAddress, deliveryMethod } = {}) {
  const none = { applicable: false, deliveryHours: null, pincode: null, stores: [], byVariantId: {} };
  try {
    if (!db || !Array.isArray(items) || items.length === 0) return none;

    const isPickup =
      deliveryMethod === "pickup" ||
      shippingAddress?.delivery_method === "pickup" ||
      Boolean(shippingAddress?.isStore || shippingAddress?.shopifyLocationId || shippingAddress?.storeCode);
    if (isPickup) return none;

    const rawPin = String(shippingAddress?.zip || shippingAddress?.pincode || "").replace(/\D/g, "").slice(0, 6);
    if (!/^\d{6}$/.test(rawPin)) return none;

    const uniqueIds = [
      ...new Set(
        items
          .filter((item) => isExpressEligibleLineItem(item))
          .map((item) => getNumericShopifyId(item.variantId))
          .filter(Boolean)
      ),
    ];
    if (!uniqueIds.length) return none;

    const result = await checkExpressDelivery(db, { pincode: rawPin, variantIds: uniqueIds });
    if (!result?.serviceable || !result?.window?.openNow) return none;

    const hours = Number(result.deliveryHours) || 6;
    const byVariantId = {};
    const storeMap = new Map();
    for (const id of uniqueIds) {
      const match = result.variants?.[id];
      if (match?.store) {
        byVariantId[id] = { deliveryHours: hours, store: match.store };
        if (match.store.code && !storeMap.has(match.store.code)) {
          storeMap.set(match.store.code, match.store);
        }
      }
    }

    const applicable = Object.keys(byVariantId).length > 0;
    return {
      applicable,
      deliveryHours: applicable ? hours : null,
      pincode: applicable ? rawPin : null,
      stores: [...storeMap.values()],
      byVariantId,
    };
  } catch (err) {
    console.warn("[Checkout] 6-hour delivery eligibility check skipped:", err.message);
    return none;
  }
}

function getLineItemExpressMatch(item, expressInfo, { isFreeGift = false } = {}) {
  if (!expressInfo?.applicable || !isExpressEligibleLineItem(item, { isFreeGift })) return null;
  const numId = getNumericShopifyId(item.variantId);
  return numId ? (expressInfo.byVariantId?.[numId] || null) : null;
}

function applyExpressToAttributes(attributes = [], expressMatch, { item = null, isFreeGift = false, isPickup = false } = {}) {
  if (expressMatch) {
    const hours = Number(expressMatch.deliveryHours) || 6;
    const overrides = new Map([["Delivery Type", `${hours}-Hour Delivery`]]);
    if (expressMatch.store?.code) overrides.set("_Store Code", String(expressMatch.store.code));
    if (expressMatch.store?.name) overrides.set("_Store Name", String(expressMatch.store.name));

    const filtered = attributes.filter((attr) => !overrides.has(attr.key));
    for (const [key, value] of overrides.entries()) {
      filtered.push({ key, value });
    }
    return filtered;
  }

  if (item && isStandardRtsDeliveryItem(item, { isFreeGift, isPickup })) {
    const filtered = attributes.filter((attr) => attr.key !== "Delivery Type");
    filtered.push({ key: "Delivery Type", value: "24-Hour Delivery" });
    return filtered;
  }

  return attributes;
}

function buildLineItemProperties(item = {}, expressMatch = null, options = {}) {
  const orderStatus = resolveOrderStatus(item);
  const pairs = [
    ["Order Status", orderStatus],
    ["EngravingText", item.engravingText || item.engraving || ""],
    ["EngravingFont", item.engravingFont || ""],
    ["GiftText", item.giftText || ""],
    ["_Shipping Date", item.shippingDate || ""],
    ["_Gold Price Per Gram", item.goldPricePerGram],
    ["_Gold Weight", item.goldWeight],
    ["_Gold Price", item.goldPrice],
    ["_Making Charges", item.makingCharges],
    ["_Diamond Charges", item.diamondCharges],
    ["_GST", item.gst],
    ["_Final Price", item.finalPrice || item.price],
    ["_Diamond Total Pcs", item.diamondTotalPcs],
    ["_Diamond Total Carat", item.diamondCarat],
    ["Color", item.color || ""],
    ["Karat", item.karat || ""],
    ["Size", item.size || ""],
    ["Variant Title", item.variantTitle || ""],
    ["_gclid", item.gclid || ""],
  ];

  if (item.properties && typeof item.properties === 'object') {
    for (const [k, v] of Object.entries(item.properties)) {
      if (k.startsWith('_byj_preview') || k.startsWith('_byj_charms_json')) continue;
      if (k === 'Order Status' || k === '_Order Status' || k === '_Shipping Date') continue;
      if (orderStatus === 'MTO' && (k === '_Store Code' || k === '_Store Name' || k === 'Delivery Type')) continue;
      pairs.push([k, v]);
    }
  }

  const deduped = new Map();
  for (const [key, value] of pairs) {
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      deduped.set(key, String(value));
    }
  }

  const baseAttrs = [...deduped.entries()].map(([key, value]) => ({ key, value }));
  return applyExpressToAttributes(baseAttrs, expressMatch, {
    item,
    isFreeGift: Boolean(options.isFreeGift),
    isPickup: Boolean(options.isPickup),
  });
}

function buildRestLineItemProperties(item = {}, expressMatch = null, options = {}) {
  return buildLineItemProperties(item, expressMatch, options).map(({ key, value }) => ({
    name: key,
    value,
  }));
}

// The full set of UTM params captured off the landing URL. Whitelisted rather
// than spread, so a crafted link can't write arbitrary keys onto a real order.
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];

function normalizeUtms(raw) {
  if (!raw || typeof raw !== "object") return {};
  const utms = {};
  for (const key of UTM_KEYS) {
    const value = String(raw[key] ?? "").trim();
    if (value) utms[key] = value;
  }
  return utms;
}

function buildOrderCustomAttributes({
  shippingAddress,
  billingAddress,
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  gclid,
  utm,
  gatewayName = "Razorpay",
  expressDelivery = null,
}) {
  const utms = normalizeUtms(utm);
  const isPhonePe = gatewayName === "PhonePe";
  const expressHours = expressDelivery?.applicable ? (Number(expressDelivery.deliveryHours) || 6) : null;
  const expressStoreCodes = expressDelivery?.applicable
    ? (expressDelivery.stores || []).map((s) => s.code).filter(Boolean).join(", ")
    : "";
  const expressStoreNames = expressDelivery?.applicable
    ? (expressDelivery.stores || []).map((s) => s.name).filter(Boolean).join(", ")
    : "";

  const pairs = [
    ["payment_gateway", paymentMethod?.type === "partial_cod" ? "Partial COD" : gatewayName],
    ["razorpay_order_id", razorpayOrderId],
    ["razorpay_payment_id", razorpayPaymentId],
    ...(isPhonePe ? [
      ["phonepe_merchant_order_id", razorpayOrderId],
      ["phonepe_transaction_id", razorpayPaymentId],
    ] : []),
    ...(expressDelivery?.applicable ? [
      ["delivery_type", `${expressHours}-Hour Delivery`],
      ["express_delivery_hours", String(expressHours)],
      ["express_delivery_store_code", expressStoreCodes],
      ["express_delivery_store_name", expressStoreNames],
    ] : []),
    ["gclid", gclid || ""],
    ...UTM_KEYS.map((key) => [key, utms[key] || ""]),
    ["partial_cod_prepaid_amount", paymentMethod?.type === "partial_cod" ? paymentMethod.prepaidAmount : ""],
    ["partial_cod_cod_amount", paymentMethod?.type === "partial_cod" ? paymentMethod.codAmount : ""],
    ["partial_cod_grand_total", paymentMethod?.type === "partial_cod" ? paymentMethod.grandTotal : ""],
    ["shipping_address_id", shippingAddress?.id || ""],
    ["billing_address_id", billingAddress?.id || ""],
    ["shipping_gstin", shippingAddress?.gstin || ""],
    ["billing_gstin", billingAddress?.gstin || ""],
    ["NECTOR_USED_AMOUNT", nectorPoints?.coin_value ? String(nectorPoints.coin_value) : ""],
    ["nector_points_used", nectorPoints?.coin_value ? String(nectorPoints.coin_value) : ""],
    [
      "shipping_method",
      (shippingAddress?.country || "").trim().toLowerCase() === "india"
        ? "Shipping Rate - FREE"
        : "Shipping - Calculated outside Shopify checkout",
    ],
  ];

  return pairs
    .filter(([, value]) => String(value || "").trim() !== "")
    .map(([key, value]) => ({ key, value: String(value) }));
}

function buildRestNoteAttributes({
  shippingAddress,
  billingAddress,
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  gclid,
  utm,
  gatewayName = "Razorpay",
  expressDelivery = null,
}) {
  return buildOrderCustomAttributes({
    shippingAddress,
    billingAddress,
    razorpayOrderId,
    razorpayPaymentId,
    appliedCoupon,
    nectorPoints,
    paymentMethod,
    gclid,
    utm,
    gatewayName,
    expressDelivery,
  }).map(({ key, value }) => ({
    name: key,
    value,
  }));
}

function buildOrderNote({ shippingAddress, billingAddress, paymentMethod, gatewayName = "Razorpay", expressDelivery = null }) {
  const expressHours = expressDelivery?.applicable ? (Number(expressDelivery.deliveryHours) || 6) : null;
  const expressStoreNames = expressDelivery?.applicable
    ? (expressDelivery.stores || []).map((s) => s.name).filter(Boolean).join(", ")
    : "";
  return [
    `Order created via custom ${gatewayName} checkout.`,
    expressDelivery?.applicable
      ? `${expressHours}-Hour Delivery${expressStoreNames ? ` (from ${expressStoreNames})` : ""}.`
      : "",
    paymentMethod?.type === "partial_cod"
      ? `Partial COD: prepaid ${asMoney(paymentMethod.prepaidAmount)}, COD ${asMoney(paymentMethod.codAmount)}.`
      : "",
    shippingAddress?.gstin ? `Shipping GSTIN: ${shippingAddress.gstin}` : "",
    billingAddress?.gstin ? `Billing GSTIN: ${billingAddress.gstin}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature, secret }) {
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");

  return expectedSignature === razorpaySignature;
}

async function callNectorPerform({ userId, orderId, amount }) {
  try {
    const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";
    const numericId = String(userId || "").match(/\d+/)?.[0] || userId;
    const customerId = `shopify-${numericId}`;
    const numericOrderId = String(orderId || "").match(/\d+/)?.[0] || orderId;

    console.log("Calling Nector Perform Server-Side:", { customerId, orderId: numericOrderId, amount });

    const response = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
      method: "POST",
      headers: {
        "x-source": "web",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customer_id: customerId,
        action: "perform",
        amount: Number(amount),
        reference_order_id: numericOrderId,
        wallet_type: "coins"
      }),
    });

    const data = await response.json();
    console.log("Nector Perform Response:", data);
    return data;
  } catch (error) {
    console.error("Nector Perform Server-Side Error:", error);
    return null;
  }
}

async function recordPartialCodPayment({ orderId, amount, razorpayPaymentId, gatewayName = "PhonePe" }) {
  const numericOrderId = getNumericShopifyId(orderId);
  if (!numericOrderId) return null;

  const paymentAmount = Number(amount || 0);
  if (paymentAmount <= 0) return null;

  // Method 1: Check existing transactions on order to capture pending manual transaction
  try {
    const { data: txData } = await shopifyAdminRestFetch(`orders/${numericOrderId}/transactions.json`, {}, { method: "GET" });
    const pendingTx = (txData?.transactions || []).find((t) => t.status === "pending" || t.kind === "sale");
    if (pendingTx) {
      const { data } = await shopifyAdminRestFetch(
        `orders/${numericOrderId}/transactions.json`,
        {},
        {
          method: "POST",
          body: {
            transaction: {
              parent_id: pendingTx.id,
              kind: "capture",
              amount: asMoney(paymentAmount),
              currency: "INR",
              gateway: paymentGatewayLabel(gatewayName),
              authorization: razorpayPaymentId || undefined,
              message: `Partial COD prepaid advance payment captured via ${gatewayName} (${razorpayPaymentId || ""})`,
            },
          },
        }
      );
      if (data?.transaction) {
        return data.transaction;
      }
    }
  } catch (restCaptureErr) {
    console.error("REST capture partial payment failed:", restCaptureErr.message);
  }

  // Method 2: GraphQL orderCreateManualPayment
  try {
    const manualPaymentData = await shopifyAdminFetch(`
      mutation orderCreateManualPayment($id: ID!, $amount: MoneyInput, $paymentMethodName: String, $processedAt: DateTime) {
        orderCreateManualPayment(
          id: $id,
          amount: $amount,
          paymentMethodName: $paymentMethodName,
          processedAt: $processedAt
        ) {
          order {
            id
            displayFinancialStatus
            totalOutstandingSet {
              shopMoney {
                amount
                currencyCode
              }
            }
            netPaymentSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `, {
      id: orderId.startsWith("gid://") ? orderId : `gid://shopify/Order/${orderId}`,
      amount: {
        amount: asMoney(paymentAmount),
        currencyCode: "INR",
      },
      paymentMethodName: paymentGatewayLabel(gatewayName),
      processedAt: new Date().toISOString(),
    });

    const payload = manualPaymentData?.orderCreateManualPayment;
    if (payload?.order && !payload?.userErrors?.length) {
      return payload.order;
    }
  } catch (error) {
    console.error("GraphQL partial payment record failed:", error.message);
  }

  // Method 3: Direct sale transaction fallback
  try {
    const { data } = await shopifyAdminRestFetch(
      `orders/${numericOrderId}/transactions.json`,
      {},
      {
        method: "POST",
        body: {
          transaction: {
            kind: "sale",
            status: "success",
            amount: asMoney(paymentAmount),
            currency: "INR",
            gateway: paymentGatewayLabel(gatewayName),
            authorization: razorpayPaymentId || undefined,
            source_name: "external",
            message: `Partial COD prepaid amount captured via ${gatewayName}`,
          },
        },
      }
    );
    return data?.transaction || null;
  } catch (e) {
    console.error("Direct REST sale transaction failed:", e.message);
  }

  return null;
}

/**
 * Name shown as the payment gateway on the Shopify order (instead of "manual"):
 * PhonePe → "UPI", Razorpay → "Razorpay".
 */
function paymentGatewayLabel(gatewayName = "") {
  const g = String(gatewayName || "").toLowerCase();
  if (g.includes("phonepe") || g === "upi") return "UPI";
  if (g.includes("razorpay")) return "Razorpay";
  return gatewayName || "manual";
}

/**
 * A fully prepaid order is completed from the draft with paymentPending: true and
 * the payment is recorded here, so Shopify shows the real method ("UPI" /
 * "Razorpay") rather than the draft-order default "manual".
 * Falls back to orderMarkAsPaid so the order is always left Paid.
 */
async function recordPrepaidPayment({ orderId, gatewayName, paymentId }) {
  const gid = String(orderId || "").startsWith("gid://") ? orderId : `gid://shopify/Order/${orderId}`;
  const numericOrderId = getNumericShopifyId(gid);
  const label = paymentGatewayLabel(gatewayName);

  let outstanding = null;
  try {
    const data = await shopifyAdminFetch(`
      query prepaidOutstanding($id: ID!) {
        order(id: $id) {
          displayFinancialStatus
          totalOutstandingSet { shopMoney { amount currencyCode } }
        }
      }
    `, { id: gid });
    outstanding = Number(data?.order?.totalOutstandingSet?.shopMoney?.amount ?? NaN);
    if (data?.order?.displayFinancialStatus === "PAID" || outstanding === 0) {
      return { ok: true, method: "already_paid" };
    }
  } catch (e) {
    console.error(`[Prepaid Payment] Could not read outstanding amount for ${gid}:`, e.message);
  }

  // 1. Manual payment named "UPI" / "Razorpay"
  if (Number.isFinite(outstanding) && outstanding > 0) {
    try {
      const res = await shopifyAdminFetch(`
        mutation prepaidManualPayment($id: ID!, $amount: MoneyInput, $paymentMethodName: String, $processedAt: DateTime) {
          orderCreateManualPayment(id: $id, amount: $amount, paymentMethodName: $paymentMethodName, processedAt: $processedAt) {
            order { id displayFinancialStatus }
            userErrors { field message }
          }
        }
      `, {
        id: gid,
        amount: { amount: asMoney(outstanding), currencyCode: "INR" },
        paymentMethodName: label,
        processedAt: new Date().toISOString(),
      });
      const payload = res?.orderCreateManualPayment;
      if (payload?.order && !payload?.userErrors?.length) return { ok: true, method: "manual_payment", gateway: label };
      console.error("[Prepaid Payment] orderCreateManualPayment userErrors:", payload?.userErrors);
    } catch (e) {
      console.error("[Prepaid Payment] orderCreateManualPayment failed:", e.message);
    }

    // 2. External sale transaction with the gateway name
    try {
      const { data } = await shopifyAdminRestFetch(
        `orders/${numericOrderId}/transactions.json`,
        {},
        {
          method: "POST",
          body: {
            transaction: {
              kind: "sale",
              status: "success",
              amount: asMoney(outstanding),
              currency: "INR",
              gateway: label,
              authorization: paymentId || undefined,
              source_name: "external",
              message: `Prepaid via ${label}${paymentId ? ` (${paymentId})` : ""}`,
            },
          },
        }
      );
      if (data?.transaction) return { ok: true, method: "sale_transaction", gateway: label };
    } catch (e) {
      console.error("[Prepaid Payment] REST sale transaction failed:", e.message);
    }
  }

  // 3. Last resort: mark as paid (gateway "manual", as before) so a paid order is never left pending
  try {
    const res = await shopifyAdminFetch(`
      mutation prepaidMarkAsPaid($input: OrderMarkAsPaidInput!) {
        orderMarkAsPaid(input: $input) {
          order { id displayFinancialStatus }
          userErrors { field message }
        }
      }
    `, { input: { id: gid } });
    const payload = res?.orderMarkAsPaid;
    if (payload?.order && !payload?.userErrors?.length) return { ok: true, method: "mark_as_paid_fallback", gateway: "manual" };
    console.error("[Prepaid Payment] orderMarkAsPaid userErrors:", payload?.userErrors);
  } catch (e) {
    console.error("[Prepaid Payment] orderMarkAsPaid failed:", e.message);
  }
  return { ok: false };
}

async function createPartialCodOrder({
  cart,
  customer,
  shippingAddress,
  billingAddress,
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  gclid,
  utm,
  gatewayName = "Razorpay",
  expressDelivery = null,
  deliveryMethod = null,
}) {
  const isPickup = isPickupOrder({ shippingAddress, deliveryMethod });
  const lineItems = (cart?.items || []).map((item) => {
    const isGoldCoin = String(item.variantId || "").includes("47753346973914") || String(item.variantId || "").includes("47661824082138");
    const isSilverPendant = String(item.variantId || "").includes("48414958715098");
    const isFreeGift = isGoldCoin || isSilverPendant;
    const numericVariantId = isGoldCoin ? null : getNumericShopifyId(item.variantId);
    const price = isFreeGift ? 0 : Number(item.price || 0);
    const expressMatch = getLineItemExpressMatch(item, expressDelivery, { isFreeGift });
    const lineItem = {
      quantity: Number(item.quantity || 1),
      price: asMoney(price),
      properties: buildRestLineItemProperties({ ...item, gclid }, expressMatch, { isFreeGift, isPickup }),
    };

    if (numericVariantId) {
      lineItem.variant_id = Number(numericVariantId);
    } else if (isGoldCoin) {
      lineItem.title = item.title || "Free Gold Coin";
    } else {
      lineItem.title = item.title || "Custom item";
    }

    return lineItem;
  });

  const subtotalBeforeDiscount = (cart?.items || []).reduce(
    (acc, item) => acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)),
    0
  );

  const secureCoupon = cart?.secureCoupon || appliedCoupon;
  const secureNector = cart?.secureNector || nectorPoints;

  const couponDetails = typeof secureCoupon === "object" ? secureCoupon : { code: secureCoupon, value: 0, valueType: "FIXED_AMOUNT" };
  let couponDiscountAmount = 0;
  if (secureCoupon) {
    if (couponDetails.valueType === "FIXED_AMOUNT") {
      couponDiscountAmount = Number(couponDetails.value || 0);
    } else if (couponDetails.valueType === "PERCENTAGE") {
      couponDiscountAmount = (subtotalBeforeDiscount * Number(couponDetails.value || 0)) / 100;
    }
  }
  const nectorValue = Number(secureNector?.fiat_value || 0);
  const nectorPointsUsed = Number(secureNector?.coin_value || 0);

  const discountCodes = [
    couponDiscountAmount > 0
      ? {
        code: couponDetails.code || "Coupon Discount",
        amount: asMoney(couponDiscountAmount),
        type: "fixed_amount",
      }
      : null,
    nectorValue > 0
      ? {
        code: secureNector?.id || "Nector Discount",
        amount: asMoney(Math.min(nectorValue, subtotalBeforeDiscount)),
        type: "fixed_amount",
      }
      : null,
  ].filter(Boolean);
  const tags = [gatewayName, "Partial COD"];
  if (gatewayName === "PhonePe") tags.push("UPI");
  if (nectorPointsUsed > 0) tags.push("nector_redeem");
  if (expressDelivery?.applicable) tags.push(`${Number(expressDelivery.deliveryHours) || 6}-Hour Delivery`);

  const { data } = await shopifyAdminRestFetch(
    "orders.json",
    {},
    {
      method: "POST",
      body: {
        order: {
          email: customer?.email || "",
          phone: normalizePhone(customer?.phone || ""),
          send_receipt: false,
          send_fulfillment_receipt: false,
          inventory_behaviour: "decrement_obeying_policy",
          financial_status: "partially_paid",
          currency: "INR",
          tags: tags.join(", "),
          note: buildOrderNote({ shippingAddress, billingAddress, paymentMethod, gatewayName, expressDelivery }),
          note_attributes: buildRestNoteAttributes({
            shippingAddress,
            billingAddress,
            razorpayOrderId,
            razorpayPaymentId,
            appliedCoupon,
            nectorPoints: secureNector,
            paymentMethod,
            gclid,
            utm,
            gatewayName,
            expressDelivery,
          }),
          line_items: lineItems,
          shipping_address: buildRestMailingAddress(shippingAddress),
          billing_address: buildRestMailingAddress(billingAddress || shippingAddress),
          shipping_lines: [
            {
              title: "Shipping Rate - FREE",
              code: "FREE",
              price: "0.00",
            },
          ],
          discount_codes: discountCodes,
          transactions: [
            {
              kind: "sale",
              status: "success",
              amount: asMoney(paymentMethod.prepaidAmount),
              currency: "INR",
              gateway: paymentGatewayLabel(gatewayName),
              authorization: razorpayPaymentId || razorpayOrderId,
            },
          ],
        },
      },
    }
  );

  return data?.order || null;
}

async function prepareCheckoutDraftOrder({ db, body, gatewayTag = "PhonePe" }) {
  const userId = body?.userId ? String(body.userId) : null;
  const sessionId = body?.sessionId || null;
  const context = body?.context || "storefront";
  const gclid = body?.gclid || "";
  const utm = normalizeUtms(body?.utm);

  if (!userId && !sessionId) {
    const err = new Error("UserId or SessionId is required");
    err.statusCode = 400;
    throw err;
  }

  // Supported Free Gift Variant IDs for security and display
  const GOLDCOIN_100MG = "gid://shopify/ProductVariant/47661824082138";
  const GOLDCOIN_500MG = "gid://shopify/ProductVariant/47753346973914";
  const INSURANCE_VARIANT_ID = "gid://shopify/ProductVariant/47709366026458";

  const freeGiftOffer = await getFreeGiftOffer(db);
  const cleanVid = (val) => String(val || "").replace(/^gid:\/\/shopify\/ProductVariant\//i, "").trim().toLowerCase();
  const isPendantVariant = (id) => freeGiftOffer.enabled && freeGiftOffer.tiers.some((t) => cleanVid(t.giftVariantId) === cleanVid(id));

  const AUTHORIZED_GOLDCOINS = [GOLDCOIN_100MG];

  // Robust cart lookup matching exactly how cart.js fetches carts
  const contextCondition = { $in: [context, null, ""] };
  const lookupConditions = [];
  if (userId) {
    const rawId = String(userId).trim();
    const userConditions = [
      { userId: rawId, context: contextCondition },
      { userId: `gid://shopify/Customer/${rawId.replace("gid://shopify/Customer/", "")}`, context: contextCondition },
      { userId: rawId.replace("gid://shopify/Customer/", ""), context: contextCondition }
    ];
    lookupConditions.push({ $or: userConditions });
  }
  if (sessionId) {
    lookupConditions.push({ sessionId, context: contextCondition });
  }
  const cartLookup = lookupConditions.length === 1 ? lookupConditions[0] : { $or: lookupConditions };
  let cart = await db.collection("carts").findOne(cartLookup);

  const normalizeVid = (id) => String(id || "").replace(/.*ProductVariant\//i, "").trim();

  const dbItems = cart?.items || [];
  const bodyItems = (body?.items || []);

  const dbHasValidPrices = dbItems.length > 0 && dbItems.every(i => Number(i.price || 0) > 0);
  const bodyHasMoreItems = bodyItems.length > dbItems.length;
  const shouldPreferBodyItems = bodyItems.length > 0 && (dbItems.length === 0 || bodyHasMoreItems || !dbHasValidPrices);

  if (shouldPreferBodyItems) {
    console.log(`[checkout.js] Preferring body.items (${bodyItems.length}) over DB cart items (${dbItems.length}). DB prices valid: ${dbHasValidPrices}`);
    const itemsToSave = bodyItems.map(incomingItem => {
      const resolvedPrice = Number(incomingItem.finalPrice || incomingItem.price || 0);
      return {
        variantId: incomingItem.variantId,
        productId: incomingItem.productId || incomingItem.id,
        quantity: Number(incomingItem.quantity || 1),
        price: resolvedPrice,
        variantTitle: incomingItem.variantTitle || "",
        title: incomingItem.title || "",
        sku: incomingItem.sku || "",
        image: incomingItem.image || "",
        handle: incomingItem.handle || "",
        goldWeight: incomingItem.goldWeight || 0,
        goldPrice: incomingItem.goldPrice || 0,
        goldPricePerGram: incomingItem.goldPricePerGram || 0,
        makingCharges: incomingItem.makingCharges || 0,
        diamondCharges: incomingItem.diamondCharges || 0,
        gst: incomingItem.gst || 0,
        finalPrice: resolvedPrice,
        diamondTotalPcs: incomingItem.diamondTotalPcs || 0,
        diamondCarat: incomingItem.diamondCarat || 0,
        engraving: incomingItem.engraving || "",
        engravingText: incomingItem.engravingText || "",
        engravingFont: incomingItem.engravingFont || "",
        giftText: incomingItem.giftText || "",
        shippingDate: incomingItem.shippingDate || "",
        orderStatus: incomingItem.orderStatus || resolveOrderStatus(incomingItem),
        inStock: incomingItem.inStock,
        color: incomingItem.color || "",
        karat: incomingItem.karat || "",
        size: incomingItem.size || "",
        properties: incomingItem.properties || {},
      };
    });

    cart = {
      ...(cart || {}),
      userId: userId ? String(userId) : cart?.userId,
      sessionId: sessionId || cart?.sessionId,
      items: itemsToSave,
      totalAmount: itemsToSave.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0),
      totalQuantity: itemsToSave.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
      updatedAt: new Date(),
    };

    const { _id, ...cartWithoutId } = cart;
    const targetQuery = userId ? { userId: String(userId) } : { sessionId };
    await db.collection("carts").updateOne(targetQuery, { $set: cartWithoutId }, { upsert: true });
  } else if (dbItems.length > 0 && bodyItems.length > 0) {
    let enriched = false;
    cart.items = dbItems.map(dbItem => {
      const match = bodyItems.find(bi => normalizeVid(bi.variantId) === normalizeVid(dbItem.variantId));
      if (match) {
        let updatedItem = dbItem;

        if (match.shippingDate && dbItem.shippingDate !== match.shippingDate) {
          updatedItem = { ...updatedItem, shippingDate: match.shippingDate };
          enriched = true;
        }
        if (match.orderStatus && dbItem.orderStatus !== match.orderStatus) {
          updatedItem = { ...updatedItem, orderStatus: match.orderStatus };
          enriched = true;
        }
        if (match.inStock !== undefined && dbItem.inStock !== match.inStock) {
          updatedItem = { ...updatedItem, inStock: match.inStock };
          enriched = true;
        }

        const dbPrice = Number(dbItem.price || 0);
        const bodyPrice = Number(match.finalPrice || match.price || 0);
        if (dbPrice === 0 && bodyPrice > 0) {
          enriched = true;
          const resolvedPrice = Number(match.finalPrice || match.price || 0);
          updatedItem = { ...updatedItem, price: resolvedPrice, finalPrice: resolvedPrice };
        }

        return updatedItem;
      }
      return dbItem;
    });
    if (enriched) {
      cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
      const targetQuery = userId ? { userId: String(userId) } : { sessionId };
      await db.collection("carts").updateOne(targetQuery, { $set: { items: cart.items, totalAmount: cart.totalAmount } });
    }
  } else if (!cart?.items?.length) {
    const err = new Error("Your cart is empty");
    err.statusCode = 400;
    throw err;
  }

  const shippingAddress = body?.shippingAddress;
  const billingAddress = body?.billingAddress;
  const customer = body?.customer;
  const appliedCoupon = body?.appliedCoupon;
  const appliedCouponList = Array.isArray(body?.appliedCoupons) && body.appliedCoupons.length
    ? body.appliedCoupons
    : (appliedCoupon ? [appliedCoupon] : []);
  const nectorPoints = body?.nectorPoints;

  let secureCouponDetails = null;
  let secureCouponDiscountAmount = 0;
  let eligibleGiftTier = null;
  let giftVariantLivePrice = 0;

  try {
    console.log(`[checkout.js] Starting price validation for ${cart.items.length} items...`);
    const claimedDiscountIds = (appliedCoupon || nectorPoints)
      ? []
      : (Array.isArray(cart.claimedDiscountIds) ? cart.claimedDiscountIds : []);
    const { items: repricedItems, diamondTotal, diamondQuantity } = await repriceItems(cart.items, {
      dropInvalid: true,
      skipClaimedDiscounts: claimedDiscountIds.length === 0,
      claimedDiscountIds,
    });
    const stockCheck = await reconcileCartStock(repricedItems, { db, fresh: true });
    cart.items = stockCheck.items;
    if (stockCheck.changed) {
      if (stockCheck.flippedToMto.length) {
        console.log(`[checkout.js] Live stock check flipped ${stockCheck.flippedToMto.length} item(s) to MTO:`, stockCheck.flippedToMto);
      }
      if (stockCheck.reassignedStores.length) {
        console.log(`[checkout.js] Live stock check reassigned ${stockCheck.reassignedStores.length} item(s):`, stockCheck.reassignedStores);
      }
      const targetQuery = userId ? { userId: String(userId) } : { sessionId };
      await db.collection("carts").updateOne(targetQuery, { $set: { items: cart.items, updatedAt: new Date() } }).catch(() => {});
    }

    // Check Gold Coin Eligibility
    const isGoldCoinOfferDoc = await db.collection("settings").findOne({ key: "free_gift_offer" });
    const isGoldCoinEnabled = isGoldCoinOfferDoc ? isGoldCoinOfferDoc.enabled : true;

    const diamondTotalForGoldCoin = cart.items.reduce((acc, item) => {
      const vId = normalizeVariantId(item.variantId);
      const isGoldCoin = AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));
      const isSilverPendant = isPendantVariant(vId);
      if (vId === INSURANCE_VARIANT_ID || (isGoldCoin && item.isFreeGift) || (isSilverPendant && item.isFreeGift)) {
        return acc;
      }
      return acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1));
    }, 0);

    const eligibleGoldCoinQty = isGoldCoinEnabled
      ? (diamondTotalForGoldCoin >= 100000 ? 1 : 0)
      : 0;

    // Check Spend Gift Eligibility
    const diamondTotalForSilverPendant = cart.items.reduce((acc, item) => {
      const vId = normalizeVariantId(item.variantId);
      const isSilverPendant = isPendantVariant(vId);
      const isGoldCoin = AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));
      if (vId === INSURANCE_VARIANT_ID || (isSilverPendant && item.isFreeGift) || (isGoldCoin && item.isFreeGift)) {
        return acc;
      }
      return acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1));
    }, 0);

    eligibleGiftTier = freeGiftOffer.enabled
      ? freeGiftOffer.tiers.find(
          (t) =>
            isTierLive(t) &&
            tierTriggerMet(t, { diamondTotal: diamondTotalForSilverPendant, diamondQuantity })
        )
      : null;
    const eligiblePendantId = eligibleGiftTier ? eligibleGiftTier.giftVariantId : null;

    if (eligiblePendantId) {
      try {
        const giftProd = await shopifyAdminFetch(`
          query getGiftVariantPrice($id: ID!) {
            node(id: $id) {
              ... on ProductVariant {
                price
              }
            }
          }
        `, { id: eligiblePendantId });
        giftVariantLivePrice = Number(giftProd?.node?.price || 0);
      } catch (e) {
        console.error("Failed to fetch live price for eligible gift variant:", e.message);
      }
    }
    const giftLinePrice = eligibleGiftTier
      ? (() => {
        const discount = giftLineDiscount(eligibleGiftTier);
        return discount.valueType === "PERCENTAGE"
          ? Math.max(0, giftVariantLivePrice - (giftVariantLivePrice * discount.value) / 100)
          : Math.max(0, giftVariantLivePrice - discount.value);
      })()
      : 0;

    cart.items = cart.items.map(item => {
      const vId = normalizeVariantId(item.variantId);
      const isSilverPendant = isPendantVariant(vId);
      const isGoldCoin = !isSilverPendant && AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));

      if (isSilverPendant) {
        const clean = (val) => String(val || "").replace(/^gid:\/\/shopify\/ProductVariant\//i, "").trim().toLowerCase();
        if (!eligiblePendantId || clean(vId) !== clean(eligiblePendantId)) {
          console.warn(`[Security] Removing unauthorized Free Gift from cart. Threshold not met.`);
          return null;
        }
        let eligibleQty = 1;
        if (eligibleGiftTier?.scaleQuantityWithSpend && eligibleGiftTier.min > 0) {
          eligibleQty = Math.floor(diamondTotal / eligibleGiftTier.min);
          if (eligibleGiftTier.allocationLimit) {
            eligibleQty = Math.min(eligibleGiftTier.allocationLimit, eligibleQty);
          }
          eligibleQty = Math.max(1, eligibleQty);
        }
        const validatedQty = Math.min(Number(item.quantity || 1), eligibleQty);
        return { ...item, price: giftLinePrice, finalPrice: giftLinePrice, quantity: validatedQty, isFreeGift: true };
      }

      if (isGoldCoin) {
        if (!isGoldCoinEnabled || eligibleGoldCoinQty <= 0) {
          console.warn(`[Security] Removing unauthorized Gold Coin from cart.`);
          return null;
        }
        const validatedQty = Math.min(Number(item.quantity || 1), eligibleGoldCoinQty);
        return { ...item, price: 0, finalPrice: 0, quantity: validatedQty, isFreeGift: true };
      }

      return item;
    }).filter(Boolean);

  } catch (validationError) {
    console.error("CRITICAL: Price validation failed during checkout:", validationError.message);
    const err = new Error("Price validation failed. Please refresh your cart and try again.");
    err.statusCode = 400;
    throw err;
  }

  // COUPON VALIDATION
  const secureCouponList = [];
  const discountRulesDoc = await db.collection('settings').findOne({ key: 'product_discounts_rules' });
  const discountRules = Array.isArray(discountRulesDoc?.discounts) ? discountRulesDoc.discounts : [];

  for (const couponEntry of appliedCouponList) {
    const couponCode = typeof couponEntry === "string" ? couponEntry : couponEntry?.code;
    if (couponCode) {
      try {
        const wantedCode = String(couponCode).trim().toUpperCase();
        const ruleForCode = discountRules.find(
          (d) => String(d.title || '').trim().toUpperCase() === wantedCode
        );
        const excludedRuleId = (ruleForCode?.excludedCollections || []).length > 0
          ? ruleForCode.id
          : null;
        const isExcludedLine = (item) =>
          !!excludedRuleId &&
          Array.isArray(item.excludedFromRuleIds) &&
          item.excludedFromRuleIds.includes(excludedRuleId);
        console.log(`[checkout.js] Validating coupon: ${couponCode}`);
        const discountData = await shopifyAdminFetch(`
          query getDiscount($code: String!) {
            codeDiscountNodeByCode(code: $code) {
              id
              codeDiscount {
                ... on DiscountCodeBasic {
                  __typename
                  status
                  minimumRequirement {
                    ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                    ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
                  }
                  customerGets {
                    value {
                      ... on DiscountAmount { amount { amount } }
                      ... on DiscountPercentage { percentage }
                    }
                  }
                }
              }
            }
          }
        `, { code: couponCode });

        const discountInfo = discountData?.codeDiscountNodeByCode?.codeDiscount;

        const occasionBlock = await require('../lib/occasionCoupons').entitlementError(
          db,
          couponCode,
          userId || null
        );
        if (occasionBlock) {
          console.warn(`[Security] Coupon ${couponCode} refused at checkout: ${occasionBlock}`);
          const err = new Error(occasionBlock);
          err.statusCode = 400;
          throw err;
        }

        if (discountInfo && discountInfo.status === "ACTIVE") {
          const subtotalForCoupon = cart.items.reduce((acc, item) => {
            const vId = normalizeVariantId(item.variantId);
            const isGoldCoin = AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));
            const isSilverPendant = isPendantVariant(vId);
            if (vId === INSURANCE_VARIANT_ID || (isGoldCoin && item.isFreeGift) || (isSilverPendant && item.isFreeGift)) {
              return acc;
            }
            if (isExcludedLine(item)) {
              return acc;
            }
            return acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1));
          }, 0);

          let meetsRequirements = true;
          if (discountInfo.minimumRequirement) {
            if (discountInfo.minimumRequirement.greaterThanOrEqualToSubtotal) {
              const minSubtotal = Number(discountInfo.minimumRequirement.greaterThanOrEqualToSubtotal.amount);
              if (subtotalForCoupon < minSubtotal) {
                meetsRequirements = false;
              }
            }
          }

          if (meetsRequirements) {
            const customerGetsValue = discountInfo.customerGets?.value;
            let currentCouponDiscount = 0;
            let currentCouponType = "FIXED_AMOUNT";

            if (customerGetsValue?.__typename === "DiscountPercentage" || customerGetsValue?.percentage !== undefined) {
              const percentage = Number(customerGetsValue.percentage);
              currentCouponDiscount = (subtotalForCoupon * percentage) / 100;
              currentCouponType = "PERCENTAGE";
            } else if (customerGetsValue?.__typename === "DiscountAmount" || customerGetsValue?.amount?.amount !== undefined) {
              currentCouponDiscount = Math.min(Number(customerGetsValue.amount.amount), subtotalForCoupon);
              currentCouponType = "FIXED_AMOUNT";
            }

            if (currentCouponDiscount > 0) {
              secureCouponDiscountAmount += currentCouponDiscount;
              secureCouponList.push({
                code: couponCode,
                value: currentCouponDiscount,
                valueType: currentCouponType,
              });
            }
          }
        }
      } catch (e) {
        console.error(`[Security] Coupon validation failed for ${couponCode}:`, e.message);
        if (e.statusCode) throw e;
      }
    }
  }

  if (secureCouponList.length === 1) {
    secureCouponDetails = secureCouponList[0];
  } else if (secureCouponList.length > 1) {
    secureCouponDetails = {
      code: secureCouponList.map((c) => c.code).join(" + "),
      value: secureCouponDiscountAmount,
      valueType: "FIXED_AMOUNT",
      codes: secureCouponList.map((c) => c.code),
    };
  }

  let secureNectorValue = 0;
  let secureNectorPointsUsed = 0;

  if (nectorPoints?.coin_value) {
    try {
      const numericId = String(userId || "").match(/\d+/)?.[0] || userId;
      const customerId = `shopify-${numericId}`;
      const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";

      const subtotalForNector = cart.items.reduce((acc, item) =>
        acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);

      console.log(`[checkout.js] Validating Nector points for customer: ${customerId}`);
      const nectorRes = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
        method: "POST",
        headers: { "x-source": "web", "Content-Type": "application/json" },
        body: JSON.stringify({
          customer_id: customerId,
          action: "list",
          amount: Math.max(subtotalForNector, 1)
        }),
      });

      const nectorData = await nectorRes.json();
      const promotions = nectorData?.data?.promotions || nectorData?.promotions || [];

      const matchedPromotion = promotions.find(p =>
        String(p.coin_value) === String(nectorPoints.coin_value) || p.id === nectorPoints.id
      );

      if (matchedPromotion) {
        secureNectorValue = Number(matchedPromotion.fiat_value);
        secureNectorPointsUsed = Number(matchedPromotion.coin_value);
        console.log(`[Security Check] Nector validated. Coins: ${secureNectorPointsUsed}, Fiat: ${secureNectorValue}`);
      } else {
        console.warn(`[Security] Nector promotion not found for customer: ${customerId}, requested coins: ${nectorPoints.coin_value}`);
      }
    } catch (e) {
      console.error(`[Security] Nector validation failed: ${e.message}`);
    }
  }

  const couponValue = secureCouponDiscountAmount;
  const nectorValue = secureNectorValue;

  const subtotalBeforeDiscount = cart.items.reduce((acc, item) => {
    const effectivePrice = Number(item.finalPrice || item.price || 0);
    return acc + (effectivePrice * Number(item.quantity || 1));
  }, 0);

  // Lock secured data in DB
  try {
    const targetQuery = userId ? { userId: String(userId) } : { sessionId };
    await db.collection("carts").updateOne(targetQuery, {
      $set: {
        items: cart.items,
        totalAmount: subtotalBeforeDiscount,
        secureCoupon: secureCouponDetails,
        secureNector: {
          coin_value: secureNectorPointsUsed,
          fiat_value: secureNectorValue,
          id: nectorPoints?.id
        },
        checkoutLockedAt: new Date()
      }
    });
  } catch (lockError) {
    console.error("Failed to lock secure checkout data:", lockError.message);
  }

  const expressDelivery = await resolveOrderExpressDelivery(db, {
    items: cart.items,
    shippingAddress,
    deliveryMethod: body?.deliveryMethod,
  });

  const isPickup = isPickupOrder({ shippingAddress, deliveryMethod: body?.deliveryMethod });

  const lineItems = cart.items.map(item => {
    const vId = normalizeVariantId(item.variantId);
    const isSilverPendant = isPendantVariant(vId);
    const isGoldCoin = !isSilverPendant && AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));

    const finalPriceValue = Number(item.finalPrice || 0);
    const storefrontPrice = Number(item.price || 0);
    const price = (isGoldCoin || isSilverPendant) ? 0 : (finalPriceValue > 0 ? finalPriceValue : storefrontPrice);

    const originalValue = Number(item.originalPrice || item.comparePrice || 0);
    const unitPrice = (price === 0 && originalValue > 0) ? originalValue : price;

    const orderStatus = resolveOrderStatus(item);
    const expressMatch = getLineItemExpressMatch(item, expressDelivery, { isFreeGift: isGoldCoin || isSilverPendant });

    const staticAttributes = [
      { key: "Order Status", value: orderStatus },
      { key: "_Gold Weight", value: String(item.goldWeight || "") },
      { key: "_Gold Price", value: String(item.goldPrice || "") },
      { key: "_Gold Price Per Gram", value: String(item.goldPricePerGram || "") },
      { key: "_Making Charges", value: String(item.makingCharges || "") },
      { key: "_Diamond Charges", value: String(item.diamondCharges || "") },
      { key: "_Diamond Total Pcs", value: String(item.diamondTotalPcs || "") },
      { key: "_Diamond Total Carat", value: Number(item.diamondCarat) > 0 ? String(item.diamondCarat) : "" },
      { key: "_GST", value: String(item.gst || "") },
      { key: "_Final Price", value: String(item.finalPrice || item.price || "") },
      { key: "_Shipping Date", value: String(item.shippingDate || "") },
      { key: "Variant Title", value: price === 0 ? "Free Gift" : String(item.variantTitle || "") },
      { key: "Color", value: String(item.color || "") },
      { key: "Karat", value: String(item.karat || "") },
      { key: "Size", value: String(item.size || "") },
      { key: "EngravingText", value: String(item.engravingText || item.engraving || "") },
      { key: "EngravingFont", value: String(item.engravingFont || "") },
      { key: "GiftText", value: String(item.giftText || "") },
      { key: "_gclid", value: String(gclid || "") },
    ];

    const dynamicAttributes = [];
    if (item.properties) {
      for (const [key, val] of Object.entries(item.properties)) {
        if (!val || typeof val !== 'string') continue;
        if (key.startsWith('_byj_preview') || key.startsWith('_byj_charms_json')) continue;
        if (key === 'Order Status' || key === '_Order Status' || key === '_Shipping Date') continue;
        if (orderStatus === 'MTO' && (key === '_Store Code' || key === '_Store Name' || key === 'Delivery Type')) continue;
        dynamicAttributes.push({ key, value: String(val) });
      }
    }

    const appliedDiscount = (price === 0 && unitPrice > 0) ? {
      title: "Free Gift",
      value: unitPrice,
      valueType: "FIXED_AMOUNT"
    } : undefined;

    return {
      variantId: item.variantId,
      quantity: Number(item.quantity || 1),
      originalUnitPrice: unitPrice,
      customAttributes: applyExpressToAttributes([...staticAttributes, ...dynamicAttributes], expressMatch, {
        item,
        isFreeGift: isGoldCoin || isSilverPendant,
        isPickup,
      }),
      appliedDiscount
    };
  });

  const totalDiscountAmount = couponValue + nectorValue;
  let finalDiscount = undefined;
  const discountTitles = [];
  if (couponValue > 0 && secureCouponDetails?.code) {
    discountTitles.push(secureCouponDetails.code);
  }
  if (nectorValue > 0) {
    discountTitles.push("Lucira Coins");
  }

  if (totalDiscountAmount > 0) {
    finalDiscount = {
      title: discountTitles.join(" + "),
      value: totalDiscountAmount,
      valueType: "FIXED_AMOUNT"
    };
  }

  const customAttributes = [];
  const tags = [gatewayTag];
  if (gatewayTag === "PhonePe") {
    tags.push("UPI");
  }

  const requestedPaymentMethod = body?.paymentMethod?.type === "partial_cod" ? "partial_cod" : (body?.paymentMethod?.type === "phonepe" ? "phonepe" : "razorpay");
  if (requestedPaymentMethod === "partial_cod") {
    tags.push("Partial COD");
  }
  if (secureNectorPointsUsed > 0) {
    customAttributes.push({ key: "NECTOR_USED_AMOUNT", value: String(secureNectorPointsUsed) });
    customAttributes.push({ key: "nector_points_used", value: String(secureNectorPointsUsed) });
    tags.push("nector_redeem");
  }

  if (gclid) {
    customAttributes.push({ key: "gclid", value: String(gclid) });
  }

  if (expressDelivery?.applicable) {
    const hours = Number(expressDelivery.deliveryHours) || 6;
    tags.push(`${hours}-Hour Delivery`);
    customAttributes.push({ key: "delivery_type", value: `${hours}-Hour Delivery` });
    customAttributes.push({ key: "express_delivery_hours", value: String(hours) });
    const storeCodes = (expressDelivery.stores || []).map((s) => s.code).filter(Boolean).join(", ");
    const storeNames = (expressDelivery.stores || []).map((s) => s.name).filter(Boolean).join(", ");
    if (storeCodes) customAttributes.push({ key: "express_delivery_store_code", value: storeCodes });
    if (storeNames) customAttributes.push({ key: "express_delivery_store_name", value: storeNames });
  }

  for (const [key, value] of Object.entries(utm)) {
    customAttributes.push({ key, value });
  }

  const draftOrderInput = {
    lineItems,
    appliedDiscount: finalDiscount,
    useCustomerDefaultAddress: false,
    taxExempt: true,
    shippingAddress: buildMailingAddress(shippingAddress),
    billingAddress: buildMailingAddress(billingAddress || shippingAddress),
    customAttributes: customAttributes.length > 0 ? customAttributes : undefined,
    tags
  };

  if (customer?.email) {
    draftOrderInput.email = customer.email;
  }

  const shopifyDraftData = await shopifyAdminFetch(`
    mutation draftOrderCreate($input: DraftOrderInput!) {
      draftOrderCreate(input: $input) {
        draftOrder {
          id
          totalPrice
        }
        userErrors {
          field
          message
        }
      }
    }
  `, { input: draftOrderInput });

  if (!shopifyDraftData?.draftOrderCreate) {
    console.error("Shopify Draft Order Creation failed - No response from Shopify");
    const err = new Error("Failed to communicate with Shopify");
    err.statusCode = 500;
    throw err;
  }

  const draftOrder = shopifyDraftData.draftOrderCreate.draftOrder;
  const userErrors = shopifyDraftData.draftOrderCreate.userErrors;

  if (userErrors?.length) {
    console.error("Shopify Draft Order UserErrors:", userErrors);
    const err = new Error(userErrors[0].message);
    err.statusCode = 400;
    throw err;
  }

  if (!draftOrder?.id) {
    console.error("Shopify Draft Order created but no ID returned", shopifyDraftData);
    const err = new Error("Invalid response from Shopify");
    err.statusCode = 500;
    throw err;
  }

  const paymentMethod = buildPaymentMethod(body, draftOrder.totalPrice);
  if (requestedPaymentMethod === "partial_cod" && paymentMethod.type !== "partial_cod") {
    const err = new Error("Partial COD is available only below ₹50,000");
    err.statusCode = 400;
    throw err;
  }

  return {
    cart,
    cartLookup,
    draftOrder,
    paymentMethod,
    subtotalBeforeDiscount,
    couponValue,
    nectorValue,
    secureNectorPointsUsed,
    secureNectorValue,
    userId,
    sessionId,
    gclid,
    utm,
    expressDelivery,
  };
}

async function routes(fastify, options) {

  // POST /api/payment/razorpay/order
  fastify.post('/payment/razorpay/order', async (request, reply) => {
    try {
      const body = request.body || {};
      const userId = body?.userId ? String(body.userId) : null;
      const sessionId = body?.sessionId || null;
      const context = body?.context || "storefront";
      const gclid = body?.gclid || "";
      const utm = normalizeUtms(body?.utm);

      if (!userId && !sessionId) {
        return reply.code(400).send({ error: "UserId or SessionId is required" });
      }

      const keyId = process.env.RAZORPAY_KEY_ID || "";
      const keySecret = process.env.RAZORPAY_KEY_SECRET || "";

      if (!keyId || !keySecret) {
        return reply.code(500).send({ error: "Razorpay credentials not configured on backend" });
      }

      const db = fastify.mongo.db;

      // Supported Free Gift Variant IDs for security and display
      const GOLDCOIN_100MG = "gid://shopify/ProductVariant/47661824082138";
      const GOLDCOIN_500MG = "gid://shopify/ProductVariant/47753346973914";
      const INSURANCE_VARIANT_ID = "gid://shopify/ProductVariant/47709366026458";

      // Spend-gift tiers (dashboard-configurable, no longer a single hardcoded
      // variant) — fetched once here so the identity check below (isPendantVariant,
      // reused throughout this handler) and the eligibility check further down
      // as a valid gift.
      const freeGiftOffer = await getFreeGiftOffer(db);
      const cleanVid = (val) => String(val || "").replace(/^gid:\/\/shopify\/ProductVariant\//i, "").trim().toLowerCase();
      const isPendantVariant = (id) => freeGiftOffer.enabled && freeGiftOffer.tiers.some((t) => cleanVid(t.giftVariantId) === cleanVid(id));

      const AUTHORIZED_GOLDCOINS = [GOLDCOIN_100MG];

      // Robust cart lookup matching exactly how cart.js fetches carts
      const contextCondition = { $in: [context, null, ""] };
      const lookupConditions = [];
      if (userId) {
        const rawId = String(userId).trim();
        const userConditions = [
          { userId: rawId, context: contextCondition },
          { userId: `gid://shopify/Customer/${rawId.replace("gid://shopify/Customer/", "")}`, context: contextCondition },
          { userId: rawId.replace("gid://shopify/Customer/", ""), context: contextCondition }
        ];
        lookupConditions.push({ $or: userConditions });
      }
      if (sessionId) {
        lookupConditions.push({ sessionId, context: contextCondition });
      }
      const cartLookup = lookupConditions.length === 1 ? lookupConditions[0] : { $or: lookupConditions };
      let cart = await db.collection("carts").findOne(cartLookup);

      // Helper to normalize variantId for comparison
      const normalizeVid = (id) => String(id || "").replace(/.*ProductVariant\//i, "").trim();

      // Build the canonical items list:
      // Always prefer body.items if it has MORE items than the DB cart,
      // OR if DB cart items have zero/missing prices (stale data).
      // This fixes: (a) only 1 item showing in draft order after login-merge,
      // (b) Razorpay showing ₹1 because DB cart had price=0.
      const dbItems = cart?.items || [];
      const bodyItems = (body?.items || []);

      const dbHasValidPrices = dbItems.length > 0 && dbItems.every(i => Number(i.price || 0) > 0);
      const bodyHasMoreItems = bodyItems.length > dbItems.length;
      const shouldPreferBodyItems = bodyItems.length > 0 && (dbItems.length === 0 || bodyHasMoreItems || !dbHasValidPrices);

      if (shouldPreferBodyItems) {
        console.log(`[checkout.js] Preferring body.items (${bodyItems.length}) over DB cart items (${dbItems.length}). DB prices valid: ${dbHasValidPrices}`);
        const itemsToSave = bodyItems.map(incomingItem => {
          // IMPORTANT: For dynamic jewelry pricing, finalPrice is the real computed price.
          // item.price from Shopify storefront is the Shopify-stored variant price (may be stale/inflated).
          // Always prefer finalPrice over price to get the correct checkout amount.
          const resolvedPrice = Number(incomingItem.finalPrice || incomingItem.price || 0);
          return {
            variantId: incomingItem.variantId,
            productId: incomingItem.productId || incomingItem.id,
            quantity: Number(incomingItem.quantity || 1),
            price: resolvedPrice,
            variantTitle: incomingItem.variantTitle || "",
            title: incomingItem.title || "",
            sku: incomingItem.sku || "",
            image: incomingItem.image || "",
            handle: incomingItem.handle || "",
            goldWeight: incomingItem.goldWeight || 0,
            goldPrice: incomingItem.goldPrice || 0,
            goldPricePerGram: incomingItem.goldPricePerGram || 0,
            makingCharges: incomingItem.makingCharges || 0,
            diamondCharges: incomingItem.diamondCharges || 0,
            gst: incomingItem.gst || 0,
            finalPrice: resolvedPrice,
            diamondTotalPcs: incomingItem.diamondTotalPcs || 0,
            diamondCarat: incomingItem.diamondCarat || 0,
            engraving: incomingItem.engraving || "",
            engravingText: incomingItem.engravingText || "",
            engravingFont: incomingItem.engravingFont || "",
            giftText: incomingItem.giftText || "",
            shippingDate: incomingItem.shippingDate || "",
            orderStatus: incomingItem.orderStatus || resolveOrderStatus(incomingItem),
            inStock: incomingItem.inStock,
            color: incomingItem.color || "",
            karat: incomingItem.karat || "",
            size: incomingItem.size || "",
            properties: incomingItem.properties || {},
          };
        });

        cart = {
          ...(cart || {}),
          userId: userId ? String(userId) : cart?.userId,
          sessionId: sessionId || cart?.sessionId,
          items: itemsToSave,
          totalAmount: itemsToSave.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0),
          totalQuantity: itemsToSave.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
          updatedAt: new Date(),
        };

        const { _id, ...cartWithoutId } = cart;

        // Persist the enriched cart so future lookups are correct
        const targetQuery = userId ? { userId: String(userId) } : { sessionId };
        await db.collection("carts").updateOne(targetQuery, { $set: cartWithoutId }, { upsert: true });
      } else if (dbItems.length > 0 && bodyItems.length > 0) {
        // DB cart has items, but enrich with prices from body.items where DB price is 0
        let enriched = false;
        cart.items = dbItems.map(dbItem => {
          const match = bodyItems.find(bi => normalizeVid(bi.variantId) === normalizeVid(dbItem.variantId));
          if (match) {
            let updatedItem = dbItem;

            if (match.shippingDate && dbItem.shippingDate !== match.shippingDate) {
              updatedItem = { ...updatedItem, shippingDate: match.shippingDate };
              enriched = true;
            }
            if (match.orderStatus && dbItem.orderStatus !== match.orderStatus) {
              updatedItem = { ...updatedItem, orderStatus: match.orderStatus };
              enriched = true;
            }
            if (match.inStock !== undefined && dbItem.inStock !== match.inStock) {
              updatedItem = { ...updatedItem, inStock: match.inStock };
              enriched = true;
            }

            const dbPrice = Number(dbItem.price || 0);
            const bodyFinalPrice = Number(match.finalPrice || 0);
            const bodyPrice = Number(match.finalPrice || match.price || 0);
            if (dbPrice === 0 && bodyPrice > 0) {
              enriched = true;
              const resolvedPrice = Number(match.finalPrice || match.price || 0);
              updatedItem = { ...updatedItem, price: resolvedPrice, finalPrice: resolvedPrice };
            }

            return updatedItem;
          }
          return dbItem;
        });
        if (enriched) {
          cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
          const targetQuery = userId ? { userId: String(userId) } : { sessionId };
          await db.collection("carts").updateOne(targetQuery, { $set: { items: cart.items, totalAmount: cart.totalAmount } });
        }
      } else if (!cart?.items?.length) {
        return reply.code(400).send({ error: "Your cart is empty" });
      }

      const shippingAddress = body?.shippingAddress;
      const billingAddress = body?.billingAddress;
      const customer = body?.customer;
      const appliedCoupon = body?.appliedCoupon;
      // A cart may carry two offers at once when they cover different metals
      // and therefore discount disjoint lines (canCombineOffers, storefront).
      const appliedCouponList = Array.isArray(body?.appliedCoupons) && body.appliedCoupons.length
        ? body.appliedCoupons
        : (appliedCoupon ? [appliedCoupon] : []);
      const nectorPoints = body?.nectorPoints;

      let secureCouponDetails = null;
      let secureCouponDiscountAmount = 0;
      // Set inside the price-validation try block below, read again much
      // later when building Shopify line items — needs to survive past that
      // block's scope so the gift line's actual reward (free / % / amount
      // off) is computed from the same tier the identity/eligibility check
      // already settled on, not re-derived from scratch.
      let eligibleGiftTier = null;
      // The gift variant's real live Shopify price — fetched once, before
      // the cart total is computed, and reused for both the actual charge
      // and the draft order's originalUnitPrice later. A percentage/amount
      // reward is always computed off this, never off the staff-entered
      // "worth" display value, so it can't be under- or over-charged.
      let giftVariantLivePrice = 0;

      // --- SECURITY: RE-CALCULATE PRICES SERVER-SIDE ---
      try {
        console.log(`[checkout.js] Starting price validation for ${cart.items.length} items...`);

        // Same helper the cart routes use, so the total the customer saw and the
        // amount this draft order bills are produced by one code path. Do not
        // inline a second pricing pass here — that divergence is what made the
        // Razorpay sheet disagree with the cart.
        //
        // A claimed product discount and a coupon code / Nector points are
        // mutually exclusive by policy (see useCart.js's claim/apply flows,
        // which each clear the other client-side) — but this is the final,
        // money-charging step, so it can't trust client state alone. If the
        // request is also applying a coupon or redeeming points, the claimed
        // discount is ignored here rather than risk both landing on the same
        // draft order (the coupon's `appliedDiscount` is cart-level and
        // wholly separate from repriceItems' line prices, so nothing else
        // downstream would catch two discounts stacking).
        const claimedDiscountIds = (appliedCoupon || nectorPoints)
          ? []
          : (Array.isArray(cart.claimedDiscountIds) ? cart.claimedDiscountIds : []);
        const { items: repricedItems, diamondTotal, diamondQuantity } = await repriceItems(cart.items, {
          dropInvalid: true,
          db,
          claimedDiscountIds,
        });
        const stockCheck = await reconcileCartStock(repricedItems, { db, fresh: true });
        cart.items = stockCheck.items;
        if (stockCheck.changed) {
          if (stockCheck.flippedToMto.length) {
            console.log(`[checkout.js] Live stock check (Razorpay) flipped ${stockCheck.flippedToMto.length} item(s) to MTO:`, stockCheck.flippedToMto);
          }
          if (stockCheck.reassignedStores.length) {
            console.log(`[checkout.js] Live stock check (Razorpay) reassigned ${stockCheck.reassignedStores.length} item(s):`, stockCheck.reassignedStores);
          }
          const targetQuery = userId ? { userId: String(userId) } : { sessionId };
          await db.collection("carts").updateOne(targetQuery, { $set: { items: cart.items, updatedAt: new Date() } }).catch(() => {});
        }

        // Fetch Gold Coin settings for validation
        const goldCoinSettings = await db.collection('settings').findOne({ key: 'gold_coin_offer' });
        const isGoldCoinEnabled = goldCoinSettings?.enabled ?? false;
        const goldCoinThreshold = Number(goldCoinSettings?.threshold) || 20000;

        // Supported Gold Coin Variant IDs
        const AUTHORIZED_GOLDCOINS = [
          "gid://shopify/ProductVariant/47661824082138"  // 100mg
        ];

        // Gold coin and spend-gift eligibility share the same base: diamond
        // lines only, insurance excluded.
        const diamondTotalForGoldCoin = diamondTotal;
        const diamondTotalForSilverPendant = diamondTotal;

        const eligibleGoldCoinQty = isGoldCoinEnabled ? Math.floor(diamondTotalForGoldCoin / goldCoinThreshold) : 0;
        // freeGiftOffer was fetched once near the top of this handler — reused
        // here rather than re-read, so the identity check (isPendantVariant)
        // and this eligibility check can never see different tier lists.
        // Each tier is checked against its OWN trigger (spend amount or item
        // quantity — tierTriggerMet handles both). Ranked by the gift's own
        // worth rather than by threshold, since "highest min" stops being a
        // meaningful ordering once tiers can use different trigger types —
        // worth is comparable across all of them and is literally what "best
        // tier" should mean to the shopper.
        eligibleGiftTier = freeGiftOffer.enabled
          ? freeGiftOffer.tiers
            .filter((t) => t.enabled !== false && isTierLive(t) && tierTriggerMet(t, { diamondTotal, diamondQuantity }))
            .sort((a, b) => (Number(b.giftWorthValue) || 0) - (Number(a.giftWorthValue) || 0))[0]
          : null;
        const eligiblePendantId = eligibleGiftTier?.giftVariantId || null;

        // Fetched here — before the cart total below is computed from these
        // items — not just later for the draft order's display fields. A
        // percentage/amount-off tier must actually charge the right amount,
        // not just look right on the order record.
        if (eligiblePendantId) {
          try {
            const pQuery = `query ($id: ID!) { node(id: $id) { ... on ProductVariant { price compareAtPrice } } }`;
            const pData = await shopifyAdminFetch(pQuery, { id: eligiblePendantId });
            if (pData?.node) {
              giftVariantLivePrice = Number(pData.node.price || pData.node.compareAtPrice || 0);
            }
          } catch (e) {
            console.error("Failed to fetch live price for eligible gift variant:", e.message);
          }
        }
        const giftLinePrice = eligibleGiftTier
          ? (() => {
            const discount = giftLineDiscount(eligibleGiftTier);
            return discount.valueType === "PERCENTAGE"
              ? Math.max(0, giftVariantLivePrice - (giftVariantLivePrice * discount.value) / 100)
              : Math.max(0, giftVariantLivePrice - discount.value);
          })()
          : 0;

        console.log(`[Security Check] Eligibility: Gold Coin(Qty=${eligibleGoldCoinQty}), Spend Gift(${eligiblePendantId}), GiftPrice=${giftLinePrice}, DiamondTotal=${diamondTotalForSilverPendant}, DiamondQty=${diamondQuantity}`);

        // Second pass: Validate Gift items
        cart.items = cart.items.map(item => {
          const vId = normalizeVariantId(item.variantId);
          const isSilverPendant = isPendantVariant(vId);
          const isGoldCoin = !isSilverPendant && AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));

          if (isSilverPendant) {
            const clean = (val) => String(val || "").replace(/^gid:\/\/shopify\/ProductVariant\//i, "").trim().toLowerCase();
            if (!eligiblePendantId || clean(vId) !== clean(eligiblePendantId)) {
              console.warn(`[Security] Removing unauthorized Free Gift from cart. Threshold not met.`);
              return null;
            }
            let eligibleQty = 1;
            if (eligibleGiftTier?.scaleQuantityWithSpend && eligibleGiftTier.min > 0) {
              eligibleQty = Math.floor(diamondTotal / eligibleGiftTier.min);
              if (eligibleGiftTier.allocationLimit) {
                eligibleQty = Math.min(eligibleGiftTier.allocationLimit, eligibleQty);
              }
              eligibleQty = Math.max(1, eligibleQty);
            }
            const validatedQty = Math.min(Number(item.quantity || 1), eligibleQty);
            return { ...item, price: giftLinePrice, finalPrice: giftLinePrice, quantity: validatedQty, isFreeGift: true };
          }

          if (isGoldCoin) {
            if (!isGoldCoinEnabled || eligibleGoldCoinQty <= 0) {
              console.warn(`[Security] Removing unauthorized Gold Coin from cart.`);
              return null;
            }
            const validatedQty = Math.min(Number(item.quantity || 1), eligibleGoldCoinQty);
            return { ...item, price: 0, finalPrice: 0, quantity: validatedQty, isFreeGift: true };
          }

          return item;
        }).filter(Boolean);

      } catch (validationError) {
        console.error("CRITICAL: Price validation failed during checkout:", validationError.message);
        // If critical validation fails, we should NOT proceed with potential ₹0 prices
        return reply.code(400).send({ error: "Price validation failed. Please refresh your cart and try again." });
      }
      // --- END SECURITY CHECK ---

      // --- SECURITY: VALIDATE COUPON SERVER-SIDE (After Price Re-calculation) ---
      // Each coupon is re-validated and re-priced against the server's own
      // recalculated cart — the client's amounts are never trusted — and the
      // results are summed.
      const secureCouponList = [];

      // A rule's "Exclusions" (dashboard) are carve-outs Shopify's discount
      // model cannot express, so nothing in the discount data fetched below
      // knows about them — they live in our own settings doc and have to be
      // subtracted here. The client's applicableItemIds cannot be the
      // authority at the money-charging step: a cart that applied its coupon
      // before this carve-out worked still carries the un-carved list in
      // redux-persist, and a hand-rolled request could carry anything.
      const discountRulesDoc = await db.collection('settings').findOne({ key: 'product_discounts_rules' });
      const discountRules = Array.isArray(discountRulesDoc?.discounts) ? discountRulesDoc.discounts : [];

      for (const couponEntry of appliedCouponList) {
        const couponCode = typeof couponEntry === "string" ? couponEntry : couponEntry?.code;
        if (couponCode) {
          try {
            // routes/cart.js publishes a rule's `title` AS its coupon code
            // (`code: d.title` in /coupons/active), so that is the join key
            // back to the rule holding the exclusions.
            const wantedCode = String(couponCode).trim().toUpperCase();
            const ruleForCode = discountRules.find(
              (d) => String(d.title || '').trim().toUpperCase() === wantedCode
            );
            const excludedRuleId = (ruleForCode?.excludedCollections || []).length > 0
              ? ruleForCode.id
              : null;
            // repriceItems already tagged every line with the rules whose
            // exclusions cover it, reading collection membership over the
            // Admin API (lib/cartPricing.js) — so this costs no extra
            // Shopify call and can't disagree with the tag the cart showed.
            const isExcludedLine = (item) =>
              !!excludedRuleId &&
              Array.isArray(item.excludedFromRuleIds) &&
              item.excludedFromRuleIds.includes(excludedRuleId);
            console.log(`[checkout.js] Validating coupon: ${couponCode}`);
            const discountData = await shopifyAdminFetch(`
              query getDiscount($code: String!) {
                codeDiscountNodeByCode(code: $code) {
                  id
                  codeDiscount {
                    ... on DiscountCodeBasic {
                      __typename
                      status
                      minimumRequirement {
                        ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                        ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
                      }
                      customerGets {
                        value {
                          ... on DiscountAmount { amount { amount } }
                          ... on DiscountPercentage { percentage }
                        }
                      }
                    }
                  }
                }
              }
            `, { code: couponCode });

            const discountInfo = discountData?.codeDiscountNodeByCode?.codeDiscount;

            // A birthday/anniversary coupon is one shared code gated by
            // Shopify's customer selection, which the query above does not
            // report — so the money-charging step has to check entitlement
            // itself, exactly as /api/cart/coupon/validate does. Refused
            // rather than silently dropped: the customer would otherwise be
            // billed more than the cart showed with no explanation.
            const occasionBlock = await require('../lib/occasionCoupons').entitlementError(
              db,
              couponCode,
              userId || null
            );
            if (occasionBlock) {
              console.warn(`[Security] Coupon ${couponCode} refused at checkout: ${occasionBlock}`);
              return reply.code(400).send({ error: occasionBlock });
            }

            if (discountInfo && discountInfo.status === "ACTIVE") {
              const subtotalForCoupon = cart.items.reduce((acc, item) => {
                const vId = normalizeVariantId(item.variantId);
                const isGoldCoin = AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));
                const isSilverPendant = isPendantVariant(vId);
                if (vId === INSURANCE_VARIANT_ID || (isGoldCoin && item.isFreeGift) || (isSilverPendant && item.isFreeGift)) {
                  return acc;
                }
                // An excluded line is not part of this coupon's base at all —
                // not for the discount, and not for the minimum it has to
                // clear, which is how the storefront measures it too
                // (isFeaturedOfferEligible in src/lib/coupons.js).
                if (isExcludedLine(item)) {
                  return acc;
                }
                return acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1));
              }, 0);

              // Check minimum requirement
              let meetsRequirement = true;
              const minReq = discountInfo.minimumRequirement;
              if (minReq?.greaterThanOrEqualToSubtotal?.amount) {
                if (subtotalForCoupon < Number(minReq.greaterThanOrEqualToSubtotal.amount.amount)) {
                  meetsRequirement = false;
                  console.warn(`[Security] Coupon ${couponCode} minimum subtotal not met: ${subtotalForCoupon} < ${minReq.greaterThanOrEqualToSubtotal.amount.amount}`);
                }
              }

              if (meetsRequirement) {
                let entryAmount = 0;
                if (discountInfo.customerGets?.value?.amount) {
                  entryAmount = Number(discountInfo.customerGets.value.amount.amount);
                } else if (discountInfo.customerGets?.value?.percentage !== undefined) {
                  const percentage = Number(discountInfo.customerGets.value.percentage) * 100;

                  let targetSubtotalForCoupon = subtotalForCoupon;
                  const couponObj = typeof couponEntry === "object" && couponEntry ? couponEntry : {};
                  const applicableItemIds = couponObj.applicableItemIds || [];
                  const isRestricted = couponObj.restricted ?? applicableItemIds.length > 0;

                  if (isRestricted && applicableItemIds.length > 0) {
                    targetSubtotalForCoupon = cart.items.reduce((acc, item) => {
                      const vId = normalizeVariantId(item.variantId);
                      const isGoldCoin = AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));
                      const isSilverPendant = isPendantVariant(vId);
                      if (vId === INSURANCE_VARIANT_ID || (isGoldCoin && item.isFreeGift) || (isSilverPendant && item.isFreeGift)) {
                        return acc;
                      }
                      if (isExcludedLine(item)) {
                        return acc;
                      }
                      const rawId = item.shopifyId || item.productId || item.id;
                      const gid = (rawId && String(rawId).includes("gid://")) ? rawId : `gid://shopify/Product/${rawId}`;
                      if (applicableItemIds.includes(gid)) {
                        return acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1));
                      }
                      return acc;
                    }, 0);
                  }

                  entryAmount = (targetSubtotalForCoupon * percentage) / 100;
                }
                if (entryAmount > 0) {
                  secureCouponDiscountAmount += entryAmount;
                  // Stored as FIXED_AMOUNT so downstream methods (partial COD
                  // creation) don't recalculate a percentage over the whole cart.
                  secureCouponList.push({ code: couponCode, value: entryAmount, valueType: "FIXED_AMOUNT" });
                }
                console.log(`[Security Check] Coupon ${couponCode} validated. Amount: ${entryAmount}`);
              }
            } else {
              console.warn(`[Security] Invalid or inactive coupon provided: ${couponCode}`);
            }
          } catch (e) {
            console.error(`[Security] Coupon validation failed: ${e.message}`);
          }
        }
      }

      // Downstream (order payload, partial COD) reads one details object, so a
      // validated pair collapses into a single combined line carrying the
      // summed amount and both codes in its label.
      if (secureCouponList.length === 1) {
        secureCouponDetails = secureCouponList[0];
      } else if (secureCouponList.length > 1) {
        secureCouponDetails = {
          code: secureCouponList.map((c) => c.code).join(" + "),
          value: secureCouponDiscountAmount,
          valueType: "FIXED_AMOUNT",
          codes: secureCouponList.map((c) => c.code),
        };
      }

      let secureNectorValue = 0;
      let secureNectorPointsUsed = 0;

      // --- SECURITY: VALIDATE NECTOR POINTS SERVER-SIDE ---
      if (nectorPoints?.coin_value) {
        try {
          const numericId = String(userId || "").match(/\d+/)?.[0] || userId;
          const customerId = `shopify-${numericId}`;
          const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";

          const subtotalForNector = cart.items.reduce((acc, item) =>
            acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);

          console.log(`[checkout.js] Validating Nector points for customer: ${customerId}`);
          const nectorRes = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
            method: "POST",
            headers: { "x-source": "web", "Content-Type": "application/json" },
            body: JSON.stringify({
              customer_id: customerId,
              action: "list",
              amount: Math.max(subtotalForNector, 1)
            }),
          });

          const nectorData = await nectorRes.json();
          const promotions = nectorData?.data?.promotions || nectorData?.promotions || [];

          // Match by coin_value or id
          const matchedPromotion = promotions.find(p =>
            String(p.coin_value) === String(nectorPoints.coin_value) || p.id === nectorPoints.id
          );

          if (matchedPromotion) {
            secureNectorValue = Number(matchedPromotion.fiat_value);
            secureNectorPointsUsed = Number(matchedPromotion.coin_value);
            console.log(`[Security Check] Nector validated. Coins: ${secureNectorPointsUsed}, Fiat: ${secureNectorValue}`);
          } else {
            console.warn(`[Security] Nector promotion not found for customer: ${customerId}, requested coins: ${nectorPoints.coin_value}`);
          }
        } catch (e) {
          console.error(`[Security] Nector validation failed: ${e.message}`);
        }
      }

      const couponValue = secureCouponDiscountAmount;
      const nectorValue = secureNectorValue;

      // Use finalPrice preferentially for subtotal (it's the real computed price for dynamic jewelry pricing)
      const subtotalBeforeDiscount = cart.items.reduce((acc, item) => {
        const effectivePrice = Number(item.finalPrice || item.price || 0);
        return acc + (effectivePrice * Number(item.quantity || 1));
      }, 0);
      const finalTotal = Math.max(0, subtotalBeforeDiscount - nectorValue - couponValue);

      // --- SECURITY: LOCK THE SECURED DATA IN DB ---
      try {
        const targetQuery = userId ? { userId: String(userId) } : { sessionId };
        await db.collection("carts").updateOne(targetQuery, {
          $set: {
            items: cart.items,
            totalAmount: subtotalBeforeDiscount,
            secureCoupon: secureCouponDetails,
            secureNector: {
              coin_value: secureNectorPointsUsed,
              fiat_value: secureNectorValue,
              id: nectorPoints?.id
            },
            checkoutLockedAt: new Date()
          }
        });
        console.log(`[checkout.js] Secured checkout data locked in DB for ${userId || sessionId}`);
      } catch (lockError) {
        console.error("Failed to lock secure checkout data:", lockError.message);
      }
      // --- END LOCK ---

      // giftVariantLivePrice was already fetched above (before the cart total
      // was computed) — reused here rather than fetching Shopify again for
      // the same variant.

      const expressDelivery = await resolveOrderExpressDelivery(db, {
        items: cart.items,
        shippingAddress,
        deliveryMethod: body?.deliveryMethod,
      });

      const isPickup = isPickupOrder({ shippingAddress, deliveryMethod: body?.deliveryMethod });

      // Prepare line items
      const lineItems = cart.items.map(item => {
        const vId = normalizeVariantId(item.variantId);
        const isSilverPendant = isPendantVariant(vId);
        const isGoldCoin = !isSilverPendant && AUTHORIZED_GOLDCOINS.some(id => String(vId).includes(id.replace("gid://shopify/ProductVariant/", "")));

        const finalPriceValue = Number(item.finalPrice || 0);
        const storefrontPrice = Number(item.price || 0);
        const price = (isGoldCoin || isSilverPendant) ? 0 : (finalPriceValue > 0 ? finalPriceValue : storefrontPrice);

        const originalValue = Number(item.originalPrice || item.comparePrice || 0);
        const unitPrice = (price === 0 && originalValue > 0) ? originalValue : price;

        const orderStatus = resolveOrderStatus(item);
        const expressMatch = getLineItemExpressMatch(item, expressDelivery, { isFreeGift: isGoldCoin || isSilverPendant });

        const staticAttributes = [
          { key: "Order Status", value: orderStatus },
          { key: "_Gold Weight", value: String(item.goldWeight || "") },
          { key: "_Gold Price", value: String(item.goldPrice || "") },
          { key: "_Gold Price Per Gram", value: String(item.goldPricePerGram || "") },
          { key: "_Making Charges", value: String(item.makingCharges || "") },
          { key: "_Diamond Charges", value: String(item.diamondCharges || "") },
          { key: "_Diamond Total Pcs", value: String(item.diamondTotalPcs || "") },
          { key: "_Diamond Total Carat", value: String(item.diamondCarat || "") },
          { key: "_GST", value: String(item.gst || "") },
          { key: "_Final Price", value: String(item.finalPrice || item.price || "") },
          { key: "_Shipping Date", value: String(item.shippingDate || "") },
          { key: "Variant Title", value: isGoldCoin || isSilverPendant ? (eligibleGiftTier?.title || "Free Gift") : String(item.variantTitle || "") },
          { key: "Color", value: String(item.color || "") },
          { key: "Karat", value: String(item.karat || "") },
          { key: "Size", value: String(item.size || "") },
          { key: "EngravingText", value: String(item.engravingText || item.engraving || "") },
          { key: "EngravingFont", value: String(item.engravingFont || "") },
          { key: "GiftText", value: String(item.giftText || "") },
          { key: "_gclid", value: String(gclid || "") },
        ];

        const dynamicAttributes = [];
        if (item.properties) {
          for (const [key, val] of Object.entries(item.properties)) {
            if (!val || typeof val !== 'string') continue;
            if (key.startsWith('_byj_preview') || key.startsWith('_byj_charms_json')) continue;
            if (key === 'Order Status' || key === '_Order Status' || key === '_Shipping Date') continue;
            if (orderStatus === 'MTO' && (key === '_Store Code' || key === '_Store Name' || key === 'Delivery Type')) continue;
            dynamicAttributes.push({ key, value: String(val) });
          }
        }

        const mergedAttrs = applyExpressToAttributes([...staticAttributes, ...dynamicAttributes], expressMatch, {
          item,
          isFreeGift: isGoldCoin || isSilverPendant,
          isPickup,
        })
          .filter(attr => attr.value !== "" && attr.value !== "0" && attr.value !== "undefined");

        const lineItem = {
          quantity: Number(item.quantity || 1),
          originalUnitPrice: isGoldCoin ? 0 : (isSilverPendant ? String(giftVariantLivePrice || unitPrice || 0) : unitPrice),
          customAttributes: mergedAttrs,
        };

        if (isGoldCoin) {
          lineItem.title = item.title || "Free Gold Coin";
        } else {
          lineItem.variantId = normalizeVariantId(item.variantId);
        }

        // Gold coin stays a flat 100%-off free gift. The spend-gift line's
        // discount comes from its own tier's rewardType — free (100% off,
        // the default), percentage, or a fixed amount off — computed against
        // originalUnitPrice above, which is the variant's real live Shopify
        // price, never the staff-entered "worth" display value.
        if (price === 0 && isGoldCoin) {
          lineItem.appliedDiscount = { title: "Free Gift", value: 100, valueType: "PERCENTAGE" };
        } else if (isSilverPendant && eligibleGiftTier) {
          const discount = giftLineDiscount(eligibleGiftTier);
          lineItem.appliedDiscount = { title: eligibleGiftTier.title || "Free Gift", ...discount };
        }
        return lineItem;
      });

      // Combine Nector Points and Coupon into a single order-level discount
      // so it appears in the bottom summary box in Shopify Admin.
      let finalDiscount = undefined;
      let totalDiscountAmount = 0;
      let discountTitles = [];

      if (couponValue > 0) {
        totalDiscountAmount += couponValue;
        discountTitles.push(secureCouponDetails?.code || "Coupon Discount");
      }

      if (nectorValue > 0) {
        totalDiscountAmount += nectorValue;
        discountTitles.push(nectorPoints?.id || "Nector Discount");
      }

      if (totalDiscountAmount > 0) {
        finalDiscount = {
          title: discountTitles.join(" + "),
          value: totalDiscountAmount,
          valueType: "FIXED_AMOUNT"
        };
      }

      // STEP 1: Create Shopify Draft Order
      const customAttributes = [];
      const tags = ["Razorpay"];
      const requestedPaymentMethod = body?.paymentMethod?.type === "partial_cod" ? "partial_cod" : "razorpay";
      if (requestedPaymentMethod === "partial_cod") {
        tags.push("Partial COD");
      }
      if (secureNectorPointsUsed > 0) {
        customAttributes.push({ key: "NECTOR_USED_AMOUNT", value: String(secureNectorPointsUsed) });
        customAttributes.push({ key: "nector_points_used", value: String(secureNectorPointsUsed) });
        tags.push("nector_redeem");
      }

      if (gclid) {
        customAttributes.push({ key: "gclid", value: String(gclid) });
      }

      if (expressDelivery?.applicable) {
        const hours = Number(expressDelivery.deliveryHours) || 6;
        tags.push(`${hours}-Hour Delivery`);
        customAttributes.push({ key: "delivery_type", value: `${hours}-Hour Delivery` });
        customAttributes.push({ key: "express_delivery_hours", value: String(hours) });
        const storeCodes = (expressDelivery.stores || []).map((s) => s.code).filter(Boolean).join(", ");
        const storeNames = (expressDelivery.stores || []).map((s) => s.name).filter(Boolean).join(", ");
        if (storeCodes) customAttributes.push({ key: "express_delivery_store_code", value: storeCodes });
        if (storeNames) customAttributes.push({ key: "express_delivery_store_name", value: storeNames });
      }

      for (const [key, value] of Object.entries(utm)) {
        customAttributes.push({ key, value });
      }

      const draftOrderInput = {
        lineItems,
        appliedDiscount: finalDiscount,
        useCustomerDefaultAddress: false,
        taxExempt: true,
        shippingAddress: buildMailingAddress(shippingAddress),
        billingAddress: buildMailingAddress(billingAddress || shippingAddress),
        customAttributes: customAttributes.length > 0 ? customAttributes : undefined,
        tags: tags
      };

      if (customer?.email) {
        draftOrderInput.email = customer.email;
      }

      const shopifyDraftData = await shopifyAdminFetch(`
        mutation draftOrderCreate($input: DraftOrderInput!) {
          draftOrderCreate(input: $input) {
            draftOrder {
              id
              totalPrice
            }
            userErrors {
              field
              message
            }
          }
        }
      `, { input: draftOrderInput });

      if (!shopifyDraftData?.draftOrderCreate) {
        console.error("Shopify Draft Order Creation failed - No response from Shopify");
        return reply.code(500).send({ error: "Failed to communicate with Shopify" });
      }

      const draftOrder = shopifyDraftData.draftOrderCreate.draftOrder;
      const userErrors = shopifyDraftData.draftOrderCreate.userErrors;

      if (userErrors?.length) {
        console.error("Shopify Draft Order UserErrors:", userErrors);
        return reply.code(400).send({ error: userErrors[0].message });
      }

      if (!draftOrder?.id) {
        console.error("Shopify Draft Order created but no ID returned", shopifyDraftData);
        return reply.code(500).send({ error: "Invalid response from Shopify" });
      }

      const paymentMethod = buildPaymentMethod(body, draftOrder.totalPrice);
      if (requestedPaymentMethod === "partial_cod" && paymentMethod.type !== "partial_cod") {
        return reply.code(400).send({ error: "Partial COD is available only below ₹50,000" });
      }

      // STEP 2: Create Razorpay Order using Draft Order Total, or prepaid amount for Partial COD.
      const amountInSubunits = toSubunits(paymentMethod.prepaidAmount);
      console.log(`Creating Razorpay Order for amount: ${amountInSubunits} subunits (Draft: ${draftOrder.id})`);

      const razorpayResponse = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: amountInSubunits,
          currency: "INR",
          receipt: draftOrder.id,
        }),
      });

      if (!razorpayResponse.ok) {
        const errorData = await razorpayResponse.json();
        console.error("Razorpay API Error:", errorData);
        return reply.code(500).send({ error: "Payment gateway error", message: errorData?.error?.description || "Razorpay initialization failed" });
      }

      const razorpayOrder = await razorpayResponse.json();

      return {
        key: keyId,
        amount: amountInSubunits,
        currency: "INR",
        orderId: razorpayOrder.id,
        draftId: draftOrder.id,
        customer: body?.customer,
        shippingAddress: body?.shippingAddress,
        billingAddress: body?.billingAddress,
        paymentMethod,
        // What this order actually bills, broken down. The storefront compares it
        // against the summary it rendered and refuses to open the Razorpay sheet
        // on a mismatch, so a customer is never charged a total they never saw.
        pricing: {
          subtotal: subtotalBeforeDiscount,
          couponDiscount: couponValue,
          pointsDiscount: nectorValue,
          grandTotal: Number(draftOrder.totalPrice),
        },
      };
    } catch (error) {
      console.error("DRAFT ORDER FLOW ERROR:", error);
      return reply.code(500).send({ error: "Failed to initialize checkout", message: error.stack || String(error) });
    }
  });

  // POST /api/payment/razorpay/complete
  fastify.post('/payment/razorpay/complete', async (request, reply) => {
    try {
      const body = request.body || {};
      const userId = body?.userId ? String(body.userId) : null;
      const sessionId = body?.sessionId || null;
      const razorpayOrderId = String(body?.razorpayOrderId || "").trim();
      const razorpayPaymentId = String(body?.razorpayPaymentId || "").trim();
      const razorpaySignature = String(body?.razorpaySignature || "").trim();
      const draftId = body?.draftId;
      const gclid = body?.gclid || "";
      const utm = normalizeUtms(body?.utm);

      const nectorPoints = body?.nectorPoints;

      console.log("COMPLETE ORDER REQUEST:", { userId, sessionId, razorpayOrderId, razorpayPaymentId, draftId });

      if (!userId && !sessionId) {
        return reply.code(400).send({ error: "UserId or SessionId is required" });
      }

      if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !draftId) {
        return reply.code(400).send({ error: "Payment details are incomplete" });
      }

      const secret = process.env.RAZORPAY_KEY_SECRET || "";
      if (!verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature, secret })) {
        console.error("Razorpay signature verification failed");
        return reply.code(400).send({ error: "Invalid payment signature" });
      }

      const db = fastify.mongo.db;
      const cartCollection = db.collection("carts");
      const paymentCollection = db.collection("shopify_order_payments");
      const ordersCollection = db.collection("orders");

      const cartConditions = [];
      if (userId) {
        const rawId = String(userId).trim();
        cartConditions.push({ userId: rawId });
        const match = rawId.match(/\d+/);
        if (match) {
          cartConditions.push({ userId: match[0] }); // String
          cartConditions.push({ userId: Number(match[0]) }); // Number
          cartConditions.push({ userId: `gid://shopify/Customer/${match[0]}` });
        }
      }
      if (sessionId) {
        cartConditions.push({ sessionId });
      }

      const cartLookup = cartConditions.length > 0 ? { $or: cartConditions } : { _id: "impossible" };
      let cart = await cartCollection.findOne(cartLookup);

      if (!cart || !cart.items || cart.items.length === 0) {
        console.error("Cart not found or empty during completion! Lookup:", JSON.stringify(cartLookup));
        // Fallback: try to find any cart with this session
        if (sessionId) {
          cart = await cartCollection.findOne({ sessionId });
        }

        // Final fallback: use items passed from the frontend Redux state directly!
        if ((!cart || !cart.items || cart.items.length === 0) && body?.cartItems?.length > 0) {
          console.log("Using body.cartItems fallback because DB cart is empty or missing.");
          cart = { items: body.cartItems, userId, sessionId };
        }

        if (!cart || !cart.items || cart.items.length === 0) {
          return reply.code(400).send({ error: "Cart is empty or expired. Please add items again." });
        }
      }

      // Final live store-stock guard on fallback / Partial COD completion path too.
      try {
        const completeStockCheck = await reconcileCartStock(cart.items, { db, fresh: true });
        cart.items = completeStockCheck.items;
      } catch (stockErr) {
        console.warn("[Razorpay Complete] Live stock check skipped:", stockErr.message);
      }

      // --- SECURITY: RE-VERIFY PAYMENT METHOD ---
      // Re-calculate grand total based on DB cart (locked items) and secure discounts
      const subtotal = cart.items.reduce((acc, item) =>
        acc + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);

      const secureCoupon = cart.secureCoupon;
      let couponValue = 0;
      if (secureCoupon) {
        const couponDetails = typeof secureCoupon === "object" ? secureCoupon : { value: 0, valueType: "FIXED_AMOUNT" };
        if (couponDetails.valueType === "FIXED_AMOUNT") couponValue = Number(couponDetails.value);
        else if (couponDetails.valueType === "PERCENTAGE") couponValue = (subtotal * Number(couponDetails.value)) / 100;
      }
      const nectorValue = Number(cart.secureNector?.fiat_value || 0);
      const grandTotal = Math.max(0, subtotal - couponValue - nectorValue);

      // FORCE re-calculate paymentMethod on server. DO NOT trust body.paymentMethod
      const paymentMethod = buildPaymentMethod(body, grandTotal);
      console.log(`[Security Check] Final Payment Verification: Type=${paymentMethod.type}, Prepaid=${paymentMethod.prepaidAmount}, COD=${paymentMethod.codAmount}, Total=${paymentMethod.grandTotal}`);

      const secureNector = cart?.secureNector || nectorPoints;
      const expressDelivery = await resolveOrderExpressDelivery(db, {
        items: cart.items,
        shippingAddress: body?.shippingAddress,
        deliveryMethod: body?.deliveryMethod,
      });

      if (paymentMethod.type === "partial_cod") {
        const partialOrder = await createPartialCodOrder({
          cart,
          customer: body?.customer,
          shippingAddress: body?.shippingAddress,
          billingAddress: body?.billingAddress || body?.shippingAddress,
          razorpayOrderId,
          razorpayPaymentId,
          appliedCoupon: cart?.secureCoupon || body?.appliedCoupon,
          nectorPoints: secureNector,
          paymentMethod,
          gclid,
          utm,
          expressDelivery,
          deliveryMethod: body?.deliveryMethod,
        });

        if (!partialOrder?.id) {
          return reply.code(500).send({ error: "Failed to create Partial COD order" });
        }

        try {
          await shopifyAdminFetch(`
            mutation draftOrderDelete($input: DraftOrderDeleteInput!) {
              draftOrderDelete(input: $input) {
                deletedId
                userErrors { field message }
              }
            }
          `, { input: { id: draftId } });
        } catch (deleteDraftError) {
          console.error("Unable to delete unused Partial COD draft:", deleteDraftError);
        }

        // Convert experiment log → custom.optiphoenix (best-effort, not awaited).
        saveOptiPhoenix(partialOrder.customer?.id, body?.conv_exp_log);

        const shopifyOrderId = partialOrder.admin_graphql_api_id || `gid://shopify/Order/${partialOrder.id}`;
        if (secureNector?.coin_value) {
          const cartTotalAmount = cart?.items?.reduce((acc, item) =>
            acc + (Number(item.price || 0) * Number(item.quantity || 1)), 0) || 0;

          await callNectorPerform({
            userId,
            orderId: shopifyOrderId,
            amount: Math.max(cartTotalAmount, 1)
          });
        }

        const orderRecord = {
          shopifyOrderId,
          shopifyOrderName: partialOrder.name,
          razorpayOrderId,
          razorpayPaymentId,
          userId: userId || null,
          sessionId: sessionId || null,
          totalAmount: Number(partialOrder.total_price || paymentMethod.grandTotal || 0),
          customer: body?.customer,
          shippingAddress: body?.shippingAddress,
          billingAddress: body?.billingAddress,
          paymentMethod,
          partialCodPaymentRecorded: true,
          status: "PARTIAL_COD",
          createdAt: new Date(),
        };

        // await ordersCollection.insertOne(orderRecord);
        // await paymentCollection.insertOne({
        //   ...orderRecord,
        //   razorpaySignature,
        //   updatedAt: new Date()
        // });
        if (cart?._id) {
          await cartCollection.updateOne({ _id: cart._id }, { $set: { items: [], updatedAt: new Date() } });
        } else {
          await cartCollection.updateOne(cartLookup, { $set: { items: [], updatedAt: new Date() } });
        }

        return {
          success: true,
          shopifyOrderId,
          shopifyOrderName: partialOrder.name,
        };
      }

      // STEP 1: Update Draft Order with final details (Address, Properties, etc.)
      const tags = ["Razorpay"];
      if (paymentMethod.type === "partial_cod") {
        tags.push("Partial COD");
      }
      if (secureNector?.coin_value) {
        tags.push("nector_redeem");
      }
      if (expressDelivery?.applicable) {
        tags.push(`${Number(expressDelivery.deliveryHours) || 6}-Hour Delivery`);
      }

      await shopifyAdminFetch(`
        mutation draftOrderUpdate($id: ID!, $input: DraftOrderInput!) {
          draftOrderUpdate(id: $id, input: $input) {
            draftOrder { id }
            userErrors { field message }
          }
        }
      `, {
        id: draftId,
        input: {
          shippingAddress: buildMailingAddress(body?.shippingAddress),
          billingAddress: buildMailingAddress(body?.billingAddress || body?.shippingAddress),
          note: buildOrderNote({
            shippingAddress: body?.shippingAddress,
            billingAddress: body?.billingAddress,
            paymentMethod,
            expressDelivery,
          }),
          tags: tags,
          customAttributes: buildOrderCustomAttributes({
            shippingAddress: body?.shippingAddress,
            billingAddress: body?.billingAddress,
            razorpayOrderId,
            razorpayPaymentId,
            nectorPoints: secureNector,
            paymentMethod,
            gclid,
            utm,
            expressDelivery,
          })
        }
      });

      // STEP 2: Complete Shopify Draft Order
      console.log("Completing draft order:", draftId);
      const shopifyData = await shopifyAdminFetch(`
        mutation draftOrderComplete($id: ID!, $paymentPending: Boolean) {
          draftOrderComplete(id: $id, paymentPending: $paymentPending) {
            draftOrder {
              id
              order {
                id
                name
                customer { id }
                totalPriceSet {
                  shopMoney {
                    amount
                  }
                }
              }
            }
            userErrors {
              field
              message
            }
          }
        }
      // paymentPending: true for every order — the payment is recorded right after
      // under its real name ("Razorpay") instead of Shopify's draft default "manual".
      `, { id: draftId, paymentPending: true });

      const payload = shopifyData.draftOrderComplete;

      if (!payload) {
        throw new Error("Invalid response from draftOrderComplete: payload is null");
      }

      if (payload?.userErrors?.some(e => e.message.toLowerCase().includes("already completed") || e.message.toLowerCase().includes("not open"))) {
        console.log("Draft order already completed or not open:", draftId);
        await cartCollection.updateOne(cartLookup, { $set: { items: [], updatedAt: new Date() } });
        return {
          success: true,
          message: "Order already completed"
        };
      }

      if (payload?.userErrors?.length) {
        console.error("DraftOrderComplete UserErrors:", payload.userErrors);
        return reply.code(400).send({ error: payload.userErrors[0].message });
      }

      if (!payload.draftOrder) {
        throw new Error("DraftOrder is null in completion response");
      }

      const order = payload.draftOrder.order;

      if (!order) {
        throw new Error("Order was not created from Draft Order");
      }

      console.log("Order completed successfully:", order.name);

      // Convert experiment log → custom.optiphoenix (best-effort, not awaited).
      saveOptiPhoenix(order.customer?.id, body?.conv_exp_log);

      let partialCodPaymentRecorded = false;
      if (paymentMethod.type === "partial_cod") {
        try {
          const recordedPaymentOrder = await recordPartialCodPayment({
            orderId: order.id,
            amount: paymentMethod.prepaidAmount,
            razorpayPaymentId,
            gatewayName: "Razorpay",
          });

          partialCodPaymentRecorded = Boolean(recordedPaymentOrder);
          console.log("Partial COD payment record result:", recordedPaymentOrder);
        } catch (paymentRecordError) {
          console.error("Partial COD payment could not be recorded in Shopify:", paymentRecordError);
        }
      } else {
        const prepaidResult = await recordPrepaidPayment({
          orderId: order.id,
          gatewayName: "Razorpay",
          paymentId: razorpayPaymentId,
        });
        console.log(`[Razorpay Complete] Payment recorded on ${order.name}:`, prepaidResult);
      }

      // STEP 3: Nector Point Redemption (Server-Side)
      if (secureNector?.coin_value) {
        const cartTotalAmount = cart?.items?.reduce((acc, item) =>
          acc + (Number(item.price || 0) * Number(item.quantity || 1)), 0) || 0;

        await callNectorPerform({
          userId,
          orderId: order.id,
          amount: Math.max(cartTotalAmount, 1)
        });
      }

      // STEP 4: Save to Local MongoDB
      const orderRecord = {
        shopifyOrderId: order.id,
        shopifyOrderName: order.name,
        razorpayOrderId,
        razorpayPaymentId,
        userId: userId || null,
        sessionId: sessionId || null,
        totalAmount: Number(order.totalPriceSet.shopMoney.amount),
        customer: body?.customer,
        shippingAddress: body?.shippingAddress,
        billingAddress: body?.billingAddress,
        paymentMethod,
        partialCodPaymentRecorded,
        status: paymentMethod.type === "partial_cod" ? "PARTIAL_COD" : "PAID",
        createdAt: new Date(),
      };

      // await ordersCollection.insertOne(orderRecord);
      // await paymentCollection.insertOne({
      //   ...orderRecord,
      //   razorpaySignature,
      //   updatedAt: new Date()
      // });

      // STEP 5: Clear Cart
      console.log("Clearing cart for user:", userId || sessionId);
      if (cart?._id) {
        await cartCollection.updateOne({ _id: cart._id }, { $set: { items: [], updatedAt: new Date() } });
      } else {
        await cartCollection.updateOne(cartLookup, { $set: { items: [], updatedAt: new Date() } });
      }

      return {
        success: true,
        shopifyOrderId: order.id,
        shopifyOrderName: order.name,
      };
    } catch (error) {
      console.error("COMPLETE ORDER ERROR:", error);
      return reply.code(500).send({
        error: "Backend Error: " + (error.message || String(error)),
        details: error.stack
      });
    }
  });

  // POST /api/payment/phonepe/order
  fastify.post('/payment/phonepe/order', async (request, reply) => {
    try {
      const body = request.body || {};
      const db = fastify.mongo.db;

      const {
        cart,
        draftOrder,
        paymentMethod,
        subtotalBeforeDiscount,
        couponValue,
        nectorValue,
        secureNectorPointsUsed,
        secureNectorValue,
        userId,
        sessionId,
        gclid,
        utm,
        expressDelivery,
      } = await prepareCheckoutDraftOrder({ db, body, gatewayTag: "PhonePe" });

      const merchantOrderId = `LCR_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
      const amountInPaise = toSubunits(paymentMethod.prepaidAmount);
      const redirectBaseUrl = body.redirectBaseUrl || process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";
      const redirectUrl = `${redirectBaseUrl}/checkout/payment/phonepe-callback?merchantOrderId=${encodeURIComponent(merchantOrderId)}`;
      const isPartialCod = paymentMethod?.type === "partial_cod";

      if (!isPartialCod && paymentMethod.prepaidAmount > 100000) {
        return reply.code(400).send({
          success: false,
          error: "UPI payment is not available for orders greater than ₹1,00,000",
        });
      }

      console.log(`[PhonePe Order] Creating session: merchantOrderId=${merchantOrderId}, amount=${amountInPaise} paise, isPartialCod=${isPartialCod}, redirectUrl=${redirectUrl}`);

      const customerPhone =
        body?.shippingAddress?.phone ||
        body?.customer?.phone ||
        body?.customer?.contact ||
        body?.billingAddress?.phone ||
        null;

      const phonePeResult = await createPhonePePayment({
        merchantOrderId,
        amountInPaise,
        redirectUrl,
        message: isPartialCod ? "Lucira Partial COD Advance" : "Lucira Jewelry Order",
        upiOnly: !isPartialCod,
        phoneNumber: customerPhone,
      });

      const phonepeOrdersCollection = db.collection("phonepe_orders");
      await phonepeOrdersCollection.insertOne({
        merchantOrderId,
        phonepeOrderId: phonePeResult.orderId,
        draftId: draftOrder.id,
        userId: userId || null,
        sessionId: sessionId || null,
        amount: paymentMethod.prepaidAmount,
        amountInPaise,
        paymentMethod,
        cart,
        customer: body?.customer,
        shippingAddress: body?.shippingAddress,
        billingAddress: body?.billingAddress,
        appliedCoupons: body?.appliedCoupons,
        appliedCoupon: body?.appliedCoupon,
        nectorPoints: body?.nectorPoints,
        secureNector: {
          coin_value: secureNectorPointsUsed,
          fiat_value: secureNectorValue,
          id: body?.nectorPoints?.id,
        },
        gclid,
        utm,
        deliveryMethod: body?.deliveryMethod || null,
        expressDelivery: expressDelivery || null,
        status: "PENDING",
        phonepeResponse: phonePeResult,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      return {
        success: true,
        merchantOrderId,
        orderId: phonePeResult.orderId,
        redirectUrl: phonePeResult.redirectUrl,
        draftId: draftOrder.id,
        paymentMethod,
        pricing: {
          subtotal: subtotalBeforeDiscount,
          couponDiscount: couponValue,
          pointsDiscount: nectorValue,
          grandTotal: Number(draftOrder.totalPrice),
        },
      };
    } catch (error) {
      console.error("[PhonePe Order Error]:", error);
      return reply.code(error.statusCode || 500).send({ error: error.message || "Failed to initialize PhonePe order", message: error.stack || String(error) });
    }
  });

  // POST /api/payment/phonepe/verify
  fastify.post('/payment/phonepe/verify', async (request, reply) => {
    try {
      const body = request.body || {};
      const merchantOrderId = String(body?.merchantOrderId || "").trim();

      if (!merchantOrderId) {
        return reply.code(400).send({ error: "merchantOrderId is required" });
      }

      const db = fastify.mongo.db;
      const phonepeOrdersCollection = db.collection("phonepe_orders");
      const cartCollection = db.collection("carts");

      const orderRecord = await phonepeOrdersCollection.findOne({ merchantOrderId });
      if (!orderRecord) {
        return reply.code(404).send({ error: "PhonePe order not found" });
      }

      // If already verified and completed, return idempotent success immediately
      if ((orderRecord.status === "COMPLETED" || orderRecord.status === "PARTIAL_COD") && orderRecord.shopifyOrderName) {
        return {
          success: true,
          shopifyOrderId: orderRecord.shopifyOrderId,
          shopifyOrderName: orderRecord.shopifyOrderName,
        };
      }

      // Check status directly with PhonePe
      const phonepeStatus = await getPhonePeOrderStatus(merchantOrderId);
      console.log(`[PhonePe Verify] status for ${merchantOrderId}:`, phonepeStatus?.state);

      if (phonepeStatus?.state === "COMPLETED") {
        // ATOMIC CLAIM: Only one concurrent execution may process and create the Shopify order
        const claim = await phonepeOrdersCollection.findOneAndUpdate(
          {
            merchantOrderId,
            status: { $nin: ["COMPLETED", "PARTIAL_COD", "PROCESSING"] },
          },
          {
            $set: {
              status: "PROCESSING",
              processingStartedAt: new Date(),
            },
          },
          { returnDocument: "after" }
        );

        // If not claimed by this request, another worker is already in flight or has completed it
        if (!claim || claim.status !== "PROCESSING") {
          console.log(`[PhonePe Verify] Concurrent execution detected for ${merchantOrderId}. Waiting for in-flight processing to complete...`);
          for (let i = 0; i < 50; i++) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            const fresh = await phonepeOrdersCollection.findOne({ merchantOrderId });
            if (fresh && (fresh.status === "COMPLETED" || fresh.status === "PARTIAL_COD") && fresh.shopifyOrderName) {
              return {
                success: true,
                shopifyOrderId: fresh.shopifyOrderId,
                shopifyOrderName: fresh.shopifyOrderName,
              };
            }
            if (fresh && fresh.status === "FAILED") {
              return {
                success: false,
                state: "FAILED",
                message: "Payment processing failed",
              };
            }
          }
          const finalFresh = await phonepeOrdersCollection.findOne({ merchantOrderId });
          if (finalFresh?.shopifyOrderName) {
            return {
              success: true,
              shopifyOrderId: finalFresh.shopifyOrderId,
              shopifyOrderName: finalFresh.shopifyOrderName,
            };
          }
          return reply.code(409).send({ error: "Order is already being processed. Please refresh in a few moments." });
        }

        const draftId = orderRecord.draftId;
        const paymentMethod = orderRecord.paymentMethod || { type: "phonepe", grandTotal: orderRecord.amount };
        const isPartialCod = paymentMethod.type === "partial_cod";
        const paymentDetails = phonepeStatus.paymentDetails || [];
        const phonepeTransactionId = paymentDetails[0]?.transactionId || phonepeStatus.orderId || merchantOrderId;
        const secureNector = orderRecord.secureNector;

        let shopifyOrderId = null;
        let shopifyOrderName = null;

        try {
          if (isPartialCod) {
            // Extra safety: double check if an order was somehow already created in DB
            const existingOrderCheck = await phonepeOrdersCollection.findOne({ merchantOrderId });
            if (existingOrderCheck?.shopifyOrderId && existingOrderCheck?.shopifyOrderName) {
              return {
                success: true,
                shopifyOrderId: existingOrderCheck.shopifyOrderId,
                shopifyOrderName: existingOrderCheck.shopifyOrderName,
              };
            }

            // Retrieve cart from orderRecord, DB cart, or reconstruct from draft order
            let cart = orderRecord.cart;
            if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
              const cartLookupConditions = [];
              if (orderRecord.userId) cartLookupConditions.push({ userId: String(orderRecord.userId) });
              if (orderRecord.sessionId) cartLookupConditions.push({ sessionId: orderRecord.sessionId });
              if (cartLookupConditions.length > 0) {
                cart = await cartCollection.findOne({ $or: cartLookupConditions });
              }
            }

            if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
              try {
                const draftData = await shopifyAdminFetch(`
                  query getDraftOrder($id: ID!) {
                    draftOrder(id: $id) {
                      lineItems(first: 50) {
                        nodes {
                          title
                          quantity
                          originalUnitPriceSet { shopMoney { amount } }
                          variant { id }
                          customAttributes { key value }
                        }
                      }
                    }
                  }
                `, { id: draftId });

                const nodes = draftData?.draftOrder?.lineItems?.nodes || [];
                if (nodes.length > 0) {
                  cart = {
                    items: nodes.map(n => ({
                      title: n.title,
                      quantity: n.quantity,
                      price: Number(n.originalUnitPriceSet?.shopMoney?.amount || 0),
                      variantId: n.variant?.id,
                      properties: (n.customAttributes || []).reduce((acc, a) => {
                        acc[a.key] = a.value;
                        return acc;
                      }, {})
                    })),
                    secureCoupon: orderRecord.appliedCoupon || orderRecord.appliedCoupons?.[0],
                    secureNector: orderRecord.secureNector,
                  };
                }
              } catch (fetchDraftErr) {
                console.warn("[PhonePe Verify] Could not reconstruct cart from draft order:", fetchDraftErr.message);
              }
            }

            const phonepeExpress = orderRecord.expressDelivery || await resolveOrderExpressDelivery(db, {
              items: cart?.items || [],
              shippingAddress: orderRecord.shippingAddress,
              deliveryMethod: orderRecord.deliveryMethod,
            });

            const partialOrder = await createPartialCodOrder({
              cart,
              customer: orderRecord.customer,
              shippingAddress: orderRecord.shippingAddress,
              billingAddress: orderRecord.billingAddress || orderRecord.shippingAddress,
              razorpayOrderId: merchantOrderId,
              razorpayPaymentId: phonepeTransactionId,
              appliedCoupon: orderRecord.appliedCoupon || orderRecord.appliedCoupons?.[0],
              nectorPoints: secureNector,
              paymentMethod,
              gclid: orderRecord.gclid || "",
              utm: orderRecord.utm || {},
              gatewayName: "PhonePe",
              expressDelivery: phonepeExpress,
              deliveryMethod: orderRecord.deliveryMethod,
            });

            if (!partialOrder?.id) {
              console.error("[PhonePe Verify] createPartialCodOrder failed");
              // Release lock back to PENDING so retry can happen
              await phonepeOrdersCollection.updateOne(
                { merchantOrderId, status: "PROCESSING" },
                { $set: { status: "PENDING" }, $unset: { processingStartedAt: "" } }
              );
              return reply.code(500).send({ error: "Failed to create Partial COD order via PhonePe" });
            }

            shopifyOrderId = partialOrder.admin_graphql_api_id || `gid://shopify/Order/${partialOrder.id}`;
            shopifyOrderName = partialOrder.name;

            // Delete temporary draft order
            try {
              await shopifyAdminFetch(`
                mutation draftOrderDelete($input: DraftOrderDeleteInput!) {
                  draftOrderDelete(input: $input) {
                    deletedId
                    userErrors { field message }
                  }
                }
              `, { input: { id: draftId } });
            } catch (deleteDraftError) {
              console.error("[PhonePe Verify] Unable to delete unused Partial COD draft:", deleteDraftError.message);
            }
          } else {
            // Regular Full UPI (Non-partial) order
            const phonepeExpress = orderRecord.expressDelivery || await resolveOrderExpressDelivery(db, {
              items: orderRecord.cart?.items || [],
              shippingAddress: orderRecord.shippingAddress,
              deliveryMethod: orderRecord.deliveryMethod,
            });
            const tags = ["PhonePe", "UPI"];
            if (secureNector?.coin_value) {
              tags.push("nector_redeem");
            }
            if (phonepeExpress?.applicable) {
              tags.push(`${Number(phonepeExpress.deliveryHours) || 6}-Hour Delivery`);
            }

            try {
              await shopifyAdminFetch(`
                mutation draftOrderUpdate($id: ID!, $input: DraftOrderInput!) {
                  draftOrderUpdate(id: $id, input: $input) {
                    draftOrder { id }
                    userErrors { field message }
                  }
                }
              `, {
                id: draftId,
                input: {
                  shippingAddress: buildMailingAddress(orderRecord.shippingAddress),
                  billingAddress: buildMailingAddress(orderRecord.billingAddress || orderRecord.shippingAddress),
                  note: buildOrderNote({
                    shippingAddress: orderRecord.shippingAddress,
                    billingAddress: orderRecord.billingAddress,
                    paymentMethod,
                    gatewayName: "PhonePe",
                    expressDelivery: phonepeExpress,
                  }),
                  tags,
                  customAttributes: buildOrderCustomAttributes({
                    shippingAddress: orderRecord.shippingAddress,
                    billingAddress: orderRecord.billingAddress,
                    razorpayOrderId: merchantOrderId,
                    razorpayPaymentId: phonepeTransactionId,
                    nectorPoints: secureNector,
                    paymentMethod,
                    gclid: orderRecord.gclid || "",
                    utm: orderRecord.utm || {},
                    gatewayName: "PhonePe",
                    expressDelivery: phonepeExpress,
                  })
                }
              });
            } catch (updateError) {
              console.warn("[PhonePe Verify] Draft order update warning:", updateError.message);
            }

            const shopifyData = await shopifyAdminFetch(`
              mutation draftOrderComplete($id: ID!, $paymentPending: Boolean) {
                draftOrderComplete(id: $id, paymentPending: $paymentPending) {
                  draftOrder {
                    id
                    order {
                      id
                      name
                      totalPriceSet {
                        shopMoney {
                          amount
                        }
                      }
                    }
                  }
                  userErrors {
                    field
                    message
                  }
                }
              }
            `, { id: draftId, paymentPending: true });
            // ↑ payment is recorded right below as "UPI" instead of Shopify's draft default "manual".

            const payload = shopifyData?.draftOrderComplete;
            shopifyOrderId = payload?.draftOrder?.order?.id;
            shopifyOrderName = payload?.draftOrder?.order?.name;

            if (shopifyOrderId) {
              const prepaidResult = await recordPrepaidPayment({
                orderId: shopifyOrderId,
                gatewayName: "PhonePe",
                paymentId: phonepeTransactionId,
              });
              console.log(`[PhonePe Verify] Payment recorded on ${shopifyOrderName}:`, prepaidResult);
            }

            if (payload?.userErrors?.some(e => e.message.toLowerCase().includes("already completed") || e.message.toLowerCase().includes("not open"))) {
              console.log("[PhonePe Verify] Draft order already completed:", draftId);
              shopifyOrderName = orderRecord.shopifyOrderName || "Lucira Order";
              shopifyOrderId = orderRecord.shopifyOrderId || draftId;
            } else if (payload?.userErrors?.length && !shopifyOrderId) {
              console.error("[PhonePe Verify] DraftOrderComplete UserErrors:", payload.userErrors);
              // Release lock back to PENDING so retry can happen
              await phonepeOrdersCollection.updateOne(
                { merchantOrderId, status: "PROCESSING" },
                { $set: { status: "PENDING" }, $unset: { processingStartedAt: "" } }
              );
              return reply.code(400).send({ error: payload.userErrors[0].message });
            }
          }

          // Step 3: Nector Point Redemption if used
          if (secureNector?.coin_value && shopifyOrderId) {
            try {
              await callNectorPerform({
                userId: orderRecord.userId,
                orderId: shopifyOrderId,
                amount: Math.max(orderRecord.amount || 1, 1),
              });
            } catch (nectorErr) {
              console.error("[PhonePe Verify] Nector redemption error:", nectorErr.message);
            }
          }

          // Step 4: Clear cart for user/session
          const cartConditions = [];
          if (orderRecord.userId) cartConditions.push({ userId: String(orderRecord.userId) });
          if (orderRecord.sessionId) cartConditions.push({ sessionId: orderRecord.sessionId });
          if (cartConditions.length > 0) {
            await cartCollection.updateOne({ $or: cartConditions }, { $set: { items: [], updatedAt: new Date() } });
          }

          // Step 5: Update phonepe_orders in DB to COMPLETED / PARTIAL_COD
          await phonepeOrdersCollection.updateOne(
            { merchantOrderId },
            {
              $set: {
                status: isPartialCod ? "PARTIAL_COD" : "COMPLETED",
                shopifyOrderId: shopifyOrderId || orderRecord.shopifyOrderId,
                shopifyOrderName: shopifyOrderName || orderRecord.shopifyOrderName,
                phonepeStatus,
                phonepeTransactionId,
                partialCodPaymentRecorded: true,
                updatedAt: new Date(),
              },
              $unset: { processingStartedAt: "" }
            }
          );

          return {
            success: true,
            shopifyOrderId: shopifyOrderId || orderRecord.shopifyOrderId,
            shopifyOrderName: shopifyOrderName || orderRecord.shopifyOrderName,
          };
        } catch (innerErr) {
          console.error(`[PhonePe Verify] Error during order creation for ${merchantOrderId}:`, innerErr);
          // Release lock back to PENDING so subsequent retries can succeed
          await phonepeOrdersCollection.updateOne(
            { merchantOrderId, status: "PROCESSING" },
            { $set: { status: "PENDING" }, $unset: { processingStartedAt: "" } }
          );
          throw innerErr;
        }
      }

      if (phonepeStatus?.state === "FAILED") {
        await phonepeOrdersCollection.updateOne(
          { merchantOrderId },
          {
            $set: {
              status: "FAILED",
              phonepeStatus,
              updatedAt: new Date(),
            }
          }
        );
        if (orderRecord?.paymentMethod?.type === "partial_cod" || orderRecord?.isPartialCod) {
          const { forwardOrderStatusEventToGcp } = require('../lib/clickpostEvents');
          forwardOrderStatusEventToGcp({
            event_name: "Payment Failure for COD order",
            eventName: "Payment Failure for COD order",
            order_id: merchantOrderId,
            order_number: merchantOrderId,
            mobile:
              orderRecord?.shippingAddress?.phone ||
              orderRecord?.customer?.phone ||
              orderRecord?.billingAddress?.phone ||
              "",
            customer_name:
              orderRecord?.shippingAddress?.name ||
              [orderRecord?.customer?.firstName, orderRecord?.customer?.lastName].filter(Boolean).join(" ") ||
              "",
            amount: orderRecord?.paymentMethod?.grandTotal || orderRecord?.amount,
            prepaid_amount: orderRecord?.paymentMethod?.prepaidAmount,
            cod_amount: orderRecord?.paymentMethod?.codAmount,
            status_description: phonepeStatus.responseDescription || "Payment Failure for COD order",
            source: "lucira-backend-checkout-cod-failure",
          });
        }
        return {
          success: false,
          state: "FAILED",
          message: phonepeStatus.responseDescription || "Payment failed",
        };
      }

      return {
        success: false,
        state: phonepeStatus?.state || "PENDING",
        message: "Payment is pending verification",
      };
    } catch (err) {
      console.error("[PhonePe Verify Error]:", err);
      return reply.code(500).send({ error: "Failed to verify payment", message: err.message });
    }
  });

  // POST /api/payment/phonepe/webhook
  fastify.post('/payment/phonepe/webhook', async (request, reply) => {
    try {
      const body = request.body || {};
      console.log("[PhonePe Webhook] Received webhook payload:", JSON.stringify(body));
      return reply.code(200).send({ success: true });
    } catch (err) {
      console.error("[PhonePe Webhook Error]:", err);
      return reply.code(200).send({ success: false });
    }
  });

  // Helper to extract access token from authorization header
  const getAccessToken = (request) => {
    const authHeader = request.headers.authorization;
    return authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  };

  // GET /api/checkout/address-selection
  fastify.get('/checkout/address-selection', async (request, reply) => {
    const db = fastify.mongo.db;
    const accessToken = getAccessToken(request);
    const sessionId = request.headers['x-session-id'] || request.query.sessionId || "";

    const query = {};
    if (accessToken) {
      query.accessToken = accessToken;
    } else if (sessionId) {
      query.sessionId = sessionId;
    } else {
      return { billingAddressMode: "same", billingAddressId: "" };
    }

    try {
      const selection = await db.collection('checkout_address_selections').findOne(query);
      if (selection) {
        return {
          billingAddressMode: selection.billingAddressMode || "same",
          billingAddressId: selection.billingAddressId || ""
        };
      }
    } catch (error) {
      fastify.log.error("Error reading address selection:", error);
    }

    return { billingAddressMode: "same", billingAddressId: "" };
  });

  // PATCH /api/checkout/address-selection
  fastify.patch('/checkout/address-selection', async (request, reply) => {
    const db = fastify.mongo.db;
    const body = request.body || {};
    const accessToken = getAccessToken(request);
    const sessionId = request.headers['x-session-id'] || request.query.sessionId || body.sessionId || "";

    const billingAddressMode = body.billingAddressMode === "different" ? "different" : "same";
    const billingAddressId = billingAddressMode === "different" ? String(body.billingAddressId || "").trim() : "";

    const query = {};
    if (accessToken) {
      query.accessToken = accessToken;
    } else if (sessionId) {
      query.sessionId = sessionId;
    } else {
      return { success: true, billingAddressMode, billingAddressId };
    }

    try {
      await db.collection('checkout_address_selections').updateOne(
        query,
        {
          $set: {
            billingAddressMode,
            billingAddressId,
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );
    } catch (error) {
      fastify.log.error("Error saving address selection:", error);
      return reply.code(500).send({ error: "Failed to save address selection", message: error.message });
    }

    return { success: true, billingAddressMode, billingAddressId };
  });


  // GET /api/sync-status
  fastify.get('/sync-status', async (request, reply) => {
    return { status: 'idle', lastSync: new Date() };
  });

  // POST /api/webhooks/shopify
  // fastify.post('/webhooks/shopify', async (request, reply) => {
  //   fastify.log.info('Received Shopify webhook in backend');
  //   return { success: true };
  // });

  // POST /api/payment/cod-failure
  fastify.post('/payment/cod-failure', async (request, reply) => {
    try {
      const body = request.body || {};
      const { forwardOrderStatusEventToGcp } = require('../lib/clickpostEvents');
      await forwardOrderStatusEventToGcp({
        event_name: "Payment Failure for COD order",
        eventName: "Payment Failure for COD order",
        order_id: body.order_id || body.orderId || "",
        order_number: body.order_number || body.orderId || "",
        mobile: body.mobile || body.phone || "",
        customer_name: body.customer_name || body.customerName || "",
        amount: body.amount || 0,
        prepaid_amount: body.prepaid_amount || 0,
        cod_amount: body.cod_amount || 0,
        status_description: body.reason || "Payment Failure for COD order",
        source: "lucira-frontend-cod-failure",
      });
      return { success: true };
    } catch (error) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // POST /api/nector/checkout
  fastify.post('/nector/checkout', async (request, reply) => {
    try {
      const payload = request.body;
      const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";

      const response = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
        method: 'POST',
        headers: {
          'x-source': 'web',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      const data = await response.json();
      return data;
    } catch (error) {
      console.error("Nector API Proxy Error:", error);
      return reply.code(500).send({ error: "Failed to communicate with Nector", message: error.message });
    }
  });
}

module.exports = routes;