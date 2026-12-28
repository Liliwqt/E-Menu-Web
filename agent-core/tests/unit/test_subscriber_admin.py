import copy
import time

import pytest
from fastapi.testclient import TestClient

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.branch_membership import snapshot_value
from touchorders_core.api.subscriber_admin import SubscriberAdmin

REPORT = '/api/admin/subscribers'
CHANGE = '/api/admin/subscriptions'
C = 'company-coffee'
B = 'branch-counter'
DAY = 86_400_000


def seed(now):
    start = now - 2 * DAY
    company = {'companyProfile': {'companyId': C, 'companyName': 'Coffee Shop', 'ownerUids': {'owner': True}},
               'users': {'owner': {'uid': 'owner', 'companyId': C, 'email': 'private@example.test'}}, 'branches': {}}
    bills = {}
    for branch, status, plan in [(B, 'trialing', 'starter'), ('branch-city', 'active', 'premium'),
                                 ('branch-gate', 'active', 'basic'), ('branch-closed', 'active', 'premium'),
                                 ('branch-old', 'active', 'starter'), ('branch-stopped', 'cancelled', 'basic'),
                                 ('branch-missing', None, None)]:
        scope = {'companyId': C, 'branchId': branch, 'ownerUid': 'owner'}
        company['branches'][branch] = {'branchProfile': {**scope, 'branchName': branch[7:].title()},
                                       'logs': {'order': 'PRIVATE ORDER'}}
        if status:
            bills[branch] = {**scope, 'subscriptionStatus': status, 'plan': plan, 'periodStartAt': start,
                             'trialStartedAt': start, 'periodEndAt': now + 12 * DAY}
    bills['branch-old']['periodEndAt'] = now - DAY
    company['branches']['branch-closed']['lifecycle'] = {'status': 'closing'}
    company['branches']['branch-stopped']['lifecycle'] = {'billingBlocked': True}
    return {C: company, 'billingEntitlements': {C: bills}, 'aiUsage': {C: {B: {str(start): {
        'count': 3, 'requests': {'secret': 'PRIVATE PROMPT'}}}}},
        'lifecycleAudit': {C: {B: {'cancel': {'at': now - DAY, 'actorUid': 'owner',
                                             'action': 'subscription_cancelled', 'extra': 'PRIVATE'}}}}}


class DB:
    def __init__(self, data):
        self.data = data
        self.reads = []

    def reference(self, path):
        class Reference:
            def get(_, shallow=False):
                self.reads.append((path, shallow))
                value = snapshot_value(self.data, path) if path != '/' else self.data
                return dict.fromkeys(value, True) if shallow and value else copy.deepcopy(value)

            def transaction(_, change):
                assert path == '/'
                self.data = change(copy.deepcopy(self.data))
                return self.data
        return Reference()


def client(db, operator='admin', rate='0.125'):
    now = int(time.time())
    verifier = FakeIdentityVerifier({
        'admin': VerifiedIdentity('admin', 'same@example.test', now),
        'owner': VerifiedIdentity('owner', 'same@example.test', now),
        'old': VerifiedIdentity('admin', auth_time=now - 301),
        'future': VerifiedIdentity('admin', auth_time=now + 90),
        'missing': VerifiedIdentity('admin'),
    })
    return TestClient(create_app(identity_verifier=verifier, subscriber_admin=SubscriberAdmin(db, operator, rate)))


def headers(token='admin'):
    return {'Authorization': f'Bearer {token}'} if token else {}


def extension(revision):
    return {'companyId': C, 'branchId': B, 'action': 'extendTrial', 'days': 7, 'reason': 'Private reason',
            'revision': revision, 'confirmed': True}


