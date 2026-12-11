# Device validation checklist

This checklist separates automated Android build and emulator checks from manual physical-hardware validation. Record automated emulator runs and physical-hardware checks separately—along with the device or emulator image, Android version, app commit, and date—so a passing automated build or emulator journey is never treated as proof of physical-device accessibility or network isolation.

## Automated checks

Run these from a clean checkout before a manual hardware pass:

```sh
npm ci
npm run verify
npm run android:check
npm run android:debug
npm run android:lint
npm run android:test
npm run android:smoke
npm run android:journey
```

`npm run verify` runs the same web and static Capacitor quality gates used by pull-request CI (`web-and-android-checks`), which also runs `npm run ios:check`, `npm run android:check`, `npm run android:debug`, `npm run android:lint`, and `npm run android:test`. `android:smoke` installs the debug APK as `app.turnleaf.reader.debug`, starts its main activity, and verifies that the application process stays alive—useful for quick USB device or emulator startup checks, and still run by `.github/workflows/android-release.yml` against the signed release APK. The `.debug` application ID lets contributors test alongside a signed production install without replacing it.

The pull-request CI emulator job (`android-emulator-smoke`) runs `npm run android:journey` on an API 36 `pixel_6` (`google_apis`, `x86_64`) emulator. `scripts/android-reading-journey.mjs` clears app data and automates an end-to-end local-fixture journey covering:

- **Redirect auth isolation**: blocks cross-origin cover and EPUB download redirects without leaking the Kavita API key to the redirected origin, while following valid same-origin redirects.
- **Download cancellation**: cancels gated EPUB downloads via both the card cancel control and Android Back (verifying Android Back closes open dialogs and filter panels before cancelling an active transfer).
- **Hostile EPUB isolation**: opens an EPUB fixture with hostile remote script, stylesheet, image, and navigation references and verifies zero external/hostile requests while local manifest styles and embedded fonts continue to render.
- **Offline reopen**: switches the fixture offline, runs `am force-stop`, relaunches and reloads the app, and verifies zero outbound requests while restoring the saved offline cover, chapter markup/styles, and mid-chapter reading position.
- **Unvalidated Wi-Fi sync**: re-enables Wi-Fi against a local captive-portal check so Android reports unvalidated Wi-Fi (`connectionType: 'wifi'`, `connected: false`) and verifies queued mid-chapter reading progress syncs on reconnect.

## Manual hardware checks: Android accessibility pass

These checks are **manual physical-hardware checks** that extend beyond `npm run android:journey`: the automated emulator fixture does not exercise TalkBack spoken announcements, screen-reader swipe traversal, dialog focus trapping, 200% system font/display scaling, or orientation changes. Use a physical Android device whenever possible (or explicitly mark hardware rows as `not run` / `blocked` if you only have an emulator). Enable TalkBack and large display/text settings before opening the app.

1. From onboarding, move through every field and action with TalkBack swipe navigation. Each control must have a useful spoken label, and focus must remain visible after opening or closing a panel.
2. In the library, open settings, the book actions menu, and the conflict dialog. Confirm that focus enters the dialog, stays inside while tabbing or swiping, closes with Back/Escape, and returns to the opener after filtering or deleting a book.
3. In the reader, use the Contents, Text, Marks, Notes, and Sync controls. Confirm that each toggle announces its expanded state and that the panel title is announced once. Verify that the page controls remain available without relying on the three tap zones.
4. Set text and display size to 200% and rotate between portrait and landscape. Essential labels, progress, dialogs, and close controls must remain reachable without horizontal clipping or overlap.
5. Test light, dark, and e-ink themes with keyboard focus and TalkBack. Selected modes must have a state cue in addition to color, and all primary controls must remain at least 44 CSS pixels (the app uses 48px compact targets for these controls).
6. Select a passage in an EPUB, save a local note, navigate to its highlight, edit it, export Markdown, close the reader, and reopen it. TalkBack must be able to reach the note form and saved annotation actions.
7. Open a multi-page EPUB chapter with TalkBack enabled and reading controls hidden. Confirm that the EPUB reading frame announces the book title (`iframe[title]`), both an unfocused top-edge tap in the reserved gutter and focus-driven `"Show reading controls"` activation reveal the toolbar without intercepting EPUB text, top and bottom edge reveal zones and the progress bar do not clip or overlap text lines, and swiping forward and backward across paginated columns advances full columns cleanly and persists the updated reading position after closing and reopening the book. Open Contents, Text, Marks, Notes, Search, and a divergent Sync confirmation (`alertdialog` with reading controls hidden), confirming that TalkBack swipe navigation stays strictly inside the active dialog (cannot reach background EPUB content, tap zones, or toolbar) and returns focus to the opener when dismissed with Close or Back.

