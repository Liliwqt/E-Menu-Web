"""Paid QR retry and owned receipt recovery through the kiosk routes (synthetic only)."""
from copy import deepcopy

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tests.unit.test_payments import BRANCH, COMPANY, UID, branch, request, service, stock
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.routes.payments import router

CHECKOUTS = "/api/payments/qrph/checkouts"
SCOPE = {"companyId": COMPANY, "branchId": BRANCH}
SECOND_UID = "second-fixture-device"


@pytest.fixture
def checkout():
    db, gateway, payments = service()
    app = FastAPI()
    app.include_router(router)
    app.state.payment_service = payments
    app.state.identity_verifier = FakeIdentityVerifier({
        "device": VerifiedIdentity(UID),
        "second-device": VerifiedIdentity(SECOND_UID),
    })
    with TestClient(app, headers={"Authorization": "Bearer device"}) as client:
        yield db, gateway, client


def start(client, body):
    return client.post(CHECKOUTS, json=body.model_dump(mode="json"))


def status(client, body, **kwargs):
    return client.get(f"{CHECKOUTS}/{body.orderId}", params=SCOPE, **kwargs)


def settle(checkout):
    db, gateway, client = checkout
    body = request()
    pending = start(client, body)
    assert pending.status_code == 200 and pending.json()["status"] == "awaiting_payment"
    gateway.state = "succeeded"
    paid = status(client, body)
    assert paid.status_code == 200 and paid.json()["status"] == "paid"
    return body, paid.json()


def private_claim(db, body):
    return db.data["paymentReservationIndex"][str(body.orderId)]


def reservation(db, body):
    return branch(db)["paymentReservations"][str(body.orderId)]


def assert_rejected(response, code):
    assert response.status_code == 409
    assert response.headers["X-Payment-Operation"] == "status-required"
    assert response.headers["X-Payment-Error"] == code
    assert response.headers["Cache-Control"] == "no-store"
    assert isinstance(response.json()["detail"], str)
    assert "status" not in response.json()


@pytest.mark.parametrize(
    "order_state,receipt_state",
    [("PAID_CONFIRMED", "paid"), ("REFUND_PENDING", "paid"), ("REFUNDED", "refunded")],
)
def test_same_cart_returns_settled_receipt_even_after_menu_changes(checkout, order_state, receipt_state):
    db, gateway, client = checkout
    body, paid = settle(checkout)
    order = branch(db)["logs"][str(body.orderId)]
    order["paymentStatus"] = order_state
    if order_state == "REFUNDED":
        private_claim(db, body)["status"] = reservation(db, body)["status"] = "refunded"
    assert private_claim(db, body)["settledRequestFingerprint"] == reservation(db, body)["requestFingerprint"]
    assert "requestFingerprint" not in order and "settledRequestFingerprint" not in order
    branch(db)["categories"]["Drinks"]["coffee"]["price"] = 320
    before = deepcopy(db.data)
    retry = start(client, body)
    assert retry.status_code == 200 and retry.json() == {**paid, "status": receipt_state, "expiresAt": 0}
    assert gateway.creates == 1 and stock(db) == 1 and db.data == before


@pytest.mark.parametrize("change", ["customer", "same_price_different_item", "quantity_and_total"])
def test_paid_retry_receipt_is_bound_to_the_full_original_cart(checkout, change):
    db, gateway, client = checkout
    body, paid = settle(checkout)
    edited = body.model_copy(deep=True)
    if change == "customer":
        edited.customerName = "Different guest"
    elif change == "same_price_different_item":
        edited.items[0].itemId = "tea"
        branch(db)["categories"]["Drinks"]["tea"] = deepcopy(branch(db)["categories"]["Drinks"]["coffee"])
    else:
        edited.items[0].quantity = 2
        edited.expectedTotal = 220
    before = deepcopy(db.data)
    assert_rejected(start(client, edited), "cart-mismatch")
    assert status(client, body).json() == paid
    assert gateway.creates == 1 and stock(db) == 1 and db.data == before


