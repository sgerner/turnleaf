# iOS Build on macOS

The iOS Capacitor project is synchronized and verified unconditionally on Linux (`npm run ios:check` on `ubuntu-latest`) on every CI run. CodeQL validates the manifests in a Linux preflight before the macOS Swift job whenever it is required, then verifies the iOS project with `npm run ios:check` using a stub `dist/index.html` and `TURNLEAF_REUSE_WEB_BUILD=true`. CodeQL runs Swift analysis on every `master` push, weekly schedule, and `workflow_dispatch`; pull requests run Swift analysis when iOS-related changes are detected. The unsigned iPhone Simulator target is compiled on `macos-latest` in `ios-simulator-build` when iOS-related changes are detected.

The iOS production release status remains **unverified** until signed archive and physical-device checks below are completed on macOS and at least one real iPhone. Record the date, device/OS, app build, and result for each check before describing an iOS build as ready.

## Local and CI commands

```bash
xcode-select --install
brew install node cocoapods
npm ci
npm run ios:sync
npm run ios:check
npm run ios:simulator
npm run ios:open
```

Keep `@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, and `@capacitor/ios` on matching versions in `package.json` and `package-lock.json` (grouped under `capacitor` in `.github/dependabot.yml`, separate from `capacitor-plugins` so plugin updates without SwiftPM constraint changes merge without manual syncs), and commit one `npm run ios:sync` (or `npm run cap:sync`) pass whenever grouped `capacitor` updates or plugin SwiftPM constraints change. `npm run ios:sync` builds the web bundle, runs `cap sync ios`, aligns `MARKETING_VERSION` in `ios/App/App.xcodeproj/project.pbxproj` with `package.json`, keeps valid SwiftPM pins in `ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved` while refreshing changed constraints (`xcodebuild` or `git ls-remote --tags`), and checks lockstep Capacitor versions, zero-warning build settings, and `PrivacyInfo.xcprivacy` target resource membership. `ios/App/App.xcodeproj/project.pbxproj` sets `SWIFT_TREAT_WARNINGS_AS_ERRORS = YES` and `GCC_TREAT_WARNINGS_AS_ERRORS = YES` across all four `XCBuildConfiguration` blocks (`Debug` and `Release` at both project and `App` target scope, keeping `CapApp-SPM` packages isolated from global `xcodebuild` CLI overrides). `npm run ios:check` and `npm run cap:check` inside `npm run verify` (plus `node scripts/ios-sync.mjs --check --manifests-only` in CodeQL's Linux `detect-ios-changes` preflight) run offline on both Linux and macOS and fail if `@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, and `@capacitor/ios` versions skew, if either warning-as-error setting is missing or disabled in any `XCBuildConfiguration` block, if stale `COCOAPODS` flags appear in `project.pbxproj`, or if `Package.swift`, `Package.resolved` (missing files, orphaned pins, malformed revisions, or out-of-range versions against `CapApp-SPM/Package.swift` and plugin manifests), `MARKETING_VERSION`, or `PrivacyInfo.xcprivacy` target membership drifts from `package.json` and `ios/App/App/`. `npm run ios:simulator` removes any stale `App.app` bundle, compiles an unsigned active-architecture `App.app` bundle with `xcodebuild` (`generic/platform=iOS Simulator`, `-onlyUsePackageVersionsFromResolvedFile`, `-disableAutomaticPackageResolution`, `ARCHS=arm64` on Apple Silicon or `ARCHS=x86_64` on Intel Macs, `ONLY_ACTIVE_ARCH=YES`, `CODE_SIGNING_ALLOWED=NO`; set `TURNLEAF_IOS_SIMULATOR_ARCHS` such as `TURNLEAF_IOS_SIMULATOR_ARCHS="arm64 x86_64"` to override), surfaces compiler warning and error diagnostics in GitHub Actions annotations on failure, and verifies that the built bundle includes `PrivacyInfo.xcprivacy` and matches `package.json` `CFBundleShortVersionString`.

Capacitor 8 generated this project with Swift Package Manager, so CocoaPods is installed for plugin/tooling compatibility, `pod install` is not currently required, and stale `-D COCOAPODS` Swift flags are omitted from `ios/App/App.xcodeproj/project.pbxproj`. If the project is intentionally converted to CocoaPods later:

```bash
cd ios/App
pod install --repo-update
open App.xcworkspace
```

In Xcode:

1. Select the `App` target, then Signing & Capabilities.
2. Choose the owning Apple Developer team and confirm the unique bundle ID `app.turnleaf.reader`.
3. Confirm `PrivacyInfo.xcprivacy` remains in `App` target resources (`Copy Bundle Resources`).
4. Select an iPhone simulator or connected device and use Product > Build.
5. Use Product > Archive for a distribution build, then validate signing in Organizer.

Filesystem, app-private transfers, system note export (`UIDocumentPickerViewController` copy export and `UIActivityViewController` share sheet from private `Caches/shared/`), SQLite, secure Keychain storage, app lifecycle, ATS behavior, and native EPUB file loading still require macOS/device verification. `NSAllowsArbitraryLoads` exists solely for user-approved HTTP Kavita servers; remove it if HTTP support is dropped or replace it with known-host exceptions for a managed deployment.

## Readiness matrix

Run the matrix on a simulator and a physical device where the check depends on hardware or
platform services. Attach logs or screenshots to the release record rather than treating a
successful Xcode compile as acceptance.

| Area                     | Check                                                                                             | Evidence to record                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Build and signing        | Debug build, archive, bundle identifier, team, and privacy manifest                               | Xcode build/archive result and signing configuration |
| Secure storage           | Save, replace, reject, and delete a Kavita key; relaunch the app                                  | Keychain behavior and error recovery                 |
| SQLite                   | Fresh install, migration from each supported schema, interrupted migration, and reopen            | Migration log and retained local data                |
| Downloads                | Start, cancel/interrupt, reopen offline, remove, and recover a partial EPUB                       | File manifest and offline open result                |
| Lifecycle                | Background during refresh, download, reader progress, and sync; resume after termination          | Device log and restored state                        |
| Reader                   | Safe EPUB rendering, CFI restoration, table of contents, links/footnotes, and appearance settings | Screen recording or test notes                       |
| Accessibility            | VoiceOver navigation, focus order, Dynamic Type, contrast, and reduced motion                     | VoiceOver smoke-test notes and screenshots           |
| Network policy           | HTTPS, approved HTTP warning, timeout, auth rejection, and ATS behavior                           | Request trace and visible recovery state             |
| Device layout            | Portrait/landscape, safe areas, external keyboard, and rotation during the reader                 | Device matrix and screenshots                        |
| Privacy and distribution | Backup behavior, app-private files, archive validation, and TestFlight installation               | Archive/export checklist and privacy review          |

Release readiness requires every applicable row to pass or have a documented, accepted exception.
