"""Check real overlap with in-memory reads; no network or stopwatch assertions."""

from collections import Counter
from threading import Barrier, Lock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from test_ai_endpoint import body, send, setup

BRANCH = "company-test/branches/branch-test"
SCOPE = dict(company="company-test", branch="branch-test", mode="opschat")
BILL = "billingEntitlements/company-test/branch-test"
BRANCH_CHECKS = {"lifecycleMaintenance/enabled", f"{BRANCH}/lifecycle", f"{BRANCH}/branchProfile"}
SUBSCRIPTION_CHECKS = {"company-test/lifecycle/status", "deletionTombstones/company-test/branch-test", BILL}


@pytest.mark.parametrize("plan,role", [("premium", "manager"), ("starter", "owner")])
def test_chat_overlaps_scoped_reads_and_authorizes_afresh(monkeypatch, plan, role):
    app, service, gateway = setup(plan)
    context = {f"{BRANCH}/{path}" for path in (
        "analytics/summary", "analytics/products", "analytics/daily", "analytics/hourly",
        "categories", "branchProfile/timezone",
    )}
    if plan == "premium":
        context.add(f"{BRANCH}/inventory")
    # Each batch must overlap: no GET can finish before the others have started.
    barriers = {}
    for batch in (BRANCH_CHECKS, SUBSCRIPTION_CHECKS, context):
        barriers.update(dict.fromkeys(batch, Barrier(len(batch), timeout=3)))
    original = service.db.reference
    lock = Lock()
    reads = Counter()

    def reference(path=""):
        ref = original(path)
        get = ref.get

        def traced_get():
            with lock:
                reads[path] += 1
            if path in barriers:
                barriers[path].wait()
            return get()

        ref.get = traced_get
        return ref

    monkeypatch.setattr(service.db, "reference", reference)
    # No lifespan: the unrelated retention job also uses this fake DB.
    response = send(TestClient(app), body("opschat", question="Hello"), role=role)
    assert response.status_code == 200 and len(gateway.calls) == 1
    # Initial, reservation, pre-provider, post-provider. No cross-check cache.
    assert all(reads[key] == 4 for key in BRANCH_CHECKS | SUBSCRIPTION_CHECKS)
    assert reads[f"company-test/users/{role}"] == 4
    assert reads[f"company-test/companyProfile/ownerUids/{role}"] == 4
    if role == "manager":
        assert reads[f"{BRANCH}/users/manager"] == 4
    assert all(reads[key] == 1 for key in context)
    assert not reads[f"{BRANCH}/lifecycle/status"]
    if plan == "starter":
        assert not reads[f"{BRANCH}/inventory"]
    assert not any(reads[key] for key in ("", "company-test", BRANCH, f"{BRANCH}/analytics", f"{BRANCH}/logs"))


@pytest.mark.parametrize("path,value", [
    ("lifecycleMaintenance/enabled", True),
    (f"{BRANCH}/lifecycle/status", "closing"),
    (f"{BRANCH}/lifecycle/billingBlocked", True),
    (f"{BRANCH}/branchProfile/managerUid", "replacement"),
    ("company-test/lifecycle/status", "deleted"),
    ("deletionTombstones/company-test/branch-test", True),
    (f"{BILL}/subscriptionStatus", "cancelled"),
])
def test_each_guard_can_revoke_the_next_grant(path, value):
    _, service, _ = setup("premium")
    assert service.authorize(uid="manager", **SCOPE).plan == "premium"
    service.db.reference(path).set(value)
    with pytest.raises(HTTPException) as denied:
        service.authorize(uid="manager", **SCOPE)
    assert denied.value.status_code == 403


def test_parallel_read_failure_blocks_generation(monkeypatch):
    app, service, gateway = setup("premium")
    original = service.db.reference

    def unavailable(path=""):
        if path == "deletionTombstones/company-test/branch-test":
            raise RuntimeError("PRIVATE_DATABASE_CANARY")
        return original(path)

    monkeypatch.setattr(service.db, "reference", unavailable)
    response = send(TestClient(app), body("opschat", question="Hello"))
    assert response.status_code == 503 and not gateway.calls
    assert "PRIVATE_DATABASE_CANARY" not in response.text
