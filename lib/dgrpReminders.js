/**
 * Lock & Key (DGRP) date-driven notifications (PRD v2.0 notification matrix, rows 2-4 and 6-9).
 *
 * Once a day (lib/dgrpReminderScheduler.js) every active plan is checked and, when due, one of
 * these events goes to WebEngage through lib/dgrpEvents.js -> the dgrp-events Cloud Run function:
 *
 *   payment_reminder  7, 3 and 1 day(s) before the next installment's due date     (days_to_due)
 *   payment_missed    1 and 3 day(s) after the due date, only while still inside grace (days_overdue)
 *   default_warning   on the last day a payment keeps the locked rate
 *   default_applied   the day after that (sent once per plan)
 *
 * Default deadline (PRD BR-7 + 10-day grace period):
 *   deadline = the later of (next scheduled due date, last payment + 31 days) + DGRP_GRACE_DAYS
 * Taking the later date means a customer who follows the schedule shown to them, or pays early,
 * is never defaulted before their next due date. DGRP_GRACE_DAYS defaults to 10 days so customers
 * get a 10-day grace window after the installment due date before default applies.
 *
 * Exact-day rules (not "on or after"), so plans that went quiet long ago are not all messaged on
 * the first run. default_applied allows a 3-day window so a missed scheduler day still sends it.
 *
 * Every send is claimed first with a marker on the plan (dgrp_notifications.<key>), so a re-run,
 * a restart or a second worker never sends the same reminder twice.
 */

const { sendDgrpEvent } = require('./dgrpEvents');

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const REMINDER_DAYS = [7, 3, 1];
const MISSED_DAYS = [1, 3];
const DEFAULT_RULE_DAYS = 31;
const DEFAULT_APPLIED_WINDOW = 3; // send the day after the deadline, or up to 2 days later after a missed run

const DEFAULT_GRACE_DAYS = 10;

const graceDays = () => {
  if (process.env.DGRP_GRACE_DAYS === undefined || process.env.DGRP_GRACE_DAYS === '') {
    return DEFAULT_GRACE_DAYS;
  }
  const g = Number.parseInt(process.env.DGRP_GRACE_DAYS, 10);
  return Number.isFinite(g) && g >= 0 ? g : DEFAULT_GRACE_DAYS;
};

/** Calendar day in IST as a UTC midnight timestamp, so day differences ignore the time of day. */
function istDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const [y, m, day] = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).split('-').map(Number);
  return Date.UTC(y, m - 1, day);
}

/** Whole IST calendar days from `from` to `to` (positive when `to` is later). */
function dayDiff(from, to) {
  const a = istDay(from);
  const b = istDay(to);
  return a === null || b === null ? null : Math.round((b - a) / DAY_MS);
}

const dayKey = (value) => new Date(istDay(value)).toISOString().slice(0, 10);

function isActivePlan(plan) {
  return plan?.financials?.status === 'active' && !plan?.cancellation?.is_cancelled;
}

/**
 * Pure rules: which notifications are due for one plan on `now`.
 * Returns [{ key, event, extra }]; `key` is unique per plan and reminder.
 */