def test_private_paid_binding_survives_removal_of_the_reservation(checkout):
    db, gateway, client = checkout
    body, paid = settle(checkout)
    del branch(db)["paymentReservations"][str(body.orderId)]
    before = deepcopy(db.data)
    retry = start(client, body)
    assert retry.status_code == 200 and retry.json() == {**paid, "expiresAt": 0}
    assert_rejected(start(client, body.model_copy(update={"customerName": "Another guest"})), "cart-mismatch")
    assert status(client, body).json() == retry.json()
    assert gateway.creates == 1 and db.data == before


def test_pre_upgrade_paid_receipt_uses_the_corresponding_original_reservation(checkout):
    db, gateway, client = checkout
    body, _ = settle(checkout)
    private_claim(db, body).pop("settledRequestFingerprint")
    before = deepcopy(db.data)
    assert start(client, body).json()["status"] == "paid"
    assert_rejected(start(client, body.model_copy(update={"customerName": "Another guest"})), "cart-mismatch")
    assert gateway.creates == 1 and db.data == before


@pytest.mark.parametrize("reservation_present", [True, False])
def test_legacy_no_fingerprint_is_lookup_only_even_after_plan_expiry(checkout, reservation_present):
    db, gateway, client = checkout
    body, _ = settle(checkout)
    private_claim(db, body).pop("settledRequestFingerprint")
    if reservation_present:
        reservation(db, body).pop("requestFingerprint")
    else:
        del branch(db)["paymentReservations"][str(body.orderId)]
    before = deepcopy(db.data)
    assert_rejected(start(client, body), "cart-fingerprint-unavailable")
    assert db.data == before
    db.data["billingEntitlements"][COMPANY][BRANCH]["periodEndAt"] = 0
    db.data["kioskEnrollments"][UID]["isActive"] = False
    branch(db)["kiosks"][UID]["isActive"] = False
    payments = client.app.state.payment_service
    payments.gateway = None
    original = status(client, body)
    assert original.status_code == 200 and original.json()["status"] == "paid"
    assert gateway.creates == 1 and stock(db) == 1


def test_conflicting_bindings_never_fallback_to_the_digest_that_matches(checkout):
    db, gateway, client = checkout
    body, _ = settle(checkout)
    reservation(db, body)["requestFingerprint"] = "0" * 64
    before = deepcopy(db.data)
    assert_rejected(start(client, body), "cart-mismatch")
    assert gateway.creates == 1 and db.data == before


def test_settled_claim_alone_cannot_create_a_replacement_payment(checkout):
    db, gateway, client = checkout
    body, _ = settle(checkout)
    del branch(db)["paymentReservations"][str(body.orderId)]
    del branch(db)["logs"][str(body.orderId)]
    before = deepcopy(db.data)
    assert_rejected(start(client, body), "receipt-unavailable")
    assert gateway.creates == 1 and stock(db) == 1 and db.data == before


def test_only_owning_device_can_recover_a_receipt_without_its_reservation(checkout):
    db, gateway, client = checkout
    body, _ = settle(checkout)
    del branch(db)["paymentReservations"][str(body.orderId)]
    db.data["kioskEnrollments"][SECOND_UID] = {"companyId": COMPANY, "branchId": BRANCH, "isActive": True}
    branch(db)["kiosks"][SECOND_UID] = {"isActive": True}
    assert status(client, body).status_code == 200
    other = status(client, body, headers={"Authorization": "Bearer second-device"})
    assert other.status_code == 404 and other.json() == {"detail": "QR checkout was not found"}
    assert gateway.creates == 1


def test_same_cart_pending_retry_and_expired_plan_status_are_unchanged(checkout):
    db, gateway, client = checkout
    body = request()
    first = start(client, body)
    assert first.status_code == 200 and first.json()["status"] == "awaiting_payment"
    again = start(client, body)
    assert again.status_code == 200 and again.json() == first.json()
    assert "settledRequestFingerprint" not in private_claim(db, body)
    db.data["billingEntitlements"][COMPANY][BRANCH]["periodEndAt"] = 0
    gateway.state = "succeeded"
    done = status(client, body)
    assert done.status_code == 200 and done.json()["status"] == "paid"
    assert gateway.creates == 1 and stock(db) == 1
