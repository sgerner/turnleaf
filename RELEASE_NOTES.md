# Release Notes

## Unreleased

- ci: add combined android:verify mode and TURNLEAF_SKIP_ANDROID_SYNC flag
- Keep `@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, and `@capacitor/ios` on matching declared `package.json` ranges and installed `node_modules` versions (grouped under `capacitor` in `.github/dependabot.yml`, separate from `capacitor-plugins` so plugin bumps without SwiftPM constraint changes merge without manual syncs), keep `package-lock.json` root `version`, `packages[""].version`, and `packages[""].engines.node` aligned with `package.json` and `.nvmrc` (requiring Node.js `>=22.5.0` within the `.nvmrc` major range for `node:sqlite`), and run `npm run cap:sync` after Capacitor core/CLI/platform, plugin, `capacitor.config.ts`, dependency, or version changes to synchronize both Android (`android/capacitor.settings.gradle`, `android/app/capacitor.build.gradle`) and iOS (`ios/App/CapApp-SPM/Package.swift`, `ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`, `MARKETING_VERSION`) manifests (`npm run ios:sync` updates iOS only and never mutates `ios/App/App/Info.plist`; update `CFBundleLocalizations` in `ios/App/App/Info.plist` manually alongside `android/app/src/main/res/xml/locales_config.xml` when adding a locale); `npm run cap:check` (included in `npm run verify`) validates lockstep Capacitor version parity, `.nvmrc` / `package.json` `engines.node` / `package-lock.json` parity (`version`, `packages[""].version`, and `packages[""].engines.node`), iOS and Android Capacitor manifests, static iOS manifest values (`PrivacyInfo.xcprivacy` `NSPrivacyTracking = false`, empty `NSPrivacyCollectedDataTypes`, and `NSPrivacyAccessedAPICategoryFileTimestamp` reason `C617.1`; `Info.plist` `CAPACITOR_DEBUG = $(CAPACITOR_DEBUG)`, `NSAllowsArbitraryLoads = true`, no `UIFileSharingEnabled` or `LSSupportsOpeningDocumentsInPlace`, `CFBundleDevelopmentRegion = en`, and exact `CFBundleLocalizations` parity with `SUPPORTED_LOCALES`; `ios/debug.xcconfig` `CAPACITOR_DEBUG = true` attached to `Debug` `XCBuildConfiguration` blocks and excluded from `Release` alongside `CAPACITOR_DEBUG = true` and `ENABLE_TESTABILITY = YES`), `android/app/src/main/AndroidManifest.xml` and `android/app/src/main/res/xml/*.xml` privacy/FileProvider/`locales_config.xml` parity with `SUPPORTED_LOCALES`, balanced `android.lint` settings (`abortOnError = true`, `warningsAsErrors = true`, `checkTestSources = true`, `informational` allowlisted to `AndroidGradlePluginVersion`, `GradleDependency`, and `NewerVersionAvailable`, `baseline` restricted to `file('lint-baseline.xml')` with `android/app/lint-baseline.xml` scoped to `IconLauncherShape`, `MonochromeLauncherIcon`, and `IconDuplicates` under `src/main/res/mipmap-*`, and no `disable`/`ignore` overrides, `checkReleaseBuilds = false`, `ignoreWarnings`, `lintConfig`, or auto-discovered `android/lint.xml` / `android/app/lint.xml`), and offline `Package.resolved` pins statically without mutating native files, `npm run ios:check` verifies full iOS sync, static iOS manifest value rules, lockstep Capacitor, `.nvmrc` / `engines.node`, and `package-lock.json` parity, offline `Package.resolved` pins, and zero git drift (`npm run ios:check` runs unconditionally on `ubuntu-latest` in CI; CodeQL validates manifests in its Linux preflight and runs `ios:check` on `macos-latest`), and use `node scripts/ios-sync.mjs --cache-keys` (`--spm-only` when Xcode is not needed) to compute scoped CI Swift cache keys from tracked Xcode inputs, simulator architecture, Xcode version, and app version.
- Pin external GitHub Actions in `.github/workflows/`, `.github/actions/**/action.{yml,yaml}`, and root `action.{yml,yaml}` to aligned full 40-character lowercase commit SHAs with `# vX.Y.Z` version comments across steps and workflows, pin workflow job/service container images to `@sha256:<64-hex>` digests, set explicit workflow `concurrency` and job `timeout-minutes` guards, align all checked-out Node.js workflow jobs to `.nvmrc` via `actions/setup-node` (`node-version-file: .nvmrc`) ahead of any `node`/`npm`/`npx` step (and pin checkout-free gate `actions/setup-node` steps to `.nvmrc` line 1), route non-interactive spawned subprocesses through `runCommand` or `runPipedCommand` in `scripts/run-command.mjs` with positive `timeoutMs` (forbidding direct `spawn` calls outside `scripts/run-command.mjs`), pass positive `timeout` options to non-interactive `node:child_process` calls across `scripts/` (leaving interactive IDE launches in `scripts/capacitor-open.mjs` unbounded), and keep pre-`npm ci` scripts (`scripts/run-command.mjs`, `scripts/check-release-inputs.mjs`, `scripts/github-release.mjs`, `scripts/install-githooks.mjs`, `scripts/ios-sync.mjs`, `scripts/capacitor-plugins.mjs`) free of `node_modules` imports; keep `.github/dependabot.yml` configured with a uniform 7-day `cooldown` (`default-days: 7`) across all ecosystems (`npm`, `github-actions`, `gradle`, and `swift`) and grouped updates for `npm`, `github-actions`, and `gradle` (`groups.gradle` with wildcard `patterns: ['*']` so weekly Android Gradle updates consolidate into a single lockfile refresh via `npm run android:lock`); run `npm run workflow:check` and `npx vitest run scripts/run-command.test.mjs` (both included in `npm run verify`) to verify workflow pins, Dependabot cooldown/grouping rules, composite actions, local `./` paths, container digests, cross-workflow SHA alignment, `.nvmrc` Node.js runtime alignment and `setup-node` ordering, PR trigger parity, edit-aware concurrency, closed job guards, and TypeScript AST subprocess timeout guards.
- ci(android): enforce Gradle SHA-256 verification and remove release cache

