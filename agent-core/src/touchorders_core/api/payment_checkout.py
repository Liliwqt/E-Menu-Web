"""Durable QR reservations. Provider calls always happen outside transactions."""
from __future__ import annotations

import copy
import hashlib
import json
from uuid import uuid4

from fastapi import HTTPException

from touchorders_core.api.orders import _stock, decrement_inventory, price_order, restore_inventory, validate_branch_id
from touchorders_core.api.payment_validation import FINAL_STATES, LEASE_MS, REPLAY_MS, RESERVATION_MS, intent_facts, qr_image
from touchorders_core.observability.logging import get_logger

logger = get_logger(__name__)

_SETTLED_CHECKOUT = {"paid", "refunded"}
_SETTLED_ORDER = {"PAID_CONFIRMED", "REFUND_PENDING", "REFUNDED"}


def _owned_paid_order(order, uid):
    return (isinstance(order, dict) and order.get("submittedByUid") == uid
            and order.get("paymentMethod") == "QRPH" and order.get("paymentStatus") in _SETTLED_ORDER)


def _status_required(code, detail):
    # An existing payment may be settled. Never signal the kiosk to abandon
    # this order and start a new payment just because this retry was rejected.
    return HTTPException(409, detail, headers={
        "X-Payment-Operation": "status-required", "X-Payment-Error": code,
        "Cache-Control": "no-store", "Pragma": "no-cache"})


def _require_original_cart(fingerprint, *stored):
    known = [digest for digest in stored if isinstance(digest, str) and digest]
    if not known:
        raise _status_required("cart-fingerprint-unavailable",
                               "The original cart cannot be verified. Check this order's existing payment status.")
    if any(digest != fingerprint for digest in known):
        raise _status_required("cart-mismatch",
                               "This order ID belongs to a different cart. Check the original order's payment status.")


def _size_records(branch, category, item):
    node = branch
    for key in ("inventory", category, item, "sizes"):
        node = node.get(key) if isinstance(node, dict) else None
    return node if isinstance(node, dict) else {}


def _units(record):
    return _stock(record.get("stock", record.get("currentStock")) if isinstance(record, dict) else record)


def _reserve_stock(branch, requested):
    """Measure what changed in this transaction, not what the cart requested."""
    before = {}
    for key in requested:
        category, item, size = key
        record = _size_records(branch, category, item).get(size)
        if record is not None:
            before[key] = _units(record)
    decrement_inventory(branch, requested)
    applied = []
    for (category, item, size), previous in before.items():
        sizes = _size_records(branch, category, item)
        record = sizes[size]
        remaining = _units(record)
        if previous == remaining:
            continue
        # The editable path is not a durable identity: deleting and recreating a
        # size at the same path must not transfer an old reservation to new stock.
        if not isinstance(record, dict):
            record = sizes[size] = {"stock": remaining, "currentStock": remaining}
        generation = record.get("qrStockGeneration")
        if not isinstance(generation, str) or not generation:
            generation = record["qrStockGeneration"] = uuid4().hex
        applied.append({"categoryId": category, "itemId": item, "size": size,
                        "quantity": previous - remaining, "generation": generation})
    return applied


def _release_stock(branch, reservation, out, now):
    """Only credit a documented debit on the same inventory record."""
    changes = reservation.get("stockChanges") or []
    legacy = reservation.get("stockChangesVersion") != 2
    unresolved = []
    for change in changes:
        if legacy:
            # Old ledgers recorded requested units, even for untracked items.
            if isinstance(change, dict):
                unresolved.append({k: change[k] for k in ("categoryId", "itemId", "size", "quantity") if k in change})
            continue
        record = _size_records(branch, change["categoryId"], change["itemId"]).get(change["size"])
        if record is None:
            issue = "record_missing"
        elif (not isinstance(record, dict) or not change.get("generation")
                or record.get("qrStockGeneration") != change["generation"]):
            issue = "record_replaced"
        else:
            try:
                restore_inventory(branch, [change])
                continue
            except HTTPException as exc:
                if exc.status_code != 409:
                    raise
                issue = "invalid_stock"
        unresolved.append({**change, "issue": issue})
    if legacy or unresolved:
        # Durable even if the same order ID is retried. Store stock evidence only.
        reason = "legacy_requested_not_proven" if legacy else "record_missing_changed_or_invalid"
        key = f"attempt-{reservation.get('attempt') or 1}"
        branch.setdefault("paymentStockReviews", {}).setdefault(reservation["orderId"], {})[key] = {
            "status": "open", "createdAt": now, "reason": reason,
            "quantityBasis": "requested" if legacy else "deducted", "lines": unresolved,
        }
        out["stockReviewReason"] = reason


