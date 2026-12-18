"""QR stock and cancellation invariants; in-memory database and fake payment gateway only."""
from copy import deepcopy
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from tests.unit.test_payments import BRANCH, COMPANY, UID, MemoryReference, branch, request, service, stock
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.routes.payments import router
from touchorders_core.api.routes.stock import StockRequest
from touchorders_core.api.stock import FirebaseStockService


def cancellation(service, body):
    return service.cancel_checkout(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))


def status(service, body):
    return service.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))


def reservation(db, body):
    return branch(db)["paymentReservations"][str(body.orderId)]


def size_rows(db, item="coffee"):
    return branch(db)["inventory"]["Drinks"][item]["sizes"]


def add_tea(db, body, *, tracked=False):
    branch(db)["categories"]["Drinks"]["tea"] = deepcopy(branch(db)["categories"]["Drinks"]["coffee"])
    body.items.append(body.items[0].model_copy(update={"itemId": "tea"}))
    body.expectedTotal += 110
    if tracked:
        branch(db)["inventory"]["Drinks"]["tea"] = {"sizes": {"Medium": {"stock": 6}}}


def expire(db, gateway, service, body):
    gateway.state = "awaiting_payment_method"
    reservation(db, body)["expiresAt"] = 1
    return status(service, body)


@pytest.mark.parametrize("unattached", [True, False])
def test_mixed_cart_credits_only_the_record_actually_debited(unattached):
    db, gateway, payments = service()
    body = request()
    add_tea(db, body)  # Tea is offered but has never been tracked.
    gateway.raise_on_create = unattached
    payments.start_checkout(uid=UID, body=body)
    held = reservation(db, body)
    assert held["stockChangesVersion"] == 2
    assert [(c["itemId"], c["quantity"]) for c in held["stockChanges"]] == [("coffee", 1)]
    branch(db)["inventory"]["Drinks"]["tea"] = {"sizes": {"Medium": {"stock": 10}}}
    if unattached:
        assert cancellation(payments, body)["status"] == "cancelled"
    else:
        assert expire(db, gateway, payments, body)["status"] == "expired"
    status(payments, body)  # Terminal replays are stock-neutral.
    assert stock(db) == 2 and size_rows(db, "tea")["Medium"]["stock"] == 10
    assert "paymentStockReviews" not in branch(db)


def test_simultaneous_holds_share_record_identity_but_settle_independently():
    db, gateway, payments = service()
    first, second = request(), request()
    for body in (first, second):
        payments.start_checkout(uid=UID, body=body)
    assert stock(db) == 0
    assert reservation(db, first)["stockChanges"][0]["generation"] == reservation(db, second)["stockChanges"][0]["generation"]
    assert expire(db, gateway, payments, first)["status"] == "expired" and stock(db) == 1
    gateway.state = "succeeded"
    assert status(payments, second)["status"] == "paid"
    assert status(payments, first)["status"] == "expired" and stock(db) == 1
    assert "paymentStockReviews" not in branch(db)


def test_empty_proven_ledger_remains_unambiguous_after_rtdb_elides_empty_array():
    db, gateway, payments = service()
    body = request()
    branch(db).pop("inventory")
    payments.start_checkout(uid=UID, body=body)
    assert reservation(db, body).pop("stockChanges") == []
    branch(db)["inventory"] = {"Drinks": {"coffee": {"sizes": {"Medium": {"stock": 3}}}}}
    assert expire(db, gateway, payments, body)["status"] == "expired"
    assert stock(db) == 3 and "paymentStockReviews" not in branch(db)


@pytest.mark.parametrize("old_record", [3, {"currentStock": "3", "unit": "cups"}])
def test_new_hold_normalizes_supported_legacy_stock_and_preserves_later_adjustment(old_record):
    db, gateway, payments = service()
    body = request()
    size_rows(db)["Medium"] = deepcopy(old_record)
    payments.start_checkout(uid=UID, body=body)
    generation = reservation(db, body)["stockChanges"][0]["generation"]
    row = size_rows(db)["Medium"]
    assert row["stock"] == 2 and row["qrStockGeneration"] == generation
    row.update(stock=9, currentStock=9)
    assert expire(db, gateway, payments, body)["status"] == "expired"
    row = size_rows(db)["Medium"]
    assert row["stock"] == row["currentStock"] == 10 and row["qrStockGeneration"] == generation
    if isinstance(old_record, dict):
        assert row["unit"] == "cups"