- test(library): verify reading status filter persists across Highlights shelf switches
- feat(library): add inline Highlights shelf tab

- feat(reader): show anchored inline popover for EPUB 3 semantic footnotes

- fix: reconcile superseded upload intents with baseline-guarded conflict holds

- feat: expand multi-conflict banner and add card review actions
- perf(reader): use indexed attribute buckets and baseline font cache for excluded publisher fonts

- feat(library): persist genres and tags in SQLite with incremental backfill and filter panel

- test(library): raise timeout for 10,000-book progressive sync test
- feat(database): add schema v20 staged reading state and separate staged claims

## 0.11.0

- fix(library): cap FilterCombobox height to measured space on roomier side
- perf(downloads): use bounded range reads for conflict TOC
- fix(a11y): use native button text with aria-describedby for Continue reading
- fix(a11y): add bookmark aria-current and persistent filter status live regions
- fix: gate scrolled jump excursions and ignore reveal bar swipes in continuous scroll
- fix(reader): fall back to chapter turns at scroll boundaries
- refactor(reader): reuse teardownRendition inside ReaderSession.destroy
- refactor(android): remove dead pre-spool export code and migrate tests
- feat: replace Hide completed toggle with reading status filter
- fix(a11y): scope image viewer character shortcuts to focused stage
- fix(android): correct reading journey backup restore and revised-chapter steps
- fix: ignore offline rows when building book archive targets
- fix(kavita): keep mixed-format chapter progress local only
- fix: clear sync queue on backup restore and guard sync invariants
- feat(database): store staged reading notes in dedicated table
- fix: unify notes backup busy guard, focus retention, and live regions
- fix(android): coordinate Capacitor appRestoredResult SAF transfers
- fix(reader): restore scrolled lookahead offset after flow swap
- feat: add shared motion helpers and suppress animations for e-ink and reduced motion
- refactor(downloads): consolidate raw DEFLATE fallback into inflateRawStreamBounded
- chore(bench): run library benchmark once by default
- fix(reader): deregister destroyed rendition spine hooks on flow swap
- fix(reader): scroll by line, page, Home, and End in continuous scroll
- ci: align workflow Node.js runtimes and validators with .nvmrc
- perf: index catalog matching and chunk SQLite notes restore
- fix: spool Android exports in native cache with SAF JSON import
- feat(downloads): stream multi-file CBZ extraction and save sibling EPUBs
- refactor(database): extract shared backup restore helpers
- fix(library): contain card download controls and pin offline escape
- refactor(ci): consolidate workflow YAML scalar and expression parsers
- ci(android): wire JUnit unit tests into scripts, workflows, and docs
- fix(reader): enforce selected prose fonts with language-aware stacks
- feat(reader): add paginated column preference to reading appearance
- fix(reader): patch scroll state, seams, and vertical link bucketing
- Persist sync conflict holds in SQLite sync_queue and surface review flow
- refactor(reader): extract shared section match scanner helper
- feat(reader): invert hardware buttons and clamp iOS volume
- fix(reader): add scrolled-flow guards and synchronous state flushes

## 0.10.0

