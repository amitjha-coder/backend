/**
 * PostgreSQL storage layer for DGRP.
 *
 * Uses the same PostgreSQL database configured for inventory & mobile app
 * (POSTGRES_HOST / POSTGRES_PORT / POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DATABASE,
 * or DGRP_DATABASE_URL / DATABASE_URL if set).
 *
 * Tables managed automatically (idempotent CREATE TABLE IF NOT EXISTS):
 *   - dgrp_plans
 *   - dgrp_pending_orders
 *   - dgrp_payment_orders
 *   - dgrp_settings
 */

const crypto = require('crypto');
const { Pool } = require('pg');

const DGRP_TABLES = {
  PLANS: 'dgrp_plans',
  PENDING_ORDERS: 'dgrp_pending_orders',
  PAYMENT_ORDERS: 'dgrp_payment_orders',
  SETTINGS: 'dgrp_settings',
};

let pool = null;
let schemaReadyPromise = null;
let sslAutoDisabled = false;

function resolveSslConfig(host = '', connectionString = '') {
  const raw = String(process.env.POSTGRES_SSL ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'disable' || raw === 'off') return false;
  if (raw === 'true' || raw === '1' || raw === 'require' || raw === 'on') {
    return { rejectUnauthorized: false };
  }
  if (sslAutoDisabled) return false;
  const connLower = String(connectionString || '').toLowerCase();
  if (/[?&]sslmode=disable\b/.test(connLower)) return false;
  if (/[?&]sslmode=(require|verify-ca|verify-full)\b/.test(connLower)) {
    return { rejectUnauthorized: false };
  }
  const target = `${host} ${connectionString}`.toLowerCase();
  if (target.includes('localhost') || target.includes('127.0.0.1')) return false;
  return { rejectUnauthorized: false };
}

function isSslUnsupportedError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('does not support ssl') || msg.includes('ssl off') || msg.includes('ssl connection is not supported');
}

function resetPoolWithoutSsl() {
  const explicit = String(process.env.POSTGRES_SSL ?? '').trim();
  if (explicit || sslAutoDisabled) return false;
  sslAutoDisabled = true;
  const oldPool = pool;
  pool = null;
  schemaReadyPromise = null;
  if (oldPool) oldPool.end().catch(() => {});
  console.warn('[DGRP Postgres] Server does not support SSL; retrying connection with ssl=false');
  return true;
}

function getPool() {
  if (pool) return pool;

  const connectionString = process.env.DGRP_DATABASE_URL || process.env.DATABASE_URL || '';
  const host = process.env.POSTGRES_HOST || '';
  const port = Number(process.env.POSTGRES_PORT || 5432);
  const user = process.env.POSTGRES_USER || '';
  const password = process.env.POSTGRES_PASSWORD || '';
  const database = process.env.POSTGRES_DATABASE || '';

  if (!connectionString && (!host || !user || !database)) {
    return null;
  }

  const ssl = resolveSslConfig(host, connectionString);
  const config = connectionString
    ? {
        connectionString,
        ssl,
        max: Number(process.env.POSTGRES_POOL_MAX || 10),
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: Number(process.env.POSTGRES_CONNECT_TIMEOUT_MS || 15000),
      }
    : {
        host,
        port,
        user,
        password,
        database,
        ssl,
        max: Number(process.env.POSTGRES_POOL_MAX || 10),
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: Number(process.env.POSTGRES_CONNECT_TIMEOUT_MS || 15000),
      };

  pool = new Pool(config);
  pool.on('error', (err) => {
    console.error('[DGRP Postgres] Unexpected idle client error:', err.message);
  });
  return pool;
}

async function query(text, params = []) {
  try {
    const p = getPool();
    if (!p) throw new Error('PostgreSQL is not configured (set POSTGRES_HOST/USER/PASSWORD/DATABASE or DATABASE_URL)');
    await ensureDgrpSchema();
    return await p.query(text, params);
  } catch (err) {
    if (isSslUnsupportedError(err) && resetPoolWithoutSsl()) {
      const p = getPool();
      await ensureDgrpSchema();
      return p.query(text, params);
    }
    throw err;
  }
}

async function withTransaction(fn) {
  const run = async () => {
    const p = getPool();
    if (!p) throw new Error('PostgreSQL is not configured');
    await ensureDgrpSchema();
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw err;
    } finally {
      client.release();
    }
  };
  try {
    return await run();
  } catch (err) {
    if (isSslUnsupportedError(err) && resetPoolWithoutSsl()) {
      return run();
    }
    throw err;
  }
}