Record any failure with a screenshot, the spoken label, the focused element, and the exact reproduction path. A passing automated test suite or emulator journey does not replace this manual hardware pass.

## Manual hardware checks: Network and content isolation pass

These checks are **manual physical-hardware checks** that extend beyond the local loopback emulator fixture in `npm run android:journey`. While the emulator journey covers cross-origin redirects, download cancellation, hostile EPUB subresources, offline force-stop reopen, and simulated unvalidated Wi-Fi, physical hardware is still required to validate real HTTPS-to-HTTP downgrades, LAN-only Wi-Fi routers without WAN access, private/split-tunnel VPNs (such as WireGuard or Tailscale), Android Quick Settings VPN toggles, and true airplane-mode radio shutdown.

Use a test server that can return a redirect, an HTTPS-to-HTTP downgrade, malformed JSON, an HTML error body, and a valid EPUB containing remote image/CSS/navigation references.

1. Configure the server URL and confirm that the normal API, cover, download, and progress requests include the auth header only on the intended Kavita origin.
2. Return a cross-origin redirect and an HTTPS downgrade from each authenticated endpoint. The browser client, native client, and cover loader must fail the request without sending the auth header to the redirected origin.
3. Open the hostile EPUB fixture and capture WebView requests. No script, form submission, remote stylesheet, remote image, SVG resource, media poster, or external navigation may execute or receive the auth key. Internal chapter, fragment, and local stylesheet links must continue to work.
4. Interrupt an EPUB download and verify that the partial file is not advertised as available. Reopen the app offline and confirm that a previously completed EPUB remains readable.
5. Connect the Android device to a LAN-only Wi-Fi network without WAN access (where Android reports Wi-Fi without validated internet) hosting Kavita. Confirm that onboarding, catalog refresh, cover caching, EPUB download, API key update, and reading progress sync succeed without false offline warnings.
6. Connect the Android device over a private VPN (such as WireGuard or Tailscale) to a private Kavita address, including split-tunnel or unvalidated VPN configurations. Confirm that catalog refresh, cover caching, EPUB download, and progress sync succeed, and that disconnecting the VPN or moving to mobile data where Kavita is unreachable shows the saved library after one failed refresh and pauses background cover and sync requests. Verify that switching transports (`wifi` ↔ `cellular` or reconnecting from `none`), flipping `validated` (`true` ↔ `false`, such as moving from public Wi-Fi to unvalidated LAN Wi-Fi or connecting an unvalidated VPN), or leaving Turnleaf to connect a VPN or Wi-Fi network in another app and resuming Turnleaf (`appStateChange`) automatically refreshes the catalog and syncs queued progress. When toggling a split-tunnel or already-validated VPN directly from the Android Quick Settings shade without leaving Turnleaf, neither `@capacitor/network` nor `appStateChange` fires; confirm that tapping **Refresh library** or **Retry sync** (or backgrounding and resuming the app) recovers reachability and syncs progress.
7. Disable all device radios (airplane mode with Wi-Fi and mobile data off) and verify that opening Turnleaf, reading a downloaded book, and restarting the app send zero requests and disable refresh, sync, and download controls.

For Android, capture the WebView request log or a proxy trace with the test server origin and destination redacted only after verifying that no credentials appear. Store the result with the release candidate’s validation record.

## Result record

Use this record in the release checklist or PR description, keeping automated emulator results separate from manual physical-hardware sign-off. Contributors without a physical Android device may still run `npm run android:journey` on an emulator and mark hardware rows as `not run` or `blocked`.

### Automated emulator run

| Field                                                                  | Value                           |
| ---------------------------------------------------------------------- | ------------------------------- |
| Commit / version                                                       |                                 |
| Date                                                                   |                                 |
| Emulator image / profile (e.g. API 36 `pixel_6` `google_apis`)         |                                 |
| Web & Android build checks (`verify`, `android:check/debug/lint/test`) | pass / fail / blocked / not run |
| Automated emulator journey (`android:journey`)                         | pass / fail / blocked / not run |
| Startup smoke test (`android:smoke`)                                   | pass / fail / blocked / not run |

### Manual physical-hardware run

| Field                                      | Value                           |
| ------------------------------------------ | ------------------------------- |
| Commit / version                           |                                 |
| Date                                       |                                 |
| Physical device                            |                                 |
| Android version                            |                                 |
| TalkBack version and display/text settings |                                 |
| Manual accessibility pass                  | pass / fail / blocked / not run |
| Manual network & content isolation pass    | pass / fail / blocked / not run |
| Defects / follow-up                        |                                 |