- ci(release): gate APK signing with android-release environment
- fix: pin panel focus, dialog paging, RTL treeview, and search dock
- perf(a11y): coalesce and gate modal scroll observers
- feat(backup): add unified v4 backup with composite catalog matching
- feat(reader): enrich bookmark metadata and add Marks sheet filters
- fix: pin alert dialog headers and modalize backup confirmations
- fix: sync dual-format EPUBs and resolve conflict chapter titles
- feat: classify storage-full errors and surface persisted book sizes
- feat(i18n): add zh-Hant locale, iOS locale parity, and typed reader errors
- fix(reader): implement in-session continuous scroll engine and single-column layout
- fix(a11y): bound inline filter popups, continue banner, and card transfer overlays
- ci(ios): hash Xcode inputs and cache CodeQL intermediates
- chore(ci): harden release baseline, tag sync, and allowlists
- feat(ios): validate static iOS manifests and declare CFBundleLocalizations

## 0.9.0

- fix: defer inactive root views and download modules
- feat: force full manual refresh and fetch series metadata fallback
- feat(a11y): make overflowing modal scroll regions keyboard focusable
- feat: confirm cross-server reading notes backup restores for matching books
- docs: update README release notes for 0.7.0 and 0.8.0

## 0.8.0

- feat(reader): add continuous vertical scroll mode
- feat(reader): add setting to hide floating reading shortcuts
- fix(reader): prevent skipping final chapter page on subpixel scroll

## 0.7.0

- test(android): assert offline download survives rename
- test(android): verify refreshed title for hidden completed book
- test(android): expect completed volume page count
- test(android): expect the start of the first chapter
- test(android): include recent uploads in smoke timeout
- test(android): expect de-scoped manual sync paths
- test(android): validate stable progress upload paths
- fix(reader): dock search match bar and align vertical/RTL direction
- test(android): keep offline force-stop journey in reader
- test: diagnose offline progress journey state
- fix: stage unmatched reading notes in preferences during backup restore
- test: restore PR 550 refresh regression coverage
- fix: revalidate catalog on manual refresh and download errors
- fix: normalize Kavita wire sync and project local progress

- refactor: consolidate server rotation handlers in Library

- test: raise Svelte compiler test timeout and await refresh settle in multi-file Library tests
- fix: keep reading progress local for all EPUBs in multi-file Kavita chapters
- perf: filter reader focus resets and cache page-turn lookups
- fix: normalize EPUB language tags before spine serialization
- fix: back dark-mode diagrams with toggleable paper matte and fix viewer zoom
- perf: index cover slots and cache cover directory entries
- fix(reader): anchor virtualized sheets, roving TOC focus, and inline edit cancel
- fix: verify release digests and enforce publish guards
- ci(release): preserve runPipedCommand timeouts and snapshot rules in github-release
- feat: add continuity recovery banner and reset guardrails
- feat: focus chapter illustrations inline with compact viewer layout
- fix(android): validate XML manifests, test lint, and APK badging
- fix: derive legacy spine baselines and commit remote opens after restore
- feat: add portable v3 reading notes backup and native file export
- feat(reader): commit excursions on page turns and flushes
- fix(reader): scope display abort state and stabilize android journey
- fix: harden recovery for file-backed upload receipts
- test: keep Android reading journey mid-chapter checkpoint before final page
- feat(reader): complete linear EPUBs automatically on final linear pages
- test: extend Vitest timeout for full-component compiler and workflow gate checks
- fix: reconcile complete series batches atomically before saving fingerprints
- perf: coalesce progressive sync batches and compact web storage
- ci: harden AST checks in workflow linters

## 0.6.0

- refactor: unify bounded copy loops in Android transfers
- fix: validate Android transfers with hardened java.net.URL parsing
- fix: enforce subprocess timeouts across CLI scripts
- fix: scope library shelves and reading list continuation to EPUB books
- fix: improve combobox empty state and notes restore semantics
- fix: restore open download cancel controls and Android Back dismissal priority
- fix: index cover slots and filter superseded cover cleanup candidates
- fix: keep jump dialogs open during keyboard scrubbing
- feat(reader): fold EPUB search typography and virtualize results
- fix(reader): retain validated section when restoring saved CFI
- fix: reset dark CSS surfaces and embed sanitized SVG styles
- fix: export diagnostics through system pickers and preserve v0.5.0 tokens
- build: enforce strict Android Gradle dependency locks
- perf: scope SQLite queries for progressive catalog batches
- fix: diff study preferences and guard SQLite study upserts
- ci: align PR triggers with per-workflow polling gates
- refactor(ci): share lockfile and Package.swift leaf helpers
- refactor(i18n): prune orphaned locale keys and update chip tests
- refactor: share helpers across pending sync queries
- refactor: share YAML AST resolvers across workflow scripts
- test: replace deprecated toThrowError calls in Vitest tests
- perf: index chapter search matches and materialize step CFIs lazily
- feat(reader): export untruncated passages and view-synced Markdown
- feat(reader): add keyboard illustration triggers and drag-free viewer panning
- fix(reader): cache light-mode publisher surface state per chapter document
- fix(kavita): reuse active auth key across origins and guard catalog continuity
- test: replace obsolete Svelte teardown shims in Library tests
- fix: scope library continuation to chapter parts, immediate volumes, and reading lists
- perf: overlap shelf fetches and diff SQLite shelf writes
- perf: scope preference reads and optimize notes backup parsing
- fix: bound inline shelves, comboboxes, and book dialogs
- ci(release): isolate manual snapshot builds from SemVer releases

