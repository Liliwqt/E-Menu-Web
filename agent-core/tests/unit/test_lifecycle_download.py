"""Private export downloads must not disclose another owner's or deleted records."""
import pytest
from fastapi import HTTPException

from test_lifecycle import B, C, Database, Objects, Reference
from touchorders_core.api.lifecycle import LifecycleService


EXPORT = '12345678-1234-1234-1234-123456789abc'
RECORD = f'lifecycleExports/{EXPORT}'
OWNER = f'{C}/companyProfile/ownerUids/owner'
BRANCHES = f'{C}/branches'


class DownloadReference(Reference):
    def get(self, *, shallow=False):
        self.db.reads.append(('/'.join(self.parts), shallow))
        return super().get(shallow=shallow)


class DownloadDatabase(Database):
    def __init__(self):
        super().__init__()
        self.reads = []
        self.data[C]['branches']['branch-other'] = {'name': 'Other'}
        self.data['lifecycleExports'] = {EXPORT: {
            'uid': 'owner', 'companyId': C, 'expiresAt': 200,
            'branchId': '', 'branchIds': [B, 'branch-other'],
        }}

    def reference(self, path):
        return DownloadReference(self, path)


class PrivateObjects(Objects):
    def __init__(self):
        super().__init__()
        self.reads = []
        self.data[f'exports/{EXPORT}'] = b'private ZIP'
        self.after_read = None

    def get(self, key):
        self.reads.append(key)
        content = super().get(key)
        if self.after_read:
            self.after_read()
        return content


@pytest.fixture
def api():
    return LifecycleService(DownloadDatabase(), clock=lambda: 100, storage=PrivateObjects())


@pytest.mark.parametrize('scope', [
    {'branchId': '', 'branchIds': [B, 'branch-other']},
    {'branchId': B, 'branchIds': [B]},
    {'branchId': B},  # Legacy single-branch metadata.
])
def test_owner_download_reads_only_metadata_owner_and_branch_keys(api, scope):
    api.db.data['lifecycleExports'][EXPORT] = {'uid': 'owner', 'companyId': C, 'expiresAt': 200, **scope}
    assert api.download('owner', EXPORT) == b'private ZIP'
    assert api.storage.reads == [f'exports/{EXPORT}']
    assert set(api.db.reads) == {(RECORD, False), (OWNER, False), (BRANCHES, True)}


@pytest.mark.parametrize('uid', ['owner/', 'owner?', 'a.b', 'x%2fy', '', None, 'x' * 129])
def test_invalid_identity_rejected_before_accessing_exports(api, uid):
    with pytest.raises(HTTPException) as error:
        api.download(uid, EXPORT)
    assert error.value.status_code == 403
    assert not api.db.reads and not api.storage.reads


@pytest.mark.parametrize('company', [None, {}, B, 'company-a/b', 'company-a?', 'company-a%2fb', 'company-' + 'x' * 113])
def test_invalid_company_never_used_as_a_path(api, company):
    api.db.data['lifecycleExports'][EXPORT]['companyId'] = company
    with pytest.raises(HTTPException) as error:
        api.download('owner', EXPORT)
    assert error.value.status_code == 404
    assert api.db.reads == [(RECORD, False)]
    assert not api.storage.reads


@pytest.mark.parametrize('flag', [False, None, 1, 'true', {'owner': True}])
def test_only_exact_owner_flag_authorizes_download(api, flag):
    api.db.data[C]['companyProfile']['ownerUids']['owner'] = flag
    with pytest.raises(HTTPException) as error:
        api.download('owner', EXPORT)
    assert error.value.status_code == 403
    assert (BRANCHES, True) not in api.db.reads and not api.storage.reads


@pytest.mark.parametrize('export_id', ['', None, '---', 'a' * 200, EXPORT + '/', EXPORT + '?', EXPORT + '\n'])
def test_invalid_export_id_never_opens_export_collection(api, export_id):
    with pytest.raises(HTTPException) as error:
        api.download('owner', export_id)
    assert error.value.status_code == 400
    assert not api.db.reads and not api.storage.reads


@pytest.mark.parametrize('changes', [
    {'uid': 'other'}, {'expiresAt': 100}, {'expiresAt': '200'}, {'expiresAt': None},
    {'expiresAt': float('nan')}, {'expiresAt': float('inf')}, {'revokedAt': 90},
    {'branchIds': []}, {'branchIds': None}, {'branchIds': B}, {'branchIds': {B: True}},
    {'branchIds': [None]}, {'branchIds': [B, '']}, {'branchIds': [{}]}, {'branchIds': [B, B]},
    {'branchId': B, 'branchIds': []}, {'branchId': B, 'branchIds': ['branch-other']},
    {'branchId': None}, {'branchIds': ['branch-with/slash']},
])
def test_invalid_metadata_denied_before_reading_company_or_zip(api, changes):
    api.db.data['lifecycleExports'][EXPORT].update(changes)
    with pytest.raises(HTTPException) as error:
        api.download('owner', EXPORT)
    assert error.value.status_code == 404
    assert api.db.reads == [(RECORD, False)]
    assert not api.storage.reads


@pytest.mark.parametrize('record', [None, ['malformed'], {'uid': 'owner', 'companyId': C, 'expiresAt': 200}])
def test_no_download_without_valid_branch_metadata(api, record):
    api.db.data['lifecycleExports'][EXPORT] = record
    with pytest.raises(HTTPException) as error:
        api.download('owner', EXPORT)
    assert error.value.status_code == 404
    assert not api.storage.reads


@pytest.mark.parametrize('branches', [None, [B, 'branch-other'], {B: {'name': 'only remaining'}}])
def test_every_exported_branch_must_still_exist(api, branches):
    api.db.data[C]['branches'] = branches
    with pytest.raises(HTTPException) as error:
        api.download('owner', EXPORT)
    assert error.value.status_code == 404
    assert not api.storage.reads


@pytest.mark.parametrize('change,code', [
    ('revoked', 404), ('removed', 404), ('owner', 403), ('branch', 404),
    ('expired', 404), ('reassigned', 404), ('narrowed', 404), ('extended', 404),
])
def test_changes_during_object_fetch_withhold_private_bytes(api, change, code):
    def change_during_download():
        exports = api.db.data['lifecycleExports']
        if change == 'owner':
            api.db.data[C]['companyProfile']['ownerUids']['owner'] = False
        elif change == 'branch':
            api.db.data[C]['branches'].pop('branch-other')
        elif change == 'expired':
            api.clock = lambda: 200
        elif change == 'removed':
            exports.pop(EXPORT)
        else:
            exports[EXPORT].update({
                'revoked': {'revokedAt': 100}, 'reassigned': {'uid': 'other'},
                'narrowed': {'branchIds': [B]}, 'extended': {'expiresAt': 300},
            }[change])

    api.storage.after_read = change_during_download
    with pytest.raises(HTTPException) as error:
        api.download('owner', EXPORT)
    assert error.value.status_code == code
    assert api.storage.reads == [f'exports/{EXPORT}']
