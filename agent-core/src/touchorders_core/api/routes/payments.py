"""Authenticated merchant setup and verified QR Ph checkout endpoints."""
from __future__ import annotations

from uuid import UUID
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, field_validator

from touchorders_core.api.auth import IdentityError, VerifiedIdentity
from touchorders_core.api.routes.ai import get_verifier
from touchorders_core.api.routes.orders import OrderItem
from touchorders_core.api.routes.lifecycle import recent

def private_payment_response(response: Response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


router = APIRouter(prefix="/api/payments", tags=["payments"], dependencies=[Depends(private_payment_response)])


class QrCheckoutRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str
    branchId: str
    orderId: UUID
    customerName: str = Field(min_length=1, max_length=80)
    expectedTotal: float = Field(ge=0, le=1000000, allow_inf_nan=False)
    items: list[OrderItem] = Field(min_length=1, max_length=99)

    @field_validator("customerName")
    @classmethod
    def customer_name_is_trimmed(cls, value: str) -> str:
        if value != value.strip():
            raise ValueError("Customer name must be trimmed")
        return value


class MerchantScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str = Field(pattern=r"^company-[a-z0-9-]+$", max_length=120)
    branchId: str = Field(pattern=r"^branch-[a-z0-9-]+$", max_length=120)


class MerchantConfirmation(MerchantScope):
    confirm: Literal[True]


class MerchantOnboardingRequest(MerchantConfirmation):
    email: str = Field(min_length=3, max_length=160, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class RefundRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyId: str
    branchId: str
    orderId: UUID
    reason: str = Field(default="requested_by_customer", pattern=r"^(requested_by_customer|duplicate|fraudulent|others)$")


def require_identity(authorization: str | None = Header(default=None), verifier=Depends(get_verifier)) -> VerifiedIdentity:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign-in required")
    try:
        return verifier.verify(authorization.removeprefix("Bearer ").strip())
    except IdentityError as exc:
        raise HTTPException(401, "Invalid or expired session") from exc


def get_payment_service(request: Request):
    service = getattr(request.app.state, "payment_service", None)
    if service is None:
        raise HTTPException(503, "Payment service is unavailable")
    return service


@router.get("/merchant/status")
async def merchant_status(response: Response, companyId: str = Query(), branchId: str = Query(),
                          identity: VerifiedIdentity = Depends(require_identity),
                          service=Depends(get_payment_service)) -> dict:
    response.headers["Cache-Control"] = "no-store"
    return await run_in_threadpool(service.merchant_status, uid=identity.uid, company=companyId, branch=branchId)


@router.post("/merchant/onboarding")
async def merchant_onboarding(body: MerchantOnboardingRequest, response: Response,
                              identity: VerifiedIdentity = Depends(require_identity),
                              service=Depends(get_payment_service)) -> dict:
    recent(identity)
    response.headers["Cache-Control"] = "no-store"
    return await run_in_threadpool(service.request_merchant_onboarding, uid=identity.uid,
                                   company=body.companyId, branch=body.branchId, email=str(body.email))


@router.post("/merchant/refresh")
async def merchant_refresh(body: MerchantScope, response: Response,
                           identity: VerifiedIdentity = Depends(require_identity), service=Depends(get_payment_service)):
    response.headers["Cache-Control"] = "no-store"
    return await run_in_threadpool(service.refresh_merchant, uid=identity.uid, company=body.companyId, branch=body.branchId)


@router.post("/merchant/cancel")
async def merchant_cancel(body: MerchantConfirmation, response: Response,
                          identity: VerifiedIdentity = Depends(require_identity), service=Depends(get_payment_service)):
    recent(identity)
    response.headers["Cache-Control"] = "no-store"
    return await run_in_threadpool(service.refresh_merchant, uid=identity.uid, company=body.companyId, branch=body.branchId, cancel=True)


@router.post("/qrph/checkouts")
async def start_checkout(body: QrCheckoutRequest, identity: VerifiedIdentity = Depends(require_identity),
                         service=Depends(get_payment_service)) -> dict:
    try:
        return await run_in_threadpool(service.start_checkout, uid=identity.uid, body=body)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "Unable to confirm QR setup; check this order's payment status before retrying") from exc


@router.get("/qrph/checkouts/{order_id}")
async def checkout_status(order_id: UUID, companyId: str = Query(), branchId: str = Query(),
                          identity: VerifiedIdentity = Depends(require_identity),
                          service=Depends(get_payment_service)) -> dict:
    try:
        return await run_in_threadpool(service.checkout_status, uid=identity.uid, company=companyId,
                                       branch=branchId, order_id=str(order_id))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "Unable to verify payment; the order remains pending") from exc


@router.post("/qrph/checkouts/{order_id}/cancel")
async def cancel_checkout(order_id: UUID, companyId: str = Query(), branchId: str = Query(),
                          identity: VerifiedIdentity = Depends(require_identity),
                          service=Depends(get_payment_service)) -> dict:
    try:
        return await run_in_threadpool(service.cancel_checkout, uid=identity.uid, company=companyId,
                                       branch=branchId, order_id=str(order_id))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "Cancellation remains pending payment verification; check status before placing another order") from exc


@router.post("/refunds")
async def refund_order(body: RefundRequest, identity: VerifiedIdentity = Depends(require_identity),
                       service=Depends(get_payment_service)) -> dict:
    recent(identity)
    try:
        return await run_in_threadpool(service.refund_order, uid=identity.uid, company=body.companyId,
                                       branch=body.branchId, order_id=str(body.orderId), reason=body.reason)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "Refund could not be submitted; check PayMongo before retrying") from exc


@router.post("/paymongo/webhook/{connection_id}")
async def paymongo_webhook(connection_id: str, request: Request,
                           paymongo_signature: str | None = Header(default=None, alias="Paymongo-Signature"),
                           service=Depends(get_payment_service)) -> dict:
    if not paymongo_signature:
        raise HTTPException(401, "Missing webhook signature")
    raw_body = await bounded_webhook_body(request)
    await run_in_threadpool(service.handle_webhook, connection_id=connection_id,
                            raw_body=raw_body, signature=paymongo_signature)
    return {"received": True}


async def bounded_webhook_body(request):
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 1_000_000:
            raise HTTPException(413, "Webhook payload too large")
    return bytes(raw)


@router.post("/paymongo/onboarding/webhook")
async def onboarding_webhook(request: Request,
                            signature: str | None = Header(default=None, alias="Paymongo-Signature"),
                            service=Depends(get_payment_service)):
    if not signature:
        raise HTTPException(401, "Missing webhook signature")
    await run_in_threadpool(service.onboarding.webhook, await bounded_webhook_body(request), signature)
    return {"received": True}
