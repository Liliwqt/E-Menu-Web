# E-Menu website downloads

Sign-in, registration and the portal header use the same release list. Android 9+ browsers get the signed APK directly. Other devices see a picker with only reviewed downloads. An unavailable or unknown system never silently downloads the APK. The embedded Android WebView has no download action.

## Desktop releases

Keep `linux` and `windows` in `src/lib/appReleases.js` set to `null` until each installer is individually reviewed and published. A local build or CI success alone is not release approval. Verify the package, publisher/signature, target OS and CPU, installation, launch, registration, ordering and upgrade on the intended system. Archive the exact tested binary. With approval, publish it on `Liliwqt/E-Menu` at a version tag tied to the reviewed revision. Do not link a draft, latest-release page, or job artifact.

Replace only the corresponding `null` with `{ url, sha256, verified: true }`. Use the lowercase SHA-256 of the exact binary, and a direct URL starting with `https://github.com/Liliwqt/E-Menu/releases/download/vX.Y.Z/`:

- `windows`: `E-Menu-X.Y.Z-windows-x64.msi` (Windows 10/11 x64)
- `linux`: `E-Menu-X.Y.Z-linux-amd64.deb` (Ubuntu 24.04 amd64; older releases lack required t64 packages)

Use matching numeric versions for the tag and filename. Set an entry back to `null` to withdraw it and rebuild. Direct download requires compatible browser signals; generic Linux, unsupported or missing CPU information, and denied architecture hints use explicit selection. Client hints are not proof of compatibility. When multiple downloads are available, the arrow next to a direct link opens all choices.

## Building the portal

Run `npm test`, `npm run build`, then `node scripts/check-app-download.mjs`. The Hosting predeploy check validates the pins against the built JavaScript and downloads each public attachment anonymously to check its SHA-256. It cannot replace package signature verification or device testing. Keep all installers out of `public` and `dist`. The separate public policy guard still applies.

## Replacing the Android release

1. In the Android repository, use the existing private signing configuration and build from the reviewed revision with no company or branch defaults:
   ```sh
   ./gradlew -PcompanyId= -PbranchId= -PadminPanelUrl=https://touch-menu-web.online :app:assembleRelease
   ```
2. Verify release BuildConfig has empty `DEFAULT_COMPANY_ID` and `DEFAULT_BRANCH_ID`. Check `aapt dump badging` for `com.example.androidkiosk`, the expected version, supported Android SDK and no debuggable or test-only flag. Run `apksigner verify --print-certs` on the APK. The signing certificate SHA-256 must match the established release: `2bf3353fa3d47aa9b9b82c90ce400031f5c5a1ebb8451a2074b7d254c41e0717`. Do not use debug, unsigned or preconfigured builds.
3. Archive the exact reviewed binary privately. Compute `sha256sum` on it, not on the certificate. With release approval, publish it on `Liliwqt/E-Menu` under a new version tag at the reviewed commit. Update the direct asset URL and digest in `src/lib/androidRelease.js`. Use `E-Menu-X.Y.Z.apk` (`E-Menu-X.Y.apk` is also accepted when the patch is zero). Update the minimum Android version in `src/lib/appDownloads.js` if necessary.
4. Build, run the download check and verify a browser download with `scripts/verify-app-download.js` against `node scripts/web-design-preview.mjs`. The verifier accepts a fresh local Playwright page. These checks do not deploy anything or replace device installation testing. Public distribution requires separate approval.
