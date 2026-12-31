/**
 * ClickPost / ERP / Checkout -> GCP WebEngage Order Status Event Mapper & Forwarder
 *
 * Supported Events:
 *  - Payment Failure for COD order
 *  - reverse-pickup
 *  - Early Order Delivery
 *  - WIP-Order
 *  - Pick-Up-Cancelled
 *  - Out-For-Pick-Up
 *  - Out-For-Delivery
 *  - Failed-Delivery-Order
 *  - Complete-Reverse-Pick-Up-QC
 *  - Complete-Order-Shipped
 *  - Shipment-Picked-Up
 *  - RTO-received
 *  - RTO-initiated
 *  - Reverse-Pick-Up-Complete-Shipment
 */

const DEFAULT_GCP_URLS = [
  "https://clickpost-order-status-385594025448.asia-south1.run.app",
  "https://clickpost-order-status-webhook-385594025448.asia-south1.run.app",
];

const DEFAULT_GCP_SHOPIFY_SYNC_URL =
  "https://clickpost-shopify-delivered-sync-385594025448.asia-south1.run.app";

const CANONICAL_EVENTS = {
  "payment_failure_for_cod_order": "payment_failure_for_cod_order",
  "reverse_pickup": "reverse_pickup",
  "early_order_delivery": "early_order_delivery",
  "wip_order": "wip_order",
  "pick_up_cancelled": "pick_up_cancelled",
  "out_for_pick_up": "out_for_pick_up",
  "out_for_delivery": "out_for_delivery",
  "failed_delivery_order": "failed_delivery_order",
  "complete_reverse_pick_up_qc": "complete_reverse_pick_up_qc",
  "complete_order_shipped": "complete_order_shipped",
  "shipment_picked_up": "shipment_picked_up",
  "rto_received": "rto_received",
  "rto_initiated": "rto_initiated",
  "reverse_pick_up_complete_shipment": "reverse_pick_up_complete_shipment",
};

function normalizeEventToSnake(name) {
  if (!name) return null;
  const raw = String(name).trim().toLowerCase();
  const snake = raw.replace(/[\s\-]+/g, "_");
  if (CANONICAL_EVENTS[snake]) return CANONICAL_EVENTS[snake];
  if (snake.includes("payment_failure") && snake.includes("cod")) return "payment_failure_for_cod_order";
  return snake;
}

function resolveClickpostEventName({
  bucket,
  desc = "",
  remark = "",
  isRvp = false,
  isEarlyDelivery = false,
  isCodPaymentFailure = false,
  isWip = false,
  explicitEventName = "",
} = {}) {
  if (explicitEventName) return normalizeEventToSnake(explicitEventName);
  if (isCodPaymentFailure) return "payment_failure_for_cod_order";
  if (isWip) return "wip_order";

  const b = Number(bucket);
  const text = `${desc || ""} ${remark || ""}`.toLowerCase().replace(/[_-]+/g, " ");
  const compact = text.replace(/[^a-z0-9]/g, "");

  // 1. Reverse Pickup (RVP) lifecycle
  if (isRvp || compact.includes("reversepickup") || compact.includes("rvp")) {
    if (
      b === 6 ||
      compact.includes("completeshipment") ||
      (compact.includes("delivered") && !compact.includes("outfordelivery"))
    ) {
      return "reverse_pick_up_complete_shipment";
    }
    if (
      compact.includes("qc") ||
      compact.includes("qualitycheck") ||
      compact.includes("pickedup") ||
      b === 2
    ) {
      return "complete_reverse_pick_up_qc";
    }
    if (compact.includes("cancelled") || compact.includes("canceled") || compact.includes("pickupfailed")) {
      return "pick_up_cancelled";
    }
    if (compact.includes("outforpickup")) {
      return "out_for_pick_up";
    }
    return "reverse_pickup";
  }

  // 2. RTO lifecycle
  if (
    compact.includes("rtoreceived") ||
    compact.includes("rtodelivered") ||
    (b === 7 && compact.includes("deliver"))
  ) {
    return "rto_received";
  }
  if (b === 7 || compact.includes("rtoinitiated") || compact.includes("returntoorigin") || /\brto\b/.test(text)) {
    return "rto_initiated";
  }

  // 3. Pickup lifecycle
  if (
    compact.includes("pickupcancelled") ||
    compact.includes("pickupcanceled") ||
    compact.includes("pickupfailed") ||
    compact.includes("cancelledby")
  ) {
    return "pick_up_cancelled";
  }
  if (compact.includes("outforpickup")) {
    return "out_for_pick_up";
  }

  // 4. Delivery & NDR lifecycle
  if (
    b === 5 ||
    compact.includes("faileddelivery") ||
    compact.includes("undelivered") ||
    compact.includes("deliveryfailed") ||
    compact.includes("ndr")
  ) {
    return "failed_delivery_order";
  }
  if (b === 4 || compact.includes("outfordelivery") || compact.includes("outfordeliver")) {
    return "out_for_delivery";
  }
  if (b === 6 || (compact.includes("delivered") && !compact.includes("outfordelivery"))) {
    return isEarlyDelivery ? "early_order_delivery" : "complete_order_shipped";
  }

  // 5. Shipped / Picked Up / WIP
  if (compact.includes("pickedup") || compact.includes("shipmentpickedup") || b === 2) {
    return "shipment_picked_up";
  }
  if (
    b === 3 ||
    compact.includes("ordershipped") ||
    compact.includes("dispatched") ||
    compact.includes("readytoship") ||
    compact.includes("intransit") ||
    compact.includes("shipped")
  ) {
    return "complete_order_shipped";
  }
  if (compact.includes("pogenerated") || compact.includes("inprogress") || compact.includes("wip")) {
    return "wip_order";
  }

  return null;
}

function getGcpTargetUrls() {
  const configured = (process.env.GCP_ORDER_STATUS_WEBHOOK_URL || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  const all = new Set([...configured, ...DEFAULT_GCP_URLS]);
  return Array.from(all);
}

async function forwardOrderStatusEventToGcp(payload = {}) {
  const urls = getGcpTargetUrls();
  await Promise.allSettled(
    urls.map((url) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).catch((err) => {
        console.warn(`[GCP Order Status] Forward to ${url} failed (non-fatal):`, err.message);
      })
    )
  );
}

/**
 * Forwards ClickPost Delivered forward-shipment events to the dedicated GCP
 * Python Cloud Run service (`clickpost-shopify-delivered-sync`). Skips payloads
 * that originated from that service to prevent webhook loops.
 */
async function forwardDeliveredToGcpShopifySync(payload = {}) {
  if (payload?.source === "gcp-clickpost-shopify-sync") return;
  const url = String(process.env.GCP_CLICKPOST_SHOPIFY_SYNC_URL || DEFAULT_GCP_SHOPIFY_SYNC_URL).trim();
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, source: "lucira-backend-clickpost" }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.warn(`[GCP Shopify Delivered Sync] Forward to ${url} failed (non-fatal):`, err.message);
  }
}

module.exports = {
  resolveClickpostEventName,
  forwardOrderStatusEventToGcp,
  forwardDeliveredToGcpShopifySync,
  DEFAULT_GCP_SHOPIFY_SYNC_URL,
};
