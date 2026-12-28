"""Manual subscription changes for an already authenticated platform admin."""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from typing import Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from touchorders_core.api.branch_membership import active_branch_role, snapshot_value, valid_member_uid
from touchorders_core.api.lifecycle import DAY, utc_ms
from touchorders_core.billing import PRICES_PHP, next_month_at

_COMPANY = r"^company-[a-z0-9-]+$"
_BRANCH = r"^branch-[a-z0-9-]+$"


class AdminChange(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True, hide_input_in_errors=True)

    companyId: str = Field(pattern=_COMPANY, max_length=120)
    branchId: str = Field(pattern=_BRANCH, max_length=120)
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")
    action: Literal["payment", "extendTrial"]
    confirmed: bool
    plan: Literal["basic", "starter", "premium"] | None = None
    amountPhp: int | None = None
    reference: str | None = Field(default=None, max_length=160, repr=False)
    evidence: str | None = Field(default=None, max_length=160, repr=False)
    days: int | None = Field(default=None, ge=1, le=30)
    reason: str | None = Field(default=None, max_length=240, repr=False)

    @field_validator("reference", "evidence", "reason")
    @classmethod
    def nonblank(cls, value):
        if not value or not value.strip() or not value.isprintable():
            raise ValueError("Supply non-blank text without control characters")
        return value.strip()

    @model_validator(mode="after")
    def validate_action(self):
        if not self.confirmed:
            raise ValueError("Explicit confirmation is required")
        if self.action == "payment":
            if self.model_fields_set & {"days", "reason"} or not (self.plan and self.reference and self.evidence):
                raise ValueError("A payment requires a plan, reference and verification evidence")
            if self.amountPhp != PRICES_PHP[self.plan]:
                raise ValueError("The verified amount must match one month on the selected plan")
        elif (self.model_fields_set & {"plan", "amountPhp", "reference", "evidence"}
              or not self.days or not self.reason):
            raise ValueError("A trial extension accepts only days and a reason")
        return self


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def revision(entitlement: dict, lifecycle: dict) -> str:
    # Ordinary branch activity must not invalidate an operator's confirmation.
    fields = ("status", "billingBlocked", "closureScope", "closeRequestedAt", "deleteAt", "deletionStartedAt")
    guards = {key: lifecycle[key] for key in fields if key in lifecycle}
    return _digest(json.dumps([entitlement, guards], sort_keys=True, separators=(",", ":")))


def _timezone(profile):
    name = profile.get("timezone", "Asia/Manila")
    if not isinstance(name, str) or len(name) > 120:
        raise ValueError("Invalid branch timezone")
    return ZoneInfo(name or "Asia/Manila")


def eligibility(company: str, branch: str, profile: dict, entitlement: dict,
                lifecycle: dict, now: int) -> tuple[bool, bool]:
    """Branch-local payment and trial eligibility; the caller also checks company access."""
    if (not isinstance(company, str) or len(company) > 120 or not re.fullmatch(_COMPANY, company)
            or not isinstance(branch, str) or len(branch) > 120 or not re.fullmatch(_BRANCH, branch)
            or not all(isinstance(row, dict) for row in (profile, entitlement, lifecycle))
            or any(row.get("companyId") != company or row.get("branchId") != branch
                   for row in (profile, entitlement))
            or not valid_member_uid(profile.get("ownerUid"))
            or profile["ownerUid"] != entitlement.get("ownerUid")):
        return False, False

    status, plan = entitlement.get("subscriptionStatus"), entitlement.get("plan")
    blocked = lifecycle.get("billingBlocked", False)
    trial, start, end = (entitlement.get(k) for k in ("trialStartedAt", "periodStartAt", "periodEndAt"))
    if (lifecycle.get("status", "active") != "active" or type(blocked) is not bool
            or status not in ("trialing", "active", "cancelled")
            or (status != "cancelled" and (blocked or "cancelledAt" in entitlement))
            or not isinstance(plan, str) or plan not in PRICES_PHP
            or not all(type(t) is int for t in (trial, start, end, now))
            or not (0 < trial <= start <= now and end > start)
            or (status == "trialing" and (plan != "starter" or trial != start))):
        return False, False
    try:
        # Reject unrepresentable dates and invalid branch timezones in reports too.
        local = datetime.fromtimestamp(max(now, end) / 1000, _timezone(profile))
        if local.year == datetime.max.year:
            return False, False
    except (ValueError, OSError, OverflowError, ZoneInfoNotFoundError):
        return False, False
    return True, status == "trialing"


def _record(root, *keys):
    """Allow missing legacy nodes, but never treat a malformed guard as absent."""
    for key in keys:
        if not isinstance(root, dict):
            raise HTTPException(409, "Invalid subscription records")
        root = root.get(key, {})
    if not isinstance(root, dict):
        raise HTTPException(409, "Invalid subscription records")
    return root


