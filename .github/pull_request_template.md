## Summary

## Checks

- [ ] `npm run verify` (includes `npm run cap:check`)
- [ ] `npm run cap:sync` and `npm run ios:check` (when changing Capacitor packages, `capacitor.config.ts`, or native manifests)
- [ ] `npm run android:debug` (when changing Capacitor or Android behavior)
- [ ] `npm run android:lint` (when changing Capacitor or Android behavior)
- [ ] `npm run android:test` (when changing Capacitor or Android behavior)
- [ ] `npm run android:smoke` (when an emulator or device is available)
- [ ] Manual/device validation recorded in [DEVICE_VALIDATION.md](../DEVICE_VALIDATION.md) when applicable

## UI changes

- [ ] Screenshots or a short screen recording attached when the change is visible

## Security

- [ ] No secrets or credentials were added
- [ ] Dependency changes are intentional
- [ ] Any user-facing HTML is sanitized
