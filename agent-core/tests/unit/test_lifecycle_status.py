"""Lifecycle status is a read-only view of one authorized branch."""
import copy

import pytest
from fastapi import HTTPException

from test_lifecycle import B, C, Database, Reference
from touchorders_core.api.lifecycle import LifecycleService


BRANCH = f'{C}/branches/{B}'


class StatusReference(Reference):
    def get(self, *, shallow=False):
        path = '/'.join(self.parts)
        self.db.reads.append((path, shallow))
        value = super().get(shallow=shallow)
        if self.db.after_read:
            self.db.after_read(path)
        return value


class StatusDatabase(Database):
    def __init__(self):
        super().__init__()
        self.paths = []
        self.reads = []
        self.after_read = None

    def reference(self, path):
        self.paths.append(path)
        return StatusReference(self, path)


@pytest.mark.parametrize('uid,company,branch,code', [
    ('owner/', C, B, 403), ('owner?', C, B, 403), ('%6fwner', C, B, 403),
    ('owner\n', C, B, 403), ('owner\\', C, B, 403), ('a.b', C, B, 403),
    ('', C, B, 403), (None, C, B, 403), ('x' * 129, C, B, 403),
    ('owner', B, C, 400), ('owner', C + '/users', B, 400), ('owner', C, B + '/', 400),
    ('owner', 'company-' + 'a' * 113, B, 400), ('owner', C, 'branch-' + 'a' * 114, 400),
])
def test_invalid_scope_rejected_before_constructing_database_paths(uid, company, branch, code):
    db = StatusDatabase()
    with pytest.raises(HTTPException) as exc:
        LifecycleService(db).status(uid, company, branch)
    assert db.paths == []
    assert exc.value.status_code == code


@pytest.mark.parametrize('uid', ['owner', 'manager', 'staff', 'legacy'])
def test_member_status_reads_only_membership_and_lifecycle_metadata(uid):
    db = StatusDatabase()
    company = db.data[C]
    branch = company['branches'][B]
    branch['users']['legacy'] = {'role': 'owner'}
    company['lifecycle'] = {'status': 'closing', 'private': 'not part of branch status'}
    branch['lifecycle'] = {'status': 'closing', 'lastActivityAt': 30, 'activityDigest': 'saved',
                           'billingBlocked': True, 'deleteAt': 120}
    before = copy.deepcopy(db.data)
    status = LifecycleService(db, clock=lambda: 50).status(uid, C, B)
    assert status == {'status': 'closing', 'lastActivityAt': 30, 'initializedAt': 50,
                      'activityDigest': 'saved', 'billingBlocked': True, 'deleteAt': 120,
                      'companyClosing': True}
    assert set(db.reads) <= {
        (f'{C}/companyProfile/ownerUids/{uid}', False), (f'{BRANCH}/users/{uid}/role', False),
        (f'{C}/lifecycle/status', False), (f'{BRANCH}/lifecycle', False), (BRANCH, True),
    }
    assert db.data == before


@pytest.mark.parametrize('record', [None, {'status': 'warning_pending', 'lastActivityAt': 15}])
def test_legacy_digest_uses_only_activity_inputs_and_never_initializes_storage(record):
    db = StatusDatabase()
    fields = ('categories', 'inventory', 'logs', 'deletedLogs', 'users', 'kiosks', 'inventoryHistory', 'menuLogs')
    branch = {key: {'item': key} for key in fields}
    branch['manualPaymentQr'] = {'imageData': 'unrelated'}
    if record:
        branch['lifecycle'] = record
    db.data[C]['branches'][B] = branch
    before = copy.deepcopy(db.data)
    status = LifecycleService(db, clock=lambda: 42).status('owner', C, B)
    assert status == {
        'status': 'active', 'initializedAt': 42, 'lastActivityAt': 42, 'companyClosing': False,
        'activityDigest': 'cbed90444fa8ba7e2e219b2936909353f6eaf64d2ff6fc6182023c3dadaeb33b',
        **(record or {}),
    }
    assert set(db.reads) <= {
        (f'{C}/companyProfile/ownerUids/owner', False), (f'{C}/lifecycle/status', False),
        (f'{BRANCH}/lifecycle', False), (BRANCH, True),
    } | {(f'{BRANCH}/{key}', False) for key in fields}
    assert db.data == before


@pytest.mark.parametrize('uid', ['device-one', 'former', 'manager'])
def test_nonmembers_cannot_read_branch_metadata_even_with_other_associations(uid):
    db = StatusDatabase()
    company = db.data[C]
    company['companyProfile']['ownerUids'][uid] = 1  # Not the boolean owner flag.
    company['branches'][B]['users'].pop(uid, None)
    company['branches']['branch-other'] = {'users': {uid: {'role': 'manager'}}}
    with pytest.raises(HTTPException) as exc:
        LifecycleService(db).status(uid, C, B)
    assert exc.value.status_code == 403
    assert set(db.reads) <= {
        (f'{C}/companyProfile/ownerUids/{uid}', False), (f'{BRANCH}/users/{uid}/role', False),
    }


@pytest.mark.parametrize('role', ['revoked', 'device', True, {'name': 'manager'}])
def test_invalid_branch_role_does_not_grant_lifecycle_access(role):
    db = StatusDatabase()
    db.data[C]['branches'][B]['users']['former'] = {'role': role}
    with pytest.raises(HTTPException) as exc:
        LifecycleService(db).status('former', C, B)
    assert exc.value.status_code == 403
    assert (f'{BRANCH}/lifecycle', False) not in db.reads


@pytest.mark.parametrize('uid,removed,expected', [
    ('owner', 'membership', 403), ('staff', 'membership', 403), ('manager', 'membership', 403),
    ('owner', 'branch', 404), ('manager', 'branch', 403),
])
@pytest.mark.parametrize('legacy', [False, True])
def test_loss_of_access_during_status_read_never_returns_state(uid, removed, expected, legacy):
    db = StatusDatabase()
    company = db.data[C]
    branch = company['branches'][B]
    if not legacy:
        branch['lifecycle'] = {'activityDigest': 'saved'}

    def revoke(path):
        if path != (f'{BRANCH}/kiosks' if legacy else f'{BRANCH}/lifecycle'):
            return
        if removed == 'branch':
            company['branches'].pop(B)
        elif uid == 'owner':
            company['companyProfile']['ownerUids'].pop(uid)
        else:
            branch['users'].pop(uid)

    db.after_read = revoke
    with pytest.raises(HTTPException) as exc:
        LifecycleService(db).status(uid, C, B)
    assert exc.value.status_code == expected
