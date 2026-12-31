/**
 * Order Status check: every rule that decides a tab and a match/mismatch lives in this file.
 * Pure functions, no network or database. Tests: test/orderStatusRules.test.js
 *
 * Three sources are turned into the same stages, then compared. The courier (ClickPost) is the reference.
 *
 *   none       not shipped yet
 *   ready      our saved record only: ERP says ready to ship
 *   booked     courier has the booking but not the parcel (pickup pending or failed)
 *   dispatch   shipped / in transit
 *   ofd        out for delivery
 *   failed     delivery was tried and failed
 *   delivered
 *   returned   parcel went back to us (RTO)
 *   cancelled
 *
 * Shopify must be fulfilled only once the courier says delivered (lib/shopifyFulfillment.js). Until then
 * the order is "In progress", whether Shopify is unfulfilled, partially fulfilled or already fulfilled.
 */

// Courier stages before the parcel is delivered. The website may be a step behind or ahead of the courier here.
const IN_PROGRESS = ['booked', 'dispatch', 'ofd', 'failed'];
const NOT_DELIVERED = ['none', 'dispatch', 'ofd', 'failed'];

// Which stages of the other two sources agree with each courier stage. Anything else is a mismatch.
const AGREES = {
  booked: { shopify: NOT_DELIVERED, website: NOT_DELIVERED },
  dispatch: { shopify: NOT_DELIVERED, website: NOT_DELIVERED },
  ofd: { shopify: NOT_DELIVERED, website: NOT_DELIVERED },
  failed: { shopify: NOT_DELIVERED, website: NOT_DELIVERED },
  delivered: { shopify: ['dispatch', 'delivered'], website: ['delivered'] },
  returned: { shopify: ['none'], website: ['none'] },
  cancelled: { shopify: ['none'], website: ['none'] },
};

// The Lock & Key plan has its own delivered step, so "dispatched" is behind once the courier has delivered.
const PLAN_AGREES = { delivered: ['delivered'] };

// The same rules in plain words, shown on the dashboard page.
const RULES_TEXT = [
  'The courier (ClickPost) is the reference. Shopify and what customers see are checked against it.',
  'Website and app show: the status in My Orders. Opening an order also asks the courier live, so when that page shows something different it is listed as "Order page".',
  'Courier says delivered: Shopify must be fulfilled. If Shopify is unfulfilled or partially fulfilled, or the website still shows an earlier step: needs update. The delivery is fine, the status is behind.',
  'Any courier status before delivered (order placed, pickup pending or failed, in transit, out for delivery, failed delivery): in progress. Shopify does not have to be fulfilled yet.',
  'Shopify or the website says delivered but the courier does not: mismatch.',
  'Pickup failed or cancelled on the saved AWB: the order number is checked too, because the parcel is often sent again with a new AWB.',
  'Courier returned or cancelled the parcel: Shopify must not be fulfilled, and the website must not show it as dispatched or delivered.',
  'Cancelled in Shopify while the parcel is moving, or before it was delivered: mismatch.',
  'Lock & Key order shipped before it is fully paid: mismatch.',
  'No AWB, no courier tracking, or a source we could not reach: not checked.',
];

