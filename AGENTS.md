# Turnleaf

- Keep changes small. Run `npm run check` and `npm run lint` while editing Svelte, TypeScript or scripts. Fix all warnings and import helpers explicitly from `vitest`.
- Run `npm run verify` before committing. It covers workflow pins, static Capacitor checks, audit, formatting, lint, types, unit tests and web build.
- Keep `## Unreleased` in `RELEASE_NOTES.md` current. The installed post-commit hook amends ordinary commits from their subjects even with `--no-verify`. Normal PRs must never finalize notes or bump package or lockfile versions.

## Native changes

Read the [native and release reference](docs/agent-release-reference.md) before native, signing, workflow or release work.

- For Capacitor or native edits, run `npm run cap:sync`, `npm run ios:check` and `npm run android:verify`. Run `npm run android:lock` for Android or Capacitor dependency changes.
- Treat Java, Xcode and Android Lint warnings as errors. Preserve lint limits and use minimal `@SuppressLint` helpers for legitimate host-JVM test exceptions.
- On macOS with Xcode, run `npm run ios:simulator` for the unsigned active architecture. Override with `TURNLEAF_IOS_SIMULATOR_ARCHS`.
- Prefer `TURNLEAF_STORE_FILE`, `TURNLEAF_STORE_PASSWORD`, `TURNLEAF_KEY_ALIAS` and `TURNLEAF_KEY_PASSWORD` over UTF-8 Java properties in `android/keystore.properties`. Never write signing secrets into CI workspaces. Use `npm run android:release -- --no-daemon` and `npm run android:verify-release`.

## Releases

- Only the checkout-free `attest-release-apk` job gets signing permissions. Keep builds read-only and disable credential persistence on checkout.
- Merging to `master` does not publish. Only clean `vX.Y.Z` tags advance latest. Manual dispatch publishes `vX.Y.Z+<run>` snapshots. Validate versioned notes with `npm run release:notes`.
- Cut releases only for user-facing changes in Unreleased. From clean, current `master`, run `npm run release:cut -- minor` for any feature or `npm run release:cut -- patch` for fixes alone. Preview with `--dry-run`. Reserve `--allow-non-shipping` for intentional non-Android releases.