@pytest.mark.parametrize(('uid', 'token', 'status'), [
    ('admin', '', 401), ('admin', 'invalid', 401), ('admin', 'owner', 403), ('Admin', 'admin', 403),
    ('', 'admin', 403), ('*', 'owner', 403), ('admin,owner', 'admin', 403),
    ('admin', 'missing', 401), ('admin', 'old', 401), ('admin', 'future', 401),
])
def test_forbidden_before_read_or_write(uid, token, status):
    db = DB({})
    with client(db, uid) as api:
        for result in [api.get(REPORT, headers=headers(token)),
                       api.post(CHANGE, headers=headers(token), json=extension('a' * 64))]:
            assert result.status_code == status
            assert result.headers['cache-control'] == 'no-store'
    assert not db.reads and db.data == {}


def test_private_projection_and_one_review_one_change():
    now = int(time.time() * 1000)
    db = DB(seed(now))
    with client(db) as api:
        response = api.get(REPORT, headers=headers())
        assert response.status_code == 200 and response.headers['cache-control'] == 'no-store'
        assert 'PRIVATE' not in response.text and '@' not in response.text
        data = response.json()
        assert data['companyCount'] == 1 and data['mrrPhp'] == 2500
        rows = {r['branchId']: r for r in data['rows']}
        assert {k: r['status'] for k, r in rows.items()} == {
            B: 'trialing', 'branch-city': 'active', 'branch-closed': 'blocked', 'branch-gate': 'active',
            'branch-missing': 'missing', 'branch-old': 'expired', 'branch-stopped': 'cancelled'}
        assert rows[B]['aiUsed'] == 3 and rows[B]['aiLimit'] == 300 and rows[B]['aiCostPhp'] == .38
        assert rows['branch-city']['aiUsed'] == 0 and rows['branch-stopped']['canPay']
        assert rows[B]['canExtend'] and not rows['branch-closed']['canPay']
        assert ('/', True) in db.reads and (f'{C}/branches', True) in db.reads
        assert all(path.endswith('/count') for path, _ in db.reads if path.startswith('aiUsage'))
        assert not any('/logs' in path or 'subscriptionPayments' in path for path, _ in db.reads)
        body = extension(rows[B]['revision'])
        rejected = api.post(CHANGE, headers=headers(), json={**body, 'evidence': 'PRIVATE'})
        assert rejected.status_code == 422 and 'PRIVATE' not in rejected.text
        assert api.post(CHANGE, headers=headers(), json=body).status_code == 200
        assert api.post(CHANGE, headers=headers(), json=body).status_code == 409
        report = api.get(REPORT, headers=headers())
        assert 'reasonHash' not in report.text and body['reason'] not in report.text
        event = report.json()['activity'][0]
        assert event['actorUid'] == 'admin' and event['periodEndAt'] == rows[B]['periodEndAt'] + 7 * DAY


def test_malformed_rows_are_isolated_and_unpriced_counts_remain_unpriced():
    db = DB(seed(int(time.time() * 1000)))
    db.data[C]['branches']['branch-gate']['lifecycle'] = ['bad']
    db.data[C]['branches']['branch-city']['branchProfile']['timezone'] = 'Not/Real'
    db.data['billingEntitlements'][C]['branch-old']['plan'] = {'bad': 'entry'}
    audit = db.data['lifecycleAudit'][C][B]
    audit['cancel'].update(periodEndAt=10 ** 30, plan={'private': 'data'}, days=True)
    audit['invalid'] = {**audit['cancel'], 'at': 10 ** 30}
    for rate in ['', '-1', 'NaN', 'Infinity', 'oops']:
        report = SubscriberAdmin(db, 'admin', rate).report()
        assert report['mrrPhp'] == 0
        assert report['activity'] == [{'companyId': C, 'branchId': B, 'at': audit['cancel']['at'],
                                       'action': 'subscription_cancelled', 'actorUid': 'owner'}]
        rows = {r['branchId']: r for r in report['rows']}
        assert rows[B]['aiCostPhp'] is None and rows[B]['aiUsed'] == 3
        for branch in ('branch-gate', 'branch-old', 'branch-city'):
            assert rows[branch]['status'] == 'blocked' and not rows[branch]['canPay']
