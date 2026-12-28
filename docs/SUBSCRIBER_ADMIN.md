# Subscriber administration

`/admin` is a standalone operator page. It uses the portal's Firebase sign-in but does not require a branch. Being a business owner, manager or staff member never grants platform access.

## Enable or revoke access

1. Choose a dedicated, secured operator account. In **Firebase Console → Authentication → Users**, verify the account and copy its **User UID** from the same project as the portal. Do not use the email, project ID or a company ID.
2. On the Railway **backend service only**, set `PLATFORM_ADMIN_UID` to that one case-sensitive UID (letters, numbers, `_` and `-`, up to 128 characters). Never use a `VITE_` variable, client-side role or database rule to grant access. The backend needs its existing Firebase Admin credentials and `FIREBASE_DATABASE_URL`.
3. Optional: set `ADMIN_AI_PHP_PER_REQUEST` to a positive decimal estimate of pesos per allowance request. Omit it to show usage without a cost estimate. This setting has no effect on charges or quotas.
4. After an authorized backend and web release, open `/admin` directly. Check that an unrelated owner is denied, then sign in as the operator and verify the report **without submitting a change**. Both reads and writes require authentication within the last five minutes. Refreshing the report does not extend this window. Confirm again with the same Google account or password when prompted.
5. **Sign out** when finished. **Back to portal** is navigation, not sign-out. To disable access, remove `PLATFORM_ADMIN_UID` and apply the service restart. To replace the operator, change it and restart. For a compromised account, disable it and revoke its Firebase sessions immediately. The API checks token revocation; an already displayed report may remain visible until locked.

## Read the report

- Search by company or branch name or ID. Filter active, trialing, expired, cancelled, missing and blocked records. Dates display in Philippine time. Refresh before acting; this is not a live feed.
- MRR is the sum of current monthly plan prices for active branches across the entire report, not cash collected. Search and status filters do not change this total.
- AI requests show current-period allowance consumption, not tokens. Estimated cost multiplies that count by the configured rate; it is not an OpenAI invoice. Basic has no allowance.
- Activity history shows the newest 100 recorded admin payments, trial extensions and subscription cancellations across all branches. Search can also match the actor UID. It is not a full payment ledger.

## Change a subscription

Confirm both **company and branch IDs**, especially when names repeat. Missing or blocked records require investigation; this page does not bypass closure, maintenance or ownership checks or create missing billing records.

- **Verify payment** only after independently confirming receipt. Select Basic (₱750), Starter (₱1,100) or Premium (₱1,750), enter exactly one month's payment, the original unique reference and a brief verification note. Keep sensitive information out of the note and reference. Owners can see the payment reference. The page records payment; it does not query PayMongo, charge a subscriber or issue a refund.
- Renewing an unexpired active plan at the same tier adds a calendar month to its existing end. An activation or reactivation starts now. **Switching tiers starts a new month immediately and forfeits remaining time, without credit or refund.** Paying during a trial ends it.
- **Extend trial** adds 1–30 days to an eligible original Starter trial, from its current end or now, whichever is later. It does not reset AI usage. Enter a reason.
- Review the proposed change, then confirm once. The backend checks the reviewed revision, eligibility and any global payment reference claim in the same transaction as the update and audit entry. It stores hashes rather than raw verification notes and trial reasons. Business exports mask the admin actor as `platform`.

On a conflict, refresh and compare the current record with activity history. If the connection drops or the session locks during submission, check the result **before** trying again. Never invent a different reference to bypass a duplicate. Do not run the legacy activation CLI concurrently with dashboard changes.

## Local verification and limits

Use a disposable Realtime Database emulator at `127.0.0.1:9000`, never a live database. With project dependencies installed, run from the web repository root:

```sh
export FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000
node --test src/components/admin/subscriberActions.test.js
(cd agent-core && PYTHONPATH=src python -m pytest -q tests/unit/test_admin_changes.py tests/unit/test_subscriber_admin.py tests/integration/test_subscriber_admin_emulator.py)
(cd agent-core && PYTHONPATH=src python -m uvicorn tests.integration.admin_browser_server:app --host 127.0.0.1 --port 8013)
```

In another terminal run `node scripts/verify-subscriber-admin.mjs` with Playwright available. Set `PLAYWRIGHT_MODULE` and `BROWSER_PATH` if needed. The browser fixture uses fake identities, blocks external requests and seeds a new emulator namespace at startup. Restart the fixture before each run; stop both local services afterward.

The report discovers companies and branches with shallow reads, then reads scoped records and aggregate billing, deletion and audit data. Changes use a root database transaction to protect cross-branch uniqueness and consistency. This is designed for occasional operator use; monitor database size, latency and transaction retries as volume grows. No client-side cross-business read permissions are required.
