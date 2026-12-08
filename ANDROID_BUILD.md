# Android Build

## Verified environment

- OpenJDK 21
- Android SDK API 36
- Android Build Tools 36.0.0
- Capacitor Android 8.4.1

The generated project targets API 36, has only the Internet permission, uses app-private storage, and contains adaptive icon and splash placeholders from Capacitor.

Verified on Linux with the `turnleaf_api36` Google APIs x86_64 emulator: install, secure credential persistence, live library browsing, native download, paginated reading, force-stop persistence, airplane-mode cached browsing, and offline CFI reopen.

## Commands

Check the local Android toolchain before starting a build. The preflight checks
`android/local.properties`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, and the usual
per-user SDK locations. It also verifies that the compile SDK (API 36) and at
least one Android Build Tools version are installed.

```bash
npm run android:doctor
```

The project-specific `android/local.properties` file is intentionally ignored
by Git because its path is machine-specific. Create it when the SDK is in a
non-standard location, or export `ANDROID_HOME` instead:

```bash
printf 'sdk.dir=%s\n' "/absolute/path/to/Android/Sdk" > android/local.properties
```

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
npm ci
npm run cap:check
npm run android:check
npm run android:debug
npm run android:lint
npm run android:test
(cd android && ./gradlew :app:compileDebugJavaWithJavac :app:compileDebugUnitTestJavaWithJavac --no-daemon)
```

Debug APK: `android/app/build/outputs/apk/debug/app-debug.apk`.

`:app` Java compilation in `android/app/build.gradle` enforces `-Xlint:all` and `-Werror` across debug, release, and unit-test `JavaCompile` tasks alongside Android Lint `warningsAsErrors = true`. Those `javac` flags stay scoped to `android/app/build.gradle` (rather than `android/build.gradle` `subprojects` or generated `android/app/capacitor.build.gradle`, which `cap sync android` overwrites) so `:capacitor-android` and third-party plugins remain isolated, and `npm run cap:check` (inside `npm run verify`) rejects missing or disabled warning flags statically on every local and CI run.

## Gradle Wrapper and dependency lockfiles

Android builds pin the Gradle Wrapper distribution in `android/gradle/wrapper/gradle-wrapper.properties` to the official binary-only `gradle-<version>-bin.zip` archive with `distributionSha256Sum` and `validateDistributionUrl=true`, and `scripts/android-build.mjs` verifies both `distributionSha256Sum` and the `android/gradle/wrapper/gradle-wrapper.jar` SHA-256 (`621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8`) before invoking `./gradlew` (paired with `gradle/actions/wrapper-validation` in CI, CodeQL, and release workflows).

Gradle dependency locking (`LockMode.STRICT`) is enabled across:

- `android/settings-gradle.lockfile` (`settings.gradle` plugin classpath via `lockAllConfigurations()`)
- `android/buildscript-gradle.lockfile` (root `build.gradle` `buildscript` classpath via `lockAllConfigurations()`)
- `android/app/gradle.lockfile` (`:app` resolvable configurations, excluding AGP's synthetic `androidApis` configuration)
- `android/gradle/dependency-locks/<subproject>.lockfile` (all Capacitor Android plugin subprojects resolved from `node_modules/`, redirected into tracked repository files so `node_modules/` stays clean, with variant-less `*DependenciesMetadata` configurations disambiguated to `BuildTypeAttr = 'release'`)

`scripts/android-build.mjs` verifies tracked lockfile entries before invoking Gradle in every non-`lock` mode (`check`, `debug`, `lint`, `test`, and `release`), and `npm run android:check` (run in CI and before `Initialize CodeQL` in `.github/workflows/codeql.yml`) verifies wrapper checksums, tracked lockfiles, clean `git status --porcelain -- android` state after `cap sync android`, and strict locked Gradle resolution across all non-`androidApis` resolvable configurations. Whenever Android Gradle dependencies, `android/variables.gradle`, or Capacitor Android plugins change (including Dependabot Gradle manifest PRs, since Dependabot runs without `node_modules/`), refresh and commit the lockfiles:

```bash
npm run android:lock -- --no-daemon
npm run android:check -- --no-daemon
```

For release readiness (setting explicit release version metadata so Gradle and Vite do not fall back to `versionCode = 1` or an unannotated `package.json` version, and overriding the pinned production certificate when using a local test keystore):

```bash
keytool -genkeypair -v -keystore android/turnleaf-release.jks -alias turnleaf -keyalg RSA -keysize 4096 -validity 10000
export TURNLEAF_VERSION_CODE=300
export TURNLEAF_VERSION_NAME="0.4.0+local.300"
npm run android:release -- --no-daemon
npm run android:verify-release -- --allow-any-cert
```

Extra flags after `--` (such as `--no-daemon`) are forwarded to Gradle, and release builds stop the Gradle daemon after signing so credentials do not remain in background daemon memory.

Configure signing credentials outside Git using step-scoped `TURNLEAF_*` environment variables or `android/keystore.properties` (see `android/keystore.properties.example`):

- `TURNLEAF_STORE_FILE` (resolved relative to `android/` or as an absolute path)
- `TURNLEAF_STORE_PASSWORD`
- `TURNLEAF_KEY_ALIAS`
- `TURNLEAF_KEY_PASSWORD`

`TURNLEAF_*` environment variables take precedence over `android/keystore.properties`. Gradle reads `android/keystore.properties` as UTF-8 `java.util.Properties`, which strips unescaped leading whitespace and interprets backslash escapes—escape `\\` and leading `\ ` (and leading `\#` or `\!`), or pass raw values via `TURNLEAF_*` environment variables.

