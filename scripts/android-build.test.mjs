import { describe, expect, it, vi } from 'vitest';
import {
  canReuseWebBuild,
  childEnvironment,
  gradleArgs,
  gradleTask,
  main,
  shouldVerifyAndroidGitClean,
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

  it('enables Android clean-git checks in CI or via explicit flag while stripping --check-git-clean from Gradle args', () => {
    expect(shouldVerifyAndroidGitClean({})).toBe(false);
    expect(shouldVerifyAndroidGitClean({ CI: 'true' })).toBe(true);
    expect(shouldVerifyAndroidGitClean({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(shouldVerifyAndroidGitClean({ TURNLEAF_CHECK_ANDROID_GIT_CLEAN: 'true' })).toBe(true);
    expect(shouldVerifyAndroidGitClean({}, ['--check-git-clean'])).toBe(true);
    expect(gradleArgs('release', ['--', '--no-daemon', '--check-git-clean'])).toEqual([
      'assembleRelease',
      '--no-daemon',
    ]);
  });

  it('fails before Gradle in CI when cap sync android leaves dirty git status under android/', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const calls = [];
    const errors = [];

    try {
      await main('debug', [], {
        environment: { CI: 'true', TURNLEAF_REUSE_WEB_BUILD: 'true' },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        run: vi.fn(async (cmd, args) => {
          calls.push([cmd, ...args].join(' '));
        }),
        verifyAndroidGitClean: () => {
          throw new Error(
            'Android project files have uncommitted or out-of-sync changes:\n M android/app/capacitor.build.gradle',
          );
        },
        log: () => {},
        errorLog: (msg) => errors.push(msg),
      });

      expect(calls).toEqual(['npm exec -- cap sync android']);
      expect(errors.join('\n')).toContain('android/app/capacitor.build.gradle');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('does not block local uncommitted Android source edits when CI is unset', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const verifySpy = vi.fn();
    const calls = [];

    try {
      await main('lint', [], {
        environment: { TURNLEAF_REUSE_WEB_BUILD: 'true' },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        run: vi.fn(async (cmd, args) => {
          calls.push([cmd, ...args].join(' '));
        }),
        verifyAndroidGitClean: verifySpy,
        log: () => {},
        errorLog: () => {},
      });

      expect(verifySpy).not.toHaveBeenCalled();
      expect(calls).toEqual(['npm exec -- cap sync android', './gradlew :app:lintDebug']);
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
