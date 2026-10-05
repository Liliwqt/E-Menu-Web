"""Durable, owner-authorized PayMongo invitations and connection reconciliation.

External calls never run inside RTDB callbacks. A generation and expiring lease
guard every checkpoint; root transactions protect email/account uniqueness and
lifecycle races. Provider payloads and exception text are never persisted.
"""
from __future__ import annotations

import copy
import hashlib
import re
import secrets
import time
from urllib.parse import urlsplit

from fastapi import HTTPException

from touchorders_core.api.orders import validate_branch_id
from touchorders_core.api.paymongo_accounts import ProviderUnavailable, invitation_link, provider_id

LEASE_MS = 5 * 60 * 1000
TERMINAL = {"cancelled", "declined"}
MESSAGES = {
    "not_connected": "Connect a new PayMongo merchant account for this business.",
    "creating": "Creating your merchant invitation…",
    "awaiting_merchant": "Continue on PayMongo to finish signup and identity verification.",
    "verifying": "Checking merchant activation, QR Ph and your granted permissions.",
    "configuring": "Configuring the merchant payment connection.",
    "ready": "Merchant connected. Checkout availability is controlled separately.",
    "cancelled": "Invitation cancelled. You can start a new invitation.",
    "declined": "PayMongo declined the invitation or merchant. Contact PayMongo before starting again.",
    "unavailable": "Automatic setup is temporarily unavailable. Check status and retry.",
}


def connection_root(mode):
    return "paymentMerchantConnections" if mode == "live" else "paymentSandboxConnections"


def open_business(root, company):
    if (root.get("lifecycleMaintenance") or {}).get("enabled") is True:
        raise HTTPException(503, "Payment setup is paused during maintenance")
    business = root.get(company) or {}
    if not business.get("branches") or (root.get("deletionTombstones", {}).get(company) or {}).get("_business"):
        raise HTTPException(404, "Business not found")
    if (business.get("lifecycle") or {}).get("status") in {"closing", "deleting", "deleted"}:
        raise HTTPException(409, "Recover the business before changing payment setup")
    return business


