from __future__ import annotations

from copy import deepcopy
from datetime import datetime
from hashlib import sha256
from zoneinfo import ZoneInfo

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from touchorders_core.api import admin_changes
from touchorders_core.api.admin_changes import AdminChange, apply_change, eligibility, revision
from touchorders_core.billing import PRICES_PHP, next_month_at

C, B, ADMIN = "company-cafe", "branch-main", "platform-operator"
ZONE = "Asia/Manila"
DAY = 86_400_000


def at(month, day):
    return int(datetime(2028, month, day, 1, 30, tzinfo=ZoneInfo(ZONE)).timestamp() * 1000)


NOW = at(2, 10)
SCOPE = {"companyId": C, "branchId": B, "ownerUid": "owner"}
PAYMENT = {"action": "payment", "plan": "starter", "amountPhp": 1100,
           "reference": "  RECEIPT-001 ", "evidence": " provider-verification-1 "}
EXTEND = {"action": "extendTrial", "days": 3, "reason": "  Training postponed  "}


class Database:
    """Only a single root transaction is available. A retry discards the first proposal."""

    def __init__(self):
        self.retry = None
        self.root = {
            C: {
                "companyProfile": {"companyId": C, "ownerUids": {"owner": True}},
                "users": {"owner": {"uid": "owner", "companyId": C}},
                "branches": {B: {"branchProfile": {**SCOPE, "timezone": ZONE},
                                 "lifecycle": {"status": "active", "lastActivityAt": NOW - DAY}}},
            },
            "billingEntitlements": {C: {B: {
                **SCOPE, "plan": "starter", "subscriptionStatus": "trialing",
                "trialStartedAt": NOW - DAY, "periodStartAt": NOW - DAY, "periodEndAt": NOW + 13 * DAY,
            }}},
            "lifecycleAudit": {C: {B: {"earlier": {"action": "previous"}}}},
        }

    def reference(self, path):
        assert path == "/"
        return self

    def transaction(self, change):
        result = change(deepcopy(self.root))
        if self.retry:
            self.retry(self.root)
            result = change(deepcopy(self.root))
        self.root = result
        return result

    @property
    def branch(self):
        return self.root[C]["branches"][B]

    @property
    def entitlement(self):
        return self.root["billingEntitlements"][C][B]

    def payload(self, action=PAYMENT):
        return {"companyId": C, "branchId": B, "confirmed": True, **action,
                "revision": revision(self.entitlement, self.branch.get("lifecycle", {}))}

    def audit(self):
        records = self.root["lifecycleAudit"][C][B].copy()
        assert records.pop("earlier") == {"action": "previous"}
        [record] = records.values()
        return record


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setattr(admin_changes, "utc_ms", lambda: NOW)
    return Database()


def conflict(db, body):
    before = deepcopy(db.root)
    with pytest.raises(HTTPException) as error:
        apply_change(db, ADMIN, body)
    assert error.value.status_code == 409
    assert db.root == before


@pytest.mark.parametrize("changes", [
    {"companyId": "company-x/y"}, {"branchId": "company-other"}, {"revision": "old"},
    {"confirmed": False}, {"confirmed": 1}, {"confirmed": "true"}, {"action": "grant"},
    {"admin": True}, {"amountPhp": "1100"}, {"amountPhp": 1100.0}, {"amountPhp": 750},
    {"plan": "unknown"}, {"reference": "   "}, {"reference": "a" * 161}, {"evidence": "\n"},
    {"evidence": "a" * 161}, {"evidence": None}, {"reason": "unexpected"}, {"days": None},
])
def test_strict_payment_input(db, changes):
    with pytest.raises(ValidationError):
        AdminChange(**{**db.payload(), **changes})


@pytest.mark.parametrize("changes", [
    {"days": True}, {"days": "2"}, {"days": 2.0}, {"days": 31}, {"days": 0},
    {"reason": " "}, {"reason": "a" * 241}, {"amountPhp": None}, {"plan": "starter"},
    {"reference": "ref"}, {"evidence": "evidence"},
])
def test_strict_extension_input(db, changes):
    with pytest.raises(ValidationError):
        AdminChange(**{**db.payload(EXTEND), **changes})


