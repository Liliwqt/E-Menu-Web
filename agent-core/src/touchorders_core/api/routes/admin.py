"""Private platform operations, independent of company roles and entitlements."""
from fastapi import APIRouter, Depends, HTTPException, Request

from touchorders_core.api.admin_changes import AdminChange, apply_change
from touchorders_core.api.routes.lifecycle import recent
from touchorders_core.api.routes.orders import require_device_identity

router = APIRouter(prefix='/api/admin', tags=['subscriber administration'])


def operator(request: Request, identity=Depends(require_device_identity)):
    admin = request.app.state.subscriber_admin
    if admin is None or not admin.allows(identity.uid):
        raise HTTPException(403, 'Platform administrator access required')
    recent(identity)
    return admin, identity


@router.get('/subscribers')
def subscribers(session=Depends(operator)):
    admin, identity = session
    report = admin.report()
    recent(identity)
    return {**report, 'expiresAt': (identity.auth_time + 300) * 1000}


@router.post('/subscriptions')
def change_subscription(body: AdminChange, session=Depends(operator)):
    admin, identity = session
    return apply_change(admin.db, identity.uid, body)
