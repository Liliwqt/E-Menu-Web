"""Verified QR Ph checkout, stock reservations, and PayMongo settlement."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from dataclasses import dataclass

from fastapi import HTTPException
from touchorders_core.api.paymongo_accounts import PayMongoAccounts, ProviderUnavailable, provider_id
from touchorders_core.api.merchant_onboarding import MerchantOnboarding
from touchorders_core.api.payment_checkout import CheckoutOperations
from touchorders_core.api.payment_refunds import RefundOperations
from touchorders_core.api.payment_validation import FINAL_STATES, RESERVATION_MS, qr_image

from touchorders_core.api.orders import (
    FirebaseOrderService,
)

@dataclass(frozen=True)
class PayMongoCheckout:
    intent_id: str
    payment_method_id: str
    qr_image: str
    expires_at: int
    status: str = "awaiting_payment"


class PayMongoClient(PayMongoAccounts):
    """Small server-only PayMongo client. Secret keys never reach either client app."""

    def __init__(self, secret_key: str, base_url: str = "https://api.paymongo.com/v1") -> None:
        self.secret_key = secret_key.strip()
        if not self.secret_key.startswith(("sk_live_", "sk_test_")) or any(ord(c) < 33 for c in self.secret_key):
            raise ValueError("Invalid PayMongo secret key format")
        self.mode = "live" if self.secret_key.startswith("sk_live_") else "test"
        self.base_url = base_url.strip().rstrip("/")
        parsed = urlsplit(self.base_url)
        if (parsed.scheme != "https" or parsed.hostname != "api.paymongo.com" or parsed.port not in {None, 443}
                or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in {"", "/v1"}):
            raise ValueError("PayMongo credentials may only be sent to the official HTTPS API")
        self.base_url = "https://api.paymongo.com/v1"
        self.api_origin = self.base_url.removesuffix("/v1")

    def _request(self, method: str, path: str, *, account_id: str | None = None, payload: dict | None = None,
                 idempotency_key: str | None = None) -> dict:
        body = json.dumps(payload).encode() if payload is not None else None
        url = self.api_origin + path if path.startswith("/v2/") else self.base_url + path
        request = urllib.request.Request(url, data=body, method=method)
        request.add_header("Authorization", "Basic " + base64.b64encode((self.secret_key + ":").encode()).decode())
        request.add_header("Accept", "application/json")
        request.add_header("Content-Type", "application/json")
        if account_id:
            request.add_header("Account-ID", provider_id(account_id, "org_"))
        if idempotency_key:
            request.add_header("Idempotency-Key", idempotency_key)
        try:
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args, **kwargs):
                    return None
            with urllib.request.build_opener(NoRedirect).open(request, timeout=20) as response:
                raw = response.read(2_000_001)
                if len(raw) > 2_000_000:
                    raise ProviderUnavailable()
                return json.loads(raw.decode())
        except urllib.error.HTTPError as exc:
            raise ProviderUnavailable(exc.code) from None
        except (OSError, ValueError) as exc:
            raise ProviderUnavailable() from None

    def create_qr_checkout(self, *, account_id: str, order_id: str, amount_centavos: int,
                           description: str, expires_at: int, metadata: dict[str, str],
                           attempt: int = 1, operation: dict | None = None, checkpoint=None) -> PayMongoCheckout:
        operation = operation or {}
        checkpoint = checkpoint or (lambda **facts: None)
        # The parent key serves multiple child businesses; provider keys must include scope.
        scope = hashlib.sha256(json.dumps([self.mode, account_id, metadata.get("company_id"),
                                          metadata.get("branch_id")], separators=(",", ":")).encode()).hexdigest()[:24]
        key_suffix = f"{scope}-{order_id}-{attempt}"
        intent_id = operation.get("providerIntentId")
        intent = self.retrieve_intent(account_id=account_id, intent_id=intent_id) if intent_id else self._request("POST", "/payment_intents", account_id=account_id,
            idempotency_key=f"touchorders-intent-{key_suffix}", payload={"data": {"attributes": {
                "amount": amount_centavos, "payment_method_allowed": ["qrph"], "currency": "PHP",
                "description": description, "metadata": metadata,
            }}})
        intent_id = provider_id(intent["data"]["id"], "pi_")
        checkpoint(providerIntentId=intent_id)
        client_key = (intent.get("data", {}).get("attributes") or {}).get("client_key")
        if not client_key:
            raise RuntimeError("PayMongo did not return a Payment Intent client key")
        method_id = operation.get("providerPaymentMethodId")
        attributes = intent.get("data", {}).get("attributes") or {}
        if method_id and attributes.get("status") in {"awaiting_next_action", "processing", "succeeded"}:
            image = qr_image(((attributes.get("next_action") or {}).get("code") or {}).get("image_url")) or ""
            status = "processing" if attributes["status"] in {"processing", "succeeded"} else "awaiting_payment"
            return PayMongoCheckout(intent_id, method_id, image, int(operation.get("expiresAt") or expires_at), status)
        method = {"data": {"id": method_id}} if method_id else self._request("POST", "/payment_methods", account_id=account_id,
            idempotency_key=f"touchorders-method-{key_suffix}", payload={"data": {"attributes": {
                "type": "qrph", "expiry_seconds": RESERVATION_MS // 1000,
            }}})
        method_id = provider_id(method["data"]["id"], "pm_")
        checkpoint(providerPaymentMethodId=method_id)
        attached_at = int(time.time() * 1000)
        checkpoint(attachStartedAt=int(operation.get("attachStartedAt") or attached_at))
        attached = self._request("POST", f"/payment_intents/{intent_id}/attach", account_id=account_id,
            idempotency_key=f"touchorders-attach-{key_suffix}",
            payload={"data": {"attributes": {"payment_method": method_id, "client_key": client_key}}})
        attributes = attached.get("data", {}).get("attributes", {})
        action = attributes.get("next_action") or {}
        code = action.get("code") or {}
        image = qr_image(code.get("image_url"))
        if not image:
            raise RuntimeError("PayMongo did not return a QR Ph image")
        # Expiry starts at attachment, not at the beginning of the three network calls.
        expires_at = (int(attributes["updated_at"]) * 1000 if attributes.get("updated_at") else
                      int(operation.get("attachStartedAt") or attached_at)) + RESERVATION_MS
        return PayMongoCheckout(intent_id, method_id, image, expires_at)

    def retrieve_intent(self, *, account_id: str, intent_id: str) -> dict:
        return self._request("GET", f"/payment_intents/{provider_id(intent_id, 'pi_')}", account_id=account_id)

    def create_refund(self, *, account_id: str, payment_id: str, amount_centavos: int,
                      reason: str, idempotency_key: str) -> dict:
        return self._request("POST", "/refunds", account_id=account_id,
            idempotency_key=idempotency_key, payload={"data": {"attributes": {
                "amount": amount_centavos, "payment_id": payment_id, "reason": reason,
            }}})


def verify_paymongo_signature(raw_body: bytes, signature: str, secret: str, *, now_seconds: int | None = None) -> bool:
    if not isinstance(signature, str) or len(signature) > 512 or len(raw_body) > 1_000_000:
        return False
    pairs = [part.strip().split("=", 1) for part in signature.split(",")]
    if any(len(pair) != 2 for pair in pairs) or len({p[0] for p in pairs}) != len(pairs):
        return False
    parts = dict(pairs)
    timestamp = parts.get("t")
    try:
        livemode = (json.loads(raw_body).get("data", {}).get("attributes", {}).get("livemode") is True)
    except (UnicodeDecodeError, ValueError, AttributeError):
        return False
    supplied = parts.get("li") if livemode else parts.get("te")
    if not timestamp or not re.fullmatch(r"[0-9]{1,12}", timestamp) or not re.fullmatch(r"[0-9a-f]{64}", supplied or ""):
        return False
    now = int(time.time()) if now_seconds is None else now_seconds
    if abs(now - int(timestamp)) > 300:
        return False
    expected = hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, supplied)


class FirebasePaymentService(CheckoutOperations, RefundOperations):
    def __init__(self, database, order_service: FirebaseOrderService, gateway: PayMongoClient | None,
                 *, linked_accounts_enabled: bool = False, onboarding_enabled: bool = False,
                 webhook_origin: str = "", parent_account_id: str = "", onboarding_webhook_secret: str = "",
                 clock=None) -> None:
        self.db = database
        self.orders = order_service
        self.gateway = gateway
        self.linked_accounts_enabled = linked_accounts_enabled
        self._clock = clock or (lambda: int(time.time() * 1000))
        self.onboarding = MerchantOnboarding(database, gateway, enabled=onboarding_enabled,
            origin=webhook_origin, parent_id=parent_account_id, parent_secret=onboarding_webhook_secret, clock=clock)

    def _now(self):
        return int(self._clock())

    def _connection(self, company):
        return self.db.reference(f"{self.onboarding.root}/{company}").get() or {}

    def ready(self) -> bool:
        if self.gateway is None:
            raise RuntimeError("PayMongo is not configured")
        self.db.reference("__touchorders_readiness__").get()
        return True

    def _is_owner(self, uid: str, company: str) -> bool:
        return self.db.reference(f"{company}/companyProfile/ownerUids/{uid}").get() is True

    def merchant_status(self, *, uid: str, company: str, branch: str) -> dict:
        status = self.onboarding.status(uid, company, branch, checkout_enabled=self.linked_accounts_enabled)
        entitlement = self.db.reference(f"billingEntitlements/{company}/{branch}").get() or {}
        active = (entitlement.get("plan") in {"basic", "starter", "premium"}
                  and entitlement.get("subscriptionStatus") in {"active", "trialing"}
                  and int(entitlement.get("periodEndAt") or 0) > self._now())
        if not active:
            status.update(available=False, checkoutAvailable=False, checkoutBlockedReason="This branch requires an active subscription for ordering.")
        return status

    def request_merchant_onboarding(self, *, uid: str, company: str, branch: str, email: str) -> dict:
        self.onboarding.start(uid, company, branch, email)
        return self.merchant_status(uid=uid, company=company, branch=branch)

    def refresh_merchant(self, *, uid, company, branch, cancel=False):
        self.onboarding.refresh(uid, company, branch, cancel=cancel)
        return self.merchant_status(uid=uid, company=company, branch=branch)

    def _merchant(self, company: str, *, recheck=False) -> dict:
        connection = self._connection(company)
        if (not self.gateway or not self.linked_accounts_enabled or self.onboarding.mode != "live"
                or connection.get("mode") != self.onboarding.mode or connection.get("status") != "ready"):
            raise HTTPException(503, "Verified QR Ph is not available for this business; use pay at counter")
        if not connection.get("accountId"):
            raise HTTPException(503, "The business payment account is incomplete")
        if recheck:
            self.onboarding.verify_checkout_connection(company, connection)
        return connection

    def handle_webhook(self, *, connection_id: str, raw_body: bytes, signature: str) -> None:
        if not isinstance(connection_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{3,160}", connection_id):
            raise HTTPException(404, "Unknown payment connection")
        binding = self.db.reference(f"paymentConnectionIndex/{connection_id}").get()
        # Legacy string indexes remain stored but need operator verification first.
        if not isinstance(binding, dict) or binding.get("mode") != self.onboarding.mode:
            raise HTTPException(404, "Unknown payment connection")
        company = binding.get("companyId")
        connection = self._connection(company)
        if connection.get("connectionId") != connection_id or connection.get("accountId") != binding.get("accountId"):
            raise HTTPException(401, "Payment connection does not match")
        secret = connection.get("webhookSecret")
        if not secret or not verify_paymongo_signature(raw_body, signature, secret, now_seconds=self._now() // 1000):
            raise HTTPException(401, "Invalid webhook signature")
        event = json.loads(raw_body)
        attributes = event.get("data", {}).get("attributes", {})
        if attributes.get("livemode") is not (binding["mode"] == "live"):
            raise HTTPException(401, "Webhook mode does not match")
        event_id = event.get("data", {}).get("id")
        if not isinstance(event_id, str) or not re.fullmatch(r"evt_[A-Za-z0-9_-]{1,128}", event_id):
            raise HTTPException(400, "Invalid payment event")
        event_ref = self.db.reference(f"paymentWebhookEvents/{connection_id}_{event_id}")
        if event_ref.get():
            return
        event_type = attributes.get("type")
        resource = attributes.get("data") or {}
        if not isinstance(resource, dict) or not isinstance(resource.get("attributes") or {}, dict):
            raise HTTPException(400, "Invalid payment event resource")
        intent_id = (resource.get("attributes") or {}).get("payment_intent_id") or resource.get("id")
        if not isinstance(intent_id, str) or not re.fullmatch(r"pi_[A-Za-z0-9_-]{1,128}", intent_id):
            return  # Ignore unrelated events; never persist their customer payloads.
        index = self.db.reference(f"paymentIntentIndex/{intent_id}").get() or {}
        if not index or event_type not in {"payment.paid", "payment.failed", "qrph.expired"}:
            return
        if index.get("companyId") == company and (not index.get("accountId") or not index.get("mode")):
            # Existing reservations predate scoped indexes. Verify the provider
            # intent through this child before accepting a legacy event.
            if not self.gateway:
                raise HTTPException(503, "Existing payment could not be verified")
            data = self.gateway.retrieve_intent(account_id=binding["accountId"], intent_id=intent_id).get("data") or {}
            provider_attributes = data.get("attributes") or {}
            metadata = provider_attributes.get("metadata") or {}
            if (data.get("id") != intent_id or provider_attributes.get("livemode") is not (binding["mode"] == "live")
                    or any(metadata.get(k) != index.get(v) for k, v in {
                        "company_id": "companyId", "branch_id": "branchId", "order_id": "orderId"}.items())):
                raise HTTPException(403, "Existing payment does not belong to this connection")
            index = {**index, "accountId": binding["accountId"], "mode": binding["mode"]}
        if index and (index.get("companyId") != company or index.get("accountId") != binding["accountId"]
                      or index.get("mode") != binding["mode"]):
            raise HTTPException(403, "Payment event does not belong to this connection")
        reported_account = resource.get("account_id") or (resource.get("attributes") or {}).get("account_id")
        if reported_account and reported_account != binding["accountId"]:
            raise HTTPException(403, "Payment event account does not match")
        if index and event_type in {"payment.paid", "payment.failed", "qrph.expired"}:
            self._reconcile(index["companyId"], index["branchId"], index["orderId"], expected_intent=intent_id)
        event_ref.set({"receivedAt": int(time.time() * 1000), "type": event_type,
                       "companyId": index.get("companyId", ""), "branchId": index.get("branchId", "")})