## 0.5.0

- docs: update README for 0.5.0 release
- fix: resolve local EPUB artwork and stylesheet URLs without altering chapter text.

- feat: honor iOS Dynamic Type for the default EPUB font size.

- fix: recover reading position when a saved EPUB location no longer resolves.

- fix: start opening EPUBs while native reading controls initialize.

- feat: save reading notes through the system document picker on iOS.

- feat: export and restore reading notes and bookmarks from Library settings.

- feat: refresh changed series incrementally and show books as each catalog batch is saved.

- fix: keep confirmation dialogs clear of device cutouts and system bars.

- fix: restore chapter-scoped EPUB body locations saved by Kavita Web.

- feat: return from nested EPUB jumps or choose to stay and save the new reading position.

- fix: use client sync timestamps when reconciling reading progress with refreshed catalogs.

- fix: persist cover presence in SQLite and cache 404 cover misses

- fix(reader): restore reserved-gutter top reveal without intercepting EPUB text

- fix: standardize native system bars on Capacitor SystemBars

- fix: keep saved sync errors translated after restarting Turnleaf

- fix: narrow author and series filter choices to books matching the current library view

- feat: save Kavita shelves for offline browsing and filter by individual writers

- fix: sync reading progress promptly when moving to another EPUB chapter

- fix: detect remote reading progress changes that keep the same EPUB locator

- fix: keep downloaded books available when the saved Kavita key is missing or unreadable

- fix: preserve reader bookmarks, annotations, and history during SQLite upgrades

- feat: confirm server changes before keeping or resetting the saved library

- fix: save accepted search locations before reader sync and exit

- test: align Android journey cold-boot launch mode check with system preference
- fix: preserve offline reading progress when a downloaded EPUB changes on Kavita

- feat: adjust paragraph indent and spacing in the EPUB reader

- feat: adapt EPUB reading controls to right-to-left and vertical books

- feat: filter the library by series or author from book actions

- feat: choose theme and language during setup

- fix: scroll virtualized library cards into view when they receive keyboard focus

- fix: keep reader and library dialog actions reachable while scrolling

- fix: reconcile Kavita progress against its last confirmed position
- fix: verify work identity across overlapping chapter IDs and isolate downloaded EPUB filenames

- fix: recover Kavita connectivity after returning to Turnleaf or switching networks

- fix: cancel stale Kavita probes when the reader or connection closes

- fix: retry failed local reading progress writes and show persistent save failures

- fix: report Android update check errors and release details

- fix: preserve progress checks while recovering missing EPUB downloads

- feat: turn EPUB pages with swipes and jump within chapters

- feat: bundle reading and accessible font presets with a publisher font option

- fix: preserve keyboard focus when switching views or clearing library filters

- fix: keep Kavita EPUB catalogs scoped to book and light novel libraries

- feat: retain Kavita volume order and show book synopses and continuation

- feat: adjust EPUB letter spacing and word spacing

- perf: preload the Reader while preparing a book to open

- perf: cache EPUB pagination geometry and preserve rapid page turns

- fix: retain durable queued progress receipts and retry stalled syncs

- fix: bound EPUB transfer attempts and keep offline download retries visible

- feat: map and download EPUB files individually in multi-file Kavita chapters

- feat: show a bookmark toggle for the visible EPUB page

- perf: batch confirmed EPUB cleanup and reconcile the affected Library rows

- feat: cancel EPUB downloads and retry failed downloads from the Library

- feat: enable automatic EPUB spreads and keep a comfortable text width

- perf: virtualize long Reader notes and bookmarks panels

- fix: release detached EPUB contents and preserve selection during clipboard writes

- perf: index chapter links and refresh them after late layout changes

- fix: keep a single reconnect retry queued while sync and refresh finish

- fix: route Page Up and Page Down to the active reading surface

- fix: wait for Android network handoffs before sending Kavita requests

- fix: stack reader controls and unify Back and Escape dismissal

- fix: remove saved reader preferences with deleted servers

- fix: validate cover image formats and truncate overwritten note exports

- fix(sync): keep saved progress until a remote XPath target is restored

- feat: add searchable, bounded author and series filters

- fix: stream Android transfers into private storage and export notes through the system picker

- fix: settle canceled Kavita reads during native requests and transport checks

