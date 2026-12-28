"""Narrow, authenticated menu structure / stock metadata operations."""
from __future__ import annotations

import base64
from io import BytesIO
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from touchorders_core.api.routes.orders import require_device_identity

router = APIRouter(prefix="/api/inventory", tags=["inventory"])
Key = Annotated[str, StringConstraints(min_length=1, max_length=120, pattern=r"^[^.#$\[\]/\x00-\x1f\x7f]+$")]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Size = Annotated[str, StringConstraints(min_length=1, max_length=40, pattern=r"^[^.#$\[\]/\x00-\x1f\x7f]+$")]
Money = Annotated[float, Field(strict=True, ge=0, le=1_000_000, allow_inf_nan=False)]
Level = Annotated[int, Field(strict=True, ge=0, le=1_000_000)]


class Operation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str = Field(pattern=r"^company-[a-z0-9-]+$", max_length=120)
    branchId: str = Field(pattern=r"^branch-[a-z0-9-]+$", max_length=120)
    operationId: UUID


class CategoryOperation(Operation):
    action: Literal["create_category", "delete_category"]
    categoryId: Key


class RenameCategory(Operation):
    action: Literal["rename_category"]
    categoryId: Key
    newCategoryId: Key


class Item(Operation):
    categoryId: Key
    itemId: Key

    @field_validator("itemId")
    @classmethod
    def not_category_metadata(cls, value):
        if value.startswith("_"):
            raise ValueError("Item key cannot be category metadata")
        return value


class DeleteItem(Item):
    action: Literal["delete_item"]


class BestSeller(Item):
    action: Literal["best_seller"]
    enabled: Annotated[bool, Field(strict=True)]


class Thresholds(Item):
    action: Literal["thresholds"]
    size: Size
    warningLevel: Level
    criticalLevel: Level
    unit: Label


class SizePrice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    priceModifier: Money


class SaveItem(Item):
    action: Literal["create_item", "create_item_with_category", "edit_item"]
    name: Label
    price: Money
    description: Annotated[str, StringConstraints(max_length=4000)] | None = None
    sizes: dict[Size, SizePrice] = Field(min_length=1, max_length=30)
    imageUrl: str | None = Field(default=None, max_length=400_000)

    @field_validator("imageUrl")
    @classmethod
    def safe_uploaded_image(cls, value):
        if value is None:
            return value
        if not value.startswith("data:image/jpeg;base64,"):
            raise ValueError("Upload a JPEG photo")
        try:
            binary = base64.b64decode(value.split(",", 1)[1], validate=True)
            with Image.open(BytesIO(binary), formats=("JPEG",)) as image:
                if not (0 < image.width <= 1000 and 0 < image.height <= 1000):
                    raise ValueError("Photo dimensions exceed 1,000 pixels")
                image.verify()
        except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
            raise ValueError("Invalid menu photo") from exc
        return value


class InitializeMissing(Operation):
    action: Literal["initialize_missing"]


CatalogRequest = Annotated[
    CategoryOperation | RenameCategory | DeleteItem | BestSeller | Thresholds | SaveItem | InitializeMissing,
    Field(discriminator="action"),
]


def get_catalog_inventory_service(request: Request):
    service = getattr(request.app.state, "catalog_inventory_service", None)
    if service is None:
        raise HTTPException(503, "Catalog service unavailable")
    return service


@router.post("/catalog")
async def update_catalog(body: CatalogRequest, identity=Depends(require_device_identity),
                         service=Depends(get_catalog_inventory_service)):
    try:
        return await run_in_threadpool(service.apply, uid=identity.uid, body=body)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "Could not confirm the catalog change. Reload and check before trying again.") from exc