@pytest.mark.parametrize("row_state", ["removed", "recreated", "invalid_stock"])
def test_uncertain_row_is_sent_for_review_while_unchanged_row_is_restored(row_state):
    db, gateway, payments = service()
    body = request()
    add_tea(db, body, tracked=True)
    payments.start_checkout(uid=UID, body=body)
    ledger = reservation(db, body)["stockChanges"]
    tea = next(c for c in ledger if c["itemId"] == "tea")
    if row_state == "removed":
        del size_rows(db, "tea")["Medium"]
    elif row_state == "recreated":
        size_rows(db, "tea")["Medium"] = {"stock": 7}
    else:
        size_rows(db, "tea")["Medium"]["stock"] = "not set"
    untouched = deepcopy(size_rows(db, "tea"))
    assert expire(db, gateway, payments, body)["status"] == "expired"
    assert stock(db) == 2 and size_rows(db, "tea") == untouched
    reviews = branch(db)["paymentStockReviews"][str(body.orderId)]
    assert list(reviews) == ["attempt-1"]
    issue = {"removed": "record_missing", "recreated": "record_replaced", "invalid_stock": "invalid_stock"}[row_state]
    assert reviews["attempt-1"]["lines"] == [{**tea, "issue": issue}]
    assert reviews["attempt-1"]["quantityBasis"] == "deducted"
    assert reviews["attempt-1"]["status"] == "open"
    assert status(payments, body)["status"] == "expired"
    assert branch(db)["paymentStockReviews"][str(body.orderId)] == reviews


@pytest.mark.parametrize("unattached", [True, False])
def test_legacy_requested_lines_never_auto_credit_and_audit_survives_retry(unattached):
    db, gateway, payments = service()
    body = request()
    gateway.raise_on_create = unattached
    payments.start_checkout(uid=UID, body=body)
    held = reservation(db, body)
    held.pop("stockChangesVersion")
    requested = [{"categoryId": "Drinks", "itemId": "coffee", "size": "Medium", "quantity": 1}]
    held["stockChanges"] = deepcopy(requested)
    if unattached:
        assert cancellation(payments, body)["status"] == "cancelled"
    else:
        assert expire(db, gateway, payments, body)["status"] == "expired"
    assert stock(db) == 1
    review = deepcopy(branch(db)["paymentStockReviews"][str(body.orderId)]["attempt-1"])
    assert review["lines"] == requested and review["quantityBasis"] == "requested"
    assert review["reason"] == "legacy_requested_not_proven" and set(review) == {
        "status", "createdAt", "reason", "quantityBasis", "lines"}
    gateway.raise_on_create = False
    gateway.state = "awaiting_next_action"
    payments.start_checkout(uid=UID, body=body)
    assert reservation(db, body)["attempt"] == 2 and stock(db) == 0
    assert branch(db)["paymentStockReviews"][str(body.orderId)]["attempt-1"] == review


def test_legacy_paid_settlement_does_not_depend_on_an_unpaid_stock_review():
    db, gateway, payments = service()
    body = request()
    payments.start_checkout(uid=UID, body=body)
    reservation(db, body).pop("stockChangesVersion")
    gateway.state = "succeeded"
    assert status(payments, body)["status"] == "paid" and stock(db) == 1
    assert "paymentStockReviews" not in branch(db)


def client_for(payments):
    app = FastAPI()
    app.include_router(router)
    app.state.payment_service = payments
    app.state.identity_verifier = FakeIdentityVerifier({"fixture": VerifiedIdentity(UID)})
    return TestClient(app, headers={"Authorization": "Bearer fixture"})


@pytest.mark.parametrize("state", ["pointer_inactive", "branch_inactive", "other_branch", "plan_expired"])
def test_new_cancel_through_kiosk_route_requires_authorized_enrollment(state):
    db, gateway, payments = service()
    body = request()
    if state == "pointer_inactive":
        db.data["kioskEnrollments"][UID]["isActive"] = False
    elif state == "branch_inactive":
        branch(db)["kiosks"][UID]["isActive"] = False
    elif state == "other_branch":
        db.data["kioskEnrollments"][UID]["branchId"] = "branch-elsewhere"
    else:
        db.data["billingEntitlements"][COMPANY][BRANCH]["periodEndAt"] = 0
    before = deepcopy(db.data)
    with client_for(payments) as client:
        response = client.post(f"/api/payments/qrph/checkouts/{body.orderId}/cancel",
                               params={"companyId": COMPANY, "branchId": BRANCH})
    assert response.status_code == 403 and db.data == before and gateway.creates == 0


