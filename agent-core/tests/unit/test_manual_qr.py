import base64
import copy
import io
import time

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image, PngImagePlugin

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.manual_qr import ManualQrService
from touchorders_core.api.orders import FirebaseOrderService
from test_lifecycle import Database as LifecycleDatabase, Reference, C, B


BRANCH_PATH = f'{C}/branches/{B}'
QR_PATH = f'{BRANCH_PATH}/manualPaymentQr'


class ScopedReference(Reference):
    def get(self, *, shallow=False):
        path = '/'.join(self.parts)
        self.db.reads.append((path, shallow))
        value = super().get()
        if path == QR_PATH and self.db.after_qr_read:
            self.db.after_qr_read()
        if shallow and isinstance(value, dict):
            return dict.fromkeys(value, True)
        return value

    def transaction(self, callback):
        # The transaction's own snapshot is not a standalone read.
        path = '/'.join(self.parts)
        self.db.transactions.append(path)
        if self.db.before_commit:
            self.db.before_commit()
        return Reference(self.db, path).transaction(callback)


class Database(LifecycleDatabase):
    def __init__(self):
        super().__init__()
        self.data[C]['branches'][B]['branchProfile'] = {'ownerUid': 'owner', 'managerUid': 'manager'}
        self.paths = []
        self.reads = []
        self.transactions = []
        self.after_qr_read = None
        self.before_commit = None

    def reference(self, path):
        self.paths.append(path)
        return ScopedReference(self, path)


@pytest.mark.parametrize('uid', ['owner', 'manager'])
def test_paused_read_only_fetches_own_access_branch_keys_and_qr(uid):
    db = Database()
    db.data['billingEntitlements'][C][B]['periodEndAt'] = 0
    db.data[C]['branches'][B]['manualPaymentQr'] = {'enabled': True, 'label': 'Branch A', 'internal': 'private'}
    assert ManualQrService(db).get(uid, C, B) == {'enabled': True, 'label': 'Branch A'}
    assert set(db.reads) <= {
        (f'{C}/users/{uid}', False), (f'{C}/companyProfile/ownerUids/{uid}', False),
        (f'{BRANCH_PATH}/users/{uid}', False), (f'{BRANCH_PATH}/branchProfile/managerUid', False),
        (BRANCH_PATH, True), (QR_PATH, False),
    }
    assert not db.transactions


@pytest.mark.parametrize('loss,expected', [('owner', 403), ('manager', 403), ('branch', 404)])
def test_access_lost_during_read_never_returns_the_qr(loss, expected):
    db = Database()
    company = db.data[C]
    branch = company['branches'][B]
    branch['manualPaymentQr'] = {'enabled': True, 'label': 'Private QR'}
    if loss == 'branch':
        db.after_qr_read = lambda: company['branches'].pop(B)
    elif loss == 'owner':
        db.after_qr_read = lambda: company['companyProfile']['ownerUids'].pop('owner')
    else:
        db.after_qr_read = lambda: branch['users'].pop('manager')
    with pytest.raises(HTTPException) as error:
        ManualQrService(db).get('manager' if loss == 'manager' else 'owner', C, B)
    assert error.value.status_code == expected


@pytest.mark.parametrize('during', ['read', 'save'])
def test_manager_handover_is_rechecked_during_an_in_flight_qr_action(during):
    db = Database()
    api = ManualQrService(db)
    saved = api.save('owner', C, B, None, image(), 'Branch QR')
    branch = db.data[C]['branches'][B]

    def handover():
        branch['branchProfile']['managerUid'] = 'new-manager'

    if during == 'read':
        db.after_qr_read = handover
        operation = lambda: api.get('manager', C, B)
    else:
        db.before_commit = handover
        operation = lambda: api.save('manager', C, B, saved['revision'])
    with pytest.raises(HTTPException) as denied:
        operation()
    assert denied.value.status_code == 403
    assert branch['manualPaymentQr']['revision'] == saved['revision']


