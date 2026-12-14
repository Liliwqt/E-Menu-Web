# Branch manual payment QR

Implemented locally on 2026-10-29. This is a static merchant QR, separate from PayMongo invitation QR codes and provider-confirmed QR Ph checkout.

## Use

1. An owner or the assigned branch manager opens **More / Settings → Manual payment QR** in the web portal (`/manual-qr/:branchId`). Staff do not have this management capability. The existing **Customer payments** page still restricts PayMongo setup and refunds to owners.
2. Choose one PNG or JPEG under 500 KB, 64–2048 pixels per side. Include the QR's full margin. Enter the recipient/payment label, scan the preview to check the destination, and confirm the scan checkbox.
3. Review and save using the signed-in account password. Replacing and removing the QR also require backend authorization and recent Firebase authentication. A manager cannot change another branch's QR.
4. Online, enrolled Android devices observe their branch's saved QR. **Manual QR** appears as a separate payment choice; an absent, disabled or unreadable record removes that choice. Devices may briefly retain cached data while offline, but new order submission always checks current server state.
5. Customers check the recipient and enter the exact total in their payment app, then choose **I’ve paid · submit for review** or **Pay later at the counter**. The first records `MANUAL_QR / CUSTOMER_REPORTED_PAID`; the second records `COUNTER / PAY_AT_COUNTER`. Staff must check actual payment. No payment provider request, automatic confirmation, PayMongo refund, or subscription change occurs.

The QR uploader targets the web portal in a browser. Native WebView file-picker acceptance has not been verified. Android displays the uploaded QR natively and supports existing local image save/share actions.

## Security and consistency

- Authenticated GET/PUT/DELETE `/api/payments/manual-qr` uses the existing initialized order service's Admin database connection, independently of PayMongo rollout flags. These endpoints are not anonymous upload URLs.
- The backend checks current company ownership or branch manager membership before decoding, and checks membership, subscription, maintenance, lifecycle and tombstones again inside the commit transaction. Reads remain available to owners/managers while subscription access is paused.
- The upload body is bounded before JSON parsing. Only bounded, single-frame PNG/JPEG images are decoded. Pillow fully decodes and re-encodes clean PNG pixels, with orientation applied, transparency composed over white, and metadata removed. SVG, GIF, remote URLs, corrupt input, oversized dimensions and oversized output are rejected. This validates image safety, not whether the merchant owns the payment destination; operators/managers must scan and check it.
- Current settings live at `<company>/branches/<branch>/manualPaymentQr`. Clients cannot write that node. Explicit device reads require an active enrollment matching the company and branch plus an active branch device record. Existing inherited branch-member read permissions remain unchanged; staff can read ordinary branch records but cannot manage the QR through the API or rules.
- Revision comparisons prevent stale uploads/removals from overwriting another user's work. A removal stores a disabled revision without the old image. Audit entries contain actor UID, action and time, without image payloads. Branch deletion naturally removes the QR with its branch data.
- Manual paid reports carry the shown revision. Missing, removed or replaced QRs reject a new report before stock changes commit. Retries of an already committed order return its original result even if the QR has since been removed. A different payment method cannot reuse that order ID. New reports and unpaid orders use the existing server-priced atomic order/stock submission.
- Android keeps order IDs and payment choices on failed/uncertain submission, blocks duplicate taps/method switching after uncertain submission, permits corrections after a definite initial server rejection, and ignores late direct-submission completions after flow reset or authorization loss. It never stamps a manual report `PAID_CONFIRMED`.
- All settings responses are non-cacheable. No QR image is sent to a third-party QR/image service. Manual QR management requires an active branch plan; read-only access does not activate ordering.

Pillow decoding/format guidance: <https://pillow.readthedocs.io/en/stable/reference/Image.html>. Both Python dependency manifests require Pillow 13.x.

## Verification and release boundaries

See `../../verification/manual-qr-2026-10-29/` for check results and the local feature specification at `../../.scratch/manual-payment-qr/spec.md`.

Browser checks run the actual uploader component and API wrapper using mocked auth/network responses, with all external requests blocked. Backend tests use an in-memory Firebase adapter and fake identities; native unit tests and real-device Compose fixtures cover the payment choices. No Android/Firebase emulator is used. The mirrored rules are inspected for consistency but runtime rules enforcement remains untested in this task at the user's request.

Release requires coordinated backend, portal, mirrored rules and debug Android deployment/testing. Real-device display/flow and end-to-end upload-to-device acceptance remain pending an ADB connection and a suitable test environment. Do not use a real payment QR to execute a payment as part of display verification. No provider activation is part of this feature. Public policies remain draft and have not been approved or rewritten by this change.
