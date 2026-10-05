"""Operator linking shares the verified automatic connection service."""
import copy
import importlib.util
from pathlib import Path
import pytest
from tests.unit.test_merchant_onboarding import fixture, EMAIL, SECRET
from tests.unit.test_payments import COMPANY

SCRIPT=Path(__file__).resolve().parents[2]/'scripts'/'configure_paymongo_merchant.py'
spec=importlib.util.spec_from_file_location('configure_paymongo_merchant',SCRIPT)
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)

def test_configure_verifies_permissions_and_generates_hook_without_printing_secret():
    db,gateway,_,_=fixture()
    result=module.configure_merchant(db,gateway=gateway,company=COMPANY,account_id='org_child',email=EMAIL,
        operator='fixture-operator',origin='https://backend.example.test',parent_id='org_parent',parent_secret=SECRET)
    assert result=={'companyId':COMPANY,'status':'ready','mode':'live','checkoutEnabled':False}
    connection=db.data['paymentMerchantConnections'][COMPANY]
    assert connection['webhookSecret']=='whsec_child_fixture_value'
    assert db.data['paymentConnectionIndex'][connection['connectionId']]['accountId']=='org_child'
    assert not gateway.invites

@pytest.mark.parametrize('company',['../unsafe','company-demo/path'])
def test_configure_rejects_invalid_company(company):
    db,gateway,_,_=fixture(); before=copy.deepcopy(db.data)
    with pytest.raises(ValueError):
        module.configure_merchant(db,gateway=gateway,company=company,account_id='org_child',email=EMAIL,
            operator='fixture-operator',origin='https://backend.example.test',parent_id='org_parent',parent_secret=SECRET)
    assert db.data==before

def test_operator_cannot_mark_unverified_merchant_ready():
    db,gateway,_,_=fixture(); gateway.permissions['refund']={}
    with pytest.raises(ValueError):
        module.configure_merchant(db,gateway=gateway,company=COMPANY,account_id='org_child',email=EMAIL,
            operator='fixture-operator',origin='https://backend.example.test',parent_id='org_parent',parent_secret=SECRET)
    assert db.data['paymentMerchantConnections'][COMPANY]['status']=='unavailable' and not gateway.hooks
