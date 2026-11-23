/**
 * Lock & Key (DGRP) Reminder Scheduler
 *
 * Once a day at 10:00 IST, sends the date-driven Lock & Key notifications
 * (payment reminders, missed payments, 31-day default warning / applied) to WebEngage.
 * lib/dgrpReminders.js does the work.
 *
 * Same dependency-free shape as lib/occasionCouponScheduler.js: a self-rearming
 * setTimeout started AFTER fastify.listen, with a Mongo lease because every worker
 * runs this timer. A catch-up pass after boot only runs during the day (09:00-20:00 IST)
 * so a late-night deploy never messages customers at night.
 *
 * Off unless DGRP_REMINDERS_ENABLED=true, so nothing is sent before the WebEngage
 * journeys for these events exist.
 */

const { runDgrpReminders } = require('./dgrpReminders');

const TICK_MS = 60 * 1000;
const RUN_MINUTE = 10 * 60; // 10:00 IST
const CATCH_UP_FROM = 9 * 60; // 09:00 IST
const CATCH_UP_UNTIL = 20 * 60; // 20:00 IST
const LEASE_KEY = 'dgrp_reminder_lease';
const LEASE_MS = 30 * 60 * 1000;
const RUN_GAP_MS = 20 * 60 * 60 * 1000;
const BOOT_DELAY_MS = 2 * 60 * 1000;

let timer = null;
let stopped = false;
let lastTickMinute = null;

const istMinute = () => {
  const [h, m] = new Date()
    .toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
    .split(':')
    .map(Number);
  return (h === 24 ? 0 : h) * 60 + m;
};

// True when `target` falls in (prev, now] on a 1440-minute circular clock.
const isDue = (target, prev, now) => {
  if (prev === null) return target === now;
  if (prev === now) return false;
  return prev < now ? target > prev && target <= now : target > prev || target <= now;
};

async function acquireLease(db) {
  const now = new Date();
  try {
    await db.collection('settings').findOneAndUpdate(
      {
        key: LEASE_KEY,
        $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $lte: now } }],
      },
      { $set: { expiresAt: new Date(now.getTime() + LEASE_MS), pid: process.pid, updatedAt: now } },
      { upsert: true }
    );
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

async function run(fastify, reason) {
  const db = fastify.mongo.db;
  if (!(await acquireLease(db))) {
    console.log('[DgrpReminders] Lease held by another worker — skipping');
    return;
  }

  console.log(`[DgrpReminders] Running (${reason})`);
  try {
    const result = await runDgrpReminders(db);
    await db.collection('settings').updateOne({ key: LEASE_KEY }, { $set: { lastRunAt: new Date() } });
    console.log(`[DgrpReminders] Done — ${result.scanned} active plan(s), ${result.sent} notification(s) sent`);
  } catch (err) {
    console.error('[DgrpReminders] Run failed:', err.message);
  }
}

async function tick(fastify) {
  try {
    const now = istMinute();
    const prev = lastTickMinute;
    lastTickMinute = now;
    if (isDue(RUN_MINUTE, prev, now)) await run(fastify, 'daily 10:00 IST');
  } catch (err) {
    console.error('[DgrpReminders] Tick error:', err);
  } finally {
    if (!stopped) {
      timer = setTimeout(() => tick(fastify), TICK_MS);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }
}

// Call AFTER fastify.listen succeeds. Uses its own partial-unique lease index (see
// lib/occasionCouponScheduler.js for why the index cannot be shared).
async function startDgrpReminderScheduler(fastify) {
  if (timer) return; // idempotent
  if (process.env.DGRP_REMINDERS_ENABLED !== 'true') {
    console.log('[DgrpReminders] Disabled — set DGRP_REMINDERS_ENABLED=true to send Lock & Key reminders');
    return;
  }
  stopped = false;

  try {
    await fastify.mongo.db.collection('settings').createIndex(
      { key: 1 },
      { unique: true, name: 'dgrp_reminder_lease_unique', partialFilterExpression: { key: LEASE_KEY } }
    );
  } catch (err) {
    console.error(
      '[DgrpReminders] NOT STARTED — the lease index could not be created, so concurrent ' +
        'workers could send duplicate reminders. Fix the index, then restart:',
      err.message
    );
    return;
  }

  timer = setTimeout(() => tick(fastify), TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();

  // Catch-up pass for a deploy that landed after today's slot (daytime only).
  const boot = setTimeout(async () => {
    try {
      const minute = istMinute();
      if (minute < CATCH_UP_FROM || minute > CATCH_UP_UNTIL) return;
      const lease = await fastify.mongo.db.collection('settings').findOne({ key: LEASE_KEY });
      const last = lease?.lastRunAt ? new Date(lease.lastRunAt).getTime() : 0;
      if (Date.now() - last > RUN_GAP_MS) await run(fastify, 'catch-up after start');
    } catch (err) {
      console.error('[DgrpReminders] Catch-up run failed:', err.message);
    }
  }, BOOT_DELAY_MS);
  if (typeof boot.unref === 'function') boot.unref();

  console.log('[DgrpReminders] Started — Lock & Key reminders run daily at 10:00 IST');
}

function stopDgrpReminderScheduler() {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

module.exports = { startDgrpReminderScheduler, stopDgrpReminderScheduler };
