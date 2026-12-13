# Security

- Native auth keys never enter localStorage, SQLite, diagnostics, or logs.
- Native credentials use `@aparajita/capacitor-secure-storage`: Android AES-GCM with a Keystore key and iOS Keychain without iCloud synchronization.
- API keys use the `x-api-key` header and are not placed in Kavita cover or download URLs.
- EPUBs and SQLite live in app-private storage.
- Android backup and device-transfer extraction are disabled for app data so downloaded books, cached covers, and local reading state are not copied into Android cloud backup.
- The Android `FileProvider` is not exported and is limited to a private cache subdirectory.
- The application CSP disallows inline scripts, objects, forms, arbitrary script origins, and remote HTTP/HTTPS image, media, style, and font sources, scoping `blob:`, `data:` media/image/style/font sources, and `base-uri 'self'` to same-origin app and unpacked EPUB resources (`https://localhost` on Android and `capacitor://localhost` on iOS).
- EPUB rendition iframes omit `allow-scripts`; spine hooks sanitize chapter markup, subresource attributes, inline styles, and packaged stylesheets (after normalizing CSS tokens and escapes) and prepend a local-only chapter CSP before `iframe.srcdoc` serialization, with rendition content hooks kept as idempotent defense in depth. Remote `<a href>` values never survive sanitization; an absolute credential-free `http:`/`https:` link keeps only an inert, re-validated `data-turnleaf-external-href` value, and activating it opens nothing until the reader confirms a dialog that names the destination host.
- The chapter CSP retains `default-src 'none'`, `script-src 'none'`, `connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`, `form-action 'none'`, `manifest-src 'none'`, and `worker-src 'none'` (while `<iframe sandbox="allow-same-origin">` omits `allow-forms` and pre-render sanitization removes `<form>` elements, covering `<meta>` CSP delivery where `form-action` is ignored), permitting only the local capabilities sanitized EPUBs require: `base-uri 'self'` for `epub.js` section base resolution; `style-src 'self' 'unsafe-inline' data: blob:` for sanitized `<style>` blocks, author inline `style` attributes, `epub.js` theme/column pagination styles, and sanitized `blob:`/`data:` stylesheets; and `font-src`, `img-src`, and `media-src` `'self' data: blob:` for packaged archive fonts, images, and audio/video unpacked into same-origin `blob:` or allowlisted `data:` URLs while blocking all remote `http:`/`https:` targets.
- `allow-same-origin` is required for semantic range/CFI access. With scripts disabled, book content cannot execute code through that origin.
- External navigation passes the explicit `http:`/`https:` validator (`parseExternalLinkUrl`) at sanitization, at activation, and again before launch, and requires a user confirmation before the app shell (never the sandboxed chapter iframe) hands the URL to the system browser as a `target="_blank"` `noopener noreferrer` navigation.
- Kavita HTML descriptions must be passed through DOMPurify before rendering. No component currently renders server HTML.
- Diagnostics must redact `x-api-key`, authorization values, auth query parameters, and secure-storage contents.

HTTP Kavita servers are supported only after a visible warning. Android and iOS transport policy must allow HTTP globally at the native layer, so the UI gate is a product control rather than a cryptographic boundary. HTTPS is the secure configuration.

Browser preview stores its development-only auth key and local database in localStorage. Use the native Android or iOS app for secure credential storage.

Use a dedicated non-administrator Kavita user for Turnleaf. Grant that user access only to the book libraries needed on the device, then create the auth key from that account. A Kavita auth key lets third-party apps act as that Kavita user, so an administrator key has administrator-level blast radius if it is stolen.

