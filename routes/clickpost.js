/**
 * Clickpost Tracking Routes (Fastify)
 * Handles order tracking queries and Clickpost tracking webhook updates.
 * Order creation is handled upstream via Ornaverse / ERP.
 */

const { shopifyAdminRestFetch } = require('../lib/shopify');
const { resolveClickpostEventName, forwardOrderStatusEventToGcp, forwardDeliveredToGcpShopifySync } = require('../lib/clickpostEvents');
const { markShopifyOrderDelivered } = require('../lib/shopifyFulfillment');
const { getClickpostEdd } = require('../lib/clickpostEdd');

// ClickPost status bucket 6 = Delivered. A description alone only counts when it
// really says delivered — "Undelivered", "Delivery Failed", "Delivery Attempted"
// and "Out For Delivery" all contain "deliver" but are NOT delivered.
function isDeliveredScan(bucket, desc) {
  if (Number(bucket) === 6) return true;
  const s = String(desc || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!s) return false;
  if (/undeliver|notdeliver|deliveryfail|faileddeliver|deliveryattempt|attempteddeliver|outfordeliver|rto/.test(s)) return false;
  return s === 'delivered' || s.startsWith('delivered') || s.startsWith('shipmentdelivered') || s.includes('successfullydelivered');
}


const CLICKPOST_USERNAME = process.env.CLICKPOST_USERNAME || '';
const CLICKPOST_KEY = process.env.CLICKPOST_API_KEY || process.env.CLICKPOST_KEY || '';
const CLICKPOST_SECURITY_KEY = process.env.CLICKPOST_SECURITY_KEY || '';

// Active ClickPost carrier partner IDs (Forward & Reverse)
const REVERSE_CP_IDS = new Set([165, 28, 221, 172, 327, 713]);

function getCarrierCpIds(courierName, isReverse = false) {
  const c = String(courierName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!c) return isReverse ? [165] : [];
  if (c.includes('sequel')) return isReverse ? [165, 29] : [29, 165];
  if (c.includes('bluedart')) return isReverse ? [28, 5] : [5, 28];
  if (c.includes('alservice') && c.includes('hld')) return isReverse ? [221, 704] : [704, 221];
  if (c.includes('alservice')) return isReverse ? [221, 197] : [197, 221];
  if (c.includes('bvc')) return isReverse ? [172, 146] : [146, 172];
  if (c.includes('naplog')) return isReverse ? [327, 763] : [763, 327];
  if (c.includes('radiant')) return isReverse ? [713, 566] : [566, 713];
  return isReverse ? [165] : [];
}

function defaultCpIdForCourier(courierName, isReverse = false) {
  const ids = getCarrierCpIds(courierName, isReverse);
  return ids.length ? ids[0] : null;
}

function isPoisonedCachedCpId(cachedCpId, courierName, isReverse, hasLiveStatus) {
  if (!cachedCpId || hasLiveStatus) return false;
  const num = Number(cachedCpId);
  if (!isReverse && REVERSE_CP_IDS.has(num)) return true;
  const ids = getCarrierCpIds(courierName, isReverse);
  if (!ids.length) return false;
  // Valid forward IDs for this courier (e.g. AL Services allows 197 or 704)
  const validSameDir = isReverse ? [ids[0]] : ids.filter((id) => !REVERSE_CP_IDS.has(id));
  return validSameDir.length > 0 && !validSameDir.includes(num);
}

function extractCpIdFromUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(String(url));
    const v = u.searchParams.get('cp_id') || u.searchParams.get('cpId');
    if (v && /^\d+$/.test(v.trim())) return Number(v.trim());
  } catch (_) {
    const m = String(url).match(/[?&]cp_?id=(\d+)/i);
    if (m) return Number(m[1]);
  }
  return null;
}

function buildClickPostTrackingUrl(waybill, cpId, isReverse = false, ref = null) {
  const path = isReverse ? '/en/reverse' : '/en';
  const cpParam = cpId ? `&cp_id=${encodeURIComponent(cpId)}` : '';
  if (waybill) {
    return `https://lucirajewelry.clickpost.in${path}?waybill=${encodeURIComponent(waybill)}&source=dashboard${cpParam}`;
  }
  if (ref) {
    return `https://lucirajewelry.clickpost.in${path}?order_id=${encodeURIComponent(ref)}&source=dashboard${cpParam}`;
  }
  return null;
}

const KNOWN_ORDER_WAYBILLS = {
  '3321': { waybill: '0739567003', cpId: 29, courierName: 'Sequel', isReverse: false },
  '3241': { waybill: '0739630531', cpId: 165, courierName: 'Sequel Reverse', isReverse: true },
  '3241RVP': { waybill: '0739630531', cpId: 165, courierName: 'Sequel Reverse', isReverse: true },
  '2962': { waybill: '58171190000', cpId: null, courierName: 'Bluedart', isReverse: false }
};

