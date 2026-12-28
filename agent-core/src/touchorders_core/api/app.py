"""FastAPI application factory and Stage 0 liveness endpoint."""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from touchorders_core.api.routes.ai import AnalysisRuntime
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from touchorders_core import __version__
from touchorders_core.api.auth import IdentityVerifier
from touchorders_core.api.routes.admin import router as admin_router
from touchorders_core.api.routes.ai import router as ai_router
from touchorders_core.api.routes.orders import router as orders_router
from touchorders_core.api.routes.stock import router as stock_router
from touchorders_core.api.routes.catalog_inventory import router as catalog_inventory_router
from touchorders_core.api.routes.manual_qr import router as manual_qr_router
from touchorders_core.api.routes.payments import router as payments_router
from touchorders_core.api.routes.lifecycle import router as lifecycle_router
from touchorders_core.llm.gateway import LLMGateway
from touchorders_core.observability.logging import configure_logging, get_logger
from touchorders_core.settings import Settings, get_settings


class HealthResponse(BaseModel):
    """Liveness response; readiness checks are introduced with persistence in Stage 1."""

    status: str
    service: str
    version: str
    environment: str


class ReadinessResponse(BaseModel):
    """Dependency status for deploy verification; /health remains pure liveness."""

    status: str
    firebase: str
    openai: str
    lastAiRequest: dict | None = None