class CheckoutOperations:
    def _change(self, company, branch, operation):
        outcome = {}
        def update(current):
            # Firebase may invoke callbacks again. Never retain an earlier attempt's outcome.
            outcome.clear()
            root = copy.deepcopy(current or {})
            if (root.get("lifecycleMaintenance") or {}).get("enabled") is True:
                raise HTTPException(503, "Payment maintenance is in progress")
            value = ((root.get(company) or {}).get("branches") or {}).get(branch)
            if not isinstance(value, dict):
                raise HTTPException(404, "Branch was not found")
            operation(root, value, outcome)
            return root
        self.db.reference().transaction(update)
        if "stockReviewReason" in outcome:
            logger.warning("qr_stock_review_required", company_id=company, branch_id=branch,
                           reason=outcome["stockReviewReason"])
        return outcome

    def _scope_index(self, root, company, branch, order_id):
        index = (root.get("paymentReservationIndex") or {}).get(order_id) or {}
        if index and (index.get("companyId") != company or index.get("branchId") != branch):
            raise HTTPException(409, "Order ID is already in use")
        return index

    @staticmethod
    def _request_fingerprint(body):
        return hashlib.sha256(json.dumps(body.model_dump(mode="json"), sort_keys=True,
                                        separators=(",", ":")).encode()).hexdigest()

    def _assert_checkout_access(self, root, value, uid, company, branch):
        from touchorders_core.api.lifecycle import assert_open
        assert_open(value)
        pointer = (root.get("kioskEnrollments") or {}).get(uid) or {}
        entitlement = ((root.get("billingEntitlements") or {}).get(company) or {}).get(branch) or {}
        if ((root.get("lifecycleMaintenance") or {}).get("enabled") is True
                or ((root.get(company) or {}).get("lifecycle") or {}).get("status") in {"closing", "deleting", "deleted"}
                or ((root.get("deletionTombstones") or {}).get(company) or {}).get(branch)
                or ((root.get("deletionTombstones") or {}).get(company) or {}).get("_business")
                or pointer.get("companyId") != company or pointer.get("branchId") != branch
                or pointer.get("isActive") is not True
                or ((value.get("kiosks") or {}).get(uid) or {}).get("isActive") is not True
                or entitlement.get("plan") not in {"basic", "starter", "premium"}
                or entitlement.get("subscriptionStatus") not in {"active", "trialing"}
                or int(entitlement.get("periodEndAt") or 0) <= self._now()):
            raise HTTPException(403, "Branch access is paused or device registration is inactive")

    def start_checkout(self, *, uid, body):
        company, branch, order_id = body.companyId, body.branchId, str(body.orderId)
        validate_branch_id(company, branch)
        try:
            self.orders.check_external_access(uid, company, branch)
            merchant = self._merchant(company, recheck=True)
        except HTTPException as exc:
            exc.headers = {**(exc.headers or {}), "X-Payment-Operation": "not-started"}
            raise
        fingerprint, now = self._request_fingerprint(body), self._now()
        def reserve(root, value, out):
            self._assert_checkout_access(root, value, uid, company, branch)
            claim = self._scope_index(root, company, branch, order_id)
            existing = (value.get("paymentReservations") or {}).get(order_id)
            if claim.get("submittedByUid") not in (None, uid) or (existing and existing.get("submittedByUid") != uid):
                raise HTTPException(409, "Order ID is already in use")
            settled_claim = claim.get("status") in _SETTLED_CHECKOUT
            settled_reservation = existing and existing.get("status") in _SETTLED_CHECKOUT
            frozen = claim.get("settledRequestFingerprint") if settled_claim else None
            existing_order = (value.get("logs") or {}).get(order_id)
            if existing_order is not None:
                if not _owned_paid_order(existing_order, uid):
                    raise HTTPException(409, "Order ID is already in use")
                # Old paid logs never retained the original cart. Only use the
                # corresponding settled reservation as a fallback, not today's menu
                # or the user-supplied retry as a new fingerprint.
                reservation_fingerprint = None
                if (settled_reservation and existing.get("providerPaymentId")
                        and existing["providerPaymentId"] == existing_order.get("providerPaymentId")):
                    reservation_fingerprint = existing.get("requestFingerprint")
                _require_original_cart(fingerprint, frozen, reservation_fingerprint)
                out["order"] = existing_order
                return
            if settled_claim and not settled_reservation:
                raise _status_required("receipt-unavailable",
                                       "A payment is recorded for this order. Ask staff to check its receipt before retrying.")
            if claim.get("cancelRequestedAt") and not existing:
                raise HTTPException(409, "This checkout was cancelled before creation",
                                    headers={"X-Payment-Operation": "not-started"})
            if existing:
                _require_original_cart(fingerprint, existing.get("requestFingerprint"), frozen)
                if existing.get("status") not in {"expired", "cancelled", "failed"}:
                    out["reservation"] = existing
                    return
            attempt = int((existing or {}).get("attempt") or 0) + 1
            lines, total, changes = price_order(value, body)
            if int(total * 100) < 100:
                raise HTTPException(409, "QR Ph requires a minimum order total of ₱1.00")
            applied = _reserve_stock(value, changes)
            reservation = {"orderId": order_id, "orderNumber": order_id[:8].upper(), "submittedByUid": uid,
                "companyId": company, "branchId": branch, "customerName": body.customerName, "items": lines,
                "total": float(total), "amountCentavos": int(total * 100), "status": "creating", "createdAt": now,
                "expiresAt": 0, "requestFingerprint": fingerprint, "attempt": attempt,
                # RTDB elides empty arrays. A version identifies even an empty proven ledger.
                "stockChangesVersion": 2, "stockChanges": applied}
            value.setdefault("paymentReservations", {})[order_id] = reservation
            root.setdefault("paymentReservationIndex", {})[order_id] = {
                "version": 2, "companyId": company, "branchId": branch, "submittedByUid": uid,
                "accountId": merchant["accountId"], "mode": self.onboarding.mode, "attempt": attempt,
                "status": "creating", "createdAt": now, "nextAttemptAt": now, "expiresAt": 0}
            out["reservation"] = reservation
        result = self._change(company, branch, reserve)
        if "order" in result:
            return self._public_order(result["order"])
        reservation = result["reservation"]
        if reservation["status"] == "creating":
            reservation = self._resume_creation(company, branch, order_id)
        return self._public_checkout(reservation)

    def _resume_creation(self, company, branch, order_id):
        if not self.linked_accounts_enabled or self.onboarding.mode != "live":
            return self.db.reference(f"{company}/branches/{branch}/paymentReservations/{order_id}").get()
        token, now = uuid4().hex, self._now()
        def lease(root, value, out):
            reservation = (value.get("paymentReservations") or {}).get(order_id) or {}
            index = self._scope_index(root, company, branch, order_id)
            out["reservation"] = reservation
            if (reservation.get("status") != "creating" or not index or index.get("cancelRequestedAt")
                    or int(index.get("leaseUntil") or 0) > now or int(index.get("nextAttemptAt") or 0) > now):
                return
            if now - int(index.get("createdAt") or reservation["createdAt"]) >= REPLAY_MS:
                index["reconciliationRequired"] = True
                return
            self._assert_checkout_access(root, value, reservation["submittedByUid"], company, branch)
            if index.get("accountId") != (self._connection_from(root, company)).get("accountId") or index.get("mode") != self.onboarding.mode:
                return
            index.update(leaseToken=token, leaseUntil=now + LEASE_MS)
            out["index"] = dict(index)
        try:
            claimed = self._change(company, branch, lease)
        except HTTPException:
            return self.db.reference(f"{company}/branches/{branch}/paymentReservations/{order_id}").get()
        if "index" not in claimed:
            return claimed["reservation"]
        index, reservation = claimed["index"], claimed["reservation"]
        def checkpoint(**facts):
            def save(root, value, out):
                current = (value.get("paymentReservations") or {}).get(order_id) or {}
                claim = self._scope_index(root, company, branch, order_id)
                if (claim.get("leaseToken") != token or claim.get("attempt") != index["attempt"]
                        or int(claim.get("leaseUntil") or 0) <= self._now() or current.get("status") in FINAL_STATES):
                    raise HTTPException(409, "Checkout operation was superseded; check payment status")
                if "attachStartedAt" in facts:
                    self._assert_checkout_access(root, value, current["submittedByUid"], company, branch)
                    if claim.get("cancelRequestedAt"):
                        raise HTTPException(409, "Checkout cancellation is being verified")
                claim.update(facts)
                for key in ("providerIntentId", "providerPaymentMethodId", "attachStartedAt"):
                    if key in facts:
                        current[key] = facts[key]
                if claim.get("providerIntentId"):
                    intent_id = claim["providerIntentId"]
                    other = (root.get("paymentIntentIndex") or {}).get(intent_id) or {}
                    if other and any(other.get(k) != claim.get(k) for k in ("companyId", "branchId", "accountId", "mode")):
                        raise HTTPException(409, "Provider payment reference is already bound")
                    root.setdefault("paymentIntentIndex", {})[intent_id] = {
                        k: claim[k] for k in ("companyId", "branchId", "accountId", "mode", "attempt")}
                    root["paymentIntentIndex"][intent_id]["orderId"] = order_id
            self._change(company, branch, save)
        try:
            self.onboarding.verify_checkout_connection(company, self._connection(company))
            checkout = self.gateway.create_qr_checkout(account_id=index["accountId"], order_id=order_id,
                amount_centavos=reservation["amountCentavos"], description=f"Order {reservation['orderNumber']}",
                expires_at=now + RESERVATION_MS, attempt=index["attempt"], operation=index, checkpoint=checkpoint,
                metadata={"company_id": company, "branch_id": branch, "order_id": order_id, "attempt": str(index["attempt"])})
            checkpoint(providerIntentId=checkout.intent_id, providerPaymentMethodId=checkout.payment_method_id)
            verified = self._reconcile(company, branch, order_id)
            def finish(root, value, out):
                current = value["paymentReservations"][order_id]
                claim = self._scope_index(root, company, branch, order_id)
                if claim.get("leaseToken") != token or current.get("attempt") != index["attempt"]:
                    return
                if current["status"] not in FINAL_STATES:
                    current.update(status="cancel_requested" if claim.get("cancelRequestedAt") else verified["status"],
                                   expiresAt=checkout.expires_at if verified["status"] == "awaiting_payment" else
                                   current.get("expiresAt") or int(current.get("attachStartedAt") or self._now()) + RESERVATION_MS,
                                   updatedAt=self._now())
                    claim.update(status=current["status"], expiresAt=current["expiresAt"], nextAttemptAt=self._now())
                    image = qr_image(checkout.qr_image)
                    if image and current["status"] == "awaiting_payment":
                        root.setdefault("paymentCheckoutSecrets", {})[order_id] = {
                            "companyId": company, "branchId": branch, "submittedByUid": current["submittedByUid"],
                            "attempt": index["attempt"], "qrImage": image, "expiresAt": checkout.expires_at}
                claim.pop("leaseToken", None)
                claim.pop("leaseUntil", None)
            self._change(company, branch, finish)
        except Exception:
            # A timeout may mean the QR was successfully created. Retain the stock,
            # checkpoint and stable idempotency keys; never turn uncertainty into failure.
            def retry(root, value, out):
                claim = self._scope_index(root, company, branch, order_id)
                if claim.get("leaseToken") == token:
                    claim.pop("leaseToken", None)
                    claim.pop("leaseUntil", None)
                    claim.update(nextAttemptAt=self._now() + 5_000, lastError="provider_unconfirmed")
            self._change(company, branch, retry)
        return self.db.reference(f"{company}/branches/{branch}/paymentReservations/{order_id}").get()

    def _connection_from(self, root, company):
        return (root.get(self.onboarding.root) or {}).get(company) or {}

    @staticmethod
    def _public_order(order):
        return {"checkoutId": order["orderId"], "orderId": order["orderId"], "orderNumber": order["orderNumber"],
                "total": order["total"], "status": "refunded" if order.get("paymentStatus") == "REFUNDED" else "paid",
                "expiresAt": 0, "qrImage": None}

    def _public_checkout(self, reservation):
        image = None
        if reservation.get("status") == "awaiting_payment":
            secret = self.db.reference(f"paymentCheckoutSecrets/{reservation['orderId']}").get() or {}
            if (secret.get("companyId") == reservation.get("companyId")
                    and secret.get("branchId") == reservation.get("branchId")
                    and secret.get("attempt", 1) == reservation.get("attempt", 1)):
                image = qr_image(secret.get("qrImage"))
        return {"checkoutId": reservation["orderId"], "orderId": reservation["orderId"],
                "orderNumber": reservation["orderNumber"], "total": reservation["total"],
                "status": reservation["status"], "expiresAt": reservation.get("expiresAt", 0), "qrImage": image}

    def _reconcile(self, company, branch, order_id, *, expected_intent=None):
        reservation = self.db.reference(f"{company}/branches/{branch}/paymentReservations/{order_id}").get() or {}
        reservation.setdefault("companyId", company)
        reservation.setdefault("branchId", branch)
        index = self.db.reference(f"paymentReservationIndex/{order_id}").get() or {}
        if reservation.get("status") in FINAL_STATES:
            return reservation
        if (index.get("companyId") != company or index.get("branchId") != branch
                or index.get("mode", "live") != self.onboarding.mode
                or not self.gateway or index.get("accountId") != self._connection(company).get("accountId")):
            raise HTTPException(503, "Existing payment cannot be verified; the order remains pending")
        intent_id = reservation.get("providerIntentId")
        if expected_intent and intent_id != expected_intent:
            return reservation  # An old-attempt event cannot affect the new reservation.
        if not intent_id:
            if reservation.get("status") == "cancel_requested" and index.get("version") == 2:
                def cancel_unattached(root, value, out):
                    current = value["paymentReservations"][order_id]
                    claim = self._scope_index(root, company, branch, order_id)
                    out["reservation"] = current
                    if (current.get("status") == "cancel_requested" and not claim.get("attachStartedAt")
                            and not current.get("providerIntentId") and int(claim.get("leaseUntil") or 0) <= self._now()):
                        now = self._now()
                        _release_stock(value, current, out, now)
                        current.update(status="cancelled", updatedAt=now)
                        claim.update(status="cancelled")
                return self._change(company, branch, cancel_unattached)["reservation"]
            return reservation
        index = {**index, "mode": index.get("mode", "live")}
        state, payment_id, attrs = intent_facts(
            self.gateway.retrieve_intent(account_id=index["accountId"], intent_id=intent_id), reservation, index)
        def apply(root, value, out):
            current = (value.get("paymentReservations") or {}).get(order_id) or {}
            claim = self._scope_index(root, company, branch, order_id)
            out["reservation"] = current
            if (current.get("attempt") != reservation.get("attempt") or current.get("providerIntentId") != intent_id
                    or current.get("status") in FINAL_STATES):
                return
            now = self._now()
            current.setdefault("companyId", company)
            current.setdefault("branchId", branch)
            if state == "succeeded":
                current.update(status="paid", providerPaymentId=payment_id, paidAt=now, updatedAt=now)
                if current.get("requestFingerprint"):
                    # Persist the original cart's binding alongside the private
                    # settled claim, independently of the reservation and receipt.
                    claim["settledRequestFingerprint"] = current["requestFingerprint"]
                lifecycle = value.get("lifecycle") or {}
                if lifecycle and lifecycle.get("status") not in {"closing", "deleting", "deleted"}:
                    lifecycle.update(lastActivityAt=now, status="active")
                    lifecycle.pop("deleteAt", None)
                value.setdefault("logs", {})[order_id] = {
                    "orderId": order_id, "submittedByUid": current["submittedByUid"], "orderNumber": current["orderNumber"],
                    "customerName": current["customerName"], "items": current["items"], "total": current["total"],
                    "paymentMethod": "QRPH", "paymentStatus": "PAID_CONFIRMED", "paymentProvider": "paymongo",
                    "providerPaymentId": payment_id, "providerIntentId": intent_id, "timestamp": now,
                    "inventoryProcessed": True, "inventoryProcessedAt": current["createdAt"], "orderSource": "android_kiosk"}
            elif state == "awaiting_payment_method" and int(claim.get("leaseUntil") or 0) <= now and (attrs.get("last_payment_error") or
                    (claim.get("cancelRequestedAt") and not claim.get("attachStartedAt") and int(claim.get("leaseUntil") or 0) <= now)
                    or (current.get("attachStartedAt") and int(current.get("expiresAt") or current["attachStartedAt"] + RESERVATION_MS) <= now)):
                _release_stock(value, current, out, now)
                current.update(status="cancelled" if claim.get("cancelRequestedAt") else
                               "failed" if attrs.get("last_payment_error") else "expired", updatedAt=now)
            else:
                current["status"] = ("cancel_requested" if claim.get("cancelRequestedAt") else
                                     "processing" if state == "processing" else
                                     "awaiting_payment" if state == "awaiting_next_action" else
                                     "processing" if current.get("attachStartedAt") else "creating")
                if state == "awaiting_next_action" and not claim.get("cancelRequestedAt"):
                    image = qr_image(((attrs.get("next_action") or {}).get("code") or {}).get("image_url"))
                    if image:
                        root.setdefault("paymentCheckoutSecrets", {})[order_id] = {
                            "companyId": company, "branchId": branch, "submittedByUid": current["submittedByUid"],
                            "attempt": current["attempt"], "qrImage": image, "expiresAt": current.get("expiresAt", 0)}
            claim.update(status=current["status"], nextAttemptAt=now + 30_000)
            if current["status"] in FINAL_STATES:
                claim.pop("leaseToken", None)
                claim.pop("leaseUntil", None)
                (root.get("paymentIntentIndex") or {}).pop(intent_id, None)
                (root.get("paymentCheckoutSecrets") or {}).pop(order_id, None)
                # Keep the minimal scope claim so another business cannot reuse its ID.
        return self._change(company, branch, apply)["reservation"]

    def checkout_status(self, *, uid, company, branch, order_id):
        validate_branch_id(company, branch)
        # Confirmation of an existing payment must not require renewing a plan.
        pointer = self.db.reference(f"kioskEnrollments/{uid}").get() or {}
        if pointer.get("companyId") != company or pointer.get("branchId") != branch:
            raise HTTPException(403, "Device belongs to another branch")
        path = f"{company}/branches/{branch}"
        reservation = self.db.reference(f"{path}/paymentReservations/{order_id}").get()
        if reservation is not None:
            if not isinstance(reservation, dict) or reservation.get("submittedByUid") != uid:
                raise HTTPException(404, "QR checkout was not found")
            return self._public_checkout(self._reconcile(company, branch, order_id))
        # Status is a lookup by original order ID, not an assertion that a new
        # cart was paid. An owned legacy receipt is usable even without a digest.
        order = self.db.reference(f"{path}/logs/{order_id}").get()
        if _owned_paid_order(order, uid):
            return self._public_order(order)
        raise HTTPException(404, "QR checkout was not found")

    def cancel_checkout(self, *, uid, company, branch, order_id):
        validate_branch_id(company, branch)
        def request_cancel(root, value, out):
            # Check association against the same committed state as the cancellation.
            pointer = (root.get("kioskEnrollments") or {}).get(uid) or {}
            if pointer.get("companyId") != company or pointer.get("branchId") != branch:
                raise HTTPException(403, "Device belongs to another branch")
            current = (value.get("paymentReservations") or {}).get(order_id)
            claim = self._scope_index(root, company, branch, order_id)
            if current is None:
                if claim:
                    if claim.get("submittedByUid") != uid:
                        raise HTTPException(404, "QR checkout was not found")
                    if claim.get("status") == "cancelled" and claim.get("cancelRequestedAt"):
                        out["missing"] = True  # Idempotent acknowledgement, no new state.
                        return
                    raise HTTPException(409, "Existing checkout requires reconciliation")
                self._assert_checkout_access(root, value, uid, company, branch)
                # A cancellation can beat a delayed POST. Keep a private tombstone
                # so that POST cannot create a payable QR after cancellation returns.
                root.setdefault("paymentReservationIndex", {})[order_id] = {
                    "version": 2, "companyId": company, "branchId": branch, "submittedByUid": uid,
                    "status": "cancelled", "cancelRequestedAt": self._now(), "mode": self.onboarding.mode}
                out["missing"] = True
                return
            if current.get("submittedByUid") != uid:
                raise HTTPException(404, "QR checkout was not found")
            if current["status"] not in FINAL_STATES:
                claim.update(cancelRequestedAt=self._now(), nextAttemptAt=self._now())
                current["status"] = "cancel_requested"
                (root.get("paymentCheckoutSecrets") or {}).pop(order_id, None)
        result = self._change(company, branch, request_cancel)
        if result.get("missing"):
            return {"checkoutId": order_id, "orderId": order_id, "orderNumber": order_id[:8].upper(),
                    "total": 0, "status": "cancelled", "qrImage": None, "expiresAt": 0}
        return self._public_checkout(self._reconcile(company, branch, order_id))

    def sweep_expired(self):
        resolved, now = 0, self._now()
        entries = self.db.reference("paymentReservationIndex").get() or {}
        eligible = [(order_id, entry) for order_id, entry in entries.items() if isinstance(entry, dict)
                    and entry.get("status") not in FINAL_STATES and entry.get("mode", "live") == self.onboarding.mode
                    and int(entry.get("nextAttemptAt") or 0) <= now]
        for order_id, entry in sorted(eligible, key=lambda pair: int(pair[1].get("nextAttemptAt") or 0))[:100]:
            company, branch = entry["companyId"], entry["branchId"]
            if not self.gateway or self._connection(company).get("accountId") != entry.get("accountId"):
                continue
            try:
                reservation = self._reconcile(company, branch, order_id)
                if reservation.get("status") == "creating":
                    reservation = self._resume_creation(company, branch, order_id)
                if reservation.get("status") in FINAL_STATES:
                    resolved += 1
            except Exception:
                def retry(root, value, out):
                    claim = self._scope_index(root, company, branch, order_id)
                    if claim.get("attempt") == entry.get("attempt") and claim.get("status") not in FINAL_STATES:
                        count = min(int(claim.get("retries") or 0) + 1, 8)
                        claim.update(retries=count, nextAttemptAt=self._now() + min(300_000, 5_000 * 2 ** count),
                                     lastError="verification_pending")
                self._change(company, branch, retry)
        return resolved
