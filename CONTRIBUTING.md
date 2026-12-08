# Contributing to Turnleaf

Turnleaf is an offline-first Capacitor app. Contributions are easiest to review when each pull request solves one problem and includes the smallest useful test or validation record.

## Start from a clean checkout

The project uses Node.js 22 in CI. Use the checked-in `.nvmrc` with nvm, fnm, or another version manager when available.

```bash
git clone https://github.com/sgerner/turnleaf.git
cd turnleaf
nvm use 2>/dev/null || true
npm ci
npm run verify
```

`npm ci` installs the dependencies and enables the repository's release-note hook through `postinstall`. If a tool or IDE changes the Git hooks path, restore it with:

```bash
npm run setup:hooks
git config core.hooksPath
```

The expected hooks path is `.githooks`.

## Choose a development loop

For browser UI work, start Vite and use the fast test loop:

```bash
npm run dev
npm run test:watch
```

For realistic onboarding, download, and reader work, start the local Kavita fixture. Docker is optional for browser-only work:

```bash
npm run dev:kavita
npm run dev
```

Open [dev/README.md](dev/README.md) for the first-time Kavita setup. Stop the container when finished with `npm run dev:kavita:down`; use `npm run dev:kavita:logs` when diagnosing startup or scan issues.

The single contributor command is:

```bash
npm run verify
```

It runs workflow action SHA pin verification (`npm run workflow:check`), read-only static iOS and Android Capacitor manifest validation (`npm run cap:check`), the production dependency audit, formatting check, lint, type check, unit tests, web build, and the library benchmark smoke check (`npm run benchmark:library -- --mode smoke`). Run `npm run benchmark:library` for a single-run full baseline (or pass `-- --watch` for watch mode), and run `npm run format` only when you intend to rewrite formatting.

## Android validation

Android development requires Android Studio or the command-line SDK, API 36, Build Tools, Java 17 or newer, and an emulator or USB device. The CI and release runners use Java 21.

```bash
npm run android:doctor
npm run android:check
npm run android:debug
npm run android:lint
adb devices
npm run android:smoke
npm run android:journey
```

`android:check` verifies the Gradle Wrapper (`-bin.zip` `distributionSha256Sum` and `gradle-wrapper.jar` SHA-256), validates tracked Gradle dependency lockfiles (`android/settings-gradle.lockfile`, `android/buildscript-gradle.lockfile`, `android/app/gradle.lockfile`, and `android/gradle/dependency-locks/*.lockfile`), enforces a clean `git status --porcelain -- android` after `cap sync android`, and resolves all locked Gradle configurations without writing locks. When updating Gradle plugins, Android dependencies, or Capacitor packages (including Dependabot Gradle manifest PRs), regenerate and commit the lockfiles with `npm run android:lock`.

`android:smoke` installs the debug APK as `app.turnleaf.reader.debug`, starts the app, and checks that its process stays alive. The `.debug` application ID lets it run alongside a signed production install. `android:journey` runs the local-fixture onboarding, download, offline read, restart, and progress-sync check; it clears app data on the selected emulator so every run starts at onboarding. Both commands select a sole ready device automatically. Set `ANDROID_SERIAL` when multiple devices are connected; the journey requires an emulator. These checks do not replace the manual accessibility, offline, network-isolation, or feature pass in [DEVICE_VALIDATION.md](DEVICE_VALIDATION.md).

To open Android Studio or Xcode, use `npm run android:open` or `npm run ios:open`. Both commands load an optional local `.env` when present; copy `.env.example` to `.env` only when you need to set a tool path or a remote development-proxy origin. Never commit `.env`, signing files, SDK paths, credentials, or downloaded library data.

## Open a pull request

1. Create a branch from the current `master` branch with a short `feature/` or `fix/` name.
2. Keep the PR narrow. Separate UI, data, native, documentation, and dependency changes when they can be reviewed independently.
3. Add or update a focused test for behavior that can be exercised in Node or the browser.
4. Run `npm run verify` (which includes `npm run cap:check` for read-only iOS and Android Capacitor manifest validation) and `npm run ios:check` (`npm run cap:sync` updates both Android and iOS Capacitor manifests when Capacitor packages, `capacitor.config.ts`, or `package.json` versions change, while `npm run ios:sync` updates iOS only); run `npm run android:check` (`npm run android:lock` when Android or Capacitor dependencies change), `npm run android:debug`, `npm run android:lint`, `npm run android:smoke`, and `npm run android:journey` on Android and `npm run ios:simulator` on macOS for native or Capacitor changes when the toolchains and emulator are available.
5. For UI changes, test at narrow and large viewport sizes and attach a screenshot or short recording.
6. For Android behavior, record the device/emulator, OS version, commit, and manual results using [DEVICE_VALIDATION.md](DEVICE_VALIDATION.md); for iOS device checks, use [IOS_BUILD.md](IOS_BUILD.md).
7. Describe the user-visible behavior, test commands, and any platform limitation in the PR body. The pull-request template includes the expected checks.