Pull requests run formatting, linting, type checking, unit tests, production build, iOS Capacitor sync and manifest checks (`npm run ios:check` on Linux), Gradle Wrapper validation (the pinned wrapper-validation action plus `scripts/android-build.mjs` checks of the official binary distribution checksum and wrapper JAR SHA-256), Gradle dependency lockfile and SHA-256 verification (`npm run android:check` across settings, buildscript, app, and Capacitor subproject lockfiles alongside Gradle's strict `android/gradle/verification-metadata.xml` checksum enforcement), Android debug build and lint, emulator reading journey, production/build dependency audits, and dependency review. CI creates Gradle dependency graph artifacts with `contents: read`; the privileged `workflow_run` submit workflow accepts only successful CI runs caused by pushes to this repository's `master` branch. Always-evaluated checkout-free `ci-gate`, `codeql-gate`, and `dependency-review` checks (scoped to `actions: read` without `contents: read`) enforce these required results across pull-request opens, synchronizations, base-branch retargets, and metadata edits while cancelling and skipping closed pull-request runs. JavaScript/TypeScript and Java/Kotlin CodeQL run on pull requests and master pushes. Swift CodeQL uses a stub web directory with `TURNLEAF_REUSE_WEB_BUILD=true` on every `master` push, weekly schedule, and manual dispatch; pull-request Swift analysis and the unsigned iOS Simulator build run when iOS-related paths, workflows, or Capacitor packages change. Dependabot monitors npm, GitHub Actions, Android Gradle (CI fails closed until `npm run android:lock` refreshes lockfiles and `./gradlew --write-verification-metadata sha256` inside `android/` refreshes `android/gradle/verification-metadata.xml` after manifest updates), and iOS Swift Package Manager pins in `Package.resolved`.

Android release APKs are built in `build-release-apk` without a restored Gradle cache so dependencies are downloaded cleanly and verified against `android/gradle/verification-metadata.xml` SHA-256 checksums before signing. Signed release APKs are verified in CI with `scripts/verify-release-apk.mjs` (`apksigner` against `minSdkVersion` 24 explicitly pinned via `--cert-sha256` in both CI verifier steps to Turnleaf's production signing certificate SHA-256 `062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c`, plus `aapt2 dump badging` checks for `package: name='app.turnleaf.reader'`, non-debuggable manifest flags, and release `versionCode`/`versionName`), bound to immutable SHA-256 and version workflow outputs, signed with OIDC-backed GitHub Artifact Attestations, and published alongside `app-release.apk.sha256` and `app-release.apk.intoto.jsonl`. Verify a downloaded `app-release.apk` before installing using the 40-character `Tested revision` SHA from the GitHub release notes (set `SOURCE_REF="refs/tags/<tag>"` for SemVer tag releases such as `refs/tags/v0.4.2`, or `SOURCE_REF="refs/heads/master"` for manual `master` dispatches such as `v0.3.5+282`) and confirm the signer `certificate SHA-256 digest` (`Signer #1` or `V2 Signer:`) matches `062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c`:

```bash
sha256sum --check app-release.apk.sha256

TESTED_REVISION="<40-char-tested-revision-sha>"
SOURCE_REF="refs/heads/master"

# Online check (confirms current repository ownership via the GitHub API):
gh attestation verify app-release.apk \
  --repo sgerner/turnleaf \
  --signer-workflow "sgerner/turnleaf/.github/workflows/android-release.yml@${SOURCE_REF}" \
  --source-ref "$SOURCE_REF" \
  --source-digest "$TESTED_REVISION" \
  --deny-self-hosted-runners

# Local-bundle check using the attached Sigstore bundle instead of fetching the attestation from GitHub:
gh attestation verify app-release.apk \
  --bundle app-release.apk.intoto.jsonl \
  --repo sgerner/turnleaf \
  --signer-workflow "sgerner/turnleaf/.github/workflows/android-release.yml@${SOURCE_REF}" \
  --source-ref "$SOURCE_REF" \
  --source-digest "$TESTED_REVISION" \
  --deny-self-hosted-runners

apksigner verify --min-sdk-version 24 --print-certs app-release.apk
```

For air-gapped verification, export the trust roots on a connected machine with `gh attestation trusted-root > trusted_root.jsonl`, transfer that file alongside the APK and bundle, and add `--custom-trusted-root trusted_root.jsonl` to the local-bundle command above. Refresh the trusted-root file when importing new signed material, as described in [GitHub's offline verification guide](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/verify-attestations-offline).

Pinning `--signer-workflow` (`@refs/heads/master` or `@refs/tags/<tag>`), `--source-ref`, and `--source-digest` rejects feature-branch OIDC certificates and mismatched commit digests. Per the `gh attestation verify` manual, `--bundle` validates `--repo` only against the repository and owner names recorded at signing time and cannot detect later renames or name reuse; run the online check (without `--bundle`) when network access is available to confirm current ownership. Releases through `v0.3.5+271` predate provenance attestations (`sha256sum` and `apksigner` only), and `v0.3.5+282` through `v0.4.0` support online attestation verification only because `app-release.apk.intoto.jsonl` was not attached to those releases.

From a local checkout, `npm run android:verify-release -- app-release.apk` runs the same pinned certificate and manifest badging checks (pass `--version-name <X.Y.Z>` when verifying a clean SemVer tag release; `--cert-sha256` / `ANDROID_EXPECTED_CERT_SHA256` and `--allow-any-cert` / `ANDROID_ALLOW_ANY_CERT=true` are for local test keystores only).

Android release signing secrets (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) are isolated in the protected `android-release` [GitHub deployment environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) restricted to `master` and `v[0-9]*.[0-9]*.[0-9]*` (with zero required human reviewers so unattended `npm run release:cut` releases continue to publish automatically). In `.github/workflows/android-release.yml`, only `build-release-apk` targets `environment: android-release` while `attest-release-apk` and `publish-github-release` stay outside that environment; `Restore signing key` decodes `ANDROID_KEYSTORE_BASE64` with strict `base64 --decode` (without `--ignore-garbage` or `-i`) and `Clean up signing files` shreds temporary signing files under `if: always()`. Static workflow audits (`npm run workflow:check`) fail closed if `build-release-apk` omits `environment: android-release`, if any other job or workflow references `ANDROID_KEYSTORE_*` / `ANDROID_KEY_*` secrets or `environment: android-release`, or if `base64` passes `--ignore-garbage` / `-i`.

EPUB.js's transitive `@xmldom/xmldom` dependency is overridden to patched release 0.9.12. Run `npm run security:audit` for both reports. Production advisories fail verification at any severity. The full lockfile audit reports every advisory and fails verification on high or critical findings.
