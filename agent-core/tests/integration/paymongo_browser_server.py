"""Emulator-only API for the real portal; provider boundary is simulated."""
import os
import time
import firebase_admin
from firebase_admin import db
from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.payments import FirebasePaymentService
from tests.unit.test_merchant_onboarding import Provider, SECRET
from tests.unit.test_payments import OWNER

if os.environ.get('FIREBASE_DATABASE_EMULATOR_HOST') != '127.0.0.1:9000':
    raise RuntimeError('Only the local demo emulator may run this fixture')
if not firebase_admin._apps:
    firebase_admin.initialize_app(options={'projectId':'demo-menu-kiosk','databaseURL':'https://demo-menu-kiosk.firebaseio.com'})
class BrowserProvider(Provider):
    refund_status = 'failed'
    refund_calls = 0
    refunds = []
    order_id = '11111111-1111-4111-8111-111111111111'

    def _request(self, method, path, **kwargs):
        if path == '/payment_intents/pi_browser_refund':
            return {'data': {'id': 'pi_browser_refund', 'attributes': {
                'amount': 11000, 'currency': 'PHP', 'livemode': True, 'status': 'succeeded',
                'metadata': {'company_id': 'company-checkout', 'branch_id': 'branch-checkout', 'order_id': self.order_id, 'attempt': '1'},
                'payments': [{'id': 'pay_browser_refund', 'attributes': {'amount': 11000, 'currency': 'PHP',
                    'livemode': True, 'status': 'paid', 'payment_intent_id': 'pi_browser_refund', 'refunds': self.refunds}}]}}}
        if path == '/refunds':
            self.refund_calls += 1
            record = {'id': 'ref_browser_fixture', 'attributes': {'amount': 11000, 'currency': 'PHP',
                'livemode': True, 'payment_id': 'pay_browser_refund', 'status': self.refund_status}}
            self.refunds = [record]
            return {'data': record}
        return super()._request(method, path, **kwargs)


gateway = BrowserProvider()
payments = FirebasePaymentService(db, FirebaseOrderService(db), gateway, onboarding_enabled=True,
    webhook_origin='https://backend.example.test', parent_account_id='org_parent', onboarding_webhook_secret=SECRET)
verifier = FakeIdentityVerifier({
    'owner':VerifiedIdentity(OWNER,auth_time=int(time.time())),
    'manager':VerifiedIdentity('manager',auth_time=int(time.time())),
    'staff':VerifiedIdentity('staff',auth_time=int(time.time())),
})
app = create_app(identity_verifier=verifier,payment_service=payments)

@app.post('/_fixture/{action}')
def fixture(action: str):
    if action == 'reset':
        gateway.invites.clear(); gateway.hooks.clear(); gateway.calls.clear(); gateway.allowed=True
        gateway.refund_calls = 0; gateway.refunds = []; payments.linked_accounts_enabled = False
        verifier._valid['owner'] = VerifiedIdentity(OWNER, auth_time=int(time.time()))
    elif action == 'accept':
        gateway.invites[-1].update(status='accepted',child_account_id='org_child')
    elif action == 'decline': gateway.invites[-1]['status']='declined'
    elif action == 'unavailable': gateway.allowed=False
    elif action == 'available': gateway.allowed=True
    elif action == 'refund-ready':
        payments.linked_accounts_enabled = True
        gateway.refunds = []
        company, branch, order_id = 'company-checkout', 'branch-checkout', gateway.order_id
        db.reference(f'billingEntitlements/{company}/{branch}').set({'plan':'basic','subscriptionStatus':'active','periodEndAt':int(time.time()*1000)+600_000})
        db.reference(f'{company}/branches/{branch}/logs/{order_id}').set({'orderId':order_id,'orderNumber':'11111111','total':110,
            'paymentMethod':'QRPH','paymentStatus':'PAID_CONFIRMED','providerPaymentId':'pay_browser_refund','providerIntentId':'pi_browser_refund'})
        db.reference(f'{company}/branches/{branch}/paymentReservations/{order_id}').set({'orderId':order_id,'amountCentavos':11000,
            'providerIntentId':'pi_browser_refund','attempt':1,'status':'paid'})
        db.reference(f'paymentReservationIndex/{order_id}').set({'version':2,'companyId':company,'branchId':branch,'accountId':'org_child','mode':'live'})
    elif action == 'refund-cleanup':
        payments.linked_accounts_enabled = False
        company, branch, order_id = 'company-checkout', 'branch-checkout', gateway.order_id
        for path in (f'{company}/branches/{branch}/logs/{order_id}', f'{company}/branches/{branch}/paymentReservations/{order_id}',
                     f'paymentReservationIndex/{order_id}', f'paymentRefunds/{company}/{branch}/{order_id}', f'billingEntitlements/{company}/{branch}'):
            db.reference(path).delete()
    else: return {'error':'unknown fixture action'}
    return {'ok':True,'invites':len(gateway.invites),'hooks':len(gateway.hooks)}

@app.get('/_fixture/counts')
def counts(): return {'invites':len(gateway.invites),'hooks':len(gateway.hooks),'refunds':gateway.refund_calls}
