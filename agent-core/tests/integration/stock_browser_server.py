"""Serve the stock route to verify-workflows.mjs against the local demo database."""
from __future__ import annotations

import os
from time import time

import firebase_admin
import uvicorn
from firebase_admin import db
from google.auth.credentials import AnonymousCredentials

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.stock import FirebaseStockService
from touchorders_core.api.catalog_inventory import FirebaseCatalogInventoryService
from touchorders_core.settings import Settings


def main():
    if os.environ.get("FIREBASE_DATABASE_EMULATOR_HOST") != "127.0.0.1:9000":
        raise SystemExit("Requires the disposable Realtime Database emulator on 127.0.0.1:9000")
    firebase_admin.initialize_app(AnonymousCredentials(), {
        "projectId": "demo-menu-kiosk",
        "databaseURL": "http://127.0.0.1:9000/?ns=demo-menu-kiosk",
        "httpTimeout": 10,
    })
    verifier = FakeIdentityVerifier({
        role: VerifiedIdentity(uid=role, auth_time=int(time()))
        for role in ("owner", "manager", "staff")
    })
    app = create_app(
        Settings(environment="test", cors_allow_origins="http://127.0.0.1:5188"),
        identity_verifier=verifier, stock_service=FirebaseStockService(db),
        catalog_inventory_service=FirebaseCatalogInventoryService(db),
    )
    uvicorn.run(app, host="127.0.0.1", port=8842, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