GitHub Actions expects these secrets exclusively in the protected `android-release` [GitHub deployment environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) (not at repository scope), decodes `ANDROID_KEYSTORE_BASE64` with strict `base64 --decode` (without `--ignore-garbage` or `-i`) into an owner-only `$RUNNER_TEMP` file, scopes `TURNLEAF_*` variables to the `--no-daemon` signing step, and shreds temporary signing files under `if: always()`:

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

Configure the `android-release` environment with deployment branch/tag protection rules allowing only `master` and `v[0-9]*.[0-9]*.[0-9]*`, and zero required reviewers so unattended `npm run release:cut` releases continue without manual approval. `npm run workflow:check` enforces that only `build-release-apk` in `.github/workflows/android-release.yml` declares `environment: android-release` and that no other job or workflow references `ANDROID_KEYSTORE_*` / `ANDROID_KEY_*` secrets or passes `--ignore-garbage` / `-i` to `base64`.

The release script produces a signed APK when all four signing values are present and fails loudly if any release signing value is missing or empty. `npm run android:verify-release` verifies `android/app/build/outputs/apk/release/app-release.apk` (or a custom APK path) with `apksigner` against `minSdkVersion` from `android/variables.gradle`, enforces a single signer matching Turnleaf's production certificate SHA-256 (`062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c`) by default, inspects compiled manifest badging with `aapt2 dump badging` (`package: name='app.turnleaf.reader'`, non-debuggable, `versionCode > 1`, and expected `versionCode`/`versionName` via `--version-code` / `TURNLEAF_VERSION_CODE` and `--version-name` / `TURNLEAF_VERSION_NAME`), and validates an adjacent `.sha256` file when staged. For local test keystores, pass `--cert-sha256 <sha256>` (`ANDROID_EXPECTED_CERT_SHA256`) or `--allow-any-cert` (`ANDROID_ALLOW_ANY_CERT=true`).

In `.github/workflows/android-release.yml`, `build-release-apk` targets `environment: android-release` under `contents: read` only, enforces job-level `master` and SemVer tag ref guards, confirms `TESTED_REVISION` matches current `master` up front (before running repository tooling) and again before signing, decodes the keystore strictly with `base64 --decode`, verifies the staged APK with `npm run android:verify-release` passing `--cert-sha256 062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c` explicitly, exports immutable SHA-256 and release version (`version_code`, `version_name`) job outputs, and uploads `turnleaf-release-staged`; the checkout-free `attest-release-apk` job (outside `android-release`) verifies the staged APK and release notes SHA-256 digests, `tested-revision.txt`, and `CURRENT_MASTER` before signing an OIDC SLSA build provenance attestation for `app-release.apk` with [GitHub Artifact Attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations), copying `outputs.bundle-path` to `release-payload/app-release.apk.intoto.jsonl`, exporting `bundle_sha256`, and uploading `turnleaf-release`; and `publish-github-release` (also outside `android-release`) gates publication on digest matching, `node scripts/verify-release-apk.mjs --cert-sha256 062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c`, pinned online and local-bundle `gh attestation verify` checks (`@refs/heads/master` or `@refs/tags/<tag>`, `--source-ref`, `--source-digest`), and a final `master` head check before publishing `app-release.apk`, `app-release.apk.sha256`, and `app-release.apk.intoto.jsonl`. Artifact attestations are included on public repositories; private forks require GitHub Enterprise Cloud.

For an air-gapped verification, export current trust roots with `gh attestation trusted-root > trusted_root.jsonl` on a connected machine, transfer the file with the APK and bundle, and pass `--custom-trusted-root trusted_root.jsonl` to `gh attestation verify`; see [GitHub's offline verification guide](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/verify-attestations-offline).

Device commands used:

```bash
adb devices
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
adb shell monkey -p app.turnleaf.reader 1
```

Plain HTTP is disabled by product policy until the user explicitly confirms it in onboarding. Android must permit cleartext at the manifest level because network-security XML cannot be changed per server at runtime; HTTPS remains recommended.
