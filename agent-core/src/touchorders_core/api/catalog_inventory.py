"""Server-only catalog and inventory maintenance with a shared atomic audit."""
from __future__ import annotations

from hashlib import sha256
import json

from fastapi import HTTPException

from touchorders_core.api.lifecycle import utc_ms
from touchorders_core.api.orders import _stock
from touchorders_core.api.payment_validation import FINAL_STATES
from touchorders_core.api.stock import MAX_STOCK, _authorize

_REPAIR_ROWS = 200


def _manager_branch(root, uid, company, branch_id, now):
    branch = _authorize(root, uid, company, branch_id, now)
    business = root[company]
    if (
        ((business.get("companyProfile") or {}).get("ownerUids") or {}).get(uid) is not True
        and ((branch.get("branchProfile") or {}).get("managerUid") != uid
             or ((branch.get("users") or {}).get(uid) or {}).get("role") != "manager")
    ):
        raise HTTPException(403, "Catalog and stock settings require the branch manager or business owner")
    return branch


def _check_no_open_stock_hold(branch, category, item_id=None):
    for hold in (branch.get("paymentReservations") or {}).values():
        if not isinstance(hold, dict):
            raise HTTPException(409, "Resolve pending QR stock holds before changing this part of the menu")
        if hold.get("status") in FINAL_STATES:
            continue
        changes = hold.get("stockChanges")
        if not isinstance(changes, list) or any(not isinstance(change, dict) for change in changes):
            raise HTTPException(409, "Resolve pending QR stock holds before changing this part of the menu")
        if any(change.get("categoryId") == category
               and (item_id is None or change.get("itemId") == item_id) for change in changes):
            raise HTTPException(409, "Resolve this item's pending QR stock holds before renaming or deleting it")


def _initialize(inventory, category, item_id, menu_item, uid, now, *, max_rows=_REPAIR_ROWS):
    variants = menu_item.get("sizes") or {"Medium": 0}
    if not isinstance(variants, dict):
        return []
    prepared = []
    category_stock = inventory.get(category) or {}
    entry = category_stock.get(item_id) or {}
    previous = entry.get("sizes") or {}
    legacy_stock = None
    if not previous and ("stock" in entry or "currentStock" in entry):
        # Some deployed rows predate the sizes map. Preserve an unambiguous
        # base-size count; never guess which of several sizes a flat count meant.
        if "Medium" not in variants:
            return []
        legacy_stock = _stock(entry.get("stock", entry.get("currentStock")))
        if legacy_stock > MAX_STOCK:
            return []
    for size_name in variants:
        if len(prepared) >= max_rows:
            break
        # Zero counts and all unknown metadata (including QR generation IDs)
        # belong to an existing record. Never replace them with defaults.
        if size_name in previous:
            continue
        stock = legacy_stock if size_name == "Medium" and legacy_stock is not None else 1
        prepared.append({"categoryId": category, "itemId": item_id, "size": size_name, "stock": stock})
    if prepared:
        sizes = inventory.setdefault(category, {}).setdefault(item_id, {}).setdefault("sizes", {})
        for row in prepared:
            sizes[row["size"]] = {
                "productName": menu_item["name"], "stock": row["stock"], "currentStock": row["stock"],
                "lastUpdated": now, "lastModifiedBy": uid,
            }
    return prepared