def test_new_cancel_rechecks_enrollment_on_transaction_retry(monkeypatch):
    db, gateway, payments = service()
    body = request()
    original = MemoryReference.transaction
    def replay(ref, update):
        update(ref.get())  # A speculative callback produced a tombstone but did not commit.
        branch(db)["kiosks"][UID]["isActive"] = False
        return original(ref, update)
    monkeypatch.setattr(MemoryReference, "transaction", replay)
    with pytest.raises(HTTPException) as exc:
        cancellation(payments, body)
    assert exc.value.status_code == 403
    assert "paymentReservationIndex" not in db.data and gateway.creates == 0


def test_existing_cancel_marker_is_idempotent_after_deactivation():
    db, gateway, payments = service()
    body = request()
    assert cancellation(payments, body)["status"] == "cancelled"
    db.data["kioskEnrollments"][UID]["isActive"] = False
    branch(db)["kiosks"][UID]["isActive"] = False
    before = deepcopy(db.data)
    assert cancellation(payments, body)["status"] == "cancelled"
    assert db.data == before and gateway.creates == 0


def test_orphaned_nonterminal_claim_is_preserved_for_recovery():
    db, gateway, payments = service()
    body = request()
    db.data["paymentReservationIndex"] = {str(body.orderId): {
        "companyId": COMPANY, "branchId": BRANCH, "submittedByUid": UID, "status": "creating", "attempt": 1}}
    before = deepcopy(db.data)
    with pytest.raises(HTTPException) as exc:
        cancellation(payments, body)
    assert exc.value.status_code == 409 and db.data == before and gateway.creates == 0


def test_owned_pending_payment_reconciles_after_enrollment_and_subscription_deactivation():
    db, gateway, payments = service()
    body = request()
    payments.start_checkout(uid=UID, body=body)
    db.data["kioskEnrollments"][UID]["isActive"] = False
    branch(db)["kiosks"][UID]["isActive"] = False
    db.data["billingEntitlements"][COMPANY][BRANCH]["periodEndAt"] = 0
    assert cancellation(payments, body)["status"] == "cancel_requested" and stock(db) == 1
    gateway.state = "succeeded"
    assert status(payments, body)["status"] == "paid" and stock(db) == 1

def test_transactional_restock_and_owned_expiry_preserve_reserved_stock_identity():
    db, gateway, payments = service()
    body = request()
    staff = "fixture-stock-staff"
    db.data[COMPANY]["users"] = {staff: {"uid": staff}}
    branch(db)["branchProfile"] = {"branchId": BRANCH}
    branch(db)["users"] = {staff: {"uid": staff, "role": "staff"}}
    size_rows(db)["Medium"]["unit"] = "cups"
    size_rows(db)["Medium"]["fixtureMetadata"] = {"label": "unchanged"}
    payments.start_checkout(uid=UID, body=body)
    generation = size_rows(db)["Medium"]["qrStockGeneration"]
    adjustment = StockRequest(companyId=COMPANY, branchId=BRANCH, adjustmentId=uuid4(), mode="restock",
                              changes=[{"categoryId": "Drinks", "itemId": "coffee", "size": "Medium", "amount": 3}])
    restock = FirebaseStockService(db)
    assert restock.adjust(uid=staff, body=adjustment)["duplicate"] is False
    assert restock.adjust(uid=staff, body=adjustment)["duplicate"] is True
    assert stock(db) == 4
    db.data["kioskEnrollments"][UID]["isActive"] = False
    branch(db)["kiosks"][UID]["isActive"] = False
    assert expire(db, gateway, payments, body)["status"] == "expired"
    assert status(payments, body)["status"] == "expired"
    row = size_rows(db)["Medium"]
    assert row["stock"] == row["currentStock"] == 5
    assert row["qrStockGeneration"] == generation
    assert row["unit"] == "cups" and row["fixtureMetadata"] == {"label": "unchanged"}
    assert "paymentStockReviews" not in branch(db)
