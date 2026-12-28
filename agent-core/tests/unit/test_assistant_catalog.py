"""Catalog assistant HTTP contract against the transactional stock fixture."""
from copy import deepcopy
from uuid import UUID

import pytest

from tests.unit.test_assistant_stock import NOW, SCOPE, confirmation, system as stock_system
from tests.unit.test_stock import BRANCH, COMPANY, KIOSK, STAFF, branch

LOOKUP = {**SCOPE, "categoryId": "Drinks", "itemId": "tea", "productName": "Tea", "operation": "lookup"}


def test_lookup_uses_menu_flags_without_writing_a_preview(stock_system):
    db, _, post = stock_system
    state = {"price": 80, "available": True}
    before = db.data
    assert post("catalog/preview", LOOKUP, uid="owner") == {
        "operation": "lookup", "categoryId": "Drinks", "itemId": "tea", "productName": "Tea",
        "before": state, "after": state, "adjustmentId": None, "expiresAt": None,
    }
    assert db.data is before
    branch(db)["categories"]["Drinks"]["tea"]["manualUnavailable"] = True
    assert post("catalog/preview", LOOKUP)["before"] == {"price": 80, "available": False}


CREATE = {**SCOPE, "categoryId": "Drinks", "productName": "Buko Juice", "operation": "create", "price": 75.25}


def test_create_requires_confirmation_and_retries_return_original_receipt(stock_system):
    db, service, post = stock_system
    initial = deepcopy(branch(db))
    preview = post("catalog/preview", CREATE)
    item_id = preview["itemId"]
    assert item_id.startswith("item-") and UUID(item_id[5:]).version == 4
    assert UUID(preview["adjustmentId"]).version == 4
    assert preview == {
        "operation": "create", "categoryId": "Drinks", "productName": "Buko Juice", "itemId": item_id,
        "before": None, "after": {"price": 75.25, "available": False},
        "adjustmentId": preview["adjustmentId"], "expiresAt": NOW + 300_000,
    }
    pending = branch(db)["assistantCatalogPreviews"]
    assert set(pending) == {"manager"} and branch(db) == {**initial, "assistantCatalogPreviews": pending}
    body = confirmation(preview)
    assert post("catalog/confirm", body) == {**preview, "duplicate": False}
    saved = deepcopy(branch(db))
    assert "assistantCatalogPreviews" not in saved
    assert saved["categories"]["Drinks"][item_id] == {
        "name": "Buko Juice", "price": 75.25, "available": False, "manualUnavailable": True,
        "sizes": {"Medium": {"priceModifier": 0}},
    }
    assert saved["inventory"]["Drinks"][item_id]["sizes"] == {"Medium": {
        "productName": "Buko Juice", "unit": "units", "stock": 0, "currentStock": 0,
        "lastModifiedBy": "manager", "lastUpdated": NOW,
    }}
    receipt, = saved["assistantCatalogReceipts"].values()
    log, = saved["menuLogs"].values()
    assert log["actorUid"] == receipt["actorUid"] == "manager"
    assert log["timestamp"] == receipt["timestamp"] == NOW
    assert "Buko Juice" in log["action"]
    branch(db)["categories"]["Drinks"][item_id]["price"] = 90
    service.clock = lambda: NOW + 360_000
    assert post("catalog/confirm", body) == {**preview, "duplicate": True}
    saved["categories"]["Drinks"][item_id]["price"] = 90
    assert branch(db) == saved
    post("catalog/confirm", body, uid="owner", status=409)


PRICE = {**LOOKUP, "operation": "price", "price": 89.99}


def test_price_change_preserves_size_modifiers_and_other_metadata(stock_system):
    db, _, post = stock_system
    tea = branch(db)["categories"]["Drinks"]["tea"]
    tea.update(description="Original recipe", imageUrl="photo", isBestSeller=True)
    tea["sizes"]["Large"] = {"priceModifier": 10, "metadata": "keep"}
    inventory = deepcopy(branch(db)["inventory"])
    preview = post("catalog/preview", PRICE)
    assert preview["before"] == {"price": 80, "available": True}
    assert preview["after"] == {"price": 89.99, "available": True}
    assert post("catalog/confirm", confirmation(preview)) == {**preview, "duplicate": False}
    assert branch(db)["categories"]["Drinks"]["tea"] == {**tea, "price": 89.99}
    assert branch(db)["inventory"] == inventory
    post("catalog/preview", PRICE, status=409)
    post("catalog/preview", {**PRICE, "price": 1_000_000}, status=409)  # Large would exceed the order limit
    for amount in (0, 1_000_000):
        assert post("catalog/preview", {**CREATE, "price": amount})["after"]["price"] == amount


DISABLE = {**LOOKUP, "operation": "availability", "available": False}
ENABLE = {**DISABLE, "available": True}


