"""Read-only capability probe by default; explicit parent webhook provisioning."""
import argparse
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from touchorders_core.api.payments import PayMongoClient
from touchorders_core.api.paymongo_accounts import selected_permissions, provider_id


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--configure-parent-webhook", action="store_true", help="Explicitly create a provider webhook and persist its private secret")
    args = parser.parse_args()
    if not os.environ.get("PAYMONGO_SECRET_KEY"):
        parser.error("PAYMONGO_SECRET_KEY must be configured privately")
    gateway = PayMongoClient(os.environ["PAYMONGO_SECRET_KEY"], os.environ.get("PAYMONGO_BASE_URL", "https://api.paymongo.com/v1"))
    try:
        selected_permissions(gateway.policy_menu())
        gateway.list_invitations()
        if not args.configure_parent_webhook:
            print(json.dumps({"mode": gateway.mode, "policySelection": "supported", "invitationReads": "supported",
                              "invitationCreation": "untested", "checkoutEnabled": False}))
            return
        origin = os.environ.get("PAYMONGO_WEBHOOK_ORIGIN", "").rstrip("/")
        parsed = urlsplit(origin)
        parent_id = provider_id(os.environ.get("PAYMONGO_PARENT_ACCOUNT_ID", ""), "org_")
        if parsed.scheme != "https" or not parsed.hostname or parsed.path or parsed.username or parsed.query or parsed.fragment:
            raise ValueError("Invalid backend origin")
        import firebase_admin
        from firebase_admin import credentials, db
        credential_json = os.environ.get("FIREBASE_SERVICE_ACCOUNT_JSON")
        credential = credentials.Certificate(json.loads(credential_json)) if credential_json else None
        firebase_admin.initialize_app(credential, {"databaseURL": os.environ["FIREBASE_DATABASE_URL"]})
        target = origin + "/api/payments/paymongo/onboarding/webhook"
        ref = db.reference(f"paymentOnboardingConfig/{gateway.mode}")
        current = ref.get() or {}
        hooks = gateway._pages("/webhooks")
        matches = [h for h in hooks if h.get("attributes", {}).get("url") == target]
        if len(matches) > 1:
            raise ValueError("Duplicate parent webhook")
        hook = matches[0] if matches else gateway._request("POST", "/webhooks", payload={"data": {"attributes": {
            "url": target, "events": ["merchant.activated", "merchant.declined"],
        }}}).get("data", {})
        attributes = hook.get("attributes", {})
        secret = attributes.get("secret_key") or (current.get("webhookSecret") if current.get("webhookId") == hook.get("id") else None)
        if not secret or attributes.get("status") != "enabled" or set(attributes.get("events", [])) != {"merchant.activated", "merchant.declined"}:
            raise ValueError("Parent webhook requires private reconciliation")
        ref.set({"origin": origin, "parentId": parent_id, "webhookId": hook["id"], "webhookSecret": secret})
        print(json.dumps({"mode": gateway.mode, "parentWebhook": "configured", "checkoutEnabled": False}))
    except Exception:
        parser.exit(1, "Automatic setup unavailable. Check provider API support and private backend configuration. No checkout access was enabled.\n")


if __name__ == "__main__":
    main()
