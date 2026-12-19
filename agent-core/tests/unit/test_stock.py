"""Synthetic checks of the portal stock endpoint and atomic adjustment contract."""
import copy
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Lock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.routes.orders import OrderRequest
from touchorders_core.api.routes.stock import StockRequest
from touchorders_core.api.stock import FirebaseStockService

COMPANY, BRANCH, STAFF, KIOSK = "company-stock", "branch-stock", "staff-stock", "kiosk-stock"
STOCK_PATH = "Drinks___tea_sizes_Medium"


def fixture(now):
    return {
        "billingEntitlements": {
            COMPANY: {BRANCH: {"plan": "basic", "subscriptionStatus": "active", "periodEndAt": now + 60_000}},
        },
        "kioskEnrollments": {KIOSK: {"companyId": COMPANY, "branchId": BRANCH, "isActive": True}},
        COMPANY: {
            "users": {
                STAFF: {"uid": STAFF, "branchIds": {BRANCH: True}},
                "owner": {"uid": "owner"},
                "manager": {"uid": "manager", "branchIds": {BRANCH: True}},
            },
            "companyProfile": {"ownerUids": {"owner": True}},
            "branches": {BRANCH: {
                "branchProfile": {"ownerUid": "owner", "managerUid": "manager"},
                "users": {STAFF: {"role": "staff"}, "manager": {"role": "manager"}},
                "kiosks": {KIOSK: {"isActive": True}},
                "categories": {"Drinks": {"tea": {
                    "name": "Tea", "price": 80, "sizes": {"Large": 10, "Medium": 0},
                }}},
                "inventory": {"Drinks": {"tea": {"sizes": {
                    "Medium": {"stock": 8, "currentStock": 8, "qrStockGeneration": "original-row", "unit": "cups"},
                    "Large": {"stock": 5, "currentStock": 5},
                }}}},
            }},
        },
    }


class Reference:
    def __init__(self, db, path):
        self.db = db
        self.path = [part for part in path.split("/") if part]

    def get(self):
        cur = self.db.data
        for segment in self.path:
            cur = cur.get(segment) if isinstance(cur, dict) else None
        return copy.deepcopy(cur)

    def transaction(self, apply):
        with self.db.lock:
            value = apply(self.get())
            if not self.path:
                self.db.data = value
            else:
                cur = self.db.data
                for segment in self.path[:-1]:
                    cur = cur[segment]
                cur[self.path[-1]] = value
            return value


class Database:
    def __init__(self, now):
        self.data = fixture(now)
        self.lock = Lock()

    def reference(self, path=""):
        return Reference(self, path)


@pytest.fixture
def system():
    now = int(time.time() * 1000)
    db = Database(now)
    return db, FirebaseStockService(db, clock=lambda: now), now


def branch(db):
    return db.data[COMPANY]["branches"][BRANCH]


def size(db, name="Medium"):
    return branch(db)["inventory"]["Drinks"]["tea"]["sizes"][name]


def change(amount=3, name="Medium", **extra):
    return {"categoryId": "Drinks", "itemId": "tea", "size": name, "amount": amount, **extra}


def adjustment(mode="restock", lines=None):
    return StockRequest(companyId=COMPANY, branchId=BRANCH, adjustmentId=uuid4(),
                        mode=mode, changes=lines or [change()], note="Closing inventory")


def sale():
    return OrderRequest(companyId=COMPANY, branchId=BRANCH, orderId=uuid4(), customerName="Fixture",
                        expectedTotal=80, paymentMethod="COUNTER",
                        items=[{"categoryId": "Drinks", "itemId": "tea", "size": "Medium",
                                "quantity": 1, "expectedUnitPrice": 80}])


def test_concurrent_sale_and_restock_preserve_both_movements_and_audit(system):
    db, service, now = system
    body = adjustment()
    with ThreadPoolExecutor(max_workers=2) as pool:
        counter = pool.submit(FirebaseOrderService(db).submit, uid=KIOSK, body=sale())
        restock = pool.submit(service.adjust, uid=STAFF, body=body)
        assert counter.result()["paymentStatus"] == "PAY_AT_COUNTER"
        assert restock.result()["duplicate"] is False
    row = size(db)
    assert row["stock"] == row["currentStock"] == 10
    assert row["qrStockGeneration"] == "original-row" and row["unit"] == "cups"
    assert row["lastUpdated"] == now and row["lastModifiedBy"] == STAFF
    assert len(branch(db)["logs"]) == 1
    records = branch(db)["stockAdjustments"]
    assert len(records) == 1
    entry = next(iter(branch(db)["inventoryHistory"][STOCK_PATH].values()))
    assert entry["userId"] == STAFF and entry["timestamp"] == now
    assert entry["quantity"] == entry["newStock"] - entry["previousStock"] == 3
    assert next(iter(records.values()))["changes"][0]["newStock"] == entry["newStock"]
    before = copy.deepcopy(db.data)
    assert service.adjust(uid=STAFF, body=body)["duplicate"] is True
    assert db.data == before


