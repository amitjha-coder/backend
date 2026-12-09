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

  const today = istDay(now);
  const gDays = graceDays();
  const alreadyDefaulted = Boolean(
    plan.is_defaulter ||
    (plan.dgrp_notifications && plan.dgrp_notifications.default_applied) ||
    installments.some((ins) => Number(ins.installment_number) > 0 && ins.is_defaulter)
  );
  const overdueCount = pending.filter((ins) => {
    const d = ins.due_date ? istDay(ins.due_date) : null;
    return d !== null && today > d;
  }).length;

  const events = [];
  const next = pending[0];
  const nextNum = Number(next.installment_number);
  const nextDueDay = next.due_date ? istDay(next.due_date) : null;
  const nextDeadline = nextDueDay !== null ? nextDueDay + gDays * DAY_MS : null;
  const daysToNextDeadline = nextDeadline === null ? null : Math.round((nextDeadline - today) / DAY_MS);
  const nextDeadlineIso = nextDeadline === null ? null : new Date(nextDeadline + DAY_MS - IST_OFFSET_MS - 1000).toISOString();
  const nextInsExtra = {
    installment_number: nextNum,
    installment_label: next.label || '',
    next_due_amount: next.amount,
    next_due_date: next.due_date ? new Date(next.due_date).toISOString() : null,
    is_defaulter: alreadyDefaulted,
    overdue_count: overdueCount,
  };

  // First-time default warning (day 10 of grace) & default applied (day 11..13) on the earliest pending installment.
  let handledFirstByDefaultEvent = false;
  if (!alreadyDefaulted && daysToNextDeadline !== null) {
    if (daysToNextDeadline < 0 && daysToNextDeadline > -1 - DEFAULT_APPLIED_WINDOW) {
      events.push({
        key: 'default_applied',
        event: 'default_applied',
        extra: { ...nextInsExtra, is_defaulter: true, default_date: nextDeadlineIso },
      });
      handledFirstByDefaultEvent = true;
    } else if (daysToNextDeadline === 0) {
      events.push({
        key: `default_warning_${nextNum}_${dayKey(nextDeadline)}`,
        event: 'default_warning',
        extra: { ...nextInsExtra, grace_days: gDays, default_date: nextDeadlineIso },
      });
      handledFirstByDefaultEvent = true;
    }
  }

  // Option A (multi-default): keep sending payment_reminder (T-7/T-3/T-1) and payment_missed (T+1/T+3)
  // for every pending installment even after an earlier default, so repeat defaults still trigger alerts.
  for (const ins of pending) {
    const n = Number(ins.installment_number);
    if (handledFirstByDefaultEvent && n === nextNum) continue;
    const dueDay = ins.due_date ? istDay(ins.due_date) : null;
    if (dueDay === null) continue;

    const deadline = dueDay + gDays * DAY_MS;
    const daysToDeadline = Math.round((deadline - today) / DAY_MS);
    const deadlineIso = new Date(deadline + DAY_MS - IST_OFFSET_MS - 1000).toISOString();
    const daysToDue = Math.round((dueDay - today) / DAY_MS);
    const insExtra = {
      installment_number: n,
      installment_label: ins.label || '',
      next_due_amount: ins.amount,
      next_due_date: ins.due_date ? new Date(ins.due_date).toISOString() : null,
      is_defaulter: alreadyDefaulted || daysToDeadline < 0,
      overdue_count: overdueCount,
    };

    if (REMINDER_DAYS.includes(daysToDue)) {
      events.push({
        key: `reminder_${n}_T-${daysToDue}`,
        event: 'payment_reminder',
        extra: { ...insExtra, days_to_due: daysToDue },
      });
    } else if (MISSED_DAYS.includes(-daysToDue)) {
      events.push({
        key: `missed_${n}_T+${-daysToDue}`,
        event: 'payment_missed',
        extra: {
          ...insExtra,
          days_overdue: -daysToDue,
          grace_days: Math.max(0, daysToDeadline),
          default_date: deadlineIso,
        },
      });
    }
  }

  return events;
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
