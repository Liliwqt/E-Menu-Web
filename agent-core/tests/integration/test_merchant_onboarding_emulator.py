"""Real RTDB leases and lifecycle races; all provider responses are simulated."""
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import HTTPException

from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.payments import FirebasePaymentService
from touchorders_core.api.merchant_onboarding import LEASE_MS
from tests.unit.test_merchant_onboarding import Provider, SECRET, EMAIL

pytestmark = pytest.mark.skipif(
    os.environ.get("FIREBASE_DATABASE_EMULATOR_HOST") != "127.0.0.1:9000",
    reason="Requires the isolated local demo RTDB emulator",
)
COMPANY, BRANCH = "company-onboarding-fixture", "branch-onboarding-fixture"


@pytest.fixture
def services():
    import firebase_admin
    from firebase_admin import db
    # A separate emulator namespace avoids disturbing portal/rules fixtures.
    app = firebase_admin.initialize_app(options={"projectId": "demo-menu-kiosk",
        "databaseURL": "https://demo-menu-kiosk-onboarding.firebaseio.com"}, name="paymongo-emulator")

    class Database:
        def reference(self, path=""):
            return db.reference(path, app=app)

    database, provider = Database(), Provider()
    clock = [int(time.time() * 1000)]
    database.reference().set({COMPANY: {
        "companyProfile": {"ownerUids": {"owner-one": True, "owner-two": True}},
        "branches": {BRANCH: {"branchProfile": {"branchName": "Fixture"}}},
    }})
    service = FirebasePaymentService(database, FirebaseOrderService(database), provider,
        onboarding_enabled=True, webhook_origin="https://backend.example.test",
        parent_account_id="org_parent", onboarding_webhook_secret=SECRET, clock=lambda: clock[0])
    try:
        yield database, provider, service, clock
    finally:
        database.reference().delete()
        firebase_admin.delete_app(app)


def test_concurrent_owners_share_one_real_database_lease(services):
    db, provider, service, _ = services
    provider.create_started, provider.create_release = threading.Event(), threading.Event()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(service.request_merchant_onboarding, uid="owner-one", company=COMPANY, branch=BRANCH, email=EMAIL)
        try:
            assert provider.create_started.wait(5)
            second = service.request_merchant_onboarding(uid="owner-two", company=COMPANY, branch=BRANCH, email=EMAIL)
            assert second["status"] == "creating"
        finally:
            provider.create_release.set()
        assert first.result(timeout=10)["status"] == "awaiting_merchant"
    assert len(provider.invites) == 1
    provider.invites[0].update(status="accepted", child_account_id="org_child")
    result = service.refresh_merchant(uid="owner-two", company=COMPANY, branch=BRANCH)
    assert result["connected"] and not result["checkoutAvailable"]
    assert db.reference("paymentAccountBindings/live/org_child/companyId").get() == COMPANY
    assert len(provider.hooks) == 1
    assert "PRIVATE_" not in str(db.reference().get())
    assert "webhookSecret" not in result and "accountId" not in result


def test_closure_interrupts_checkpoint_and_recovery_reconciles_creation(services):
    db, provider, service, clock = services
    provider.create_started, provider.create_release = threading.Event(), threading.Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(service.request_merchant_onboarding, uid="owner-one", company=COMPANY, branch=BRANCH, email=EMAIL)
        try:
            assert provider.create_started.wait(5)
            db.reference(f"{COMPANY}/lifecycle").set({"status": "closing"})
        finally:
            provider.create_release.set()
        with pytest.raises(HTTPException) as caught:
            future.result(timeout=10)
        assert caught.value.status_code == 409
    assert db.reference(f"paymentMerchantConnections/{COMPANY}/status").get() != "ready"
    assert len(provider.hooks) == 0
    with pytest.raises(HTTPException):
        service.refresh_merchant(uid="owner-one", company=COMPANY, branch=BRANCH)
    db.reference(f"{COMPANY}/lifecycle").set({"status": "active"})
    clock[0] += LEASE_MS + 1
    assert service.refresh_merchant(uid="owner-one", company=COMPANY, branch=BRANCH)["status"] == "awaiting_merchant"
    assert len(provider.invites) == 1
