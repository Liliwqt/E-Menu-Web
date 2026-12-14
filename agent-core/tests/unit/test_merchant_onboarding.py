"""Exercise real invitation orchestration, provider contracts and API authorization."""
import copy
import hashlib
import hmac
import json
import threading
import time
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.orders import FirebaseOrderService
from touchorders_core.api.payments import FirebasePaymentService, PayMongoClient
from touchorders_core.api.paymongo_accounts import GRANTS, SELECTION, PAYMENT_EVENTS, ProviderUnavailable, selected_permissions
from tests.unit.test_payments import MemoryDatabase, COMPANY, BRANCH, OWNER, service as checkout_service, request as checkout_request, UID

SECRET = 'whsec_parent_fixture_value'
EMAIL = 'merchant+branch@example.test'


class Provider(PayMongoClient):
    def __init__(self, mode='live'):
        super().__init__(f'sk_{mode}_fixture')
        self.invites = []
        self.hooks = []
        self.calls = []
        self.activation = 'activated'
        self.allowed = True
        self.relationship_enabled = True
        self.permissions = {r: {g: {'policy_id':None} for g in grants} for r, grants in GRANTS.items()}
        self.fail_create_response = False
        self.fail_hook = False
        self.create_started = self.create_release = None

    def _request(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        if path.endswith('/policy_menu'):
            return {'data': {'schema_version':1,'account_linking_allowed':True,'policy_selection_allowed':self.allowed,'resources':[
                {'resource':r,'capabilities':[{'capability':c,'options':[{'option':v}]} for c,v in selection.items()]}
                for r,selection in SELECTION.items()]}}
        if path == '/v2/linking-requests/invites':
            assert kwargs['payload']['policy_selection'] == SELECTION
            assert kwargs.get('account_id') is None
            if self.create_started:
                self.create_started.set(); assert self.create_release.wait(5)
            email = kwargs['payload']['invites'][0]['email']
            invite = {'invitation_id':'lr_fixture' + (str(len(self.invites)+1) if self.invites else ''),'status':'pending','email':email,'account_type':'merchant'}
            self.invites.append(invite)
            if self.fail_create_response:
                self.fail_create_response=False
                raise ProviderUnavailable()
            return {'success_count':1,'failed_count':0,'invites':[copy.deepcopy(invite)]}
        if path == '/v2/linking-requests':
            return {'data':copy.deepcopy(self.invites),'has_more':False}
        if path.startswith('/v2/linking-requests/lr_'):
            invitation_id=path.split('/')[3]
            invite=next(i for i in self.invites if i['invitation_id']==invitation_id)
            if path.endswith('/cancel'):
                if invite['status']=='pending': invite['status']='cancelled'
                return {}
            return copy.deepcopy(invite)
        if path.startswith('/v2/accounts/'):
            return {'data':{'id':'org_child','type':'merchant','activation_status':self.activation,
                'person':{'tin':'PRIVATE_TIN_CANARY','date_of_birth':'PRIVATE_DOB_CANARY'},'keys':{'sk_live':'PRIVATE_KEY_CANARY'}}}
        relationship = {'id':'mr_demo','enabled':self.relationship_enabled,'parent_account_id':'org_parent',
            'child_account_id':'org_child','linking_request_id':next((i['invitation_id'] for i in reversed(self.invites) if i['status']=='accepted'),'lr_fixture'),'policies':self.permissions,
            'parent_account':{'enabled':True,'activation_status':'activated'},
            'child_account':{'enabled':True,'activation_status':self.activation,'account_type':'merchant'}}
        if path.startswith('/v2/relationships?'): return {'data':[relationship],'has_more':False}
        if path == '/v2/relationships/mr_demo': return {'data':relationship}
        if path == '/merchants/capabilities/payment_methods':
            assert kwargs['account_id']=='org_child'; return ['qrph']
        if path == '/webhooks' and method=='GET':
            assert kwargs['account_id']=='org_child'; return {'data':copy.deepcopy(self.hooks),'has_more':False}
        if path == '/webhooks' and method=='POST':
            if self.fail_hook: raise ProviderUnavailable()
            assert kwargs['account_id']=='org_child'
            attrs=kwargs['payload']['data']['attributes']
            assert attrs['events']==PAYMENT_EVENTS
            hook={'id':'hook_fixture','attributes':{**attrs,'status':'enabled','secret_key':'whsec_child_fixture_value'}}
            self.hooks.append(hook); return {'data':copy.deepcopy(hook)}
        raise AssertionError((method,path))


def fixture(mode='live', *, enabled=True):
    db=MemoryDatabase(); db.data.pop('paymentMerchantConnections')
    gateway=Provider(mode); clock=[int(time.time()*1000)]
    api=FirebasePaymentService(db,FirebaseOrderService(db),gateway,onboarding_enabled=enabled,
        webhook_origin='https://backend.example.test',parent_account_id='org_parent',onboarding_webhook_secret=SECRET,
        clock=lambda:clock[0])
    return db,gateway,api,clock


def start(api):
    return api.request_merchant_onboarding(uid=OWNER,company=COMPANY,branch=BRANCH,email=EMAIL)


def refresh(api, cancel=False):
    return api.refresh_merchant(uid=OWNER,company=COMPANY,branch=BRANCH,cancel=cancel)


def accept(provider):
    provider.invites[0].update(status='accepted',child_account_id='org_child')


def signed(event, mode='live', secret=SECRET):
    raw=json.dumps({'data':{'id':'evt_fixture','attributes':{'type':'merchant.activated','livemode':mode=='live','data':event}}}).encode()
    timestamp=str(int(time.time()))
    digest=hmac.new(secret.encode(),timestamp.encode()+b'.'+raw,hashlib.sha256).hexdigest()
    return raw, f't={timestamp},{"li" if mode=="live" else "te"}={digest}'


def test_real_flow_encodes_email_and_verifies_before_connected():
    db,p,api,_=fixture()
    public=start(api)
    assert public['status']=='awaiting_merchant' and not public['connected'] and not public['checkoutAvailable']
    assert '%2B' in public['invitationUrl'] and parse_qs(urlsplit(public['invitationUrl']).query)['email']==[EMAIL]
    assert len(p.invites)==1
    assert start(api)['status']=='awaiting_merchant' and len(p.invites)==1
    accept(p); public=refresh(api)
    assert public['connected'] and not public['checkoutAvailable'] and not public['canCancel']
    assert 'invitationUrl' not in public and len(p.hooks)==1
    refresh(api); assert len(p.hooks)==1
    assert 'webhookSecret' not in public and 'accountId' not in public
    saved=json.dumps(db.data)
    assert 'PRIVATE_TIN_CANARY' not in saved and 'PRIVATE_KEY_CANARY' not in saved and 'PRIVATE_DOB_CANARY' not in saved


def test_concurrent_owners_create_one_invitation():
    db,p,api,_=fixture()
    p.create_started=threading.Event(); p.create_release=threading.Event()
    failures=[]
    def create():
        try: start(api)
        except Exception as exc: failures.append(exc)
    worker=threading.Thread(target=create); worker.start()
    assert p.create_started.wait(5)
    assert start(api)['status']=='creating'
    p.create_release.set(); worker.join(5)
    assert not failures and len(p.invites)==1


def test_uncertain_create_reconciles_before_retry():
    _,p,api,_=fixture(); p.fail_create_response=True
    assert start(api)['status']=='unavailable'
    assert refresh(api)['status']=='awaiting_merchant' and len(p.invites)==1


def test_unknown_provider_invitation_is_not_adopted():
    db,p,api,_=fixture()
    p.invites=[{'invitation_id':'lr_unknown','email':EMAIL,'account_type':'merchant','status':'pending'}]
    assert start(api)['status']=='unavailable'
    assert 'invitationId' not in db.data[api.onboarding.root][COMPANY]


@pytest.mark.parametrize('case',['not_activated','declined','permission','revoked','hook'])
def test_accepted_is_not_ready_without_all_checks(case):
    db,p,api,_=fixture(); start(api); accept(p)
    if case=='not_activated': p.activation='under_review'
    elif case=='declined': p.activation='declined'
    elif case=='permission': p.permissions['payment'].pop('ManageRelatedPayment')
    elif case=='revoked': p.relationship_enabled=False
    else: p.fail_hook=True
    public=refresh(api)
    assert not public['connected'] and public['status']!='ready'
    assert not db.data[api.onboarding.root][COMPANY].get('webhookSecret')


def test_policy_menu_disabled_never_sends_permissionless_invite():
    _,p,api,_=fixture(); p.allowed=False
    assert start(api)['status']=='unavailable' and not p.invites


def test_missing_or_broader_permissions_fail_closed():
    _,p,api,_=fixture(); start(api); accept(p)
    p.permissions['wallet']={'ViewWallet':{}}
    assert refresh(api)['status']=='unavailable' and not p.hooks


def test_cancelled_and_late_accepted_invitation():
    _,p,api,_=fixture(); start(api)
    assert refresh(api,True)['status']=='cancelled' and not p.hooks
    _,p,api,_=fixture(); start(api); accept(p)
    assert refresh(api,True)['connected'] and not any(path.endswith('/cancel') for _,path,_ in p.calls)


def test_owner_existing_branch_and_closure_are_required_without_subscription():
    db,p,api,_=fixture(); db.data.pop('billingEntitlements')
    with pytest.raises(HTTPException) as exc: api.request_merchant_onboarding(uid=UID,company=COMPANY,branch=BRANCH,email=EMAIL)
    assert exc.value.status_code==403
    with pytest.raises(HTTPException): api.merchant_status(uid=OWNER,company=COMPANY,branch='branch-missing')
    db.data[COMPANY]['lifecycle']={'status':'closing'}
    with pytest.raises(HTTPException): start(api)
    assert not p.invites
    db.data[COMPANY].pop('lifecycle'); assert start(api)['status']=='awaiting_merchant'


def test_test_mode_never_replaces_live_connection_or_enables_checkout():
    db,p,api,_=fixture('test')
    original={'status':'ready','accountId':'org_live','webhookSecret':'private_live_secret'}
    db.data['paymentMerchantConnections']={COMPANY:copy.deepcopy(original)}
    start(api); accept(p); assert refresh(api)['connected']
    api.linked_accounts_enabled=True
    assert not api.merchant_status(uid=OWNER,company=COMPANY,branch=BRANCH)['available']
    assert db.data['paymentMerchantConnections'][COMPANY]==original


def test_bounded_retries_and_resume_after_expired_lease():
    db,p,api,clock=fixture(); p.allowed=False; start(api)
    for _ in range(10): clock[0]+=3_600_001; api.onboarding.sweep()
    assert db.data['paymentOnboardingJobs']['live'][COMPANY]['paused'] is True
    before=len(p.calls); api.onboarding.sweep(); assert len(p.calls)==before
    p.allowed=True; assert refresh(api)['status']=='awaiting_merchant'
    db.data[api.onboarding.root][COMPANY]['lease']={'token':'dead','until':clock[0]-1}
    assert refresh(api)['status']=='awaiting_merchant' and len(p.invites)==1


def test_generation_and_deleted_business_stop_late_callbacks():
    db,_,api,_=fixture(); record=api.onboarding._lease(COMPANY,BRANCH,uid=OWNER,email=EMAIL)
    db.data[api.onboarding.root][COMPANY]['generation']='replacement'
    with pytest.raises(HTTPException): api.onboarding._checkpoint(COMPANY,record,{'status':'ready'})
    del db.data[COMPANY]
    with pytest.raises(HTTPException): api.onboarding._checkpoint(COMPANY,record,{'status':'ready'})
    assert COMPANY not in db.data


def test_parent_webhook_sanitizes_keys_is_idempotent_and_mode_bound():
    db,p,api,_=fixture(); start(api); accept(p); p.activation='under_review'; refresh(api)
    raw,sig=signed({'merchant_id':'org_child','keys':{'sk_live':'PRIVATE_EVENT_KEY_CANARY'},'account':{'tin':'PRIVATE_EVENT_TIN_CANARY'}})
    api.onboarding.webhook(raw,sig); before=copy.deepcopy(db.data); api.onboarding.webhook(raw,sig)
    assert db.data==before and 'PRIVATE_EVENT' not in json.dumps(db.data)
    raw,sig=signed({'merchant_id':'org_child'},mode='test')
    with pytest.raises(HTTPException): api.onboarding.webhook(raw,sig)
    raw,sig=signed({'merchant_id':'org_foreign'})
    before=copy.deepcopy(db.data); api.onboarding.webhook(raw,sig); assert db.data==before
    with pytest.raises(HTTPException): api.onboarding.webhook(raw+b' ',sig)


def test_foreign_business_and_mode_payment_events_never_change_stock_or_orders():
    db,gateway,api=checkout_service(); body=checkout_request(); api.start_checkout(uid=UID,body=body)
    db.data['paymentMerchantConnections'][COMPANY]['connectionId']='opaque-hook'
    db.data['paymentConnectionIndex']={'opaque-hook':{'companyId':COMPANY,'accountId':'org_child','mode':'live'}}
    event={'data':{'id':'evt_payment','attributes':{'type':'payment.paid','livemode':True,
        'data':{'id':'pay_fixture','attributes':{'payment_intent_id':'pi_test'}}}}}
    def deliver():
        raw=json.dumps(event).encode(); stamp=str(int(time.time()))
        sig=hmac.new(b'whsec_test',stamp.encode()+b'.'+raw,hashlib.sha256).hexdigest()
        api.handle_webhook(connection_id='opaque-hook',raw_body=raw,signature=f't={stamp},li={sig}')
    db.data['paymentIntentIndex']['pi_test']['companyId']='company-foreign'
    before=copy.deepcopy(db.data)
    with pytest.raises(HTTPException): deliver()
    assert db.data==before
    db.data['paymentIntentIndex']['pi_test']['companyId']=COMPANY
    event['data']['attributes']['livemode']=False
    with pytest.raises(HTTPException): deliver()
    event['data']['attributes']['livemode']=True
    gateway.state='succeeded'
    deliver(); delivered=copy.deepcopy(db.data); deliver(); assert db.data==delivered
    assert db.data[COMPANY]['branches'][BRANCH]['logs'][str(body.orderId)]['paymentStatus']=='PAID_CONFIRMED'


def test_routes_require_recent_auth_and_explicit_confirmation():
    _,_,api,_=fixture()
    verifier=FakeIdentityVerifier({'owner':VerifiedIdentity(OWNER,auth_time=int(time.time())),
        'old':VerifiedIdentity(OWNER,auth_time=1),'staff':VerifiedIdentity(UID,auth_time=int(time.time()))})
    client=TestClient(create_app(identity_verifier=verifier,payment_service=api))
    payload={'companyId':COMPANY,'branchId':BRANCH,'email':EMAIL,'confirm':True}
    path='/api/payments/merchant/onboarding'
    assert client.post(path,json=payload).status_code==401
    assert client.post(path,json=payload,headers={'Authorization':'Bearer old'}).status_code==401
    assert client.post(path,json=payload,headers={'Authorization':'Bearer staff'}).status_code==403
    assert client.post(path,json={**payload,'confirm':False},headers={'Authorization':'Bearer owner'}).status_code==422
    response=client.post(path,json=payload,headers={'Authorization':'Bearer owner'})
    assert response.status_code==200 and response.headers['cache-control']=='no-store'
    cancel={'companyId':COMPANY,'branchId':BRANCH,'confirm':True}
    assert client.post('/api/payments/merchant/cancel',json=cancel,headers={'Authorization':'Bearer old'}).status_code==401
    assert client.post('/api/payments/merchant/cancel',json=cancel,headers={'Authorization':'Bearer owner'}).json()['status']=='cancelled'


def test_live_connection_revocation_prevents_new_checkout_without_reserving():
    db,p,api,_=fixture(); start(api); accept(p); refresh(api); api.linked_accounts_enabled=True
    p.relationship_enabled=False; before=copy.deepcopy(db.data)
    with pytest.raises(HTTPException): api.start_checkout(uid=UID,body=checkout_request())
    assert db.data==before


def test_flags_default_disabled():
    db,p,api,_=fixture(enabled=False)
    assert not api.merchant_status(uid=OWNER,company=COMPANY,branch=BRANCH)['onboardingAvailable']
    with pytest.raises(HTTPException): start(api)
    assert not p.calls


@pytest.mark.parametrize('missing', ['gateway','parent_id'])
def test_connected_is_separate_from_unconfigured_checkout(missing):
    db,p,api,_=fixture(); start(api); accept(p); refresh(api)
    api.linked_accounts_enabled=True
    setattr(api.onboarding,missing,None if missing=='gateway' else '')
    public=api.merchant_status(uid=OWNER,company=COMPANY,branch=BRANCH)
    assert public['connected'] and not public['checkoutAvailable']


@pytest.mark.parametrize('field,value', [('account_linking_allowed',False),('schema_version',2)])
def test_unsupported_linking_menu_never_creates_invitation(field,value):
    db,p,api,_=fixture()
    original=p.policy_menu
    def unsupported():
        menu=original(); menu['data'][field]=value; return menu
    p.policy_menu=unsupported
    assert start(api)['status']=='unavailable'
    assert not p.invites


def test_email_and_child_bindings_are_unique_across_businesses():
    db,p,api,_=fixture(); start(api)
    db.data['company-other']=copy.deepcopy(db.data[COMPANY])
    with pytest.raises(HTTPException): api.request_merchant_onboarding(uid=OWNER,company='company-other',branch=BRANCH,email=EMAIL)
    accept(p); refresh(api)
    db.data[api.onboarding.root]['company-other']={'status':'verifying','email':'other@example.test','accountId':'org_child','generation':'other'}
    with pytest.raises(HTTPException): api.refresh_merchant(uid=OWNER,company='company-other',branch=BRANCH)
    assert db.data['paymentAccountBindings']['live']['org_child']['companyId']==COMPANY


def test_branch_cleanup_preserves_shared_connection_and_final_cleanup_removes_private_records():
    from touchorders_core.api.lifecycle import purge_branch
    db,p,api,clock=fixture(); start(api); accept(p); refresh(api)
    db.data[COMPANY]['branches']['branch-other']=copy.deepcopy(db.data[COMPANY]['branches'][BRANCH])
    db.data['paymentAccountBindings']['live']['org_unrelated']={'companyId':'company-other','generation':'keep'}
    purge_branch(db.data,COMPANY,BRANCH,clock[0],'fixture')
    assert db.data[api.onboarding.root][COMPANY]['status']=='ready'
    assert db.data['paymentOnboardingJobs']['live'][COMPANY]['branchId']=='branch-other'
    purge_branch(db.data,COMPANY,'branch-other',clock[0],'fixture')
    assert COMPANY not in db.data[api.onboarding.root]
    assert COMPANY not in db.data['paymentOnboardingJobs']['live']
    assert 'org_child' not in db.data['paymentAccountBindings']['live']
    assert db.data['paymentAccountBindings']['live']['org_unrelated']['companyId']=='company-other'


def test_restore_never_revives_old_invitation_generations_or_deleted_bindings():
    from touchorders_core.api.lifecycle_storage import restore_snapshot
    db,p,api,_=fixture(); start(api); snapshot=copy.deepcopy(db.data)
    current=copy.deepcopy(db.data)
    current[api.onboarding.root][COMPANY]['generation']='new'
    assert restore_snapshot(snapshot,current)[api.onboarding.root][COMPANY]['generation']=='new'
    current['deletionTombstones']={COMPANY:{'_business':{'deletedAt':1}}}
    restored=restore_snapshot(snapshot,current)
    assert COMPANY not in restored.get(api.onboarding.root,{})
    assert COMPANY not in restored.get('paymentOnboardingJobs',{}).get('live',{})


def test_versioned_transport_keeps_v1_and_parent_requests_separate(monkeypatch):
    import urllib.request
    captures=[]
    class Response:
        def __enter__(self): return self
        def __exit__(self,*args): pass
        def read(self,*args): return b'{}'
    class Opener:
        def open(self,request,timeout): captures.append(request); return Response()
    monkeypatch.setattr(urllib.request,'build_opener',lambda *args:Opener())
    gateway=PayMongoClient('sk_live_fixture')
    gateway._request('GET','/v2/linking_requests/policy_menu')
    gateway._request('GET','/payment_intents/pi_fixture',account_id='org_child')
    assert captures[0].full_url=='https://api.paymongo.com/v2/linking_requests/policy_menu'
    assert captures[0].get_header('Account-id') is None
    assert captures[1].full_url=='https://api.paymongo.com/v1/payment_intents/pi_fixture'
    assert captures[1].get_header('Account-id')=='org_child'


def test_lost_webhook_secret_does_not_create_another_hook():
    db,p,api,_=fixture(); start(api); accept(p); refresh(api)
    record=db.data[api.onboarding.root][COMPANY]
    record.pop('webhookSecret'); p.hooks[0]['attributes'].pop('secret_key')
    assert refresh(api)['status']=='unavailable' and len(p.hooks)==1
