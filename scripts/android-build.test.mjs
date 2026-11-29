import { describe, expect, it, vi } from 'vitest';
import {
  ANDROID_CAP_SYNC_TIMEOUT_MS,
  ANDROID_GRADLE_STOP_TIMEOUT_MS,
  ANDROID_GRADLE_TIMEOUT_MS,
  ANDROID_WEB_BUILD_TIMEOUT_MS,
  canReuseWebBuild,
  childEnvironment,
  gradleTask,
  main,
} from './android-build.mjs';

describe('android-build helpers', () => {
  it('maps supported modes to Gradle tasks and rejects unknown modes', () => {
    expect(gradleTask('debug')).toBe('assembleDebug');
    expect(gradleTask('release')).toBe('assembleRelease');
    expect(gradleTask('lint')).toBe(':app:lintDebug');
    expect(() => gradleTask('unknown')).toThrow('Unsupported Android build mode: unknown');
    expect(() => gradleTask(undefined)).toThrow('Unsupported Android build mode: undefined');
  });

  it('reuses the web build only when TURNLEAF_REUSE_WEB_BUILD is explicitly true', () => {
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: 'true' })).toBe(true);
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: 'false' })).toBe(false);
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: '1' })).toBe(false);
    expect(canReuseWebBuild({})).toBe(false);
  });

  it('propagates the selected Android SDK path into the child environment', () => {
    expect(
      childEnvironment('/opt/android/sdk', {
        ANDROID_HOME: '/previous/sdk',
        ANDROID_SDK_ROOT: '/previous/root',
        PATH: '/usr/bin',
        TURNLEAF_REUSE_WEB_BUILD: 'true',
      }),
    ).toEqual({
      ANDROID_HOME: '/opt/android/sdk',
      ANDROID_SDK_ROOT: '/opt/android/sdk',
      PATH: '/usr/bin',
      TURNLEAF_REUSE_WEB_BUILD: 'true',
    });
  });

  it('bounds web build, Capacitor sync, Gradle build, and release daemon stop with timeoutMs', async () => {
    const runSpy = vi.fn().mockResolvedValue(undefined);
    await main('release', ['--', '--no-daemon'], {
      environment: {},
      platform: 'linux',
      validateSdk: () => ({ ok: true, sdk: { path: '/opt/android/sdk' } }),
      detectJava: () => ({ ok: true }),
      run: runSpy,
      log: vi.fn(),
      errorLog: vi.fn(),
    });

    expect(runSpy).toHaveBeenCalledTimes(4);
    expect(runSpy.mock.calls[0][1]).toEqual(['run', 'build']);
    expect(runSpy.mock.calls[0][2]).toMatchObject({
      label: 'npm run build',
      timeoutMs: ANDROID_WEB_BUILD_TIMEOUT_MS,
    });
    expect(runSpy.mock.calls[1][1]).toEqual(['exec', '--', 'cap', 'sync', 'android']);
    expect(runSpy.mock.calls[1][2]).toMatchObject({
      label: 'cap sync android',
      timeoutMs: ANDROID_CAP_SYNC_TIMEOUT_MS,
    });
    expect(runSpy.mock.calls[2][1]).toEqual(['assembleRelease', '--no-daemon']);
    expect(runSpy.mock.calls[2][2]).toMatchObject({
      label: './gradlew assembleRelease',
      timeoutMs: ANDROID_GRADLE_TIMEOUT_MS,
    });
    expect(runSpy.mock.calls[3][1]).toEqual(['--stop']);
    expect(runSpy.mock.calls[3][2]).toMatchObject({
      label: './gradlew --stop',
      timeoutMs: ANDROID_GRADLE_STOP_TIMEOUT_MS,
    });
  });
});