@pytest.mark.parametrize("plan", PRICES_PHP)
def test_trial_to_verified_payment_is_one_month_from_now(db, plan):
    del db.branch["lifecycle"]  # legacy branch
    body = AdminChange(**{**db.payload(), "plan": plan, "amountPhp": PRICES_PHP[plan]})
    end = next_month_at(NOW, ZONE)
    assert apply_change(db, ADMIN, body) == {"action": "payment", "at": NOW, "plan": plan, "periodEndAt": end}
    assert db.entitlement == {
        **SCOPE, "subscriptionStatus": "active", "plan": plan, "trialStartedAt": NOW - DAY,
        "periodStartAt": NOW, "periodEndAt": end, "updatedAt": NOW,
    }
    assert db.branch["lifecycle"] == {"billingBlocked": False}
    key = sha256(b"RECEIPT-001").hexdigest()
    claim = db.root["subscriptionPaymentRefs"][key]
    assert claim.pop("attempt")
    assert claim == {"companyId": C, "branchId": B, "plan": plan, "state": "processed"}
    assert db.root["subscriptionPayments"][C][B][key] == {
        "reference": "RECEIPT-001", "amountPhp": PRICES_PHP[plan], "plan": plan,
        "verifiedAt": NOW, "periodEndAt": end, "operator": "platform",
        "verificationEvidence": sha256(b"provider-verification-1").hexdigest(),
    }
    assert db.audit() == {
        "action": "admin_payment", "actorUid": ADMIN, "at": NOW, "plan": plan,
        "periodEndAt": end, "amountPhp": PRICES_PHP[plan], "previousPlan": "starter",
        "previousEndAt": NOW + 13 * DAY,
    }
    assert "provider-verification-1" not in str(db.root)


@pytest.mark.parametrize("case", ["renew", "switch", "expired", "cancelled"])
def test_paid_period_preserved_only_on_same_active_tier(db, case):
    db.entitlement.update(trialStartedAt=at(1, 1), periodStartAt=at(1, 31), periodEndAt=at(2, 29),
                          subscriptionStatus="active", plan="premium" if case == "switch" else "starter")
    if case == "expired":
        db.entitlement["periodEndAt"] = NOW
    if case == "cancelled":
        db.entitlement.update(subscriptionStatus="cancelled", cancelledAt=NOW - DAY)
        db.branch["lifecycle"]["billingBlocked"] = True
    apply_change(db, ADMIN, AdminChange(**db.payload()))
    assert db.entitlement["periodStartAt"] == (at(1, 31) if case == "renew" else NOW)
    assert db.entitlement["periodEndAt"] == (at(3, 31) if case == "renew" else at(3, 10))
    assert db.entitlement["trialStartedAt"] == at(1, 1)
    assert db.entitlement["subscriptionStatus"] == "active" and "cancelledAt" not in db.entitlement
    assert db.branch["lifecycle"] == {"status": "active", "lastActivityAt": NOW - DAY, "billingBlocked": False}


@pytest.mark.parametrize("expired", [True, False])
def test_extension_preserves_original_trial_and_rejects_stale_resubmit(db, expired):
    if expired:
        db.entitlement.update(trialStartedAt=NOW - 15 * DAY, periodStartAt=NOW - 15 * DAY, periodEndAt=NOW - DAY)
    before = db.entitlement.copy()
    end = max(NOW, before["periodEndAt"]) + 3 * DAY
    body = AdminChange(**db.payload(EXTEND))
    result = apply_change(db, ADMIN, body)
    assert result == {"action": "extendTrial", "at": NOW, "plan": "starter", "periodEndAt": end}
    assert db.entitlement == {**before, "periodEndAt": end, "updatedAt": NOW}
    assert not {"subscriptionPaymentRefs", "subscriptionPayments"} & db.root.keys()
    assert "Training postponed" not in str(db.root)
    assert db.audit() == {
        "action": "admin_extendTrial", "actorUid": ADMIN, "at": NOW, "plan": "starter", "days": 3,
        "reasonHash": sha256(b"Training postponed").hexdigest(), "periodEndAt": end,
        "previousPlan": "starter", "previousEndAt": before["periodEndAt"],
    }
    conflict(db, body)
    apply_change(db, ADMIN, AdminChange(**db.payload(EXTEND)))
    assert db.entitlement["periodEndAt"] == end + 3 * DAY
    assert len(db.root["lifecycleAudit"][C][B]) == 3