def create_app(
    settings: Settings | None = None,
    *,
    gateway: LLMGateway | None = None,
    identity_verifier: IdentityVerifier | None = None,
    entitlement_service=None,
    order_service=None,
    stock_service=None,
    catalog_inventory_service=None,
    payment_service=None,
    lifecycle_service=None,
    subscriber_admin=None,
) -> FastAPI:
    """Create the BFF application.

    ``gateway`` and ``identity_verifier`` are injected by the composition root (real) or by tests
    (fakes). When absent, the AI routes return 503 rather than constructing an OpenAI client, so
    ``/health`` still runs with no external credentials.
    """

    runtime_settings = settings or get_settings()
    configure_logging(
        level=runtime_settings.log_level, json_output=runtime_settings.log_json
    )
    logger = get_logger(__name__)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if payment_service is not None:

            async def sweep() -> None:
                while True:
                    for operation in (payment_service.sweep_expired, payment_service.sweep_refunds, payment_service.onboarding.sweep):
                        try:
                            await run_in_threadpool(operation)
                        except Exception as exc:
                            logger.warning(
                                "payment_reconciliation_failed", category=type(exc).__name__
                            )
                    await asyncio.sleep(30)

            app.state.payment_sweeper_task = asyncio.create_task(sweep())
        if entitlement_service is not None:

            async def retention_sweep():
                while True:
                    try:
                        result = await run_in_threadpool(
                            entitlement_service.purge_insights
                        )
                        logger.info("ai_insight_retention_checked", **result)
                    except Exception:
                        logger.warning(
                            "ai_insight_retention_failed", category="database"
                        )
                    await asyncio.sleep(86400)

            app.state.insight_sweeper_task = asyncio.create_task(retention_sweep())
        try:
            yield
        finally:
            tasks = [app.state.payment_sweeper_task, app.state.insight_sweeper_task]
            for task in tasks:
                if task is None:
                    continue
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    app = FastAPI(
        title="TouchOrders Agent Core",
        version=__version__,
        description="Deterministic restaurant operations core with schema-constrained AI edges.",
        lifespan=lifespan,
    )
    app.state.gateway = gateway
    app.state.identity_verifier = identity_verifier
    app.state.entitlement_service = entitlement_service
    app.state.order_service = order_service
    app.state.stock_service = stock_service
    app.state.catalog_inventory_service = catalog_inventory_service
    app.state.lifecycle_service = lifecycle_service
    app.state.subscriber_admin = subscriber_admin
    app.state.payment_service = payment_service
    app.state.payment_sweeper_task = None
    app.state.insight_sweeper_task = None
    app.state.ai_runtime = AnalysisRuntime()

    @app.middleware("http")
    async def protect_api(request: Request, call_next):
        path = request.url.path
        if not path.startswith("/api/"):
            return await call_next(request)
        # Signed PayMongo webhooks and manual QR uploads enforce their own streaming limits.
        if request.method == "POST" and not path.startswith("/api/payments/paymongo/"):
            is_ai = path.startswith("/api/ai/")
            limit = 65536 if is_ai else 524288  # Allow 99 order lines even with escaped Unicode.
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > limit:
                    return JSONResponse(
                        status_code=413,
                        content={"detail": "AI request exceeds 64 KiB" if is_ai else "Request exceeds 512 KiB"},
                        headers={"Cache-Control": "no-store"},
                    )
                body.extend(chunk)
            request._body = bytes(body)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    # Register last so allowed portal origins can also read early 413 responses.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=runtime_settings.cors_origins_list,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization", "X-Firebase-AppCheck"],
        allow_credentials=False,
    )

    @app.exception_handler(RequestValidationError)
    async def safe_validation(request: Request, error: RequestValidationError):
        if request.url.path.startswith("/api/payments/manual-qr"):
            return JSONResponse(status_code=422, content={"detail": "Invalid manual QR fields or image size"},
                                headers={"Cache-Control": "no-store"})
        if request.url.path.startswith("/api/ai/"):
            return JSONResponse(
                status_code=422,
                content={"detail": "Invalid AI request fields"},
                headers={"Cache-Control": "no-store"},
            )
        # FastAPI's default detail can include the entire submitted order or account data.
        return JSONResponse(status_code=422, content={"detail": "Invalid request fields"})

    app.include_router(admin_router)
    app.include_router(ai_router)
    app.include_router(orders_router)
    app.include_router(stock_router)
    app.include_router(catalog_inventory_router)
    app.include_router(manual_qr_router)
    app.include_router(payments_router)
    app.include_router(lifecycle_router)

    @app.get("/health", response_model=HealthResponse, tags=["health"])
    async def health() -> HealthResponse:
        """Return process liveness without touching future dependencies."""

        logger.debug("health_checked")
        return HealthResponse(
            status="ok",
            service=runtime_settings.service_name,
            version=__version__,
            environment=runtime_settings.environment,
        )

    @app.get("/health/ready", response_model=ReadinessResponse, tags=["health"])
    async def readiness() -> ReadinessResponse:
        """Report dependency wiring: 'ok' = wired, 'unconfigured' = credentials absent.
        Statuses reflect composition, never secret values. Order readiness is
        checked separately at /health/orders."""

        firebase = "ok" if identity_verifier is not None else "unconfigured"
        openai_status = "configured" if gateway is not None else "unconfigured"
        healthy = (
            firebase == "ok"
            and app.state.ai_runtime.status["state"] == "succeeded"
            and (app.state.ai_runtime.status["at"] or 0)
            > int(time.time() * 1000) - 900000
        )
        return ReadinessResponse(
            status="healthy" if healthy else "degraded",
            firebase=firebase,
            openai=openai_status,
            lastAiRequest=app.state.ai_runtime.status if gateway is not None else None,
        )

    @app.get("/health/orders", tags=["health"])
    async def order_readiness() -> dict[str, str]:
        if identity_verifier is None or order_service is None:
            raise HTTPException(503, "Order service is unconfigured")
        try:
            await run_in_threadpool(order_service.ready)
        except Exception as exc:
            raise HTTPException(503, "Order database is unavailable") from exc
        return {"status": "healthy", "firebase": "ok", "database": "ok"}

    @app.get("/health/payments", tags=["health"])
    async def payment_readiness() -> dict[str, str]:
        if payment_service is None:
            raise HTTPException(503, "Payment service is unconfigured")
        try:
            await run_in_threadpool(payment_service.ready)
        except Exception as exc:
            raise HTTPException(503, "Verified QR Ph is unavailable") from exc
        return {"status": "healthy", "firebase": "ok", "paymongo": "ok"}

    return app
