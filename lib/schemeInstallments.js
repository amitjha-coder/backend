/**
 * Vault of Dreams: paying one monthly installment from My Account → Schemes.
 *
 * Same rules as DGRP installments: everything that decides money (scheme, month, amount, owner)
 * is read on the server, never taken from the browser. OrnaVerse is the source of truth for
 * which months are paid; a payment becomes a SchemeReceipt there.
 *
 * No double payment for one month:
 *  - one Razorpay order per scheme month (the document _id), and an order can only be paid once;
 *  - a payment that was taken but not recorded yet is recorded instead of asking for another one;
 *  - Razorpay autopay must be off before a manual payment starts.
 */

const crypto = require('crypto');

const COLLECTION = 'scheme_installment_orders';
const IST_OFFSET_MS = 330 * 60 * 1000;
// Days after the due date before an unpaid installment counts as overdue (schemes only; DGRP has its own).
const GRACE_DAYS = 7;
const CLAIM_LEASE_MS = 2 * 60 * 1000;
// Razorpay keeps charging the customer in these subscription states.
const AUTOPAY_CHARGING = new Set(['authenticated', 'active', 'pending']);

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

class SchemePayError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Calendar day in India as YYYY-MM-DD. OrnaVerse dates without a zone are UTC. */
function istDay(value) {
  if (!value) return '';
  const raw = value instanceof Date ? value.toISOString() : String(value);
  const d = new Date(/(Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`);
  return Number.isNaN(d.getTime()) ? '' : new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const sortedMonths = (scheme) =>
  [...(scheme?.scheme_monthly_details || [])].sort((a, b) => istDay(a.due_date).localeCompare(istDay(b.due_date)));

/**
 * The installment to pay next (earliest unpaid month) and whether it can be paid today.
 * state: due | upcoming | complete | inactive | needs_help
 */
function nextInstallment(scheme, now = new Date()) {
  const months = sortedMonths(scheme);
  const index = months.findIndex((m) => !m.payment_made);
  if (index < 0) return { state: 'complete', month: null };
  const month = months[index];
  const base = { month, number: index + 1, amount: Number(month.month_amount || 0), due_day: istDay(month.due_date) };
  if (Number(scheme.scheme_status) !== 1) return { ...base, state: 'inactive' };
  // Receipts name the month by month_id only. If two months share one (schemes started on the
  // 29th-31st used to skip February), OrnaVerse cannot tell which of them was paid.
  const ambiguous = months.filter((m) => String(m.month_id) === String(month.month_id)).length > 1;
  if (ambiguous || !(base.amount > 0) || !base.due_day) return { ...base, state: 'needs_help' };
  const graceEndDay = addDays(base.due_day, GRACE_DAYS);
  return {
    ...base,
    grace_end_day: graceEndDay,
    overdue: istDay(now) > graceEndDay,
    state: base.due_day <= istDay(now) ? 'due' : 'upcoming',
  };
}

function buildReceiptPayload(scheme, doc, now = new Date()) {
  const amount = Number(doc.amount);
  return {
    Entity: {
      document_no: 123, // placeholders: OrnaVerse assigns its own number
      document_date: now.toISOString(),
      document_id: 99,
      mobile: last10(scheme.mobile),
      party_id: String(scheme.party_id),
      party_name: scheme.party_name || '',
      email: scheme.email || '',
      phone_code: '91',
      pan_no: null,
      address: scheme.address || '',
      scheme_enrollment_id: String(scheme.scheme_enrollment_id),
      month_ids: [String(doc.month_id)],
      amount,
      gold_rate: 0,
      weight: 0,
      scheme_receipt_details: [{
        mode_id: 4, // ONLINE
        card_type: null,
        amount,
        cheque_no: null,
        cheque_date: null,
        ref_no: doc.payment_id,
        ledger_id: 154,
        bank_pos: 5,
        code: doc.payment_id,
        mode_name: 'ONLINE',
        mode_type: 2, // DIGITAL
      }],
      currency_id: '103',
      exchange_rate: 1,
      ledger_id: 154,
      company_id: 1,
      scheme_type: '1',
      scheme_unique_code: scheme.scheme_unique_code || scheme.document_no || '',
    },
  };
}

/** Razorpay REST client. Network failures and 5xx are retried; 4xx answers are returned. */
function createRazorpayClient({ keyId, keySecret, fetchImpl = fetch, retries = 3 }) {
  return async function razorpay(method, path, body) {
    if (!keyId || !keySecret) throw new SchemePayError(500, 'Payments are not configured right now.');
    let lastErr;
    for (let i = 0; i < retries; i++) {
      try {
        const res = await fetchImpl(`https://api.razorpay.com/v1${path}`, {
          method,
          headers: {
            Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(12000),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status >= 500) throw new Error(`Razorpay HTTP ${res.status}`);
        return { ok: res.ok, status: res.status, data };
      } catch (err) {
        lastErr = err;
      }
    }
    const err = new SchemePayError(503, 'We could not reach the payment service. Please try again in a moment.');
    err.cause = lastErr;
    throw err;
  };
}

