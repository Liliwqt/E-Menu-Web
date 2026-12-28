"""Real concurrent catalog confirmations against a unique, loopback-only RTDB."""
import os
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from tests.unit.test_assistant_catalog import CREATE
from tests.unit.test_assistant_stock import confirmation
from tests.unit.test_stock import BRANCH, COMPANY, fixture
from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.stock import FirebaseStockService


@pytest.mark.skipif(os.environ.get("FIREBASE_DATABASE_EMULATOR_HOST") != "127.0.0.1:9000",
                    reason="Requires local demo Realtime Database emulator")
def test_concurrent_create_confirms_once_and_replays_null_before():
    import firebase_admin
    from firebase_admin import db
    from google.auth.credentials import AnonymousCredentials

    namespace = "demo-assistant-catalog-" + uuid4().hex
    app = firebase_admin.initialize_app(AnonymousCredentials(), {
        "projectId": "demo-menu-kiosk", "databaseURL": f"http://127.0.0.1:9000/?ns={namespace}",
        "httpTimeout": 10,
    }, name=namespace)

    class Database:
        def reference(self, path="/"):
            return db.reference(path, app=app)

    root = Database().reference()
    now = int(time.time() * 1000)
    seeded = False
    try:
        initial = fixture(now)
        initial["billingEntitlements"][COMPANY][BRANCH]["plan"] = "premium"
        root.set(initial)
        seeded = True
        api = create_app(identity_verifier=FakeIdentityVerifier({"manager": VerifiedIdentity("manager")}),
                         stock_service=FirebaseStockService(Database(), clock=lambda: now))
        url = "/api/inventory/assistant/catalog/"
        with TestClient(api, headers={"Authorization": "Bearer manager"}) as client:
            response = client.post(url + "preview", json=CREATE)
            assert response.status_code == 200, response.text
            preview = response.json()
            with ThreadPoolExecutor(max_workers=2) as pool:
                calls = [pool.submit(client.post, url + "confirm", json=confirmation(preview)) for _ in range(2)]
                replies = [call.result() for call in calls]
            assert all(reply.status_code == 200 for reply in replies)
            results = sorted((reply.json() for reply in replies), key=lambda r: r["duplicate"])
            assert results == [{**preview, "duplicate": flag} for flag in (False, True)]
        saved = root.child(f"{COMPANY}/branches/{BRANCH}").get()
        assert len(saved["assistantCatalogReceipts"]) == len(saved["menuLogs"]) == 1
        assert "assistantCatalogPreviews" not in saved
        item = preview["itemId"]
        assert saved["categories"]["Drinks"][item]["manualUnavailable"] is True
        assert saved["inventory"]["Drinks"][item]["sizes"]["Medium"]["stock"] == 0
    finally:
        if seeded:
            root.delete()
        firebase_admin.delete_app(app)
