"""Server-only linked-account contracts. Persist only allowlisted results."""
from __future__ import annotations

import re
from urllib.parse import urlencode


class ProviderUnavailable(RuntimeError):
    def __init__(self, status: int | None = None):
        self.status = status
        super().__init__("PayMongo setup is temporarily unavailable. Please check status and retry.")


def provider_id(value, prefix):
    if not isinstance(value, str) or not re.fullmatch(re.escape(prefix) + r"[A-Za-z0-9_-]{1,128}", value):
        raise ProviderUnavailable()
    return value


SELECTION = {
    "payment": {"view": "related", "manage": "related"},
    "refund": {"view": "related", "manage": "related"},
    "webhook": {"view": "global", "manage": "global"},
}
GRANTS = {
    "payment": {"ViewRelatedPayment", "ManageRelatedPayment"},
    "refund": {"ViewRelatedRefund", "ManageRelatedRefund"},
    "webhook": {"ViewWebhook", "ManageWebhook"},
}
PAYMENT_EVENTS = ["payment.paid", "payment.failed", "qrph.expired"]


def invitation_link(email, invitation_id):
    return "https://dashboard.paymongo.com/signup?" + urlencode({
        "email": email, "invitation_code": provider_id(invitation_id, "lr_"),
    })


def selected_permissions(menu):
    data = menu.get("data") or {}
    if (data.get("policy_selection_allowed") is not True or data.get("account_linking_allowed") is not True
            or data.get("schema_version") != 1):
        raise ProviderUnavailable()
    resources = {r.get("resource"): r for r in data.get("resources", [])}
    for resource, selection in SELECTION.items():
        capabilities = {c.get("capability"): c for c in resources.get(resource, {}).get("capabilities", [])}
        for capability, option in selection.items():
            if option not in {o.get("option") for o in capabilities.get(capability, {}).get("options", [])}:
                raise ProviderUnavailable()
    return {r: dict(v) for r, v in SELECTION.items()}


def verify_relationship(record, *, parent_id, child_id, invitation_id=None):
    """Reject revoked, unrelated, broader-than-requested or missing grants."""
    if (record.get("parent_account_id") != parent_id or record.get("child_account_id") != child_id
            or record.get("enabled") is not True
            or (invitation_id and record.get("linking_request_id") != invitation_id)):
        raise ProviderUnavailable()
    for name in ("parent_account", "child_account"):
        account = record.get(name) or {}
        if account.get("enabled") is not True or account.get("activation_status") != "activated":
            raise ProviderUnavailable()
    if record.get("child_account", {}).get("account_type") != "merchant":
        raise ProviderUnavailable()
    policies = record.get("policies") or {}
    if any(set(policies.get(r) or {}) != grants for r, grants in GRANTS.items()):
        raise ProviderUnavailable()
    if any(value for r, value in policies.items() if r not in GRANTS):
        raise ProviderUnavailable()
    return provider_id(record.get("id"), "mr_")


