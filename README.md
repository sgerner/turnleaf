# Turnleaf

Turnleaf is an offline-first, mobile EPUB reader for Kavita. It is a local app only: there is no companion server, no proxy, and no hidden backend.

The goal is simple: connect to Kavita, download books, read them as paginated pages, and keep progress synchronized across devices without making reading feel like a web app.

Latest release: [GitHub Releases](https://github.com/sgerner/turnleaf/releases/latest)

Tracked release notes: [RELEASE_NOTES.md](RELEASE_NOTES.md)

If setup, startup, or a Kavita refresh fails, use the **Diagnostics** controls shown on
onboarding errors and startup alerts, or open **Settings → Diagnostics** in the library.
Copy the log, save a `.txt` file with **Download log**, or use **View diagnostics** to
select the text manually, then paste or attach it in your GitHub issue. The log includes
sanitized endpoint statuses, failure categories, and unexpected field types, but excludes
your server address, API key, book titles, and response bodies. Up to 100 recent events
stay in app-private storage across restarts until you clear them or reset the server.

GitHub release bodies are generated from the matching versioned section in
`RELEASE_NOTES.md`; `## Unreleased` records changes that are still in
development.

## Recent release notes

### 0.16.0

- Surface **Turn pages with volume buttons** and **Invert hardware page buttons** under **Reading controls** in the main Library **Settings** dialog (synced with the in-book **Reading appearance** panel).

### 0.15.1

- Release closed books cleanly by removing leaked `epub.js` listeners.
- Speed up catalog sweeps by writing only changed rows to SQLite and keeping series detail requests flowing during full refreshes.

### 0.15.0

- Show, sort by, and review your Kavita series ratings (with optional cover rating badges).

### 0.14.0

- Add sepia reading mode, animated page turns with horizontal drag tracking, left/right tap-zone layout, and Android reader orientation lock.
- Add online and downloaded offline dictionary lookups, learned reading-speed time-left estimates, status bar reveal with a footer clock, subtle always-visible reading details, and a "Back to N%" return chip after jumps.
- Add optional **Reopen the last book on launch**, reading list neighbors in Book actions, and confirmation before opening external book links.
- Improve in-book search ordering, typed page/percentage jumps, and viewport resizing when the status bar toggles.

### 0.13.0

- Add system appearance mode with live OS sync, tap-zone presets (including swipe-only mode), cross-platform screen dimming, online Want to Read toggles, and v5 JSON preference backups.
- Improve sync conflict review, storage-full diagnostics, CBZ sibling isolation, and catalog query performance.

See [RELEASE_NOTES.md](RELEASE_NOTES.md) for the full release history.

## Screenshots

### Library

![Turnleaf library view](docs/screenshots/Library.png)

### Global Settings

![Turnleaf settings view](docs/screenshots/Global_Settings.png)

### Reader

![Turnleaf reader view](docs/screenshots/Reader.png)

### Reader Settings

![Turnleaf reader settings view](docs/screenshots/Reader_Settings.png)

### Contents

![Turnleaf table of contents view](docs/screenshots/Contents.png)

## Why this exists

I built Turnleaf because the existing options I tried did not fit the use case I wanted:

- Kavita's PWA scrolls books instead of rendering proper pages, and it does not provide offline access.
- Inkita also scrolls books.
- Inkavi is missing an ePub dependency.
- KOReader was difficult to get working reliably for cross-device sync.
- Kover renders books as one continuous block of text without the indentation and paragraph spacing I wanted.

Turnleaf is the small, direct answer to those problems.

## What Turnleaf does

- Connects directly to a Kavita server with the Kavita REST API.
- Browses book-oriented library content with offline Kavita shelves, searchable author/series/genre/tag and reading-status filters, Want to Read toggles, Kavita series ratings and reviews, an inline Highlights shelf tab, and incremental catalog refreshes.
- Downloads EPUBs into app-private storage for offline reading with cancel and retry support.
- Opens downloaded EPUBs instantly and reads them as paginated pages (with single- or two-column layouts, automatic spreads, and RTL/vertical book support) or continuous vertical scroll.
- Turns pages with configurable tap-zone layouts, swipes (optionally animated, with the page following your finger), or device volume/page buttons (configurable in **Settings** and **Reading appearance**, with optional inversion); scrubs within chapters, shows reader controls (with the system status bar on Android and iOS) on center tap, and displays reading details (chapter, clock, and learned time left) as a bar or subtle bottom-margin text.
- Synchronizes reading progress back to Kavita and restores the semantic EPUB location after reopening.
- Reopens the book you were reading if the app was closed mid-book (optional, on by default).
- Supports bookmarks, highlights, notes, inline EPUB 3 footnotes, in-book search, Markdown note export, and library/preferences backup and restore.
- Defines selected words with an opt-in online dictionary or a downloaded offline dictionary (`scripts/build-dictionary.mjs` builds one from WordNet or Wiktionary data).
- Tunes the reading experience with bundled and publisher fonts, size, margins, line height, paragraph/letter/word spacing, screen dimming, system/light/sepia/dark modes, themes, and (on Android) a reader-only portrait or landscape orientation lock.
- Localizes the interface across English, Simplified Chinese, Traditional Chinese, Spanish, French, Hindi, Portuguese, German, and Japanese.
- Keeps credentials in native secure storage instead of localStorage and stores durable app data in SQLite.

## Supported content

Turnleaf is intentionally narrow in scope.

Supported:

- EPUB books in Kavita Book and Light Novel libraries, including books with illustrations
- Text-first novels and long-form prose

Not supported:

- Manga
- Comics
- PDFs
- Audiobooks
- Magazines
- Image-based readers

That limitation is deliberate. Turnleaf is optimized for conventional book reading, not for every media type Kavita can host.

## Tech stack

Turnleaf is built with:

- Svelte 5
- TypeScript with strict type checking
- Vite
- Capacitor
- Skeleton UI
- Tailwind CSS
- EPUB.js for EPUB rendering
- SQLite for local structured data
- `@capacitor-community/sqlite` for durable app storage
- `@aparajita/capacitor-secure-storage` for Keychain / Keystore-backed credentials
- Capacitor Filesystem and File Transfer for native EPUB downloads
- DOMPurify for sanitizing Kavita-provided HTML

## Architecture

The app stays intentionally boring inside:

- Svelte components own the UI.
- Small domain modules handle Kavita, storage, downloads, sync, and reader state.
- SQLite stores server configuration, book metadata, reading state, and sync queue entries.
- Secure storage stores the credential reference and the actual secret.
- Downloaded EPUBs live in app-private native storage.
- Reader rendering is isolated inside a sandboxed EPUB.js iframe.

There is no repository layer, service locator, event bus, or backend abstraction for its own sake.

## Current limitations

- Only EPUB is supported.
- I do not have a Mac, so iOS has only been scaffolded and synchronized as far as Linux allows.
- Android is the only platform I have personally tested end-to-end.
- The browser dev server is useful for UI work, but native secure storage and native EPUB file handling are still Capacitor features.

Because the app is a Capacitor wrapper around a Svelte application, it should build on macOS for iOS once Xcode is available, but that has not been verified from this machine.

## Getting started

### Prerequisites

- Node.js 22 (see `.nvmrc`)
- npm
- For Android: Java 21, Android Studio, Android SDK, and an emulator or device
- For iOS on macOS: Xcode and CocoaPods
- Docker, if you want to run the local Kavita fixture

### Install

```bash
npm ci
npm run verify
```

`npm ci` installs the dependencies and enables the repository's Git hooks. The
single contributor check is `npm run verify`; it runs the production dependency
audit, formatting check, lint, type check, unit tests, and web build.

### Run the web app

```bash
npm run dev
```

Use this for fast UI iteration and browser-based testing of the Svelte app. Native storage, downloads, and secure credential storage require Capacitor builds.

When running the browser app against Kavita, the development proxy accepts
loopback `http://` and `https://` targets such as `http://localhost:5000`. It
rejects remote targets by default. To use a remote server, explicitly allow its
HTTPS origin before starting Vite:

```bash
TURNLEAF_DEV_PROXY_ORIGINS="https://books.example.com:5000" npm run dev
```

The proxy accepts only HTTP(S), rejects URL credentials, forwards only the
Kavita API headers it needs, limits request bodies to 1 MiB, and stops upstream
requests after 12 seconds. It does not follow redirects or forward cookies,
authorization, or forwarding headers. Plain HTTP is intentionally limited to
loopback development servers.

### Run a local Kavita server

Docker is optional, but it provides a repeatable server for onboarding, download,
offline, and reader testing:

```bash
npm run dev:kavita
npm run dev
```

Complete the one-time Kavita setup in [dev/README.md](dev/README.md). Stop the
fixture with `npm run dev:kavita:down`, or inspect it with
`npm run dev:kavita:logs`.

### Quality checks

```bash
npm run verify
```

Run `npm run format` separately when you intend to rewrite formatting.

## Android setup

Turnleaf has been tested on Android. The repo includes the Capacitor Android project and release/debug build scripts.

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
npm run android:doctor
npm run android:debug
```

`android:doctor` checks the SDK path, API 36, Android Build Tools, and Java 17+
before a Gradle build. `android:debug` and `android:release` repeat that check,
then pass the selected SDK path to both Capacitor sync and Gradle. If the SDK is
installed somewhere else, set `ANDROID_HOME` or create the ignored
`android/local.properties` file with its absolute path.

Useful follow-up commands:

```bash
npm run android:check
npm run android:lint
npm run android:test
npm run android:open
npm run android:smoke
npm run android:journey
npm run android:release
```

`android:check` validates the Gradle Wrapper and locked Gradle configurations,
`android:lint` runs Android Lint, and `android:test` runs Android JVM unit
tests. `android:smoke` installs the debug APK as `app.turnleaf.reader.debug` and
verifies that the app process starts on a connected emulator or USB device, while
`android:journey` runs the automated local-fixture reading journey on an
emulator (clearing app data before each run). The `.debug` application ID lets
debug builds run alongside a signed production install. `android:open` and
`ios:open` read an optional `.env` file when present, so a fresh checkout does
not need one. Copy `.env.example` to `.env` only when you need to set an Android
Studio path or a remote browser-proxy origin.

If you want to run from Android Studio, open the generated Android project after `cap sync` and use the usual emulator or device workflow.

## iOS setup on macOS

The iOS Capacitor project exists and can be synchronized on Linux, but I have not built or tested it because I do not have a Mac.

On macOS:

```bash
xcode-select --install
brew install node cocoapods
npm ci
npm run build
npm run ios:sync
npm run ios:open
```

Then in Xcode:

1. Open the generated app project.
2. Select the `App` target.
3. Set the development team and signing identity.
4. Confirm the bundle identifier is correct.
5. Build and run on a simulator or device.

If you are trying iOS, please report back what works and what does not.

## Contributing

Contributions and forks are welcome. The complete setup, testing, Android
validation, pull-request, and release-note workflow is in
[CONTRIBUTING.md](CONTRIBUTING.md).

Please keep changes small and direct:

- Prefer the simplest implementation that solves the problem.
- Avoid adding abstractions unless they earn their keep.
- Keep EPUB reading, Kavita integration, and local storage behavior explicit.
- Preserve offline-first behavior.
- Do not add new dependencies unless they are clearly necessary.

GitHub Actions runs `npm run verify`, Android Gradle lockfile/wrapper checks (`android:check`), debug build, lint, and JVM unit tests (`android:test`), an automated Android emulator reading journey (`npm run android:journey` on an API 36 `pixel_6` emulator), dependency review, and CodeQL scanning. PRs that touch native behavior should also be verified locally on the relevant platform when possible.

Use [DEVICE_VALIDATION.md](DEVICE_VALIDATION.md) to record automated emulator results separately from the manual physical-hardware accessibility, network-isolation, and offline-reopen acceptance pass. CI runs the automated emulator reading journey (`npm run android:journey`), which does not replace manual TalkBack or hardware network-trace validation.

Before opening a pull request, run:

```bash
npm run verify
```

If your change touches native behavior, also run the relevant Capacitor or Android build command.

Screenshots for UI changes are appreciated, especially for reader, settings, and library work.

## License

Turnleaf is released under the [MIT License](LICENSE).