class FirebaseCatalogInventoryService:
    def __init__(self, db, *, clock=utc_ms):
        self.db, self.clock = db, clock

    def apply(self, *, uid, body):
        key = sha256(f"{uid}\0{body.operationId}".encode()).hexdigest()
        canonical = json.dumps(body.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
        intent = "v1:" + sha256(canonical.encode()).hexdigest()
        result = {}

        def update(root):
            result.clear()
            now = self.clock()
            branch = _manager_branch(root or {}, uid, body.companyId, body.branchId, now)
            previous = (branch.get("catalogStockOperations") or {}).get(key)
            if previous:
                if previous.get("intent") != intent:
                    raise HTTPException(409, "This menu operation ID belongs to a different change")
                result.update(operationId=str(body.operationId), duplicate=True, initialized=previous["initialized"])
                return root

            initialized, message, details = self._apply(branch, body, uid, now)
            result.update(operationId=str(body.operationId), duplicate=False, initialized=len(initialized))
            if message is None:  # Already complete; do not fill the audit with no-op repair calls.
                return root
            record = {"intent": intent, "actorUid": uid, "timestamp": now, "type": body.action,
                      "initialized": len(initialized), **details}
            if initialized:
                record["initializedRows"] = initialized
            branch.setdefault("catalogStockOperations", {})[key] = record
            branch.setdefault("menuLogs", {})[key] = {"action": message, "actorUid": uid, "timestamp": now}
            return root

        self.db.reference().transaction(update)
        return result

    @staticmethod
    def _apply(branch, body, uid, now):
        action = body.action
        categories = branch.get("categories") or {}
        inventory = branch.get("inventory") or {}
        if action == "initialize_missing":
            initialized = []
            for name, entries in categories.items():
                if not isinstance(entries, dict):
                    continue
                for item_id, item in entries.items():
                    if not item_id.startswith("_") and isinstance(item, dict) and item.get("name"):
                        initialized += _initialize(
                            inventory, name, item_id, item, uid, now, max_rows=_REPAIR_ROWS - len(initialized))
                    if len(initialized) >= _REPAIR_ROWS:
                        break
                if len(initialized) >= _REPAIR_ROWS:
                    break
            if initialized:
                branch["inventory"] = inventory
            return initialized, "Initialized missing stock rows" if initialized else None, {}

        category = body.categoryId
        details = {"categoryId": category}
        new_category = action == "create_item_with_category"
        if action == "create_category" or new_category:
            if new_category and categories:
                raise HTTPException(409, "The menu changed. Reopen Add item and select a category.")
            if category in categories or category in inventory:
                raise HTTPException(409, "This category or its older stock already exists")
            categories[category] = {"_createdAt": now}
            branch["categories"] = categories
            if not new_category:
                return [], f"Added category: {category}", details

        entries = categories.get(category)
        if not isinstance(entries, dict):
            raise HTTPException(409, "This category changed. Reopen the menu and try again.")
        if action in {"rename_category", "delete_category"}:
            _check_no_open_stock_hold(branch, category)
            if action == "rename_category":
                destination = body.newCategoryId
                if destination in categories or destination in inventory:
                    raise HTTPException(409, "The new category name already has menu items or stock")
                categories[destination] = categories.pop(category)
                if category in inventory:
                    inventory[destination] = inventory.pop(category)
                return [], f"Renamed category: {category} → {destination}", {**details, "newCategoryId": destination}
            categories.pop(category)
            inventory.pop(category, None)
            return [], f"Removed category: {category}", details

        item_id = body.itemId
        details["itemId"] = item_id
        prior = entries.get(item_id)
        if action == "create_item" or new_category:
            if prior is not None or item_id in (inventory.get(category) or {}):
                raise HTTPException(409, "An item or older stock with this name already exists in the category")
            prior = {"available": True}
        elif not isinstance(prior, dict) or not prior.get("name"):
            raise HTTPException(409, "This menu item changed. Reopen it and try again.")

        if action == "delete_item":
            _check_no_open_stock_hold(branch, category, item_id)
            entries.setdefault("_createdAt", now)
            entries.pop(item_id)
            (inventory.get(category) or {}).pop(item_id, None)
            return [], f"Removed item: {prior['name']} from {category}", details
        if action == "best_seller":
            prior["isBestSeller"] = body.enabled
            return [], f"Updated best seller: {prior['name']}", details
        if action == "thresholds":
            sizes = ((inventory.get(category) or {}).get(item_id) or {}).get("sizes") or {}
            old = sizes.get(body.size)
            if old is None:
                raise HTTPException(409, "This inventory size changed. Reopen the item and try again.")
            if not isinstance(old, dict):  # Historic scalar counts keep their exact value.
                stock = _stock(old)
                old = {"stock": stock, "currentStock": stock}
            sizes[body.size] = {**old, "warningLevel": body.warningLevel,
                                "criticalLevel": body.criticalLevel, "unit": body.unit}
            return [], f"Updated stock thresholds: {prior['name']} ({body.size})", {**details, "size": body.size}

        edited = {**prior, "name": body.name, "price": body.price,
                  "sizes": {label: {"priceModifier": mod.priceModifier} for label, mod in body.sizes.items()}}
        if body.description is None:
            edited.pop("description", None)
        else:
            edited["description"] = body.description
        if body.imageUrl is not None:
            edited["imageUrl"] = body.imageUrl
        entries[item_id] = edited
        initialized = _initialize(inventory, category, item_id, edited, uid, now)
        if initialized:
            branch["inventory"] = inventory
        if new_category:
            return initialized, f"Added category: {category} and item: {edited['name']}", details
        action_label = "Added" if action == "create_item" else "Updated"
        return initialized, f"{action_label} item: {edited['name']} in {category}", details