async function ensureDgrpSchema() {
  if (schemaReadyPromise) return schemaReadyPromise;
  const p = getPool();
  if (!p) throw new Error('PostgreSQL is not configured');

  schemaReadyPromise = (async () => {
    await p.query(`
      CREATE TABLE IF NOT EXISTS dgrp_plans (
        id TEXT PRIMARY KEY,
        plan_code TEXT NOT NULL UNIQUE,
        advance_razorpay_order_id TEXT UNIQUE,
        shopify_draft_order_id TEXT,
        shopify_order_id TEXT,
        shopify_order_name TEXT,
        customer_user_id TEXT,
        customer_mobile TEXT,
        customer_email TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        is_defaulter BOOLEAN NOT NULL DEFAULT FALSE,
        admin_note TEXT NOT NULL DEFAULT '',
        terms_accepted BOOLEAN NOT NULL DEFAULT TRUE,
        terms_accepted_at TIMESTAMPTZ,
        customer JSONB NOT NULL DEFAULT '{}'::jsonb,
        shipping_address JSONB NOT NULL DEFAULT '{}'::jsonb,
        billing_address JSONB,
        product JSONB NOT NULL DEFAULT '{}'::jsonb,
        financials JSONB NOT NULL DEFAULT '{}'::jsonb,
        installments JSONB NOT NULL DEFAULT '[]'::jsonb,
        pre_closure JSONB NOT NULL DEFAULT '{}'::jsonb,
        free_gift JSONB NOT NULL DEFAULT '{}'::jsonb,
        cancellation JSONB,
        shopify_sync JSONB,
        dgrp_notifications JSONB NOT NULL DEFAULT '{}'::jsonb,
        shopify_payment_sync_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_dgrp_plans_shopify_order_id ON dgrp_plans (shopify_order_id);
      CREATE INDEX IF NOT EXISTS idx_dgrp_plans_shopify_order_name ON dgrp_plans (shopify_order_name);
      CREATE INDEX IF NOT EXISTS idx_dgrp_plans_customer_user_id ON dgrp_plans (customer_user_id);
      CREATE INDEX IF NOT EXISTS idx_dgrp_plans_customer_mobile ON dgrp_plans (customer_mobile);
      CREATE INDEX IF NOT EXISTS idx_dgrp_plans_customer_email ON dgrp_plans (LOWER(customer_email));
      CREATE INDEX IF NOT EXISTS idx_dgrp_plans_status_created ON dgrp_plans (status, created_at DESC);

      CREATE TABLE IF NOT EXISTS dgrp_pending_orders (
        razorpay_order_id TEXT PRIMARY KEY,
        receipt_id TEXT,
        draft_id TEXT,
        draft_name TEXT,
        amount_subunits INTEGER NOT NULL,
        advance_amount NUMERIC NOT NULL,
        product_price NUMERIC NOT NULL,
        tenure_months INTEGER NOT NULL,
        monthly_installment NUMERIC NOT NULL,
        locked_gold_rate NUMERIC,
        is_diamond BOOLEAN NOT NULL DEFAULT FALSE,
        customer_id TEXT,
        customer JSONB NOT NULL DEFAULT '{}'::jsonb,
        shipping_address JSONB NOT NULL DEFAULT '{}'::jsonb,
        billing_address JSONB,
        product JSONB NOT NULL DEFAULT '{}'::jsonb,
        terms_accepted BOOLEAN NOT NULL DEFAULT TRUE,
        terms_accepted_at TIMESTAMPTZ,
        consumed_at TIMESTAMPTZ,
        razorpay_payment_id TEXT,
        needs_review BOOLEAN NOT NULL DEFAULT FALSE,
        review_reason TEXT,
        flagged_at TIMESTAMPTZ,
        last_error TEXT,
        last_error_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS dgrp_payment_orders (
        razorpay_order_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        plan_id TEXT NOT NULL REFERENCES dgrp_plans(id) ON DELETE CASCADE,
        installment_number INTEGER,
        base_amount NUMERIC,
        default_rate_surcharge NUMERIC DEFAULT 0,
        is_defaulter BOOLEAN DEFAULT FALSE,
        applied_gold_rate NUMERIC,
        closing_gold_rate NUMERIC,
        gold_savings NUMERIC DEFAULT 0,
        total_paid_at_quote NUMERIC,
        amount NUMERIC NOT NULL,
        amount_subunits INTEGER NOT NULL,
        customer_id TEXT,
        receipt TEXT,
        consumed_at TIMESTAMPTZ,
        razorpay_payment_id TEXT,
        needs_review BOOLEAN NOT NULL DEFAULT FALSE,
        review_reason TEXT,
        flagged_at TIMESTAMPTZ,
        last_error TEXT,
        last_error_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_dgrp_payment_orders_lookup
        ON dgrp_payment_orders (kind, plan_id, installment_number, created_at DESC);

      CREATE TABLE IF NOT EXISTS dgrp_settings (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        expires_at TIMESTAMPTZ,
        last_run_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  })().catch((err) => {
    schemaReadyPromise = null;
    if (isSslUnsupportedError(err) && resetPoolWithoutSsl()) {
      return ensureDgrpSchema();
    }
    throw err;
  });

  return schemaReadyPromise;
}

function generatePlanId() {
  return crypto.randomBytes(12).toString('hex');
}

function isValidPlanId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(id.trim());
}

const numericId = (id) => String(id || '').split('/').pop().replace(/\D/g, '');
const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

function rowToPlan(row) {
  if (!row) return null;
  const financials = row.financials && typeof row.financials === 'object' ? { ...row.financials } : {};
  if (!financials.status && row.status) financials.status = row.status;
  return {
    _id: row.id,
    id: row.id,
    plan_code: row.plan_code,
    advance_razorpay_order_id: row.advance_razorpay_order_id || null,
    shopify_draft_order_id: row.shopify_draft_order_id || null,
    shopify_order_id: row.shopify_order_id || null,
    shopify_order_name: row.shopify_order_name || null,
    shopify_sync: row.shopify_sync || null,
    customer: row.customer || {},
    shipping_address: row.shipping_address || {},
    ...(row.billing_address ? { billing_address: row.billing_address } : {}),
    product: row.product || {},
    financials,
    installments: Array.isArray(row.installments) ? row.installments : [],
    pre_closure: row.pre_closure || {},
    free_gift: row.free_gift || {},
    ...(row.cancellation ? { cancellation: row.cancellation } : {}),
    is_defaulter: Boolean(row.is_defaulter),
    admin_note: row.admin_note || '',
    terms_accepted: row.terms_accepted !== false,
    terms_accepted_at: row.terms_accepted_at || null,
    dgrp_notifications: row.dgrp_notifications || {},
    shopify_payment_sync_errors: Array.isArray(row.shopify_payment_sync_errors) ? row.shopify_payment_sync_errors : [],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToPendingOrder(row) {
  if (!row) return null;
  return {
    razorpay_order_id: row.razorpay_order_id,
    receipt_id: row.receipt_id,
    draft_id: row.draft_id,
    draft_name: row.draft_name,
    amount_subunits: Number(row.amount_subunits),
    advance_amount: Number(row.advance_amount),
    product_price: Number(row.product_price),
    tenure_months: Number(row.tenure_months),
    monthly_installment: Number(row.monthly_installment),
    locked_gold_rate: row.locked_gold_rate !== null ? Number(row.locked_gold_rate) : null,
    is_diamond: Boolean(row.is_diamond),
    customer_id: row.customer_id,
    customer: row.customer || {},
    shipping_address: row.shipping_address || {},
    billing_address: row.billing_address || null,
    product: row.product || {},
    terms_accepted: row.terms_accepted !== false,
    terms_accepted_at: row.terms_accepted_at || null,
    consumed_at: row.consumed_at || null,
    razorpay_payment_id: row.razorpay_payment_id || null,
    needs_review: Boolean(row.needs_review),
    review_reason: row.review_reason || null,
    flagged_at: row.flagged_at || null,
    last_error: row.last_error || null,
    last_error_at: row.last_error_at || null,
    created_at: row.created_at,
  };
}

function rowToPaymentOrder(row) {
  if (!row) return null;
  return {
    razorpay_order_id: row.razorpay_order_id,
    kind: row.kind,
    plan_id: row.plan_id,
    installment_number: row.installment_number !== null ? Number(row.installment_number) : null,
    base_amount: row.base_amount !== null ? Number(row.base_amount) : null,
    default_rate_surcharge: Number(row.default_rate_surcharge || 0),
    is_defaulter: Boolean(row.is_defaulter),
    applied_gold_rate: row.applied_gold_rate !== null ? Number(row.applied_gold_rate) : null,
    closing_gold_rate: row.closing_gold_rate !== null ? Number(row.closing_gold_rate) : null,
    gold_savings: Number(row.gold_savings || 0),
    total_paid_at_quote: row.total_paid_at_quote !== null ? Number(row.total_paid_at_quote) : null,
    amount: Number(row.amount),
    amount_subunits: Number(row.amount_subunits),
    customer_id: row.customer_id,
    receipt: row.receipt,
    consumed_at: row.consumed_at || null,
    razorpay_payment_id: row.razorpay_payment_id || null,
    needs_review: Boolean(row.needs_review),
    review_reason: row.review_reason || null,
    flagged_at: row.flagged_at || null,
    created_at: row.created_at,
  };
}

// =========================================================================
// Settings & Reminder Scheduler Lease (dgrp_settings)
// =========================================================================

async function getDgrpSettings() {
  const res = await query(`SELECT data FROM dgrp_settings WHERE id = 'global-dgrp-settings'`);
  return res.rows[0]?.data || null;
}

async function acquireReminderLease(leaseKey, leaseMs) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs);
  const res = await query(
    `INSERT INTO dgrp_settings (id, data, expires_at, updated_at)
     VALUES ($1, $2::jsonb, $3, $4)
     ON CONFLICT (id) DO UPDATE
       SET data = EXCLUDED.data,
           expires_at = EXCLUDED.expires_at,
           updated_at = EXCLUDED.updated_at
       WHERE dgrp_settings.expires_at IS NULL OR dgrp_settings.expires_at <= $4
     RETURNING id`,
    [leaseKey, JSON.stringify({ pid: process.pid }), expiresAt, now]
  );
  return res.rowCount === 1;
}

async function markReminderLeaseRun(leaseKey) {
  await query(
    `UPDATE dgrp_settings SET last_run_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [leaseKey]
  );
}

async function getReminderLease(leaseKey) {
  const res = await query(`SELECT id, data, expires_at, last_run_at FROM dgrp_settings WHERE id = $1`, [leaseKey]);
  return res.rows[0] || null;
}

// =========================================================================
// Pending Advance Orders (dgrp_pending_orders)
// =========================================================================

async function upsertPendingOrder(doc) {
  await query(
    `INSERT INTO dgrp_pending_orders (
       razorpay_order_id, receipt_id, draft_id, draft_name,
       amount_subunits, advance_amount, product_price, tenure_months,
       monthly_installment, locked_gold_rate, is_diamond,
       customer_id, customer, shipping_address, billing_address, product,
       terms_accepted, terms_accepted_at, created_at
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19
     )
     ON CONFLICT (razorpay_order_id) DO UPDATE SET
       receipt_id = EXCLUDED.receipt_id,
       draft_id = EXCLUDED.draft_id,
       draft_name = EXCLUDED.draft_name,
       amount_subunits = EXCLUDED.amount_subunits,
       advance_amount = EXCLUDED.advance_amount,
       product_price = EXCLUDED.product_price,
       tenure_months = EXCLUDED.tenure_months,
       monthly_installment = EXCLUDED.monthly_installment,
       locked_gold_rate = EXCLUDED.locked_gold_rate,
       is_diamond = EXCLUDED.is_diamond,
       customer_id = EXCLUDED.customer_id,
       customer = EXCLUDED.customer,
       shipping_address = EXCLUDED.shipping_address,
       billing_address = EXCLUDED.billing_address,
       product = EXCLUDED.product,
       terms_accepted = EXCLUDED.terms_accepted,
       terms_accepted_at = EXCLUDED.terms_accepted_at,
       created_at = EXCLUDED.created_at`,
    [
      doc.razorpay_order_id,
      doc.receipt_id || null,
      doc.draft_id || null,
      doc.draft_name || null,
      doc.amount_subunits,
      doc.advance_amount,
      doc.product_price,
      doc.tenure_months,
      doc.monthly_installment,
      doc.locked_gold_rate ?? null,
      Boolean(doc.is_diamond),
      doc.customer_id || null,
      JSON.stringify(doc.customer || {}),
      JSON.stringify(doc.shipping_address || {}),
      doc.billing_address ? JSON.stringify(doc.billing_address) : null,
      JSON.stringify(doc.product || {}),
      doc.terms_accepted !== false,
      doc.terms_accepted_at || null,
      doc.created_at || new Date(),
    ]
  );
}

async function findPendingOrder(razorpayOrderId) {
  const res = await query(`SELECT * FROM dgrp_pending_orders WHERE razorpay_order_id = $1`, [razorpayOrderId]);
  return rowToPendingOrder(res.rows[0]);
}

async function flagPendingOrderForReview(razorpayOrderId, reason, razorpayPaymentId) {
  await query(
    `UPDATE dgrp_pending_orders
     SET needs_review = TRUE, review_reason = $2, razorpay_payment_id = COALESCE($3, razorpay_payment_id), flagged_at = NOW()
     WHERE razorpay_order_id = $1`,
    [razorpayOrderId, reason, razorpayPaymentId || null]
  );
}

async function claimPendingOrder(razorpayOrderId, razorpayPaymentId, leaseCutoff) {
  const res = await query(
    `UPDATE dgrp_pending_orders
     SET consumed_at = NOW(), razorpay_payment_id = $2
     WHERE razorpay_order_id = $1 AND (consumed_at IS NULL OR consumed_at < $3)
     RETURNING razorpay_order_id`,
    [razorpayOrderId, razorpayPaymentId, leaseCutoff]
  );
  return res.rowCount === 1;
}

async function releasePendingOrderClaim(razorpayOrderId, err) {
  await query(
    `UPDATE dgrp_pending_orders
     SET consumed_at = NULL, last_error = $2, last_error_at = NOW()
     WHERE razorpay_order_id = $1`,
    [razorpayOrderId, String(err?.message || err)]
  ).catch(() => {});
}

// =========================================================================
// Plans (dgrp_plans)
// =========================================================================

async function findPlanById(id) {
  const res = await query(`SELECT * FROM dgrp_plans WHERE id = $1`, [String(id)]);
  return rowToPlan(res.rows[0]);
}

async function findPlanByAdvanceOrderId(razorpayOrderId) {
  const res = await query(`SELECT * FROM dgrp_plans WHERE advance_razorpay_order_id = $1`, [String(razorpayOrderId)]);
  return rowToPlan(res.rows[0]);
}

async function findPlanByCode(planCode) {
  if (!planCode) return null;
  const res = await query(`SELECT * FROM dgrp_plans WHERE plan_code = $1`, [String(planCode).trim()]);
  return rowToPlan(res.rows[0]);
}

async function insertPlan(doc) {
  const id = doc.id || doc._id || generatePlanId();
  const status = doc.financials?.status || 'active';
  const customerUserId = doc.customer?.user_id ? String(doc.customer.user_id) : null;
  const customerMobile = doc.customer?.mobile ? String(doc.customer.mobile) : null;
  const customerEmail = doc.customer?.email ? String(doc.customer.email).toLowerCase().trim() : null;

  try {
    const res = await query(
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
       RETURNING *`,
      [
        String(id),
        doc.plan_code,
        doc.advance_razorpay_order_id || null,
        doc.shopify_draft_order_id || null,
        doc.shopify_order_id || null,
        doc.shopify_order_name || null,
        customerUserId,
        customerMobile,
        customerEmail,
        status,
        Boolean(doc.is_defaulter),
        doc.admin_note || '',
        doc.terms_accepted !== false,
        doc.terms_accepted_at || null,
        JSON.stringify(doc.customer || {}),
        JSON.stringify(doc.shipping_address || {}),
        doc.billing_address ? JSON.stringify(doc.billing_address) : null,
        JSON.stringify(doc.product || {}),
        JSON.stringify(doc.financials || {}),
        JSON.stringify(doc.installments || []),
        JSON.stringify(doc.pre_closure || {}),
        JSON.stringify(doc.free_gift || {}),
        doc.cancellation ? JSON.stringify(doc.cancellation) : null,
        doc.shopify_sync ? JSON.stringify(doc.shopify_sync) : null,
        JSON.stringify(doc.dgrp_notifications || {}),
        JSON.stringify(doc.shopify_payment_sync_errors || []),
        doc.created_at || new Date(),
        doc.updated_at || new Date(),
      ]
    );
    return { inserted: true, plan: rowToPlan(res.rows[0]) };
  } catch (err) {
    if (err?.code === '23505') {
      if (doc.advance_razorpay_order_id) {
        const existing = await findPlanByAdvanceOrderId(doc.advance_razorpay_order_id);
        if (existing) return { inserted: false, plan: existing };
      }
      if (doc.plan_code) {
        const existingByCode = await findPlanByCode(doc.plan_code);
        if (existingByCode) return { inserted: false, plan: existingByCode };
      }
    }
    throw err;
  }
}

async function findPlansForCustomer(customer) {
  const conditions = [];
  const params = [];

  const cid = numericId(customer?.id);
  if (cid) {
    const idVariants = [String(customer.id), cid, `gid://shopify/Customer/${cid}`];
    params.push(idVariants);
    conditions.push(`customer_user_id = ANY($${params.length}::text[])`);
  }

  const legacyConds = [];
  const phone = last10(customer?.phone);
  if (phone.length === 10) {
    params.push([phone, `+91${phone}`, `91${phone}`]);
    legacyConds.push(`customer_mobile = ANY($${params.length}::text[])`);
  }
  const email = String(customer?.email || '').toLowerCase().trim();
  if (email) {
    params.push(email);
    legacyConds.push(`LOWER(customer_email) = $${params.length}`);
  }
  if (legacyConds.length) {
    conditions.push(`((customer_user_id IS NULL OR customer_user_id = '') AND (${legacyConds.join(' OR ')}))`);
  }
  if (!conditions.length) return [];

  const res = await query(
    `SELECT * FROM dgrp_plans WHERE ${conditions.join(' OR ')} ORDER BY created_at DESC`,
    params
  );
  return res.rows.map(rowToPlan);
}

async function findPlansByOrderRefs({ orderIds = [], orderNames = [], planCode = null, excludeCancelled = false }) {
  const conds = [];
  const params = [];
  const cleanIds = orderIds.filter(Boolean).map(String);
  const cleanNames = orderNames.filter(Boolean).map(String);
  if (cleanIds.length) {
    params.push(cleanIds);
    conds.push(`shopify_order_id = ANY($${params.length}::text[])`);
  }
  if (cleanNames.length) {
    params.push(cleanNames);
    conds.push(`shopify_order_name = ANY($${params.length}::text[])`);
  }
  if (planCode) {
    params.push(String(planCode));
    conds.push(`plan_code = $${params.length}`);
  }
  if (!conds.length) return [];

  const where = excludeCancelled
    ? `(${conds.join(' OR ')}) AND status <> 'cancelled'`
    : `(${conds.join(' OR ')})`;
  const res = await query(`SELECT * FROM dgrp_plans WHERE ${where} ORDER BY created_at DESC`, params);
  return res.rows.map(rowToPlan);
}

async function findActivePlansForReminders() {
  const res = await query(
    `SELECT * FROM dgrp_plans
     WHERE status = 'active'
       AND COALESCE((cancellation->>'is_cancelled')::boolean, FALSE) = FALSE
     ORDER BY created_at DESC`
  );
  return res.rows.map(rowToPlan);
}

async function claimNotificationMarker(planId, key, timestampIso = new Date().toISOString()) {
  const res = await query(
    `UPDATE dgrp_plans
     SET dgrp_notifications = jsonb_set(COALESCE(dgrp_notifications, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::text), TRUE),
         updated_at = NOW()
     WHERE id = $1 AND NOT (COALESCE(dgrp_notifications, '{}'::jsonb) ? $2)
     RETURNING id`,
    [String(planId), String(key), String(timestampIso)]
  );
  return res.rowCount === 1;
}

async function appendShopifyPaymentSyncError(planId, errorEntry) {
  await query(
    `UPDATE dgrp_plans
     SET shopify_payment_sync_errors = COALESCE(shopify_payment_sync_errors, '[]'::jsonb) || $2::jsonb,
         updated_at = NOW()
     WHERE id = $1`,
    [String(planId), JSON.stringify([errorEntry])]
  ).catch(() => {});
}

async function cancelPlanIfNotCancelled(planId, cancellation) {
  return withTransaction(async (client) => {
    const sel = await client.query(
      `SELECT * FROM dgrp_plans WHERE id = $1 AND status <> 'cancelled' FOR UPDATE`,
      [String(planId)]
    );
    if (sel.rowCount !== 1) return { modified: false, plan: null };

    const row = sel.rows[0];
    const installments = (Array.isArray(row.installments) ? row.installments : []).map((ins) =>
      ins.status === 'pending' ? { ...ins, status: 'cancelled' } : ins
    );
    const financials = { ...(row.financials || {}), status: 'cancelled' };
    const upd = await client.query(
      `UPDATE dgrp_plans
       SET status = 'cancelled',
           financials = $2::jsonb,
           cancellation = $3::jsonb,
           installments = $4::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [String(planId), JSON.stringify(financials), JSON.stringify(cancellation), JSON.stringify(installments)]
    );
    return { modified: true, plan: rowToPlan(upd.rows[0]) };
  });
}

async function updatePlanStatusAtomically(planId, { status, allowedFrom, note, buildCancellation }) {
  return withTransaction(async (client) => {
    const sel = await client.query(`SELECT * FROM dgrp_plans WHERE id = $1 FOR UPDATE`, [String(planId)]);
    if (sel.rowCount !== 1) return { ok: false, reason: 'not_found' };

    const plan = rowToPlan(sel.rows[0]);
    const currentStatus = plan.financials?.status || sel.rows[0].status || 'unknown';
    if (!allowedFrom.includes(currentStatus)) {
      return { ok: false, reason: 'invalid_state', from: currentStatus };
    }

    const now = new Date();
    const financials = { ...(plan.financials || {}), status };
    let installments = Array.isArray(plan.installments) ? [...plan.installments] : [];
    let cancellation = plan.cancellation || null;

    if (status === 'cancelled') {
      cancellation = buildCancellation(plan, now);
      installments = installments.map((ins) => (ins.status === 'pending' ? { ...ins, status: 'cancelled' } : ins));
    }

    const upd = await client.query(
      `UPDATE dgrp_plans
       SET status = $2,
           admin_note = $3,
           financials = $4::jsonb,
           installments = $5::jsonb,
           cancellation = $6::jsonb,
           updated_at = $7
       WHERE id = $1
       RETURNING *`,
      [
        String(planId),
        status,
        note || '',
        JSON.stringify(financials),
        JSON.stringify(installments),
        cancellation ? JSON.stringify(cancellation) : null,
        now,
      ]
    );
    return { ok: true, plan: rowToPlan(upd.rows[0]), cancellation };
  });
}

async function applyInstallmentPaymentAtomically(planId, installmentNumber, order, razorpayPaymentId) {
  return withTransaction(async (client) => {
    const sel = await client.query(
      `SELECT * FROM dgrp_plans WHERE id = $1 AND status = 'active' FOR UPDATE`,
      [String(planId)]
    );
    if (sel.rowCount !== 1) return { matched: false };

    const row = sel.rows[0];
    const installments = Array.isArray(row.installments) ? [...row.installments] : [];
    const idx = installments.findIndex(
      (i) => Number(i.installment_number) === Number(installmentNumber) && i.status === 'pending'
    );
    if (idx === -1) return { matched: false };

    const now = new Date();
    installments[idx] = {
      ...installments[idx],
      status: 'paid',
      paid_at: now,
      paid_amount: Number(order.amount),
      is_defaulter: Boolean(order.is_defaulter),
      default_rate_surcharge: Number(order.default_rate_surcharge || 0),
      applied_gold_rate: order.applied_gold_rate || null,
      razorpay_order_id: order.razorpay_order_id,
      razorpay_payment_id: razorpayPaymentId,
    };

    const monthly = installments.filter((i) => Number(i.installment_number) > 0);
    const allPaid = monthly.length > 0 && monthly.every((i) => i.status === 'paid');
    const prevTotalPaid = Number(row.financials?.total_paid || 0);
    const totalPaid = prevTotalPaid + Number(order.amount);
    const pending = monthly
      .filter((i) => i.status === 'pending')
      .reduce((sum, i) => sum + Number(i.amount || 0), 0);
    const newStatus = allPaid ? 'completed' : 'active';
    const isDefaulter = Boolean(row.is_defaulter) || Boolean(order.is_defaulter);

    const financials = {
      ...(row.financials || {}),
      total_paid: totalPaid,
      amount_pending: pending,
      status: newStatus,
    };

    const upd = await client.query(
      `UPDATE dgrp_plans
       SET status = $2,
           is_defaulter = $3,
           financials = $4::jsonb,
           installments = $5::jsonb,
           updated_at = $6
       WHERE id = $1
       RETURNING *`,
      [String(planId), newStatus, isDefaulter, JSON.stringify(financials), JSON.stringify(installments), now]
    );

    return {
      matched: true,
      completedNow: allPaid,
      plan: rowToPlan(upd.rows[0]),
      totalPaid,
      pending,
      newStatus,
      now,
    };
  });
}

async function applyPreclosePaymentAtomically(planId, order, razorpayPaymentId) {
  return withTransaction(async (client) => {
    const sel = await client.query(
      `SELECT * FROM dgrp_plans WHERE id = $1 AND status = 'active' FOR UPDATE`,
      [String(planId)]
    );
    if (sel.rowCount !== 1) return { matched: false };

    const row = sel.rows[0];
    const currentTotalPaid = Number(row.financials?.total_paid || 0);
    if (currentTotalPaid !== Number(order.total_paid_at_quote)) {
      return { matched: false };
    }

    const now = new Date();
    const installments = (Array.isArray(row.installments) ? row.installments : []).map((ins) =>
      ins.status === 'pending' ? { ...ins, status: 'pre_closed', paid_at: now } : ins
    );
    const newTotalPaid = Number(order.total_paid_at_quote) + Number(order.amount);
    const financials = {
      ...(row.financials || {}),
      total_paid: newTotalPaid,
      amount_pending: 0,
      status: 'pre_closed',
    };
    const preClosure = {
      is_preclosed: true,
      preclosed_at: now,
      closing_gold_rate: order.closing_gold_rate,
      applied_gold_rate: order.applied_gold_rate || order.closing_gold_rate,
      is_defaulter: Boolean(order.is_defaulter),
      default_rate_surcharge: Number(order.default_rate_surcharge || 0),
      gold_savings_applied: Number(order.gold_savings || 0),
      preclose_paid_amount: Number(order.amount),
      razorpay_order_id: order.razorpay_order_id,
      razorpay_payment_id: razorpayPaymentId,
    };
    const isDefaulter = Boolean(row.is_defaulter) || Boolean(order.is_defaulter);

    const upd = await client.query(
      `UPDATE dgrp_plans
       SET status = 'pre_closed',
           is_defaulter = $2,
           financials = $3::jsonb,
           installments = $4::jsonb,
           pre_closure = $5::jsonb,
           updated_at = $6
       WHERE id = $1
       RETURNING *`,
      [
        String(planId),
        isDefaulter,
        JSON.stringify(financials),
        JSON.stringify(installments),
        JSON.stringify(preClosure),
        now,
      ]
    );

    return { matched: true, plan: rowToPlan(upd.rows[0]), now };
  });
}

// =========================================================================
// Payment Orders — Installments & Pre-close (dgrp_payment_orders)
// =========================================================================

async function findOpenInstallmentOrder({ planId, installmentNumber, amount, sinceDate }) {
  const res = await query(
    `SELECT * FROM dgrp_payment_orders
     WHERE kind = 'installment'
       AND plan_id = $1
       AND installment_number = $2
       AND amount = $3
       AND consumed_at IS NULL
       AND created_at > $4
     ORDER BY created_at DESC
     LIMIT 1`,
    [String(planId), Number(installmentNumber), Number(amount), sinceDate]
  );
  return rowToPaymentOrder(res.rows[0]);
}

async function findOpenPrecloseOrder({ planId, amount, goldSavings, defaultRateSurcharge, totalPaidAtQuote, sinceDate }) {
  const res = await query(
    `SELECT * FROM dgrp_payment_orders
     WHERE kind = 'preclose'
       AND plan_id = $1
       AND amount = $2
       AND COALESCE(gold_savings, 0) = $3
       AND COALESCE(default_rate_surcharge, 0) = $4
       AND COALESCE(total_paid_at_quote, 0) = $5
       AND consumed_at IS NULL
       AND created_at > $6
     ORDER BY created_at DESC
     LIMIT 1`,
    [
      String(planId),
      Number(amount),
      Number(goldSavings || 0),
      Number(defaultRateSurcharge || 0),
      Number(totalPaidAtQuote || 0),
      sinceDate,
    ]
  );
  return rowToPaymentOrder(res.rows[0]);
}

async function insertPaymentOrder(doc) {
  await query(
    `INSERT INTO dgrp_payment_orders (
       razorpay_order_id, kind, plan_id, installment_number, base_amount,
       default_rate_surcharge, is_defaulter, applied_gold_rate, closing_gold_rate,
       gold_savings, total_paid_at_quote, amount, amount_subunits,
       customer_id, receipt, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      doc.razorpay_order_id,
      doc.kind,
      String(doc.plan_id),
      doc.installment_number ?? null,
      doc.base_amount ?? null,
      Number(doc.default_rate_surcharge || 0),
      Boolean(doc.is_defaulter),
      doc.applied_gold_rate ?? null,
      doc.closing_gold_rate ?? null,
      Number(doc.gold_savings || 0),
      doc.total_paid_at_quote ?? null,
      Number(doc.amount),
      Number(doc.amount_subunits),
      doc.customer_id || null,
      doc.receipt || null,
      doc.created_at || new Date(),
    ]
  );
}

async function findPaymentOrder(razorpayOrderId, kind) {
  const res = await query(
    `SELECT * FROM dgrp_payment_orders WHERE razorpay_order_id = $1 AND kind = $2`,
    [String(razorpayOrderId), String(kind)]
  );
  return rowToPaymentOrder(res.rows[0]);
}

async function claimPaymentOrder(razorpayOrderId, razorpayPaymentId, leaseCutoff) {
  const res = await query(
    `UPDATE dgrp_payment_orders
     SET consumed_at = NOW(), razorpay_payment_id = $2
     WHERE razorpay_order_id = $1 AND (consumed_at IS NULL OR consumed_at < $3)
     RETURNING razorpay_order_id`,
    [String(razorpayOrderId), razorpayPaymentId, leaseCutoff]
  );
  return res.rowCount === 1;
}

async function releasePaymentOrderClaim(razorpayOrderId, err) {
  await query(
    `UPDATE dgrp_payment_orders
     SET consumed_at = NULL, last_error = $2, last_error_at = NOW()
     WHERE razorpay_order_id = $1`,
    [String(razorpayOrderId), String(err?.message || err)]
  ).catch(() => {});
}

async function flagPaymentOrderForReview(razorpayOrderId, reason) {
  await query(
    `UPDATE dgrp_payment_orders
     SET needs_review = TRUE, review_reason = $2, flagged_at = NOW()
     WHERE razorpay_order_id = $1`,
    [String(razorpayOrderId), reason]
  ).catch(() => {});
}

// =========================================================================
// Admin Queries (dgrp_plans)
// =========================================================================

async function getAdminStats(isPlanDefaultedFn) {
  const [countsRes, nonCancelledRes, totalsRes] = await Promise.all([
    query(`
      SELECT
        COUNT(*)::int AS total_plans,
        COUNT(*) FILTER (WHERE status = 'active')::int AS active_plans,
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_plans,
        COUNT(*) FILTER (WHERE status = 'pre_closed')::int AS preclosed_plans,
        COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_plans,
        COUNT(*) FILTER (WHERE status = 'dispatched')::int AS dispatched_plans,
        COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered_plans
      FROM dgrp_plans
    `),
    query(`
      SELECT is_defaulter, installments
      FROM dgrp_plans
      WHERE status <> 'cancelled'
        AND COALESCE((cancellation->>'is_cancelled')::boolean, FALSE) = FALSE
    `),
    query(`
      SELECT
        COALESCE(SUM(NULLIF(financials->>'original_product_price', '')::numeric), 0) AS total_locked_value,
        COALESCE(SUM(NULLIF(financials->>'advance_amount', '')::numeric), 0) AS total_advance_collected,
        COALESCE(SUM(NULLIF(financials->>'total_paid', '')::numeric), 0) AS total_collected,
        COALESCE(SUM(NULLIF(financials->>'amount_pending', '')::numeric), 0) AS total_pending
      FROM dgrp_plans
      WHERE status <> 'cancelled'
    `),
  ]);

  const counts = countsRes.rows[0] || {};
  const totals = totalsRes.rows[0] || {};
  const defaulterPlans = nonCancelledRes.rows.filter((r) => isPlanDefaultedFn(r)).length;

  return {
    total_plans: Number(counts.total_plans || 0),
    active_plans: Number(counts.active_plans || 0),
    completed_plans: Number(counts.completed_plans || 0),
    preclosed_plans: Number(counts.preclosed_plans || 0),
    cancelled_plans: Number(counts.cancelled_plans || 0),
    dispatched_plans: Number(counts.dispatched_plans || 0),
    delivered_plans: Number(counts.delivered_plans || 0),
    defaulter_plans: defaulterPlans,
    total_locked_value: Number(totals.total_locked_value || 0),
    total_advance_collected: Number(totals.total_advance_collected || 0),
    total_collected: Number(totals.total_collected || 0),
    total_pending: Number(totals.total_pending || 0),
  };
}

async function listAdminPlans({ status, search, skip, limit, isDefaulterFilter }) {
  const where = [];
  const params = [];

  if (isDefaulterFilter) {
    where.push(`status <> 'cancelled'`);
    where.push(`COALESCE((cancellation->>'is_cancelled')::boolean, FALSE) = FALSE`);
  } else if (status && status !== 'all') {
    params.push(String(status));
    where.push(`status = $${params.length}`);
  }

  if (search && String(search).trim()) {
    const raw = String(search).trim().slice(0, 100);
    const cleanS = raw.replace(/^[#\s]+/, '');
    const likeVal = `%${raw.replace(/[%_\\]/g, '\\$&')}%`;
    params.push(likeVal);
    const pLike = `$${params.length}`;
    params.push(`#${cleanS}`);
    const pExactOrder = `$${params.length}`;
    where.push(`(
      plan_code ILIKE ${pLike} ESCAPE '\\' OR
      shopify_order_name ILIKE ${pLike} ESCAPE '\\' OR
      shopify_order_name = ${pExactOrder} OR
      COALESCE(customer_mobile, '') ILIKE ${pLike} ESCAPE '\\' OR
      COALESCE(customer_email, '') ILIKE ${pLike} ESCAPE '\\' OR
      COALESCE(customer->>'first_name', '') ILIKE ${pLike} ESCAPE '\\' OR
      COALESCE(customer->>'last_name', '') ILIKE ${pLike} ESCAPE '\\' OR
      COALESCE(product->>'title', '') ILIKE ${pLike} ESCAPE '\\'
    )`);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  if (isDefaulterFilter) {
    const res = await query(`SELECT * FROM dgrp_plans ${whereSql} ORDER BY created_at DESC`, params);
    return { rows: res.rows.map(rowToPlan), total: res.rowCount };
  }

  const countRes = await query(`SELECT COUNT(*)::int AS cnt FROM dgrp_plans ${whereSql}`, params);
  const total = Number(countRes.rows[0]?.cnt || 0);
  const pageParams = [...params, Number(limit), Number(skip)];
  const rowsRes = await query(
    `SELECT * FROM dgrp_plans ${whereSql} ORDER BY created_at DESC LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams
  );
  return { rows: rowsRes.rows.map(rowToPlan), total };
}

module.exports = {
  DGRP_TABLES,
  getPool,
  ensureDgrpSchema,
  isValidPlanId,
  getDgrpSettings,
  acquireReminderLease,
  markReminderLeaseRun,
  getReminderLease,
  upsertPendingOrder,
  findPendingOrder,
  flagPendingOrderForReview,
  claimPendingOrder,
  releasePendingOrderClaim,
  findPlanById,
  findPlanByAdvanceOrderId,
  findPlanByCode,
  insertPlan,
  findPlansForCustomer,
  findPlansByOrderRefs,
  findActivePlansForReminders,
  claimNotificationMarker,
  appendShopifyPaymentSyncError,
  cancelPlanIfNotCancelled,
  updatePlanStatusAtomically,
  applyInstallmentPaymentAtomically,
  applyPreclosePaymentAtomically,
  findOpenInstallmentOrder,
  findOpenPrecloseOrder,
  insertPaymentOrder,
  findPaymentOrder,
  claimPaymentOrder,
  releasePaymentOrderClaim,
  flagPaymentOrderForReview,
  getAdminStats,
  listAdminPlans,
};
