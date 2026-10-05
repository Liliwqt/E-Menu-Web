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
gateway = Provider()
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
        verifier._valid['owner'] = VerifiedIdentity(OWNER, auth_time=int(time.time()))
    elif action == 'accept':
        gateway.invites[-1].update(status='accepted',child_account_id='org_child')
    elif action == 'decline': gateway.invites[-1]['status']='declined'
    elif action == 'unavailable': gateway.allowed=False
    elif action == 'available': gateway.allowed=True
    else: return {'error':'unknown fixture action'}
    return {'ok':True,'invites':len(gateway.invites),'hooks':len(gateway.hooks)}

@app.get('/_fixture/counts')
def counts(): return {'invites':len(gateway.invites),'hooks':len(gateway.hooks)}