class PayMongoAccounts:
    """Mixin using PayMongoClient's bounded, authenticated transport."""

    def policy_menu(self):
        # The policy guide uses underscores; Method 2 uses hyphens. No blind aliases.
        return self._request("GET", "/v2/linking_requests/policy_menu")

    def create_invitation(self, email):
        selection = selected_permissions(self.policy_menu())
        result = self._request("POST", "/v2/linking-requests/invites", payload={
            "invites": [{"email": email, "account_type": "merchant"}], "policy_selection": selection,
        })
        entries = result.get("invites") or []
        if len(entries) != 1 or result.get("success_count") != 1:
            raise ProviderUnavailable()
        return entries[0]

    def retrieve_invitation(self, invitation_id):
        return self._request("GET", "/v2/linking-requests/" + provider_id(invitation_id, "lr_"))

    def cancel_invitation(self, invitation_id):
        return self._request("POST", "/v2/linking-requests/" + provider_id(invitation_id, "lr_") + "/cancel")

    def _pages(self, path, *, account_id=None):
        records, cursor = [], None
        for _ in range(10):
            query = ("&" if "?" in path else "?") + urlencode({"cursor": cursor}) if cursor else ""
            payload = self._request("GET", path + query, account_id=account_id)
            page = payload.get("data", payload.get("invites"))
            if not isinstance(page, list):
                raise ProviderUnavailable()
            records.extend(page)
            if payload.get("has_more") is not True:
                return records
            next_cursor = payload.get("cursor")
            if not isinstance(next_cursor, str) or next_cursor == cursor or len(next_cursor) > 2048:
                raise ProviderUnavailable()
            cursor = next_cursor
        # Never treat a partial list as absence when retrying a mutation.
        raise ProviderUnavailable()

    def list_invitations(self):
        return self._pages("/v2/linking-requests")

    def retrieve_account(self, account_id):
        return self._request("GET", "/v2/accounts/" + provider_id(account_id, "org_")).get("data") or {}

    def relationship(self, *, parent_id, child_id, invitation_id=None):
        path = "/v2/relationships?" + urlencode({"parent_account_id": parent_id, "child_account_id": child_id})
        matches = [r for r in self._pages(path) if r.get("parent_account_id") == parent_id
                   and r.get("child_account_id") == child_id
                   and (not invitation_id or r.get("linking_request_id") == invitation_id)]
        if len(matches) != 1:
            raise ProviderUnavailable()
        # Read actual grants, rather than assuming list summaries include them.
        relationship_id = provider_id(matches[0].get("id"), "mr_")
        record = self._request("GET", "/v2/relationships/" + relationship_id).get("data") or {}
        verify_relationship(record, parent_id=parent_id, child_id=child_id, invitation_id=invitation_id)
        return relationship_id

    def verify_merchant(self, *, parent_id, account_id, invitation_id=None):
        account = self.retrieve_account(account_id)
        if account.get("id") != account_id or account.get("type") != "merchant":
            raise ProviderUnavailable()
        activation = account.get("activation_status")
        if activation != "activated":
            return {"activation": activation if activation in {"pending", "under_review", "declined"} else "pending"}
        relationship_id = self.relationship(parent_id=parent_id, child_id=account_id, invitation_id=invitation_id)
        methods = self._request("GET", "/merchants/capabilities/payment_methods", account_id=account_id)
        methods = methods.get("data") if isinstance(methods, dict) else methods
        if not isinstance(methods, list) or "qrph" not in methods:
            raise ProviderUnavailable()
        return {"activation": "activated", "relationshipId": relationship_id}

    def ensure_payment_webhook(self, *, account_id, url, webhook_id=None, secret=None):
        hooks = self._pages("/webhooks", account_id=account_id)
        matching = [h for h in hooks if (h.get("attributes") or {}).get("url") == url]
        if len(matching) > 1:
            raise ProviderUnavailable()
        if matching:
            hook = matching[0]
            # A lost create response must not invent/recover an unavailable secret.
            recovered_secret = (hook.get("attributes") or {}).get("secret_key")
            if hook.get("id") != webhook_id and not recovered_secret:
                raise ProviderUnavailable()
            secret = secret if hook.get("id") == webhook_id else recovered_secret
        else:
            hook = self._request("POST", "/webhooks", account_id=account_id,
                                 payload={"data": {"attributes": {"url": url, "events": PAYMENT_EVENTS}}}).get("data") or {}
            secret = (hook.get("attributes") or {}).get("secret_key")
        hook_id = provider_id(hook.get("id"), "hook_")
        attributes = hook.get("attributes") or {}
        if not secret or not isinstance(secret, str) or not 16 <= len(secret) <= 512:
            raise ProviderUnavailable()
        if set(attributes.get("events") or []) != set(PAYMENT_EVENTS) or attributes.get("status") != "enabled":
            raise ProviderUnavailable()
        return {"webhookId": hook_id, "webhookSecret": secret}
