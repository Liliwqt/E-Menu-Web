"""Composition root for the TouchOrders AI gateway (FastAPI on Railway).

Firebase Realtime Database holds branch entitlements, AI usage and curated insights.
The OpenAI budget fuse and circuit breaker remain in-memory per process.
"""

from __future__ import annotations

import os

import uvicorn

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FirebaseIdentityVerifier
from touchorders_core.api.entitlements import FirebaseEntitlementService
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.stock import FirebaseStockService
from touchorders_core.api.catalog_inventory import FirebaseCatalogInventoryService
from touchorders_core.api.payments import FirebasePaymentService, PayMongoClient
from touchorders_core.domain.enums import AgentName
from touchorders_core.llm.budget import BudgetTracker, DailyBudget
from touchorders_core.llm.gateway import LLMGateway, OpenAIClient, describe_transport_failure
from touchorders_core.observability.logging import configure_logging, get_logger
from touchorders_core.settings import Settings, get_settings

# Global daily token fuse (per process). Branch-wide allowances are enforced in
# Firebase. This only caps catastrophic runaway (a bug or abuse storm)
# at roughly $6 input + $5 output per day on gpt-4o-mini across ALL tenants. All BFF traffic
# bills to the BUSINESS_ANALYST role. Sized for ~500 cafes at post-optimization usage.
RUNAWAY_FUSE = {AgentName.BUSINESS_ANALYST: DailyBudget(input=40_000_000, output=8_000_000)}


def build_app(settings: Settings | None = None):
    """Wire the AI gateway: real LLM client + Firebase verifier when their credentials are
    present (Railway env), otherwise a healthy app whose AI routes return 503 until configured."""

    settings = settings or get_settings()
    configure_logging(level=settings.log_level, json_output=settings.log_json)
    logger = get_logger(__name__)

    # ── Startup validation: require critical env vars in production/staging ──────────
    # Stripped here because a dashboard-pasted value routinely carries a trailing newline or
    # space, and httpx refuses to send it ("Illegal header value"). The stripped value is
    # passed to OpenAIClient explicitly — previously the client re-read the raw variable from
    # the environment, discarding this cleanup and failing as an apparent network fault.
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()

    if settings.environment in ("production", "staging"):
        if not settings.cors_allow_origins or settings.cors_allow_origins == "*":
            logger.warning("cors_origins_wildcard", detail="TOUCHORDERS_CORS_ORIGINS is '*'; restrict to exact origins in production")

    if settings.environment in ("production", "staging") and settings.openai_base_url.strip().rstrip('/') != "https://api.openai.com/v1":
        raise RuntimeError("Production AI must use the official HTTPS provider endpoint")
    gateway = None
    if openai_key:
        try:
            gateway = LLMGateway({}, OpenAIClient(api_key=openai_key, base_url=settings.openai_base_url), budget=BudgetTracker(RUNAWAY_FUSE))
        except Exception as exc:  # noqa: BLE001 - degrade to AI-disabled rather than crash boot
            logger.warning("llm_gateway_unconfigured", category=describe_transport_failure(exc))
    else:
        logger.warning("openai_api_key_absent", detail="AI routes disabled until OPENAI_API_KEY is set on Railway")
    verifier = None
    try:
        credential = settings.firebase_service_account_json.get_secret_value() if settings.firebase_service_account_json else None
        if credential is None and settings.firebase_credentials_path and settings.firebase_credentials_path.exists():
            credential = settings.firebase_credentials_path.read_text(encoding="utf-8")  # local dev only
        verifier = FirebaseIdentityVerifier(credential)
    except Exception as exc:  # noqa: BLE001 - firebase-admin/cred absent -> auth-gated routes 503
        logger.warning("firebase_verifier_unconfigured", category=type(exc).__name__)

    entitlement_service = None
    order_service = None
    stock_service = None
    catalog_inventory_service = None
    payment_service = None
    lifecycle_service = None
    subscriber_admin = None
    if verifier and os.environ.get("FIREBASE_DATABASE_URL"):
        from firebase_admin import db
        from firebase_admin import auth
        from touchorders_core.api.subscriber_admin import SubscriberAdmin
        subscriber_admin = SubscriberAdmin(db, os.getenv('PLATFORM_ADMIN_UID', ''),
                                           os.getenv('ADMIN_AI_PHP_PER_REQUEST', ''))
        from touchorders_core.api.lifecycle import LifecycleService
        from touchorders_core.api.lifecycle_storage import configured_adapters
        mailer, objects, auth = configured_adapters(db)
        lifecycle_service = LifecycleService(db, mailer=mailer, storage=objects, auth=auth)
        entitlement_service = FirebaseEntitlementService(db)
        order_service = FirebaseOrderService(db)
        stock_service = FirebaseStockService(db)
        catalog_inventory_service = FirebaseCatalogInventoryService(db)
        paymongo_key = settings.paymongo_secret_key.get_secret_value() if settings.paymongo_secret_key else ""
        paymongo = PayMongoClient(paymongo_key, settings.paymongo_base_url) if paymongo_key else None
        payment_service = FirebasePaymentService(
            db, order_service, paymongo,
            linked_accounts_enabled=settings.paymongo_linked_accounts_enabled,
            onboarding_enabled=settings.paymongo_onboarding_enabled,
            parent_account_id=settings.paymongo_parent_account_id,
            webhook_origin=settings.paymongo_webhook_origin,
            onboarding_webhook_secret=(settings.paymongo_onboarding_webhook_secret.get_secret_value()
                                       if settings.paymongo_onboarding_webhook_secret else ""),
        )
    else:
        logger.warning("billing_database_unconfigured", detail="AI requests disabled until FIREBASE_DATABASE_URL is set")
    return create_app(settings, gateway=gateway, identity_verifier=verifier,
                      entitlement_service=entitlement_service, order_service=order_service, stock_service=stock_service,
                      catalog_inventory_service=catalog_inventory_service, payment_service=payment_service,
                      lifecycle_service=lifecycle_service, subscriber_admin=subscriber_admin)


app = build_app()


def main() -> None:
    """Start the FastAPI process; Railway supplies PORT."""

    settings = get_settings()
    uvicorn.run(
        "touchorders_core.main:app",
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8000")),
        log_config=None,
        reload=settings.environment == "development",
    )