const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** "PickupFailed" -> "Pickup failed" */
function readable(value) {
  const text = String(value || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : '';
}

/** ClickPost latest_status -> { stage, label } or null when it has no usable status. */
function courierStage(latest) {
  if (!latest) return null;
  const bucket = Number(latest.clickpost_status_bucket);
  const desc = squash(latest.clickpost_status_description || latest.status);
  const label = readable(latest.clickpost_status_description || latest.status);
  if (bucket === 7 || desc.startsWith('rto')) return { stage: 'returned', label: desc === 'rtodelivered' ? 'Returned to us' : 'Coming back to us' };
  if (bucket === 8 || /^cancell?ed/.test(desc)) return { stage: 'cancelled', label: 'Shipment cancelled' };
  const stage = { 1: 'booked', 2: 'dispatch', 3: 'dispatch', 4: 'ofd', 5: 'failed', 6: 'delivered' }[bucket];
  return stage ? { stage, label } : null;
}

/** Shopify fulfilment (null when nothing is fulfilled) -> { stage, label } */
function shopifyStage(fulfillment) {
  if (!fulfillment) return { stage: 'none', label: 'Unfulfilled' };
  switch (fulfillment.displayStatus) {
    case 'DELIVERED': return { stage: 'delivered', label: 'Delivered' };
    case 'OUT_FOR_DELIVERY': return { stage: 'ofd', label: 'Out for delivery' };
    case 'ATTEMPTED_DELIVERY':
    case 'NOT_DELIVERED':
    case 'FAILURE': return { stage: 'failed', label: readable(fulfillment.displayStatus) };
    default: return { stage: 'dispatch', label: readable(fulfillment.displayStatus) || 'Fulfilled' };
  }
}

/**
 * What Shopify shows for the whole order. A parcel can be fulfilled while the order is only partially
 * fulfilled, usually because the insurance line is still open.
 */
function shopifyLabel({ stage, label }, orderStatus) {
  if (orderStatus !== 'PARTIALLY_FULFILLED' || stage === 'none') return label;
  return stage === 'dispatch' ? 'Partially fulfilled' : `${label}, partially fulfilled`;
}

/** Our order_statuses row -> { stage, label }, or null when we hold no status for the order. */
function ourStage(row) {
  if (!row) return null;
  const text = squash(row.status);
  const label = readable(row.status);
  // Return pickups overwrite the forward status, so there is nothing to compare.
  if (!text || row.is_rvp || row.isReverse) return null;
  if (/undeliver|faileddeliver|deliveryfail/.test(text)) return { stage: 'failed', label };
  if (text === 'delivered') return { stage: 'delivered', label };
  if (text.includes('outfordeliver')) return { stage: 'ofd', label };
  if (/pickup(failed|cancel|pending|accepted|requested)/.test(text)) return { stage: 'booked', label };
  if (/cancell?ed/.test(text)) return { stage: 'cancelled', label };
  if (text === 'shipped' || text.includes('transit') || text.includes('pickedup')) return { stage: 'dispatch', label };
  if (text === 'dispatch' || text === 'dispatched' || text === 'readytoship') {
    // Older rows say "Dispatch" while the ERP text is still an invoice step (same rule as the website).
    const erp = squash(row.reason_status_description);
    if (erp.includes('invoice') && !erp.includes('ship')) return { stage: 'none', label: readable(row.reason_status_description) };
    if (text === 'dispatched') return { stage: 'dispatch', label };
    return { stage: 'ready', label };
  }
  // Raw courier wording, for example an address remark: use the saved ClickPost bucket.
  const saved = text === 'processing' || text === 'invoice' ? null
    : courierStage({ clickpost_status_bucket: row.clickpost_status_bucket, clickpost_status_description: row.clickpost_status_description });
  return { stage: saved?.stage || 'none', label };
}

/** Lock & Key plan status -> stage. The plan is our own record, separate from Shopify. */
function planStage(plan) {
  if (plan?.status === 'delivered') return { stage: 'delivered', label: 'Delivered' };
  if (plan?.status === 'dispatched') return { stage: 'dispatch', label: 'Dispatched' };
  return null;
}

/** Tab for a shipment, or null when no source says it has shipped. The courier decides when it is known. */
function tabFor({ courier, shopify, ours, plan, hasAwb, fullyFulfilled }) {
  if (courier?.stage === 'delivered') return 'delivered';
  if (courier?.stage === 'ofd') return 'ofd';
  if (['dispatch', 'failed', 'returned'].includes(courier?.stage)) return 'dispatch';

  const stages = [shopify.stage, ours?.stage, planStage(plan)?.stage];
  if (stages.includes('delivered')) return 'delivered';
  if (stages.includes('ofd')) return 'ofd';
  // Same as the website: fulfilled with no courier means handed over in store.
  if (!courier && !hasAwb && fullyFulfilled) return 'delivered';
  if (stages.some((s) => ['dispatch', 'failed', 'ready'].includes(s))) return 'dispatch';
  return null;
}

const phrase = (source) => source.label.toLowerCase();

/**
 * Compares one shipment.
 * @param {object} s
 * @param {{stage,label,at}|null} s.courier
 * @param {{stage,label,at,partial}} s.shopify  partial: the order still has unfulfilled lines
 * @param {{stage,label}|null} s.website     what My Orders shows; null when it cannot be compared with this parcel
 * @param {{status}|null} s.plan             Lock & Key plan
 * @param {boolean} s.hasAwb
 * @param {string|null} s.cancelledAt        Shopify order cancellation time
 * @param {string[]} s.unreachable           names of the sources that could not be read
 * @returns {{result: 'match'|'in_progress'|'needs_update'|'mismatch'|'not_checked', reason: string}}
 */
function compare({ courier, shopify, website, plan = null, hasAwb = false, cancelledAt = null, unreachable = [] }) {
  if (unreachable.length) return { result: 'not_checked', reason: `Could not reach ${unreachable.join(' and ')}` };
  if (!courier) return { result: 'not_checked', reason: hasAwb ? 'ClickPost has no tracking for this AWB' : 'No AWB' };

  const problems = [];
  const delivered = courier.stage === 'delivered';
  const inProgress = IN_PROGRESS.includes(courier.stage);
  let onlyBehind = delivered; // once delivered, a different status is only behind: "Needs update"
  const shipped = !['booked', 'cancelled', 'returned'].includes(courier.stage);

  if (cancelledAt) {
    // Cancelled after delivery is a normal return.
    const returnedLater = delivered && courier.at && new Date(cancelledAt) >= new Date(courier.at);
    if (!shipped || returnedLater) return { result: 'match', reason: '' };
    return { result: 'mismatch', reason: `Courier says ${phrase(courier)}, order is cancelled in Shopify` };
  }

  const agrees = AGREES[courier.stage];
  const wrong = [];
  const check = (name, source, allowed) => {
    // Delivered needs the whole Shopify order fulfilled, not only this parcel.
    const openLines = delivered && source?.partial;
    if (source && (openLines || !allowed.includes(source.stage))) wrong.push(`${name} ${phrase(source)}`);
  };
  check('Shopify says', shopify, agrees.shopify);
  check('the website shows', website, agrees.website);
  check('Lock & Key plan says', planStage(plan), PLAN_AGREES[courier.stage] || agrees.shopify);
  if (wrong.length) problems.push(`Courier says ${phrase(courier)}, ${wrong.join(' and ')}`);

  if (plan && ['active', 'defaulter'].includes(plan.status) && shipped) {
    problems.push('Lock & Key order shipped before it was fully paid');
    onlyBehind = false;
  }

  if (!problems.length) return { result: inProgress ? 'in_progress' : 'match', reason: '' };
  return { result: onlyBehind ? 'needs_update' : 'mismatch', reason: problems.join('. ') };
}

/**
 * True when the courier has delivered the whole order and Shopify does not show it as fulfilled and delivered yet.
 * With several parcels, every one must be delivered: the sync fulfils all open items of the order.
 */
const canSyncShopify = ({ couriers, shopify, fullyFulfilled, cancelledAt, result }) =>
  !cancelledAt
  && ['needs_update', 'mismatch'].includes(result)
  && couriers.length > 0 && couriers.every((c) => c?.stage === 'delivered')
  && !(fullyFulfilled && shopify.stage === 'delivered');

module.exports = { canSyncShopify, AGREES, RULES_TEXT, courierStage, shopifyStage, shopifyLabel, ourStage, planStage, tabFor, compare };