- feat: follow Android per-app languages and preserve scripts in library search

- fix: verify SQLite locks and handle closure during cold reset
- feat: continue EPUB search results in bounded batches
- feat: share the language selector and follow system language changes
- feat: translate startup and connection errors and reflow localized controls
- fix: restore focus when opening and returning from EPUB links
- fix: report failed EPUB startup and reopen verified downloads on retry
- perf: store library catalog books in raw state and update progress immutably
- fix(reader): bound visible passage discovery to active viewport
- feat: bound single-column EPUB reading width on wide screens
- feat: track the active EPUB chapter and focus it when opening Contents
- fix: round reader page margins and cover delayed cutout inset reflows
- perf(i18n): lazy-load non-English locale dictionaries at startup

- fix: retain the reading anchor across appearance changes and bound resize retries
- fix: apply EPUB appearance before layout and preserve final queued reading progress
- fix: speed up startup and use dark-aware native splash screens
- ci: group npm Dependabot updates and gate Swift CodeQL
- ci: run Swift CodeQL on master with codeql-gate and CI push recovery
- fix: preserve passage drafts and recover SQLite connections safely
- feat: add incremental search match stepping, page highlights, and progressive result streaming
- fix(reader): retry resize-aborted displays and guard sheet navigation
- fix: normalize light publisher surfaces and clamp contrast
- fix: anchor virtualized library rows and synchronize window updates
- Guard destructive reading actions with confirmation dialogs
- perf(library): decouple virtualized resize observers and preserve card heights across width updates
- test(reader): consolidate resize tests and share session mock harnesses
- refactor: consolidate reader scroll locking and display helpers
- refactor(ci): simplify iOS lockfile change detection
- chore: remove shadowed color-scheme and vintage CSS rules
- refactor: remove dead column helper and observer field
- refactor(themes): extract shared color module and theme CSS test helper
- test: remove obsolete Svelte shims in virtualization tests
- refactor(i18n): remove dead locale keys and test bulk download removal
- refactor: prune dead exports and state in iOS scripts
- refactor(ios): migrate deprecated Swift and MediaPlayer APIs
- feat: add sortable chapter notes and structured Markdown exports
- fix: retain supported EPUB styles through sanitization
- ci(android): pin Gradle dependencies with lockfiles and wrapper checksums
- fix: use per-book Kavita covers and refresh their cached revisions
- ci(release): skip Android build and publication when shipping inputs do not change
- fix: scale virtualized EPUB contents rows and preserve dialog focus
- feat: add reader swipe turns, drag cancellation, and reachable tap zones
- fix: keep EPUB highlights aligned after reader appearance changes
- fix: accept valid mimetype layouts and ZIP64 in EPUB validation
- fix: bypass download queue for locally cached covers
- fix: normalize Kavita UTC timestamps and filter sentinel dates
- fix: gate Android release checks on connectivity and SemVer
- fix: improve theme contrast and control boundaries
- test(reader): mock jsdom-compatible Response for held SVG extraction
- fix(reader): cancel in-flight SVG extraction on page turn and chapter unload
- feat: contain inline tables and add reader image viewer
- chore(deps): update Capacitor CLI tar to 8.0.4
- fix: keep diagnostics disclosure target mounted when collapsed
- fix: expose diagnostics disclosure state and scope startup alerts
- fix(kavita): fence connection switches, preserve indeterminate gates, and journal cleanup
- Edit Kavita server addresses inline from Settings with OPDS URL paste support, retryable credential cleanup, and server-identity isolation.

## 0.4.1

- fix: gate APK update banner to online Android and persist dismissals
- refactor: remove unreachable guards in Kavita module
- test(android): cover CLI cert pin override precedence and CI step flags
- ci(android): enforce release cert pin and upfront master check on tags
- ci(android): support Build-Tools 37+ apksigner certificate output formats
- ci(android): pin release signing certificate and verify APK manifest
- ci: validate Capacitor manifests statically in verify and enforce clean Android sync
- ci: add retarget-aware master CodeQL triggers and execution guards
- ci: include manifest validator helpers in release provenance checkout
- chore(deps): patch transitive npm audit advisories
- fix: share generation-bound reader sync and gate recovery reachability on I/O
- fix: serialize download ownership, handover probes, and offline sync retries
- fix: ignore superseded offline probe results in networkAvailable
- test: align Library storage and recovery mocks with upstream master
- fix: serialize local EPUB adoption and download cleanup boundary
- fix: reconcile local EPUBs and gate server deletion on file cleanup
- fix: override dark-mode CSS cascade and underlay SVG highlights
- refactor: prune dead code in Android SDK preflight
- ci: restrict iOS simulator slices and scope Swift caches
- refactor: consolidate reader preference and bookmark helpers

## 0.4.0