function createSchemeInstallments({ getCollection, now: clock = () => new Date(), ornaverse, razorpay, keyId, keySecret, findMobileBySubscription, log = console }) {
  const mode = String(keyId || '').startsWith('rzp_live_') ? 'live' : 'test';
  const docId = (scheme, month) => `${mode}:${scheme.scheme_enrollment_id}:${month.scheme_monthly_details_id}`;

  async function listSchemes(mobile) {
    const data = await ornaverse('/Services/POS/SchemeEnrollment/List', 'POST', { mobile });
    // Never rely on the remote filter alone for ownership.
    return (data?.Entities || []).filter((s) => last10(s.mobile) === mobile);
  }

  async function loadOwnedScheme(customer, enrollmentId) {
    const mobile = last10(customer?.phone);
    if (mobile.length !== 10) throw new SchemePayError(403, 'Please add your mobile number in My Profile to pay installments.');
    const scheme = (await listSchemes(mobile)).find((s) => String(s.scheme_enrollment_id) === String(enrollmentId));
    if (!scheme) throw new SchemePayError(404, 'Scheme not found');
    return scheme;
  }

  async function manualRecordedCount(enrollmentId) {
    return getCollection().countDocuments({
      enrollment_id: String(enrollmentId),
      mode,
      status: 'recorded',
      source: { $ne: 'autopay' },
    });
  }

  async function unrecordedAutopayCount(scheme, sub) {
    const paidMonths = sortedMonths(scheme).filter((m) => m.payment_made).length;
    const manual = await manualRecordedCount(scheme.scheme_enrollment_id);
    return Math.max(0, Number(sub?.paid_count || 0) + manual - paidMonths);
  }

  /** Razorpay autopay for this scheme: { active, unrecorded, subscription }. Fails closed. */
  async function autopayState(scheme, existingSub = null) {
    const id = String(scheme.subscription_id || '').trim();
    if (!id) return { active: false, unrecorded: false, subscription: null };
    let sub = existingSub;
    if (!sub) {
      const res = await razorpay('GET', `/subscriptions/${encodeURIComponent(id)}`);
      if (!res.ok) {
        throw new SchemePayError(409, 'We could not confirm the autopay status of this scheme, so online payment is paused for it. Please contact us.', 'autopay_unknown');
      }
      sub = res.data;
    }
    const unrecordedCount = await unrecordedAutopayCount(scheme, sub);
    return {
      active: AUTOPAY_CHARGING.has(sub.status),
      // Autopay took more payments than OrnaVerse shows: the "unpaid" month is already paid for.
      unrecorded: unrecordedCount > 0,
      unrecordedCount,
      subscription: sub,
    };
  }

  async function turnOffAutopay(scheme) {
    const id = encodeURIComponent(scheme.subscription_id);
    const res = await razorpay('POST', `/subscriptions/${id}/cancel`, { cancel_at_cycle_end: 0 });
    // A retried cancel answers 4xx once it is cancelled, so the state decides, not the answer.
    const after = res.ok && res.data.status === 'cancelled' ? { active: false } : await autopayState(scheme);
    if (after.active) {
      throw new SchemePayError(503, 'We could not turn off autopay, so no payment was started. Please try again.', 'autopay_on');
    }
    // It may have charged just before it was cancelled.
    const check = await autopayState(scheme);
    if (check.unrecorded) throw unrecordedError();
  }

  const unrecordedError = () => new SchemePayError(
    409, 'Autopay has already collected this installment and we are updating it. You do not need to pay again.', 'autopay_unrecorded');

  /** Captured payment of an order, capturing it when the bank only authorised it. null = not paid. */
  async function paidPayment(orderId, amountSubunits) {
    const res = await razorpay('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
    if (!res.ok) throw new SchemePayError(503, 'We could not check the payment. Please try again in a moment.');
    const items = (res.data.items || []).filter((p) => Number(p.amount) === amountSubunits && p.currency === 'INR');
    const captured = items.find((p) => p.status === 'captured');
    if (captured) return captured;
    const authorized = items.find((p) => p.status === 'authorized');
    if (!authorized) return null;
    const cap = await razorpay('POST', `/payments/${encodeURIComponent(authorized.id)}/capture`, { amount: amountSubunits, currency: 'INR' });
    if (cap.ok && cap.data.status === 'captured') return cap.data;
    const again = await razorpay('GET', `/payments/${encodeURIComponent(authorized.id)}`);
    if (again.ok && again.data.status === 'captured') return again.data;
    throw new SchemePayError(503, 'Your payment is still being confirmed. Please check again in a few minutes.');
  }

  /**
   * Puts a paid order into OrnaVerse exactly once. Returns the status:
   * recorded | processing | needs_review
   */
  async function record(doc, paymentId, scheme) {
    const col = getCollection();
    if (doc.status === 'recorded' || doc.status === 'needs_review') return doc.status;
    const now = new Date();
    const claimed = await col.findOneAndUpdate(
      {
        _id: doc._id,
        $or: [
          { status: { $in: ['created', 'paid'] } },
          { status: 'recording', claimed_at: { $lt: new Date(now.getTime() - CLAIM_LEASE_MS) } },
        ],
      },
      { $set: { status: 'recording', payment_id: paymentId, claimed_at: now, updated_at: now } },
      { returnDocument: 'after', includeResultMetadata: false }
    );
    if (!claimed) {
      const current = await col.findOne({ _id: doc._id });
      return ['recorded', 'needs_review'].includes(current?.status) ? current.status : 'processing';
    }

    const finish = async (status, extra = {}) => {
      await col.updateOne({ _id: doc._id }, { $set: { status, updated_at: new Date(), ...extra } });
      return status;
    };
    const month = sortedMonths(scheme).find((m) => String(m.scheme_monthly_details_id) === String(doc.month_detail_id));
    // An earlier attempt may have created the receipt although its answer never arrived.
    if (month?.payment_made) {
      return claimed.receipt_attempted_at
        ? finish('recorded', { recorded_at: new Date() })
        : finish('needs_review', { review_reason: 'Month was already paid in OrnaVerse when this payment arrived' });
    }
    if (!month) return finish('needs_review', { review_reason: 'Month no longer exists in OrnaVerse' });
    if (claimed.receipt_attempted_at) {
      // Outcome of the first attempt is unknown and the month is still open: a second receipt
      // could double-credit the customer, so a person has to look at it.
      return finish('needs_review', { review_reason: 'Receipt attempt had no clear result' });
    }

    await col.updateOne({ _id: doc._id }, { $set: { receipt_attempted_at: new Date() } });
    try {
      const res = await ornaverse('/Services/POS/SchemeReceipt/Create', 'POST', buildReceiptPayload(scheme, claimed));
      if (!res?.EntityId) throw Object.assign(new Error('OrnaVerse returned no receipt id'), { status: 422 });
      return finish('recorded', { receipt_entity_id: String(res.EntityId), recorded_at: new Date() });
    } catch (err) {
      log.error({ err, order: doc.order_id }, '[Schemes] OrnaVerse receipt failed');
      const message = String(err?.message || err).slice(0, 300);
      // 4xx: OrnaVerse refused it, nothing was created, so it is safe to try again later.
      if (err?.status >= 400 && err.status < 500) {
        await col.updateOne({ _id: doc._id }, { $unset: { receipt_attempted_at: '' } });
        return finish('paid', { receipt_error: message }).then(() => 'processing');
      }
      // Timeout / 5xx: unknown. The next visit checks OrnaVerse before anything else.
      await finish('paid', { receipt_error: message });
      return 'processing';
    }
  }

  /** Records a payment that was taken for this month but never confirmed (closed tab, crash, autopay retry). */
  async function settle(scheme, month) {
    const doc = await getCollection().findOne({ _id: docId(scheme, month) });
    if (!doc) return { doc: null, status: null };
    if (doc.status === 'recorded' || doc.status === 'needs_review') return { doc, status: doc.status };
    if (doc.source === 'autopay' && doc.payment_id) {
      return { doc, status: await record(doc, doc.payment_id, scheme) };
    }
    const payment = await paidPayment(doc.order_id, doc.amount_subunits);
    return { doc, status: payment ? await record(doc, payment.id, scheme) : null };
  }

  /**
   * Creates OrnaVerse receipts for Razorpay autopay renewals (month 2+) that have been
   * collected by Razorpay but are not yet marked paid in OrnaVerse.
   * Safe to call from both the subscription.charged webhook and customer status checks.
   */
  async function syncAutopay(scheme, sub, { hintPayment = null } = {}) {
    const subId = String(scheme?.subscription_id || '').trim();
    if (!subId || !sub || Number(scheme.scheme_status) !== 1) return { recorded: 0, status: null, unrecorded: 0 };
    if (Number(sub.paid_count || 0) <= 1) return { recorded: 0, status: null, unrecorded: 0 };

    const unrecordedCount = await unrecordedAutopayCount(scheme, sub);
    if (unrecordedCount <= 0) return { recorded: 0, status: null, unrecorded: 0 };

    let paidInvoices = [];
    try {
      const invRes = await razorpay('GET', `/invoices?subscription_id=${encodeURIComponent(subId)}&count=100`);
      if (!invRes.ok) return { recorded: 0, status: null, unrecorded: unrecordedCount };
      paidInvoices = (invRes.data?.items || [])
        .filter((inv) => inv.status === 'paid' && inv.payment_id && inv.currency === 'INR')
        .sort((a, b) => Number(a.paid_at || a.created_at || 0) - Number(b.paid_at || b.created_at || 0));
    } catch (err) {
      log.error({ err, subscription_id: subId }, '[Schemes] Failed to list Razorpay invoices for autopay sync');
      return { recorded: 0, status: null, unrecorded: unrecordedCount };
    }

    // A webhook can arrive a moment before Razorpay's invoice list reflects the new charge.
    if (
      hintPayment?.id &&
      hintPayment.status === 'captured' &&
      hintPayment.currency === 'INR' &&
      !paidInvoices.some((inv) => inv.payment_id === hintPayment.id)
    ) {
      paidInvoices.push({
        id: hintPayment.invoice_id || null,
        order_id: hintPayment.order_id || null,
        payment_id: hintPayment.id,
        amount_paid: hintPayment.amount,
        currency: hintPayment.currency,
        paid_at: hintPayment.created_at || Math.floor(Date.now() / 1000),
        status: 'paid',
      });
    }

    // Invoice 0 is the enrollment payment (month 1). Only recurring renewals (index 1+) are recorded here.
    const renewalInvoices = paidInvoices.slice(1);
    if (renewalInvoices.length < unrecordedCount) {
      return { recorded: 0, status: null, unrecorded: unrecordedCount };
    }

    const candidates = renewalInvoices.slice(-unrecordedCount);
    const col = getCollection();
    const mobile = last10(scheme.mobile);
    let currentScheme = scheme;
    let recorded = 0;
    let lastStatus = null;

    for (const inv of candidates) {
      const months = sortedMonths(currentScheme);
      const monthIndex = months.findIndex((m) => !m.payment_made);
      if (monthIndex < 0) break;
      const month = months[monthIndex];

      // Same month_id ambiguity guard as manual payments: never guess which month was paid.
      const ambiguous = months.filter((m) => String(m.month_id) === String(month.month_id)).length > 1;
      const expectedAmount = Number(month.month_amount || 0);
      const expectedSubunits = Math.round(expectedAmount * 100);
      const paidSubunits = Number(inv.amount_paid ?? inv.amount ?? 0);
      if (ambiguous || !(expectedAmount > 0) || paidSubunits !== expectedSubunits) {
        log.error(
          { subscription_id: subId, payment_id: inv.payment_id, expectedSubunits, paidSubunits, ambiguous },
          '[Schemes] Skipping autopay receipt: month or amount check failed'
        );
        break;
      }

      const existingByPayment = await col.findOne({ mode, payment_id: inv.payment_id });
      let doc = existingByPayment;
      if (doc) {
        if (doc.status === 'recorded') continue;
        if (doc.status === 'needs_review') {
          lastStatus = 'needs_review';
          break;
        }
      } else {
        const now = new Date();
        const fresh = {
          _id: docId(currentScheme, month),
          mode,
          source: 'autopay',
          subscription_id: subId,
          invoice_id: inv.id || null,
          order_id: inv.order_id || inv.id || inv.payment_id,
          payment_id: inv.payment_id,
          enrollment_id: String(currentScheme.scheme_enrollment_id),
          month_detail_id: String(month.scheme_monthly_details_id),
          month_id: month.month_id,
          installment_number: monthIndex + 1,
          amount: expectedAmount,
          amount_subunits: expectedSubunits,
          status: 'paid',
          created_at: now,
          updated_at: now,
        };
        try {
          await col.insertOne(fresh);
          doc = fresh;
        } catch (err) {
          if (err?.code !== 11000) throw err;
          const existing = await col.findOne({ _id: fresh._id });
          if (!existing) break;
          if (existing.source === 'autopay' && existing.payment_id === inv.payment_id) {
            doc = existing;
          } else {
            lastStatus = existing.status === 'needs_review' ? 'needs_review' : 'processing';
            break;
          }
        }
      }

      const resStatus = await record(doc, inv.payment_id, currentScheme);
      lastStatus = resStatus;
      if (resStatus !== 'recorded') break;

      recorded += 1;
      // Refresh scheme from OrnaVerse if more autopay invoices remain in this batch.
      if (recorded < candidates.length && mobile.length === 10) {
        const refreshed = (await listSchemes(mobile)).find(
          (s) => String(s.scheme_enrollment_id) === String(currentScheme.scheme_enrollment_id)
        );
        if (!refreshed) break;
        currentScheme = refreshed;
      }
    }

    return { recorded, status: lastStatus, unrecorded: Math.max(0, unrecordedCount - recorded) };
  }

  /**
   * Handles Razorpay's `subscription.charged` webhook: verifies the subscription and payment
   * directly with Razorpay, locates the scheme in OrnaVerse, and records the receipt once.
   */
  async function handleSubscriptionCharged({ subscription, payment } = {}) {
    const subId = String(subscription?.id || '').trim();
    const paymentId = String(payment?.id || '').trim();
    if (!subId || !paymentId) return { status: 'ignored', reason: 'missing_ids' };

    const subRes = await razorpay('GET', `/subscriptions/${encodeURIComponent(subId)}`);
    if (!subRes.ok || !subRes.data?.id) {
      throw new SchemePayError(503, 'Could not fetch subscription from Razorpay');
    }
    const liveSub = subRes.data;
    // Month 1 is created and receipted by the enrollment flow; never race with it.
    if (Number(liveSub.paid_count || 0) <= 1) {
      return { status: 'skipped_initial', subscription_id: subId };
    }

    const payRes = await razorpay('GET', `/payments/${encodeURIComponent(paymentId)}`);
    if (!payRes.ok || !payRes.data?.id) {
      throw new SchemePayError(503, 'Could not fetch payment from Razorpay');
    }
    const livePayment = payRes.data;
    if (livePayment.status !== 'captured' || livePayment.currency !== 'INR') {
      return { status: 'ignored', reason: 'payment_not_captured', payment_status: livePayment.status };
    }

    const existing = await getCollection().findOne({ mode, payment_id: paymentId });
    if (existing?.status === 'recorded') return { status: 'already_recorded', payment_id: paymentId };
    if (existing?.status === 'needs_review') return { status: 'needs_review', payment_id: paymentId };

    let mobile = last10(liveSub.notes?.customer_mobile || subscription?.notes?.customer_mobile);
    if (mobile.length !== 10 && findMobileBySubscription) {
      mobile = last10(await findMobileBySubscription(subId));
    }
    if (mobile.length !== 10) {
      mobile = last10(livePayment.contact || payment?.contact);
    }
    if (mobile.length !== 10) {
      log.error({ subscription_id: subId, payment_id: paymentId }, '[Schemes] Autopay webhook: could not determine customer mobile');
      return { status: 'ignored', reason: 'mobile_not_found' };
    }

    const scheme = (await listSchemes(mobile)).find((s) => String(s.subscription_id || '').trim() === subId);
    if (!scheme) {
      return { status: 'ignored', reason: 'scheme_not_found' };
    }

    const synced = await syncAutopay(scheme, liveSub, { hintPayment: livePayment });
    if (synced.recorded > 0 && (!synced.status || synced.status === 'recorded')) {
      return { status: 'recorded', recorded: synced.recorded, subscription_id: subId, payment_id: paymentId };
    }
    if (synced.status === 'processing') {
      return { status: 'processing', recorded: synced.recorded, subscription_id: subId, payment_id: paymentId };
    }
    if (synced.status === 'needs_review') {
      return { status: 'needs_review', recorded: synced.recorded, subscription_id: subId, payment_id: paymentId };
    }
    if (synced.unrecorded === 0) {
      return { status: 'already_recorded', recorded: 0, subscription_id: subId, payment_id: paymentId };
    }
    return { status: 'needs_review', recorded: synced.recorded, subscription_id: subId, payment_id: paymentId };
  }

  async function status(customer, enrollmentId) {
    let scheme = await loadOwnedScheme(customer, enrollmentId);
    let next = nextInstallment(scheme, clock());
    let payment = null;
    let autopay = { active: false, unrecorded: false, subscription: null };
    let message = '';
    if (next.month && next.state !== 'inactive') {
      payment = (await settle(scheme, next.month)).status;
      if (payment === 'recorded') {
        scheme = await loadOwnedScheme(customer, enrollmentId);
        next = nextInstallment(scheme, clock());
        payment = null;
      }
      try {
        autopay = await autopayState(scheme);
        if (!payment && autopay.unrecorded && next.month && next.state !== 'inactive') {
          const synced = await syncAutopay(scheme, autopay.subscription);
          if (synced.recorded > 0) {
            scheme = await loadOwnedScheme(customer, enrollmentId);
            next = nextInstallment(scheme, clock());
            autopay = await autopayState(scheme, autopay.subscription);
          }
          if (synced.status && synced.status !== 'recorded') {
            payment = synced.status;
          }
        }
      } catch (err) {
        if (err.code !== 'autopay_unknown') throw err;
        message = err.message;
      }
      if (payment) message = 'We have received your payment and are updating your scheme. You do not need to pay again.';
      else if (autopay.unrecorded) message = unrecordedError().message;
      else if (next.state === 'needs_help') message = 'The dates of this scheme need a correction before this installment can be paid online. Please contact us.';
    }
    return {
      scheme,
      state: next.state,
      month_detail_id: next.month?.scheme_monthly_details_id ?? null,
      installment_number: next.number ?? null,
      amount: next.amount ?? null,
      due_day: next.due_day || null,
      grace_end_day: next.grace_end_day || null,
      overdue: Boolean(next.overdue),
      autopay_active: autopay.active,
      can_pay: next.state === 'due' && !message,
      message,
    };
  }

  async function createOrder(customer, { enrollment_id: enrollmentId, turn_off_autopay: turnOff } = {}) {
    if (!enrollmentId) throw new SchemePayError(400, 'enrollment_id is required');
    const scheme = await loadOwnedScheme(customer, enrollmentId);
    const next = nextInstallment(scheme, clock());
    if (next.state === 'complete') throw new SchemePayError(409, 'All installments of this scheme are paid.');
    if (next.state === 'inactive') throw new SchemePayError(409, 'This scheme is not active, so installments cannot be paid.');
    if (next.state === 'needs_help') throw new SchemePayError(409, 'This installment cannot be paid online yet. Please contact us.');
    if (next.state === 'upcoming') throw new SchemePayError(409, 'This installment can be paid from its due date.', 'not_due');

    const col = getCollection();
    const settled = await settle(scheme, next.month);
    if (settled.status) return { already_paid: true, status: settled.status };

    const autopay = await autopayState(scheme);
    if (autopay.unrecorded) {
      const synced = await syncAutopay(scheme, autopay.subscription);
      if (synced.recorded > 0) return { already_paid: true, status: 'recorded' };
      throw unrecordedError();
    }
    if (autopay.active) {
      if (turnOff !== true) throw new SchemePayError(409, 'Autopay is on for this scheme. Turn it off to pay this installment yourself.', 'autopay_on');
      await turnOffAutopay(scheme);
    }

    const amountSubunits = Math.round(next.amount * 100);
    const _id = docId(scheme, next.month);
    let doc = settled.doc;
    if (doc && doc.amount_subunits !== amountSubunits) {
      // An open order for the old amount could still be paid; never leave two open.
      throw new SchemePayError(409, 'The amount of this installment has changed. Please contact us to pay it.');
    }
    if (!doc) {
      const res = await razorpay('POST', '/orders', {
        amount: amountSubunits,
        currency: 'INR',
        receipt: `vod_${scheme.scheme_enrollment_id}_${next.month.scheme_monthly_details_id}`.slice(0, 40),
        notes: {
          type: 'scheme_installment',
          scheme_enrollment_id: String(scheme.scheme_enrollment_id),
          scheme_code: scheme.scheme_unique_code || scheme.document_no || '',
          installment_number: String(next.number),
        },
      });
      if (!res.ok || !res.data.id) throw new SchemePayError(502, res.data?.error?.description || 'Failed to create payment order');
      const now = new Date();
      doc = {
        _id,
        mode,
        order_id: res.data.id,
        enrollment_id: String(scheme.scheme_enrollment_id),
        month_detail_id: String(next.month.scheme_monthly_details_id),
        month_id: next.month.month_id,
        installment_number: next.number,
        amount: next.amount,
        amount_subunits: amountSubunits,
        customer_id: customer.id,
        status: 'created',
        created_at: now,
        updated_at: now,
      };
      try {
        await col.insertOne(doc);
      } catch (err) {
        if (err?.code !== 11000) throw err;
        doc = await col.findOne({ _id }); // double click: both clicks share the first order
      }
    }
    return {
      key: keyId,
      order_id: doc.order_id,
      amount: doc.amount_subunits,
      currency: 'INR',
      installment_number: doc.installment_number,
      scheme_code: scheme.scheme_unique_code || scheme.document_no || '',
    };
  }

  function signatureValid(orderId, paymentId, signature) {
    if (!keySecret || !orderId || !paymentId || !signature) return false;
    const expected = Buffer.from(crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex'));
    const given = Buffer.from(String(signature));
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  }

  async function verify(customer, { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = {}) {
    if (!signatureValid(orderId, paymentId, signature)) throw new SchemePayError(400, 'Invalid payment signature');
    const doc = await getCollection().findOne({ order_id: String(orderId), mode });
    if (!doc) throw new SchemePayError(400, 'Payment order not found');
    const scheme = await loadOwnedScheme(customer, doc.enrollment_id);
    const payment = await paidPayment(doc.order_id, doc.amount_subunits);
    if (!payment) throw new SchemePayError(409, 'Your payment is still being confirmed. Please check again in a few minutes.');
    return { success: true, status: await record(doc, payment.id, scheme) };
  }

  return { status, createOrder, verify, syncAutopay, handleSubscriptionCharged };
}

module.exports = { createSchemeInstallments, createRazorpayClient, nextInstallment, buildReceiptPayload, istDay, GRACE_DAYS, SchemePayError, COLLECTION };