@pytest.mark.parametrize('uid,company,branch', [
    ('owner/', C, B), ('owner\n', C, B), ('owner?x', C, B), ('%6fwner', C, B),
    ('', C, B), ('  ', C, B), ('x' * 129, C, B), ('owner', C + '/users', B), ('owner', C, B + '/'),
    ('owner', B, C), ('owner', C, 'branch-' + 'x' * 120),
])
def test_invalid_identifiers_are_rejected_before_database_access(uid, company, branch):
    db = Database()
    api = ManualQrService(db)
    for action in (lambda: api.get(uid, company, branch), lambda: api.save(uid, company, branch, None)):
        with pytest.raises(HTTPException) as error:
            action()
        assert error.value.status_code in {400, 403}
        assert db.paths == []


@pytest.mark.parametrize('when', ['before_read', 'before_commit'])
def test_branch_owner_role_alone_never_grants_management(when):
    db = Database()
    api = ManualQrService(db)
    branch = db.data[C]['branches'][B]
    branch['users']['owner'] = {'role': 'owner'}

    def revoke_ownership():
        db.data[C]['companyProfile']['ownerUids'].pop('owner')

    if when == 'before_read':
        revoke_ownership()
        with pytest.raises(HTTPException) as error:
            api.get('owner', C, B)
        assert error.value.status_code == 403
        assert (QR_PATH, False) not in db.reads
    else:
        db.before_commit = revoke_ownership
    with pytest.raises(HTTPException) as error:
        api.save('owner', C, B, None, image(), 'Bank')
    assert error.value.status_code == 403
    assert db.transactions == ([] if when == 'before_read' else [''])
    assert 'manualPaymentQr' not in db.data[C]['branches'][B]


def test_absent_qr_is_disabled_but_missing_branch_returns_not_found():
    db = Database()
    api = ManualQrService(db)
    assert api.get('owner', C, B) == {'enabled': False, 'revision': None}
    db.data[C]['branches'].pop(B)
    with pytest.raises(HTTPException) as read_error:
        api.get('owner', C, B)
    with pytest.raises(HTTPException) as write_error:
        api.save('owner', C, B, None, 'invalid image', 'QR')
    assert read_error.value.status_code == write_error.value.status_code == 404
    assert not db.transactions


def test_save_reads_only_access_and_policy_before_one_atomic_root_update():
    db = Database()
    api = ManualQrService(db)
    saved = api.save('manager', C, B, None, image(), 'Bank QR')
    assert saved['enabled'] is True
    assert db.transactions == ['']
    assert set(db.reads) <= {
        (f'{C}/users/manager', False), (f'{C}/companyProfile/ownerUids/manager', False),
        (f'{BRANCH_PATH}/users/manager', False), (f'{BRANCH_PATH}/branchProfile/managerUid', False),
        (BRANCH_PATH, True), ('lifecycleMaintenance/enabled', False),
        (f'deletionTombstones/{C}/_business', False), (f'deletionTombstones/{C}/{B}', False),
        (f'{C}/lifecycle', False), (f'{BRANCH_PATH}/lifecycle', False),
        (f'billingEntitlements/{C}/{B}', False),
    }


def image(kind="PNG", size=(128, 128)):
    output = io.BytesIO()
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text("private-metadata", "discard this")
    Image.new("RGB", size, "white").save(output, format=kind, pnginfo=metadata)
    return f'data:image/{"png" if kind == "PNG" else "jpeg"};base64,' + base64.b64encode(output.getvalue()).decode()


def test_owner_upload_manager_replace_and_remove_return_clean_image():
    db = Database()
    api = ManualQrService(db)
    first = api.save('owner', C, B, None, image(), 'GCash · Main branch')
    assert first['enabled'] is True
    assert api.get('manager', C, B) == first
    with Image.open(io.BytesIO(base64.b64decode(first['imageData'].split(',')[1]))) as result:
        assert result.size == (128, 128)
        assert not result.info
    second = api.save('manager', C, B, first['revision'], image('JPEG'), 'Bank QR')
    assert second['revision'] != first['revision']
    assert second['imageData'].startswith('data:image/png;base64,')
    removed = api.save('owner', C, B, second['revision'])
    assert removed['enabled'] is False
    assert 'imageData' not in removed
    assert api.get('owner', C, B) == removed


@pytest.mark.parametrize('uid,company,branch', [('staff', C, B), ('device-one', C, B), ('outsider', C, B),
                                               ('manager', C, 'branch-other'), ('owner', 'company-other', B)])