def _check_scope(root, body, now):
    company, branch = body.companyId, body.branchId
    business = _record(root, company)
    value = _record(business, "branches", branch)
    profile = _record(value, "branchProfile")
    lifecycle = _record(value, "lifecycle")
    previous = _record(root, "billingEntitlements", company, branch)
    tombstones = _record(root, "deletionTombstones", company)
    state = _record(business, "lifecycle")
    if (_record(root, "lifecycleMaintenance").get("enabled", False) is not False
            or branch in tombstones or "_business" in tombstones
            or state.get("status", "active") != "active" or state.get("billingBlocked", False) is not False):
        raise HTTPException(409, "Business closure or maintenance prevents subscription changes")
    if revision(previous, lifecycle) != body.revision:
        raise HTTPException(409, "The subscription changed. Refresh and check it before confirming again.")
    pay, extend = eligibility(company, branch, profile, previous, lifecycle, now)
    if not pay or (body.action == "extendTrial" and not extend):
        raise HTTPException(409, "This branch is not eligible for that subscription change")
    if (_record(business, "companyProfile").get("companyId") != company
            or active_branch_role(lambda path: snapshot_value(root, path), uid=profile["ownerUid"],
                                  company=company, branch=branch) != "owner"):
        raise HTTPException(409, "The subscription owner does not match an active business owner")
    return value, previous


def _pay(root, profile, previous, body, now, attempt):
    company, branch = body.companyId, body.branchId
    key = _digest(body.reference)
    # Same global claim namespace as the private CLI, including pending claims.
    if (key in _record(root, "subscriptionPaymentRefs")
            or key in _record(root, "subscriptionPayments", company, branch)):
        raise HTTPException(409, "Payment reference already claimed. Check the existing payment.")

    zone = _timezone(profile)
    renew = (previous["subscriptionStatus"] == "active" and previous["plan"] == body.plan
             and previous["periodEndAt"] > now)
    # A different verified tier starts now; unused time does not carry across tiers.
    start = previous["periodStartAt"] if renew else now
    base = previous["periodEndAt"] if renew else now
    end = next_month_at(base, zone.key, datetime.fromtimestamp(start / 1000, zone).day)
    root.setdefault("subscriptionPaymentRefs", {})[key] = {
        "attempt": attempt, "companyId": company, "branchId": branch, "plan": body.plan, "state": "processed",
    }
    # Owners can read this ledger. Keep provider evidence and operator identity out.
    root.setdefault("subscriptionPayments", {}).setdefault(company, {}).setdefault(branch, {})[key] = {
        "reference": body.reference, "amountPhp": body.amountPhp, "plan": body.plan,
        "verifiedAt": now, "operator": "platform", "verificationEvidence": _digest(body.evidence),
        "periodEndAt": end,
    }
    return {
        "companyId": company, "branchId": branch, "ownerUid": profile["ownerUid"],
        "plan": body.plan, "subscriptionStatus": "active", "periodStartAt": start,
        "periodEndAt": end, "trialStartedAt": previous["trialStartedAt"], "updatedAt": now,
    }


def apply_change(db, uid: str, body: AdminChange) -> dict:
    if not valid_member_uid(uid):
        raise HTTPException(403, "Invalid administrator identity")
    company, branch = body.companyId, body.branchId
    attempt = str(uuid4())
    key = f"admin-{attempt}"

    def apply(root):
        # RTDB may re-run this callback. Check every guard against each new snapshot.
        now = utc_ms()
        value, previous = _check_scope(root, body, now)
        if key in _record(root, "lifecycleAudit", company, branch):
            raise HTTPException(409, "This change has already been recorded")
        if body.action == "payment":
            updated = _pay(root, value["branchProfile"], previous, body, now, attempt)
            details = {"amountPhp": body.amountPhp}
        else:
            end = max(now, previous["periodEndAt"]) + body.days * DAY
            updated = {**previous, "periodEndAt": end, "updatedAt": now}
            details = {"days": body.days, "reasonHash": _digest(body.reason)}

        root["billingEntitlements"][company][branch] = updated
        value.setdefault("lifecycle", {})["billingBlocked"] = False
        root.setdefault("lifecycleAudit", {}).setdefault(company, {}).setdefault(branch, {})[key] = {
            "action": f"admin_{body.action}", "actorUid": uid, "at": now, **details,
            "plan": updated["plan"], "periodEndAt": updated["periodEndAt"],
            "previousPlan": previous["plan"], "previousEndAt": previous["periodEndAt"],
        }
        return root

    committed = db.reference("/").transaction(apply)
    audit = committed["lifecycleAudit"][company][branch][key]
    return {"action": body.action, "at": audit["at"], "plan": audit["plan"], "periodEndAt": audit["periodEndAt"]}
