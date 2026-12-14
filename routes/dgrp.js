/**
 * DGRP (Daily Gold Rate Protection / "Lock & Key") Routes (Fastify)
 *
 * Implements:
 * 1. Product-specific gold price lock (10% advance).
 * 2. 6 Months EMI for Gold & Diamond, 3 Months EMI for Plain Gold.
 * 3. Shopify Draft Order creation when Razorpay checkout opens.
 * 4. Shopify Order completion (Partially Paid) upon payment verification.
 * 5. Pre-closure discount calculation when gold rate drops.
 * 6. Admin & Customer APIs.
 */

const crypto = require('crypto');
const { shopifyAdminFetch, shopifyAdminRestFetch } = require('../lib/shopify');
const { sendDgrpEvent } = require('../lib/dgrpEvents');
const { runDgrpReminders } = require('../lib/dgrpReminders');
const { requireDashboardRole } = require('../lib/adminAuth');
const { requireCustomer, ownsPlan, plansFilterFor } = require('../lib/customerAuth');
const {
  priceVariantForDgrp,
  priceMatches,
  currentRateForPurity,
  isPlanDefaulted,
  getDefaultSummary,
  computeInstallmentPayable,
  computePrecloseBreakdown,
  computeCancellationBreakdown,
} = require('../lib/dgrpPricing');

// Razorpay receipts must be unique per attempt and at most 40 characters.
const uniqueReceipt = (prefix) => `${prefix}_${Date.now().toString(36)}`.slice(-40);

// PRD v2.0 BR-3: Lock & Key needs a product value of at least this much (product page uses the same).
const DGRP_MIN_PRICE = 20000;

// A checkout's locked rate / pre-close quote is only honoured for this long, so nobody can hold a
// quote open and pay only if gold moves their way. Checkout itself closes after 15 minutes
// (Razorpay `timeout` in the website); this is the server-side backstop.
const ORDER_TTL_MS = 30 * 60 * 1000;
// A verify that claimed a payment but died mid-way (crash, restart) can be retried after this.
const CLAIM_LEASE_MS = 2 * 60 * 1000;
const isExpired = (createdAt) => Boolean(createdAt) && Date.now() - new Date(createdAt).getTime() > ORDER_TTL_MS;

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
/**
 * `date` plus `months` on the IST calendar, keeping the day of month but clamping it to the
 * month's last day: 31 Aug -> 30 Sep -> 31 Oct, 31 Jan -> 28/29 Feb (plain setMonth gives 1 Oct / 3 Mar).
 */
function addMonthsIST(date, months) {
  const s = new Date(new Date(date).getTime() + IST_OFFSET_MS); // IST wall-clock in the UTC fields
  const y = s.getUTCFullYear();
  const m = s.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const t = Date.UTC(y, m, Math.min(s.getUTCDate(), lastDay),
    s.getUTCHours(), s.getUTCMinutes(), s.getUTCSeconds(), s.getUTCMilliseconds());
  return new Date(t - IST_OFFSET_MS);
}

function toSubunits(amount) {
  const numericAmount = Number(amount || 0);
  return Math.round(numericAmount * 100);
}

/**
 * Installment amounts that add up exactly to the balance: every installment is the rounded
 * monthly amount and the last one takes the remainder (e.g. 37,855 over 6 -> 6,309 x 5 + 6,310).
 */
function installmentAmounts(balance, tenure, monthlyEmi) {
  const n = Math.max(1, Number(tenure) || 1);
  const total = Math.max(0, Math.round(Number(balance) || 0));
  let emi = Math.round(Number(monthlyEmi) || total / n);
  // Guard against a stale monthly amount that would make the last installment negative.
  if (emi * (n - 1) > total) emi = Math.floor(total / n);
  const amounts = Array(n).fill(emi);
  amounts[n - 1] = total - emi * (n - 1);
  return amounts;
}

function cleanPhone(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length === 10) return digits;
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

function normalizeVariantId(variantId = '') {
  const value = String(variantId || '').trim();
  if (!value) return '';
  return value.includes('gid://shopify/ProductVariant/')
    ? value
    : `gid://shopify/ProductVariant/${value}`;
}

function getNumericShopifyId(gid = '') {
  return String(gid || '').match(/\d+$/)?.[0] || '';
}

function asMoney(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
}

function buildDgrpMailingAddress(addr = null) {
  if (!addr) return null;
  const firstName = addr.first_name || addr.firstName || '';
  const lastName = addr.last_name || addr.lastName || '';
  const address1 = addr.address_line || addr.address1 || addr.address || '';
  const address2 = addr.landmark || addr.address2 || '';
  const city = addr.city || '';
  const province = addr.state || addr.province || '';
  const zip = addr.pincode || addr.zip || '';
  const phone = cleanPhone(addr.mobile || addr.phone || '');
  const company = addr.company ? (addr.gstin ? `${addr.company} (GSTIN: ${addr.gstin})` : addr.company) : '';

  return {
    firstName,
    lastName,
    company,
    address1,
    address2,
    city,
    province,
    zip,
    country: 'India',
    phone: phone ? `+91${phone}` : '',
  };
}

