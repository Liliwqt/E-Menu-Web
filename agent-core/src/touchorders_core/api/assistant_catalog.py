"""Catalog intents executed only inside the stock assistant's authorized transaction."""
from __future__ import annotations

import hashlib
import json
from decimal import Decimal
from typing import Literal
from unicodedata import normalize
from uuid import uuid4

from fastapi import HTTPException
from pydantic import Field, StrictBool, model_validator

from touchorders_core.api.assistant_stock import MAX_STOCK, StockScope, _KEY, _PREVIEW_MS
from touchorders_core.api.branch_membership import snapshot_value
from touchorders_core.api.orders import _stock
from touchorders_core.api.stock import _adjustment_key


def _valid_price(value):
    return (type(value) in {int, float} and 0 <= value <= 1_000_000
            and Decimal(str(value)) == Decimal(str(value)).quantize(Decimal("0.01")))


class CatalogPreview(StockScope):
    operation: Literal["lookup", "create", "price", "availability"]
    available: StrictBool | None = None
    categoryId: str = Field(min_length=1, max_length=120)
    createCategory: StrictBool = False
    productName: str = Field(min_length=1, max_length=120)
    itemId: str | None = Field(default=None, min_length=1, max_length=120)
    price: float | None = Field(default=None, strict=True, ge=0, le=1_000_000, allow_inf_nan=False)

    @model_validator(mode="after")
    def validate_intent(self):
        for key in (self.categoryId, self.itemId):
            if key is not None and (not _KEY.fullmatch(key) or not key.isprintable() or key != key.strip()
                                    or key in {"__proto__", "constructor", "prototype"}):
                raise ValueError("Invalid menu identifier")
        if self.itemId and self.itemId.startswith("_"):
            raise ValueError("A category metadata key cannot be an item")
        if not self.productName.isprintable() or self.productName != self.productName.strip():
            raise ValueError("Use a non-blank product name with no control characters")
        if self.operation != "create" and "createCategory" in self.model_fields_set:
            raise ValueError("Only a new product can request a new category")
        if (self.operation == "create") != (self.itemId is None):
            raise ValueError("Only new products use a server-generated key")
        if self.operation in {"create", "price"}:
            if not _valid_price(self.price):
                raise ValueError("Supply a price in pesos with at most two decimal places")
        elif self.price is not None:
            raise ValueError("This action takes no price")
        if (self.operation == "availability") != (self.available is not None):
            raise ValueError("Availability needs an explicit boolean")
        return self


def _require_stock(inventory, variants):
    sizes = snapshot_value(inventory, "sizes")
    stocked = False
    for size in variants:
        record = sizes.get(size) if isinstance(sizes, dict) else None
        if record is None:
            continue
        if isinstance(record, dict):
            count = _stock(record.get("stock", record.get("currentStock")))
            if "currentStock" in record and _stock(record["currentStock"]) != count:
                raise HTTPException(409, "Check the inventory count before changing availability.")
        else:
            count = _stock(record)
        if count > MAX_STOCK:
            raise HTTPException(409, "Check the inventory count before changing availability.")
        stocked |= count > 0
    if not stocked:
        raise HTTPException(409, "Add stock before making this item available.")


def _label(value):
    return " ".join(normalize("NFKC", value).casefold().split())


def _plan(branch, body, item_id):
    categories = branch.get("categories", {})
    category = _label(body.categoryId)
    if body.createCategory:
        # Preview and confirmation must both see an unused name, even in orphaned stock.
        for index in (categories, branch.get("inventory", {})):
            if not isinstance(index, dict) or any(_label(key) == category for key in index):
                raise HTTPException(409, "Choose a new category name not used by the menu or older stock.")
        entries = {}
    else:
        entries = categories.get(body.categoryId) if isinstance(categories, dict) else None
        if not isinstance(entries, dict) or any(k != body.categoryId and _label(k) == category for k in categories):
            raise HTTPException(409, "Choose an unambiguous existing menu category.")
    name = _label(body.productName)
    for key, other in entries.items():
        if (key != item_id and not key.startswith("_") and isinstance(other, dict)
                and isinstance(other.get("name"), str) and _label(other["name"]) == name):
            raise HTTPException(409, "Another product in this category has the same name.")
    item = entries.get(item_id)
    inventory = snapshot_value(branch, f"inventory/{body.categoryId}/{item_id}")
    if body.operation == "create":
        if item is not None or inventory is not None:
            raise HTTPException(409, "This menu item already exists.")
        before = None
        after = {"price": body.price, "available": False}
    else:
        if not isinstance(item, dict) or item.get("name") != body.productName:
            raise HTTPException(409, "This menu item changed. Check the product and category again.")
        if not _valid_price(item.get("price")):
            raise HTTPException(409, "Check the current menu price first.")
        before = {"price": item["price"], "available": item.get("available", True) and not item.get("manualUnavailable")}
        after = before.copy()
        if body.operation == "price":
            after["price"] = body.price
        variants = item.get("sizes", {"Medium": 0})
        if not isinstance(variants, dict) or not variants:
            raise HTTPException(409, "Check this item's menu sizes first.")
        for size in variants.values():
            mod = size.get("priceModifier", 0) if isinstance(size, dict) else size
            if not _valid_price(mod) or Decimal(str(after["price"])) + Decimal(str(mod)) > 1_000_000:
                raise HTTPException(409, "Check the price of each size before making this change.")
        if body.operation == "availability":
            after["available"] = body.available
            if body.available:
                _require_stock(inventory, variants)
        if body.operation != "lookup" and after == before:
            raise HTTPException(409, "This item already has those settings.")
    result = {"operation": body.operation, "categoryId": body.categoryId, "productName": body.productName,
              "itemId": item_id, "before": before, "after": after}
    if body.createCategory:
        result["createCategory"] = True
    # Bind the observed target without copying large photos into the pending record.
    state = [entries.get("_createdAt"), item, inventory, result]
    version = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()
    return result, version


