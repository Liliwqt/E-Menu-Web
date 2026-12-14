"""Actual RTDB transactions with simulated PayMongo; isolated demo namespace only."""
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.payments import FirebasePaymentService
from tests.unit.test_payments import MemoryDatabase, FakeGateway, COMPANY, BRANCH, UID, request

pytestmark = pytest.mark.skipif(os.environ.get('FIREBASE_DATABASE_EMULATOR_HOST') != '127.0.0.1:9000',
                               reason='Requires the isolated local demo RTDB emulator')


@pytest.fixture
def fixture():
    import firebase_admin
    from firebase_admin import db
    name = 'payment-cleanup-' + uuid4().hex[:12]
    app = firebase_admin.initialize_app(options={'projectId': 'demo-menu-kiosk',
        'databaseURL': f'https://demo-menu-kiosk-{name}.firebaseio.com'}, name=name)
    class Database:
        def reference(self, path=''): return db.reference(path, app=app)
    database, gateway = Database(), FakeGateway()
    database.reference().set(MemoryDatabase().data)
    service = FirebasePaymentService(database, FirebaseOrderService(database), gateway,
                                    linked_accounts_enabled=True, parent_account_id='org_parent')
    try: yield database, gateway, service
    finally:
        database.reference().delete()
        firebase_admin.delete_app(app)


def test_duplicate_checkout_and_cancellation_settlement_are_atomic(fixture):
    db, gateway, payments = fixture; body = request()
    entered, release = threading.Event(), threading.Event(); original = gateway.create_qr_checkout
    def blocked(**kwargs):
        entered.set(); assert release.wait(10); return original(**kwargs)
    gateway.create_qr_checkout = blocked
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(payments.start_checkout, uid=UID, body=body)
        try:
            assert entered.wait(10)
            assert payments.start_checkout(uid=UID, body=body)['status'] == 'creating'
        finally: release.set()
        assert first.result(timeout=20)['status'] == 'awaiting_payment'
    assert gateway.creates == 1
    stock = f'{COMPANY}/branches/{BRANCH}/inventory/Drinks/coffee/sizes/Medium/stock'
    assert db.reference(stock).get() == 1
    assert payments.cancel_checkout(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))['status'] == 'cancel_requested'
    gateway.state = 'succeeded'
    assert payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))['status'] == 'paid'
    assert db.reference(stock).get() == 1
    assert db.reference(f'paymentCheckoutSecrets/{body.orderId}').get() is None
