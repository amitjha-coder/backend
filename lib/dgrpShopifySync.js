/**
 * Syncs DGRP-tagged Shopify orders (e.g., agent/store-created partially paid orders)
 * into PostgreSQL `dgrp_plans` so they appear identically in:
 *   - Dashboard -> DGRP (Lock & Key) (/dashboard/dgrp)
 *   - Website -> My Account -> Lock & Key (/admin/digi-gold)
 *   - Mobile App -> My DGRP
 *
 * Safe to call repeatedly:
 *   - Single-flight deduping (concurrent callers share one Shopify request)
 *   - 60-second cooldown unless `force: true`
 *   - Idempotent dedupe by `shopify_order_id`, `shopify_order_name`, and `plan_code`
 *   - Only imports non-cancelled / non-voided Shopify DGRP orders
 */

const { shopifyAdminFetch } = require('./shopify');
const dgrpDb = require('./dgrpDb');

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const SYNC_COOLDOWN_MS = 60 * 1000;

let lastSyncAt = 0;
let inFlightSync = null;

function installmentAmounts(balance, tenure, monthlyEmi) {
  const n = Math.max(1, Number(tenure) || 1);
  const total = Math.max(0, Math.round(Number(balance) || 0));
  let emi = Math.round(Number(monthlyEmi) || total / n);
  if (emi * (n - 1) > total) emi = Math.floor(total / n);
  const amounts = Array(n).fill(emi);
  amounts[n - 1] = total - emi * (n - 1);
  return amounts;
}

function cleanPhone(phone = '') {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('91')) return digits.slice(-10);
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function numericId(gid = '') {
  const m = String(gid || '').match(/(\d+)$/);
  return m ? m[1] : '';
}