function dueReminders(plan, now = new Date()) {
  if (!isActivePlan(plan)) return [];
  const installments = Array.isArray(plan.installments) ? plan.installments : [];
  const pending = installments
    .filter((ins) => Number(ins.installment_number) > 0 && ins.status === 'pending')
    .sort((a, b) => Number(a.installment_number) - Number(b.installment_number));
  if (pending.length === 0) return [];

  const next = pending[0];
  const n = Number(next.installment_number);
  const insExtra = {
    installment_number: n,
    installment_label: next.label || '',
    next_due_amount: next.amount,
    next_due_date: next.due_date ? new Date(next.due_date).toISOString() : null,
  };
  const today = istDay(now);
  const dueDay = next.due_date ? istDay(next.due_date) : null;
  const alreadyDefaulted = Boolean(plan.dgrp_notifications && plan.dgrp_notifications.default_applied);

  // Last day a payment keeps the locked rate (see header): later of due date and last payment + 31.
  const paidTimes = installments
    .filter((ins) => ins.status === 'paid' && ins.paid_at)
    .map((ins) => new Date(ins.paid_at).getTime())
    .filter((t) => !Number.isNaN(t));
  const lastPaymentAt = paidTimes.length ? new Date(Math.max(...paidTimes)) : plan.created_at ? new Date(plan.created_at) : null;
  const ruleDay = lastPaymentAt ? istDay(lastPaymentAt) + DEFAULT_RULE_DAYS * DAY_MS : null;
  const candidates = [dueDay, ruleDay].filter((d) => d !== null);
  const deadline = candidates.length ? Math.max(...candidates) + graceDays() * DAY_MS : null;
  const daysToDeadline = deadline === null ? null : Math.round((deadline - today) / DAY_MS);
  // default_date = end of the deadline day in IST (23:59:59): the last moment a payment keeps the
  // locked rate. (`deadline` is the IST calendar day held as a UTC-midnight timestamp.)
  const deadlineIso = deadline === null ? null : new Date(deadline + DAY_MS - IST_OFFSET_MS - 1000).toISOString();

  // Rows 8-9 take precedence: on those days the customer gets one clear message, not two.
  if (!alreadyDefaulted && daysToDeadline !== null) {
    if (daysToDeadline < 0 && daysToDeadline > -1 - DEFAULT_APPLIED_WINDOW) {
      return [{ key: 'default_applied', event: 'default_applied', extra: { ...insExtra, default_date: deadlineIso } }];
    }
    if (daysToDeadline === 0) {
      return [{
        key: `default_warning_${n}_${dayKey(deadline)}`,
        event: 'default_warning',
        extra: { ...insExtra, grace_days: graceDays(), default_date: deadlineIso },
      }];
    }
  }

  // Rows 2-4 and 6-7: around the next installment's due date
  const daysToDue = dueDay === null ? null : Math.round((dueDay - today) / DAY_MS);
  if (daysToDue !== null && REMINDER_DAYS.includes(daysToDue)) {
    return [{ key: `reminder_${n}_T-${daysToDue}`, event: 'payment_reminder', extra: { ...insExtra, days_to_due: daysToDue } }];
  }
  if (daysToDue !== null && MISSED_DAYS.includes(-daysToDue) && !alreadyDefaulted && daysToDeadline > 0) {
    return [{
      key: `missed_${n}_T+${-daysToDue}`,
      event: 'payment_missed',
      extra: { ...insExtra, days_overdue: -daysToDue, grace_days: daysToDeadline, default_date: deadlineIso },
    }];
  }
  return [];
}

/**
 * Scan active plans and send what is due. With dryRun, nothing is claimed or sent and
 * the result lists what would go out (no customer contact details).
 */
async function runDgrpReminders(db, { dryRun = false, now = new Date() } = {}) {
  const plans = await db
    .collection('dgrp_plans')
    .find({ 'financials.status': 'active', 'cancellation.is_cancelled': { $ne: true } })
    .toArray();

  const due = [];
  let sent = 0;
  for (const plan of plans) {
    for (const r of dueReminders(plan, now)) {
      if (plan.dgrp_notifications && plan.dgrp_notifications[r.key]) continue;
      due.push({ plan_code: plan.plan_code, event: r.event, key: r.key });
      if (dryRun) continue;

      // Claim first: only the worker whose update succeeds sends this reminder.
      const marker = `dgrp_notifications.${r.key}`;
      const claim = await db.collection('dgrp_plans').updateOne(
        { _id: plan._id, [marker]: { $exists: false } },
        { $set: { [marker]: new Date() } }
      );
      if (claim.modifiedCount !== 1) continue;
      sendDgrpEvent(r.event, plan, { ...r.extra, dedupe_key: r.key });
      sent += 1;
    }
  }
  return { scanned: plans.length, due, sent };
}

module.exports = { dueReminders, runDgrpReminders, dayDiff };
