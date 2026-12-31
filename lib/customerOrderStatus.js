/**
 * The status a customer sees for an order on the website and in the app. Pure functions, no network or database.
 * Tests: test/customerOrderStatus.test.js
 *
 * The website and the app work this out in their own code, so keep this in step with:
 *   website: routes/customer.js (GET /orders) and lucira-website src/lib/order-status.js
 *   app:     expo-backend utils/orderStatusHelper.js and expo-frontend lib/orderStatus.js
 *
 * My Orders uses our saved order_statuses row. The order page also asks ClickPost live, so it can be ahead: pass `live`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_MS = 5.5 * 60 * 60 * 1000;

const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const hasAny = (text, words) => words.some((word) => text.includes(word));

const isShipText = (s) => hasAny(s, ['readytoship', 'dispatch', 'shipped', 'packed']);
const isInvoiceText = (s) => s.includes('invoice') && !isShipText(s);
const isCancelledText = (s) => /^(order|shipment)?cancell?ed$/.test(s);
const isDeliveredText = (s) =>
  !/undeliver|notdeliver|deliveryfail|faileddeliver|deliveryattempt|attempteddeliver|outfordeliver|rto/.test(s)
  && (/^(shipment)?delivered/.test(s) || s.includes('successfullydelivered'));

/** Day number in India, where customers read the page (the server runs in UTC). Null when it is not a date. */
function istDay(value) {
  if (!value) return null;
  let date = value;
  if (!(value instanceof Date) && typeof value !== 'number') {
    const text = String(value).trim();
    const dmy = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) return Date.UTC(+dmy[3], +dmy[2] - 1, +dmy[1]) / DAY_MS;
    const noZone = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
    date = noZone ? `${text.replace(' ', 'T')}+05:30` : text;
  }
  const time = new Date(date).getTime();
  return Number.isNaN(time) ? null : Math.floor((time + IST_MS) / DAY_MS);
}

/** Dispatch date saved on the order's items. Insurance only counts when no other item has one. */
function dispatchDay(order) {
  let insurance = null;
  for (const item of order.lineItems.nodes) {
    const date = (item.customAttributes || []).find((a) => /shippingdate|dispatchdate/.test(a.key.toLowerCase().replace(/[^a-z]/g, '')))?.value;
    if (!date) continue;
    if (!/insurance/i.test(item.title)) return istDay(date);
    insurance = insurance ?? istDay(date);
  }
  return insurance;
}

function returnStatus(bucket, desc) {
  if (bucket === 6 || hasAny(desc, ['returned', 'closed', 'completed']) || isDeliveredText(desc)) return 'Returned';
  if (bucket === 3 || bucket === 2 || hasAny(desc, ['pickedup', 'transit', 'reachedhub', 'departed'])) return 'Picked up';
  if (hasAny(desc, ['outforpickup', 'scheduled', 'accepted'])) return 'Out For Pickup';
  return 'Pickup Requested';
}

/** Before dispatch the steps follow the calendar, between the order date and the dispatch date. */
function makingStatus(order, text, today) {
  const placed = istDay(order.processedAt || order.createdAt);
  const dispatch = Math.max(placed, dispatchDay(order) ?? placed + 10);
  const days = dispatch - placed;
  let making = placed + 2;
  let quality = dispatch - 2;
  let certification = dispatch - 1;
  if (days <= 1) [making, quality, certification] = [placed, dispatch, dispatch];
  else if (days <= 3) [making, quality, certification] = [placed + 1, placed + 1, dispatch];

  if (hasAny(text, ['certif', 'hallmark']) || today >= certification) return 'Certification';
  if (hasAny(text, ['quality', 'qc']) || today >= quality) return 'Quality Control';
  if (hasAny(text, ['manufactur', 'production', 'making']) || today >= making) return 'Manufacturing';
  const started = !text || hasAny(text, ['process', 'pogenerated', 'orderplaced', 'inprogress'])
    || ['PAID', 'PARTIALLY_PAID'].includes(order.displayFinancialStatus)
    || today >= (days <= 3 ? placed : placed + 1);
  return started ? 'Processing' : 'Order Confirmed';
}

/**
 * @param {object} order     Shopify order (fields of ORDERS_QUERY in lib/orderStatusReport.js)
 * @param {object|null} row  our order_statuses row
 * @param {{bucket, desc}|null} live       ClickPost's live answer, for the order page. Leave out for My Orders
 * @param {{documentDate}|null} invoice    posted invoice of the order
 */
function customerStatus(order, row, { live = null, invoice = null, now = Date.now() } = {}) {
  if (order.cancelledAt) return 'Cancelled';

  const savedText = norm(row?.status || row?.reason_status_description);
  const text = isCancelledText(savedText) ? '' : savedText;
  const erpText = norm(row?.reason_status_description);
  const savedBucket = row?.clickpost_status_bucket != null ? Number(row.clickpost_status_bucket) : null;
  const bucket = live?.bucket ?? savedBucket;
  const desc = norm(live?.desc || row?.clickpost_status_description);

  if (row?.is_rvp || row?.isReverse || hasAny(savedText, ['rvp', 'reverse'])) return returnStatus(bucket, desc);

  const at = (n) => bucket === n || savedBucket === n;
  const shopifySays = (status) => order.fulfillments.some((f) => f.displayStatus === status);
  const fulfilled = order.displayFulfillmentStatus === 'FULFILLED';
  const shopifyAwb = order.fulfillments.some((f) => (f.trackingInfo || []).some((t) => t.number));
  const tracked = shopifyAwb || Boolean(row?.clickpost_waybill || row?.waybill || row?.awb || row?.clickpost_latest_status) || savedBucket != null;

  if (at(6) || isDeliveredText(desc) || isDeliveredText(text) || shopifySays('DELIVERED') || (fulfilled && !tracked)) return 'Delivered';
  if (at(4) || desc.includes('outfordelivery') || text.includes('outfordeliver') || shopifySays('OUT_FOR_DELIVERY')) return 'Out For Delivery';
  if (at(3) || hasAny(desc, ['transit', 'reachedhub', 'departed']) || text.includes('transit') || shopifySays('IN_TRANSIT')) return 'In Transit';

  const today = istDay(now);
  const invoiceOnly = isInvoiceText(erpText);
  if (at(2) || hasAny(desc, ['pickedup', 'dispatched']) || isShipText(erpText) || (!invoiceOnly && isShipText(text)) || fulfilled || shopifyAwb) return 'Dispatch';
  if (invoice || invoiceOnly || isInvoiceText(text)) {
    // An invoiced order moves to Dispatch on its dispatch date, never before the invoice date.
    const due = Math.max(istDay(invoice?.documentDate || row?.documentDate) ?? -Infinity, dispatchDay(order) ?? -Infinity);
    return Number.isFinite(due) && today >= due ? 'Dispatch' : 'Invoice';
  }
  return makingStatus(order, text, today);
}

const RETURN_STATUSES = ['Pickup Requested', 'Out For Pickup', 'Picked up', 'Returned'];
const STAGES = { Dispatch: 'dispatch', 'In Transit': 'dispatch', 'Out For Delivery': 'ofd', Delivered: 'delivered' };

/** Stage for lib/orderStatusRules.js. Null for a return pickup, which cannot be compared with the delivery. */
const customerStage = (status) => (RETURN_STATUSES.includes(status) ? null : { stage: STAGES[status] || 'none', label: status });

/** Invoice and every step before it: here an invoice can still change what customers see. */
const isBeforeDispatch = (status) => status !== 'Cancelled' && customerStage(status)?.stage === 'none';

module.exports = { customerStatus, customerStage, isBeforeDispatch };