- chore: switch Android releases to SemVer tags and add release:cut script
- feat: add Spanish, French, Hindi, Portuguese, German, and Japanese locales
- feat: add i18n support and Simplified Chinese (zh-Hans) localization
- fix: refresh only after reconnecting from offline
- fix: gate native requests on WebView connectivity
- fix: block native Kavita requests while offline
- Block authenticated Kavita requests at the native transport boundary when offline.
- chore(deps): bump svelte to 5.59.2
- chore: retrigger required PR checks
- chore(ci): align CodeQL action pins
- test: avoid Svelte runtime internals in panel tests
- refactor: consolidate duplicated database persistence helpers
- ci: pin AVD cache actions and retain Gradle cache
- ci: cache Android AVD snapshots and prune unused Gradle cache
- Remove unreachable guards in ReaderSession
- fix: format Svelte components with plugin 4.2
- Set autocomplete off on library name input
- Enforce zero Svelte warnings and TypeScript ESLint parsing
- Link repo to its Stitch workspace
- Make EPUB link jumps reversible and volume keys opt-in
- Stop Kavita background requests when connectivity drops
- Protect synced progress during catalog reconciliation
- Load themes on demand and streamline EPUB validation
- Strengthen Android and release verification
- Trim startup assets and verify Node tooling
- Keep downloaded reading and large catalogs responsive
- Restore EPUB positions without guessing mixed-tag order
- Expose Kavita address changes from library settings
- Improve reader accessibility and annotation controls
- Persist adopted Kavita reading progress
- Reduce startup bundle and packaged image sizes
- Load the EPUB reader on demand and reduce the size of packaged image assets.

