"""Synthetic lifecycle export contract and actor-scope checks."""
from concurrent.futures import ThreadPoolExecutor
import io
import json
from threading import Event
import time
import zipfile

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.lifecycle import (
    DAY, EXPORT_BRANCH_FIELDS, EXPORT_SCOPED_FIELDS, LifecycleService,
)
from test_lifecycle import B, C, Database, Objects, Reference

NOW = 1_000_000
SECOND = 'branch-second'
OWNER = f'{C}/companyProfile/ownerUids/owner'
TOP = f'{C}/branches'


class ScopedReference(Reference):
    def get(self, *, shallow=False):
        self.db.reads.append(('/'.join(self.parts), shallow))
        return super().get(shallow=shallow)


class ScopedDatabase(Database):
    def __init__(self):
        super().__init__()
        self.reads = []

    def reference(self, path):
        return ScopedReference(self, path)


@pytest.fixture
def export_service():
    db = ScopedDatabase()
    db.data[C]['branches'][SECOND] = {'logs': {'sibling': {'total': 1}}}
    db.data['company-unrelated'] = {'companyProfile': {'ownerUids': {'other-owner': True}},
                                    'branches': {'branch-unrelated': {'logs': {'other': {'total': 2}}}}}
    db.data[C]['branches'][B]['logs'] = {'sample-row': {'total': 25, 'secretToken': 'fixture-only'}}
    db.data[C]['branches'][B]['paymentReservations'] = {'excluded': {'status': 'pending'}}
    db.data.setdefault('lifecycleAudit', {}).setdefault(C, {})[B] = {'sample': {'action': 'created'}}
    return LifecycleService(db, storage=Objects(), clock=lambda: NOW)


def read_zip(api, result):
    return zipfile.ZipFile(io.BytesIO(api.storage.data[f'exports/{result["exportId"]}']))


def test_branch_export_collects_only_its_allowlisted_fields(export_service):
    api = export_service
    result = api.export('owner', C, B)
    assert api.db.reads[0] == (OWNER, False)
    assert set(api.db.reads) == {
        (OWNER, False), (f'{C}/companyProfile', False), (f'{TOP}/{B}', True),
        *((f'{TOP}/{B}/{field}', False) for field in EXPORT_BRANCH_FIELDS),
        *((f'{field}/{C}/{B}', False) for field in EXPORT_SCOPED_FIELDS),
    }
    assert result == {'exportId': result['exportId'], 'expiresAt': NOW + DAY, 'status': 'ready'}
    assert api.db.data['lifecycleExports'][result['exportId']]['branchIds'] == [B]
    with read_zip(api, result) as archive:
        assert set(archive.namelist()) == {'manifest.json', 'business.json',
            *(f'{B}/{category}.csv' for category in (
                'logs', 'deletedLogs', 'categories', 'inventory', 'users', 'kiosks', 'subscriptionPayments'))}
        manifest = json.loads(archive.read('manifest.json'))
        assert manifest['formatVersion'] == 1
        assert manifest['branchIds'] == [B]
        data = json.loads(archive.read('business.json'))
        assert list(data['branches']) == [B]
        branch = data['branches'][B]
        assert set(branch) == set(EXPORT_BRANCH_FIELDS) | set(EXPORT_SCOPED_FIELDS)
        assert branch['logs'] == {'sample-row': {'total': 25}}
        assert branch['lifecycleAudit'] == {'sample': {'action': 'created'}}


def test_business_export_reads_branch_keys_without_other_companies(export_service):
    api = export_service
    result = api.export('owner', C)
    assert api.db.reads[0] == (OWNER, False)
    expected = {(OWNER, False), (f'{C}/companyProfile', False), (TOP, True)}
    for branch in (B, SECOND):
        expected.update((f'{TOP}/{branch}/{field}', False) for field in EXPORT_BRANCH_FIELDS)
        expected.update((f'{field}/{C}/{branch}', False) for field in EXPORT_SCOPED_FIELDS)
    assert set(api.db.reads) == expected
    with read_zip(api, result) as archive:
        assert json.loads(archive.read('manifest.json'))['branchIds'] == [B, SECOND]


