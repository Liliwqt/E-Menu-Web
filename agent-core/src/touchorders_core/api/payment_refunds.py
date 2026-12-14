"""Owner refund operations with a persistent lease and immutable retry parameters."""
from __future__ import annotations

import hashlib
from uuid import uuid4

from fastapi import HTTPException

from touchorders_core.api.orders import _money, validate_branch_id
from touchorders_core.api.payment_validation import LEASE_MS, REPLAY_MS, intent_facts


class RefundOperations:
    @staticmethod
    def _public_refund(record):
        return {k: record[k] for k in ("orderId", "providerRefundId", "providerPaymentId", "amount", "status",
                                      "reason", "requestedBy", "requestedAt", "updatedAt") if k in record}

    def refund_order(self, *, uid, company, branch, order_id, reason):
        validate_branch_id(company, branch)
        if not self._is_owner(uid, company):
            raise HTTPException(403, "Only the business owner can refund a QR Ph payment")
        if reason not in {"requested_by_customer", "duplicate", "fraudulent", "others"}:
            raise HTTPException(400, "Invalid refund reason")
        merchant = self._merchant(company, recheck=True)
        def prepare(root, value, out):
            if ((root.get(company) or {}).get("companyProfile", {}).get("ownerUids") or {}).get(uid) is not True:
                raise HTTPException(403, "Only the business owner can refund a QR Ph payment")
            if (root.get("lifecycleMaintenance") or {}).get("enabled") is True:
                raise HTTPException(503, "Payment maintenance is in progress")
            records = root.setdefault("paymentRefunds", {}).setdefault(company, {}).setdefault(branch, {})
            existing = records.get(order_id)
            if existing:
                out["record"] = existing
                return
            order = (value.get("logs") or {}).get(order_id) or {}
            if order.get("paymentMethod") != "QRPH" or order.get("paymentStatus") != "PAID_CONFIRMED":
                raise HTTPException(409, "Only a confirmed QR Ph order can be refunded")
            reservation = (value.get("paymentReservations") or {}).get(order_id) or {}
            intent_id = order.get("providerIntentId") or reservation.get("providerIntentId")
            if not intent_id or not order.get("providerPaymentId"):
                raise HTTPException(409, "The order has incomplete provider payment references")
            record = {"orderId": order_id, "providerPaymentId": order["providerPaymentId"], "providerIntentId": intent_id,
                      "amount": order["total"], "amountCentavos": int(_money(order["total"]) * 100),
                      "status": "submitting", "reason": reason, "requestedBy": uid, "requestedAt": self._now(),
                      "updatedAt": self._now(), "nextAttemptAt": self._now(), "accountId": merchant["accountId"],
                      "mode": self.onboarding.mode}
            records[order_id] = record
            out["record"] = record
        record = self._change(company, branch, prepare)["record"]
        if record["status"] not in {"succeeded", "failed", "cancelled"}:
            record = self._process_refund(company, branch, order_id)
        return self._public_refund(record)

    def _process_refund(self, company, branch, order_id):
        token, now = uuid4().hex, self._now()
        def lease(root, value, out):
            record = root["paymentRefunds"][company][branch][order_id]
            out["record"] = record
            if record["status"] in {"succeeded", "failed", "cancelled"} or int(record.get("leaseUntil") or 0) > now:
                return
            if record.get("mode") != self.onboarding.mode or not self.gateway:
                return
            if record.get("accountId") != self._connection_from(root, company).get("accountId"):
                return
            if not record.get("providerRefundId") and now - record["requestedAt"] >= REPLAY_MS:
                record["reconciliationRequired"] = True
                return
            record.update(leaseToken=token, leaseUntil=now + LEASE_MS)
            out["leased"] = dict(record)
        result = self._change(company, branch, lease)
        if "leased" not in result:
            return result["record"]
        record = result["leased"]
        try:
            reservation = self.db.reference(f"{company}/branches/{branch}/paymentReservations/{order_id}").get() or {}
            index = self.db.reference(f"paymentReservationIndex/{order_id}").get() or {}
            payload = self.gateway.retrieve_intent(account_id=record["accountId"], intent_id=record["providerIntentId"])
            state, payment_id, attrs = intent_facts(payload, reservation, index)
            if state != "succeeded" or payment_id != record["providerPaymentId"]:
                raise HTTPException(403, "Refund payment does not match the confirmed order")
            refunds = next(p["attributes"].get("refunds") or [] for p in attrs["payments"] if p["id"] == payment_id)
            if record.get("providerRefundId"):
                data = next((r for r in refunds if isinstance(r, dict) and r.get("id") == record["providerRefundId"]), None)
                if data is None:
                    raise HTTPException(503, "Refund remains pending provider confirmation")
            else:
                self.onboarding.verify_checkout_connection(company, self._connection(company))
                # Never risk a second full refund after a dashboard/manual refund.
                if refunds and not record.get("submissionStartedAt"):
                    raise HTTPException(409, "This payment already has a refund; review it in PayMongo")
                scope = hashlib.sha256(f"{record['mode']}:{record['accountId']}:{company}:{branch}:{order_id}".encode()).hexdigest()
                def submitting(root, value, out):
                    current = root["paymentRefunds"][company][branch][order_id]
                    if current.get("leaseToken") != token or int(current.get("leaseUntil") or 0) <= self._now():
                        raise HTTPException(409, "Refund operation was superseded")
                    current.setdefault("submissionStartedAt", self._now())
                self._change(company, branch, submitting)
                data = self.gateway.create_refund(account_id=record["accountId"], payment_id=payment_id,
                    amount_centavos=record["amountCentavos"], reason=record["reason"],
                    idempotency_key=f"touchorders-refund-{scope}").get("data") or {}
            values = data.get("attributes") or {}
            from touchorders_core.api.paymongo_accounts import provider_id
            refund_id = provider_id(data.get("id"), "ref_")
            if (values.get("payment_id") != payment_id or type(values.get("amount")) is not int
                    or values["amount"] != record["amountCentavos"] or values.get("currency") != "PHP"
                    or values.get("livemode") is not (record["mode"] == "live")
                    or values.get("status") not in {"pending", "succeeded", "failed"}):
                raise HTTPException(403, "Refund verification does not match this payment")
            def complete(root, value, out):
                current = root["paymentRefunds"][company][branch][order_id]
                if current.get("leaseToken") != token or int(current.get("leaseUntil") or 0) <= self._now():
                    return
                current.update(providerRefundId=refund_id, status=values["status"], updatedAt=self._now(),
                               nextAttemptAt=self._now() + 30_000)
                current.pop("leaseToken", None)
                current.pop("leaseUntil", None)
                order = (value.get("logs") or {}).get(order_id) or {}
                if order.get("providerPaymentId") != payment_id:
                    raise HTTPException(409, "Order payment reference changed")
                if current["status"] in {"succeeded", "pending"}:
                    order.update(paymentStatus="REFUNDED" if current["status"] == "succeeded" else "REFUND_PENDING",
                                 providerRefundId=refund_id, refundUpdatedAt=self._now())
                    if current["status"] == "succeeded":
                        reservation = (value.get("paymentReservations") or {}).get(order_id) or {}
                        if reservation.get("providerPaymentId") == payment_id:
                            reservation.update(status="refunded", updatedAt=self._now())
                        claim = (root.get("paymentReservationIndex") or {}).get(order_id) or {}
                        if claim.get("companyId") == company and claim.get("branchId") == branch:
                            claim["status"] = "refunded"
                elif order.get("paymentStatus") == "REFUND_PENDING" and order.get("providerRefundId") == refund_id:
                    order.update(paymentStatus="PAID_CONFIRMED", refundUpdatedAt=self._now())
            self._change(company, branch, complete)
        except Exception:
            def pending(root, value, out):
                current = root["paymentRefunds"][company][branch][order_id]
                if current.get("leaseToken") == token:
                    current.pop("leaseToken", None)
                    current.pop("leaseUntil", None)
                    current.update(status="pending", nextAttemptAt=self._now() + 30_000, lastError="provider_unconfirmed")
            self._change(company, branch, pending)
        return self.db.reference(f"paymentRefunds/{company}/{branch}/{order_id}").get()

    def sweep_refunds(self):
        count = 0
        for company, branches in (self.db.reference("paymentRefunds").get() or {}).items():
            for branch, records in (branches or {}).items():
                for order_id, record in (records or {}).items():
                    if (record.get("status") in {"submitting", "pending"}
                            and int(record.get("nextAttemptAt") or 0) <= self._now()):
                        try:
                            self._process_refund(company, branch, order_id)
                        except HTTPException:
                            pass  # Deleted branches are retained in lifecycle's minimal holding area.
                        count += 1
                        if count >= 100:
                            return count
        return count
