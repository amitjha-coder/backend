"""
dgrp-events: Lock & Key (DGRP) events -> WebEngage.

Cloud Run function (Python, functions-framework). Entry point: dgrp_events

The Lucira backend POSTs flat JSON here (fire-and-forget, same pattern as the
order-status webhook). This function:
  1. checks the shared secret (X-Webhook-Secret) against DGRP_EVENTS_SECRET (required),
  2. creates/updates the WebEngage user (CUID = +91XXXXXXXXXX, same as the website),
  3. sends ONE WebEngage event, "DGRP Customer Status" (like the ClickPost order-status event),
     with the status inside eventData: customer_status (e.g. "payment_reminder") and
     customer_status_description (e.g. "Payment Reminder"). Journeys filter on customer_status.
  4. uses an IST eventTime and a de-duplication x-request-id.

Request body (POST, JSON):
  {
    "event": "booking_confirmed",            # required, see EVENTS below
    "mobile": "9876543210",                  # required (any Indian format)
    "customer_name": "Asha Rao",             # optional, or first_name / last_name
    "email": "asha@example.com",             # optional
    "plan_code": "DGRP-1234",                # optional event attributes, see fields below
    "advance_amount": 4206, "monthly_installment": 6309, "next_due_date": "2026-12-23T10:00:00Z",
    ...
  }

Environment variables:
  WEBENGAGE_LICENSE_CODE  required
  WEBENGAGE_API_KEY       required (REST API key, sent as "Authorization: Bearer ...")
  WEBENGAGE_API_HOST      optional, default https://api.in.webengage.com (India data center)
  DGRP_EVENTS_SECRET      required; callers must send it as X-Webhook-Secret (requests are refused
                          while it is not set, so nobody can trigger messages through the public URL)
  UPSERT_USER             optional, "false" to skip the users API call (default true)
  WEBENGAGE_EVENT_NAME    optional, default "DGRP Customer Status"
"""

import hashlib
import hmac
import json
import logging
import os
import re
import time
from datetime import datetime, timedelta, timezone

import functions_framework
import requests

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("dgrp-events")

IST = timezone(timedelta(hours=5, minutes=30))
TIMEOUT_SECONDS = 10
MAX_ATTEMPTS = 3

# Every DGRP update goes to WebEngage as this one event; the status travels in eventData.
EVENT_NAME = os.environ.get("WEBENGAGE_EVENT_NAME", "DGRP Customer Status")

# customer_status values accepted from the backend -> customer_status_description
# (PRD v2.0 notification matrix row numbers in the comments).
EVENTS = {
    "booking_confirmed": "Booking Confirmed",   # 1  on enrollment
    "payment_reminder": "Payment Reminder",     # 2-4 T-7 / T-3 / T-1 (send days_to_due)
    "payment_success": "Payment Success",       # 5  on each payment
    "payment_missed": "Payment Missed",         # 6-7 T+1 / T+3 (send days_overdue)
    "default_warning": "Default Warning",       # 8  last day to keep the locked rate
    "default_applied": "Default Applied",       # 9  day after that deadline
    "dip_alert": "Dip Alert",                   # 10 gold below locked rate
    "preclose_success": "Preclose Success",     # 11 full payment by pre-close
    "plan_completed": "Plan Completed",         # 11 all installments paid
    "collection_ready": "Collection Ready",     # 12 piece ready
    "plan_cancelled": "Plan Cancelled",         # 14 on cancellation
}

