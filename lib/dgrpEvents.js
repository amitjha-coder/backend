/**
 * Lock & Key (DGRP) -> WebEngage events, via the dgrp-events Cloud Run function.
 *
 * Fire-and-forget, like the order-status forwarder in routes/webhooks.js: a failed
 * call is logged and never blocks or fails the customer's payment flow.
 *
 * Env:
 *   DGRP_EVENTS_WEBHOOK_URL  Cloud Run URL (defaults to the asia-south1 service)
 *   DGRP_EVENTS_SECRET       shared secret, sent as X-Webhook-Secret (must match the function)
 *   FRONTEND_URL             site origin for plan links (defaults to https://www.lucirajewelry.com)
 */

const DEFAULT_URL = 'https://dgrp-events-385594025448.asia-south1.run.app';

function toIso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Flat payload with the plan fields every DGRP event shares. */
function planPayload(plan = {}) {
  const fin = plan.financials || {};
  const product = plan.product || {};
  const customer = plan.customer || {};
  const installments = Array.isArray(plan.installments) ? plan.installments : [];
  const monthly = installments.filter((ins) => Number(ins.installment_number) > 0);
  const nextDue = monthly.find((ins) => ins.status === 'pending') || null;
  const lastDue = monthly[monthly.length - 1] || null;
  const site = (process.env.FRONTEND_URL || 'https://www.lucirajewelry.com').replace(/\/$/, '');
  const planUrl = `${site}/admin/digi-gold${plan.plan_code ? `?plan=${encodeURIComponent(plan.plan_code)}` : ''}`;

  return {
    mobile: customer.mobile || plan.shipping_address?.mobile || '',
    email: customer.email || plan.shipping_address?.email || '',
    first_name: customer.first_name || '',
    last_name: customer.last_name || '',
    plan_code: plan.plan_code || '',
    plan_id: plan._id ? String(plan._id) : '',
    shopify_order_name: plan.shopify_order_name || '',
    product_title: product.title || '',
    product_sku: product.sku || '',
    product_image: product.image || '',
    metal_purity: product.metal_purity || '',
    product_type: product.product_type || '',
    locked_gold_rate: fin.locked_gold_rate,
    original_price: fin.original_product_price,
    advance_amount: fin.advance_amount,
    monthly_installment: fin.monthly_installment,
    tenure_months: fin.installment_tenure_months,
    total_paid: fin.total_paid,
    amount_pending: fin.amount_pending,
    plan_status: fin.status || '',
    installments_total: monthly.length,
    installments_paid: monthly.filter((ins) => ins.status === 'paid').length,
    next_due_date: nextDue ? toIso(nextDue.due_date) : null,
    next_due_amount: nextDue ? nextDue.amount : null,
    tenure_end_date: lastDue ? toIso(lastDue.due_date) : null,
    booking_date: toIso(plan.created_at),
    free_gift_title: plan.free_gift?.title || '',
    plan_url: planUrl,
    pay_url: planUrl,
    source: 'lucira-backend-dgrp',
  };
}

/**
 * Send one DGRP event. `plan` is a dgrp_plans document (after the update),
 * `extra` adds event-specific fields (payment_amount, gold_savings, cancel_reason, ...).
 */
function sendDgrpEvent(event, plan, extra = {}) {
  try {
    const url = process.env.DGRP_EVENTS_WEBHOOK_URL || DEFAULT_URL;
    if (!url) return;
    const payload = { event, ...planPayload(plan), ...extra };
    if (!payload.mobile) {
      console.warn(`[DGRP Events] ${event} skipped for ${payload.plan_code}: no mobile on plan`);
      return;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.DGRP_EVENTS_SECRET) headers['X-Webhook-Secret'] = process.env.DGRP_EVENTS_SECRET;

    fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
      .then(async (res) => {
        if (!res.ok) console.warn(`[DGRP Events] ${event} for ${payload.plan_code} -> ${res.status} ${await res.text().catch(() => '')}`);
      })
      .catch((err) => console.warn(`[DGRP Events] ${event} forward failed (non-fatal):`, err.message));
  } catch (err) {
    console.warn('[DGRP Events] build failed (non-fatal):', err.message);
  }
}

module.exports = { sendDgrpEvent, planPayload };
