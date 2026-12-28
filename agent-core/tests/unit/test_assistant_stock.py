"""Authenticated assistant inventory behavior using an isolated transactional double."""
from copy import deepcopy
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from tests.unit.test_stock import (
    BRANCH, COMPANY, KIOSK, STAFF, STOCK_PATH, Database, Reference, adjustment, branch, change, size,
)
from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.stock import FirebaseStockService

NOW = 1_800_000_000_000
SCOPE = {"companyId": COMPANY, "branchId": BRANCH}
PREVIEW = {**SCOPE, **change(), "operation": "add", "productName": "Tea", "unit": "cups"}
LOOKUP = {**PREVIEW, "operation": "lookup", "amount": None}


@pytest.fixture
def system():
    db = Database(NOW)
    db.data["billingEntitlements"][COMPANY][BRANCH].update(plan="premium", periodEndAt=NOW + 600_000)
    service = FirebaseStockService(db, clock=lambda: NOW)
    verifier = FakeIdentityVerifier({uid: VerifiedIdentity(uid) for uid in (STAFF, KIOSK, "manager", "owner")})
    with TestClient(create_app(stock_service=service, identity_verifier=verifier)) as client:
        def post(action, payload, uid="manager", status=200):
            headers = {"Authorization": f"Bearer {uid}"} if uid else {}
            response = client.post(f"/api/inventory/assistant/{action}", json=payload, headers=headers)
            assert response.status_code == status, response.text
            assert response.headers["cache-control"] == "no-store"
            return response.json()

        yield db, service, post


def confirmation(preview):
    return {**SCOPE, "adjustmentId": preview["adjustmentId"], "confirmed": True}


def test_lookup_reads_real_row_without_persisting_or_inventing_one(system):
    db, _, post = system
    item = branch(db)["inventory"]["Drinks"]["tea"]
    item["sizes"]["Medium"] = 0
    item["unit"] = "boxes"
    before = db.data
    assert post("preview", {**LOOKUP, "unit": "boxes"}, uid="owner") == {
        "productName": "Tea", "size": "Medium", "unit": "boxes", "operation": "lookup",
        "before": 0, "after": 0, "adjustmentId": None, "expiresAt": None,
    }
    assert before is db.data
    del item["unit"]
    assert post("preview", {**LOOKUP, "unit": "units"})["before"] == 0
    del item["sizes"]["Medium"]
    post("preview", {**LOOKUP, "unit": "units"}, status=409)


@pytest.mark.parametrize("op,amount,after", [("add", 3, 11), ("set", 0, 0), ("remove", 5, 3)])
def test_preview_then_explicit_confirmation_preserves_audit_and_metadata(system, op, amount, after):
    db, _, post = system
    before = deepcopy(branch(db))
    preview = post("preview", {**PREVIEW, "operation": op, "amount": amount})
    assert UUID(preview["adjustmentId"]).version == 4
    assert preview == {
        "productName": "Tea", "unit": "cups", "size": "Medium", "operation": op,
        "before": 8, "after": after, "adjustmentId": preview["adjustmentId"], "expiresAt": NOW + 300_000,
    }
    pending = branch(db)["assistantStockPreviews"]
    assert branch(db) == {**before, "assistantStockPreviews": pending}
    assert set(pending) == {"manager"} and "productName" not in pending["manager"]
    assert post("confirm", confirmation(preview)) == {
        "adjustmentId": preview["adjustmentId"], "duplicate": False, "before": 8, "after": after,
    }
    assert "assistantStockPreviews" not in branch(db)
    assert size(db) == {"stock": after, "currentStock": after, "unit": "cups", "qrStockGeneration": "original-row",
                        "lastUpdated": NOW, "lastModifiedBy": "manager"}
    key, = branch(db)["stockAdjustments"]
    entry = branch(db)["inventoryHistory"][STOCK_PATH][key]
    assert entry["userId"] == "manager" and entry["quantity"] == abs(after - 8)
    assert entry["previousStock"] == 8 and entry["newStock"] == after
    assert branch(db)["stockAdjustments"][key]["changes"] == [
        {"categoryId": "Drinks", "itemId": "tea", "size": "Medium", **entry}]


def test_lost_response_replays_original_receipt_after_other_changes_and_expiry(system, monkeypatch):
    db, service, post = system
    body = confirmation(post("preview", PREVIEW))
    transaction = Reference.transaction

    def lose_reply(ref, apply):
        transaction(ref, apply)
        raise TimeoutError("private database error")

    with monkeypatch.context() as m:
        m.setattr(Reference, "transaction", lose_reply)
        assert "private" not in post("confirm", body, status=503)["detail"]
    assert size(db)["stock"] == 11
    service.clock = lambda: NOW + 301_000
    service.adjust(uid=STAFF, body=adjustment())
    next_change = post("preview", PREVIEW)
    saved = deepcopy(db.data)
    assert post("confirm", body) == {"adjustmentId": body["adjustmentId"], "duplicate": True, "before": 8, "after": 11}
    assert saved == db.data and size(db)["stock"] == 14
    assert post("confirm", confirmation(next_change))["after"] == 17
    branch(db)["branchProfile"].pop("managerUid")
    post("confirm", body, status=403)


@pytest.mark.parametrize("conflict,status", [("access", 403), ("sale", 409)])
def test_conflicting_transaction_retry_rechecks_snapshot(system, monkeypatch, conflict, status):
    db, _, post = system
    body = confirmation(post("preview", PREVIEW))
    transaction = Reference.transaction

    def retry(ref, apply):
        # Discard an optimistic attempt, as Firebase does after a conflicting PUT.
        apply(ref.get())
        if conflict == "access":
            branch(db)["users"]["manager"]["isActive"] = False
        else:
            size(db).update(stock=7, currentStock=7)
        return transaction(ref, apply)

    monkeypatch.setattr(Reference, "transaction", retry)
    post("confirm", body, status=status)
    assert size(db)["stock"] == (7 if conflict == "sale" else 8)
    assert "stockAdjustments" not in branch(db) and "inventoryHistory" not in branch(db)