function parseMoney(val) {
  if (val === null || val === undefined) return 0;
  const cleaned = String(val).replace(/[₹,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function addMonthsIST(date, months) {
  const s = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  const y = s.getUTCFullYear();
  const m = s.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const t = Date.UTC(
    y,
    m,
    Math.min(s.getUTCDate(), lastDay),
    s.getUTCHours(),
    s.getUTCMinutes(),
    s.getUTCSeconds(),
    s.getUTCMilliseconds()
  );
  return new Date(t - IST_OFFSET_MS);
}

function attrMap(list = []) {
  const map = {};
  for (const a of list || []) {
    const key = String(a?.key ?? a?.name ?? '').trim();
    if (key) map[key] = a?.value ?? '';
  }
  return map;
}

function parseTenureMonths(attrs, itemAttrs, isDiamond) {
  const raw =
    attrs.dgrp_tenure_months ||
    attrs.tenure_months ||
    itemAttrs['_DGRP Tenure'] ||
    '';
  const m = String(raw).match(/(\d+)/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 24) return n;
  }
  return isDiamond ? 6 : 3;
}

function isDgrpShopifyOrder(order) {
  if (!order) return false;
  const tags = Array.isArray(order.tags)
    ? order.tags
    : String(order.tags || '').split(',').map((t) => t.trim());
  if (tags.some((t) => /^dgrp$/i.test(t) || /lock\s*&\s*key/i.test(t))) return true;
  const attrs = attrMap(order.customAttributes || order.note_attributes);
  if (attrs.payment_gateway === 'DGRP' || Boolean(attrs.dgrp_plan_code)) return true;
  return false;
}

/**
 * Normalizes a Shopify REST webhook order payload into the same shape our GraphQL
 * query produces so one builder handles both bulk sync and real-time webhooks.
 */
function normalizeRestOrder(rest) {
  if (!rest) return null;
  const gid = rest.admin_graphql_api_id || (rest.id ? `gid://shopify/Order/${rest.id}` : null);
  const finStatus = String(rest.financial_status || '').toUpperCase();
  const totalPrice = parseMoney(rest.total_price);
  const totalOutstanding = parseMoney(rest.total_outstanding);
  const totalReceived = Math.max(0, totalPrice - totalOutstanding);

  return {
    id: gid,
    name: rest.name,
    createdAt: rest.created_at,
    cancelledAt: rest.cancelled_at || null,
    displayFinancialStatus: finStatus,
    tags: Array.isArray(rest.tags) ? rest.tags : String(rest.tags || '').split(',').map((t) => t.trim()).filter(Boolean),
    note: rest.note || '',
    email: rest.email || rest.contact_email || '',
    phone: rest.phone || '',
    totalPriceSet: { shopMoney: { amount: String(totalPrice) } },
    totalReceivedSet: { shopMoney: { amount: String(totalReceived) } },
    totalOutstandingSet: { shopMoney: { amount: String(totalOutstanding) } },
    customAttributes: (rest.note_attributes || []).map((a) => ({ key: a.name || a.key, value: a.value })),
    customer: rest.customer
      ? {
          id: rest.customer.admin_graphql_api_id || (rest.customer.id ? `gid://shopify/Customer/${rest.customer.id}` : null),
          firstName: rest.customer.first_name || '',
          lastName: rest.customer.last_name || '',
          email: rest.customer.email || '',
          phone: rest.customer.phone || '',
        }
      : null,
    shippingAddress: rest.shipping_address
      ? {
          firstName: rest.shipping_address.first_name || '',
          lastName: rest.shipping_address.last_name || '',
          address1: rest.shipping_address.address1 || '',
          address2: rest.shipping_address.address2 || '',
          city: rest.shipping_address.city || '',
          province: rest.shipping_address.province || '',
          zip: rest.shipping_address.zip || '',
          country: rest.shipping_address.country || 'India',
          phone: rest.shipping_address.phone || '',
        }
      : null,
    billingAddress: rest.billing_address
      ? {
          firstName: rest.billing_address.first_name || '',
          lastName: rest.billing_address.last_name || '',
          address1: rest.billing_address.address1 || '',
          address2: rest.billing_address.address2 || '',
          city: rest.billing_address.city || '',
          province: rest.billing_address.province || '',
          zip: rest.billing_address.zip || '',
          country: rest.billing_address.country || 'India',
          phone: rest.billing_address.phone || '',
        }
      : null,
    lineItems: {
      nodes: (rest.line_items || []).map((li) => ({
        title: li.title || '',
        variantTitle: li.variant_title || '',
        sku: li.sku || '',
        quantity: li.quantity || 1,
        originalUnitPriceSet: { shopMoney: { amount: String(li.price || 0) } },
        image: null,
        product: li.product_id ? { id: `gid://shopify/Product/${li.product_id}`, title: li.title } : null,
        variant: li.variant_id ? { id: `gid://shopify/ProductVariant/${li.variant_id}`, sku: li.sku, title: li.variant_title } : null,
        customAttributes: (li.properties || []).map((p) => ({ key: p.name || p.key, value: p.value })),
      })),
    },
  };
}

/**
 * Builds a `dgrp_plans` document from a Shopify GraphQL (or normalized REST) Order.
 */
function buildPlanDocFromShopifyOrder(order) {
  if (!order || !isDgrpShopifyOrder(order)) return null;

  const orderAttrs = attrMap(order.customAttributes);
  const lineNodes = order.lineItems?.nodes || [];
  const primaryItem =
    lineNodes.find((li) => !/free\s+silver\s+diamond\s+pendant/i.test(li.title || '') && parseMoney(li.originalUnitPriceSet?.shopMoney?.amount) > 0) ||
    lineNodes[0] ||
    {};
  const itemAttrs = attrMap(primaryItem.customAttributes);
  const giftItem = lineNodes.find((li) => /free\s+silver\s+diamond\s+pendant/i.test(li.title || ''));

  const createdAt = order.createdAt ? new Date(order.createdAt) : new Date();
  const orderNum = String(order.name || '').replace(/^#/, '').trim();
  const planCode =
    String(orderAttrs.dgrp_plan_code || '').trim() ||
    `DGRP-SHP-${orderNum || numericId(order.id) || Date.now().toString(36).toUpperCase()}`;

  const totalPrice =
    Math.round(
      parseMoney(orderAttrs.dgrp_total_price) ||
      parseMoney(order.totalPriceSet?.shopMoney?.amount) ||
      parseMoney(itemAttrs['_Final Price']) ||
      parseMoney(primaryItem.originalUnitPriceSet?.shopMoney?.amount)
    );
  if (totalPrice <= 0) return null;

  const advanceAmount = Math.round(
    parseMoney(orderAttrs.dgrp_advance_amount) ||
    parseMoney(orderAttrs['Advance Amount']) ||
    parseMoney(itemAttrs['_DGRP 10% Advance']) ||
    parseMoney(order.totalReceivedSet?.shopMoney?.amount) ||
    Math.round(totalPrice * 0.1)
  );

  const diamondCarat = parseMoney(itemAttrs['_Diamond Total Carat']);
  const diamondCharges = parseMoney(itemAttrs['_Diamond Charges']);
  const rawTenure = parseTenureMonths(orderAttrs, itemAttrs, diamondCarat > 0 || diamondCharges > 0);
  const isDiamond = diamondCarat > 0 || diamondCharges > 0 || rawTenure === 6;
  const tenure = rawTenure;

  const balance = Math.max(0, totalPrice - advanceAmount);
  const monthlyEmi = Math.round(
    parseMoney(orderAttrs.dgrp_monthly_emi) ||
    (tenure > 0 ? Math.round(balance / tenure) : balance)
  );
  const lockedGoldRate = Math.round(
    parseMoney(orderAttrs.dgrp_locked_gold_rate) ||
    parseMoney(itemAttrs['_DGRP Locked Gold Rate']) ||
    parseMoney(itemAttrs['_Gold Price Per Gram'])
  );

  const totalReceived = Math.round(parseMoney(order.totalReceivedSet?.shopMoney?.amount));
  const finStatus = String(order.displayFinancialStatus || '').toUpperCase();
  const isPaidFull = finStatus === 'PAID' || (totalReceived >= totalPrice && totalPrice > 0);
  const totalPaid = isPaidFull ? totalPrice : Math.max(advanceAmount, totalReceived);
  const amountPending = Math.max(0, totalPrice - totalPaid);
  const planStatus = isPaidFull ? 'completed' : 'active';

  const txnId =
    String(orderAttrs.razorpay_payment_id || orderAttrs['Transaction ID'] || '').trim() || null;
  const razorpayOrderId = String(orderAttrs.razorpay_order_id || '').trim() || null;

  // Build installment schedule matching backend/routes/dgrp.js
  const installments = [
    {
      installment_number: 0,
      label: '10% Advance',
      due_date: createdAt,
      amount: advanceAmount,
      status: 'paid',
      paid_at: createdAt,
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: txnId,
    },
  ];

  const amounts = installmentAmounts(balance, tenure, monthlyEmi);
  let remainingExtraPaid = Math.max(0, totalPaid - advanceAmount);
  for (let i = 1; i <= tenure; i++) {
    const dueDate = addMonthsIST(createdAt, i);
    const suffix = i === 1 ? '1st' : i === 2 ? '2nd' : i === 3 ? '3rd' : `${i}th`;
    const insAmount = amounts[i - 1];
    const coveredByShopify = isPaidFull || (remainingExtraPaid >= insAmount && insAmount > 0);
    if (coveredByShopify) remainingExtraPaid = Math.max(0, remainingExtraPaid - insAmount);
    installments.push({
      installment_number: i,
      label: `${suffix} Installment`,
      due_date: dueDate,
      amount: insAmount,
      status: coveredByShopify ? 'paid' : 'pending',
      paid_at: coveredByShopify ? createdAt : null,
      razorpay_order_id: null,
      razorpay_payment_id: null,
    });
  }

  const ship = order.shippingAddress || {};
  const bill = order.billingAddress || null;
  const cust = order.customer || {};
  const customerMobile = cleanPhone(cust.phone || ship.phone || order.phone || '');
  const customerEmail = String(cust.email || order.email || '').trim().toLowerCase();
  const firstName = cust.firstName || ship.firstName || '';
  const lastName = cust.lastName || ship.lastName || '';

  const productImage =
    primaryItem.image?.url ||
    primaryItem.variant?.image?.url ||
    primaryItem.product?.featuredImage?.url ||
    '';

  const agentName = String(orderAttrs['Agent Name'] || '').trim();
  const agentPhone = String(orderAttrs['Agent Phone'] || '').trim();
  const adminNoteParts = [];
  if (agentName) {
    adminNoteParts.push(`Created by ${agentName}${agentPhone ? ` (${agentPhone})` : ''}`);
  }
  adminNoteParts.push('Synced from Shopify');

  return {
    plan_code: planCode,
    advance_razorpay_order_id: razorpayOrderId,
    shopify_draft_order_id: null,
    shopify_order_id: order.id || null,
    shopify_order_name: order.name || null,
    shopify_sync: {
      source: 'shopify_order_sync',
      synced_at: new Date().toISOString(),
      financial_status: finStatus,
      ...(agentName ? { agent_name: agentName, agent_phone: agentPhone || null } : {}),
    },
    customer: {
      user_id: cust.id || null,
      first_name: firstName,
      last_name: lastName,
      email: customerEmail,
      mobile: customerMobile,
    },
    shipping_address: {
      first_name: ship.firstName || firstName,
      last_name: ship.lastName || lastName,
      email: customerEmail,
      mobile: cleanPhone(ship.phone || customerMobile),
      address_line: ship.address1 || '',
      landmark: ship.address2 || '',
      city: ship.city || '',
      state: ship.province || '',
      pincode: ship.zip || '',
      country: ship.country || 'India',
      delivery_method: orderAttrs.delivery_method || 'delivery',
      company: '',
      gstin: '',
      is_company: false,
    },
    ...(bill
      ? {
          billing_address: {
            first_name: bill.firstName || firstName,
            last_name: bill.lastName || lastName,
            address_line: bill.address1 || '',
            landmark: bill.address2 || '',
            city: bill.city || '',
            state: bill.province || '',
            pincode: bill.zip || '',
            country: bill.country || 'India',
            mobile: cleanPhone(bill.phone || customerMobile),
          },
        }
      : {}),
    product: {
      product_id: numericId(primaryItem.product?.id) || null,
      variant_id: primaryItem.variant?.id || null,
      title: primaryItem.title || 'Jewelry Item',
      sku: primaryItem.sku || primaryItem.variant?.sku || '',
      image: productImage,
      metal_color: itemAttrs.Color || primaryItem.variantTitle || '',
      metal_purity: itemAttrs.Karat || '',
      metal_weight: parseMoney(itemAttrs['_Gold Weight']),
      diamond_carat: diamondCarat,
      product_type: isDiamond ? 'diamond_and_gold' : 'gold_only',
    },
    financials: {
      original_product_price: totalPrice,
      locked_gold_rate: lockedGoldRate,
      advance_percentage: 10,
      advance_amount: advanceAmount,
      installment_tenure_months: tenure,
      monthly_installment: monthlyEmi,
      total_paid: totalPaid,
      amount_pending: amountPending,
      status: planStatus,
    },
    installments,
    pre_closure: {
      is_preclosed: false,
      preclosed_at: null,
      closing_gold_rate: null,
      gold_savings_applied: 0,
      preclose_paid_amount: 0,
    },
    free_gift: {
      eligible: Boolean(giftItem) || true,
      title: giftItem ? 'Free Silver Diamond Pendant' : 'Free Silver Diamond Pendant',
      value: 10000,
      status: 'allocated',
    },
    is_defaulter: false,
    admin_note: adminNoteParts.join(' · '),
    terms_accepted: true,
    terms_accepted_at: createdAt,
    created_at: createdAt,
    updated_at: new Date(),
  };
}

/**
 * Syncs a single Shopify order (GraphQL node or REST webhook object) into `dgrp_plans`
 * if it is an active DGRP order not yet present in PostgreSQL.
 */
async function syncSingleShopifyDgrpOrder(rawOrder, { isRest = false } = {}) {
  if (!dgrpDb.getPool()) return { synced: false, reason: 'db_unavailable' };
  const order = isRest ? normalizeRestOrder(rawOrder) : rawOrder;
  if (!order || !isDgrpShopifyOrder(order)) return { synced: false, reason: 'not_dgrp' };

  const finStatus = String(order.displayFinancialStatus || '').toUpperCase();
  if (order.cancelledAt || finStatus === 'VOIDED') {
    return { synced: false, reason: 'cancelled_or_voided' };
  }

  const attrs = attrMap(order.customAttributes);
  const planCode = String(attrs.dgrp_plan_code || '').trim() || null;

  const existing = await dgrpDb.findPlansByOrderRefs({
    orderIds: [order.id, numericId(order.id)],
    orderNames: [order.name],
    planCode,
  });
  if (existing.length > 0) {
    return { synced: false, reason: 'already_exists', plan: existing[0] };
  }

  const doc = buildPlanDocFromShopifyOrder(order);
  if (!doc) return { synced: false, reason: 'unparseable' };

  const res = await dgrpDb.insertPlan(doc);
  return { synced: Boolean(res?.inserted), reason: res?.inserted ? 'inserted' : 'already_exists', plan: res?.plan || null };
}

const SHOPIFY_DGRP_ORDERS_QUERY = `
  query SyncShopifyDgrpOrders($first: Int!) {
    orders(first: $first, query: "tag:DGRP status:any", sortKey: CREATED_AT, reverse: true) {
      nodes {
        id
        name
        createdAt
        cancelledAt
        displayFinancialStatus
        tags
        note
        email
        phone
        totalPriceSet { shopMoney { amount } }
        totalReceivedSet { shopMoney { amount } }
        totalOutstandingSet { shopMoney { amount } }
        customAttributes { key value }
        customer { id firstName lastName email phone }
        shippingAddress { firstName lastName address1 address2 city province zip country phone }
        billingAddress { firstName lastName address1 address2 city province zip country phone }
        lineItems(first: 10) {
          nodes {
            title
            variantTitle
            sku
            quantity
            originalUnitPriceSet { shopMoney { amount } }
            image { url }
            product { id handle title productType featuredImage { url } }
            variant { id title sku price image { url } }
            customAttributes { key value }
          }
        }
      }
    }
  }
`;

/**
 * Fetches recent Shopify `tag:DGRP` orders and inserts any missing active ones
 * into `dgrp_plans`. Throttled (60s) + single-flight deduped unless `force: true`.
 */
async function syncShopifyDgrpOrders({ force = false, limit = 50, logger = console } = {}) {
  if (!dgrpDb.getPool()) return { skipped: true, reason: 'db_unavailable', synced: 0, syncedOrders: [] };

  const now = Date.now();
  if (!force && lastSyncAt > 0 && now - lastSyncAt < SYNC_COOLDOWN_MS) {
    return { skipped: true, reason: 'cooldown', synced: 0, syncedOrders: [] };
  }
  if (inFlightSync) return inFlightSync;

  inFlightSync = (async () => {
    try {
      const data = await shopifyAdminFetch(SHOPIFY_DGRP_ORDERS_QUERY, { first: Math.min(100, Math.max(10, Number(limit) || 50)) });
      const orders = data?.orders?.nodes || [];
      let synced = 0;
      const syncedOrders = [];

      for (const order of orders) {
        try {
          const res = await syncSingleShopifyDgrpOrder(order, { isRest: false });
          if (res.synced) {
            synced += 1;
            syncedOrders.push({
              orderName: order.name,
              planCode: res.plan?.plan_code || null,
            });
          }
        } catch (orderErr) {
          logger?.warn?.(`[DGRP Shopify Sync] Failed for ${order?.name}: ${orderErr.message}`);
        }
      }

      lastSyncAt = Date.now();
      if (synced > 0) {
        logger?.info?.(`[DGRP Shopify Sync] Imported ${synced} missing DGRP order(s): ${syncedOrders.map((o) => o.orderName).join(', ')}`);
      }
      return { skipped: false, checked: orders.length, synced, syncedOrders };
    } catch (err) {
      logger?.warn?.(`[DGRP Shopify Sync] Sync failed (non-fatal): ${err.message}`);
      return { skipped: false, error: err.message, synced: 0, syncedOrders: [] };
    } finally {
      inFlightSync = null;
    }
  })();

  return inFlightSync;
}

module.exports = {
  isDgrpShopifyOrder,
  normalizeRestOrder,
  buildPlanDocFromShopifyOrder,
  syncSingleShopifyDgrpOrder,
  syncShopifyDgrpOrders,
};
