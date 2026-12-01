# Security

- Native auth keys never enter localStorage, SQLite, diagnostics, or logs.
- Native credentials use `@aparajita/capacitor-secure-storage`: Android AES-GCM with a Keystore key and iOS Keychain without iCloud synchronization.
- API keys use the `x-api-key` header and are not placed in Kavita cover or download URLs; native API, cover, and EPUB download requests enforce same-origin redirect limits, strip fragments, block HTTPS-to-HTTP downgrades before forwarding credentials, allowlist outbound transfer headers, and stream `.partial` staging files inside canonical non-symlink app-private directories.
- EPUBs, cached covers, and SQLite live in app-private storage, and merged Android manifests declare only `INTERNET` and `ACCESS_NETWORK_STATE` with zero external storage permissions across Android 7 through 16.
- Android backup and device-transfer extraction are disabled for app data, and iOS marks downloaded `books/` and `covers/` directories excluded from backup, so downloaded books, cached covers, and local reading state are not copied into cloud backup.
- The Android `FileProvider` is not exported and is limited to the private `shared/` cache subdirectory used only when staging temporary Markdown note exports for the system share sheet; iOS exports staged Markdown copies via `UIDocumentPickerViewController` or `UIActivityViewController` and removes staged files immediately after completion.
- The application CSP disallows inline scripts, objects, forms, and arbitrary script origins.
- EPUB rendition iframes omit `allow-scripts`; content hooks remove scripts, nested frames, objects, embeds, and forms and block external link activation.
- `allow-same-origin` is required for semantic range/CFI access. With scripts disabled, book content cannot execute code through that origin.
- External navigation must pass an explicit `http:`/`https:` validator and user action before a system browser is added.
- Kavita HTML descriptions must be passed through DOMPurify before rendering. No component currently renders server HTML.
- Diagnostics must redact `x-api-key`, authorization values, auth query parameters, and secure-storage contents.

HTTP Kavita servers are supported only after a visible warning. Android and iOS transport policy must allow HTTP globally at the native layer, so the UI gate is a product control rather than a cryptographic boundary. HTTPS is the secure configuration.

Browser preview stores its development-only auth key and local database in localStorage. Use the native Android or iOS app for secure credential storage.

Use a dedicated non-administrator Kavita user for Turnleaf. Grant that user access only to the book libraries needed on the device, then create the auth key from that account. A Kavita auth key lets third-party apps act as that Kavita user, so an administrator key has administrator-level blast radius if it is stolen.

Pull requests run formatting, linting, type checking, unit tests, production build, iOS Capacitor sync, manifest, and `Package.resolved` lockfile verification (`npm run ios:check` on Linux), Android debug build, Android lint (`npm run android:lint`), Android emulator reading journey, production and build dependency audits, and dependency review, while `master` pull requests (including stacked branches when GitHub retargets their base branch to `master`), `master` pushes, manual `workflow_dispatch`, and weekly scheduled runs execute CodeQL analysis for JavaScript/TypeScript and Java/Kotlin; when `ios/`, `capacitor.config.ts`, iOS scripts, workflows, or Capacitor versions change (as well as on manual `workflow_dispatch` and weekly scheduled CodeQL runs), CI and `master` CodeQL also run the unsigned macOS iOS Simulator build with frozen SwiftPM resolution and Swift CodeQL analysis (`analyze (swift)` under `/language:swift`). Dependabot monitors npm, GitHub Actions, Android Gradle, and iOS Swift Package Manager pins in `ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`.

Android release APKs are verified in CI with `scripts/verify-release-apk.mjs` (`apksigner` against `minSdkVersion` 24 explicitly pinned via `--cert-sha256` in both CI verifier steps to Turnleaf's production signing certificate SHA-256 `062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c`, plus `aapt2 dump badging` checks for `package: name='app.turnleaf.reader'`, non-debuggable manifest flags, and release `versionCode`/`versionName`), bound to immutable SHA-256 and version workflow outputs, and signed with OIDC-backed GitHub Artifact Attestations before publication. Verify a downloaded `app-release.apk` before installing and confirm the signer `certificate SHA-256 digest` (`Signer #1` or `V2 Signer:`) matches `062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c`:

```bash
sha256sum --check app-release.apk.sha256
gh attestation verify app-release.apk \
  --repo sgerner/turnleaf \
  --signer-workflow sgerner/turnleaf/.github/workflows/android-release.yml \
  --deny-self-hosted-runners
apksigner verify --min-sdk-version 24 --print-certs app-release.apk
```

From a local checkout, `npm run android:verify-release -- app-release.apk` runs the same pinned certificate and manifest badging checks (pass `--version-name <X.Y.Z>` when verifying a clean SemVer tag release; `--cert-sha256` / `ANDROID_EXPECTED_CERT_SHA256` and `--allow-any-cert` / `ANDROID_ALLOW_ANY_CERT=true` are for local test keystores only).

EPUB.js's transitive `@xmldom/xmldom` dependency is overridden to patched release 0.9.12. Run `npm run security:audit` for both reports. Production advisories fail verification at any severity. The full lockfile audit reports every advisory and fails verification on high or critical findings.