GitHub Actions runs the web quality gates, iOS Capacitor sync and manifest checks on Linux (`npm run ios:check`), Gradle Wrapper validation and Android Gradle lockfile/wrapper verification (`npm run android:check`), Android debug build and lint with clean `git status --porcelain -- android` verification after Capacitor sync, and the Android emulator reading journey. An always-evaluated checkout-free `ubuntu-latest` `ci-gate` runs on every push and pull request alongside `codeql-gate` and the `dependency-review` gate job (`if: always() && github.event.action != 'closed'`, scoped to `actions: read`). CI generates the Gradle dependency graph with `contents: read`; `.github/workflows/gradle-dependency-submission.yml` submits that artifact only for a successful CI run from a push to this repository's `master` branch. CodeQL runs JavaScript/TypeScript and Java/Kotlin analysis on pull requests and master pushes; Swift CodeQL uses a stub `dist/index.html` with `TURNLEAF_REUSE_WEB_BUILD=true` on every `master` push, weekly `schedule`, and `workflow_dispatch`. Pull requests (and `ci.yml` master pushes, which compare against the latest passing `CI` push SHA through the GitHub Actions API and fail closed on lookup errors) gate the macOS iOS Simulator build and Swift CodeQL on changes to `ios/`, `capacitor.config.*`, `.nvmrc`, iOS and Capacitor scripts, workflows, Cordova/Ionic plugins, or transitive iOS/Capacitor/Cordova/SwiftPM lockfile packages (excluding Android-only `@capacitor/android`). Retargeting a stacked pull request's base branch (`edited` with `github.event.changes.base.ref.from`) cancels stale parent-base runs and re-runs CI, CodeQL, iOS change detection, and Dependency Review against the new base, non-base PR metadata edits leave active runs undisturbed while `ci-gate`, `codeql-gate`, and `dependency-review` poll the active or completed real run (skipping gate-only runs), and closing or merging a pull request cancels queued and active CI, CodeQL, and Dependency Review runs immediately. The release workflow triggers on SemVer tags (`vX.Y.Z`) or manual `workflow_dispatch`, checks shipping app, asset, Android, `.nvmrc`, Capacitor/build script, bundler config, and transitive non-iOS runtime/build `package-lock.json` changes (ignoring root `package.json` and `package-lock.json` version bumps) with `npm run release:check` before Java, Android SDK, dependency installation, or signing, and skips build, attestation, and publication when no shipping inputs changed (`workflow_dispatch` forces a verified `vX.Y.Z+<run>` snapshot published with `--latest=false`, clean `vX.Y.Z` tag releases promote with `--latest`, release baseline resolution ignores `+build` snapshot tags, and `npm run release:cut` rejects non-shipping cuts during preflight unless `--allow-non-shipping` is passed for an intentional iOS tag). It verifies the tag against `package.json` and smoke-tests the signed APK. Run `npm run release:check` locally with optional `--base <rev> --head <rev>` or `--force` to inspect the decision. Dependency review (`scan-dependencies` high-severity failures with snapshot-warning retries gated by `dependency-review`) and Linux CodeQL run on every pull request.

## Translations

User-visible UI strings live in `src/lib/i18n/en.ts`, which is the single source of truth. Community translations are welcome as small, focused pull requests:

1. Add a new locale file in `src/lib/i18n/<bcp47>.ts` typed as `PartialMessages` (see `src/lib/i18n/zh-Hans.ts` as a reference). Missing keys automatically fall back to English, so partial translations can land incrementally.
2. Register the non-English locale in `src/lib/i18n/index.svelte.ts` (`LocaleCode`, `SUPPORTED_LOCALES`, `LOCALE_LOADERS`, `isLocaleCode`, and `resolveSystemLocale`) so its dictionary loads on demand rather than bundling statically with `en`, add the matching `<locale android:name="<bcp47>" />` entry in `android/app/src/main/res/xml/locales_config.xml`, and add the matching `<string><bcp47></string>` entry to `CFBundleLocalizations` in `ios/App/App/Info.plist` in the same order (`npm run cap:check`, `npm run ios:check`, and `src/lib/i18n/i18n.test.ts` enforce exact parity with `SUPPORTED_LOCALES`).
3. Keep `{placeholder}` tokens identical to `src/lib/i18n/en.ts`, then run `npm run verify`.

## Release notes and versions

Keep `## Unreleased` in [RELEASE_NOTES.md](RELEASE_NOTES.md) current. The post-commit hook adds a concise entry from each commit subject when hooks are installed. Normal feature PRs should not bump the app version or finalize release notes; release preparation does that in a separate change.

Avoid adding dependencies unless they solve a demonstrated problem. Preserve the offline-first behavior, explicit storage boundaries, and security checks around Kavita requests and rendered EPUB content.
