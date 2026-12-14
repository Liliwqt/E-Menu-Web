"""Exercise response privacy with local identities and no external services."""
from fastapi.testclient import TestClient

from touchorders_core.api.app import create_app
from touchorders_core.api.auth import FakeIdentityVerifier
from touchorders_core.settings import Settings

AUTH = {"Authorization": "Bearer test-id-token"}


def test_oversized_chunked_json_is_rejected_before_parsing_or_authentication():
    client = TestClient(create_app(Settings(environment="production")))
    origin = "https://touch-menu-web.online"
    for path in ("/api/orders", "/api/payments/merchant/onboarding", "/api/lifecycle/activity"):
        response = client.post(path, headers={"Origin": origin, "Content-Type": "application/json"},
                               content=iter([b" " * 524288, b"{"]))
        assert response.status_code == 413
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["access-control-allow-origin"] == origin


def test_rejected_order_does_not_echo_customer_or_unexpected_fields():
    client = TestClient(create_app(Settings(environment="test"), identity_verifier=FakeIdentityVerifier(),
                                   order_service=object()))
    response = client.post("/api/orders", headers=AUTH,
                           json={"customerName": "Private customer", "private-field": "private-value"})
    assert response.status_code == 422
    assert response.json() == {"detail": "Invalid request fields"}
    assert response.headers.get("cache-control") == "no-store"


def test_private_reads_and_authentication_errors_are_not_cacheable():
    class Lifecycle:
        def status(self, uid, company, branch):
            return {"status": "active"}

    client = TestClient(create_app(Settings(environment="test"), identity_verifier=FakeIdentityVerifier(),
                                   lifecycle_service=Lifecycle()))
    path = "/api/lifecycle/status?companyId=company-a&branchId=branch-a"
    for headers, expected in ((AUTH, 200), ({}, 401)):
        response = client.get(path, headers=headers)
        assert response.status_code == expected
        assert response.headers.get("cache-control") == "no-store"