def preview(branch, uid, body, now):
    item_id = body.itemId or f"item-{uuid4().hex}"
    result, version = _plan(branch, body, item_id)
    if body.operation == "lookup":
        return {**result, "adjustmentId": None, "expiresAt": None}
    ticket = {"adjustmentId": str(uuid4()), "expiresAt": now + _PREVIEW_MS}
    pending = branch.setdefault("assistantCatalogPreviews", {})
    for actor, row in list(pending.items()):
        if row["expiresAt"] <= now:
            del pending[actor]
    pending[uid] = {**ticket, "itemId": item_id, "version": version,
                    "request": body.model_dump(exclude={"companyId", "branchId"}, exclude_defaults=True)}
    return {**result, **ticket}


def _consume(branch, uid, body, now):
    pending = branch.get("assistantCatalogPreviews") or {}
    row = pending.get(uid)
    if not row or row["adjustmentId"] != str(body.adjustmentId) or row["expiresAt"] <= now:
        raise HTTPException(409, "This menu preview is no longer active. Request a new preview.")
    del pending[uid]
    if not pending:
        branch.pop("assistantCatalogPreviews")
    return row


def cancel(branch, uid, body, now):
    _consume(branch, uid, body, now)
    return {"adjustmentId": str(body.adjustmentId), "cancelled": True}


def _apply(branch, result, uid, now):
    category, item_id = result["categoryId"], result["itemId"]
    name, after = result["productName"], result["after"]
    if result["operation"] == "price":
        branch["categories"][category][item_id]["price"] = after["price"]
        return f"Changed base price: {name} in {category} to ₱{after['price']:.2f}"
    if result["operation"] == "availability":
        available = after["available"]
        branch["categories"][category][item_id].update(available=available, manualUnavailable=not available)
        return f"Made {'available' if available else 'unavailable'}: {name} in {category}"
    if result.get("createCategory"):
        branch.setdefault("categories", {})[category] = {"_createdAt": now}
    branch["categories"][category][item_id] = {
        "name": name, **after, "manualUnavailable": True, "sizes": {"Medium": {"priceModifier": 0}},
    }
    branch.setdefault("inventory", {}).setdefault(category, {})[item_id] = {"sizes": {"Medium": {
        "productName": name, "unit": "units", "stock": 0, "currentStock": 0,
        "lastModifiedBy": uid, "lastUpdated": now,
    }}}
    if result.get("createCategory"):
        return f"Added category: {category} and item: {name}"
    return f"Added item: {name} in {category}"


def confirm(branch, uid, body, now):
    if body.confirmed is not True:
        raise HTTPException(422, "Explicit confirmation is required")
    key = _adjustment_key(uid, body.adjustmentId)
    receipts = branch.setdefault("assistantCatalogReceipts", {})
    if key in receipts:
        # Realtime Database drops null fields, including a new item's `before`.
        return {"before": None, **receipts[key]["result"], "duplicate": True}
    row = _consume(branch, uid, body, now)
    request = CatalogPreview(companyId=body.companyId, branchId=body.branchId, **row["request"])
    result, version = _plan(branch, request, row["itemId"])
    if version != row["version"]:
        raise HTTPException(409, "The item or stock changed. Request a new menu preview.")
    result.update(adjustmentId=row["adjustmentId"], expiresAt=row["expiresAt"])
    message = _apply(branch, result, uid, now)
    audit = {"actorUid": uid, "timestamp": now}
    receipts[key] = {**audit, "result": result}
    branch.setdefault("menuLogs", {})[f"assistant-{key}"] = {**audit, "action": message}
    return {**result, "duplicate": False}
