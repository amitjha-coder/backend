/**
 * One-time idempotent migration: MongoDB DGRP collections -> PostgreSQL DGRP tables.
 *
 * Usage:
 *   node scripts/migrate-dgrp-mongo-to-postgres.js --dry-run
 *   node scripts/migrate-dgrp-mongo-to-postgres.js
 *
 * Migrates:
 *   - dgrp_settings        -> public.dgrp_settings
 *   - dgrp_plans           -> public.dgrp_plans (preserves Mongo _id as id)
 *   - dgrp_pending_orders  -> public.dgrp_pending_orders
 *   - dgrp_payment_orders  -> public.dgrp_payment_orders
 */

const path = require('path');
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { MongoClient } = require('mongodb');
const dgrpDb = require('../lib/dgrpDb');

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  const mongoUri = process.env.NODE_ENV === 'development'
    ? (process.env.LOCAL_MONGODB_URI || process.env.MONGODB_URI)
    : process.env.MONGODB_URI;

  if (!mongoUri) throw new Error('MONGODB_URI is required to read source DGRP collections');
  if (!dgrpDb.getPool()) throw new Error('PostgreSQL env vars (POSTGRES_* or DATABASE_URL) are required');

  console.log(`[DGRP Migration] Starting (${DRY_RUN ? 'DRY RUN' : 'LIVE'})...`);

  const mongo = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 20000, family: 4 });
  await mongo.connect();
  const mdb = mongo.db();

  if (!DRY_RUN) {
    await dgrpDb.ensureDgrpSchema();
  }
  const pgPool = dgrpDb.getPool();

  // 1. dgrp_settings
  const settingsDocs = await mdb.collection('dgrp_settings').find({}).toArray();
  console.log(`- dgrp_settings: ${settingsDocs.length} doc(s)`);
  if (!DRY_RUN) {
    for (const s of settingsDocs) {
      const { _id, ...rest } = s;
      await pgPool.query(
        `INSERT INTO dgrp_settings (id, data, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        [String(_id), JSON.stringify(rest)]
      );
    }
  }

  // 2. dgrp_plans
  const planDocs = await mdb.collection('dgrp_plans').find({}).toArray();
  console.log(`- dgrp_plans: ${planDocs.length} doc(s)`);
  let migratedPlans = 0;
  if (!DRY_RUN) {
    for (const p of planDocs) {
      const id = String(p._id);
      const status = p.financials?.status || 'active';
      const customerUserId = p.customer?.user_id ? String(p.customer.user_id) : null;
      const customerMobile = p.customer?.mobile ? String(p.customer.mobile) : null;
      const customerEmail = p.customer?.email ? String(p.customer.email).toLowerCase().trim() : null;
      await pgPool.query(
        `INSERT INTO dgrp_plans (
           id, plan_code, advance_razorpay_order_id, shopify_draft_order_id,
           shopify_order_id, shopify_order_name, customer_user_id, customer_mobile, customer_email,
           status, is_defaulter, admin_note, terms_accepted, terms_accepted_at,
           customer, shipping_address, billing_address, product, financials,
           installments, pre_closure, free_gift, cancellation, shopify_sync,
           dgrp_notifications, shopify_payment_sync_errors, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
           $15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,
           $20::jsonb,$21::jsonb,$22::jsonb,$23::jsonb,$24::jsonb,
           $25::jsonb,$26::jsonb,$27,$28
         )
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           is_defaulter = EXCLUDED.is_defaulter,
           admin_note = EXCLUDED.admin_note,
           financials = EXCLUDED.financials,
           installments = EXCLUDED.installments,
           pre_closure = EXCLUDED.pre_closure,
           cancellation = EXCLUDED.cancellation,
           dgrp_notifications = EXCLUDED.dgrp_notifications,
           shopify_payment_sync_errors = EXCLUDED.shopify_payment_sync_errors,
           updated_at = EXCLUDED.updated_at`,
        [
          id,
          p.plan_code,
          p.advance_razorpay_order_id || null,
          p.shopify_draft_order_id || null,
          p.shopify_order_id || null,
          p.shopify_order_name || null,
          customerUserId,
          customerMobile,
          customerEmail,
          status,
          Boolean(p.is_defaulter),
          p.admin_note || '',
          p.terms_accepted !== false,
          p.terms_accepted_at || p.created_at || null,
          JSON.stringify(p.customer || {}),
          JSON.stringify(p.shipping_address || {}),
          p.billing_address ? JSON.stringify(p.billing_address) : null,
          JSON.stringify(p.product || {}),
          JSON.stringify(p.financials || {}),
          JSON.stringify(p.installments || []),
          JSON.stringify(p.pre_closure || {}),
          JSON.stringify(p.free_gift || {}),
          p.cancellation ? JSON.stringify(p.cancellation) : null,
          p.shopify_sync ? JSON.stringify(p.shopify_sync) : null,
          JSON.stringify(p.dgrp_notifications || {}),
          JSON.stringify(p.shopify_payment_sync_errors || []),
          p.created_at || new Date(),
          p.updated_at || p.created_at || new Date(),
        ]
      );
      migratedPlans += 1;
    }
  }

  // 3. dgrp_pending_orders
  const pendingDocs = await mdb.collection('dgrp_pending_orders').find({}).toArray();
  console.log(`- dgrp_pending_orders: ${pendingDocs.length} doc(s)`);
  if (!DRY_RUN) {
    for (const o of pendingDocs) {
      if (!o.razorpay_order_id) continue;
      await pgPool.query(
        `INSERT INTO dgrp_pending_orders (
           razorpay_order_id, receipt_id, draft_id, draft_name,
           amount_subunits, advance_amount, product_price, tenure_months,
           monthly_installment, locked_gold_rate, is_diamond,
           customer_id, customer, shipping_address, billing_address, product,
           terms_accepted, terms_accepted_at, consumed_at, razorpay_payment_id,
           needs_review, review_reason, flagged_at, last_error, last_error_at, created_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,
           $17,$18,$19,$20,$21,$22,$23,$24,$25,$26
         )
         ON CONFLICT (razorpay_order_id) DO NOTHING`,
        [
          o.razorpay_order_id,
          o.receipt_id || null,
          o.draft_id || null,
          o.draft_name || null,
          Number(o.amount_subunits || 0),
          Number(o.advance_amount || 0),
          Number(o.product_price || 0),
          Number(o.tenure_months || 6),
          Number(o.monthly_installment || 0),
          o.locked_gold_rate ?? null,
          Boolean(o.is_diamond),
          o.customer_id || null,
          JSON.stringify(o.customer || {}),
          JSON.stringify(o.shipping_address || {}),
          o.billing_address ? JSON.stringify(o.billing_address) : null,
          JSON.stringify(o.product || {}),
          o.terms_accepted !== false,
          o.terms_accepted_at || null,
          o.consumed_at || null,
          o.razorpay_payment_id || null,
          Boolean(o.needs_review),
          o.review_reason || null,
          o.flagged_at || null,
          o.last_error || null,
          o.last_error_at || null,
          o.created_at || new Date(),
        ]
      );
    }
  }

  // 4. dgrp_payment_orders (only for plans that exist in dgrp_plans)
  const paymentDocs = await mdb.collection('dgrp_payment_orders').find({}).toArray();
  console.log(`- dgrp_payment_orders: ${paymentDocs.length} doc(s)`);
  if (!DRY_RUN) {
    const planIdSet = new Set(planDocs.map((p) => String(p._id)));
    let skippedOrphans = 0;
    for (const o of paymentDocs) {
      if (!o.razorpay_order_id || !o.plan_id || !planIdSet.has(String(o.plan_id))) {
        skippedOrphans += 1;
        continue;
      }
      await pgPool.query(
        `INSERT INTO dgrp_payment_orders (
           razorpay_order_id, kind, plan_id, installment_number, base_amount,
           default_rate_surcharge, is_defaulter, applied_gold_rate, closing_gold_rate,
           gold_savings, total_paid_at_quote, amount, amount_subunits,
           customer_id, receipt, consumed_at, razorpay_payment_id,
           needs_review, review_reason, flagged_at, last_error, last_error_at, created_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23
         )
         ON CONFLICT (razorpay_order_id) DO NOTHING`,
        [
          o.razorpay_order_id,
          o.kind || 'installment',
          String(o.plan_id),
          o.installment_number ?? null,
          o.base_amount ?? null,
          Number(o.default_rate_surcharge || 0),
          Boolean(o.is_defaulter),
          o.applied_gold_rate ?? null,
          o.closing_gold_rate ?? null,
          Number(o.gold_savings || 0),
          o.total_paid_at_quote ?? null,
          Number(o.amount || 0),
          Number(o.amount_subunits || 0),
          o.customer_id || null,
          o.receipt || null,
          o.consumed_at || null,
          o.razorpay_payment_id || null,
          Boolean(o.needs_review),
          o.review_reason || null,
          o.flagged_at || null,
          o.last_error || null,
          o.last_error_at || null,
          o.created_at || new Date(),
        ]
      );
    }
    if (skippedOrphans > 0) {
      console.log(`  (skipped ${skippedOrphans} orphan payment order(s) whose plan_id was not in dgrp_plans)`);
    }
  }

  console.log(`[DGRP Migration] Complete${DRY_RUN ? ' (dry run, no writes)' : ` (${migratedPlans} plans upserted)`}.`);
  await mongo.close();
  await pgPool.end();
}

main().catch((err) => {
  console.error('[DGRP Migration] Failed:', err.message);
  process.exit(1);
});