def test_supersession_cancellation_expiry_and_scope(system):
    db, service, post = system
    db.data[COMPANY]["branches"]["branch-two"] = deepcopy(branch(db))
    entitlements = db.data["billingEntitlements"][COMPANY]
    entitlements["branch-two"] = deepcopy(entitlements[BRANCH])
    first = post("preview", PREVIEW)
    second = post("preview", PREVIEW)
    assert first != second and len(branch(db)["assistantStockPreviews"]) == 1
    owner = post("preview", PREVIEW, uid="owner")
    post("confirm", {**confirmation(owner), "branchId": "branch-two"}, uid="owner", status=409)
    post("confirm", confirmation(owner), status=409)
    post("confirm", confirmation(first), status=409)
    post("cancel", {**SCOPE, "adjustmentId": first["adjustmentId"]}, status=409)
    cancel = {**SCOPE, "adjustmentId": second["adjustmentId"]}
    assert post("cancel", cancel) == {"adjustmentId": second["adjustmentId"], "cancelled": True}
    post("cancel", cancel, status=409)
    post("confirm", confirmation(second), status=409)
    service.clock = lambda: owner["expiresAt"]
    post("confirm", confirmation(owner), uid="owner", status=409)
    post("preview", PREVIEW)
    assert set(branch(db)["assistantStockPreviews"]) == {"manager"}
    assert size(db)["stock"] == 8 and "stockAdjustments" not in branch(db)


@pytest.mark.parametrize("field", ["stock", "currentStock", "name", "unit", "qrStockGeneration", "lastUpdated", "variant"])
def test_stale_confirmation_rejected_without_writes(system, field):
    db, _, post = system
    body = confirmation(post("preview", PREVIEW))
    menu = branch(db)["categories"]["Drinks"]["tea"]
    if field == "name":
        menu["name"] = "New tea"
    elif field == "variant":
        del menu["sizes"]["Medium"]
    elif field == "stock":
        size(db).update(stock=7, currentStock=7)
    else:
        size(db)[field] = 7 if field in {"lastUpdated", "currentStock"} else "new"
    saved = deepcopy(db.data)
    post("confirm", body, status=409)
    assert db.data == saved


@pytest.mark.parametrize("field", ["basic", "starter", "expired", "cancelled", "maintenance", "closing",
                                   "tombstone", "billingBlocked", "role", "reassigned", "inactive"])
def test_access_rechecked_for_lookup_preview_confirm_cancel(system, field):
    db, _, post = system
    body = confirmation(post("preview", PREVIEW))
    entitlement = db.data["billingEntitlements"][COMPANY][BRANCH]
    if field in {"basic", "starter"}:
        entitlement["plan"] = field
    elif field == "expired":
        entitlement["periodEndAt"] = NOW
    elif field == "cancelled":
        entitlement["subscriptionStatus"] = field
    elif field == "maintenance":
        db.data["lifecycleMaintenance"] = {"enabled": True}
    elif field == "closing":
        db.data[COMPANY]["lifecycle"] = {"status": "closing"}
    elif field == "tombstone":
        db.data["deletionTombstones"] = {COMPANY: {BRANCH: NOW}}
    elif field == "billingBlocked":
        branch(db)["lifecycle"] = {"billingBlocked": True}
    elif field == "role":
        branch(db)["users"]["manager"]["role"] = "staff"
    elif field == "reassigned":
        branch(db)["branchProfile"]["managerUid"] = "other"
    else:
        db.data[COMPANY]["users"]["manager"]["isActive"] = False
    saved = deepcopy(db.data)
    post("preview", LOOKUP, status=403)
    post("preview", PREVIEW, status=403)
    post("confirm", body, status=403)
    post("cancel", {**SCOPE, "adjustmentId": body["adjustmentId"]}, status=403)
    assert db.data == saved


def test_bad_or_untrusted_inputs_never_save(system):
    db, service, post = system
    saved = deepcopy(db.data)
    for uid in (None, STAFF, KIOSK):
        post("preview", LOOKUP, uid=uid, status=403 if uid else 401)
    for patch in ({"operation": "lookup"}, {"amount": 0}, {"amount": -1}, {"amount": "1"}, {"amount": None},
                  {"amount": 4.2}, {"amount": True}, {"amount": 1_000_001}, {"itemId": "path/tea"},
                  {"operation": "delete"}, {"message": "private chat"}, {"adjustmentId": str(uuid4())}):
        response = post("preview", {**PREVIEW, **patch}, status=422)
        assert "private chat" not in str(response)
    for patch in ({"operation": "set", "amount": 8}, {"operation": "remove", "amount": 9},
                  {"amount": 1_000_000}, {"productName": "Coffee"}, {"unit": "boxes"}):
        post("preview", {**PREVIEW, **patch}, status=409)
    assert db.data == saved
    body = confirmation(post("preview", PREVIEW))
    for value in [None, False, 1, "true"]:
        post("confirm", {**body, "confirmed": value}, status=422)
    post("confirm", {**body, "after": 9}, status=422)
    post("confirm", {**body, "adjustmentId": str(uuid4())}, status=409)
    assert size(db)["stock"] == 8
    manual = adjustment()
    service.adjust(uid="manager", body=manual)
    post("confirm", {**body, "adjustmentId": str(manual.adjustmentId)}, status=409)
