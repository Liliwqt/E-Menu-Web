"""Payment race and reconciliation regressions; no real provider requests."""
import copy
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import HTTPException

from tests.unit.test_payments import COMPANY, BRANCH, UID, OWNER, branch, request, service, stock


def test_cancellation_keeps_stock_reserved_while_provider_can_accept_payment():
    db, gateway, payments = service()
    body = request()
    payments.start_checkout(uid=UID, body=body)
    result = payments.cancel_checkout(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert result['status'] == 'cancel_requested'
    assert result['qrImage'] is None and stock(db) == 1
    gateway.state = 'succeeded'
    assert payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH,
                                    order_id=str(body.orderId))['status'] == 'paid'


def test_local_expiry_does_not_release_provider_processing_payment():
    db, gateway, payments = service()
    body = request()
    payments.start_checkout(uid=UID, body=body)
    branch(db)['paymentReservations'][str(body.orderId)]['expiresAt'] = 0
    gateway.state = 'processing'
    result = payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert result['status'] == 'processing' and stock(db) == 1


def test_wrong_amount_is_never_confirmed_as_paid():
    db, gateway, payments = service()
    body = request()
    payments.start_checkout(uid=UID, body=body)
    gateway.state = 'succeeded'
    original = gateway.retrieve_intent
    def wrong_amount(**kwargs):
        payload = original(**kwargs)
        payload['data']['attributes']['amount'] = 1
        return payload
    gateway.retrieve_intent = wrong_amount
    with pytest.raises(HTTPException):
        payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert branch(db)['logs'] == {} and stock(db) == 1


def test_uncertain_creation_preserves_reservation_for_same_attempt_recovery():
    db, gateway, payments = service()
    body = request()
    gateway.raise_on_create = True
    result = payments.start_checkout(uid=UID, body=body)
    assert result['status'] == 'creating' and stock(db) == 1
    assert branch(db)['paymentReservations'][str(body.orderId)]['attempt'] == 1


def test_duplicate_creation_uses_one_operation_lease():
    db, gateway, payments = service()
    body = request()
    entered, release = threading.Event(), threading.Event()
    original = gateway.create_qr_checkout
    def blocked(**kwargs):
        entered.set()
        assert release.wait(5)
        return original(**kwargs)
    gateway.create_qr_checkout = blocked
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(payments.start_checkout, uid=UID, body=body)
        assert entered.wait(5)
        second = payments.start_checkout(uid=UID, body=body)
        release.set()
        assert first.result()['status'] == 'awaiting_payment'
    assert second['status'] == 'creating' and gateway.creates == 1 and stock(db) == 1


def test_existing_foreign_order_claim_cannot_be_overwritten():
    db, gateway, payments = service()
    body = request()
    db.data['paymentReservationIndex'] = {str(body.orderId): {
        'companyId': 'company-other', 'branchId': 'branch-other', 'accountId': 'org_other', 'mode': 'live'}}
    before = copy.deepcopy(db.data)
    with pytest.raises(HTTPException) as exc:
        payments.start_checkout(uid=UID, body=body)
    assert exc.value.status_code == 409 and db.data == before and gateway.creates == 0


@pytest.mark.parametrize('field,value', [('currency', 'USD'), ('livemode', False), ('amount', True)])
def test_provider_money_and_mode_must_match(field, value):
    db, gateway, payments = service(); body = request()
    payments.start_checkout(uid=UID, body=body); gateway.state = 'succeeded'
    original = gateway.retrieve_intent
    def changed(**kwargs):
        payload = original(**kwargs); payload['data']['attributes'][field] = value; return payload
    gateway.retrieve_intent = changed
    with pytest.raises(HTTPException):
        payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert stock(db) == 1 and branch(db)['logs'] == {}


def test_cancellation_before_delayed_creation_prevents_a_payable_qr():
    db, gateway, payments = service(); body = request()
    result = payments.cancel_checkout(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert result['status'] == 'cancelled'
    with pytest.raises(HTTPException): payments.start_checkout(uid=UID, body=body)
    assert gateway.creates == 0 and stock(db) == 2


def test_cancel_unattached_uncertain_creation_releases_stock_safely():
    db, gateway, payments = service(); body = request(); gateway.raise_on_create = True
    payments.start_checkout(uid=UID, body=body)
    result = payments.cancel_checkout(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert result['status'] == 'cancelled' and stock(db) == 2


def test_confirmation_remains_available_after_subscription_expires():
    db, gateway, payments = service(); body = request(); payments.start_checkout(uid=UID, body=body)
    db.data['billingEntitlements'][COMPANY][BRANCH]['periodEndAt'] = 0
    branch(db)['lifecycle'] = {'status': 'closing'}
    gateway.state = 'succeeded'
    assert payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))['status'] == 'paid'
    assert stock(db) == 1
    assert branch(db)['lifecycle']['status'] == 'closing'


