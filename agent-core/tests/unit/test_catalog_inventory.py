"""Narrow server-owned catalog/stock mutation invariants; no network fixtures."""
from copy import deepcopy
from io import BytesIO
from uuid import uuid4
import base64

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import TypeAdapter

from tests.unit.test_stock import BRANCH, COMPANY, KIOSK, STAFF, branch, sale, size, system
from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.catalog_inventory import FirebaseCatalogInventoryService
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.routes.catalog_inventory import CatalogRequest

adapter = TypeAdapter(CatalogRequest)


def operation(action, **fields):
    return adapter.validate_python({
        "action": action, "companyId": COMPANY, "branchId": BRANCH,
        "operationId": str(uuid4()), **fields,
    })


def edit(action="edit_item", **overrides):
    return operation(action, **{
        "categoryId": "Drinks", "itemId": "tea", "name": "Iced tea", "price": 80, "sizes": {
            "Medium": {"priceModifier": 0}, "Party": {"priceModifier": 45},
        }, **overrides,
    })


def test_item_edit_preserves_current_stock_and_metadata_and_initializes_only_missing_sizes(system):
    db, _, now = system
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    FirebaseOrderService(db).submit(uid=KIOSK, body=sale())
    branch(db)["categories"]["Drinks"]["tea"].update(manualUnavailable=True, imageUrl="existing-photo")
    saved = edit()
    assert service.apply(uid="manager", body=saved)["initialized"] == 1
    result = branch(db)
    menu = result["categories"]["Drinks"]["tea"]
    assert menu["manualUnavailable"] is True and menu["imageUrl"] == "existing-photo"
    assert menu["name"] == "Iced tea" and menu["sizes"]["Party"]["priceModifier"] == 45
    assert size(db)["stock"] == 7 and size(db)["qrStockGeneration"] == "original-row"
    assert size(db, "Party")["stock"] == 1
    assert size(db, "Large")["stock"] == 5  # no unaudited physical-stock write-off
    before = deepcopy(result)
    assert service.apply(uid="manager", body=saved)["duplicate"]
    assert branch(db) == before
    audit = next(iter(result["catalogStockOperations"].values()))
    assert audit["actorUid"] == "manager" and audit["initializedRows"][0]["size"] == "Party"
    assert len(result["menuLogs"]) == 1


def test_first_menu_item_and_category_share_one_authorized_idempotent_transaction(system):
    db, _, now = system
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    body = edit("create_item_with_category")
    branch(db).pop("categories")
    with pytest.raises(HTTPException) as collision:
        service.apply(uid="manager", body=body)
    assert collision.value.status_code == 409  # Orphaned stock
    branch(db).pop("inventory")
    with pytest.raises(HTTPException) as denied:
        service.apply(uid=STAFF, body=body)
    assert denied.value.status_code == 403 and "categories" not in branch(db)
    assert service.apply(uid="manager", body=body)["initialized"] == 2
    assert service.apply(uid="manager", body=body)["duplicate"]
    with pytest.raises(HTTPException) as stale:
        service.apply(uid="manager", body=edit("create_item_with_category", categoryId="Other"))
    assert stale.value.status_code == 409
    result = branch(db)
    assert list(result["categories"]) == ["Drinks"]
    assert result["categories"]["Drinks"]["_createdAt"] == now
    assert result["categories"]["Drinks"]["tea"]["price"] == 80
    assert size(db)["stock"] == 1
    assert len(result["menuLogs"]) == len(result["catalogStockOperations"]) == 1


def test_creation_with_jpeg_and_deletion_are_audited_atomic_and_stay_scoped(system):
    db, _, now = system
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    service.apply(uid="owner", body=operation("create_category", categoryId="Pastries"))
    image = BytesIO()
    Image.new("RGB", (2, 2)).save(image, format="JPEG")
    photo = "data:image/jpeg;base64," + base64.b64encode(image.getvalue()).decode()
    pastry = edit("create_item", categoryId="Pastries", itemId="croissant", imageUrl=photo)
    assert service.apply(uid="owner", body=pastry)["initialized"] == 2
    result = branch(db)
    assert result["categories"]["Pastries"]["croissant"]["imageUrl"] == photo
    assert result["inventory"]["Pastries"]["croissant"]["sizes"]["Medium"]["stock"] == 1
    service.apply(uid="owner", body=operation("delete_item", categoryId="Pastries", itemId="croissant"))
    assert "croissant" not in branch(db)["categories"]["Pastries"]
    assert not branch(db)["inventory"]["Pastries"]
    assert size(db)["stock"] == 8
    service.apply(uid="owner", body=operation("delete_category", categoryId="Pastries"))
    assert "Pastries" not in branch(db)["categories"] and "Pastries" not in branch(db)["inventory"]
    assert len(branch(db)["catalogStockOperations"]) == len(branch(db)["menuLogs"]) == 4


