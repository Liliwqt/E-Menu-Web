"""Loopback browser fixture. Never load production credentials or data."""
import os
import time
from uuid import uuid4

import firebase_admin
from firebase_admin import db
from google.auth.credentials import AnonymousCredentials

from tests.unit.test_subscriber_admin import seed
from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier, VerifiedIdentity
from touchorders_core.api.subscriber_admin import SubscriberAdmin
from touchorders_core.settings import Settings

if os.getenv('FIREBASE_DATABASE_EMULATOR_HOST') != '127.0.0.1:9000':
    raise RuntimeError('Set the loopback database emulator first')
namespace = 'demo-admin-web-' + uuid4().hex
firebase_admin.initialize_app(AnonymousCredentials(), options={
    'projectId': 'demo-menu-kiosk', 'databaseURL': f'http://127.0.0.1:9000/?ns={namespace}',
})
db.reference('/').set(seed(int(time.time() * 1000)))


class Verifier:
    def verify(self, token):
        now = int(time.time())
        return FakeIdentityVerifier({
            'owner': VerifiedIdentity('owner', auth_time=now),
            'admin': VerifiedIdentity('admin', auth_time=now),
            'old': VerifiedIdentity('admin', auth_time=now - 301),
        }).verify(token)


app = create_app(Settings(environment='test', cors_allow_origins='http://127.0.0.1:5193'),
                 identity_verifier=Verifier(), subscriber_admin=SubscriberAdmin(db, 'admin', '0.25'))
