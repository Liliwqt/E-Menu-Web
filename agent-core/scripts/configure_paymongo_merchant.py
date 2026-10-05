"""Private operator-assisted linking. Verifies grants and provisions the child hook.

Run only for an explicitly identified merchant already linked in PayMongo. Secrets
come from backend environment/Admin-only configuration, never command arguments.
"""
from __future__ import annotations
import argparse
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from touchorders_core.api.merchant_onboarding import MerchantOnboarding
from touchorders_core.api.payments import PayMongoClient


def configure_merchant(db, *, gateway, company, account_id, email, operator, origin, parent_id,
                       parent_secret='', branch=None):
    if not re.fullmatch(r'company-[a-z0-9-]{1,112}', company):
        raise ValueError('Invalid company ID')
    if not re.fullmatch(r'org_[A-Za-z0-9_-]{1,128}', account_id):
        raise ValueError('Invalid PayMongo child account ID')
    if not operator.strip() or len(operator) > 160 or not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', email):
        raise ValueError('Valid merchant email and operator are required')
    profile = db.reference(f'{company}/companyProfile').get() or {}
    owners = [uid for uid, allowed in (profile.get('ownerUids') or {}).items() if allowed is True]
    branches = db.reference(f'{company}/branches').get() or {}
    if not owners or not branches:
        raise ValueError('Existing business owner and branch required')
    branch = branch or next(iter(branches))
    api = MerchantOnboarding(db, gateway, enabled=True, origin=origin, parent_id=parent_id, parent_secret=parent_secret)
    result = api.connect_existing(owners[0], company, branch, account_id, email, operator.strip())
    if not result['connected']:
        raise ValueError('Merchant is not ready; check activation, permissions and webhook configuration')
    return {'companyId': company, 'status': 'ready', 'mode': gateway.mode, 'checkoutEnabled': False}


def main():
    parser = argparse.ArgumentParser(description='Verify and link an existing PayMongo merchant')
    for option in ('company', 'account-id', 'email', 'operator'):
        parser.add_argument('--' + option, required=True)
    parser.add_argument('--branch')
    args = parser.parse_args()
    required = ('FIREBASE_DATABASE_URL', 'PAYMONGO_SECRET_KEY', 'PAYMONGO_PARENT_ACCOUNT_ID', 'PAYMONGO_WEBHOOK_ORIGIN')
    if any(not os.environ.get(key) for key in required):
        parser.error('Backend Firebase and PayMongo configuration required')
    import firebase_admin
    from firebase_admin import credentials, db
    credential_json = os.environ.get('FIREBASE_SERVICE_ACCOUNT_JSON')
    credential = credentials.Certificate(json.loads(credential_json)) if credential_json else None
    firebase_admin.initialize_app(credential, {'databaseURL': os.environ['FIREBASE_DATABASE_URL']})
    gateway = PayMongoClient(os.environ['PAYMONGO_SECRET_KEY'], os.environ.get('PAYMONGO_BASE_URL', 'https://api.paymongo.com/v1'))
    try:
        result = configure_merchant(db, gateway=gateway, company=args.company, account_id=args.account_id,
            email=args.email, operator=args.operator, branch=args.branch, origin=os.environ['PAYMONGO_WEBHOOK_ORIGIN'],
            parent_id=os.environ['PAYMONGO_PARENT_ACCOUNT_ID'], parent_secret=os.environ.get('PAYMONGO_ONBOARDING_WEBHOOK_SECRET', ''))
    except Exception:
        parser.exit(1, 'Merchant verification failed. No checkout access was enabled. Check provider configuration privately.\n')
    print(json.dumps(result))


if __name__ == '__main__':
    main()
