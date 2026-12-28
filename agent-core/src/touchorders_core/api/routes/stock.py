"""Narrow, authenticated stock adjustment API for the management portal."""
from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import Field, StringConstraints, model_validator

from touchorders_core.api import assistant_catalog
from touchorders_core.api.assistant_stock import (
    AssistantCancel, AssistantConfirm, AssistantPreview, Count, StockScope, StockTarget,
)
from touchorders_core.api.routes.orders import require_device_identity

router = APIRouter(prefix="/api/inventory", tags=["inventory"])


class StockLine(StockTarget):
    amount: Count
    expectedStock: Count | None = None


class StockRequest(StockScope):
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


async def _assistant(operation, identity, body):
    try:
        return await run_in_threadpool(operation, uid=identity.uid, body=body)
    except HTTPException:
        raise
    except Exception as exc:
        detail = ("Could not confirm the stock save; retry the same adjustment"
                  if isinstance(body, AssistantConfirm) else "Stock assistant unavailable. Try again.")
        raise HTTPException(503, detail) from exc


@router.post("/assistant/preview")
async def preview_stock(body: AssistantPreview, identity=Depends(require_device_identity),
                        service=Depends(get_stock_service)):
    return await _assistant(service.preview, identity, body)


@router.post("/assistant/confirm")
async def confirm_stock(body: AssistantConfirm, identity=Depends(require_device_identity),
                        service=Depends(get_stock_service)):
    return await _assistant(service.confirm, identity, body)


@router.post("/assistant/cancel")
async def cancel_stock(body: AssistantCancel, identity=Depends(require_device_identity),
                       service=Depends(get_stock_service)):
    return await _assistant(service.cancel, identity, body)


async def _catalog(service, operation, identity, body):
    try:
        return await run_in_threadpool(service._assistant, identity.uid, body, operation,
                                       read_only=getattr(body, "operation", None) == "lookup")
    except HTTPException:
        raise
    except Exception as exc:
        detail = ("Could not confirm the menu save; retry the same adjustment"
                  if isinstance(body, AssistantConfirm) else "Catalog assistant unavailable. Try again.")
        raise HTTPException(503, detail) from exc


@router.post("/assistant/catalog/preview")
async def preview_catalog(body: assistant_catalog.CatalogPreview, identity=Depends(require_device_identity),
                          service=Depends(get_stock_service)):
    return await _catalog(service, assistant_catalog.preview, identity, body)


@router.post("/assistant/catalog/confirm")
async def confirm_catalog(body: AssistantConfirm, identity=Depends(require_device_identity),
                          service=Depends(get_stock_service)):
    return await _catalog(service, assistant_catalog.confirm, identity, body)


@router.post("/assistant/catalog/cancel")
async def cancel_catalog(body: AssistantCancel, identity=Depends(require_device_identity),
                         service=Depends(get_stock_service)):
    return await _catalog(service, assistant_catalog.cancel, identity, body)
