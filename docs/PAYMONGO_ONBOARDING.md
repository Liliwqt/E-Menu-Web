# PayMongo merchant connection

The portal now creates a merchant invitation, shows a private signup link and a
locally generated invitation QR, checks activation and permissions, and provisions
the child merchant's payment webhook. One connection serves every branch of the
business. The merchant completes signup and identity verification on PayMongo.
The invitation QR is not a customer payment QR.

This is an implemented candidate, not an activated production payment service.
Both rollout flags default to false. Public policies remain draft. Implementation
checks created no real invitation, provider configuration or payment. Source
publication does not enable either flag or publish Firebase Hosting. The linked
Railway service can automatically deploy a pushed backend commit. A successful
simulated test is not provider acceptance.

## Provider contracts and unresolved availability

Reviewed on 2026-10-05:

- [Method 2 invitations](https://docs.paymongo.com/docs/account-settings-linked-accounts)
  documents `POST /v2/linking-requests/invites`, list/retrieve and cancellation.
  Its coming-soon notice remains present; account-specific availability is unverified.
- [Policy contracts](https://docs.paymongo.com/docs/account-settings-policy-contracts)
  documents `GET /v2/linking_requests/policy_menu`, schema version 1,
  `policy_selection_allowed` and `account_linking_allowed`. This guide also retains
  a coming-soon notice and uses underscores for invitation paths, unlike Method 2.
  The implementation follows Method 2 for invitations and the policy guide for the
  menu. It does not probe alternate mutation paths or omit permissions on failure.
- [Relationships](https://docs.paymongo.com/reference/linked-accounts-relationship-resource)
  and [relationship retrieval](https://docs.paymongo.com/reference/linked-accounts-get-relationship)
  supply account binding, enabled flags and actual grants.
- [Payment capabilities](https://docs.paymongo.com/docs/account-settings-account-capabilities)
  describe active payment methods; QR Ph must be present.
- [Linked transactions](https://docs.paymongo.com/docs/account-settings-linked-transactions)
  require the parent secret key and child `Account-ID` header. Child payment events
  go to the child's webhook.
- [Onboarding webhooks](https://docs.paymongo.com/docs/developer-tools-onboarding-webhooks)
  may contain private account information and API keys. E-Menu discards those fields.

Required grants are exactly payment/refund view and manage with `related` scope,
plus webhook view/manage with `global` scope. No wallet, transfer, payout or full
ownership grant is requested or accepted. Global webhook access can deliver other
transactions' events; the consent explains this and the handler drops unrelated
events. A broader pre-existing relationship fails verification.

If these contracts are unavailable, setup stays retryable/unavailable. There is no
manual invitation fallback for a new account. Existing accounts use operator-assisted
linking after the same activation, permission and webhook checks.

## Private backend configuration

Use backend secrets and the existing Firebase Admin identity. Never place keys in
Vite variables, Android resources, client database paths, URLs, command arguments,
screenshots or support messages.

| Setting | Purpose |
| --- | --- |
| `PAYMONGO_SECRET_KEY` | Parent `sk_test_…` or `sk_live_…` secret; determines mode |
| `PAYMONGO_PARENT_ACCOUNT_ID` | Parent account's `org_…` ID |
| `PAYMONGO_WEBHOOK_ORIGIN` | Public HTTPS backend origin, without a path/query/fragment |
| `PAYMONGO_BASE_URL` | Normally `https://api.paymongo.com/v1`; `/v2` calls use its API origin |
| `PAYMONGO_ONBOARDING_ENABLED` | Enables invitation creation and reconciliation; default false |
| `PAYMONGO_LINKED_ACCOUNTS_ENABLED` | Separately enables verified live checkout; default false |
| `PAYMONGO_ONBOARDING_WEBHOOK_SECRET` | Optional parent webhook signing secret from backend secrets; alternatively use the protected configuration written by the setup command |
| `FIREBASE_DATABASE_URL` / `FIREBASE_SERVICE_ACCOUNT_JSON` | Existing backend/Admin configuration |

Test and live records are isolated in `paymentSandboxConnections` and
`paymentMerchantConnections`. Email claims, child bindings, jobs and parent webhook
configuration are additionally partitioned by mode. A test connection never reports
live checkout available. Existing live reservations are not released by a test-key
worker or when the matching provider/account cannot verify them.

## Activation steps

1. Review the local candidate and deploy backend, mirrored rules, portal and the debug
   Android candidate together as a separate release. Keep checkout disabled.
2. Configure the private backend settings above. Confirm the parent account ID and
   public backend origin. Do not provision anything through a browser client.
3. In `agent-core`, run the read-only probe in that private environment:

   ```sh
   .venv/bin/python scripts/paymongo_setup.py
   ```

   This checks the least-privilege menu and invitation listing. It prints only mode
   and support status. It does not create an invitation or prove invitation creation
   works. Repeat separately with test and live credentials; record unsupported modes.
   If it fails, obtain confirmation of endpoint availability, path spelling and policy
   selection from PayMongo before enabling automatic setup. Never retry without the
   required permission selection.
4. Once provider support is confirmed, explicitly provision the parent onboarding
   webhook in the private operator environment:

   ```sh
   .venv/bin/python scripts/paymongo_setup.py --configure-parent-webhook
   ```

   It creates/reuses an enabled hook for `merchant.activated` and `merchant.declined`
   at `/api/payments/paymongo/onboarding/webhook`. Its signing secret is saved only
   under `paymentOnboardingConfig/{mode}`. A duplicate, wrong event configuration or
   unrecoverable existing secret requires private operator reconciliation; the command
   does not create a second hook to work around it.
5. Set `PAYMONGO_ONBOARDING_ENABLED=true`, keep
   `PAYMONGO_LINKED_ACCOUNTS_ENABLED=false`, and restart the backend. Health/payment
   readiness must not be interpreted as a successful merchant setup or paid order.
6. Sign in as the business owner and open Customer payments. Choose a new account,
   confirm the explicitly selected merchant email and permissions, and reauthenticate.
   Connect creates the invitation. Continue opens PayMongo on a phone; the QR allows
   another device to open the same private link. PayMongo does not send an invitation
   email through this API. A pending invitation remains valid until accepted,
   declined or cancelled. Share it only with the intended merchant.
7. The merchant completes PayMongo signup/KYC. Use Check status, or let the worker
   reconcile. Accepted alone is insufficient: activation, QR Ph, the enabled
   relationship, exact grants and the enabled child webhook must all pass before
   Connected appears. The child webhook subscribes only to `payment.paid`,
   `payment.failed` and `qrph.expired`; its credential stays private.
8. Confirm Connected while live checkout is still disabled. Verify signature failures,
   mode/business isolation, revocation behavior, webhook delivery and Android browser
   launch/return on actual devices. Review any unresolved existing payment records.
   New payments continue to require an active branch entitlement and open lifecycle.
9. Authorize live payment testing separately. Only after provider connection and
   payment verification pass should checkout rollout be enabled. Onboarding is not
   settlement verification, policy approval or authorization to charge a customer.

For an already existing PayMongo account, use operator-assisted linking; do not make
the merchant create another account. After the merchant has linked the intended
parent with the required permissions, the private command is:

```sh
.venv/bin/python scripts/configure_paymongo_merchant.py \
  --company company-EXISTING-ID --branch branch-EXISTING-ID \
  --account-id org_SELECTED_CHILD --email merchant@example.com \
  --operator 'operator identifier'
```

Replace the example IDs with existing lowercase company/branch IDs and the selected
provider account. The command verifies the actual business owner/branch, merchant
and grants, provisions/reuses the child hook and stores only allowlisted private
records. It cannot replace a different bound merchant or bypass a pending invitation.
It does not enable checkout or subscriptions. Secrets are environment-only.

## Security, retries and cleanup

- Firebase verifies the session; only a company owner with an existing branch may
  manage setup. Create/cancel also require authentication within five minutes and
  explicit confirmation. Subscription access is not required for onboarding.
- Clients cannot read or write connections, signing secrets, claims, operation leases,
  jobs, event receipts or parent configuration. Rules are mirrored in both repositories.
- Root transactions protect email/child uniqueness, closure/deletion races, generation
  checks and five-minute leases. Provider calls happen outside transaction callbacks.
  An uncertain create is reconciled from the complete bounded invitation list before
  another create is attempted. No arbitrary existing provider invitation is adopted.
- The backend lifespan worker runs every 30 seconds, processes at most ten due jobs
  per sweep, keeps persistent checkpoints, backs off failed jobs and pauses after
  eight failures. Owner Check status resumes a failed request. Ready connections are
  rechecked hourly; every new checkout rechecks authorization independently.
- Raw-body signatures use a five-minute timestamp window and exact mode checks.
  Parent events are signals to reconcile a known binding, never new business bindings.
  Child events require the matching connection, company, account, mode and order index.
  Legacy payment indexes require a provider intent/mode/metadata check before acceptance.
  Bodies are bounded and provider transport does not follow redirects or expose error
  payloads. No identity documents, API keys or raw provider account payloads are stored.
- Android dispatches only the documented HTTPS signup host/path and two valid invitation
  parameters, from a trusted payment page's main-frame user gesture. It keeps Firebase
  authentication in E-Menu, transfers no token and preserves the portal. A missing
  browser leaves the copy-link alternative available.
- Partial branch deletion keeps the shared connection and moves its job to a remaining
  branch. Final business deletion removes its private bindings/jobs/receipts and indexes
  without touching another business. Restore retains current payment configuration
  and generation state, reapplies tombstones and never resurrects old credentials.
  Review provider-side hooks/relationships separately after outstanding payments are
  resolved; deleting local records does not detach an account at PayMongo.

## Local verification and remaining acceptance work

Evidence is in the workspace's `verification/paymongo-onboarding-2026-10-05/`.
The browser harness uses actual portal routes/providers, the local Firebase emulator
and a simulated provider. Its test identities and passwords are fixture-only.

```sh
# Web repository
npm test
npm run build

# agent-core
.venv/bin/python -m pytest tests/unit/test_merchant_onboarding.py \
  tests/unit/test_payments.py tests/unit/test_configure_paymongo_merchant.py \
  tests/unit/test_lifecycle.py tests/unit/test_lifecycle_storage.py -q
FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000 .venv/bin/python -m pytest \
  tests/integration/test_merchant_onboarding_emulator.py \
  tests/integration/test_orders_emulator.py tests/integration/test_ai_emulator.py -q

# Android repository: debug only
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug :app:assembleDebugAndroidTest --offline
# firebase-tests, against a running isolated demo emulator
FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000 npm test
```

Current successful checks: 225 web tests, production web build, 87 focused backend
checks, five real-RTDB integration checks, 48 rules checks, 81 Android unit tests,
debug lint and app/instrumentation APK builds. Seventeen browser checks cover
320/390/1280 widths, both themes, enlarged text, focus, signup/cancellation/error
recovery, hidden-page polling, manager denial and late workspace responses.
Removing the extra-permissions rejection in an isolated copy makes its security
regression fail. Existing dependency versions were unchanged; the new QR dependency
chain has no reported audit advisories. The web dependency tree still reports 19
advisories in existing packages (nine high, ten moderate).

The combined local working tree has 210 backend passes, 18 failures and five
emulator skips; all 18 AI failures were already present in the pre-edit baseline.
Those unrelated AI edits are excluded from the source-push candidate. Its isolated
backend tree passes all 232 tests, with five emulator skips; its 225 web tests and
production build also pass. The five emulator integrations pass when explicitly
run locally.
The normal public-release gate still rejects the draft. No ADB device was connected,
so native instrumentation execution, actual WebView/browser return and installation
remain pending. Private PayMongo credentials were absent locally; read-only live/test
API probing, a selected real invitation, actual hook delivery and live checkout remain
unverified. This candidate must not be described as production QR Ph activation.

## Payment cleanup candidate — 2026-10-05

The local cleanup separates provider transport, checkout transitions, refund
operations and provider-data validation. It does not enable either rollout flag.
Deploy the backend and portal with the matching debug Android changes before
testing this flow; no source push or production deployment is part of this cleanup.

Checkout claims, stock reservation and operation checkpoints now commit together.
Duplicate requests share a two-minute operation lease. Provider idempotency keys
include mode, child account, business, branch, order and attempt. Intent/method
references are checkpointed before attachment; client keys are never persisted.
Uncertain responses keep the reservation and retry the same operation. Automatic
creation/refund replay stops after 23 hours, before PayMongo's documented 24-hour
idempotency expiry. A protected `reconciliationRequired` marker needs operator
review; do not remove it, release stock or retry with a new key until provider
records have been checked. Unresolved legacy records with no intent reference
also require review. Installation never resets or deletes these records.

Cancellation hides the QR and requests verification. It does not promise immediate
provider cancellation. Stock stays reserved while the intent can accept payment
or is processing. An unattached operation can be cancelled once its lease has
ended; cancelling before creation stores a scope claim that blocks a delayed
POST. Release requires provider-confirmed failure/expiry. A paid result wins over
cancellation, without a second stock decrement. Inactivity activity is recorded
for verified orders; settlement never recovers an explicitly closing business.

Webhook events trigger a provider read. Confirmation checks intent ID, business,
branch, order, attempt, child binding, mode, PHP amount and the successful payment.
Old-attempt events cannot release newer reservations. Each failed reconciliation
backs off independently, allowing other payments to progress. Existing payment
confirmation remains accessible to its enrolled device after plan expiry or
closure; new checkout still requires active access.

Refunds require recent owner authentication and password confirmation in the portal.
An atomic lease prevents concurrent submissions. Retry parameters remain fixed;
pending refunds reconcile through the original intent's payment/refund records.
Order edits are preserved. Failed refunds remain failed, and confirmed refunds
update both receipt and order state. Refunds do not automatically restock inventory.

Payment responses use `Cache-Control: no-store`. PayMongo credentials can only go
to `https://api.paymongo.com`; redirects are blocked. QR display/save/share accepts
only bounded embedded PNG/JPEG data, with native image dimensions limited to
2048 pixels. No remote QR image is fetched. Android now uses the verified checkout
action, keeps processing/cancellation pending, recovers lost responses using the
same order, and ignores responses from reset flows. Its old customer-reported QR
fixtures were updated to match provider confirmation.

Provider contracts checked against [intent states](https://docs.paymongo.com/reference/the-payment-intent-object),
[QR attachment and expiry](https://docs.paymongo.com/docs/payment-acceptance-qr-ph-api),
and [idempotent requests](https://docs.paymongo.com/reference/idempotent-requests).
Actual invitation API availability, real QR Ph acceptance, webhook delivery and
refund behavior still require the separately authorized provider release checks.
Public policies remain draft; payment activation remains disabled.

Cleanup validation: the isolated candidate (excluding unrelated AI edits) passes
259 backend tests; all six emulator integrations pass separately. The 225 web
tests, production web build and three import-boundary checks pass. Eighteen real
portal browser checks include recent-authentication errors, failed refund wording,
preserved order IDs, both themes, contrast and 48px controls. All 48 rules checks
pass with unchanged mirrored rules. Android passes 87 unit tests, debug lint,
instrumentation compilation and both debug APK builds; device execution remains
pending because no ADB device is connected. Replacing the payment service with
the pre-cleanup source in an isolated copy causes all six original security/race
regressions to fail. Normal public publication still rejects the draft.

Evidence: `../verification/payment-cleanup-2026-10-05/` in the shared workspace.
No real invitation, webhook provisioning, payment, refund, business-data change,
device installation, source commit/push or production deployment was performed.