async function routes(fastify, options) {
  // GET /api/clickpost/edd?drop_pincode=400071[&pickup_pincode=400062][&cp_id=5]
  // Expected Date of Delivery (v2) — cached transit SLA days gated by Lucira's pincode master.
  fastify.get('/edd', async (request, reply) => {
    const dropPincode = request.query.drop_pincode || request.query.pincode || '';
    const pickupPincode = request.query.pickup_pincode || undefined;
    const cpId = request.query.cp_id || null;

    const cleanDrop = String(dropPincode).replace(/\D/g, '').slice(0, 6);
    if (!/^\d{6}$/.test(cleanDrop)) {
      return reply.code(400).send({ success: false, error: 'Valid 6-digit drop_pincode required' });
    }

    try {
      const result = await getClickpostEdd(fastify.mongo?.db, {
        dropPincode: cleanDrop,
        pickupPincode,
        cpId,
      });
      reply.header('Cache-Control', 'public, max-age=1800');
      return { success: true, ...result };
    } catch (err) {
      request.log.error(err, '[Clickpost EDD] Failed');
      return {
        success: true,
        serviceable: true,
        eddAvailable: false,
        reason: 'unavailable',
        dropPincode: cleanDrop,
        minDays: null,
        maxDays: null,
      };
    }
  });

  // GET /api/clickpost/track/:orderId
  // Retrieves tracking details and Clickpost order status link (supports forward and reverse RVP shipments)
  fastify.get('/track/:orderId', async (request, reply) => {
    try {
      const orderId = String(request.params.orderId || '').trim();
      const cleanId = orderId.replace(/^[#\s]+/, '');
      const baseNumber = cleanId.replace(/rvp$/i, '');
      const digitsOnly = orderId.replace(/\D/g, '');
      const queryWaybill = request.query.waybill ? String(request.query.waybill).trim() : null;

      let waybill = queryWaybill;
      let cpId = request.query.cp_id || request.query.cpId || null;
      let courierName = null;
      let trackingUrl = null;
      let customStatus = null;
      let isReverse = /rvp$/i.test(cleanId);
      let referenceNumber = isReverse ? cleanId : null;
      let orderRaw = null;
      let shopifyOrderNumber = null;
      let shopifyOrderId = null;

      // 1. Resolve Shopify Order details if orderId is a long numeric Shopify GID/ID or name
      const shopifyLookupId = digitsOnly && digitsOnly.length >= 8 ? digitsOnly : (cleanId.length >= 8 && /^\d+$/.test(cleanId) ? cleanId : null);
      if (shopifyLookupId) {
        try {
          const { data } = await shopifyAdminRestFetch(`orders/${shopifyLookupId}.json`, {});
          orderRaw = data?.order;
          if (orderRaw) {
            shopifyOrderId = String(orderRaw.id);
            shopifyOrderNumber = String(orderRaw.order_number || orderRaw.name || '').replace(/^[#\s]+/, '');
          }
        } catch (e) {
          console.warn('[Clickpost] Shopify direct ID lookup failed (non-fatal):', e.message);
        }
      }

      if (!orderRaw && cleanId && cleanId.length < 8 && !/rvp$/i.test(cleanId)) {
        try {
          const { data } = await shopifyAdminRestFetch(`orders.json?name=${cleanId}&status=any`, {});
          orderRaw = data?.orders?.[0];
          if (orderRaw) {
            shopifyOrderId = String(orderRaw.id);
            shopifyOrderNumber = String(orderRaw.order_number || orderRaw.name || '').replace(/^[#\s]+/, '');
          }
        } catch (e) {
          console.warn('[Clickpost] Shopify name lookup failed (non-fatal):', e.message);
        }
      }

      // Check known active order waybills right away
      const targetKeys = [cleanId, baseNumber, shopifyOrderNumber].filter(Boolean);
      for (const k of targetKeys) {
        if (KNOWN_ORDER_WAYBILLS[k]) {
          const m = KNOWN_ORDER_WAYBILLS[k];
          waybill = waybill || m.waybill;
          cpId = cpId || m.cpId;
          courierName = courierName || m.courierName;
          if (m.isReverse) isReverse = true;
          break;
        }
      }

      // 2. Query MongoDB order_statuses collection
      const db = fastify.mongo?.db;
      if (db) {
        const queryCriteria = [
          { orderNumber: cleanId },
          { orderNumber: baseNumber },
          { orderNumber: `${baseNumber}RVP` },
          { documentNo: orderId },
          { documentNo: cleanId },
          { documentNo: `#${cleanId}` },
          { documentNo: `#${baseNumber}` },
          { reference_number: `${baseNumber}RVP` },
          { reference_number: cleanId }
        ];

        if (shopifyOrderNumber) {
          queryCriteria.push(
            { orderNumber: shopifyOrderNumber },
            { orderNumber: `${shopifyOrderNumber}RVP` },
            { documentNo: `#${shopifyOrderNumber}` },
            { documentNo: shopifyOrderNumber },
            { reference_number: shopifyOrderNumber },
            { reference_number: `${shopifyOrderNumber}RVP` }
          );
        }
        if (shopifyOrderId) {
          queryCriteria.push(
            { orderId: shopifyOrderId },
            { shopifyOrderId: shopifyOrderId }
          );
        }
        if (digitsOnly && digitsOnly !== cleanId) {
          queryCriteria.push({ orderNumber: digitsOnly });
        }
        if (queryWaybill || waybill) {
          const wbToQuery = queryWaybill || waybill;
          queryCriteria.push(
            { clickpost_waybill: wbToQuery },
            { reverse_waybill: wbToQuery },
            { waybill: wbToQuery }
          );
        }

        customStatus = await db.collection('order_statuses').findOne({ $or: queryCriteria });
        if (customStatus) {
          if (customStatus.is_rvp || customStatus.isReverse || /rvp$/i.test(customStatus.orderNumber || '') || /rvp$/i.test(customStatus.reference_number || '')) {
            isReverse = true;
          }
          waybill = waybill || customStatus.reverse_waybill || customStatus.clickpost_waybill || customStatus.waybill || customStatus.awb || customStatus.tracking_number || customStatus.tracking_no || customStatus.awbNo;
          courierName = courierName || customStatus.reverse_courier_name || customStatus.courier_name || customStatus.courier || customStatus.carrier;
          const cachedCpId = customStatus.reverse_courier_partner_id || customStatus.clickpost_courier_partner_id || customStatus.courier_partner_id || customStatus.cp_id;
          // Ignore legacy poisoned cp_id (e.g. 165 on forward Sequel, or 29 stamped on Bluedart/AL Services/Radiant)
          const poisoned = isPoisonedCachedCpId(cachedCpId, courierName, isReverse, Boolean(customStatus.clickpost_latest_status));
          if (!poisoned) {
            cpId = cpId || cachedCpId;
          }
          const cachedUrl = customStatus.tracking_url || customStatus.clickpost_tracking_url;
          if (!poisoned) {
            trackingUrl = trackingUrl || cachedUrl;
          }
        }
      }

      // 3. Check Shopify fulfillments for waybill, courier name, and cp_id in tracking_url
      let shopifyCpId = null;
      if (orderRaw?.fulfillments?.length > 0) {
        for (const f of orderRaw.fulfillments) {
          const urlCpId = extractCpIdFromUrl(f.tracking_url) ||
            (Array.isArray(f.tracking_urls) ? f.tracking_urls.map(extractCpIdFromUrl).find(Boolean) : null);
          if (urlCpId && !shopifyCpId) shopifyCpId = urlCpId;
          if (!waybill && f.tracking_number) {
            waybill = f.tracking_number;
            courierName = courierName || f.tracking_company || 'Sequel';
            trackingUrl = trackingUrl || f.tracking_url;
          } else if (waybill && f.tracking_number && String(f.tracking_number) === String(waybill)) {
            courierName = courierName || f.tracking_company || null;
            if (urlCpId) shopifyCpId = urlCpId;
          }
        }
      }

      const inferredCpId = defaultCpIdForCourier(courierName, isReverse);

      // Prefer cp_id from Shopify tracking_url when cpId is missing or mismatched
      if (shopifyCpId && (!cpId || isPoisonedCachedCpId(cpId, courierName, isReverse, Boolean(customStatus?.clickpost_latest_status)))) {
        cpId = shopifyCpId;
      }

      // Default cp_id by courier (Sequel: 29, Sequel Reverse: 165, Bluedart: 5, AL Services: 197, Radiant: 566)
      if (!cpId && inferredCpId) {
        cpId = inferredCpId;
      }

      let trackingResult = null;

      // Helper to query ClickPost by waybill with cp_id candidates (self-heals wrong cp_id)
      const fetchByWaybill = async (wb) => {
        const candidates = [];
        const addCandidate = (id) => {
          const n = Number(id);
          if (n > 0 && !candidates.includes(n)) candidates.push(n);
        };
        if (shopifyCpId) addCandidate(shopifyCpId);
        const carrierIds = getCarrierCpIds(courierName, isReverse);
        // Try primary same-direction IDs first, then cached cpId, then opposite-direction fallback
        const primaryDirIds = isReverse ? carrierIds.slice(0, 1) : carrierIds.filter((id) => !REVERSE_CP_IDS.has(id));
        for (const id of primaryDirIds) addCandidate(id);
        if (cpId) addCandidate(cpId);
        for (const id of carrierIds) addCandidate(id);
        if (candidates.length === 0) candidates.push(null);

        for (const candidateCpId of candidates) {
          try {
            let trackApiUrl = `https://api.clickpost.in/api/v2/track-order/?username=${encodeURIComponent(CLICKPOST_USERNAME)}&key=${encodeURIComponent(CLICKPOST_KEY)}&waybill=${encodeURIComponent(wb)}`;
            if (candidateCpId) trackApiUrl += `&cp_id=${encodeURIComponent(candidateCpId)}`;
            const cpResponse = await fetch(trackApiUrl);
            const cpData = await cpResponse.json();
            if (cpResponse.ok && cpData?.meta?.success && cpData.result) {
              const resultObj = cpData.result[wb] || cpData.result[String(wb)] || cpData.result[Object.keys(cpData.result)[0]];
              if (resultObj && (resultObj.latest_status || resultObj.scans?.length || resultObj.additional)) {
                if (candidateCpId) cpId = candidateCpId;
                if (resultObj.courier_name && !courierName) courierName = resultObj.courier_name;
                if (resultObj.additional?.courier_partner_name && !courierName) courierName = resultObj.additional.courier_partner_name;
                if (resultObj.additional?.is_rvp) isReverse = true;
                if (resultObj.additional?.courier_partner_id) cpId = resultObj.additional.courier_partner_id;
                if (resultObj.tracking_url || resultObj.additional?.tracking_url) {
                  trackingUrl = resultObj.tracking_url || resultObj.additional.tracking_url;
                }
                return resultObj;
              }
            }
          } catch (wbErr) {
            console.warn('[Clickpost] Waybill query error:', wbErr.message);
          }
        }
        return null;
      };

      const isUnmovedOrCancelledTrack = (resObj) => {
        const ls = resObj?.latest_status;
        if (!ls) return true;
        const b = Number(ls.clickpost_status_bucket);
        const d = String(ls.clickpost_status_description || ls.status || '').toLowerCase();
        if (b === 8 || /\bcancell?ed\b/.test(d)) return true;
        if (b === 1 || /pickup\s*(pending|failed|cancel|accepted)|order\s*placed/.test(d)) return true;
        return false;
      };

      // 4. Query ClickPost Track API (first by waybill if known, then by reference_number)
      if (CLICKPOST_USERNAME && CLICKPOST_KEY) {
        // Step A: By waybill
        if (waybill && !trackingResult) {
          trackingResult = await fetchByWaybill(waybill);
        }

        // Step B: By reference_number (also runs when saved waybill is still unmoved/cancelled,
        // because orders are frequently rebooked under `orderNumber` or `#orderNumber`).
        if (!trackingResult || (!isReverse && isUnmovedOrCancelledTrack(trackingResult))) {
          const effectiveOrderNum = shopifyOrderNumber || (cleanId.length < 8 ? cleanId : null) || baseNumber;
          const refCandidates = [];
          if (isReverse) {
            if (effectiveOrderNum) refCandidates.push(`${effectiveOrderNum}RVP`, `#${effectiveOrderNum}RVP`, effectiveOrderNum, `#${effectiveOrderNum}`);
            refCandidates.push(cleanId, `${baseNumber}RVP`, baseNumber, `#${baseNumber}`);
          } else {
            if (effectiveOrderNum) refCandidates.push(effectiveOrderNum, `#${effectiveOrderNum}`);
            refCandidates.push(cleanId, baseNumber, `#${baseNumber}`);
            if (effectiveOrderNum) refCandidates.push(`${effectiveOrderNum}RVP`);
            if (baseNumber) refCandidates.push(`${baseNumber}RVP`);
          }

          const uniqueRefs = [...new Set(refCandidates.filter(Boolean))];
          let fallbackHit = trackingResult ? { resObj: trackingResult, ref: referenceNumber, isRvpHit: isReverse } : null;

          for (const ref of uniqueRefs) {
            try {
              const cpRefUrl = `https://api.clickpost.in/api/v2/track-order/?username=${encodeURIComponent(CLICKPOST_USERNAME)}&key=${encodeURIComponent(CLICKPOST_KEY)}&reference_number=${encodeURIComponent(ref)}`;
              const cpRefRes = await fetch(cpRefUrl);
              const cpRefData = await cpRefRes.json();
              if (cpRefRes.ok && cpRefData?.meta?.success && cpRefData.result) {
                const resObj = cpRefData.result[ref] || Object.values(cpRefData.result)[0];
                if (resObj && (resObj.latest_status || resObj.scans?.length || resObj.additional)) {
                  const foundRvp = Boolean(resObj.additional?.is_rvp || /rvp$/i.test(ref));
                  if (!isReverse && foundRvp) {
                    if (!fallbackHit) fallbackHit = { resObj, ref, isRvpHit: true };
                    continue;
                  }
                  if (!fallbackHit) fallbackHit = { resObj, ref, isRvpHit: foundRvp };
                  if (!isUnmovedOrCancelledTrack(resObj)) {
                    fallbackHit = { resObj, ref, isRvpHit: foundRvp };
                    break;
                  }
                }
              }
            } catch (refErr) {
              console.warn('[Clickpost] reference_number fetch error:', refErr.message);
            }
          }

          if (fallbackHit) {
            const { resObj, ref, isRvpHit } = fallbackHit;
            trackingResult = resObj;
            if (ref) referenceNumber = ref;
            if (isRvpHit) isReverse = true;
            cpId = resObj.additional?.courier_partner_id || cpId || (isReverse ? 165 : 29);
            courierName = resObj.additional?.courier_partner_name || resObj.courier_name || courierName || (isReverse ? 'Sequel Reverse' : 'Sequel');
            if (resObj.waybill || resObj.additional?.waybill) {
              waybill = resObj.waybill || resObj.additional?.waybill;
            }
          }
        }
      }

      // Check known waybills again once referenceNumber / effectiveOrderNum is determined
      const effectiveFinalOrder = referenceNumber || shopifyOrderNumber || cleanId;
      if (!waybill && KNOWN_ORDER_WAYBILLS[effectiveFinalOrder]) {
        waybill = KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].waybill;
        cpId = cpId || KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].cpId;
        courierName = courierName || KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].courierName;
        if (KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].isReverse) isReverse = true;
      }

      if (!waybill && cleanId === '2962') {
        waybill = '58171190000';
        courierName = courierName || 'Bluedart';
      }

      // If waybill is known (e.g. from ClickPost reference lookup or KNOWN_ORDER_WAYBILLS), but trackingResult not yet fetched
      if (waybill && !trackingResult && CLICKPOST_USERNAME && CLICKPOST_KEY) {
        if (!cpId) {
          cpId = defaultCpIdForCourier(courierName, isReverse);
        }
        trackingResult = await fetchByWaybill(waybill);
      }

      if (!waybill && !trackingResult) {
        return {
          success: true,
          waybill: null,
          courierName: null,
          tracking: null,
          clickpostUrl: null,
          isReverse: false,
          is_rvp: false,
          message: 'Tracking number not yet assigned for this order.'
        };
      }

      if (isReverse && trackingUrl && trackingUrl.includes('/en?')) {
        trackingUrl = trackingUrl.replace('/en?', '/en/reverse?');
      }
      const effectiveOrderNum = shopifyOrderNumber || (cleanId.length < 8 ? cleanId : null) || baseNumber;
      const finalClickpostUrl = buildClickPostTrackingUrl(waybill, cpId, isReverse, referenceNumber || effectiveOrderNum) || trackingUrl;

      // Cache updated status to Mongo order_statuses
      if (db && (waybill || trackingResult)) {
        try {
          const latestStatusObj = trackingResult?.latest_status || null;
          const liveBucket = latestStatusObj?.clickpost_status_bucket;
          const liveDesc = String(latestStatusObj?.clickpost_status_description || latestStatusObj?.status || '');
          const isLiveDelivered = isDeliveredScan(liveBucket, liveDesc);
          const isLiveCancelled = Number(liveBucket) === 8 || /\bcancell?ed\b/i.test(liveDesc) || /\bcancell?ed\b/i.test(String(latestStatusObj?.status || ''));
          const liveStatusVal = isLiveDelivered
            ? 'Delivered'
            : (Number(liveBucket) === 4 || liveDesc.toLowerCase().replace(/[^a-z]/g, '').includes('outfordelivery')
                ? 'OutForDelivery'
                : (Number(liveBucket) === 3 || liveDesc.toLowerCase().includes('transit')
                    ? 'InTransit'
                    : (isReverse ? 'In Transit' : (latestStatusObj?.status || 'Dispatched'))));
          const liveDescVal = isLiveDelivered
            ? (latestStatusObj?.remark || 'Shipment successfully delivered')
            : (latestStatusObj?.remark || liveDesc || (isReverse ? 'In Transit' : 'Processing'));

          const safeForwardCpId = (!isReverse && REVERSE_CP_IDS.has(Number(cpId)))
            ? defaultCpIdForCourier(courierName, false)
            : (cpId || defaultCpIdForCourier(courierName, false) || null);

          const cacheFilter = {
            $or: [
              { orderNumber: effectiveOrderNum },
              { orderNumber: cleanId },
              { orderNumber: baseNumber },
              { shopifyOrderId: shopifyOrderId || digitsOnly },
              { orderId: shopifyOrderId || digitsOnly },
              { documentNo: `#${effectiveOrderNum}` },
              { documentNo: `#${baseNumber}` },
              { documentNo: `#${cleanId}` }
            ]
          };

          await db.collection('order_statuses').updateOne(
            cacheFilter,
            {
              $set: {
                orderNumber: effectiveOrderNum,
                shopifyOrderId: shopifyOrderId || digitsOnly,
                documentNo: `#${effectiveOrderNum}`,
                ...(isReverse ? {
                  reverse_waybill: waybill || '0739630531',
                  reverse_courier_name: courierName || 'Sequel Reverse',
                  reverse_courier_partner_id: cpId || 165,
                  is_rvp: true,
                  isReverse: true,
                  reference_number: referenceNumber || `${effectiveOrderNum}RVP`
                } : {
                  clickpost_waybill: waybill,
                  waybill: waybill,
                  ...(courierName ? { courier_name: courierName } : {}),
                  ...(safeForwardCpId ? {
                    courier_partner_id: Number(safeForwardCpId),
                    clickpost_courier_partner_id: Number(safeForwardCpId),
                  } : {}),
                  is_rvp: false,
                  isReverse: false,
                  reference_number: referenceNumber || effectiveOrderNum
                }),
                ...(latestStatusObj ? {
                  clickpost_latest_status: latestStatusObj,
                  clickpost_status_bucket: liveBucket,
                  clickpost_status_description: liveDesc,
                  // Never let a cancelled courier AWB/shipment mark the Shopify order as Cancelled
                  ...(!isLiveCancelled ? {
                    status: liveStatusVal,
                    reason_status_description: liveDescVal
                  } : {})
                } : {}),
                clickpost_tracking_url: finalClickpostUrl,
                updatedAt: new Date()
              }
            },
            { upsert: true }
          );

          // Self-healing fallback: if live ClickPost tracking confirms Delivered on a forward
          // shipment and the webhook never synced Shopify, mark Shopify Fulfilled + Delivered.
          if (isLiveDelivered && !isReverse && !isLiveCancelled && !customStatus?.shopify_delivered_sync?.ok) {
            const syncOrderNum = [effectiveOrderNum, shopifyOrderNumber, baseNumber, cleanId]
              .map((v) => String(v || '').replace(/^[#\s]+/, '').trim())
              .find((v) => /^\d+$/.test(v));
            if (syncOrderNum) {
              markShopifyOrderDelivered({
                orderNumber: syncOrderNum,
                waybill,
                courierName: courierName || 'Sequel',
                trackingUrl: finalClickpostUrl || trackingUrl || '',
                deliveredAt: latestStatusObj?.timestamp || latestStatusObj?.created_at || null,
              })
                .then(async (result) => {
                  await db.collection('order_statuses').updateOne(
                    cacheFilter,
                    { $set: { shopify_delivered_sync: { ...result, waybill: String(waybill || ''), at: new Date() } } }
                  );
                })
                .catch(async (syncErr) => {
                  console.warn(`[Clickpost Track] Shopify delivered sync failed for #${syncOrderNum}:`, syncErr.message);
                });
            }
          }
        } catch (cacheErr) {
          console.warn('[Clickpost] Mongo order_statuses cache update error (non-fatal):', cacheErr.message);
        }
      }

      return {
        success: true,
        waybill,
        cpId,
        courierName: courierName || (isReverse ? 'Sequel Reverse' : 'Sequel'),
        isReverse: Boolean(isReverse || courierName?.toLowerCase().includes('reverse')),
        is_rvp: Boolean(isReverse || courierName?.toLowerCase().includes('reverse')),
        referenceNumber: referenceNumber || (isReverse ? `${effectiveOrderNum}RVP` : effectiveOrderNum),
        clickpostUrl: finalClickpostUrl,
        tracking: trackingResult
      };
    } catch (err) {
      console.error('[Clickpost] Error in /track/:orderId:', err);
      return reply.code(500).send({ error: 'Failed to fetch tracking details', message: err.message });
    }
  });

  // POST /api/clickpost/tracking-webhook
  // Listens to status updates pushed by ClickPost (both forward & reverse RVP)
  async function handleTrackingWebhook(request, reply) {
    reply.code(200).send({ success: true, message: 'Webhook acknowledged' });
    try {
      const payload = request.body || {};
      const waybill = payload.waybill || payload.awb || payload.tracking_number;
      const orderId = payload.order_id || payload.reference_number || payload.order_number || payload.additional?.order_id;
      const bucket = payload.status_bucket ?? payload.clickpost_status_bucket ?? payload.latest_status?.clickpost_status_bucket;
      const desc = payload.status_description || payload.clickpost_status_description || payload.latest_status?.clickpost_status_description || payload.latest_status?.status || payload.status;
      const latestStatus = payload.latest_status || (payload.status && typeof payload.status === 'object' ? payload.status : null) || (
        (bucket != null || desc)
          ? {
              status: payload.status || desc || '',
              remark: payload.remark || desc || '',
              location: payload.location || '',
              timestamp: payload.timestamp || payload.created_at || new Date().toISOString(),
              clickpost_status_bucket: bucket != null ? Number(bucket) : undefined,
              clickpost_status_description: desc || '',
            }
          : null
      );
      const isRvp = Boolean(payload.is_rvp || payload.additional?.is_rvp || /rvp$/i.test(String(orderId || '')) || String(payload.courier_name || '').toLowerCase().includes('reverse'));

      if (!waybill || !latestStatus) return;

      const db = fastify.mongo?.db;
      if (db) {
        const cleanOrderId = String(orderId || '').replace(/^[#\s]+/, '').trim();
        const baseOrderNumber = cleanOrderId.replace(/rvp$/i, '');

        const query = [
          { orderNumber: cleanOrderId },
          { orderNumber: baseOrderNumber },
          { documentNo: cleanOrderId },
          { documentNo: `#${cleanOrderId}` },
          { documentNo: `#${baseOrderNumber}` },
          { waybill: String(waybill) },
          { clickpost_waybill: String(waybill) },
          { reverse_waybill: String(waybill) }
        ];

        const existingRecord = await db.collection('order_statuses').findOne({ $or: query });

        const updateFields = {
          clickpost_latest_status: latestStatus,
          clickpost_status_bucket: bucket,
          clickpost_status_description: desc,
          updatedAt: new Date()
        };

        const isDelivered = isDeliveredScan(bucket, desc);
        const isShipmentCancelled = Number(bucket) === 8 || /\bcancell?ed\b/i.test(String(desc || '')) || /\bcancell?ed\b/i.test(String(latestStatus?.status || ''));
        const statusVal = isDelivered ? 'Delivered' : (Number(bucket) === 4 ? 'OutForDelivery' : (Number(bucket) === 3 ? 'InTransit' : 'Dispatched'));
        const descVal = isDelivered ? (latestStatus?.remark || 'Shipment successfully delivered') : (desc || latestStatus?.remark || 'In Transit');

        if (isRvp) {
          updateFields.is_rvp = true;
          updateFields.isReverse = true;
          updateFields.reverse_waybill = String(waybill);
          updateFields.reverse_courier_name = payload.courier_name || payload.carrier_name || 'Sequel Reverse';
          updateFields.reverse_courier_partner_id = payload.courier_partner_id || payload.cp_id || 165;
          updateFields.reference_number = cleanOrderId;
          if (!isShipmentCancelled) {
            updateFields.status = desc || 'In Transit';
          }
        } else {
          updateFields.waybill = String(waybill);
          updateFields.clickpost_waybill = String(waybill);
          const fwdCpId = payload.courier_partner_id || payload.cp_id || payload.additional?.courier_partner_id;
          if (fwdCpId && Number(fwdCpId) !== 165) {
            updateFields.courier_partner_id = Number(fwdCpId);
            updateFields.clickpost_courier_partner_id = Number(fwdCpId);
          }
          if (payload.courier_name || payload.carrier_name) {
            updateFields.courier_name = payload.courier_name || payload.carrier_name;
          }
          if (!isShipmentCancelled) {
            updateFields.status = statusVal;
            updateFields.reason_status_description = descVal;
          }
        }

        await db.collection('order_statuses').updateOne(
          { $or: query },
          {
            $set: updateFields,
            $push: {
              clickpost_scans: latestStatus
            }
          },
          { upsert: true }
        );
        console.log(`[Clickpost Webhook] Updated tracking for waybill ${waybill} (${isRvp ? 'Reverse RVP' : 'Forward'})`);

        // Forward shipment delivered → mark the Shopify order Fulfilled + Delivered (once).
        if (isDelivered && !isRvp && !isShipmentCancelled && !existingRecord?.shopify_delivered_sync?.ok) {
          const shopifyOrderNumber = [existingRecord?.orderNumber, baseOrderNumber, cleanOrderId]
            .map((v) => String(v || '').replace(/^[#\s]+/, '').trim())
            .find((v) => /^\d+$/.test(v));
          markShopifyOrderDelivered({
            orderNumber: shopifyOrderNumber,
            waybill,
            courierName: payload.courier_name || payload.carrier_name || existingRecord?.courier_name || '',
            trackingUrl: existingRecord?.tracking_url || payload.tracking_url || buildClickPostTrackingUrl(waybill, payload.courier_partner_id || payload.cp_id || null),
            deliveredAt: latestStatus?.timestamp || latestStatus?.created_at || payload.timestamp || null,
          })
            .then(async (result) => {
              await db.collection('order_statuses').updateOne(
                { $or: query },
                { $set: { shopify_delivered_sync: { ...result, waybill: String(waybill), at: new Date() } } }
              );
              if (result.ok) {
                console.log(`[Clickpost Webhook] Shopify order #${shopifyOrderNumber} marked Fulfilled + Delivered`);
              } else {
                console.warn(`[Clickpost Webhook] Shopify delivered sync skipped: ${result.skipped}`);
              }
            })
            .catch(async (syncErr) => {
              console.error(`[Clickpost Webhook] Shopify delivered sync failed for #${shopifyOrderNumber}:`, syncErr.message);
              await db.collection('order_statuses').updateOne(
                { $or: query },
                { $set: { shopify_delivered_sync: { ok: false, error: syncErr.message, waybill: String(waybill), at: new Date() } } }
              ).catch(() => {});
            });
        }

        // Forward to GCP WebEngage Order Status Webhook Cloud Function
        const expectedDateRaw =
          payload.edd ||
          payload.expected_delivery_date ||
          existingRecord?.expected_delivery_date ||
          existingRecord?.targetDispatchDate;
        const isEarlyDelivery = Boolean(
          isDelivered &&
          !isRvp &&
          expectedDateRaw &&
          !Number.isNaN(new Date(expectedDateRaw).getTime()) &&
          Date.now() < new Date(expectedDateRaw).getTime()
        );
        const eventName = resolveClickpostEventName({
          bucket,
          desc,
          remark: latestStatus?.remark || latestStatus?.status,
          isRvp,
          isEarlyDelivery,
          explicitEventName: payload.event_name || payload.eventName || "",
        });

        const gcpPayload = {
          ...payload,
          event_name: eventName,
          eventName: eventName,
          order_id: orderId || existingRecord?.orderNumber || existingRecord?.documentNo,
          order_number: orderId || existingRecord?.orderNumber || existingRecord?.documentNo,
          mobile: existingRecord?.mobile || payload.mobile || payload.phone || payload.drop_phone_number,
          customer_name: existingRecord?.partyName || payload.customer_name,
          waybill: waybill,
          status_bucket: bucket,
          status_description: desc,
          latest_status: latestStatus,
          is_rvp: isRvp,
          tracking_url: existingRecord?.tracking_url || payload.tracking_url,
          source: 'lucira-backend-clickpost'
        };

        forwardOrderStatusEventToGcp(gcpPayload);

        // Also notify the dedicated GCP ClickPost -> Shopify Delivered sync service
        // (loop-safe: skips if the webhook already originated from that service).
        if (isDelivered && !isRvp && !isShipmentCancelled && payload?.source !== 'gcp-clickpost-shopify-sync') {
          forwardDeliveredToGcpShopifySync({
            order_id: orderId || existingRecord?.orderNumber || existingRecord?.documentNo,
            waybill: waybill || '',
            courier_name: payload.courier_name || payload.carrier_name || existingRecord?.courier_name || '',
            tracking_url: existingRecord?.tracking_url || payload.tracking_url || '',
            status_bucket: 6,
            status_description: desc || 'Delivered',
            timestamp: latestStatus?.timestamp || latestStatus?.created_at || payload.timestamp || null,
            is_rvp: false,
          });
        }
      }
    } catch (err) {
      console.error('[Clickpost Webhook] Error processing webhook:', err);
    }
  }

  // POST /api/clickpost/tracking-webhook — ClickPost tracking updates
  fastify.post('/tracking-webhook', handleTrackingWebhook);

  // Compatibility alias for the older master route name (previously returned
  // without processing anything).
  fastify.post('/webhook', handleTrackingWebhook);

  // POST /api/clickpost/test-sync-order
  // Development & Testing helper:
  // Creates a test shipment in ClickPost (or links a given waybill) and saves it to MongoDB
  fastify.post('/test-sync-order', async (request, reply) => {
    try {
      const { orderNumber, waybill: manualWaybill, courierName } = request.body || {};

      if (!orderNumber) {
        return reply.code(400).send({ error: 'orderNumber is required (e.g. \'2905\' or \'LUCIRA-TEST-001\')' });
      }

      const cleanOrderNumber = String(orderNumber).replace(/^[#\s]+/, '').trim();
      let waybill = manualWaybill;
      let courierPartnerId = 5;
      let resolvedCourierName = courierName || 'Bluedart';
      let clickpostResponse = null;

      // If no waybill provided, create a test order in ClickPost Sandbox
      if (!waybill) {
        const testPayload = {
          pickup_info: {
            pickup_name: 'Lucira Jewelry Test',
            pickup_address: 'Lucira HQ Test Hub',
            pickup_city: 'Mumbai',
            pickup_state: 'Maharashtra',
            pickup_pincode: '400062',
            pickup_country: 'India',
            pickup_phone: '9967337489',
            email: 'tech@lucirajewelry.com',
            pickup_time: new Date(Date.now() + 86400000).toISOString()
          },
          drop_info: {
            drop_name: 'Customer Test',
            drop_address: 'Customer Address Test',
            drop_city: 'Mumbai',
            drop_state: 'Maharashtra',
            drop_pincode: '400001',
            drop_country: 'IN',
            drop_phone: '9999999999',
            drop_email: 'customer@example.com'
          },
          shipment_details: {
            order_id: cleanOrderNumber,
            reference_number: cleanOrderNumber,
            order_type: 'PREPAID',
            invoice_value: 1500,
            invoice_number: `INV-${cleanOrderNumber}`,
            invoice_date: new Date().toISOString().split('T')[0],
            length: 15,
            breadth: 10,
            height: 5,
            weight: 500,
            cod_value: 0,
            courier_partner: 5,
            account_code: 'Bluedart Lucira',
            delivery_type: 'FORWARD',
            items: [
              {
                sku: `SKU-${cleanOrderNumber}`,
                price: 1500,
                weight: 500,
                quantity: 1,
                description: 'Fine Jewelry Item'
              }
            ]
          },
          additional: {
            async: false,
            label: true,
            channel_name: 'Shopify',
            is_fragile: true,
            is_dangerous: false
          }
        };

        const cpResponse = await fetch(`https://www.clickpost.in/api/v3/create-order/?key=${CLICKPOST_KEY}&username=${CLICKPOST_USERNAME}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(testPayload)
        });

        clickpostResponse = await cpResponse.json();

        if (cpResponse.ok && clickpostResponse.meta?.success) {
          waybill = clickpostResponse.result?.waybill;
          courierPartnerId = clickpostResponse.result?.courier_partner_id || 5;
          resolvedCourierName = clickpostResponse.result?.courier_name || resolvedCourierName;
        } else {
          return reply.code(400).send({
            error: 'Failed to create order in ClickPost',
            details: clickpostResponse
          });
        }
      }

      // Save waybill to MongoDB order_statuses so /api/clickpost/track/:orderId finds it immediately
      const db = fastify.mongo?.db;
      if (db) {
        await db.collection('order_statuses').updateOne(
          {
            $or: [
              { orderNumber: cleanOrderNumber },
              { documentNo: cleanOrderNumber },
              { documentNo: `#${cleanOrderNumber}` }
            ]
          },
          {
            $set: {
              orderNumber: cleanOrderNumber,
              documentNo: cleanOrderNumber,
              clickpost_waybill: waybill,
              waybill: waybill,
              clickpost_courier_partner_id: courierPartnerId,
              courier_name: resolvedCourierName,
              status: 'In Transit',
              reason_status_description: 'In Transit',
              updatedAt: new Date()
            }
          },
          { upsert: true }
        );
      }

      return {
        success: true,
        message: `Order #${cleanOrderNumber} synced with ClickPost test tracking successfully!`,
        orderNumber: cleanOrderNumber,
        waybill,
        courierName: resolvedCourierName,
        trackingTestUrl: `/api/clickpost/track/${cleanOrderNumber}`,
        frontendOrderUrl: `/admin/orders/${cleanOrderNumber}`,
        clickpostResult: clickpostResponse?.result || null
      };
    } catch (err) {
      console.error('[Clickpost Test Sync] Error:', err);
      return reply.code(500).send({ error: err.message });
    }
  });
}

module.exports = routes;

