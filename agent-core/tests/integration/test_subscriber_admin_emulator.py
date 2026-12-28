"""Atomic admin payment coverage against a new loopback-only database."""
import os
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest

from tests.unit.test_subscriber_admin import B, C, CHANGE, REPORT, client, headers, seed


@pytest.mark.skipif(os.environ.get('FIREBASE_DATABASE_EMULATOR_HOST') != '127.0.0.1:9000',
                    reason='Requires loopback Realtime Database emulator')
def test_two_branches_competing_for_the_same_receipt():
    import firebase_admin
    from firebase_admin import db
    from google.auth.credentials import AnonymousCredentials

    namespace = 'demo-subscriber-' + uuid4().hex
    app = firebase_admin.initialize_app(AnonymousCredentials(), {
        'projectId': 'demo-menu-kiosk', 'databaseURL': f'http://127.0.0.1:9000/?ns={namespace}',
        'httpTimeout': 10,
    }, name=namespace)

    class Database:
        def reference(self, path='/'):
            return db.reference(path, app=app)

    root = Database().reference()
    try:
        root.set(seed(int(time.time() * 1000)))
        with client(Database()) as api:
            rows = api.get(REPORT, headers=headers()).json()['rows']
            bodies = [{'companyId': C, 'branchId': row['branchId'], 'revision': row['revision'],
                       'confirmed': True, 'action': 'payment', 'plan': 'premium', 'amountPhp': 1750,
                       'reference': 'duplicate', 'evidence': 'synthetic evidence'}
                      for row in rows if row['branchId'] in (B, 'branch-gate')]
            with ThreadPoolExecutor(max_workers=2) as pool:
                calls = [pool.submit(api.post, CHANGE, headers=headers(), json=body) for body in bodies]
                assert sorted(call.result().status_code for call in calls) == [200, 409]
            report = api.get(REPORT, headers=headers()).json()
            assert len([e for e in report['activity'] if e['action'] == 'admin_payment']) == 1
            assert report['mrrPhp'] in (3500, 4250)
        assert len(root.child('subscriptionPaymentRefs').get()) == 1
        assert len(root.child(f'subscriptionPayments/{C}').get()) == 1
        assert 'synthetic evidence' not in str(root.get())
    finally:
        root.delete()
        firebase_admin.delete_app(app)