@pytest.mark.parametrize("changes", [
    {"subscriptionStatus": "active"}, {"subscriptionStatus": "cancelled"}, {"plan": "premium"},
    {"periodStartAt": NOW}, {"trialStartedAt": None}, {"periodEndAt": NOW - DAY},
    {"trialStartedAt": True}, {"periodEndAt": 10 ** 400}, {"cancelledAt": NOW},
    {"companyId": "company-other"}, {"branchId": "branch-other"}, {"ownerUid": "other"},
])
def test_only_valid_original_trial_can_be_extended(db, changes):
    db.entitlement.update(changes)
    conflict(db, AdminChange(**db.payload(EXTEND)))


@pytest.mark.parametrize("path,value", [
    ("lifecycleMaintenance/enabled", True), ("deletionTombstones/" + C + "/_business", {}),
    (f"deletionTombstones/{C}/{B}", False), (f"{C}/lifecycle/status", "closing"),
    (f"{C}/companyProfile/companyId", "company-other"), (f"{C}/companyProfile/ownerUids/owner", False),
    (f"{C}/users/owner/isActive", False), (f"{C}/users/owner/uid", "other"),
    (f"{C}/branches/{B}/branchProfile/companyId", "company-other"),
    (f"{C}/branches/{B}/branchProfile/branchId", "branch-other"),
    (f"{C}/branches/{B}/branchProfile/ownerUid", "other"),
    (f"{C}/branches/{B}/branchProfile/timezone", "Not/A_Timezone"),
    (f"{C}/branches/{B}/lifecycle/status", "deleting"), (f"{C}/branches/{B}/lifecycle/status", "deleted"),
    (f"{C}/branches/{B}/lifecycle/billingBlocked", True), (f"{C}/branches/{B}/lifecycle", []),
    ("subscriptionPaymentRefs", "broken"), ("lifecycleAudit", "broken"),
])
def test_unavailable_or_inconsistent_workspace_cannot_claim_payment(db, path, value):
    *parents, key = path.split("/")
    row = db.root
    for part in parents:
        row = row.setdefault(part, {})
    row[key] = value
    conflict(db, AdminChange(**db.payload()))


@pytest.mark.parametrize("state", ["pending", "processed"])
def test_global_cli_claim_blocks_another_branch_without_mutating_it(db, state):
    key = sha256(b"RECEIPT-001").hexdigest()
    db.root["subscriptionPaymentRefs"] = {key: {"companyId": "company-other", "state": state}}
    conflict(db, AdminChange(**db.payload()))


def test_retry_detects_competing_update_and_disposes_of_first_proposal(db):
    body = AdminChange(**db.payload())
    db.retry = lambda root: root["billingEntitlements"][C][B].update(periodEndAt=NOW + 25 * DAY)
    with pytest.raises(HTTPException) as error:
        apply_change(db, ADMIN, body)
    assert error.value.status_code == 409
    assert db.entitlement["periodEndAt"] == NOW + 25 * DAY
    assert not {"subscriptionPaymentRefs", "subscriptionPayments"} & db.root.keys()
    assert set(db.root["lifecycleAudit"][C][B]) == {"earlier"}


def test_revision_is_order_independent_but_binds_lifecycle(db):
    body = AdminChange(**db.payload())
    lifecycle = db.branch["lifecycle"]
    lifecycle.update(lastActivityAt=NOW, activityDigest="new", visits=3)
    assert revision(dict(reversed(db.entitlement.items())), lifecycle) == body.revision
    assert revision(db.entitlement, {**lifecycle, "deleteAt": NOW}) != body.revision
    lifecycle["billingBlocked"] = False
    conflict(db, body)


def test_report_eligibility_handles_corrupt_records(db):
    profile = db.branch["branchProfile"]
    assert eligibility(C, B, profile, db.entitlement, {}, NOW) == (True, True)
    for malformed in (None, 1, "", [], {}, {"plan": []}):
        assert eligibility(C, B, profile, malformed, {}, NOW) == (False, False)
    assert eligibility(C, B, profile, {**db.entitlement, "plan": []}, {}, NOW) == (False, False)
    assert eligibility(C, B, {**profile, "timezone": []}, db.entitlement, {}, NOW) == (False, False)
