# E-Menu backend hardening integration

Status: **local review candidate, not deployed**. All runtime checks used synthetic data and loopback services. No production database reads, real payment calls, changes to the user's workstation, GitHub pushes, or deployments were made.

## Provenance

Base: `Liliwqt/E-Menu-Web@cebe49a4c7a3e9eefa788faada7f19b502be586c`.

- Access: final commit `62575e64e92c5326c6ac5ae4a6c8a42465029105`, base-to-commit diff SHA-256 `2862d16824f74a0786a63e25dd7d3244227212d2266c8a42cf4529d19f7c0e02`.
- QR: the single verified QR patch, SHA-256 `62c0e9640d92af9b7263f1b7b231cefced89a07ca4b01fd4353efb1eaf3eaaae`.
- Counter orders and stock: commit pair `7804d7bcc6380e1e0f1dabd160f3fa64c40e1873` then `c109c0bad787ba814d1787bbd0efcc3353de4d09`, source patch SHA-256 `8faeb4288f03b695d9b5c1a01466e9da815a6bc7f0aef820dabf30fe7ba62fa9`.
- Integration aligns new stock API authority to the company owner or the branch's current manager/staff membership; verifies cold portal signup using the actual workspace helpers; and grants read-only stock discrepancy access to the owner and currently assigned branch manager. Kiosks, ordinary staff, stale managers, and managers from other branches cannot read the discrepancy queue. Portal/browser clients cannot change it.

## What changed

- Order retries bind the original intent to an order ID. An exact retry can recover an existing receipt without using stock again; a changed cart is not silently accepted as an earlier sale.
- Staff stock adjustments and audit records commit in a server transaction. Restock adds to the current quantity. A stale recount is rejected; retrying the same successful adjustment does not add more stock.
- A QR hold records only stock actually deducted from a particular inventory record. Settlement restores proven stock once. When a legacy hold or a replaced record makes the quantity unsafe to restore, the system records a read-only stock review instead. A bound device can still recover its own pending payment after disable/expiry. An inactive device cannot create a new checkout or cancellation entry.
- Branch members read explicitly authorized resources, not whole branches with private payment data. The portal changes team membership atomically, including manager handovers. Device enrollment updates both canonical records together; disabling a device does not require an active plan and preserves the device ID and branch association.

## Verification

- 467 Python unit tests passed, including a combined QR/restock case verifying that unknown inventory fields and the reservation's identity survive a staff stock adjustment and a later settlement.
- All 7 Python integration tests passed against local Firebase Realtime Database, including forced checkout/stock contention and simulated payment operations.
- 246 JavaScript tests passed with the local access rules suite enabled. Included real portal workspace creation, trial setup, cold read, adding a new branch, normal staff operations, manager change and team boundaries, protected stock-review scope, and device registration/disable/re-enable.
- The Vite build passed with the inventory endpoint and Firebase database set to loopback. That build is a test output, not a production release asset.
- The real-browser loopback workflow passed for owner, manager, staff, and signed-out public pages. The fixture drops a successful stock-save response, and the exact retry adds stock only once.

To repeat: use a disposable RTDB emulator bound to `127.0.0.1:9000`, the test-only demo namespaces, locked npm dependencies, and Python 3.12 with `agent-core[dev]`. From the worktree run `FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000 npm test`; from `agent-core` run `PYTHONPATH=src:. python -m pytest -q -p no:cacheprovider tests/unit` and the same command for `tests/integration` with the emulator variable set. Use a clean environment without production credentials or inherited proxy settings. No Google login or real gateway was tested.

## Rollout gates (not performed)

1. **Keep the patch out of the production branch until approved.** A web repo push can trigger Railway. Validate from a separate staging project and known synthetic identities; do not treat source/loopback evidence as evidence of what live services enforce.
2. **Put the backend endpoint in staging before switching the portal.** Verify the stock route, a receipt retry, stale recount behavior, pending payment completion, and unavailable backend behavior through the assembled staging bundle. Avoid mixing old and new QR settlement workers; older workers do not use the protective stock ledger. Provide an approved operator process for reconciling the review queue before letting it accumulate.
3. **Roll out access rules and portal compatibly.** The older portal writes enrollment and team data as separate updates; those writes can be denied by the new invariants. Coordinate cutover and force a reload of older management tabs. Check owner onboarding, staff operations, manager handover, device disable after expiry, and same-device pending recovery. Sync desktop/mobile repository rules fixtures to the accepted policy in their own authorized work.
4. **Retire remaining legacy stock writers before claiming all stock writes are transactional.** The new Adjust/Restock screen uses the backend, but older cached portals, maintenance tools, and menu inventory synchronization/rename/initialization still use direct database paths. The patch leaves those permissions intact intentionally so it does not break menu maintenance. Audit those paths, migrate or constrain them compatibly, then verify the cutover, cache behavior and stock contention in staging. Historical dashboard inventory logs remain a compatibility mirror; the server-written audit is authoritative.
5. **Use deliberate migration for mismatched records and transfers.** Old partial membership/enrollment records should be reviewed and repaired in staging. Changing an existing device to another branch through the portal is deliberately not supported by these rules; drain or reconcile its pending payments before any separately authorized transfer. Existing owner/staff/manager authority must match the canonical company and branch records.
6. **Plan rollback of related pieces together.** Preserve the stock ledger, payment/receipt linkage, and audit records. Do not replay customer actions to repair differences. Review root-transaction latency and contention on appropriately sized staging data before rollout.