NUMBER_FIELDS = {
    "locked_gold_rate", "current_gold_rate", "closing_gold_rate", "original_price",
    "advance_amount", "monthly_installment", "tenure_months", "total_paid", "amount_pending",
    "payment_amount", "installment_number", "installments_paid", "installments_total",
    "next_due_amount", "gold_savings", "metal_weight", "refund_amount", "cancellation_fee",
    "days_to_due", "days_overdue", "grace_days",
}
DATE_FIELDS = {"booking_date", "next_due_date", "tenure_end_date", "paid_at", "cancelled_at", "default_date"}
STRING_FIELDS = {
    "plan_code", "plan_id", "order_number", "shopify_order_name", "product_title", "product_sku",
    "product_image", "product_url", "metal_purity", "metal_color", "product_type", "plan_status",
    "installment_label", "cancel_reason", "free_gift_title", "plan_url", "pay_url", "source",
}
# Never forwarded as event attributes (identity fields go to the user profile instead).
IDENTITY_FIELDS = {"event", "customer_status", "mobile", "phone", "email", "customer_name", "first_name", "last_name", "dedupe_key"}


def to_e164(phone):
    """Same rules as the website's toE164: Indian numbers -> +91XXXXXXXXXX, else ''."""
    if phone is None:
        return ""
    raw = str(phone).strip()
    if raw.startswith("+") and not raw.startswith("+91") and not raw.startswith("+0"):
        digits = re.sub(r"\D", "", raw)
        return f"+{digits}" if 8 <= len(digits) <= 15 else ""
    digits = re.sub(r"\D", "", raw)
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    digits = digits.lstrip("0")
    if len(digits) > 10 and digits.startswith("91"):
        digits = digits[2:].lstrip("0")
    return f"+91{digits}" if re.fullmatch(r"[6-9]\d{9}", digits) else ""


def we_datetime(value):
    """Any ISO date/time (or epoch ms) -> WebEngage format yyyy-MM-ddTHH:mm:ss+0530, else None."""
    if value in (None, ""):
        return None
    try:
        if isinstance(value, (int, float)):
            dt = datetime.fromtimestamp(value / 1000 if value > 1e11 else value, tz=timezone.utc)
        else:
            dt = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=IST)
        return dt.astimezone(IST).strftime("%Y-%m-%dT%H:%M:%S%z")
    except (ValueError, OverflowError, OSError):
        return None


def to_number(value):
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return int(n) if n.is_integer() else round(n, 2)


def build_event_data(body):
    data = {}
    for key, value in body.items():
        if key in IDENTITY_FIELDS or value in (None, ""):
            continue
        if key in NUMBER_FIELDS:
            n = to_number(value)
            if n is not None:
                data[key] = n
        elif key in DATE_FIELDS:
            d = we_datetime(value)
            if d:
                data[key] = d
        elif key in STRING_FIELDS:
            data[key] = str(value)[:999]
        elif isinstance(value, bool):
            data[key] = value
        # Unknown keys are dropped so stray payload fields never pollute WebEngage.
    return data


def split_name(body):
    first = str(body.get("first_name") or "").strip()
    last = str(body.get("last_name") or "").strip()
    if not first and body.get("customer_name"):
        parts = str(body["customer_name"]).strip().split(" ", 1)
        first = parts[0]
        last = last or (parts[1] if len(parts) > 1 else "")
    return first, last


def we_post(path, payload, request_id=None):
    """POST to the WebEngage REST API with retries on 429/5xx. Returns (ok, status_code, text)."""
    host = os.environ.get("WEBENGAGE_API_HOST", "https://api.in.webengage.com").rstrip("/")
    license_code = os.environ["WEBENGAGE_LICENSE_CODE"]
    url = f"{host}/v1/accounts/{license_code}/{path}"
    headers = {
        "Authorization": f"Bearer {os.environ['WEBENGAGE_API_KEY']}",
        "Content-Type": "application/json",
    }
    if request_id:
        headers["x-request-id"] = request_id

    status, text = 0, ""
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            res = requests.post(url, headers=headers, json=payload, timeout=TIMEOUT_SECONDS)
            status, text = res.status_code, res.text[:500]
            if res.status_code < 300:
                return True, status, text
            if res.status_code != 429 and res.status_code < 500:
                break  # bad request / auth: retrying will not help
        except requests.RequestException as err:
            status, text = 0, str(err)
        if attempt < MAX_ATTEMPTS:
            time.sleep(0.5 * 2 ** (attempt - 1))
    return False, status, text


