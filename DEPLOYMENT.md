# E-Menu deployment and security checklist

This is an operator checklist, not evidence of a live release. Keep Firebase and Railway. The linked web repository can deploy the backend on a push to `main`; saving Railway variables can also restart it. Treat both as production changes. Review the exact revision, approver and rollback plan first. A local web build is not a Hosting or database release.

## 1. Separate environments and narrow privileges

- Use separate Firebase projects, Railway environments, provider credentials and webhook secrets for staging and production. For staging, explicitly select the staging API origin, Firebase config, database URL and browser origin. Use synthetic orders; never copy production identities, QR images or payment records into fixtures.
- Require MFA for operators, restrict who can edit secrets or approve deployments, protect `main`, and require checks on the actual release revision. Remove old collaborators and unused keys. Scope CI for Hosting separately from database policy changes.
- Use a dedicated service identity, not a developer's personal key or a project Owner/Editor grant. Inventory permissions for revoked-token checks, RTDB transactions and each optional job. Firebase Admin access can bypass client rules: rules do not isolate one merchant from another inside the server. Verify the project ID and database URL match, enforce membership and enrollment server-side and test cross-branch denials.
- Prefer short-lived credentials where supported by the runtime and tested by this app. If a JSON key is necessary, store it only in restricted service variables. Never include secrets in `VITE_*`, Android resources, logs, tickets or build artifacts. For planned rotation, issue a replacement, verify the affected operation, revoke the old credential and check audit logs. For suspected exposure, revoke or contain immediately, investigate access and replace dependent secrets.

## 2. Configure the Railway service

Use `agent-core` as the service root. [Railway configuration](agent-core/railway.toml) starts Uvicorn on `$PORT` and probes `/health`. No separate SQL database is required.

| Setting | Operational requirement |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_DATABASE_URL` | Configure the dedicated Firebase identity and the exact RTDB URL for order, entitlement, lifecycle and payment services. A booted process does not prove they are available. |
| `TOUCHORDERS_ENVIRONMENT` | Verify the detected environment or explicitly select `production` or `staging`. Never use development defaults on a public deployment. |
| `TOUCHORDERS_CORS_ORIGINS` | Comma-separated exact HTTPS origins, without paths or trailing slashes. Production/staging strip `*`; absent usable entries default to `https://touch-menu-web.online`, `https://device-streaming-ded679cd.web.app` and `https://device-streaming-ded679cd.firebaseapp.com`. An explicit list replaces defaults. Do not add localhost to production. CORS is not authentication. |
| `OPENAI_API_KEY` | Optional. Absence disables AI, not ordering. Staging/production require the official `https://api.openai.com/v1` endpoint. Confirm model access, schema compatibility, price and budget alerts separately before enabling real requests. See [AI security](docs/AI_SECURITY.md). |
| `PAYMONGO_ONBOARDING_ENABLED`, `PAYMONGO_LINKED_ACCOUNTS_ENABLED` | Default **off**. Keep off until separately approved. Follow [PayMongo onboarding](docs/PAYMONGO_ONBOARDING.md) for provider settings, isolated acceptance, webhook verification and reconciliation. [Manual QR](docs/MANUAL_PAYMENT_QR.md) is a separate, unverified flow. |
| Mail, backup and export settings | Follow [Lifecycle operations](docs/LIFECYCLE_OPERATIONS.md). Keep storage private, restrict the encryption key separately, set expiry, and rehearse an isolated encrypted restore with tombstones and holds. Keep destructive jobs disabled until approvals, restore evidence and dry-run review are complete. |

## 3. Verify before rollout

1. Run web tests, the production build, backend unit tests and Android debug tests/builds. Compare all RTDB policy mirrors. Before a rules change, run the separate rules and integration checks in an approved isolated environment. A byte comparison does not test enforcement. Device access uses enrollment records, not hardcoded UIDs in rules.
2. For the portal set the non-secret `VITE_API_BASE_URL` to the intended HTTPS backend and verify Firebase configuration **at build time**. From this web repository (never its parent or the Android project), run `npm run build` and `npm run check:public-release`. Draft policies block normal publication. Review Hosting and database policy as separate release targets; do not bundle an unreviewed rules change with a UI release.
3. Rehearse a coordinated backend, policy, portal and Android rollout. Check compatibility with installed clients, first using a staging branch. Test WebView sign-in, image selection and QR upload, error recovery, payment labels, interrupted submissions, Back/Close and same-order retries on physical devices. Do not grant staff payment-confirmation authority. If a device restarts after a lost response, staff must reconcile the original order and merchant account **before** starting a replacement; the device lock is in memory only.
4. After an authorized release, verify the Railway revision, Firebase project and Hosting asset hash on each expected domain. Inspect actual HTML and asset headers: HTML must revalidate; hashed assets can be immutable. Check framing is denied, MIME sniffing is disabled and browser permissions are restricted. The baseline CSP is not a full script allowlist. Test a stricter policy in report-only mode first, including Firebase Auth, RTDB WebSockets and the embedded WebView.

## 4. Monitor the right signals

| Check | Interpretation |
| --- | --- |
| `GET /health` | Process liveness only. Do not use it as proof that checkout works. |
| `GET /health/orders` | Expect 200 for the configured order service and database; investigate repeated 503s immediately. |
| `GET /health/ready` | AI diagnostic; inspect the JSON, not just HTTP 200. `configured` is not provider success. A fresh or idle instance can be `degraded` without a successful request in the last 15 minutes. Do not generate paid requests as uptime probes. |
| `GET /health/payments` | 503 can be expected when verified checkout is disabled. A healthy response does not prove settlement or webhook delivery. |
| `POST /api/ai/analysis` | Missing bearer credentials should return 401 when identity verification is configured. `/api/ai/chat/completions` is retired (410). Never send tokens in URLs. |

Alert on sustained order errors and latency, repeated authentication failures, overdue reservations, unmatched provider events, unresolved refunds, failed backups and abnormal provider spend. Keep event categories, opaque correlation IDs and durations; exclude request bodies, tokens, payment links, customer names, AI prompts and QR data. Review access-log query strings and retention. Add edge throttling with separate webhook capacity and verify it does not interfere with legitimate retries. Evaluate App Check in monitoring mode for each supported client before enforcement; accepting a header is not proof of validation.

If a release fails, stop expanding rollout, restore the last compatible revision/configuration and recheck order readiness. Preserve receipts, request IDs, leases and reconciliation records. Do not replay uncertain payments, restore stale database snapshots over new orders or loosen database rules to make an old client work. Escalate unresolved settlements for operator review.

## Follow-up engineering priorities

1. Replace whole-database manual QR preflight reads with scoped membership, branch and QR reads. Preserve the atomic authorization/revision recheck on save. Measure transaction sizes and contention before considering a database migration.
2. Separate privileged lifecycle maintenance from public request handling. Validate reduced grants and restore drills before removing existing permissions. Review dependency advisories against the release lockfiles and test targeted upgrades separately.
3. Add a read-only order reconciliation view for staff, with the short order number, time, amount and evidence source. Evaluate restart recovery using a minimal, device-bound pending-order reference and authorized server lookup, not a locally trusted paid flag. Never store customer details or QR images in a recovery marker.