module.exports = async function (fastify) {
  // Every /admin/* route in this plugin (stats, plans, status changes, reminder preview, and any
  // added later) needs a dashboard token for the admin or cro role (lib/adminAuth.js).
  // Customer-facing routes (/config, /create-advance-order, /installment/*, /preclose/* ...) are untouched.
  const requireDgrpAdmin = requireDashboardRole(['admin', 'cro']);
  const adminPrefix = `${fastify.prefix}/admin/`;
  // Customer routes need a signed-in website customer (lib/customerAuth.js); plans are then
  // only ever read or changed by their owner. /config stays public.
  const customerRoutes = new Set([
    '/create-advance-order', '/verify-advance-payment', '/user-plans',
    '/installment/create-order', '/installment/verify',
    '/preclose/calculate', '/preclose/create-order', '/preclose/verify',
  ].map((p) => `${fastify.prefix}${p}`));
  fastify.addHook('onRequest', async (request, reply) => {
    const routeUrl = request.routeOptions?.url || '';
    if (routeUrl.startsWith(adminPrefix)) return requireDgrpAdmin(request, reply);
    if (customerRoutes.has(routeUrl)) return requireCustomer(request, reply);
  });

  // One plan per advance payment, one use per payment order (safe against double clicks,
  // retries and replayed requests).
  fastify.addHook('onReady', async () => {
    const db = fastify.mongo?.db;
    if (!db) return;
    try {
      await db.collection('dgrp_plans').createIndex(
        { advance_razorpay_order_id: 1 },
        { unique: true, name: 'dgrp_advance_order_unique', partialFilterExpression: { advance_razorpay_order_id: { $type: 'string' } } }
      );
      await db.collection('dgrp_payment_orders').createIndex(
        { razorpay_order_id: 1 }, { unique: true, name: 'dgrp_payment_order_unique' }
      );
    } catch (err) {
      fastify.log.error(`[DGRP] Could not create unique indexes: ${err.message}`);
    }
  });

  // Loads a plan the signed-in customer owns (404 for other customers' plans: never reveal them).
  async function loadOwnedPlan(db, request, reply, planId) {
    const { ObjectId } = require('mongodb');
    if (!planId || !ObjectId.isValid(String(planId))) {
      reply.code(400).send({ error: 'Valid plan_id is required' });
      return null;
    }
    const plan = await db.collection('dgrp_plans').findOne({ _id: new ObjectId(String(planId)) });
    if (!plan || !ownsPlan(request.customer, plan)) {
      reply.code(404).send({ error: 'Plan not found' });
      return null;
    }
    return plan;
  }

  const keyId = process.env.RAZORPAY_KEY_ID || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || '';

  // Helper: Verify Razorpay Standard Order Signature (fail-closed + constant-time)
  function verifyRazorpaySignature(orderId, paymentId, signature) {
    if (!keySecret || !orderId || !paymentId || !signature) return false;
    const bodyStr = `${orderId}|${paymentId}`;
    const expected = crypto.createHmac('sha256', keySecret).update(bodyStr).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(signature), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  // Helper: current 24k gold rate for display (/config). Null when unavailable: never a made-up
  // rate. Money decisions use currentRateForPurity (lib/dgrpPricing.js) instead.
  async function getCurrentGoldRate() {
    try {
      const db = fastify.mongo?.db;
      if (!db) return null;
      const rates = await db.collection('rates').findOne({ _id: 'global-rates' });
      const rate = Number(rates?.gold_price_24k);
      return rate > 0 ? rate : null;
    } catch (e) {
      return null;
    }
  }

  // =========================================================================
  // 1. GET /api/dgrp/config
  // Returns DGRP global settings and current live rates
  // =========================================================================
  fastify.get('/config', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      let settings = null;
      if (db) {
        settings = await db.collection('dgrp_settings').findOne({ _id: 'global-dgrp-settings' });
      }

      const currentRate = await getCurrentGoldRate();

      const defaultSettings = {
        enabled: true,
        advance_percentage: 10,
        gold_diamond_tenure_months: 6,
        plain_gold_tenure_months: 3,
        grace_period_days: 10,
        free_gift_title: "Free Silver Diamond Pendant",
        free_gift_value: 10000,
        // Customer-facing terms, per the Lock & Own PRD v2.0 business rules (BR-1 to BR-13).
        terms: [
          "Pay 10% of the order value today to book the selected piece and lock today's gold rate.",
          "Pay the balance within 3 months for gold jewelry or 6 months for diamond jewelry. Each monthly installment includes a 10-day grace period from its due date.",
          "If the gold rate increases, you pay only the locked rate on the gold weight.",
          "If the gold rate falls below your locked rate, you can pre-close (pay the full balance) and get the lower rate. There is no penalty for early pre-closure.",
          "Missed payment (defaulter): if an installment is not paid within the 10-day grace period after its due date, you are marked as a defaulter, the lower-rate benefit will not apply, and the higher of your locked rate or the current gold rate on the day of payment will apply.",
          "Cancellation: Free cancellation within 48 hours of booking. After 48 hours, 10% of the order value is deducted as a cancellation fee and the remaining paid amount will be refunded.",
          "Exchange only (no refund): After plan completion and delivery, DGRP orders are eligible for exchange only; money-back refunds do not apply.",
          "No interest and no processing fee.",
          "The Lock & Key plan is linked to the selected jewelry product and cannot be modified or transferred unless expressly permitted by Lucira.",
          "Your jewelry and complimentary Silver Diamond Pendant are dispatched or handed over only after the full amount is paid.",
          "The brand reserves the right to change or cancel any order at any stage due to unforeseen circumstances, including natural calamities, COVID-19 or similar pandemic-related events, or other exceptional situations beyond its control."
        ]
      };

      return {
        ...defaultSettings,
        ...(settings || {}),
        current_gold_rate_24k: currentRate,
        current_rate_timestamp: new Date().toISOString()
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch DGRP configuration' });
    }
  });

  // =========================================================================
  // 2. POST /api/dgrp/create-advance-order
  // Creates Shopify Draft Order and Razorpay Order for 10% Advance Down Payment
  // =========================================================================
  fastify.post('/create-advance-order', async (request, reply) => {
    try {
      const body = request.body || {};
      const {
        product,
        product_price,
        locked_gold_rate,
        customer,
        shipping_address,
        billing_address,
        agreed_to_terms
      } = body;

      if (agreed_to_terms === false) {
        return reply.code(400).send({ error: 'Please accept the terms & conditions to continue' });
      }

      // Enforce global DGRP enabled switch (matching GET /api/dgrp/config)
      const settingsDb = fastify.mongo?.db;
      if (settingsDb) {
        const dgrpSettings = await settingsDb.collection('dgrp_settings').findOne({ _id: 'global-dgrp-settings' });
        if (dgrpSettings && dgrpSettings.enabled === false) {
          return reply.code(503).send({ error: 'Lock & Key is currently unavailable. Please try again later.' });
        }
      }

      // Money comes from the server, never the browser: price, gold weight, locked rate and
      // gold/diamond (which sets the tenure) are computed here (lib/dgrpPricing.js).
      const variantGidForPrice = normalizeVariantId(product?.variantId || product?.id);
      if (!variantGidForPrice || variantGidForPrice.endsWith('/null') || variantGidForPrice.endsWith('/undefined')) {
        return reply.code(400).send({ error: 'Product variant is required' });
      }
      const priced = await priceVariantForDgrp(variantGidForPrice);
      if (!priced.ok) return reply.code(priced.status).send({ error: priced.error });

      // The browser's price must match a price the server computes itself (within ₹1).
      if (!priceMatches(product_price, priced)) {
        return reply.code(409).send({ error: 'The price of this piece has changed. Please refresh the page and try again.' });
      }
      const price = Math.round(Number(product_price));
      // PRD v2.0 BR-3: minimum ticket. The product page hides the offer below this too.
      if (price < DGRP_MIN_PRICE) {
        return reply.code(400).send({ error: `Lock & Key is available on jewelry of ₹${DGRP_MIN_PRICE.toLocaleString('en-IN')} or more` });
      }

      // Tenure: 6 months for gold & diamond, 3 months for plain gold (from the server's breakup).
      const isDiamond = priced.isDiamond;
      const tenure = isDiamond ? 6 : 3;
      // Server-verified product facts (the browser's copies are only used for display text).
      const verifiedProduct = {
        ...(product || {}),
        variantId: priced.variantId,
        sku: priced.sku || product?.sku || '',
        title: product?.title || priced.productTitle || 'Jewelry Piece',
        goldWeight: priced.metalWeight,
        metal_weight: priced.metalWeight,
        metal_purity: priced.purity,
        karat: priced.purity,
        goldPricePerGram: priced.ratePerGram,
        goldPrice: priced.goldPrice,
        makingCharges: priced.makingCharges,
        diamondCharges: priced.diamondCharges,
        gst: priced.gst,
        diamondTotalPcs: priced.diamondPcs,
        diamond_carat: priced.diamondCarat,
        diamondTotalCarat: priced.diamondCarat,
        is_diamond: isDiamond,
      };

      const advancePercent = 10;
      const advanceAmount = Math.round((price * advancePercent) / 100);
      const remainingBalance = price - advanceAmount;
      const monthlyEmi = Math.round(remainingBalance / tenure);
      const lastInstallment = installmentAmounts(remainingBalance, tenure, monthlyEmi)[tenure - 1];
      const fmtInr = (v) => `₹${Number(v).toLocaleString("en-IN")}`;
      const installmentSummary = lastInstallment === monthlyEmi
        ? `${fmtInr(monthlyEmi)} x ${tenure} Months`
        : `${fmtInr(monthlyEmi)} x ${tenure - 1} + ${fmtInr(lastInstallment)} (last)`;
      // Locked rate = today's rate for this piece's purity, from the server (browser value ignored).
      const effectiveGoldRate = priced.ratePerGram;
      void locked_gold_rate;

      const amountInSubunits = toSubunits(advanceAmount);
      const receiptId = `dgrp_adv_${Date.now().toString(36)}`;

      // STEP 1: Create Shopify Draft Order with full line item properties & DGRP details
      const lineItemCustomAttributes = [
        { key: "_Shipping Date", value: String(product?.shippingDate || "") },
        { key: "_Gold Price Per Gram", value: String(effectiveGoldRate) },
        { key: "_Gold Weight", value: String(verifiedProduct.goldWeight) },
        { key: "_Gold Price", value: String(verifiedProduct.goldPrice || "") },
        { key: "_Making Charges", value: String(verifiedProduct.makingCharges ?? "") },
        { key: "_Diamond Charges", value: String(verifiedProduct.diamondCharges ?? "0") },
        { key: "_GST", value: String(verifiedProduct.gst || "") },
        { key: "_Final Price", value: String(price) },
        { key: "_Diamond Total Pcs", value: String(verifiedProduct.diamondTotalPcs ?? "0") },
        { key: "_Diamond Total Carat", value: String(verifiedProduct.diamondTotalCarat || "0") },
        { key: "Color", value: String(product?.color || product?.metal_color || "") },
        { key: "Karat", value: String(verifiedProduct.karat || "") },
        { key: "Size", value: String(product?.size || "") },
        { key: "Variant Title", value: String(product?.variantTitle || "") },
        { key: "_DGRP Locked Gold Rate", value: `₹${Number(effectiveGoldRate).toLocaleString("en-IN")}/gm` },
        { key: "_DGRP 10% Advance", value: `₹${Number(advanceAmount).toLocaleString("en-IN")}` },
        { key: "_DGRP Monthly Installment", value: installmentSummary },
        { key: "_DGRP Tenure", value: `${tenure} Months` },
      ].filter(attr => attr.value !== "" && attr.value !== "undefined");

      const draftLineItem = {
        quantity: 1,
        originalUnitPrice: String(price),
        customAttributes: lineItemCustomAttributes,
      };

      const variantGid = normalizeVariantId(product?.variantId || product?.id);
      if (variantGid && !variantGid.endsWith('/null') && !variantGid.endsWith('/undefined')) {
        draftLineItem.variantId = variantGid;
      } else {
        draftLineItem.title = product?.title || "Jewelry Item";
      }

      // Free Silver Diamond Pendant allocated with DGRP
      const freeGiftLineItem = {
        title: "Free Silver Diamond Pendant (Lock & Key)",
        quantity: 1,
        originalUnitPrice: "0.00",
        appliedDiscount: {
          title: "Free Silver Diamond Pendant (Lock & Key)",
          value: 100,
          valueType: "PERCENTAGE",
        },
        customAttributes: [
          { key: "_DGRP Benefit", value: "Free Silver Diamond Pendant" },
          { key: "Worth", value: "₹10,000" },
        ],
      };

      const mailingAddress = buildDgrpMailingAddress(shipping_address);
      const billingMailingAddress = billing_address ? buildDgrpMailingAddress(billing_address) : mailingAddress;

      const dgrpTags = ["Razorpay", "DGRP", "Lock & Key", "10% Advance"];
      if (shipping_address?.delivery_method === "pickup") {
        dgrpTags.push("Store Pickup");
      }

      const dgrpCustomAttributes = [
        { key: "payment_gateway", value: "DGRP" },
        { key: "dgrp_plan_type", value: "LOCK_AND_KEY" },
        { key: "dgrp_locked_gold_rate", value: String(effectiveGoldRate) },
        { key: "dgrp_advance_amount", value: String(advanceAmount) },
        { key: "dgrp_monthly_emi", value: String(monthlyEmi) },
        { key: "dgrp_tenure_months", value: String(tenure) },
        { key: "dgrp_total_price", value: String(price) },
        { key: "dgrp_pending_balance", value: String(remainingBalance) },
        { key: "delivery_method", value: shipping_address?.delivery_method || "delivery" },
      ];

      const draftOrderInput = {
        lineItems: [draftLineItem, freeGiftLineItem],
        useCustomerDefaultAddress: false,
        taxExempt: true,
        shippingAddress: mailingAddress,
        billingAddress: billingMailingAddress,
        customAttributes: dgrpCustomAttributes,
        tags: dgrpTags,
        note: `Order created via Lock & Key (DGRP).\n10% Advance: ₹${Number(advanceAmount).toLocaleString("en-IN")}.\nRemaining Balance: ₹${Number(remainingBalance).toLocaleString("en-IN")} across ${tenure} monthly installments (${installmentSummary}).\nLocked ${verifiedProduct.karat || "gold"} Rate: ₹${Number(effectiveGoldRate).toLocaleString("en-IN")}/gm (gold weight ${verifiedProduct.goldWeight} g).`
      };

      // Identity comes from the signed-in customer's token, not the request body.
      const signedIn = request.customer;
      const bookingCustomer = {
        user_id: signedIn.id,
        email: signedIn.email || shipping_address?.email || '',
        mobile: cleanPhone(signedIn.phone || shipping_address?.mobile || customer?.mobile || ''),
        first_name: customer?.first_name || shipping_address?.first_name || '',
        last_name: customer?.last_name || shipping_address?.last_name || '',
      };
      const customerEmail = bookingCustomer.email;
      if (customerEmail) {
        draftOrderInput.email = customerEmail;
      }

      let draftOrder = null;
      try {
        const shopifyDraftData = await shopifyAdminFetch(`
          mutation draftOrderCreate($input: DraftOrderInput!) {
            draftOrderCreate(input: $input) {
              draftOrder {
                id
                name
                totalPrice
              }
              userErrors {
                field
                message
              }
            }
          }
        `, { input: draftOrderInput });

        if (shopifyDraftData?.draftOrderCreate?.userErrors?.length) {
          request.log.warn('Shopify Draft Order UserErrors in DGRP:', shopifyDraftData.draftOrderCreate.userErrors);
        } else {
          draftOrder = shopifyDraftData?.draftOrderCreate?.draftOrder || null;
          request.log.info(`DGRP Draft Order created: ${draftOrder?.id} (${draftOrder?.name})`);
        }
      } catch (draftErr) {
        request.log.error('Failed to create Shopify Draft Order in DGRP:', draftErr);
      }

      // STEP 2: Create Razorpay Order
      const customerPhone = bookingCustomer.mobile;
      const razorpayRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: amountInSubunits,
          currency: 'INR',
          receipt: receiptId,
          notes: {
            plan_type: 'DGRP_ADVANCE',
            product_title: product?.title || 'Jewelry Piece',
            tenure_months: String(tenure),
            customer_mobile: customerPhone,
            draft_id: draftOrder?.id || '',
            draft_name: draftOrder?.name || '',
          }
        }),
      });

      if (!razorpayRes.ok) {
        const errorData = await razorpayRes.json();
        request.log.error('Razorpay Order Error:', errorData);
        return reply.code(500).send({
          error: 'Payment gateway error',
          message: errorData?.error?.description || 'Failed to initialize payment'
        });
      }

      const razorpayOrder = await razorpayRes.json();

      // Save the pending order: verification uses ONLY this server record, so if it cannot be
      // saved the customer must not be sent to pay.
      const db = fastify.mongo?.db;
      if (!db) return reply.code(503).send({ error: 'Could not start the payment right now. Please try again.' });
      {
        try {
          await db.collection('dgrp_pending_orders').updateOne(
            { razorpay_order_id: razorpayOrder.id },
            {
              $set: {
                receipt_id: receiptId,
                draft_id: draftOrder?.id || null,
                draft_name: draftOrder?.name || null,
                razorpay_order_id: razorpayOrder.id,
                amount_subunits: amountInSubunits,
                advance_amount: advanceAmount,
                product_price: price,
                tenure_months: tenure,
                monthly_installment: monthlyEmi,
                locked_gold_rate: effectiveGoldRate,
                is_diamond: isDiamond,
                customer_id: signedIn.id,
                customer: bookingCustomer,
                shipping_address,
                billing_address: billing_address || null,
                terms_accepted: agreed_to_terms !== false,
                terms_accepted_at: agreed_to_terms ? new Date() : null,
                product: verifiedProduct,
                created_at: new Date()
              }
            },
            { upsert: true }
          );
        } catch (dbErr) {
          request.log.error('Could not store dgrp_pending_orders record:', dbErr.message);
          return reply.code(503).send({ error: 'Could not start the payment right now. Please try again.' });
        }
      }

      return {
        key: keyId,
        orderId: razorpayOrder.id,
        dgrpOrderId: receiptId,
        draftId: draftOrder?.id || null,
        draftOrderName: draftOrder?.name || null,
        amount: amountInSubunits,
        currency: 'INR',
        advance_amount: advanceAmount,
        monthly_installment: monthlyEmi,
        tenure_months: tenure,
        locked_gold_rate: effectiveGoldRate,
        original_price: price,
        receipt: receiptId
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to create advance order' });
    }
  });

  // =========================================================================
  // 3. POST /api/dgrp/verify-advance-payment
  // Verifies signature, completes Shopify Draft Order as Partially Paid, and saves DGRP plan
  // =========================================================================
  fastify.post('/verify-advance-payment', async (request, reply) => {
    try {
      const body = request.body || {};
      const razorpay_order_id = body.razorpay_order_id || body.razorpayOrderId;
      const razorpay_payment_id = body.razorpay_payment_id || body.razorpayPaymentId;
      const razorpay_signature = body.razorpay_signature || body.razorpaySignature;

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return reply.code(400).send({ error: 'Missing payment signature or details' });
      }

      // Verify Razorpay signature
      const isValid = verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
      if (!isValid) {
        return reply.code(400).send({ error: 'Invalid payment signature' });
      }

      const db = fastify.mongo?.db;
      if (!db) {
        return reply.code(500).send({ error: 'Database connection unavailable' });
      }

      // The plan is built ONLY from the pending order saved when payment started (server-priced);
      // anything the browser sends (e.g. plan_data) is ignored.
      const pendingOrder = await db.collection('dgrp_pending_orders').findOne({ razorpay_order_id });
      if (!pendingOrder) {
        return reply.code(400).send({ error: 'Payment session not found. Please contact support with your payment ID.' });
      }
      if (pendingOrder.customer_id && pendingOrder.customer_id !== request.customer.id) {
        return reply.code(403).send({ error: 'This payment belongs to a different account' });
      }

      // Safe to repeat: the same payment always returns the same plan.
      const existingPlan = await db.collection('dgrp_plans').findOne({ advance_razorpay_order_id: razorpay_order_id });
      if (existingPlan) {
        return {
          success: true,
          plan_id: existingPlan._id,
          plan_code: existingPlan.plan_code,
          shopify_order_id: existingPlan.shopify_order_id || null,
          shopify_order_name: existingPlan.shopify_order_name || null,
          message: 'Lock & Key plan successfully enrolled!',
        };
      }
      // An expired checkout is not honoured (no holding a locked rate open); the captured payment
      // is flagged so the team can refund it or contact the customer.
      if (isExpired(pendingOrder.created_at)) {
        await db.collection('dgrp_pending_orders').updateOne(
          { razorpay_order_id },
          { $set: { needs_review: true, review_reason: 'Paid after the checkout expired', razorpay_payment_id, flagged_at: new Date() } }
        );
        return reply.code(409).send({ error: 'This checkout expired before the payment was confirmed. Your payment is safe: our team will refund it or contact you.' });
      }

      // Claim the pending order so two requests at once cannot both run the Shopify steps. The
      // claim is a short lease: if a verify dies mid-way, a retry can take over after CLAIM_LEASE_MS.
      const claim = await db.collection('dgrp_pending_orders').updateOne(
        { razorpay_order_id, $or: [{ consumed_at: { $exists: false } }, { consumed_at: { $lt: new Date(Date.now() - CLAIM_LEASE_MS) } }] },
        { $set: { consumed_at: new Date(), razorpay_payment_id } }
      );
      if (claim.modifiedCount !== 1) {
        return reply.code(409).send({ error: 'This payment is already being processed. Please refresh in a moment.' });
      }
      // If anything below fails, release the claim so the customer's retry can finish the booking.
      const releaseClaim = (err) => db.collection('dgrp_pending_orders').updateOne(
        { razorpay_order_id },
        { $unset: { consumed_at: '' }, $set: { last_error: String(err?.message || err), last_error_at: new Date() } }
      ).catch(() => {});
      try {

      const tenure = Number(pendingOrder.tenure_months) || (pendingOrder.is_diamond ? 6 : 3);
      const price = Number(pendingOrder.product_price || 0);
      const advanceAmount = Number(pendingOrder.advance_amount || 0);
      const monthlyEmi = Number(pendingOrder.monthly_installment) || Math.round((price - advanceAmount) / tenure);
      const draftId = pendingOrder.draft_id || null;

      const planCode = `DGRP-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

      // STEP 1: Complete Shopify Draft Order into a Shopify Order marked Partially Paid
      let shopifyOrder = null;
      if (draftId) {
        try {
          // Update draft order note attributes with verified payment details
          await shopifyAdminFetch(`
            mutation draftOrderUpdate($id: ID!, $input: DraftOrderInput!) {
              draftOrderUpdate(id: $id, input: $input) {
                draftOrder {
                  id
                }
                userErrors {
                  field
                  message
                }
              }
            }
          `, {
            id: draftId,
            input: {
              customAttributes: [
                { key: "payment_gateway", value: "DGRP" },
                { key: "razorpay_order_id", value: String(razorpay_order_id) },
                { key: "razorpay_payment_id", value: String(razorpay_payment_id) },
                { key: "dgrp_plan_code", value: planCode },
                { key: "dgrp_advance_amount", value: String(advanceAmount) },
                { key: "dgrp_pending_balance", value: String(price - advanceAmount) },
                { key: "dgrp_monthly_emi", value: String(monthlyEmi) },
                { key: "dgrp_tenure_months", value: String(tenure) },
                { key: "dgrp_locked_gold_rate", value: String(pendingOrder.locked_gold_rate || "") },
              ]
            }
          });

          // Complete the Draft Order with paymentPending: true so it's created as Partially Paid / Payment Pending
          const completeRes = await shopifyAdminFetch(`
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
                        currencyCode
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

          const completedOrder = completeRes?.draftOrderComplete?.draftOrder?.order;
          if (completedOrder) {
            shopifyOrder = completedOrder;
            request.log.info(`DGRP Draft Order ${draftId} completed into Order: ${completedOrder.name}`);

            // Record manual payment for the 10% advance so financial status is "Partially paid"
            try {
              const manualPayRes = await shopifyAdminFetch(`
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
                    }
                    userErrors {
                      field
                      message
                    }
                  }
                }
              `, {
                id: completedOrder.id,
                amount: {
                  amount: asMoney(advanceAmount),
                  currencyCode: "INR",
                },
                paymentMethodName: `Razorpay DGRP 10% Advance (${razorpay_payment_id})`,
                processedAt: new Date().toISOString(),
              }, { apiVersion: "2026-01" });
              const manualPayErrors = manualPayRes?.orderCreateManualPayment?.userErrors || [];
              if (manualPayErrors.length) {
                throw new Error(manualPayErrors.map((e) => e.message).join('; '));
              }
            } catch (manualPayErr) {
              request.log.warn('GraphQL orderCreateManualPayment failed, trying REST:', manualPayErr.message);
              const numericOrderId = getNumericShopifyId(completedOrder.id);
              if (numericOrderId) {
                await shopifyAdminRestFetch(
                  `orders/${numericOrderId}/transactions.json`,
                  {},
                  {
                    method: "POST",
                    body: {
                      transaction: {
                        kind: "sale",
                        status: "success",
                        amount: asMoney(advanceAmount),
                        currency: "INR",
                        gateway: "Razorpay",
                        authorization: razorpay_payment_id,
                        source_name: "external",
                        message: `10% Advance captured via Razorpay (${razorpay_payment_id})`,
                      },
                    },
                  }
                ).catch(e => request.log.warn('REST transaction fallback failed:', e.message));
              }
            }
          }
        } catch (draftErr) {
          request.log.error('Error completing draft order in DGRP:', draftErr);
        }
      }

      // STEP 2: Generate Installments schedule & Save Plan in MongoDB
      const now = new Date();
      const installments = [
        {
          installment_number: 0,
          label: '10% Advance',
          due_date: now,
          amount: advanceAmount,
          status: 'paid',
          paid_at: now,
          razorpay_order_id,
          razorpay_payment_id
        }
      ];

      // Installments add up exactly to price - advance (the last one takes the rounding remainder).
      const amounts = installmentAmounts(price - advanceAmount, tenure, monthlyEmi);
      for (let i = 1; i <= tenure; i++) {
        const dueDate = addMonthsIST(now, i); // month-end safe (31 Aug -> 30 Sep, not 1 Oct)

        const suffix = (i === 1) ? '1st' : (i === 2) ? '2nd' : (i === 3) ? '3rd' : `${i}th`;
        installments.push({
          installment_number: i,
          label: `${suffix} Installment`,
          due_date: dueDate,
          amount: amounts[i - 1],
          status: 'pending',
          paid_at: null,
          razorpay_order_id: null,
          razorpay_payment_id: null
        });
      }

      const shippingAddress = pendingOrder.shipping_address || {};
      // Legacy pending orders (saved before customer_id existed) fall back to the signed-in customer.
      const customerObj = pendingOrder.customer_id
        ? (pendingOrder.customer || {})
        : { ...(pendingOrder.customer || {}), user_id: request.customer.id, email: request.customer.email || pendingOrder.customer?.email };
      const customerMobile = cleanPhone(
        customerObj.mobile ||
        shippingAddress.mobile ||
        customerObj.phone || ''
      );

      const productObj = pendingOrder.product || {};

      const dgrpDoc = {
        plan_code: planCode,
        shopify_draft_order_id: draftId,
        shopify_order_id: shopifyOrder?.id || null,
        shopify_order_name: shopifyOrder?.name || null,
        // Visible to the team when the Shopify order step failed (the plan itself is still saved).
        shopify_sync: shopifyOrder ? null : {
          needs_review: true,
          reason: draftId ? 'Shopify draft order could not be completed' : 'No Shopify draft order was created',
          at: new Date(),
        },
        customer: {
          user_id: customerObj.user_id || customerObj.id || null,
          email: customerObj.email || shippingAddress.email || '',
          mobile: customerMobile,
          first_name: shippingAddress.first_name || customerObj.first_name || '',
          last_name: shippingAddress.last_name || customerObj.last_name || ''
        },
        shipping_address: {
          delivery_method: shippingAddress.delivery_method || 'delivery',
          is_company: !!shippingAddress.is_company,
          company: shippingAddress.company || '',
          gstin: shippingAddress.gstin || '',
          first_name: shippingAddress.first_name || '',
          last_name: shippingAddress.last_name || '',
          address_line: shippingAddress.address_line || shippingAddress.address || '',
          landmark: shippingAddress.landmark || '',
          city: shippingAddress.city || '',
          state: shippingAddress.state || '',
          pincode: shippingAddress.pincode || '',
          country: shippingAddress.country || 'India',
          mobile: customerMobile,
          email: shippingAddress.email || customerObj.email || ''
        },
        product: {
          product_id: productObj.id || productObj.product_id || productObj.shopifyId || '',
          variant_id: productObj.variantId || productObj.variant_id || '',
          title: productObj.title || 'Jewelry Piece',
          image: productObj.image || '',
          sku: productObj.sku || '',
          metal_purity: productObj.karat || productObj.metal_purity || '18KT',
          metal_color: productObj.color || productObj.metal_color || 'Yellow Gold',
          // Real gold weight only; null (never a made-up default) if the booking had none.
          metal_weight: Number(productObj.goldWeight || productObj.metal_weight) || null,
          diamond_carat: Number(productObj.diamondTotalCarat || productObj.diamond_carat || 0),
          product_type: pendingOrder.is_diamond ? 'gold_diamond' : 'gold_only'
        },
        advance_razorpay_order_id: razorpay_order_id,
        financials: {
          // Server-computed at create-advance-order (rate for this piece's purity); never guessed.
          locked_gold_rate: Number(pendingOrder.locked_gold_rate) || null,
          original_product_price: price,
          advance_percentage: 10,
          advance_amount: advanceAmount,
          installment_tenure_months: tenure,
          monthly_installment: monthlyEmi,
          total_paid: advanceAmount,
          amount_pending: price - advanceAmount,
          status: 'active'
        },
        installments,
        pre_closure: {
          is_preclosed: false,
          preclosed_at: null,
          closing_gold_rate: null,
          gold_savings_applied: 0,
          preclose_paid_amount: 0
        },
        free_gift: {
          eligible: true,
          title: 'Free Silver Diamond Pendant',
          value: 10000,
          status: 'allocated'
        },
        terms_accepted: pendingOrder.terms_accepted !== false,
        terms_accepted_at: pendingOrder.terms_accepted_at || now,
        created_at: now,
        updated_at: now
      };

      let result;
      try {
        result = await db.collection('dgrp_plans').insertOne(dgrpDoc);
      } catch (insertErr) {
        // Unique index on advance_razorpay_order_id: a parallel request already saved this plan.
        if (insertErr?.code === 11000) {
          const saved = await db.collection('dgrp_plans').findOne({ advance_razorpay_order_id: razorpay_order_id });
          if (saved) {
            return { success: true, plan_id: saved._id, plan_code: saved.plan_code, shopify_order_id: saved.shopify_order_id || null, shopify_order_name: saved.shopify_order_name || null, message: 'Lock & Key plan successfully enrolled!' };
          }
        }
        throw insertErr;
      }

      // WebEngage: booking confirmation (rate locked, advance received, schedule)
      sendDgrpEvent('booking_confirmed', { ...dgrpDoc, _id: result.insertedId }, {
        payment_amount: advanceAmount,
        paid_at: now,
      });

      return {
        success: true,
        plan_id: result.insertedId,
        plan_code: planCode,
        shopify_order_id: shopifyOrder?.id || null,
        shopify_order_name: shopifyOrder?.name || null,
        message: 'Lock & Key plan successfully enrolled!'
      };
      } catch (workErr) {
        await releaseClaim(workErr);
        throw workErr;
      }
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Your payment was received but the plan could not be saved yet. Please try again in a moment; if it keeps failing, contact support.' });
    }
  });

  // Helper: Synchronize Shopify Order status (especially cancellations) to DGRP plans
  async function syncShopifyCancellations(plans = [], db) {
    if (!Array.isArray(plans) || plans.length === 0 || !db) return plans;

    // Filter plans that have a shopify_order_id and are not already marked 'cancelled'
    // Only plans that are still open (not cancelled, dispatched or delivered) follow a Shopify
    // cancellation; this also keeps the Shopify lookups to the plans that matter.
    const SYNCABLE = ['active', 'completed', 'pre_closed'];
    const toCheck = plans.filter(p => p.shopify_order_id && SYNCABLE.includes(p.financials?.status));
    if (toCheck.length === 0) return plans;

    try {
      const orderGids = toCheck.map(p => {
        const idStr = String(p.shopify_order_id);
        return idStr.startsWith('gid://shopify/Order/') ? idStr : `gid://shopify/Order/${idStr}`;
      });

      const query = `
        query($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on Order {
              id
              name
              cancelledAt
              cancelReason
              displayFinancialStatus
            }
          }
        }
      `;

      const res = await shopifyAdminFetch(query, { ids: orderGids });
      const nodes = res?.nodes || [];
      const orderMap = {};
      nodes.forEach(n => {
        if (n && n.id) {
          orderMap[n.id] = n;
          const num = n.id.split('/').pop();
          orderMap[num] = n;
        }
      });

      for (const p of toCheck) {
        const oId = String(p.shopify_order_id);
        const numId = oId.split('/').pop();
        const info = orderMap[oId] || orderMap[numId];

        if (info && (info.cancelledAt || info.displayFinancialStatus === 'VOIDED')) {
          const cancelledAt = info.cancelledAt || new Date().toISOString();
          const cancelCalc = computeCancellationBreakdown(p, cancelledAt);
          p.financials = p.financials || {};
          p.financials.status = 'cancelled';
          p.cancellation = {
            is_cancelled: true,
            cancelled_at: cancelledAt,
            cancel_reason: info.cancelReason || 'Cancelled in Shopify',
            ...cancelCalc,
          };
          if (Array.isArray(p.installments)) {
            p.installments = p.installments.map(ins => {
              if (ins.status === 'pending') {
                return { ...ins, status: 'cancelled' };
              }
              return ins;
            });
          }

          // Atomic: only the request that actually changes the status sends the event, so busy
          // page loads checking the same plan at once cannot send "Plan Cancelled" twice.
          try {
            const upd = await db.collection('dgrp_plans').updateOne(
              { _id: p._id, 'financials.status': { $ne: 'cancelled' } },
              {
                $set: {
                  'financials.status': 'cancelled',
                  cancellation: p.cancellation,
                  'installments.$[pend].status': 'cancelled',
                  updated_at: new Date()
                }
              },
              { arrayFilters: [{ 'pend.status': 'pending' }] }
            );
            if (upd.modifiedCount === 1) {
              // WebEngage: cancellation detected from Shopify
              sendDgrpEvent('plan_cancelled', p, {
                cancel_reason: p.cancellation.cancel_reason,
                cancelled_at: p.cancellation.cancelled_at,
              });
            }
          } catch (err) {
            fastify.log.warn(`[DGRP Cancellation Sync Error] Plan ${p._id}: ${err.message}`);
          }
        }
      }
    } catch (err) {
      fastify.log.warn(`[DGRP Cancellation Sync Warning] ${err.message}`);
    }

    return plans;
  }

  // =========================================================================
  // 4. GET /api/dgrp/user-plans
  // =========================================================================
  fastify.get('/user-plans', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      // Plans of the signed-in customer only (identity from the login token; any mobile, email,
      // user_id or plan in the query string is ignored for access). The page highlights ?plan= itself.
      const query = plansFilterFor(request.customer);

      const rawPlans = await db.collection('dgrp_plans')
        .find(query)
        .sort({ created_at: -1 })
        .toArray();

      // Synchronize any Shopify cancellations
      const plans = await syncShopifyCancellations(rawPlans, db);

      const currentGoldRate = await getCurrentGoldRate();
      // Today's rate for each plan's own purity, so it is compared like for like with the lock.
      const purityRates = {};
      for (const p of plans) {
        const purity = p.product?.metal_purity || '';
        if (!(purity in purityRates)) purityRates[purity] = await currentRateForPurity(purity);
      }

      // Decorate with live comparisons (no comparison when either rate is unknown)
      const decorated = plans.map(p => {
        const todayRate = purityRates[p.product?.metal_purity || ''];
        const lockedRate = Number(p.financials?.locked_gold_rate) || null;
        const rateDiff = todayRate && lockedRate ? todayRate - lockedRate : 0;
        const metalWeight = Number(p.product?.metal_weight || 0);

        // If today rate is LOWER: Customer can save if they pre-close (unless defaulted)
        // If today rate is HIGHER: Customer has already protected/saved that much!
        const defaultSummary = getDefaultSummary(p);
        const planDefaulted = defaultSummary.is_defaulter;
        const protectedBenefitPerGm = rateDiff > 0 ? rateDiff : 0;
        const potentialSavingsIfPreclosed = !planDefaulted && rateDiff < 0 ? Math.round(Math.abs(rateDiff) * metalWeight) : 0;

        const decoratedInstallments = Array.isArray(p.installments)
          ? p.installments.map((ins) => {
              if (ins.status !== 'pending' || Number(ins.installment_number) < 1) return ins;
              const q = computeInstallmentPayable(p, ins, todayRate);
              return {
                ...ins,
                is_defaulter: q.isDefaulter,
                payable_amount: q.payableAmount,
                default_rate_surcharge: q.defaultRateSurcharge,
                applied_gold_rate: q.appliedGoldRate,
                grace_end_at: q.graceEndIso,
                due_end_at: q.dueEndIso,
              };
            })
          : p.installments;

        // Next pending installment
        const nextPending = decoratedInstallments?.find(ins => ins.status === 'pending') || null;
        const cancellationPreview = computeCancellationBreakdown(p);

        return {
          ...p,
          is_defaulter: planDefaulted,
          default_summary: defaultSummary,
          installments: decoratedInstallments,
          cancellation_preview: cancellationPreview,
          live_metrics: {
            today_gold_rate: todayRate,
            locked_gold_rate: lockedRate,
            is_defaulter: planDefaulted,
            overdue_count: defaultSummary.overdue_count,
            in_grace_count: defaultSummary.in_grace_count,
            pending_past_grace_count: defaultSummary.pending_past_grace_count,
            defaulted_installment_count: defaultSummary.defaulted_installment_count,
            protected_benefit_per_gm: protectedBenefitPerGm,
            rate_difference: rateDiff,
            potential_preclose_savings: potentialSavingsIfPreclosed,
            next_installment: nextPending
          }
        };
      });

      return {
        plans: decorated,
        count: decorated.length,
        current_gold_rate_24k: currentGoldRate
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to fetch customer plans' });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 5. POST /api/dgrp/installment/create-order
  // Creates Razorpay Order for a specific Monthly Installment
  // ──────────────────────────────────────────────────────────────────────────
  // Creates a Razorpay order (amount in paise). Returns { ok, order } or { ok: false, error }.
  async function createRazorpayOrder(amountSubunits, receipt, notes) {
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ amount: amountSubunits, currency: 'INR', receipt, notes }),
    });
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      return { ok: false, error: errorData };
    }
    return { ok: true, order: await res.json() };
  }

  // Best effort: record an installment / pre-close payment on the plan's Shopify order so its
  // financial status follows the plan. Failures are noted on the plan, never block the customer.
  async function recordShopifyPayment(db, plan, amount, label, paymentId) {
    if (!plan?.shopify_order_id) return;
    try {
      const res = await shopifyAdminFetch(`
        mutation orderCreateManualPayment($id: ID!, $amount: MoneyInput, $paymentMethodName: String, $processedAt: DateTime) {
          orderCreateManualPayment(id: $id, amount: $amount, paymentMethodName: $paymentMethodName, processedAt: $processedAt) {
            order { id displayFinancialStatus }
            userErrors { field message }
          }
        }
      `, {
        id: plan.shopify_order_id,
        amount: { amount: asMoney(amount), currencyCode: 'INR' },
        paymentMethodName: `Razorpay DGRP ${label} (${paymentId})`,
        processedAt: new Date().toISOString(),
      }, { apiVersion: '2026-01' });
      const errs = res?.orderCreateManualPayment?.userErrors || [];
      if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
    } catch (err) {
      await db.collection('dgrp_plans').updateOne(
        { _id: plan._id },
        { $push: { shopify_payment_sync_errors: { label, amount, payment_id: paymentId, error: String(err?.message || err), at: new Date() } } }
      ).catch(() => {});
    }
  }

  // Claim filter for a payment order: unused, or claimed by a verify that died (lease expired).
  const claimable = (razorpay_order_id) => ({
    razorpay_order_id,
    $or: [{ consumed_at: { $exists: false } }, { consumed_at: { $lt: new Date(Date.now() - CLAIM_LEASE_MS) } }],
  });
  const releasePaymentClaim = (db, razorpay_order_id, err) => db.collection('dgrp_payment_orders').updateOne(
    { razorpay_order_id },
    { $unset: { consumed_at: '' }, $set: { last_error: String(err?.message || err), last_error_at: new Date() } }
  ).catch(() => {});

  // Marks a captured payment that could not be applied, so the team can resolve it by hand.
  async function flagPaymentForReview(db, razorpay_order_id, reason) {
    await db.collection('dgrp_payment_orders').updateOne(
      { razorpay_order_id },
      { $set: { needs_review: true, review_reason: reason, flagged_at: new Date() } }
    ).catch(() => {});
  }

  fastify.post('/installment/create-order', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const { plan_id, installment_number } = request.body || {};
      if (installment_number === undefined || installment_number === null) {
        return reply.code(400).send({ error: 'plan_id and installment_number are required' });
      }
      const plan = await loadOwnedPlan(db, request, reply, plan_id);
      if (!plan) return;
      if (plan.financials?.status !== 'active') {
        return reply.code(409).send({ error: 'This plan is not active, so installments cannot be paid' });
      }

      const n = Number(installment_number);
      const ins = plan.installments?.find(i => Number(i.installment_number) === n);
      if (!ins || n < 1) return reply.code(404).send({ error: 'Installment not found' });
      if (ins.status !== 'pending') return reply.code(400).send({ error: 'This installment is already paid' });

      // Enforce sequential installment order so earlier overdue installments cannot be bypassed.
      const earlierPending = (plan.installments || []).find(
        (i) => Number(i.installment_number) >= 1 && Number(i.installment_number) < n && i.status === 'pending'
      );
      if (earlierPending) {
        return reply.code(409).send({
          error: `Please pay ${earlierPending.label || `Installment #${earlierPending.installment_number}`} before paying installment #${n}`,
        });
      }

      const todayRate = await currentRateForPurity(plan.product?.metal_purity);
      const quote = computeInstallmentPayable(plan, ins, todayRate);
      if (quote.isDefaulter && !todayRate) {
        return reply.code(503).send({ error: 'Today\'s gold rate is not available. Please try again later.' });
      }

      // Reuse an open order for this installment only when the payable amount still matches.
      const open = await db.collection('dgrp_payment_orders').findOne({
        kind: 'installment', plan_id: String(plan._id), installment_number: n, amount: quote.payableAmount,
        consumed_at: { $exists: false }, created_at: { $gt: new Date(Date.now() - ORDER_TTL_MS) },
      });
      if (open) {
        return {
          key: keyId, orderId: open.razorpay_order_id, amount: open.amount_subunits, currency: 'INR',
          plan_id: String(plan._id), installment_number: n, amount_in_rupees: open.amount, label: ins.label,
          is_defaulter: Boolean(open.is_defaulter), default_rate_surcharge: Number(open.default_rate_surcharge || 0),
          applied_gold_rate: open.applied_gold_rate || quote.appliedGoldRate,
        };
      }

      const amountInSubunits = toSubunits(quote.payableAmount);
      const receiptId = uniqueReceipt(`dgrp_emi_${plan.plan_code}_${n}`);
      const rz = await createRazorpayOrder(amountInSubunits, receiptId, {
        plan_code: plan.plan_code,
        installment_number: String(n),
        installment_label: ins.label,
        is_defaulter: String(quote.isDefaulter),
      });
      if (!rz.ok) return reply.code(500).send({ error: 'Failed to create payment order', details: rz.error });

      // Bind this payment order to the plan, installment and amount (checked on verify).
      await db.collection('dgrp_payment_orders').insertOne({
        razorpay_order_id: rz.order.id,
        kind: 'installment',
        plan_id: String(plan._id),
        installment_number: n,
        base_amount: quote.baseAmount,
        default_rate_surcharge: quote.defaultRateSurcharge,
        is_defaulter: quote.isDefaulter,
        applied_gold_rate: quote.appliedGoldRate,
        amount: quote.payableAmount,
        amount_subunits: amountInSubunits,
        customer_id: request.customer.id,
        receipt: receiptId,
        created_at: new Date(),
      });

      return {
        key: keyId,
        orderId: rz.order.id,
        amount: amountInSubunits,
        currency: 'INR',
        plan_id: String(plan._id),
        installment_number: n,
        amount_in_rupees: quote.payableAmount,
        is_defaulter: quote.isDefaulter,
        default_rate_surcharge: quote.defaultRateSurcharge,
        applied_gold_rate: quote.appliedGoldRate,
        label: ins.label
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to create installment order' });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 6. POST /api/dgrp/installment/verify
  // Verifies payment of monthly installment and updates schedule. The plan, installment and
  // amount come from the payment order saved at create-order, never from the request.
  // ──────────────────────────────────────────────────────────────────────────
  fastify.post('/installment/verify', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = request.body || {};
      const isValid = verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
      if (!isValid) return reply.code(400).send({ error: 'Invalid payment signature' });

      const order = await db.collection('dgrp_payment_orders').findOne({ razorpay_order_id, kind: 'installment' });
      if (!order) return reply.code(400).send({ error: 'Payment order not found' });
      const plan = await loadOwnedPlan(db, request, reply, order.plan_id);
      if (!plan) return;
      const n = Number(order.installment_number);

      // Retry / double click: already applied, just return the current state.
      const applied = plan.installments?.find(i => Number(i.installment_number) === n && i.razorpay_order_id === razorpay_order_id && i.status === 'paid');
      if (applied) {
        return {
          success: true,
          message: 'Installment payment recorded successfully',
          status: plan.financials?.status,
          total_paid: plan.financials?.total_paid,
          amount_pending: plan.financials?.amount_pending,
        };
      }

      // Quote expiry guard (same as advance & pre-close): prevents paying a stale rate/grace quote later.
      if (isExpired(order.created_at)) {
        await flagPaymentForReview(db, razorpay_order_id, 'Installment paid after the payment quote expired');
        return reply.code(409).send({ error: 'This payment session expired before confirmation. Your payment is safe: our team will contact you.' });
      }

      // Each payment order can be used once (lease: a verify that died can be retried).
      const claim = await db.collection('dgrp_payment_orders').updateOne(
        claimable(razorpay_order_id),
        { $set: { consumed_at: new Date(), razorpay_payment_id } }
      );
      if (claim.modifiedCount !== 1) return reply.code(409).send({ error: 'This payment has already been used' });

      // Apply atomically, only to an active plan whose installment is still pending.
      const now = new Date();
      let upd;
      try {
        const setFields = {
          'installments.$.status': 'paid',
          'installments.$.paid_at': now,
          'installments.$.paid_amount': Number(order.amount),
          'installments.$.is_defaulter': Boolean(order.is_defaulter),
          'installments.$.default_rate_surcharge': Number(order.default_rate_surcharge || 0),
          'installments.$.applied_gold_rate': order.applied_gold_rate || null,
          'installments.$.razorpay_order_id': razorpay_order_id,
          'installments.$.razorpay_payment_id': razorpay_payment_id,
          updated_at: now,
        };
        if (order.is_defaulter) setFields.is_defaulter = true;
        upd = await db.collection('dgrp_plans').updateOne(
          { _id: plan._id, 'financials.status': 'active', installments: { $elemMatch: { installment_number: n, status: 'pending' } } },
          {
            $set: setFields,
            $inc: { 'financials.total_paid': Number(order.amount) },
          }
        );
      } catch (dbErr) {
        await releasePaymentClaim(db, razorpay_order_id, dbErr); // let the retry apply it
        throw dbErr;
      }
      if (upd.matchedCount !== 1) {
        await flagPaymentForReview(db, razorpay_order_id, 'Plan not active or installment not pending at verify');
        return reply.code(409).send({ error: 'Your payment was received but could not be applied to this plan automatically. Our team will contact you.' });
      }

      // Pending balance and completion from the saved plan (sum of remaining unpaid base installments
      // so any defaulter rate surcharge paid for one month does not reduce future installments).
      const fresh = await db.collection('dgrp_plans').findOne({ _id: plan._id });
      const monthly = (fresh.installments || []).filter(i => Number(i.installment_number) > 0);
      const allPaid = monthly.length > 0 && monthly.every(i => i.status === 'paid');
      const totalPaid = Number(fresh.financials?.total_paid || 0);
      const pending = monthly
        .filter(i => i.status === 'pending')
        .reduce((sum, i) => sum + Number(i.amount || 0), 0);
      const newStatus = allPaid ? 'completed' : 'active';
      const statusUpd = await db.collection('dgrp_plans').updateOne(
        { _id: plan._id, 'financials.status': 'active' },
        { $set: { 'financials.amount_pending': pending, 'financials.status': newStatus } }
      );

      // WebEngage: payment received (+ plan completed when this was the last installment; only the
      // request that actually moved the plan to completed sends it, so it can't be sent twice)
      const updatedPlan = { ...fresh, financials: { ...fresh.financials, amount_pending: pending, status: newStatus } };
      const paidIns = updatedPlan.installments.find(i => Number(i.installment_number) === n);
      sendDgrpEvent('payment_success', updatedPlan, {
        installment_number: n,
        installment_label: paidIns?.label || '',
        payment_amount: Number(order.amount),
        paid_at: now,
      });
      if (allPaid && statusUpd.modifiedCount === 1) sendDgrpEvent('plan_completed', updatedPlan);
      await recordShopifyPayment(db, fresh, Number(order.amount), paidIns?.label || `Installment ${n}`, razorpay_payment_id);

      return {
        success: true,
        message: 'Installment payment recorded successfully',
        status: newStatus,
        total_paid: totalPaid,
        amount_pending: pending
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to verify installment' });
    }
  });

  // Pre-close quote, shared by calculate / create-order so they always agree. Today's rate is for
  // the plan's own purity (same basis as the locked rate); a missing rate is never guessed.
  async function precloseQuote(plan) {
    const todayRate = await currentRateForPurity(plan.product?.metal_purity);
    return computePrecloseBreakdown(plan, todayRate);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 7. POST /api/dgrp/preclose/calculate
  // Calculates the pre-closure amount based on today's rate vs locked rate
  // ──────────────────────────────────────────────────────────────────────────
  fastify.post('/preclose/calculate', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const plan = await loadOwnedPlan(db, request, reply, (request.body || {}).plan_id);
      if (!plan) return;
      const q = await precloseQuote(plan);
      if (!q.todayRate) return reply.code(503).send({ error: 'Today\'s gold rate is not available. Please try again later.' });

      const needsSupport = q.weightMissing && (q.rateDropped || (q.isDefaulter && q.lockedRate && q.todayRate > q.lockedRate));
      const zeroBalanceAfterDrop = !needsSupport && q.rateDropped && q.remainingBasePending > 0 && q.pending <= 0;
      return {
        plan_id: String(plan._id),
        plan_code: plan.plan_code,
        locked_gold_rate: q.lockedRate,
        today_gold_rate: q.todayRate,
        applied_gold_rate: q.appliedGoldRate,
        metal_weight_grams: q.metalWeight,
        weight_missing: q.weightMissing,
        is_defaulter: q.isDefaulter,
        default_rate_surcharge: q.defaultRateSurcharge,
        remaining_base_pending: q.remainingBasePending,
        savings_note: needsSupport
          ? 'Gold weight is not on record for this plan, so the rate adjustment could not be calculated. Please contact support before pre-closing.'
          : zeroBalanceAfterDrop
            ? 'Your gold-rate savings cover the remaining balance. Please contact our support team to close this plan at ₹0 and arrange dispatch.'
            : null,
        original_price: q.originalPrice,
        gold_savings: q.goldSavings,
        adjusted_price: q.adjustedPrice,
        total_paid_so_far: q.totalPaid,
        pending_preclose_amount: q.pending,
        can_preclose: plan.financials?.status === 'active' && q.pending > 0 && !needsSupport
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to calculate pre-closure' });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 8. POST /api/dgrp/preclose/create-order
  // Creates a Razorpay order for the server-computed pre-closure amount
  // ──────────────────────────────────────────────────────────────────────────
  fastify.post('/preclose/create-order', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const plan = await loadOwnedPlan(db, request, reply, (request.body || {}).plan_id);
      if (!plan) return;
      if (plan.financials?.status !== 'active') {
        return reply.code(409).send({ error: 'Only an active plan can be pre-closed' });
      }
      const q = await precloseQuote(plan);
      if (!q.todayRate) return reply.code(503).send({ error: 'Today\'s gold rate is not available. Please try again later.' });
      if (q.weightMissing && (q.rateDropped || (q.isDefaulter && q.lockedRate && q.todayRate > q.lockedRate))) {
        return reply.code(409).send({ error: 'Gold weight is not on record for this plan. Please contact support to pre-close.' });
      }
      if (q.pending <= 0) return reply.code(400).send({ error: 'Plan is already fully paid' });

      // Reuse an open pre-close order with the same quote, so a customer never has two to pay.
      const open = await db.collection('dgrp_payment_orders').findOne({
        kind: 'preclose', plan_id: String(plan._id), amount: q.pending, gold_savings: q.goldSavings,
        default_rate_surcharge: q.defaultRateSurcharge,
        total_paid_at_quote: q.totalPaid, consumed_at: { $exists: false },
        created_at: { $gt: new Date(Date.now() - ORDER_TTL_MS) },
      });
      if (open) {
        return {
          key: keyId, orderId: open.razorpay_order_id, amount: open.amount_subunits, currency: 'INR',
          plan_id: String(plan._id), pending_amount: q.pending, gold_savings: q.goldSavings,
          is_defaulter: q.isDefaulter, default_rate_surcharge: q.defaultRateSurcharge,
          applied_gold_rate: q.appliedGoldRate, adjusted_price: q.adjustedPrice,
        };
      }

      const amountInSubunits = toSubunits(q.pending);
      const receiptId = uniqueReceipt(`dgrp_preclose_${plan.plan_code}`);
      const rz = await createRazorpayOrder(amountInSubunits, receiptId, {
        plan_code: plan.plan_code,
        action: 'PRE_CLOSURE',
        gold_savings: String(q.goldSavings),
        is_defaulter: String(q.isDefaulter),
        default_rate_surcharge: String(q.defaultRateSurcharge),
      });
      if (!rz.ok) return reply.code(500).send({ error: 'Failed to create preclose order', details: rz.error });

      // Bind the order to this plan, amount, savings and the balance it was quoted against.
      await db.collection('dgrp_payment_orders').insertOne({
        razorpay_order_id: rz.order.id,
        kind: 'preclose',
        plan_id: String(plan._id),
        amount: q.pending,
        amount_subunits: amountInSubunits,
        gold_savings: q.goldSavings,
        is_defaulter: q.isDefaulter,
        default_rate_surcharge: q.defaultRateSurcharge,
        applied_gold_rate: q.appliedGoldRate,
        closing_gold_rate: q.todayRate,
        total_paid_at_quote: q.totalPaid,
        customer_id: request.customer.id,
        receipt: receiptId,
        created_at: new Date(),
      });

      return {
        key: keyId,
        orderId: rz.order.id,
        amount: amountInSubunits,
        currency: 'INR',
        plan_id: String(plan._id),
        pending_amount: q.pending,
        gold_savings: q.goldSavings,
        is_defaulter: q.isDefaulter,
        default_rate_surcharge: q.defaultRateSurcharge,
        applied_gold_rate: q.appliedGoldRate,
        adjusted_price: q.adjustedPrice
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to create preclose order' });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 9. POST /api/dgrp/preclose/verify
  // Verifies signature, marks plan pre-closed & ready for fulfillment. Amount and savings come
  // from the payment order saved at create-order, never from the request.
  // ──────────────────────────────────────────────────────────────────────────
  fastify.post('/preclose/verify', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = request.body || {};
      const isValid = verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
      if (!isValid) return reply.code(400).send({ error: 'Invalid payment signature' });

      const order = await db.collection('dgrp_payment_orders').findOne({ razorpay_order_id, kind: 'preclose' });
      if (!order) return reply.code(400).send({ error: 'Payment order not found' });
      const plan = await loadOwnedPlan(db, request, reply, order.plan_id);
      if (!plan) return;

      // Retry / double click: already pre-closed with this payment.
      if (plan.pre_closure?.razorpay_order_id === razorpay_order_id) {
        return { success: true, message: 'Plan successfully pre-closed at lowest gold rate!', status: plan.financials?.status };
      }

      // A pre-close quote is only honoured for ORDER_TTL_MS (no paying a stale low-rate quote later).
      if (isExpired(order.created_at)) {
        await flagPaymentForReview(db, razorpay_order_id, 'Pre-close paid after the quote expired');
        return reply.code(409).send({ error: 'This pre-close quote expired before the payment was confirmed. Your payment is safe: our team will contact you.' });
      }

      const claim = await db.collection('dgrp_payment_orders').updateOne(
        claimable(razorpay_order_id),
        { $set: { consumed_at: new Date(), razorpay_payment_id } }
      );
      if (claim.modifiedCount !== 1) return reply.code(409).send({ error: 'This payment has already been used' });

      // Apply atomically, only if the plan is still active and nothing was paid since the quote.
      const now = new Date();
      let upd;
      try {
      const precloseSet = {
        'installments.$[p].status': 'pre_closed',
        'installments.$[p].paid_at': now,
        'financials.total_paid': Number(order.total_paid_at_quote) + Number(order.amount),
        'financials.amount_pending': 0,
        'financials.status': 'pre_closed',
        pre_closure: {
          is_preclosed: true,
          preclosed_at: now,
          closing_gold_rate: order.closing_gold_rate,
          applied_gold_rate: order.applied_gold_rate || order.closing_gold_rate,
          is_defaulter: Boolean(order.is_defaulter),
          default_rate_surcharge: Number(order.default_rate_surcharge || 0),
          gold_savings_applied: Number(order.gold_savings || 0),
          preclose_paid_amount: Number(order.amount),
          razorpay_order_id,
          razorpay_payment_id
        },
        updated_at: now
      };
      if (order.is_defaulter) precloseSet.is_defaulter = true;
      upd = await db.collection('dgrp_plans').updateOne(
        { _id: plan._id, 'financials.status': 'active', 'financials.total_paid': Number(order.total_paid_at_quote) },
        { $set: precloseSet },
        { arrayFilters: [{ 'p.status': 'pending' }] }
      );
      } catch (dbErr) {
        await releasePaymentClaim(db, razorpay_order_id, dbErr); // let the retry apply it
        throw dbErr;
      }
      if (upd.matchedCount !== 1) {
        await flagPaymentForReview(db, razorpay_order_id, 'Plan not active or balance changed since the pre-close quote');
        return reply.code(409).send({ error: 'Your payment was received but the plan could not be pre-closed automatically. Our team will contact you.' });
      }

      // WebEngage: pre-closed (fully paid), with the gold-rate savings
      const fresh = await db.collection('dgrp_plans').findOne({ _id: plan._id });
      sendDgrpEvent('preclose_success', fresh, {
        payment_amount: Number(order.amount),
        gold_savings: Number(order.gold_savings || 0),
        default_rate_surcharge: Number(order.default_rate_surcharge || 0),
        closing_gold_rate: order.closing_gold_rate,
        paid_at: now,
      });
      await recordShopifyPayment(db, fresh, Number(order.amount), 'Pre-closure', razorpay_payment_id);
      // Best-effort Shopify tag/note so finance knows a pre-close gold rate savings or defaulter surcharge was applied.
      if (fresh?.shopify_order_id && (Number(order.gold_savings || 0) > 0 || Number(order.default_rate_surcharge || 0) > 0)) {
        const tag = Number(order.gold_savings || 0) > 0 ? 'DGRP Pre-Closed (Rate Drop)' : 'DGRP Pre-Closed (Defaulter)';
        shopifyAdminFetch(
          `mutation tagsAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
          { id: fresh.shopify_order_id, tags: ['DGRP Pre-Closed', tag] }
        ).catch(() => {});
      }

      return {
        success: true,
        message: order.is_defaulter
          ? 'Plan successfully pre-closed!'
          : 'Plan successfully pre-closed at lowest gold rate!',
        status: 'pre_closed'
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message || 'Failed to verify pre-closure' });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 10. ADMIN ENDPOINTS
  // ──────────────────────────────────────────────────────────────────────────

  // GET /api/dgrp/admin/reminders/preview — what today's reminder run would send.
  // Read-only dry run: claims and sends nothing, and returns no customer contact details.
  fastify.get('/admin/reminders/preview', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });
      const result = await runDgrpReminders(db, { dryRun: true });
      return {
        enabled: process.env.DGRP_REMINDERS_ENABLED === 'true',
        scanned: result.scanned,
        due: result.due,
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message });
    }
  });

  // GET /api/dgrp/admin/stats — Analytics & KPIs for dashboard
  fastify.get('/admin/stats', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const plansCollection = db.collection('dgrp_plans');

      const totalPlans = await plansCollection.countDocuments();
      const activePlans = await plansCollection.countDocuments({ 'financials.status': 'active' });
      const completedPlans = await plansCollection.countDocuments({ 'financials.status': 'completed' });
      const preclosedPlans = await plansCollection.countDocuments({ 'financials.status': 'pre_closed' });
      const cancelledPlans = await plansCollection.countDocuments({ 'financials.status': 'cancelled' });
      const dispatchedPlans = await plansCollection.countDocuments({ 'financials.status': 'dispatched' });
      const deliveredPlans = await plansCollection.countDocuments({ 'financials.status': 'delivered' });

      const nonCancelledForDefault = await plansCollection
        .find(
          { 'financials.status': { $ne: 'cancelled' }, 'cancellation.is_cancelled': { $ne: true } },
          { projection: { is_defaulter: 1, installments: 1 } }
        )
        .toArray();
      const defaulterPlans = nonCancelledForDefault.filter((p) => isPlanDefaulted(p)).length;

      const aggregation = await plansCollection.aggregate([
        {
          $match: { 'financials.status': { $ne: 'cancelled' } }
        },
        {
          $group: {
            _id: null,
            totalLockedValue: { $sum: '$financials.original_product_price' },
            totalAdvanceCollected: { $sum: '$financials.advance_amount' },
            totalCollected: { $sum: '$financials.total_paid' },
            totalPending: { $sum: '$financials.amount_pending' }
          }
        }
      ]).toArray();

      const stats = aggregation[0] || {
        totalLockedValue: 0,
        totalAdvanceCollected: 0,
        totalCollected: 0,
        totalPending: 0
      };

      return {
        total_plans: totalPlans,
        active_plans: activePlans,
        completed_plans: completedPlans,
        preclosed_plans: preclosedPlans,
        cancelled_plans: cancelledPlans,
        dispatched_plans: dispatchedPlans,
        delivered_plans: deliveredPlans,
        defaulter_plans: defaulterPlans,
        total_locked_value: stats.totalLockedValue,
        total_advance_collected: stats.totalAdvanceCollected,
        total_collected: stats.totalCollected,
        total_pending: stats.totalPending
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message });
    }
  });

  // GET /api/dgrp/admin/plans — Filterable, paginated table of plans
  fastify.get('/admin/plans', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const {
        status,
        search,
        page = 1,
        limit = 20
      } = request.query;

      const query = {};

      const isDefaulterFilter = String(status || '') === 'defaulter';
      if (isDefaulterFilter) {
        query['financials.status'] = { $ne: 'cancelled' };
        query['cancellation.is_cancelled'] = { $ne: true };
      } else if (status && status !== 'all') {
        query['financials.status'] = String(status);
      }

      if (search && String(search).trim()) {
        // Escape the search text so it is matched literally (no regex injection / ReDoS).
        const s = String(search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const cleanS = String(search).trim().replace(/^[#\s]+/, ''); // exact-match value (not a regex)
        query.$or = [
          { plan_code: { $regex: s, $options: 'i' } },
          { shopify_order_name: { $regex: s, $options: 'i' } },
          { shopify_order_name: `#${cleanS}` },
          { 'customer.mobile': { $regex: s, $options: 'i' } },
          { 'customer.email': { $regex: s, $options: 'i' } },
          { 'customer.first_name': { $regex: s, $options: 'i' } },
          { 'customer.last_name': { $regex: s, $options: 'i' } },
          { 'product.title': { $regex: s, $options: 'i' } }
        ];
      }

      const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
      const pg = Math.max(1, parseInt(page, 10) || 1);
      const skip = (pg - 1) * lim;

      let syncedPlans;
      let total;
      if (isDefaulterFilter) {
        const allCandidates = await db.collection('dgrp_plans')
          .find(query)
          .sort({ created_at: -1 })
          .toArray();
        const defaultedAll = allCandidates.filter((p) => isPlanDefaulted(p));
        total = defaultedAll.length;
        syncedPlans = await syncShopifyCancellations(defaultedAll.slice(skip, skip + lim), db);
        syncedPlans = syncedPlans.filter((p) => p.financials?.status !== 'cancelled');
      } else {
        const [rawPlans, totalCount] = await Promise.all([
          db.collection('dgrp_plans')
            .find(query)
            .sort({ created_at: -1 })
            .skip(skip)
            .limit(lim)
            .toArray(),
          db.collection('dgrp_plans').countDocuments(query)
        ]);
        total = totalCount;
        syncedPlans = await syncShopifyCancellations(rawPlans, db);
      }

      const plans = syncedPlans.map((p) => {
        const defaultSummary = getDefaultSummary(p);
        return {
          ...p,
          is_defaulter: defaultSummary.is_defaulter,
          default_summary: defaultSummary,
          cancellation_preview: computeCancellationBreakdown(p),
        };
      });

      return {
        plans,
        total,
        page: pg,
        limit: lim,
        totalPages: Math.ceil(total / lim)
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message });
    }
  });

  // PATCH /api/dgrp/admin/plans/:id/status — Update fulfillment / order status
  fastify.patch('/admin/plans/:id/status', async (request, reply) => {
    try {
      const db = fastify.mongo?.db;
      if (!db) return reply.code(500).send({ error: 'Database unavailable' });

      const { id } = request.params;
      const { status, note, cancel_reason } = request.body || {};

      // Allowed changes. Statuses: active -> completed (all installments paid) / pre_closed (paid
      // early) -> dispatched -> delivered. Dispatch only once fully paid (PRD BR-13: hand over only
      // after full payment), delivery only after dispatch; "completed" is set by payments, not here.
      // Cancelling is not possible once dispatched or already cancelled.
      const ALLOWED_FROM = {
        cancelled: ['active', 'completed', 'pre_closed'],
        dispatched: ['completed', 'pre_closed'],
        delivered: ['dispatched'],
      };
      if (!ALLOWED_FROM[status]) {
        return reply.code(400).send({ error: `Status must be one of: ${Object.keys(ALLOWED_FROM).join(', ')}` });
      }

      const { ObjectId } = require('mongodb');
      if (!ObjectId.isValid(String(id))) return reply.code(400).send({ error: 'Invalid plan id' });
      const planId = new ObjectId(String(id));
      const now = new Date();
      const updateFields = {
        'financials.status': status,
        admin_note: note || '',
        updated_at: now
      };
      const options = {};
      if (status === 'cancelled') {
        const existingForCancel = await db.collection('dgrp_plans').findOne({ _id: planId });
        if (!existingForCancel) return reply.code(404).send({ error: 'Plan not found' });
        const cancelCalc = computeCancellationBreakdown(existingForCancel, now);
        updateFields.cancellation = {
          is_cancelled: true,
          cancelled_at: now,
          cancel_reason: cancel_reason || note || 'Cancelled by admin',
          ...cancelCalc,
        };
        // Pending installments are cancelled too, so a cancelled plan can never be paid.
        updateFields['installments.$[p].status'] = 'cancelled';
        options.arrayFilters = [{ 'p.status': 'pending' }];
      }

      // Atomic: only applies when the plan is in an allowed state right now.
      const upd = await db.collection('dgrp_plans').updateOne(
        { _id: planId, 'financials.status': { $in: ALLOWED_FROM[status] } },
        { $set: updateFields },
        options
      );
      if (upd.matchedCount !== 1) {
        const current = await db.collection('dgrp_plans').findOne({ _id: planId }, { projection: { 'financials.status': 1 } });
        if (!current) return reply.code(404).send({ error: 'Plan not found' });
        const from = current.financials?.status || 'unknown';
        const why = status !== 'cancelled' && from === 'active'
          ? 'the plan still has unpaid installments'
          : status === 'delivered' && ['completed', 'pre_closed'].includes(from)
            ? 'it has not been dispatched yet'
            : `it is ${from.replace('_', '-')}`;
        return reply.code(409).send({ error: `Cannot mark this plan ${status}: ${why}` });
      }

      // WebEngage + Shopify order cancel sync (best-effort) on cancellation
      if (status === 'cancelled') {
        const cancelledPlan = await db.collection('dgrp_plans').findOne({ _id: planId });
        sendDgrpEvent('plan_cancelled', cancelledPlan, {
          cancel_reason: updateFields.cancellation.cancel_reason,
          cancelled_at: now,
          within_48h: updateFields.cancellation.within_48h,
          cancellation_fee: updateFields.cancellation.cancellation_fee,
          refund_amount: updateFields.cancellation.refund_amount,
        });
        if (cancelledPlan?.shopify_order_id) {
          shopifyAdminFetch(
            `mutation orderCancel($orderId: ID!, $reason: OrderCancelReason!, $refund: Boolean!, $restock: Boolean!, $staffNote: String) {
              orderCancel(orderId: $orderId, reason: $reason, refund: $refund, restock: $restock, staffNote: $staffNote) {
                job { id }
                orderCancelUserErrors { field message }
              }
            }`,
            {
              orderId: cancelledPlan.shopify_order_id,
              reason: 'CUSTOMER',
              refund: false, // refunds follow DGRP 48h / 10% fee policy and are processed separately
              restock: true,
              staffNote: `DGRP cancelled (${updateFields.cancellation.within_48h ? 'within 48h - free' : `after 48h - fee ₹${updateFields.cancellation.cancellation_fee}`}; refund ₹${updateFields.cancellation.refund_amount})`,
            }
          ).catch((e) => request.log.warn(`[DGRP] Shopify orderCancel failed (non-fatal): ${e.message}`));
        }
      }

      return { success: true, message: 'Status updated', cancellation: updateFields.cancellation || null };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: error.message });
    }
  });
};