def test_a_stale_size_aborts_the_entire_recount_and_history(system):
    db, service, _ = system
    body = adjustment("recount", [change(4, "Large", expectedStock=5), change(10, expectedStock=8)])
    FirebaseOrderService(db).submit(uid=KIOSK, body=sale())
    before = copy.deepcopy(db.data)
    with pytest.raises(HTTPException) as exc:
        service.adjust(uid=STAFF, body=body)
    assert exc.value.status_code == 409
    assert db.data == before
    recounted = adjustment("recount", [change(4, "Large", expectedStock=5), change(10, expectedStock=7)])
    assert not service.adjust(uid=STAFF, body=recounted)["duplicate"]
    assert size(db)["stock"] == 10 and size(db, "Large")["stock"] == 4


def test_a_submitted_adjustment_id_remains_bound_to_its_intent(system):
    db, service, _ = system
    body = adjustment()
    service.adjust(uid=STAFF, body=body)
    before = copy.deepcopy(db.data)
    other = body.model_copy(update={"note": "A different adjustment"})
    with pytest.raises(HTTPException) as exc:
        service.adjust(uid=STAFF, body=other)
    assert exc.value.status_code == 409
    assert db.data == before


@pytest.mark.parametrize("role", [STAFF, "owner", "manager"])
def test_existing_roles_can_save_on_their_active_branch(system, role):
    db, service, _ = system
    assert not service.adjust(uid=role, body=adjustment())["duplicate"]
    assert size(db)["lastModifiedBy"] == role


@pytest.mark.parametrize("role", ["legacy-owner", "unassigned-manager"])
def test_stock_requires_canonical_owner_or_current_branch_assignment(system, role):
    db, service, _ = system
    db.data[COMPANY]["users"][role] = {"uid": role}
    if role == "legacy-owner":
        branch(db)["branchProfile"]["ownerUid"] = role
    else:
        branch(db)["users"][role] = {"role": "manager"}
    before = copy.deepcopy(db.data)
    with pytest.raises(HTTPException) as exc:
        service.adjust(uid=role, body=adjustment())
    assert exc.value.status_code == 403
    assert db.data == before


@pytest.mark.parametrize("state", [
    "revoked", "unassigned", "reassigned", "inactive-company", "inactive-branch",
    "expired", "closing", "company-closing", "maintenance", "deleted",
])
def test_unavailable_membership_or_branch_is_read_only(system, state):
    db, service, now = system
    if state == "revoked":
        del branch(db)["users"][STAFF]
    elif state == "unassigned":
        del db.data[COMPANY]["users"][STAFF]
    elif state == "reassigned":
        db.data[COMPANY]["users"][STAFF]["branchIds"] = {"branch-new": True}
    elif state == "inactive-company":
        db.data[COMPANY]["users"][STAFF]["isActive"] = False
    elif state == "inactive-branch":
        branch(db)["users"][STAFF]["isActive"] = False
    elif state == "expired":
        db.data["billingEntitlements"][COMPANY][BRANCH]["periodEndAt"] = now
    elif state == "closing":
        branch(db)["lifecycle"] = {"status": "closing"}
    elif state == "company-closing":
        db.data[COMPANY]["lifecycle"] = {"status": "closing"}
    elif state == "maintenance":
        db.data["lifecycleMaintenance"] = {"enabled": True}
    else:
        db.data["deletionTombstones"] = {COMPANY: {BRANCH: now}}
    before = copy.deepcopy(db.data)
    with pytest.raises(HTTPException) as exc:
        service.adjust(uid=STAFF, body=adjustment())
    assert exc.value.status_code == 403
    assert db.data == before


def test_stock_http_uses_verified_staff_identity_and_bounded_input(system):
    db, service, _ = system
    verifier = FakeIdentityVerifier({"staff-token": VerifiedIdentity(STAFF), "kiosk-token": VerifiedIdentity(KIOSK)})
    app = create_app(stock_service=service, identity_verifier=verifier)
    path = "/api/inventory/adjustments"
    payload = adjustment().model_dump(mode="json")
    with TestClient(app) as client:
        assert client.post(path, json=payload).status_code == 401
        assert client.post(path, json=payload, headers={"Authorization": "Bearer kiosk-token"}).status_code == 403
        valid = {"Authorization": "Bearer staff-token"}
        fractional = {**payload, "changes": [change(3.4)]}
        assert client.post(path, json=fractional, headers=valid).status_code == 422
        assert size(db)["stock"] == 8
        added = client.post(path, json=payload, headers=valid)
        assert added.status_code == 200 and added.json()["duplicate"] is False
        assert added.headers["cache-control"] == "no-store"
        retry = client.post(path, json=payload, headers=valid)
        assert retry.status_code == 200 and retry.json()["duplicate"] is True
        assert size(db)["stock"] == 11