- ci: pass signed APK smoke settings through the emulator action environment
- Improve library filtering and accessibility with a skip link, clearer progress, and semantic settings groups.
- Fix reconnect mode during submission
- chore(android): remove unused Google Services setup and modernize the clean task
- Offer credential recovery from startup errors
- Share release note parsing and command execution
- Let reconnect setup update a saved Kavita address with isolated credentials.
- ci: preserve release journey coverage for production APKs
- ci: preserve queued master checks while coalescing PR runs
- Add persistent EPUB highlights, viewport reflow, nested/current table of contents, and accessible reader navigation.
- chore: remove unused download, sync, and reader helpers
- refactor: share the reader native plugin interface
- Reduce repeated library and EPUB reader work
- Reuse library search and sort work, retain recently loaded covers, and reduce reader and EPUB validation overhead.
- Serialize confirmed positions with in-flight uploads
- Fix reading progress sync and conflict handling
- Sync queued reading positions on launch and after replacing the Kavita key, retry newer progress revisions, and pause uploads for removed books.
- Preserve local reading positions with automatic selection off and save explicitly accepted Kavita conflicts.
- ci: gate releases on the same-revision Android journey and harden repeatable multi-device checks
- fix: align EPUB taps with visible page (#214)
- fix: keep library loading and download recovery responsive
- fix: preserve the reader passage and keyboard focus
- fix: preserve saved positions across catalog refreshes
- test: verify offline reading and sync on Android
- fix: restore visible focus and simplify native helpers
- ci: reuse the Android debug APK and scan native Java
- perf: batch startup reads and reuse the EPUB spine index
- fix: keep virtual books and EPUB content reachable
- fix: protect reading progress and improve offline book recovery
- Persist the selected Kavita progress on conflict and retry failed EPUB opens while preserving saved downloads.
- Batch library startup reads and keep virtualized rows stable while scrolling.
- Download books without opening them and identify downloaded books in the library.
- fix: preserve reader focus and save pending preferences on background
- chore: remove unused web assets and template code
- fix: recover missing Kavita keys without replacing the saved library
- ci: verify Android release artifacts and streamline checks
- fix: preserve offline EPUBs after transient storage errors
- fix: improve EPUB download recovery and diagnostics
- fix: retry temporary EPUB transfer failures once and report download failures in Settings diagnostics (#189).
- fix(deps): update DOMPurify to clear the release audit
- fix: tolerate incomplete Kavita metadata while preserving saved books and per-book progress, and provide field-level diagnostics that can be copied or exported from Settings (#134).
- fix: explain Kavita refresh failures, safely follow same-origin redirects, and accept nullable API metadata.
- fix: commit local reading state, book progress, and retryable sync queue changes atomically across native SQLite and browser storage.
- fix: accept UTF-8 EPUB ZIP flags from Kavita (#121)
- fix: preserve newer local reading progress when an older upload completes.
- security: refresh the transitive devalue dependency to a patched release.
- fix: restore theme previews and custom theme styles after the Skeleton 5 token changes.
- fix: recover EPUB downloads with a missing container file when the book package can be identified. (#189)
- Offer Kavita key re-entry when local credential access fails, and announce when release links open a new tab.
- Consolidate release-note parsing and inherited-output command execution across scripts.

## 0.3.4

- fix(deps): keep Skeleton packages on the same major
- fix(bench): update library benchmark for Vitest 5
- docs: streamline contributor setup, local Kavita testing, Android validation, and pull-request checks.
- dev: add one-command quality verification and installable Android debug builds that can coexist with production.

## 0.3.3

- fix: compact library filter toggles on narrow screens
- fix: reduce reader bottom spacing
- fix: place library book actions with each card
- fix: align library view controls and filter actions
- fix: hide advanced library filters behind panel
- fix: keep settings controls visible while scrolling
- fix: close reader panels with Android Back
- Keep reader panels open while in use
- fix: fit reader controls on mobile
- fix: serialize all native database writes
- fix: serialize native sqlite transactions
- fix: publish releases without a checkout
- fix: normalize finalized release notes
- ci: use software-compatible Android smoke image
- ci: make emulator smoke startup deterministic
- ci: add Android emulator startup smoke test
- Add an Android emulator CI smoke test that installs the debug APK and verifies app startup.
- test: update migration coverage for library index
- perf: index native library title reads
- Add a server-scoped native library title index with migration and query-plan coverage.
- docs: record remaining work implementation status
- docs: add Android device validation checklist
- test: run sqlite integration in node
- test: cover metadata refresh with real sqlite
- Exercise native metadata refresh and removal reconciliation against real in-memory SQLite transactions.
- feat: add local reader highlights and notes
- feat: add cancellable in-book search
- Add cancellable in-book search with exact EPUB CFI result navigation.
- feat: add library filters and compact list view
- Add persisted author and series filters plus a compact list view for large-library discovery.
- security: reject unexpected Kavita redirects
- Reject unexpected Kavita HTTP redirects in browser and native requests.
- Add offline reader bookmarks and recent-location history with local CFI restoration, rename, and delete actions.
- Add local EPUB highlights and notes with restart persistence, CFI navigation, and Markdown export.
- Add a reproducible library virtualization benchmark for 500, 5,000, and 10,000-book datasets.
- Align architecture, offline/sync, and security documentation with the auth-key transport, browser preview boundary, cover cache, sync preference, and current dependency override.
- Document the iOS readiness matrix and keep platform support explicitly unverified until macOS and device checks pass.
- Group library settings by appearance, sync, connection, and storage, and add concise first-run guidance.
- Prioritize visible covers and share bounded requests across refresh generations, with server-scoped native cache files and safe partial transfers.
- Validate downloaded EPUB ZIP containers with bounded range reads and reject malformed or unsafe archives before making them available; validate Kavita library, series, detail, progress, and paginated response shapes without replacing saved offline data after a failed refresh.
- Reconcile removed books and clean up credentials
- Reconcile complete Kavita metadata snapshots without purging cached books after partial or failed fetches; retain downloaded books and pending local progress when Kavita removes them.
- Report credential and server-configuration cleanup failures accurately and compensate failed onboarding saves so orphaned auth keys remain recoverable.
- Document offline metadata retention and retry behavior.
- Harden release link validation and provenance
- Validate GitHub update links and publish Android releases from tested revisions with least-privilege workflow permissions.
- Continue syncing later progress items when an earlier item fails, while recording the failed item for retry.
- Report individual and bulk download-removal failures instead of claiming storage was cleared.
- Update the changed book in memory after reader progress saves instead of reloading the full library.
- docs: add future implementation work plan
- Show queued and failed reading-progress sync state with an explicit retry action.
- Add accessible modal semantics, focus trapping, Escape/backdrop closing, and focus restoration to library and reader panels.
- Add keyboard page navigation and an accessible reader shortcut hint for non-touch users.
- Increase compact library controls to touch-friendly targets and expose reading progress to assistive technology.
- Keep virtualized library windows valid at the end of long lists and preserve focused books while scrolling.
- Harden the browser development proxy with loopback and HTTPS origin controls, bounded requests, filtered credentials, and safe upstream failure handling.
- Isolate rendered EPUB content from remote resources and unsafe navigation while preserving internal links and local assets.
- Preserve newer local reading progress when an older sync upload completes.
- Add an Android SDK preflight that explains missing local SDK configuration before Gradle builds.
- Virtualize large library grids while preserving stable book ordering and touch scrolling.
- Load library covers with bounded concurrency, cancel stale refresh work, and clean up browser cover URLs.
- Make native library metadata refreshes transactional so failed updates leave the saved library unchanged.
- Add a retry-first local-data recovery path with an explicit reset warning that preserves downloaded EPUB files.
- Propagate the resolved Android SDK to Capacitor and Gradle builds, validate installed packages and Java compatibility, and report actionable preflight failures.
- Make native reading progress, completion, sync acknowledgement, and migrations transactional.

## 0.3.2

- Generate clean GitHub release notes without npm command output.

## 0.3.1

- Guard library startup teardown and limit concurrent Kavita detail requests for large libraries.

## 0.3.0

- Add a monochrome e-ink theme with light and dark reading modes.
- Add a setting to keep the screen awake while reading, with native controls restored when a book closes or another book opens.
- Register Android reader plugins so immersive mode and volume-button paging work reliably.
- Keep book text inside Android safe-area insets and preserve the reader bottom margin.
- Refresh library progress and Continue Reading after page turns, including when returning from the reader offline.
- Discover every EPUB in numbered Kavita series volumes and avoid duplicate entries without changing existing local book IDs.
- Keep each volume's reading progress separate so unread volumes do not inherit series progress.
- Support Kavita Light Novel libraries, including illustrated EPUBs.
- Add a local Kavita Docker Compose environment and sample EPUB for development.
- Update DOMPurify and the EPUB XML parser to patched releases.
- Update Svelte, Vite, linting and formatting tools, GitHub Actions, and the Android Gradle toolchain.
- Load all Kavita series pages so large libraries do not silently omit books after the first 500 series.

## 0.2.0

- Keep Kavita auth keys out of cover and download URLs by using authenticated headers for those requests.
- Disable Android app-data backup and narrow the Android FileProvider path used by the app.
- Show a persistent warning when a saved Kavita server uses plain HTTP.
- Add diagnostic redaction helpers and tests for common secret fields and auth query parameters.
- Add production dependency audit to pull-request CI.
- Restore cross-device reading from Kavita's precise EPUB XPath instead of its coarse page ratio.
- Convert Kavita EPUB paths into canonical CFIs so first-open restores land on the saved semantic location.
- Improve progress sync across edge cases
- Restore Kavita reading positions without immediately writing transient page-one locations back to the server.
- Restore from Kavita's global book progress first, with its EPUB XPath as a fallback.
- Calculate Kavita progress from the EPUB spine and page instead of EPUB.js's chapter-local percentage.
- Prevent ordinary reader navigation and manual sync from accidentally marking books as completed.
- Retry a failed Kavita progress read once and fall back to cached library progress instead of page one.
- fix: restore kavita epub locations
- Restore Kavita EPUB locations through namespaced XHTML and fall back to server page progress when an exact locator cannot be resolved.
- fix: handle fresh install startup and kavita resume
- Serialize native SQLite startup and avoid preference writes during boot so fresh installs do not begin with inaccessible local data.
- Parse native Android Kavita JSON responses and fall back to Kavita page progress when no EPUB XPath is available.
- fix: make continue card clickable
- Make the entire Continue Reading card open the current book.
- fix: sync reader with kavita on open
- Prefer Kavita's saved EPUB location on book open when this device has no unsent local progress.
- Slightly increase the reader bottom margin to clear the gesture navigation bar
- fix: update android launcher icon

## 0.1.7

- Improve onboarding style and layout
- Improve reader margin
- fix: align release versioning
- Release APKs now embed the full `x.y.z+build` version so the update banner does not falsely appear on the latest installed release.
- chore: release 0.1.6

## 0.1.6

- Preserve and restore Kavita EPUB progress at the correct spine section and nearby text location across devices.
- Prevent the reader's initial page-one event from overwriting saved progress while a location is restoring.
- Resume from newer Kavita progress when the current device has no unsynced reading changes.
- Make the auto-sync furthest setting authoritative for every normal book open.
- Reset visible release versions
- Add local data reset recovery
- Fix Android volume key paging
- Add a startup reset path that clears corrupted local SQLite state without deleting downloaded EPUB files.

## 0.1.5

- Restore reader status bar hiding on Android and add a native reader chrome toggle.
- Reapply Android reader immersive mode on resume and window focus so the gesture bar stays hidden more reliably.
- Add a small extra bottom EPUB padding to clear the gesture navigation area.
- Fix Android volume buttons so reader paging consumes the key events instead of changing system volume.
- Fix versioned release notes

## 0.1.4

- Mount reader footer independently
- Tighten reader safe areas
- Align prettier plugin 4
- Align Vite 8 and Svelte plugin
- Align ESLint 10 packages
- Switch release notes to post-commit amend
- Add release note commit hook
- GitHub Android release builds now publish versioned APK tags and version codes so the in-app update banner can detect them.
- Library "Mark as read" now queues a Kavita progress update instead of only changing local state.
- Reader safe-area layout now keeps EPUB text clear of the camera notch and status bar.
- Optional native reader helpers no longer block EPUBs from opening if they fail.

## 0.1.3

- Reader mode now hides the native status bar on supported devices.
- Android reader mode now supports hardware volume buttons for page turns.
- iOS has matching scaffolding for the same reader hardware-button behavior where the platform allows it.