def test_manager_cannot_start_owner_export(export_service):
    api = export_service
    with pytest.raises(HTTPException) as exc:
        api.export('manager', C, B)
    assert exc.value.status_code == 403
    assert api.db.reads == [(f'{C}/companyProfile/ownerUids/manager', False)]
    assert not api.storage.data
    assert not api.db.data.get('lifecycleExports')


def test_owner_can_retry_a_failed_export(export_service):
    api = export_service

    class FlakyStorage(Objects):
        def put(self, key, data):
            raise OSError('synthetic storage outage')

    api.storage = FlakyStorage()
    with pytest.raises(OSError):
        api.export('owner', C, B)
    assert not api.db.data.get('lifecycleExports')

    api.storage = Objects()
    assert api.export('owner', C, B)['status'] == 'ready'


def test_concurrent_owner_exports_get_a_bounded_busy_response(export_service):
    api = export_service
    entered, release = Event(), Event()

    class SlowStorage(Objects):
        def put(self, key, data):
            entered.set()
            if not release.wait(5):
                raise TimeoutError('fixture did not finish')
            super().put(key, data)

    api.storage = SlowStorage()
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(api.export, 'owner', C, B)
        try:
            assert entered.wait(5)
            with pytest.raises(HTTPException) as exc:
                api.export('owner', C, SECOND)
            assert exc.value.status_code == 429
            assert exc.value.headers == {'Retry-After': '10'}
        finally:
            release.set()
        assert first.result(timeout=5)['status'] == 'ready'
    assert api.export('owner', C, SECOND)['status'] == 'ready'


def test_export_interrupted_by_ownership_change_leaves_no_download_record(export_service):
    api = export_service

    class OwnershipChangedStorage(Objects):
        def put(self, key, data):
            super().put(key, data)
            api.db.data[C]['companyProfile']['ownerUids'] = {'next-owner': True}

    api.storage = OwnershipChangedStorage()
    with pytest.raises(HTTPException) as exc:
        api.export('owner', C, B)
    assert exc.value.status_code == 403
    assert not api.storage.data
    assert not api.db.data.get('lifecycleExports')


def test_zip_routes_require_recent_owner_signin_and_do_not_cache(export_service):
    now = int(time.time())
    verifier = FakeIdentityVerifier({
        'before-confirmation': VerifiedIdentity('owner', auth_time=now - 600),
        'after-confirmation': VerifiedIdentity('owner', auth_time=now),
        'manager': VerifiedIdentity('manager', auth_time=now),
    })

    def auth(session):
        return {'Authorization': f'Bearer {session}'}

    path = '/api/lifecycle/exports'
    with TestClient(create_app(identity_verifier=verifier, lifecycle_service=export_service)) as client:
        scope = {'companyId': C, 'branchId': B}
        assert client.post(path, json=scope, headers=auth('before-confirmation')).status_code == 401
        assert not export_service.db.reads
        assert client.post(path, json=scope, headers=auth('manager')).status_code == 403
        created = client.post(path, json=scope, headers=auth('after-confirmation'))
        assert created.status_code == 200
        assert created.headers['Cache-Control'] == 'no-store'
        download = f'{path}/{created.json()["exportId"]}'
        assert client.get(download, headers=auth('before-confirmation')).status_code == 401
        archive = client.get(download, headers=auth('after-confirmation'))
        assert archive.status_code == 200
        assert archive.headers['Cache-Control'] == 'no-store'
        assert archive.headers['Content-Disposition'] == 'attachment; filename="touch-business-export.zip"'
        with zipfile.ZipFile(io.BytesIO(archive.content)) as result:
            assert json.loads(result.read('manifest.json'))['branchIds'] == [B]
