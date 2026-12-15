"""Offline checks for the private operator CLI: no credentials, storage or Firebase calls."""
import json
import sys

import pytest
from cryptography.fernet import Fernet, InvalidToken
from firebase_admin import db
from scripts import lifecycle_operator as cli
from test_lifecycle import Database, Objects, Reference


@pytest.fixture
def operator(monkeypatch):
    local = Database()
    objects = Objects()
    objects.put('backups/fixture.json.enc', b'{"restored":true}')
    monkeypatch.setattr(cli, 'FirebaseIdentityVerifier', lambda _: None)
    monkeypatch.setattr(db, 'reference', local.reference)
    monkeypatch.setattr(cli, 'configured_adapters', lambda _: (None, objects, None))
    monkeypatch.setattr(cli, 'utc_ms', lambda: 1800000000000)
    return local


@pytest.mark.parametrize('marker', [None, False, True, 0, -1, 'pending', {}, 1800000000001])
def test_invalid_rehearsal_never_reaches_backup_or_cleanup(operator, monkeypatch, marker):
    operator.data['lifecycleReleaseGate'] = {'restoreVerifiedAt': marker}
    monkeypatch.setenv('TOUCH_LIFECYCLE_DELETION_ENABLED', 'true')
    monkeypatch.setattr(sys, 'argv', ['operator', 'run', '--operator', 'fixture', '--apply', '--allow-delete'])
    monkeypatch.setattr(Objects, 'backup', lambda *_: pytest.fail('Reached backup'), raising=False)
    with pytest.raises(SystemExit) as rejected:
        cli.main()
    assert rejected.value.code == 2


def test_valid_rehearsal_still_requires_backup_before_cleanup(operator, monkeypatch):
    operator.data['lifecycleReleaseGate'] = {'restoreVerifiedAt': 1799999999999}
    monkeypatch.setenv('TOUCH_LIFECYCLE_DELETION_ENABLED', 'true')
    monkeypatch.setattr(sys, 'argv', ['operator', 'run', '--operator', 'fixture', '--apply', '--allow-delete'])

    def unavailable(*_):
        raise RuntimeError('Fixture backup unavailable')

    monkeypatch.setattr(Objects, 'backup', unavailable, raising=False)
    monkeypatch.setattr(cli.LifecycleService, 'run', lambda *a, **kw: pytest.fail('Reached cleanup'))
    with pytest.raises(RuntimeError, match='Fixture backup unavailable'):
        cli.main()


def restore(monkeypatch):
    monkeypatch.setattr(sys, 'argv', ['operator', 'restore', '--operator', 'fixture', '--apply',
                                     '--object', 'backups/fixture.json.enc'])
    cli.main()


def test_maintenance_revoked_during_restore_retry_stops_commit(operator, monkeypatch):
    operator.data['lifecycleMaintenance'] = {'enabled': True}

    def retry(ref, callback):
        callback(ref.get())  # First attempt loses a concurrent update.
        operator.data['lifecycleMaintenance']['enabled'] = False
        ref.set(callback(ref.get()))

    monkeypatch.setattr(Reference, 'transaction', retry)
    with pytest.raises(SystemExit) as rejected:
        restore(monkeypatch)
    assert rejected.value.code == 2
    assert 'restored' not in operator.data
    assert operator.data['lifecycleMaintenance']['enabled'] is False


def test_maintenance_active_allows_fixture_restore(operator, monkeypatch):
    operator.data['lifecycleMaintenance'] = {'enabled': True}
    restore(monkeypatch)
    assert operator.data['restored'] is True
    assert operator.data['lifecycleMaintenance']['enabled'] is True


def test_encrypted_operator_rehearsal_between_isolated_databases(monkeypatch, capsys):
    from test_lifecycle import B, C
    from test_lifecycle_storage import Bucket
    from touchorders_core.api.lifecycle import purge_branch
    from touchorders_core.api.lifecycle_storage import PrivateLifecycleStorage

    source, target = Database(), Database()
    source.data['company-retained'] = {'branches': {'branch-one': {'name': 'Synthetic branch'}}}
    source.data['lifecycleExports'] = {'obsolete': {'status': 'ready'}}
    source.data['lifecycleReleaseGate'] = {'restoreVerifiedAt': 1600000000000}
    source.data['paymentMerchantConnections'] = {'company-retained': {'generation': 1}}
    purge_branch(target.data, C, B, cli.utc_ms(), 'fixture')
    target.data['paymentMerchantConnections'] = {'company-retained': {'generation': 2}}
    bucket, key = Bucket(), Fernet.generate_key()
    monkeypatch.setattr(cli, 'FirebaseIdentityVerifier', lambda _: None)

    def invoke(database, action, *args, encryption_key=key):
        store = PrivateLifecycleStorage(bucket, encryption_key)
        monkeypatch.setattr(db, 'reference', database.reference)
        monkeypatch.setattr(cli, 'configured_adapters', lambda _: (None, store, None))
        monkeypatch.setattr(sys, 'argv', ['operator', action, '--operator', 'fixture', *args])
        cli.main()
        return capsys.readouterr().out.strip()

    original = source.reference('/').get()
    name = invoke(source, 'backup', '--apply')
    assert name.startswith('backups/') and b'Synthetic branch' not in bucket.data[name]
    before = target.reference('/').get()
    preview = invoke(target, 'restore-preview', '--object', name)
    assert json.loads(preview) == {'businessIds': ['company-retained'], 'maintenanceRequired': True,
                                   'tombstoneBusinesses': 1}
    assert target.reference('/').get() == before
    invoke(target, 'maintenance-on', '--apply')
    maintenance = target.reference('/').get()
    with pytest.raises(InvalidToken):
        invoke(target, 'restore', '--object', name, '--apply', encryption_key=Fernet.generate_key())
    assert target.reference('/').get() == maintenance
    invoke(target, 'restore', '--object', name, '--apply')
    result = target.reference('/').get()
    assert result['company-retained']['branches']['branch-one']['name'] == 'Synthetic branch'
    assert C not in result and B in result['deletionTombstones'][C]
    assert 'owner' not in result.get('accounts', {}) and 'device-one' not in result.get('kioskEnrollments', {})
    assert result['paymentMerchantConnections']['company-retained']['generation'] == 2
    assert not {'lifecycleExports', 'lifecycleReleaseGate'}.intersection(result)
    assert result['lifecycleMaintenance']['enabled'] is True
    assert source.reference('/').get() == original