def test_upload_and_remove_require_current_branch_owner_or_manager(uid, company, branch):
    db = Database()
    before = copy.deepcopy(db.data)
    api = ManualQrService(db)
    for action in (lambda: api.save(uid, company, branch, None, image(), 'QR'),
                   lambda: api.save(uid, company, branch, None), lambda: api.get(uid, company, branch)):
        with pytest.raises(HTTPException) as error:
            action()
        assert error.value.status_code == 403
        assert db.data == before
    assert not db.transactions
    assert set(db.reads) <= {
        (f'{company}/users/{uid}', False), (f'{company}/companyProfile/ownerUids/{uid}', False),
        (f'{company}/branches/{branch}/users/{uid}', False),
        (f'{company}/branches/{branch}/branchProfile/managerUid', False),
    }


@pytest.mark.parametrize('source', ['https://example.test/qr.png', 'data:image/svg+xml;base64,PHN2Zy8+',
                                   'data:image/png;base64,YmFk', 'data:image/jpeg;base64,AAAA',
                                   'data:image/png;base64,' + 'A' * 684000])
def test_reject_invalid_remote_or_oversized_images_without_changes(source):
    db = Database()
    before = copy.deepcopy(db.data)
    with pytest.raises(HTTPException):
        ManualQrService(db).save('owner', C, B, None, source, 'QR')
    assert db.data == before


def test_large_dimensions_and_small_images_rejected_before_save():
    for dimensions in [(32, 32), (4096, 4096)]:
        with pytest.raises(HTTPException):
            ManualQrService(Database()).save('owner', C, B, None, image(size=dimensions), 'QR')


def test_stale_update_cannot_replace_or_remove_another_users_qr():
    db = Database()
    api = ManualQrService(db)
    first = api.save('owner', C, B, None, image(), 'First')
    api.save('manager', C, B, first['revision'], image(), 'Second')
    before = copy.deepcopy(db.data)
    for data in (image(), None):
        with pytest.raises(HTTPException) as error:
            api.save('owner', C, B, first['revision'], data, 'Old')
        assert error.value.status_code == 409
        assert db.data == before


@pytest.mark.parametrize('blocked', ['closing', 'deleting', 'expired', 'maintenance', 'tombstone'])
def test_plan_lifecycle_and_deletion_guards(blocked):
    db = Database()
    if blocked in {'closing', 'deleting'}:
        db.data[C]['branches'][B]['lifecycle'] = {'status': blocked}
    elif blocked == 'expired':
        db.data['billingEntitlements'][C][B]['periodEndAt'] = 0
    elif blocked == 'maintenance':
        db.data['lifecycleMaintenance'] = {'enabled': True}
    else:
        db.data['deletionTombstones'] = {C: {B: {'deletedAt': 1}}}
    before = copy.deepcopy(db.data)
    with pytest.raises(HTTPException) as error:
        ManualQrService(db).save('owner', C, B, None, image(), 'QR')
    assert error.value.status_code == 403
    assert db.data == before
    assert not db.transactions


def test_real_api_authentication_recent_auth_schema_and_cache_headers():
    db = Database()
    verifier = FakeIdentityVerifier({role: VerifiedIdentity(role, auth_time=int(time.time()))
                                     for role in ['owner', 'manager', 'staff']})
    verifier._valid['old'] = VerifiedIdentity('owner', auth_time=1)
    app = create_app(identity_verifier=verifier, order_service=FirebaseOrderService(db))
    body = {'companyId': C, 'branchId': B, 'imageData': image(), 'label': 'Merchant QR', 'expectedRevision': None}
    with TestClient(app) as client:
        path = '/api/payments/manual-qr'
        assert client.put(path, json=body).status_code == 401
        for token, expected in [('staff', 403), ('old', 401)]:
            assert client.put(path, json=body, headers={'Authorization': f'Bearer {token}'}).status_code == expected
        headers = {'Authorization': 'Bearer manager'}
        assert client.put(path, json={**body, 'providerAccountId': 'org_fake'}, headers=headers).status_code == 422
        response = client.put(path, json=body, headers=headers)
        assert response.status_code == 200
        assert response.headers['cache-control'] == 'no-store'
        record = response.json()
        get = client.get(path, params={'companyId': C, 'branchId': B}, headers=headers)
        assert get.json() == record
        remove = client.request('DELETE', path, json={'companyId': C, 'branchId': B, 'expectedRevision': record['revision']}, headers=headers)
        assert remove.status_code == 200
        assert remove.json()['enabled'] is False