def test_counter_cannot_bypass_a_pending_qr_for_the_same_order():
    from touchorders_core.api.routes.orders import OrderRequest
    db, gateway, payments = service(); body = request(); payments.start_checkout(uid=UID, body=body)
    counter = OrderRequest(**body.model_dump(), paymentMethod='COUNTER')
    with pytest.raises(HTTPException): payments.orders.submit(uid=UID, body=counter)
    assert stock(db) == 1 and branch(db)['logs'] == {}


def test_late_failed_event_cannot_release_a_new_attempt():
    import hashlib, hmac, json, time
    db, gateway, payments = service(); body = request(); order_id = str(body.orderId)
    payments.start_checkout(uid=UID, body=body)
    old_index = copy.deepcopy(db.data['paymentIntentIndex']['pi_test'])
    gateway.state = 'awaiting_payment_method'
    branch(db)['paymentReservations'][order_id]['expiresAt'] = 1
    payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=order_id)
    gateway.state = 'awaiting_next_action'
    payments.start_checkout(uid=UID, body=body)
    db.data['paymentIntentIndex']['pi_test'] = old_index
    connection = db.data['paymentMerchantConnections'][COMPANY]; connection['connectionId'] = 'opaque-hook'
    db.data['paymentConnectionIndex'] = {'opaque-hook': {'companyId': COMPANY, 'accountId': 'org_child', 'mode': 'live'}}
    raw = json.dumps({'data': {'id': 'evt_old', 'attributes': {'type': 'payment.failed', 'livemode': True,
        'data': {'id': 'pay_old', 'attributes': {'payment_intent_id': 'pi_test', 'private': 'DO_NOT_STORE'}}}}}).encode()
    stamp = str(int(time.time()))
    sig = hmac.new(connection['webhookSecret'].encode(), stamp.encode()+b'.'+raw, hashlib.sha256).hexdigest()
    payments.handle_webhook(connection_id='opaque-hook', raw_body=raw, signature=f't={stamp},li={sig}')
    assert stock(db) == 1 and branch(db)['paymentReservations'][order_id]['attempt'] == 2
    assert branch(db)['paymentReservations'][order_id]['status'] == 'awaiting_payment'
    assert 'DO_NOT_STORE' not in json.dumps(db.data)


def test_one_provider_failure_does_not_stop_other_reconciliation():
    db, gateway, payments = service(); first, second = request(), request()
    payments.start_checkout(uid=UID, body=first); payments.start_checkout(uid=UID, body=second)
    gateway.state = 'succeeded'; original = gateway.retrieve_intent
    def one_failure(**kwargs):
        if kwargs['intent_id'] == 'pi_test': raise RuntimeError('unavailable')
        return original(**kwargs)
    gateway.retrieve_intent = one_failure
    assert payments.sweep_expired() == 1
    assert str(second.orderId) in branch(db)['logs'] and str(first.orderId) not in branch(db)['logs']
    assert stock(db) == 0


def test_creation_never_replays_after_provider_idempotency_window():
    db, gateway, payments = service(); body = request(); gateway.raise_on_create = True
    payments.start_checkout(uid=UID, body=body)
    claim = db.data['paymentReservationIndex'][str(body.orderId)]
    now = claim['createdAt'] + 23*60*60*1000 + 1
    payments._clock = lambda: now
    db.data['billingEntitlements'][COMPANY][BRANCH]['periodEndAt'] = now + 60_000
    claim['nextAttemptAt'] = 0
    assert payments.start_checkout(uid=UID, body=body)['status'] == 'creating'
    assert gateway.creates == 1
    assert db.data['paymentReservationIndex'][str(body.orderId)]['reconciliationRequired']
    assert stock(db) == 1


def paid_order():
    db, gateway, payments = service(); body = request(); payments.start_checkout(uid=UID, body=body)
    gateway.state = 'succeeded'
    payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    return db, gateway, payments, str(body.orderId)


def test_concurrent_refunds_preserve_order_edits_and_submit_once():
    db, gateway, payments, order_id = paid_order()
    entered, release = threading.Event(), threading.Event(); original = gateway.create_refund
    def blocked(**kwargs):
        entered.set(); assert release.wait(5); return original(**kwargs)
    gateway.create_refund = blocked
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(payments.refund_order, uid=OWNER, company=COMPANY, branch=BRANCH,
                            order_id=order_id, reason='requested_by_customer')
        assert entered.wait(5)
        second = payments.refund_order(uid=OWNER, company=COMPANY, branch=BRANCH, order_id=order_id, reason='duplicate')
        branch(db)['logs'][order_id]['staffNote'] = 'Preserve concurrent work'
        release.set(); assert first.result()['status'] == 'succeeded'
    assert gateway.refund_calls == 1 and second['status'] == 'submitting'
    assert branch(db)['logs'][order_id]['staffNote'] == 'Preserve concurrent work'
    assert 'accountId' not in second and 'leaseToken' not in second


