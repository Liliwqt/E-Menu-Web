"""Narrow, authenticated stock adjustment API for the management portal."""
from __future__ import annotations

import re
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from touchorders_core.api.routes.orders import require_device_identity
from touchorders_core.api.stock import MAX_STOCK

router = APIRouter(prefix="/api/inventory", tags=["inventory"])
_KEY = re.compile(r"[^.#$\[\]/\x00-\x1f\x7f]+")
Count = Annotated[int, Field(strict=True, ge=0, le=MAX_STOCK)]


class StockLine(BaseModel):
    model_config = ConfigDict(extra="forbid")
    categoryId: str = Field(min_length=1, max_length=120)
    itemId: str = Field(min_length=1, max_length=120)
    size: str = Field(min_length=1, max_length=80)
    amount: Count
    expectedStock: Count | None = None

    @field_validator("categoryId", "itemId", "size")
    @classmethod
    def firebase_key(cls, value):
        if not _KEY.fullmatch(value):
            raise ValueError("Invalid inventory identifier")
        return value

    @property
    def history_key(self) -> str:
        return f"{self.categoryId}___{self.itemId}_sizes_{self.size}"


class StockRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str = Field(pattern=r"^company-[a-z0-9-]+$", max_length=120)
    branchId: str = Field(pattern=r"^branch-[a-z0-9-]+$", max_length=120)
    adjustmentId: UUID
    mode: Literal["restock", "recount"]
    changes: list[StockLine] = Field(min_length=1, max_length=30)
    note: Annotated[str, StringConstraints(strip_whitespace=True, max_length=240)] = ""

    @model_validator(mode="after")
    def validate_changes(self):
        keys = set()
        for line in self.changes:
            key = line.history_key
            if key in keys or len(key.encode()) > 768:
                raise ValueError("Duplicate or oversized inventory identifier")
            keys.add(key)
            if self.mode == "restock":
                if line.expectedStock is not None or line.amount == 0:
                    raise ValueError("A restock must add a positive number of units")
            elif line.expectedStock is None or line.expectedStock == line.amount:
                raise ValueError("A recount needs the observed stock and a new count")
        return self


def get_stock_service(request: Request):
    service = getattr(request.app.state, "stock_service", None)
    if service is None:
        raise HTTPException(503, "Stock adjustment service is unavailable")
    return service


@router.post("/adjustments")
async def adjust_stock(body: StockRequest, identity=Depends(require_device_identity), service=Depends(get_stock_service)):
    try:
        return await run_in_threadpool(service.adjust, uid=identity.uid, body=body)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "Could not confirm the stock save; retry the same adjustment") from exc
