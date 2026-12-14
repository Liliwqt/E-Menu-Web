"""Allowlisted provider facts used to confirm a payment, never client assertions."""
from __future__ import annotations

import base64
import re

from fastapi import HTTPException

FINAL_STATES = {"paid", "expired", "cancelled", "failed", "refunded"}
RESERVATION_MS = 5 * 60 * 1000
LEASE_MS = 2 * 60 * 1000
# Provider idempotency expires after 24 hours. Stop automatic replay well before it.
REPLAY_MS = 23 * 60 * 60 * 1000


def qr_image(value):
    """Only bounded, embedded raster images; no remote trackers or active content."""
    if not isinstance(value, str) or len(value) > 1_000_000:
        return None
    if not re.fullmatch(r"data:image/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}", value):
        return None
    try:
        raster = base64.b64decode(value.split(",", 1)[1], validate=True)
    except ValueError:
        return None
    if value.startswith("data:image/png;") and not raster.startswith(b"\x89PNG\r\n\x1a\n"):
        return None
    if value.startswith("data:image/jpeg;") and not raster.startswith(b"\xff\xd8\xff"):
        return None
    return value


def intent_facts(payload, reservation, index):
    """Reject wrong scope, mode or money before interpreting provider status."""
    data = payload.get("data") if isinstance(payload, dict) else None
    attrs = data.get("attributes") if isinstance(data, dict) else None
    if not isinstance(attrs, dict):
        raise HTTPException(503, "Payment verification is incomplete; the order remains pending")
    metadata = attrs.get("metadata") or {}
    expected = {"company_id": index["companyId"], "branch_id": index["branchId"],
                "order_id": reservation["orderId"]}
    if index.get("version") == 2 or "attempt" in metadata:
        expected["attempt"] = str(reservation.get("attempt", 1))
    if (data.get("id") != reservation.get("providerIntentId")
            or type(attrs.get("amount")) is not int or attrs["amount"] != reservation["amountCentavos"]
            or attrs.get("currency") != "PHP" or attrs.get("livemode") is not (index["mode"] == "live")
            or not isinstance(metadata, dict) or any(metadata.get(k) != v for k, v in expected.items())):
        raise HTTPException(403, "Payment verification does not match this order")
    status = attrs.get("status")
    if status not in {"awaiting_payment_method", "awaiting_next_action", "processing", "succeeded"}:
        raise HTTPException(503, "Payment status is unrecognized; the order remains pending")
    payment_id = None
    if status == "succeeded":
        records = attrs.get("payments")
        if not isinstance(records, list):
            raise HTTPException(503, "Confirmed payment details are incomplete; the order remains pending")
        paid = [p for p in records if isinstance(p, dict)
                and isinstance(p.get("attributes"), dict) and p["attributes"].get("status") == "paid"]
        if len(paid) != 1:
            raise HTTPException(503, "Confirmed payment details are incomplete; the order remains pending")
        payment, values = paid[0], paid[0]["attributes"]
        if (not re.fullmatch(r"pay_[A-Za-z0-9_-]{1,128}", str(payment.get("id", "")))
                or type(values.get("amount")) is not int or values["amount"] != reservation["amountCentavos"]
                or values.get("currency") != "PHP" or values.get("livemode") is not (index["mode"] == "live")
                or values.get("payment_intent_id") != data["id"]):
            raise HTTPException(403, "Confirmed payment does not match this order")
        payment_id = payment["id"]
    return status, payment_id, attrs