def json_response(payload, status=200):
    return (json.dumps(payload), status, {"Content-Type": "application/json"})


@functions_framework.http
def dgrp_events(request):
    if request.method == "GET":
        return json_response({"ok": True, "service": "dgrp-events", "events": sorted(EVENTS)})
    if request.method != "POST":
        return json_response({"ok": False, "error": "Method not allowed"}, 405)

    # Fail closed: without a configured secret nobody may send events (they trigger customer
    # WhatsApp / SMS journeys). Constant-time comparison.
    secret = os.environ.get("DGRP_EVENTS_SECRET", "")
    if not secret:
        log.error("DGRP_EVENTS_SECRET is not configured; refusing request")
        return json_response({"ok": False, "error": "Events endpoint is not configured"}, 500)
    provided = request.headers.get("X-Webhook-Secret", "")
    if not hmac.compare_digest(provided.encode("utf-8"), secret.encode("utf-8")):
        return json_response({"ok": False, "error": "Unauthorized"}, 401)

    if not os.environ.get("WEBENGAGE_LICENSE_CODE") or not os.environ.get("WEBENGAGE_API_KEY"):
        log.error("WEBENGAGE_LICENSE_CODE / WEBENGAGE_API_KEY not configured")
        return json_response({"ok": False, "error": "WebEngage is not configured"}, 500)

    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return json_response({"ok": False, "error": "Body must be a JSON object"}, 400)

    # The backend sends the status as "event" (customer_status is also accepted).
    event_key = str(body.get("event") or body.get("customer_status") or "").strip()
    status_description = EVENTS.get(event_key)
    if not status_description:
        return json_response({"ok": False, "error": f"Unknown customer_status '{event_key}'", "events": sorted(EVENTS)}, 400)

    user_id = to_e164(body.get("mobile") or body.get("phone"))
    if not user_id:
        return json_response({"ok": False, "error": "A valid mobile number is required"}, 400)

    # 1) Keep the user profile reachable on SMS / WhatsApp / email (only fields we actually have).
    if os.environ.get("UPSERT_USER", "true").lower() != "false":
        first, last = split_name(body)
        user = {"userId": user_id, "phone": user_id}
        if first:
            user["firstName"] = first
        if last:
            user["lastName"] = last
        if body.get("email"):
            user["email"] = str(body["email"]).strip()
        ok, status, text = we_post("users", user)
        if not ok:
            log.warning("User upsert failed for %s: %s %s", event_key, status, text)

    # 2) Send the event. Same event + plan + installment + day => same request id, so
    #    backend retries within 4 hours do not create duplicate events in WebEngage.
    now = datetime.now(IST)
    dedupe = "|".join(str(x) for x in (
        event_key, body.get("plan_code") or body.get("order_number") or user_id,
        body.get("installment_number", ""), body.get("dedupe_key") or now.strftime("%Y-%m-%d"),
    ))
    request_id = hashlib.sha1(dedupe.encode("utf-8")).hexdigest()

    event_data = {
        "customer_status": event_key,
        "customer_status_description": status_description,
        **build_event_data(body),
    }
    event = {
        "userId": user_id,
        "eventName": EVENT_NAME,
        "eventTime": now.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "eventData": event_data,
    }
    ok, status, text = we_post("events", event, request_id=request_id)
    if not ok:
        log.error("%s (%s) failed for plan %s: %s %s", EVENT_NAME, event_key, body.get("plan_code"), status, text)
        return json_response({"ok": False, "event": EVENT_NAME, "customer_status": event_key,
                              "webengage_status": status, "error": text}, 502)

    log.info("Sent %s (%s) for plan %s", EVENT_NAME, event_key, body.get("plan_code"))
    return json_response({"ok": True, "event": EVENT_NAME, "customer_status": event_key,
                          "user_id": user_id, "webengage_status": status})