def test_pending_qr_stock_holds_protect_rename_and_delete_and_keep_stock_paths(system):
    db, _, now = system
    result = branch(db)
    result["paymentReservations"] = {"fixture": {"status": "awaiting_payment", "stockChanges": [
        {"categoryId": "Drinks", "itemId": "tea", "size": "Medium", "quantity": 2},
    ]}}
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    rename = operation("rename_category", categoryId="Drinks", newCategoryId="Drinks to go")
    remove = operation("delete_item", categoryId="Drinks", itemId="tea")
    original = deepcopy(result)
    for requested in (rename, remove):
        with pytest.raises(HTTPException) as exc:
            service.apply(uid="manager", body=requested)
        assert exc.value.status_code == 409
        assert branch(db) == original
    result["paymentReservations"]["fixture"]["status"] = "paid"
    service.apply(uid="manager", body=rename)
    renamed = branch(db)
    assert "Drinks" not in renamed["categories"] and "Drinks" not in renamed["inventory"]
    assert renamed["categories"]["Drinks to go"]["tea"]["name"] == "Tea"
    row = renamed["inventory"]["Drinks to go"]["tea"]["sizes"]["Medium"]
    assert row["stock"] == 8 and row["qrStockGeneration"] == "original-row"
    assert renamed["paymentReservations"]["fixture"]["status"] == "paid"


def test_repair_does_not_recreate_zero_counts_and_thresholds_do_not_change_qty(system):
    db, _, now = system
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    branch(db)["inventory"]["Drinks"]["tea"]["sizes"] = {"Medium": 0}
    repair = operation("initialize_missing")
    assert service.apply(uid="owner", body=repair)["initialized"] == 1
    assert size(db) == 0 and size(db, "Large")["stock"] == 1
    assert service.apply(uid="owner", body=operation("initialize_missing"))["initialized"] == 0
    service.apply(uid="manager", body=operation(
        "thresholds", categoryId="Drinks", itemId="tea", size="Medium",
        warningLevel=2, criticalLevel=0, unit="cups"))
    row = size(db)
    assert row["stock"] == row["currentStock"] == 0 and row["criticalLevel"] == 0
    assert len(branch(db)["catalogStockOperations"]) == 2


def test_only_authorized_current_manager_or_owner_can_mutate_catalog(system):
    db, _, now = system
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    request = edit()
    for uid in [STAFF, KIOSK, "stranger"]:
        before = deepcopy(db.data)
        with pytest.raises(HTTPException) as exc:
            service.apply(uid=uid, body=request)
        assert exc.value.status_code == 403 and db.data == before
    branch(db)["branchProfile"]["managerUid"] = "manager-new"
    with pytest.raises(HTTPException) as exc:
        service.apply(uid="manager", body=request)
    assert exc.value.status_code == 403
    assert service.apply(uid="owner", body=request)["initialized"] == 1


def test_catalog_route_uses_verified_identity_and_accepts_no_stock_amount(system):
    db, _, now = system
    app = create_app(
        catalog_inventory_service=FirebaseCatalogInventoryService(db, clock=lambda: now),
        identity_verifier=FakeIdentityVerifier({"fixture-manager": VerifiedIdentity("manager")}),
    )
    route = "/api/inventory/catalog"
    valid = edit().model_dump(mode="json")
    with TestClient(app) as client:
        assert client.post(route, json=valid).status_code == 401
        header = {"Authorization": "Bearer fixture-manager"}
        assert client.post(route, json={**valid, "stock": 100}, headers=header).status_code == 422
        assert size(db)["stock"] == 8
        saved = client.post(route, json=valid, headers=header)
        assert saved.status_code == 200 and saved.json()["initialized"] == 1
        assert saved.headers["cache-control"] == "no-store"


def test_repair_keeps_legacy_flat_base_stock_instead_of_resetting_it(system):
    db, _, now = system
    branch(db)["inventory"]["Drinks"]["tea"] = {"currentStock": 12}
    service = FirebaseCatalogInventoryService(db, clock=lambda: now)
    assert service.apply(uid="owner", body=operation("initialize_missing"))["initialized"] == 2
    assert size(db)["stock"] == 12 and size(db, "Large")["stock"] == 1
    assert service.apply(uid="owner", body=operation("initialize_missing"))["initialized"] == 0