def test_manual_report_is_unverified_and_stock_commits_once_without_paymongo():
    from test_orders import request as order_request, UID
    db = Database()
    api = ManualQrService(db)
    record = api.save('owner', C, B, None, image(), 'Bank QR')
    orders = FirebaseOrderService(db)
    body = order_request(paymentMethod='MANUAL_QR', manualQrRevision=record['revision'])
    first = orders.submit(uid=UID, body=body)
    assert first['paymentStatus'] == 'CUSTOMER_REPORTED_PAID'
    assert orders.submit(uid=UID, body=body)['duplicate'] is True
    saved = db.data[C]['branches'][B]['logs'][str(body.orderId)]
    assert saved['paymentMethod'] == 'MANUAL_QR'
    assert 'providerPaymentId' not in saved
    assert saved['manualQrRevision'] == record['revision']
    assert db.data[C]['branches'][B]['inventory']['Drinks']['coffee']['sizes']['Medium']['stock'] == 1
    # A lost-response retry still finds the committed order after the QR is removed.
    api.save('owner', C, B, record['revision'])
    assert orders.submit(uid=UID, body=body)['duplicate'] is True
    # Switching choice with the same order must not misreport the accepted payment method.
    with pytest.raises(HTTPException) as error:
        orders.submit(uid=UID, body=body.model_copy(update={'paymentMethod': 'COUNTER', 'manualQrRevision': None}))
    assert error.value.status_code == 409


def test_stale_or_missing_manual_qr_cannot_submit_or_decrement_stock():
    from test_orders import request as order_request, UID
    db = Database()
    orders = FirebaseOrderService(db)
    for revision in [None, '11111111-1111-4111-8111-111111111111']:
        before = copy.deepcopy(db.data)
        with pytest.raises(HTTPException) as error:
            orders.submit(uid=UID, body=order_request(paymentMethod='MANUAL_QR', manualQrRevision=revision))
        assert error.value.status_code == 409
        assert db.data == before


def test_pay_later_remains_unpaid_and_requires_no_qr():
    from test_orders import request as order_request, UID
    db = Database()
    result = FirebaseOrderService(db).submit(uid=UID, body=order_request())
    assert result['paymentStatus'] == 'PAY_AT_COUNTER'
    assert 'providerPaymentId' not in db.data[C]['branches'][B]['logs'][result['orderId']]


def test_api_bounds_streaming_body_and_allows_portal_preflight():
    db = Database()
    verifier = FakeIdentityVerifier({'owner': VerifiedIdentity('owner', auth_time=int(time.time()))})
    from touchorders_core.settings import Settings
    app = create_app(Settings(cors_allow_origins='http://localhost:5191'), identity_verifier=verifier, order_service=FirebaseOrderService(db))
    with TestClient(app) as client:
        path='/api/payments/manual-qr'
        headers={'Authorization':'Bearer owner'}
        response=client.put(path, content=b'x' * 700001, headers=headers)
        assert response.status_code == 413
        assert response.headers['cache-control'] == 'no-store'
        preflight=client.options(path, headers={'Origin':'http://localhost:5191',
            'Access-Control-Request-Method':'PUT', 'Access-Control-Request-Headers':'authorization,content-type'})
        assert preflight.status_code == 200
        assert preflight.headers['access-control-allow-origin'] == 'http://localhost:5191'
        assert client.options(path, headers={'Origin':'https://foreign.example.test', 'Access-Control-Request-Method':'PUT'}).status_code == 400


def test_concurrent_owner_and_manager_uploads_have_one_winner():
    from concurrent.futures import ThreadPoolExecutor
    db = Database()
    api = ManualQrService(db)
    def upload(uid):
        try:
            return api.save(uid, C, B, None, image(), uid)['label']
        except HTTPException as error:
            return error.status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        results=list(pool.map(upload, ['owner', 'manager']))
    assert results.count(409) == 1
    assert api.get('owner', C, B)['label'] in {'owner', 'manager'}
