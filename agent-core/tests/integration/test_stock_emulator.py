"""Verify concurrent checkout/stock transactions with an isolated local RTDB."""
import os
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi import HTTPException

from tests.unit.test_stock import BRANCH, COMPANY, KIOSK, STAFF, adjustment, change, fixture, sale
from touchorders_core.api.assistant_stock import AssistantConfirm, AssistantPreview
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.stock import FirebaseStockService

pytestmark = pytest.mark.skipif(
    os.environ.get("FIREBASE_DATABASE_EMULATOR_HOST") != "127.0.0.1:9000",
    reason="Requires local demo Realtime Database emulator",
)


def test_real_checkout_and_staff_adjustment_detect_concurrent_changes():
    import firebase_admin
    from firebase_admin import db
    from google.auth.credentials import AnonymousCredentials

    namespace = "demo-stock-" + uuid4().hex
    app = firebase_admin.initialize_app(AnonymousCredentials(), {
        "projectId": "demo-menu-kiosk",
        "databaseURL": f"http://127.0.0.1:9000/?ns={namespace}",
        "httpTimeout": 10,
    }, name=namespace)

    class Database:
        synchronize = False

        def reference(self, path="/"):
            ref = db.reference(path, app=app)
            if not self.synchronize:
                return ref

            class ConcurrentReference:
                get = ref.get

                @staticmethod
                def transaction(apply):
                    def update(value):
                        next_value = apply(value)
                        attempts[path] = attempts.get(path, 0) + 1
                        if attempts[path] == 1:
                            together.wait(timeout=8)
                        return next_value

                    return ref.transaction(update)

            return ConcurrentReference()

    now = int(time.time() * 1000)
    database = Database()
    reference = database.reference()
    branch = database.reference(f"{COMPANY}/branches/{BRANCH}")
    together, attempts = Barrier(2), {}
    seeded = False
    try:
        reference.set(fixture(now))
        seeded = True
        stock = FirebaseStockService(database, clock=lambda: now)
        counter = FirebaseOrderService(database)
        body = adjustment()
        database.synchronize = True
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(counter.submit, uid=KIOSK, body=sale())
            second = pool.submit(stock.adjust, uid=STAFF, body=body)
            assert first.result()["paymentStatus"] == "PAY_AT_COUNTER"
            assert second.result()["duplicate"] is False
        database.synchronize = False
        assert sum(attempts.values()) >= 3  # Firebase retried a conflicting snapshot.
        after = branch.get()
        assert after["inventory"]["Drinks"]["tea"]["sizes"]["Medium"]["stock"] == 10
        assert len(after["logs"]) == len(after["stockAdjustments"]) == 1

        stale = adjustment("recount", [change(4, expectedStock=8)])
        with pytest.raises(HTTPException) as exc:
            stock.adjust(uid=STAFF, body=stale)
        assert exc.value.status_code == 409
        assert stock.adjust(uid=STAFF, body=body)["duplicate"] is True
        assert after == branch.get()

        # The assistant uses the same backend as a manual recount and checkout.
        database.reference(f"billingEntitlements/{COMPANY}/{BRANCH}/plan").set("premium")
        scope = {"companyId": COMPANY, "branchId": BRANCH}
        request = AssistantPreview(**scope, **change(), operation="remove", productName="Tea", unit="cups")
        lookup = request.model_copy(update={"operation": "lookup", "amount": None})
        assert stock.preview(uid="owner", body=lookup)["before"] == 10
        assert branch.get() == after
        preview = stock.preview(uid="owner", body=request)
        confirm = AssistantConfirm(**scope, adjustmentId=preview["adjustmentId"], confirmed=True)
        counter.submit(uid=KIOSK, body=sale())
        with pytest.raises(HTTPException) as exc:
            stock.confirm(uid="owner", body=confirm)
        assert exc.value.status_code == 409
        preview = stock.preview(uid="owner", body=request)
        confirm = AssistantConfirm(**scope, adjustmentId=preview["adjustmentId"], confirmed=True)
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(stock.confirm, uid="owner", body=confirm) for _ in range(2)]
            assert sorted(f.result()["duplicate"] for f in futures) == [False, True]
        saved = branch.get()
        assert saved["inventory"]["Drinks"]["tea"]["sizes"]["Medium"]["stock"] == 6
        assert len(saved["stockAdjustments"]) == 2
        assert "assistantStockPreviews" not in saved
    finally:
        if seeded:
            reference.delete()
        firebase_admin.delete_app(app)
