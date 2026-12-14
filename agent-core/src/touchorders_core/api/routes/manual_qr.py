"""Owner/manager-only static QR configuration, independent of PayMongo rollout."""
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from touchorders_core.api.manual_qr import MAX_DATA_LENGTH, ManualQrService
from touchorders_core.api.routes.lifecycle import recent
from touchorders_core.api.routes.orders import get_order_service, require_device_identity


def no_cache(response: Response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


class BoundedQrRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def bounded(request: Request):
            if request.method in {"PUT", "DELETE"}:
                data = bytearray()
                async for chunk in request.stream():
                    if len(data) + len(chunk) > 700_000:
                        raise HTTPException(413, "QR upload is too large")
                    data.extend(chunk)
                request._body = bytes(data)
            return await handler(request)
        return bounded


router = APIRouter(route_class=BoundedQrRoute, prefix="/api/payments/manual-qr", tags=["manual QR"], dependencies=[Depends(no_cache)])


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str = Field(pattern=r"^company-[a-z0-9-]+$", max_length=120)
    branchId: str = Field(pattern=r"^branch-[a-z0-9-]+$", max_length=120)
    expectedRevision: str | None = Field(default=None, max_length=36)


class Upload(Change):
    imageData: str = Field(min_length=1, max_length=MAX_DATA_LENGTH)
    label: str = Field(min_length=1, max_length=80)


def service(orders=Depends(get_order_service)):
    return ManualQrService(orders.db)


@router.get("")
async def get(companyId: str, branchId: str, identity=Depends(require_device_identity), api=Depends(service)):
    return await run_in_threadpool(api.get, identity.uid, companyId, branchId)


@router.put("")
async def upload(body: Upload, identity=Depends(require_device_identity), api=Depends(service)):
    recent(identity)
    return await run_in_threadpool(api.save, identity.uid, body.companyId, body.branchId,
                                   body.expectedRevision, body.imageData, body.label)


@router.delete("")
async def remove(body: Change, identity=Depends(require_device_identity), api=Depends(service)):
    recent(identity)
    return await run_in_threadpool(api.save, identity.uid, body.companyId, body.branchId, body.expectedRevision)