class MerchantOnboarding:
    def __init__(self, db, gateway, *, enabled=False, origin="", parent_id="", parent_secret="", clock=None):
        self.db, self.gateway, self.enabled = db, gateway, enabled
        self.mode = getattr(gateway, "mode", "live")
        self.root = connection_root(self.mode)
        self.origin, self.parent_id, self.parent_secret = origin.rstrip("/"), parent_id, parent_secret
        self.clock = clock or (lambda: int(time.time() * 1000))

    def configured(self):
        url = urlsplit(self.origin)
        secret = self.parent_secret
        if not secret and self.gateway and self.enabled:
            config = self.db.reference(f"paymentOnboardingConfig/{self.mode}").get() or {}
            if config.get("origin") == self.origin and config.get("parentId") == self.parent_id:
                secret = config.get("webhookSecret", "")
        return bool(self.enabled and self.gateway and re.fullmatch(r"org_[A-Za-z0-9_-]{1,128}", self.parent_id)
                    and url.scheme == "https" and url.hostname and not url.username and not url.password
                    and url.path in {"", "/"} and not url.query and not url.fragment
                    and isinstance(secret, str) and 16 <= len(secret) <= 512)

    def _parent_secret(self):
        if self.parent_secret:
            return self.parent_secret
        config = self.db.reference(f"paymentOnboardingConfig/{self.mode}").get() or {}
        return config.get("webhookSecret", "") if config.get("origin") == self.origin and config.get("parentId") == self.parent_id else ""

    def authorize(self, uid, company, branch):
        validate_branch_id(company, branch)
        if self.db.reference(f"{company}/companyProfile/ownerUids/{uid}").get() is not True:
            raise HTTPException(403, "Only the business owner can manage payment setup")
        if not self.db.reference(f"{company}/branches/{branch}").get():
            raise HTTPException(404, "Branch not found")

    def status(self, uid, company, branch, *, checkout_enabled=False):
        self.authorize(uid, company, branch)
        record = self.db.reference(f"{self.root}/{company}").get() or {}
        lifecycle = self.db.reference(f"{company}/lifecycle").get() or {}
        branch_lifecycle = self.db.reference(f"{company}/branches/{branch}/lifecycle").get() or {}
        closed = any(state.get("status") in {"closing", "deleting", "deleted"} for state in (lifecycle, branch_lifecycle))
        closed = closed or self.db.reference("lifecycleMaintenance/enabled").get() is True
        connected = bool(record.get("status") == "ready" and record.get("mode") == self.mode
                         and record.get("verifiedAt") and record.get("webhookSecret") and record.get("accountId"))
        checkout = bool(connected and checkout_enabled and self.mode == "live" and not closed
                        and self.gateway and self.parent_id)
        status = record.get("status", "not_connected")
        if status == "ready" and not connected:
            status = "verifying"
        if status not in MESSAGES:
            status = "verifying" if record.get("accountId") else "not_connected"
        result = {
            "provider": "paymongo", "status": status, "mode": self.mode,
            "available": checkout, "checkoutAvailable": checkout, "connected": connected,
            "onboardingAvailable": self.configured() and not closed,
            "linkedAccountsEnabled": checkout_enabled, "email": record.get("email"),
            "updatedAt": record.get("updatedAt"), "message": MESSAGES[status],
            "canCancel": bool(record.get("invitationId") and not record.get("accountId")
                              and status not in TERMINAL and not closed),
            "canStart": not record.get("accountId") and status in {"not_connected", "cancelled", "declined", "unavailable"},
        }
        if result["canCancel"]:
            result["invitationUrl"] = invitation_link(record["email"], record["invitationId"])
        return result

    def _transaction(self, update):
        def apply(current):
            root = copy.deepcopy(current or {})
            update(root)
            return root
        return self.db.reference().transaction(apply)

    def _lease(self, company, branch, *, uid=None, email=None, cancel=False, existing_account=None):
        token = secrets.token_urlsafe(24)
        generation = secrets.token_hex(16)
        def apply(root):
            business = open_business(root, company)
            value = (business.get("branches") or {}).get(branch)
            if not value or (value.get("lifecycle") or {}).get("status") in {"closing", "deleting", "deleted"}:
                raise HTTPException(409, "Recover this branch before changing payment setup")
            if uid and (business.get("companyProfile", {}).get("ownerUids") or {}).get(uid) is not True:
                raise HTTPException(403, "Only the business owner can manage payment setup")
            records = root.setdefault(self.root, {})
            record = records.get(company) or {}
            if record.get("status") == "ready" and record.get("verifiedAt") and (email or existing_account):
                raise HTTPException(409, "This business already has a connected merchant")
            if record.get("accountId") and (email or existing_account) and existing_account != record["accountId"]:
                raise HTTPException(409, "An existing merchant connection cannot be replaced")
            if existing_account and record.get("invitationId") and not record.get("accountId"):
                raise HTTPException(409, "Finish or cancel the pending invitation before operator linking")
            if (record.get("lease") or {}).get("until", 0) > self.clock():
                return
            if email and record.get("email") and record.get("status") not in TERMINAL and record.get("email").casefold() != email.casefold():
                raise HTTPException(409, "Cancel the current invitation before changing its email")
            if email and (not record or record.get("status") in TERMINAL or record.get("status") == "onboarding_requested"):
                digest = hashlib.sha256(email.casefold().encode()).hexdigest()
                claims = root.setdefault("paymentOnboardingEmails", {}).setdefault(self.mode, {})
                claim = claims.get(digest) or {}
                if claim and claim.get("companyId") != company:
                    raise HTTPException(409, "This merchant email already has a setup request")
                record = {"provider": "paymongo", "mode": self.mode, "email": email, "generation": generation,
                          "status": "creating", "requestedBy": uid, "createdAt": self.clock(), "emailDigest": digest}
                claims[digest] = {"companyId": company, "generation": generation}
            if not record:
                raise HTTPException(409, "Start a merchant invitation first")
            if cancel:
                if not record.get("invitationId") or record.get("accountId") or record.get("status") in TERMINAL:
                    raise HTTPException(409, "Only a pending invitation can be cancelled")
                record["cancelRequested"] = True
            record.setdefault("generation", generation)
            record.setdefault("mode", self.mode)
            if existing_account:
                record["accountId"] = existing_account
            record["lease"] = {"token": token, "until": self.clock() + LEASE_MS}
            record["updatedAt"] = self.clock()
            records[company] = record
            jobs = root.setdefault("paymentOnboardingJobs", {}).setdefault(self.mode, {})
            job = jobs.get(company) or {}
            job.update(branchId=branch, nextAt=self.clock())
            if uid:
                job.update(attempts=0, paused=False)
            jobs[company] = job
        snapshot = self._transaction(apply)
        record = (snapshot.get(self.root) or {}).get(company) or {}
        return record if record.get("lease", {}).get("token") == token else None

    def _checkpoint(self, company, record, fields, *, finish=False, failed=False):
        def apply(root):
            business = open_business(root, company)
            current = (root.get(self.root) or {}).get(company) or {}
            if (current.get("generation") != record.get("generation")
                    or current.get("lease", {}).get("token") != record.get("lease", {}).get("token")
                    or current.get("lease", {}).get("until", 0) <= self.clock()):
                raise HTTPException(409, "Payment setup changed; check status again")
            job = root.get("paymentOnboardingJobs", {}).get(self.mode, {}).get(company) or {}
            branch = business.get("branches", {}).get(job.get("branchId")) or {}
            if (branch.get("lifecycle") or {}).get("status") in {"closing", "deleting", "deleted"}:
                raise HTTPException(409, "Branch closure interrupted payment setup")
            current.update(fields, updatedAt=self.clock())
            current["lease"]["until"] = self.clock() + LEASE_MS
            account_id = current.get("accountId")
            if account_id:
                claims = root.setdefault("paymentAccountBindings", {}).setdefault(self.mode, {})
                claim = claims.get(account_id) or {}
                if claim and claim.get("companyId") != company:
                    raise HTTPException(409, "Merchant already belongs to another business")
                claims[account_id] = {"companyId": company, "generation": current["generation"]}
            connection_id = current.get("connectionId")
            if connection_id and account_id:
                root.setdefault("paymentConnectionIndex", {})[connection_id] = {
                    "companyId": company, "accountId": account_id, "mode": self.mode,
                }
            if finish:
                current.pop("lease", None)
                attempts = int(job.get("attempts", 0)) + 1 if failed else 0
                if current.get("status") in TERMINAL:
                    root.get("paymentOnboardingEmails", {}).get(self.mode, {}).pop(current.get("emailDigest"), None)
                    root.get("paymentOnboardingJobs", {}).get(self.mode, {}).pop(company, None)
                else:
                    job.update(attempts=attempts, nextAt=self.clock() + (min(3600, 30 * 2 ** min(attempts, 7)) * 1000
                                                                      if failed else (3_600_000 if current.get("status") == "ready" else 60_000)), paused=attempts >= 8)
                    root.setdefault("paymentOnboardingJobs", {}).setdefault(self.mode, {})[company] = job
        self._transaction(apply)
        record.update(fields)

    def start(self, uid, company, branch, email):
        self.authorize(uid, company, branch)
        if not self.configured():
            raise HTTPException(503, MESSAGES["unavailable"])
        if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email) or len(email) > 160:
            raise HTTPException(422, "Enter a valid merchant email")
        record = self._lease(company, branch, uid=uid, email=email)
        if record:
            self._reconcile(company, record)

    def refresh(self, uid, company, branch, *, cancel=False):
        self.authorize(uid, company, branch)
        if not self.configured():
            raise HTTPException(503, MESSAGES["unavailable"])
        record = self._lease(company, branch, uid=uid, cancel=cancel)
        if record:
            self._reconcile(company, record)
        elif cancel:
            raise HTTPException(409, "Setup is being checked. Retry cancellation shortly.")

    def _invitation(self, company, record):
        if record.get("invitationId"):
            invitation = self.gateway.retrieve_invitation(record["invitationId"])
        else:
            matches = [i for i in self.gateway.list_invitations() if isinstance(i, dict)
                       and str(i.get("email", "")).casefold() == record["email"].casefold()
                       and i.get("status") in {"pending", "accepted"}]
            if len(matches) > 1 or (matches and not record.get("createAttemptedAt")):
                raise ProviderUnavailable()
            if matches:
                invitation = matches[0]
            else:
                # A completed, bounded list read reconciles an uncertain create first.
                # Respect the provider's one-pending-invitation-per-email constraint.
                self._checkpoint(company, record, {"createAttemptedAt": self.clock()})
                invitation = self.gateway.create_invitation(record["email"])
        if (str(invitation.get("email", "")).casefold() != record["email"].casefold()
                or invitation.get("account_type") != "merchant"):
            raise ProviderUnavailable()
        invitation_id = provider_id(invitation.get("invitation_id"), "lr_")
        if record.get("invitationId") and record["invitationId"] != invitation_id:
            raise ProviderUnavailable()
        self._checkpoint(company, record, {"invitationId": invitation_id})
        return invitation

    def _reconcile(self, company, record):
        try:
            if record.get("invitationId") or not record.get("accountId"):
                invitation = self._invitation(company, record)
                status = invitation.get("status")
                if record.get("cancelRequested") and status == "pending":
                    self.gateway.cancel_invitation(record["invitationId"])
                    invitation = self.gateway.retrieve_invitation(record["invitationId"])
                    status = invitation.get("status")
                if status in TERMINAL:
                    self._checkpoint(company, record, {"status": status, "cancelRequested": False}, finish=True)
                    return
                if status == "pending":
                    self._checkpoint(company, record, {"status": "awaiting_merchant"}, finish=True)
                    return
                if status != "accepted":
                    raise ProviderUnavailable()
                account_id = provider_id(invitation.get("child_account_id"), "org_")
                if record.get("accountId") and record["accountId"] != account_id:
                    raise ProviderUnavailable()
                self._checkpoint(company, record, {"status": "verifying", "accountId": account_id, "cancelRequested": False})
            verified = self.gateway.verify_merchant(parent_id=self.parent_id, account_id=record["accountId"],
                                                    invitation_id=record.get("invitationId"))
            if verified.get("activation") != "activated":
                status = "declined" if verified.get("activation") == "declined" else "verifying"
                self._checkpoint(company, record, {"status": status}, finish=True)
                return
            connection_id = record.get("connectionId") or secrets.token_urlsafe(24)
            self._checkpoint(company, record, {"status": "configuring", "connectionId": connection_id,
                                              "relationshipId": verified["relationshipId"]})
            hook = self.gateway.ensure_payment_webhook(account_id=record["accountId"],
                url=f"{self.origin}/api/payments/paymongo/webhook/{connection_id}",
                webhook_id=record.get("webhookId"), secret=record.get("webhookSecret"))
            self._checkpoint(company, record, {**hook, "status": "ready", "verifiedAt": self.clock()}, finish=True)
        except (ProviderUnavailable, KeyError, TypeError, AttributeError, ValueError):
            self._checkpoint(company, record, {"status": "unavailable"}, finish=True, failed=True)

    def sweep(self):
        if not self.configured():
            return 0
        jobs = self.db.reference(f"paymentOnboardingJobs/{self.mode}").get() or {}
        processed = 0
        for company, job in sorted(jobs.items(), key=lambda item: item[1].get("nextAt", 0)):
            if processed >= 10:
                break
            if job.get("paused") or job.get("nextAt", 0) > self.clock():
                continue
            try:
                record = self._lease(company, job["branchId"])
                if record:
                    self._reconcile(company, record)
                    processed += 1
            except HTTPException:
                # Closing/deleted businesses and stale workers cannot restore access.
                continue
        return processed

    def webhook(self, raw_body, signature):
        import json
        from touchorders_core.api.payments import verify_paymongo_signature
        if not self.configured() or not verify_paymongo_signature(raw_body, signature, self._parent_secret()):
            raise HTTPException(401, "Invalid onboarding webhook signature")
        event = json.loads(raw_body).get("data") or {}
        attributes = event.get("attributes") or {}
        if attributes.get("livemode") is not (self.mode == "live"):
            raise HTTPException(401, "Webhook mode does not match")
        event_id = provider_id(event.get("id"), "evt_")
        if attributes.get("type") not in {"merchant.activated", "merchant.declined"}:
            return
        account_id = provider_id((attributes.get("data") or {}).get("merchant_id"), "org_")
        def apply(root):
            receipts = root.setdefault("paymentOnboardingEvents", {}).setdefault(self.mode, {})
            if event_id in receipts:
                return
            binding = root.get("paymentAccountBindings", {}).get(self.mode, {}).get(account_id) or {}
            company = binding.get("companyId")
            if not company:
                return  # Unknown events never establish a business association.
            record = root.get(self.root, {}).get(company) or {}
            if record.get("accountId") != account_id or record.get("generation") != binding.get("generation"):
                return
            job = root.get("paymentOnboardingJobs", {}).get(self.mode, {}).get(company)
            if not job:
                return
            receipts[event_id] = {"companyId": company, "type": attributes["type"], "receivedAt": self.clock()}
            job.update(nextAt=self.clock(), paused=False, attempts=0)
        self._transaction(apply)

    def connect_existing(self, uid, company, branch, account_id, email, operator):
        self.authorize(uid, company, branch)
        if not self.configured():
            raise HTTPException(503, MESSAGES["unavailable"])
        provider_id(account_id, "org_")
        record = self._lease(company, branch, uid=uid, email=email, existing_account=account_id)
        if not record:
            raise HTTPException(409, "Payment setup is being checked")
        self._checkpoint(company, record, {"configuredBy": operator, "status": "verifying"})
        self._reconcile(company, record)
        return self.status(uid, company, branch)

    def verify_checkout_connection(self, company, record):
        if (not self.gateway or record.get("mode") != self.mode or self.mode != "live"
                or not record.get("verifiedAt") or not self.parent_id):
            raise HTTPException(503, "Verified QR Ph is unavailable; use pay at counter")
        try:
            verified = self.gateway.verify_merchant(parent_id=self.parent_id, account_id=record["accountId"],
                                                    invitation_id=record.get("invitationId"))
            if verified.get("activation") != "activated" or verified.get("relationshipId") != record.get("relationshipId"):
                raise ProviderUnavailable()
        except ProviderUnavailable:
            raise HTTPException(503, "Merchant authorization could not be verified; use pay at counter") from None