def test_lost_refund_response_reuses_original_reason_and_idempotency_key():
    db, gateway, payments, order_id = paid_order(); original = gateway.create_refund; calls = []
    def lost(**kwargs):
        calls.append(kwargs); result = original(**kwargs)
        if len(calls) == 1: raise RuntimeError('response lost')
        return result
    gateway.create_refund = lost
    first = payments.refund_order(uid=OWNER, company=COMPANY, branch=BRANCH, order_id=order_id, reason='duplicate')
    assert first['status'] == 'pending'
    second = payments.refund_order(uid=OWNER, company=COMPANY, branch=BRANCH, order_id=order_id, reason='others')
    assert second['status'] == 'succeeded' and calls[0] == calls[1] and calls[1]['reason'] == 'duplicate'


def test_pending_refund_reconciles_without_another_create():
    db, gateway, payments, order_id = paid_order(); gateway.refund_state = 'pending'
    assert payments.refund_order(uid=OWNER, company=COMPANY, branch=BRANCH, order_id=order_id, reason='duplicate')['status'] == 'pending'
    gateway.refunds[0]['attributes']['status'] = 'succeeded'
    db.data['paymentRefunds'][COMPANY][BRANCH][order_id]['nextAttemptAt'] = 0
    assert payments.sweep_refunds() == 1
    assert gateway.refund_calls == 1 and branch(db)['logs'][order_id]['paymentStatus'] == 'REFUNDED'


def test_malformed_signature_is_rejected_without_exception():
    from touchorders_core.api.payments import verify_paymongo_signature
    for signature in ('t=1,t=1,li='+'a'*64, 't='+'1'*1000+',li=x', 't=1,li=é', 'bad'):
        assert not verify_paymongo_signature(b'{"data":{"attributes":{"livemode":true}}}', signature, 'secret')


def test_attached_intent_is_not_reattached_during_expiry_verification():
    db, gateway, payments = service(); body = request()
    payments.start_checkout(uid=UID, body=body)
    gateway.state = 'awaiting_payment_method'
    assert payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))['status'] == 'processing'
    db.data['paymentReservationIndex'][str(body.orderId)]['nextAttemptAt'] = 0
    assert payments.sweep_expired() == 0 and gateway.creates == 1 and stock(db) == 1


def test_verified_order_counts_as_activity_during_inactivity_grace():
    db, gateway, payments = service(); body = request()
    branch(db)['lifecycle'] = {'status': 'grace', 'lastActivityAt': 1, 'deleteAt': 1}
    payments.start_checkout(uid=UID, body=body); gateway.state = 'succeeded'
    payments.checkout_status(uid=UID, company=COMPANY, branch=BRANCH, order_id=str(body.orderId))
    assert branch(db)['lifecycle']['status'] == 'active'
    assert branch(db)['lifecycle']['lastActivityAt'] > 1 and 'deleteAt' not in branch(db)['lifecycle']


@pytest.mark.parametrize('origin', ['http://api.paymongo.com/v1', 'https://example.com/v1',
                                   'https://api.paymongo.com.example.com/v1', 'https://api.paymongo.com/v1?leak=1'])
def test_payment_credentials_cannot_be_sent_to_another_origin(origin):
    from touchorders_core.api.payments import PayMongoClient
    with pytest.raises(ValueError): PayMongoClient('sk_test_fixture', origin)


def test_refund_endpoint_requires_recent_owner_auth_and_never_caches_private_response():
    import time
    from fastapi.testclient import TestClient
    from touchorders_core.api.app import create_app
    from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
    db, gateway, payments, order_id = paid_order()
    verifier = FakeIdentityVerifier({'old': VerifiedIdentity(OWNER, auth_time=1),
        'owner': VerifiedIdentity(OWNER, auth_time=int(time.time())),
        'device': VerifiedIdentity(UID, auth_time=int(time.time()))})
    client = TestClient(create_app(identity_verifier=verifier, payment_service=payments))
    body = {'companyId': COMPANY, 'branchId': BRANCH, 'orderId': order_id, 'reason': 'duplicate'}
    assert client.post('/api/payments/refunds', json=body, headers={'Authorization': 'Bearer old'}).status_code == 401
    assert client.post('/api/payments/refunds', json=body, headers={'Authorization': 'Bearer device'}).status_code == 403
    assert gateway.refund_calls == 0
    response = client.post('/api/payments/refunds', json=body, headers={'Authorization': 'Bearer owner'})
    assert response.status_code == 200 and response.headers['cache-control'] == 'no-store'
    assert response.json()['status'] == 'succeeded' and 'accountId' not in response.json()
