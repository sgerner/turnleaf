## Summary

## Checks

- [ ] `npm run verify` (includes `npm run cap:check`)
- [ ] `npm run cap:sync` and `npm run ios:check` (when changing Capacitor packages, `capacitor.config.ts`, or native manifests)
- [ ] `npm run android:check` (when changing Capacitor, Gradle, or Android behavior)
- [ ] `npm run android:debug` (when changing Capacitor or Android behavior)
- [ ] `npm run android:lint` (when changing Capacitor or Android behavior)
- [ ] `npm run android:test` (when changing Capacitor or Android behavior)
- [ ] `npm run android:smoke` (quick startup check when an emulator or USB device is available)
- [ ] `npm run android:journey` (automated emulator reading journey when an emulator is available; record result under **Automated emulator run** in [DEVICE_VALIDATION.md](../DEVICE_VALIDATION.md))
- [ ] Manual physical-hardware validation recorded separately under **Manual physical-hardware run** in [DEVICE_VALIDATION.md](../DEVICE_VALIDATION.md) when applicable (mark rows `not run` or `blocked` if no physical device is available)

## UI changes

- [ ] Screenshots or a short screen recording attached when the change is visible

## Security

- [ ] No secrets or credentials were added
- [ ] Dependency changes are intentional
- [ ] Any user-facing HTML is sanitized
