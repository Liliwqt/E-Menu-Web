"""Typed inventory intents and their server-observed preview. No chat content."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator, model_validator

from touchorders_core.api.branch_membership import snapshot_value
from touchorders_core.api.orders import _stock

MAX_STOCK = 1_000_000
Count = Annotated[int, Field(strict=True, ge=0, le=MAX_STOCK)]
_KEY = re.compile(r"[^.#$\[\]/\x00-\x1f\x7f]+")
_PREVIEW_MS = 5 * 60_000


class StockScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str = Field(pattern=r"^company-[a-z0-9-]+$", max_length=120)
    branchId: str = Field(pattern=r"^branch-[a-z0-9-]+$", max_length=120)


class StockTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    categoryId: str = Field(min_length=1, max_length=120)
    itemId: str = Field(min_length=1, max_length=120)
    size: str = Field(min_length=1, max_length=80)

    @field_validator("categoryId", "itemId", "size")
    @classmethod
    def firebase_key(cls, value):
        if not _KEY.fullmatch(value):
            raise ValueError("Invalid inventory identifier")
        return value

    @property
    def history_key(self) -> str:
        return f"{self.categoryId}___{self.itemId}_sizes_{self.size}"


class AssistantPreview(StockScope, StockTarget):
    productName: str = Field(min_length=1, max_length=120)
    unit: str = Field(min_length=1, max_length=120)
    operation: Literal["lookup", "add", "set", "remove"]
    amount: Count | None

    @model_validator(mode="after")
    def validate_intent(self):
        if self.itemId.startswith("_") or len(self.history_key.encode()) > 768:
            raise ValueError("Invalid inventory identifier")
        if (self.operation == "lookup") != (self.amount is None):
            raise ValueError("Only lookups omit the quantity")
        if self.operation in {"add", "remove"} and not self.amount:
            raise ValueError("A stock movement must be positive")
        return self


class AssistantCancel(StockScope):
    adjustmentId: UUID


class AssistantConfirm(AssistantCancel):
    confirmed: StrictBool

    @field_validator("confirmed")
    @classmethod
    def require_confirmation(cls, value):
        if not value:
            raise ValueError("Explicit confirmation is required")
        return value


def observe(branch, target):
    """Resolve a real tracked size, not the UI's placeholder for missing inventory."""
    path = f"{target.categoryId}/{target.itemId}"
    menu = snapshot_value(branch, f"categories/{path}")
    item = snapshot_value(branch, f"inventory/{path}")
    sizes = snapshot_value(item, "sizes")
    record = sizes.get(target.size) if isinstance(sizes, dict) else None
    variants = snapshot_value(menu, "sizes") or {"Medium": 0}
    if (record is None or not isinstance(variants, dict) or target.size not in variants
            or not isinstance(menu, dict) or not menu.get("name")):
        raise HTTPException(409, "This inventory entry changed. Check the item and size again.")
    metadata = record if isinstance(record, dict) else {}
    before = _stock(metadata.get("stock", metadata.get("currentStock")) if isinstance(record, dict) else record)
    if before > MAX_STOCK or ("currentStock" in metadata and _stock(metadata["currentStock"]) != before):
        raise HTTPException(409, "Check the inventory count before using the assistant.")
    observed = {
        "productName": menu["name"], "size": target.size,
        "unit": metadata.get("unit") or item.get("unit") or "units", "before": before,
    }
    # Unreserved rows need not have a QR generation. Include the catalog writer's
    # timestamp to detect a replaced row even if the count and label match.
    identity = {**observed, "generation": metadata.get("qrStockGeneration"),
                "lastUpdated": metadata.get("lastUpdated")}
    version = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    return observed, version, sizes, record


def preview(branch, uid, body, now):
    observed, version, _, _ = observe(branch, body)
    if observed["productName"] != body.productName or observed["unit"] != body.unit:
        raise HTTPException(409, "The item name or unit changed. Check the inventory again.")
    before = observed["before"]
    result = dict(observed, operation=body.operation, adjustmentId=None, expiresAt=None, after=before)
    if body.operation == "lookup":
        return result
    if body.operation == "add":
        after = before + body.amount
    elif body.operation == "remove":
        after = before - body.amount
    else:
        after = body.amount
    if not 0 <= after <= MAX_STOCK:
        raise HTTPException(409, "Updated stock exceeds the allowed range")
    if after == before:
        raise HTTPException(409, "Stock is already at that count.")
    result.update(after=after, adjustmentId=str(uuid4()), expiresAt=now + _PREVIEW_MS)
    # One private slot per actor in this branch; never store the submitted labels.
    pending = branch.setdefault("assistantStockPreviews", {})
    for actor, row in list(pending.items()):
        if row["expiresAt"] <= now:
            del pending[actor]
    pending[uid] = {
        "target": body.model_dump(include=set(StockTarget.model_fields)), "version": version,
        "operation": body.operation, "after": after, "adjustmentId": result["adjustmentId"],
        "expiresAt": result["expiresAt"],
    }
    return result


def consume(branch, uid, body, now):
    pending = branch.get("assistantStockPreviews") or {}
    row = pending.get(uid)
    if not row or row["adjustmentId"] != str(body.adjustmentId) or row["expiresAt"] <= now:
        raise HTTPException(409, "This preview is no longer active. Request a new preview.")
    del pending[uid]
    if not pending:
        branch.pop("assistantStockPreviews")
    return row
