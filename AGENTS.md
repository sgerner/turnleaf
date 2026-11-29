# Agent Notes

- Run `npm run verify` locally before committing so workflow SHA pin checks (`npm run workflow:check`), read-only static iOS/Android Capacitor manifest checks (`npm run cap:check`), the dependency audit, formatting check, zero-warning `npm run lint`, zero-warning `npm run check`, unit tests, and web build match `CONTRIBUTING.md`, `.github/workflows/ci.yml`, and `.github/workflows/android-release.yml`.
- Run `npm run check` for type checks and `npm run lint` when iterating on Svelte, TypeScript, or script changes (both fail on warnings); import test helpers (`describe`, `it`, `expect`, `bench`, `vi`) explicitly from `vitest` because `tsconfig.app.json` sets `"types": []` and `test.globals` is disabled.
- `RELEASE_NOTES.md` is the canonical release-notes source.
- Keep the `## Unreleased` section current.
- A local git hook amends each commit with a `RELEASE_NOTES.md` update from the commit subject when hooks are installed.
- Use `npm run release:notes` to extract the release body for GitHub releases.
- For Android Java or CodeQL build changes, run `npm run build`, `npx cap sync android`, and `(cd android && ./gradlew :app:compileDebugJavaWithJavac --no-daemon)` locally; CI enforces a clean `git status --porcelain -- android` after `cap sync android`.
- Use `npm run android:verify-release` to verify a signed release APK's signature and SHA-256 digest locally.
- Pin external GitHub Actions in `.github/workflows/` to full 40-character lowercase commit SHAs with `# vX.Y.Z` version comments; run `npm run workflow:check` (included in `npm run verify`) to verify workflow pins and quality gates locally.
- `scripts/github-release.mjs` handles paginated GitHub release preflight deduplication (`preflight`) and staged draft verification/promotion (`publish`), with unit coverage included in `npm run verify` (`scripts/github-release.test.mjs`).
- Run `npm run cap:sync` after Capacitor plugin, `capacitor.config.ts`, dependency, or version changes to synchronize both Android (`android/capacitor.settings.gradle`, `android/app/capacitor.build.gradle`) and iOS (`ios/App/CapApp-SPM/Package.swift`, `ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`, `MARKETING_VERSION`) manifests (`npm run ios:sync` updates iOS only); `npm run cap:check` (included in `npm run verify`) validates iOS and Android manifests and offline `Package.resolved` pins statically without mutating native files, `npm run ios:check` verifies full iOS sync, offline `Package.resolved` pins, and zero git drift (`npm run ios:check` runs unconditionally on `ubuntu-latest` in CI), and use `node scripts/ios-sync.mjs --cache-keys` (`--spm-only` when Xcode is not needed) to compute scoped CI Swift cache keys.
- `scripts/detect-ios-changes.mjs` (`scripts/detect-ios-changes.test.mjs`, included in `npm run verify`; run `node scripts/detect-ios-changes.mjs --base master --head HEAD` locally) gates `macos-latest` jobs (`ios-simulator-build` in `ci.yml` and `analyze (swift)` with `/language:swift` in `codeql.yml`) on changes to `ios/`, `capacitor.config.ts`, iOS scripts, `.github/workflows/`, or Capacitor versions while defaulting to `true` on `workflow_dispatch`, `schedule`, and missing diff bases, and both workflows skip jobs on `pull_request` `closed` events to cancel queued runs immediately.
- On macOS with Xcode installed, run `npm run ios:simulator` to compile the unsigned active-architecture iPhone Simulator `App.app` bundle (`ARCHS=arm64` on Apple Silicon or `ARCHS=x86_64` on Intel Macs with `ONLY_ACTIVE_ARCH=YES`; set `TURNLEAF_IOS_SIMULATOR_ARCHS` to override) with frozen `Package.resolved` package resolution and verify `PrivacyInfo.xcprivacy` and `CFBundleShortVersionString`.
- Android release signing prefers `TURNLEAF_STORE_FILE`, `TURNLEAF_STORE_PASSWORD`, `TURNLEAF_KEY_ALIAS`, and `TURNLEAF_KEY_PASSWORD` environment variables over UTF-8 `android/keystore.properties` (which follows Java `Properties` escaping such as `\\` and leading `\ `); use `npm run android:release -- --no-daemon` for single-use signed builds and never write signing secrets into workspace files in CI.
- Run `npm run verify` for web and static Capacitor manifest quality gates, and run `npm run cap:sync`, `npm run ios:check`, `npm run android:debug`, and `npm run android:lint` when touching Capacitor or native files so local runs match CI.
- Keep changes small and explicit; do not add abstractions unless they solve a real problem.

## Release Policy (All Agents)

- **Merges to `master` do not publish releases.** GitHub Actions builds and publishes an Android APK release only when a clean SemVer tag (`vX.Y.Z`) is pushed (or via manual `workflow_dispatch`).
- **Normal PRs must never bump `package.json` version or finalize `RELEASE_NOTES.md`.** Keep changes under `## Unreleased` in `RELEASE_NOTES.md`.
- **When to cut a release:** Only when `## Unreleased` contains user-facing `feat:` or `fix:` changes. Do **not** cut releases for Dependabot/dependency bumps, CI/workflow tweaks, refactors, or docs alone—they ride along in the next real release.
- **How to cut a release (no human interaction required):** From a clean, up-to-date `master` branch, run:
  - `npm run release:cut -- minor` when `## Unreleased` includes any user-facing `feat:` change
  - `npm run release:cut -- patch` when `## Unreleased` includes only user-facing `fix:` changes
    This bumps `package.json`, finalizes `RELEASE_NOTES.md`, runs `npm run ios:sync`, commits `chore(release): vX.Y.Z`, creates tag `vX.Y.Z`, and pushes `master` + tag to trigger the signed APK release.