def test_availability_needs_real_saleable_stock_and_rechecks_it_when_confirmed(stock_system):
    db, _, post = stock_system
    post("catalog/preview", ENABLE, status=409)
    preview = post("catalog/preview", DISABLE)
    assert preview["after"] == {"price": 80, "available": False}
    post("catalog/confirm", confirmation(preview))
    tea = branch(db)["categories"]["Drinks"]["tea"]
    assert tea["available"] is False and tea["manualUnavailable"] is True
    sizes = branch(db)["inventory"]["Drinks"]["tea"]["sizes"]
    sizes.update(Large=0, Medium={"stock": 0, "currentStock": 0}, RemovedSize={"stock": 9})
    assert post("catalog/preview", ENABLE, status=409)["detail"] == "Add stock before making this item available."
    sizes["Medium"]["stock"] = 1
    post("catalog/preview", ENABLE, status=409)  # inconsistent count
    sizes["Medium"]["currentStock"] = 1
    preview = post("catalog/preview", ENABLE)
    branch(db)["inventory"]["Drinks"]["tea"]["sizes"]["Medium"] = 0
    post("catalog/confirm", confirmation(preview), status=409)
    assert post("catalog/preview", LOOKUP)["before"]["available"] is False
    branch(db)["inventory"]["Drinks"]["tea"]["sizes"]["Large"] = 2
    fresh = post("catalog/preview", ENABLE)
    assert post("catalog/confirm", confirmation(fresh)) == {**fresh, "duplicate": False}
    tea = branch(db)["categories"]["Drinks"]["tea"]
    assert tea["available"] is True and tea["manualUnavailable"] is False


def test_cancel_supersession_and_expiry_are_actor_and_branch_specific(stock_system):
    db, service, post = stock_system
    first = confirmation(post("catalog/preview", CREATE))
    next_change = confirmation(post("catalog/preview", PRICE))
    post("catalog/confirm", first, status=409)
    post("catalog/confirm", {**next_change, "branchId": "branch-other"}, status=403)
    cancel = {**SCOPE, "adjustmentId": next_change["adjustmentId"]}
    post("catalog/cancel", cancel, uid="owner", status=409)
    assert post("catalog/cancel", cancel) == {"adjustmentId": cancel["adjustmentId"], "cancelled": True}
    post("catalog/confirm", next_change, status=409)
    expired = confirmation(post("catalog/preview", PRICE))
    service.clock = lambda: NOW + 300_000
    post("catalog/confirm", expired, status=409)
    post("catalog/preview", CREATE, uid="owner")
    assert set(branch(db)["assistantCatalogPreviews"]) == {"owner"}
    assert "assistantCatalogReceipts" not in branch(db) and "menuLogs" not in branch(db)


def test_reject_ambiguous_names_and_duplicate_create_on_confirmation(stock_system):
    db, _, post = stock_system
    post("catalog/preview", {**CREATE, "categoryId": "Missing"}, status=409)
    post("catalog/preview", {**CREATE, "productName": "Ｔｅａ"}, status=409)
    post("catalog/preview", {**PRICE, "productName": "Coffee"}, status=409)
    post("catalog/preview", {**PRICE, "itemId": "missing"}, status=409)
    preview = post("catalog/preview", CREATE)
    entries = branch(db)["categories"]["Drinks"]
    entries["new"] = {"name": "BUKO   juice", "price": 90}
    post("catalog/confirm", confirmation(preview), status=409)
    assert preview["itemId"] not in branch(db)["categories"]["Drinks"]
    entries["other"] = {"name": "tea", "price": 70}
    post("catalog/preview", PRICE, status=409)
    branch(db)["categories"]["drinks"] = {"_createdAt": NOW}
    post("catalog/preview", {**CREATE, "productName": "Coffee"}, status=409)


@pytest.mark.parametrize('modifier', [-5, {'priceModifier': -5}])
def test_order_incompatible_modifiers_block_price_change(stock_system, modifier):
    db, _, post = stock_system
    branch(db)['categories']['Drinks']['tea']['sizes']['Large'] = modifier
    post('catalog/preview', PRICE, status=409)
    assert 'assistantCatalogPreviews' not in branch(db)


def test_catalog_confirmation_requires_current_authority_and_unchanged_product(stock_system):
    db, _, post = stock_system
    for actor in (STAFF, KIOSK):
        post('catalog/preview', CREATE, uid=actor, status=403)
    body = confirmation(post('catalog/preview', PRICE))
    post('catalog/confirm', {**body, 'confirmed': False}, status=422)
    db.data['billingEntitlements'][COMPANY][BRANCH]['plan'] = 'starter'
    post('catalog/confirm', body, status=403)
    db.data['billingEntitlements'][COMPANY][BRANCH]['plan'] = 'premium'
    branch(db)['categories']['Drinks']['tea']['price'] = 95
    post('catalog/confirm', body, status=409)
    assert branch(db)['categories']['Drinks']['tea']['price'] == 95
    assert 'assistantCatalogReceipts' not in branch(db) and 'menuLogs' not in branch(db)


def test_malformed_or_mixed_intents_never_create_pending_changes(stock_system):
    db, _, post = stock_system
    before = deepcopy(db.data)
    for value in (True, None, "10", 10.123, -1, 1_000_000.01):
        post("catalog/preview", {**CREATE, "price": value}, status=422)
    for value in (1, 0, "false", None):
        post("catalog/preview", {**ENABLE, "available": value}, status=422)
    for name in ("", "  ", " x", "x\nY", "Z\u202eZ", "A" * 121):
        post("catalog/preview", {**CREATE, "productName": name}, status=422)
    for patch in ({"itemId": "_createdAt"}, {"itemId": "../tea"}, {"itemId": " "}, {"itemId": "constructor"},
                  {"categoryId": "__proto__"}, {"categoryId": "A/B"}, {"itemId": None}, {"available": True},
                  {"operation": "delete"}, {"confirmed": True}, {"message": "private chat"}):
        assert "private chat" not in str(post("catalog/preview", {**PRICE, **patch}, status=422))
    post("catalog/preview", {**CREATE, "itemId": "invented"}, status=422)
    post("catalog/preview", {**LOOKUP, "price": 0}, status=422)
    assert db.data == before
