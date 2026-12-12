import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROID_CAP_SYNC_TIMEOUT_MS,
  ANDROID_GRADLE_STOP_TIMEOUT_MS,
  ANDROID_GRADLE_TIMEOUT_MS,
  ANDROID_WEB_BUILD_TIMEOUT_MS,
  KNOWN_GRADLE_DISTRIBUTIONS,
  canReuseWebBuild,
  childEnvironment,
  discoverGradleSubprojects,
  gradleArgs,
  gradleCheckTasks,
  gradleLockTasks,
  gradleTask,
  gradleVerifyTasks,
  main,
  parseGradleProperties,
  pruneStaleSubprojectLocks,
  shouldSkipAndroidSync,
  shouldVerifyAndroidGitClean,
  verifyGradleWrapper,
  verifyTrackedLockfiles,
} from './android-build.mjs';

const tempDirs = [];

function createTempAndroidDir() {
  const dir = mkdtempSync(join(tmpdir(), 'turnleaf-android-build-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('android-build helpers', () => {
  it('maps supported modes to Gradle tasks and rejects unknown modes', () => {
    expect(gradleTask('debug')).toBe('assembleDebug');
    expect(gradleTask('release')).toBe('assembleRelease');
    expect(gradleTask('lint')).toBe(':app:lintDebug');
    expect(gradleTask('test')).toBe(':app:testDebugUnitTest');
    expect(gradleTask('lock')).toBe('buildEnvironment');
    expect(gradleTask('check')).toBe('buildEnvironment');
    expect(gradleTask('verify')).toBe('buildEnvironment');
    expect(() => gradleTask('unknown')).toThrow('Unsupported Android build mode: unknown');
    expect(() => gradleTask(undefined)).toThrow('Unsupported Android build mode: undefined');
    expect(gradleArgs('test', ['--', '--no-daemon'])).toEqual([
      ':app:testDebugUnitTest',
      '--no-daemon',
    ]);
    expect(gradleArgs('test', ['--', '--no-daemon', '--check-git-clean'])).toEqual([
      ':app:testDebugUnitTest',
      '--no-daemon',
    ]);
  });

  it('builds Gradle lock and check task lists across root buildEnvironment and subprojects', () => {
    const subprojects = [':app', ':capacitor-android', ':capacitor-preferences'];
    expect(gradleLockTasks(subprojects)).toEqual([
      'buildEnvironment',
      ':app:dependencies',
      ':capacitor-android:dependencies',
      ':capacitor-preferences:dependencies',
    ]);
    expect(gradleCheckTasks(subprojects)).toEqual([
      'buildEnvironment',
      ':app:verifyDependencyLocks',
      ':capacitor-android:verifyDependencyLocks',
      ':capacitor-preferences:verifyDependencyLocks',
    ]);
    expect(gradleArgs('lock', ['--', '--no-daemon'], { subprojects })).toEqual([
      'buildEnvironment',
      ':app:dependencies',
      ':capacitor-android:dependencies',
      ':capacitor-preferences:dependencies',
      '--write-locks',
      '--no-daemon',
    ]);
    expect(
      gradleArgs('check', ['--', '--no-daemon', '--check-git-clean'], { subprojects }),
    ).toEqual([
      'buildEnvironment',
      ':app:verifyDependencyLocks',
      ':capacitor-android:verifyDependencyLocks',
      ':capacitor-preferences:verifyDependencyLocks',
      '--no-daemon',
    ]);
    expect(gradleVerifyTasks(subprojects)).toEqual([
      'buildEnvironment',
      ':app:verifyDependencyLocks',
      ':capacitor-android:verifyDependencyLocks',
      ':capacitor-preferences:verifyDependencyLocks',
      'assembleDebug',
      ':app:lintDebug',
      ':app:testDebugUnitTest',
    ]);
    expect(
      gradleArgs('verify', ['--', '--no-daemon', '--check-git-clean'], { subprojects }),
    ).toEqual([
      'buildEnvironment',
      ':app:verifyDependencyLocks',
      ':capacitor-android:verifyDependencyLocks',
      ':capacitor-preferences:verifyDependencyLocks',
      'assembleDebug',
      ':app:lintDebug',
      ':app:testDebugUnitTest',
      '--no-daemon',
    ]);
  });

  it('reuses the web build only when TURNLEAF_REUSE_WEB_BUILD is explicitly true', () => {
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: 'true' })).toBe(true);
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: 'false' })).toBe(false);
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: '1' })).toBe(false);
    expect(canReuseWebBuild({})).toBe(false);
  });

  it('skips cap sync android only when TURNLEAF_SKIP_ANDROID_SYNC is explicitly true', () => {
    expect(shouldSkipAndroidSync({ TURNLEAF_SKIP_ANDROID_SYNC: 'true' })).toBe(true);
    expect(shouldSkipAndroidSync({ TURNLEAF_SKIP_ANDROID_SYNC: 'false' })).toBe(false);
    expect(shouldSkipAndroidSync({ TURNLEAF_SKIP_ANDROID_SYNC: '1' })).toBe(false);
    expect(shouldSkipAndroidSync({})).toBe(false);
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

  it('enables Android clean-git checks in check mode, CI, or explicit flag while disabling them in lock mode', () => {
    expect(shouldVerifyAndroidGitClean({})).toBe(false);
    expect(shouldVerifyAndroidGitClean({ CI: 'true' })).toBe(true);
    expect(shouldVerifyAndroidGitClean({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(shouldVerifyAndroidGitClean({ TURNLEAF_CHECK_ANDROID_GIT_CLEAN: 'true' })).toBe(true);
    expect(shouldVerifyAndroidGitClean({}, ['--check-git-clean'])).toBe(true);
    expect(shouldVerifyAndroidGitClean({}, [], 'check')).toBe(true);
    expect(shouldVerifyAndroidGitClean({}, [], 'verify')).toBe(true);
    expect(shouldVerifyAndroidGitClean({ CI: 'true' }, ['--check-git-clean'], 'lock')).toBe(false);
    expect(gradleArgs('release', ['--', '--no-daemon', '--check-git-clean'])).toEqual([
      'assembleRelease',
      '--no-daemon',
    ]);
  });

  it('verifies the repository Gradle Wrapper -bin.zip URL, distributionSha256Sum, and wrapper JAR SHA-256', async () => {
    const verified = await verifyGradleWrapper({
      fetchImpl: () => {
        throw new Error('unexpected network fetch for known Gradle version');
      },
    });
    const expected = KNOWN_GRADLE_DISTRIBUTIONS.get(verified.gradleVersion);
    expect(expected).toBeDefined();
    expect(verified.distributionSha256Sum).toBe(expected.binSha256);
    expect(verified.wrapperJarSha256).toBe(expected.wrapperJarSha256);
  });

  it('parses escaped Gradle wrapper properties and rejects -all.zip, missing checksums, and tampered wrapper JARs', async () => {
    const androidDir = createTempAndroidDir();
    const wrapperDir = join(androidDir, 'gradle', 'wrapper');
    mkdirSync(wrapperDir, { recursive: true });

    const jarContent = Buffer.from('test-gradle-wrapper-jar');
    const jarSha = createHash('sha256').update(jarContent).digest('hex');
    const binSha = 'a'.repeat(64);
    const knownDistributions = new Map([
      ['9.9.9', { binSha256: binSha, wrapperJarSha256: jarSha }],
    ]);

    const propsPath = join(wrapperDir, 'gradle-wrapper.properties');
    const jarPath = join(wrapperDir, 'gradle-wrapper.jar');
    writeFileSync(jarPath, jarContent);
    writeFileSync(
      propsPath,
      [
        '# comment',
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.9-bin.zip',
        `distributionSha256Sum=${binSha}`,
        'validateDistributionUrl=true',
      ].join('\n'),
    );

    const parsed = parseGradleProperties(
      'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.9-bin.zip\n!ignored=true\n',
    );
    expect(parsed.get('distributionUrl')).toBe(
      'https://services.gradle.org/distributions/gradle-9.9.9-bin.zip',
    );

    await expect(verifyGradleWrapper({ androidDir, knownDistributions })).resolves.toEqual({
      gradleVersion: '9.9.9',
      distributionSha256Sum: binSha,
      wrapperJarSha256: jarSha,
    });

    writeFileSync(
      propsPath,
      [
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.9-all.zip',
        `distributionSha256Sum=${binSha}`,
        'validateDistributionUrl=true',
      ].join('\n'),
    );
    await expect(verifyGradleWrapper({ androidDir, knownDistributions })).rejects.toThrow(
      'gradle-<version>-bin.zip',
    );

    writeFileSync(
      propsPath,
      [
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.9-bin.zip',
        'distributionSha256Sum=deadbeef',
        'validateDistributionUrl=true',
      ].join('\n'),
    );
    await expect(verifyGradleWrapper({ androidDir, knownDistributions })).rejects.toThrow(
      '64-character lowercase hex distributionSha256Sum',
    );

    writeFileSync(
      propsPath,
      [
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.9-bin.zip',
        `distributionSha256Sum=${'b'.repeat(64)}`,
        'validateDistributionUrl=true',
      ].join('\n'),
    );
    await expect(verifyGradleWrapper({ androidDir, knownDistributions })).rejects.toThrow(
      'distributionSha256Sum mismatch',
    );

    writeFileSync(
      propsPath,
      [
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.9-bin.zip',
        `distributionSha256Sum=${binSha}`,
        'validateDistributionUrl=true',
      ].join('\n'),
    );
    writeFileSync(jarPath, Buffer.from('tampered-jar'));
    await expect(verifyGradleWrapper({ androidDir, knownDistributions })).rejects.toThrow(
      'gradle-wrapper.jar SHA-256 mismatch',
    );
  });

  it('fetches official Gradle checksums when verifying a new Dependabot Gradle version', async () => {
    const androidDir = createTempAndroidDir();
    const wrapperDir = join(androidDir, 'gradle', 'wrapper');
    mkdirSync(wrapperDir, { recursive: true });

    const jarContent = Buffer.from('future-wrapper-jar');
    const jarSha = createHash('sha256').update(jarContent).digest('hex');
    const binSha = 'c'.repeat(64);
    writeFileSync(join(wrapperDir, 'gradle-wrapper.jar'), jarContent);
    writeFileSync(
      join(wrapperDir, 'gradle-wrapper.properties'),
      [
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-10.0.0-bin.zip',
        `distributionSha256Sum=${binSha}`,
        'validateDistributionUrl=true',
      ].join('\n'),
    );

    const fetchSpy = vi.fn(async (url) => ({
      ok: true,
      status: 200,
      text: async () => (url.endsWith('-bin.zip.sha256') ? `${binSha}\n` : `${jarSha}  wrapper\n`),
    }));

    await expect(
      verifyGradleWrapper({
        androidDir,
        knownDistributions: new Map(),
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({
      gradleVersion: '10.0.0',
      distributionSha256Sum: binSha,
      wrapperJarSha256: jarSha,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('discovers Gradle subprojects, prunes stale subproject locks, and validates tracked lockfiles', () => {
    const androidDir = createTempAndroidDir();
    mkdirSync(join(androidDir, 'app'), { recursive: true });
    mkdirSync(join(androidDir, 'gradle', 'dependency-locks'), { recursive: true });

    writeFileSync(
      join(androidDir, 'settings.gradle'),
      "// include ':commented-out'\ninclude ':app'\n",
    );
    writeFileSync(
      join(androidDir, 'capacitor.settings.gradle'),
      "include ':capacitor-android'\ninclude ':capacitor-app'\n",
    );

    const subprojects = discoverGradleSubprojects(androidDir);
    expect(subprojects).toEqual([':app', ':capacitor-android', ':capacitor-app']);

    const validModuleLock =
      '# This is a Gradle generated file for dependency locking.\norg.example:demo:1.0.0=compileClasspath\nempty=\n';
    const validEmptyOnlyLock =
      '# This is a Gradle generated file for dependency locking.\nempty=compileClasspath\n';

    writeFileSync(join(androidDir, 'settings-gradle.lockfile'), validModuleLock);
    writeFileSync(join(androidDir, 'buildscript-gradle.lockfile'), validModuleLock);
    writeFileSync(join(androidDir, 'app', 'gradle.lockfile'), validModuleLock);
    writeFileSync(
      join(androidDir, 'gradle', 'dependency-locks', 'capacitor-android.lockfile'),
      validModuleLock,
    );
    writeFileSync(
      join(androidDir, 'gradle', 'dependency-locks', 'capacitor-app.lockfile'),
      validEmptyOnlyLock,
    );
    writeFileSync(
      join(androidDir, 'gradle', 'dependency-locks', 'removed-plugin.lockfile'),
      validModuleLock,
    );

    expect(() => verifyTrackedLockfiles(androidDir, subprojects)).toThrow(
      'stale lockfile: android/gradle/dependency-locks/removed-plugin.lockfile',
    );

    expect(pruneStaleSubprojectLocks(androidDir, subprojects)).toEqual(['removed-plugin.lockfile']);
    expect(() => verifyTrackedLockfiles(androidDir, subprojects)).not.toThrow();

    writeFileSync(join(androidDir, 'settings-gradle.lockfile'), '# header\nempty=\n');
    expect(() => verifyTrackedLockfiles(androidDir, subprojects)).not.toThrow();

    writeFileSync(
      join(androidDir, 'gradle', 'dependency-locks', 'capacitor-app.lockfile'),
      '# This is a Gradle generated file for dependency locking.\n# Manual edits are not advised.\n',
    );
    expect(() => verifyTrackedLockfiles(androidDir, subprojects)).toThrow(
      'invalid or unlocked: android/gradle/dependency-locks/capacitor-app.lockfile',
    );

    writeFileSync(
      join(androidDir, 'gradle', 'dependency-locks', 'capacitor-app.lockfile'),
      'locked\n',
    );
    expect(() => verifyTrackedLockfiles(androidDir, subprojects)).toThrow(
      'invalid or unlocked: android/gradle/dependency-locks/capacitor-app.lockfile',
    );

    writeFileSync(
      join(androidDir, 'gradle', 'dependency-locks', 'capacitor-app.lockfile'),
      validEmptyOnlyLock,
    );
    writeFileSync(join(androidDir, 'app', 'gradle.lockfile'), '');
    expect(() => verifyTrackedLockfiles(androidDir, subprojects)).toThrow(
      'missing or empty: android/app/gradle.lockfile',
    );
  });

  it('runs lock and check modes with expected Gradle lock arguments and git-clean guards, and preflights lockfiles in non-lock modes', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const subprojects = [':app', ':capacitor-android'];

    try {
      const lockCalls = [];
      const pruneSpy = vi.fn();
      const lockVerifySpy = vi.fn();
      const gitCleanSpy = vi.fn();

      await main('lock', ['--', '--no-daemon'], {
        environment: { CI: 'true', TURNLEAF_REUSE_WEB_BUILD: 'true' },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        pruneLocks: pruneSpy,
        verifyLockfiles: lockVerifySpy,
        verifyAndroidGitClean: gitCleanSpy,
        run: vi.fn(async (cmd, args) => {
          lockCalls.push([cmd, ...args].join(' '));
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(pruneSpy).toHaveBeenCalledWith(expect.any(String), subprojects);
      expect(lockVerifySpy).not.toHaveBeenCalled();
      expect(gitCleanSpy).not.toHaveBeenCalled();
      expect(lockCalls).toEqual([
        'npm exec -- cap sync android',
        './gradlew buildEnvironment :app:dependencies :capacitor-android:dependencies --write-locks --no-daemon',
      ]);
      expect(process.exitCode).toBeUndefined();

      const checkCalls = [];
      const verifyLocksSpy = vi.fn();
      const checkGitCleanSpy = vi.fn();

      await main('check', ['--', '--no-daemon'], {
        environment: { TURNLEAF_REUSE_WEB_BUILD: 'true' },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        verifyLockfiles: verifyLocksSpy,
        verifyAndroidGitClean: checkGitCleanSpy,
        run: vi.fn(async (cmd, args) => {
          checkCalls.push([cmd, ...args].join(' '));
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(verifyLocksSpy).toHaveBeenCalledWith(expect.any(String), subprojects);
      expect(checkGitCleanSpy).toHaveBeenCalledTimes(2);
      expect(checkCalls).toEqual([
        'npm exec -- cap sync android',
        './gradlew buildEnvironment :app:verifyDependencyLocks :capacitor-android:verifyDependencyLocks --no-daemon',
      ]);
      expect(process.exitCode).toBeUndefined();

      for (const nonLockMode of ['debug', 'lint', 'test', 'verify', 'release']) {
        process.exitCode = undefined;
        const modeCalls = [];
        const modeErrors = [];
        const discoverSpy = vi.fn(() => subprojects);
        const failLocksSpy = vi.fn(() => {
          throw new Error(`comment-only lockfile in ${nonLockMode}`);
        });

        await main(nonLockMode, ['--', '--no-daemon'], {
          environment: { TURNLEAF_REUSE_WEB_BUILD: 'true' },
          platform: 'linux',
          validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
          detectJava: () => ({ ok: true, major: 21 }),
          verifyWrapper: async () => ({}),
          discoverSubprojects: discoverSpy,
          verifyLockfiles: failLocksSpy,
          verifyAndroidGitClean: () => {},
          run: vi.fn(async (cmd, args) => {
            modeCalls.push([cmd, ...args].join(' '));
          }),
          log: () => {},
          errorLog: (msg) => modeErrors.push(msg),
        });

        expect(discoverSpy).toHaveBeenCalledTimes(1);
        expect(failLocksSpy).toHaveBeenCalledWith(expect.any(String), subprojects);
        expect(modeCalls).toEqual(['npm exec -- cap sync android']);
        expect(modeErrors).toEqual([`comment-only lockfile in ${nonLockMode}`]);
        expect(process.exitCode).toBe(1);
      }
      process.exitCode = undefined;
    } finally {
      process.exitCode = previousExitCode;
    }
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

  it('runs test mode with :app:testDebugUnitTest, honors TURNLEAF_REUSE_WEB_BUILD, strips signing secrets, and enforces CI git-clean checks', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const subprojects = [':app', ':capacitor-android'];

    try {
      const ciCalls = [];
      const ciEnvs = [];
      const ciVerifyLocksSpy = vi.fn();
      const ciGitCleanSpy = vi.fn();

      await main('test', ['--', '--no-daemon'], {
        environment: {
          CI: 'true',
          TURNLEAF_REUSE_WEB_BUILD: 'true',
          TURNLEAF_STORE_FILE: '/tmp/release.jks',
          TURNLEAF_STORE_PASSWORD: 'secret-store-password',
          TURNLEAF_KEY_ALIAS: 'turnleaf',
          TURNLEAF_KEY_PASSWORD: 'secret-key-password',
        },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        verifyLockfiles: ciVerifyLocksSpy,
        verifyAndroidGitClean: ciGitCleanSpy,
        run: vi.fn(async (cmd, args, options) => {
          ciCalls.push([cmd, ...args].join(' '));
          ciEnvs.push(options.env);
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(ciVerifyLocksSpy).toHaveBeenCalledWith(expect.any(String), subprojects);
      expect(ciGitCleanSpy).toHaveBeenCalledTimes(2);
      expect(ciCalls).toEqual([
        'npm exec -- cap sync android',
        './gradlew :app:testDebugUnitTest --no-daemon',
      ]);
      for (const env of ciEnvs) {
        expect(env.TURNLEAF_STORE_FILE).toBeUndefined();
        expect(env.TURNLEAF_STORE_PASSWORD).toBeUndefined();
        expect(env.TURNLEAF_KEY_ALIAS).toBeUndefined();
        expect(env.TURNLEAF_KEY_PASSWORD).toBeUndefined();
      }
      expect(process.exitCode).toBeUndefined();

      const localCalls = [];
      const localGitCleanSpy = vi.fn();

      await main('test', [], {
        environment: { TURNLEAF_REUSE_WEB_BUILD: 'true' },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        verifyLockfiles: () => {},
        verifyAndroidGitClean: localGitCleanSpy,
        run: vi.fn(async (cmd, args) => {
          localCalls.push([cmd, ...args].join(' '));
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(localGitCleanSpy).not.toHaveBeenCalled();
      expect(localCalls).toEqual([
        'npm exec -- cap sync android',
        './gradlew :app:testDebugUnitTest',
      ]);
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('runs verify mode with combined Gradle tasks, clean-git checks, and stripped signing secrets', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const subprojects = [':app', ':capacitor-android'];

    try {
      const verifyCalls = [];
      const verifyEnvs = [];
      const verifyLocksSpy = vi.fn();
      const verifyGitCleanSpy = vi.fn();

      await main('verify', ['--', '--no-daemon'], {
        environment: {
          TURNLEAF_REUSE_WEB_BUILD: 'true',
          TURNLEAF_STORE_FILE: '/tmp/release.jks',
          TURNLEAF_STORE_PASSWORD: 'secret-store-password',
          TURNLEAF_KEY_ALIAS: 'turnleaf',
          TURNLEAF_KEY_PASSWORD: 'secret-key-password',
        },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        verifyLockfiles: verifyLocksSpy,
        verifyAndroidGitClean: verifyGitCleanSpy,
        run: vi.fn(async (cmd, args, options) => {
          verifyCalls.push([cmd, ...args].join(' '));
          verifyEnvs.push(options.env);
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(verifyLocksSpy).toHaveBeenCalledWith(expect.any(String), subprojects);
      expect(verifyGitCleanSpy).toHaveBeenCalledTimes(2);
      expect(verifyCalls).toEqual([
        'npm exec -- cap sync android',
        './gradlew buildEnvironment :app:verifyDependencyLocks :capacitor-android:verifyDependencyLocks assembleDebug :app:lintDebug :app:testDebugUnitTest --no-daemon',
      ]);
      for (const env of verifyEnvs) {
        expect(env.TURNLEAF_STORE_FILE).toBeUndefined();
        expect(env.TURNLEAF_STORE_PASSWORD).toBeUndefined();
        expect(env.TURNLEAF_KEY_ALIAS).toBeUndefined();
        expect(env.TURNLEAF_KEY_PASSWORD).toBeUndefined();
      }
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('skips cap sync android when TURNLEAF_SKIP_ANDROID_SYNC is true and fails fast if capacitor.settings.gradle is missing', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const subprojects = [':app', ':capacitor-android'];

    try {
      const skippedCalls = [];
      const verifyLocksSpy = vi.fn();
      const gitCleanSpy = vi.fn();

      await main('lint', ['--', '--no-daemon'], {
        environment: {
          CI: 'true',
          TURNLEAF_REUSE_WEB_BUILD: 'true',
          TURNLEAF_SKIP_ANDROID_SYNC: 'true',
        },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        verifyLockfiles: verifyLocksSpy,
        verifyAndroidGitClean: gitCleanSpy,
        run: vi.fn(async (cmd, args) => {
          skippedCalls.push([cmd, ...args].join(' '));
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(verifyLocksSpy).toHaveBeenCalledWith(expect.any(String), subprojects);
      expect(gitCleanSpy).toHaveBeenCalledTimes(2);
      expect(skippedCalls).toEqual(['./gradlew :app:lintDebug --no-daemon']);
      expect(process.exitCode).toBeUndefined();

      const unsyncedCalls = [];
      await main('lint', [], {
        environment: {
          TURNLEAF_REUSE_WEB_BUILD: 'true',
          TURNLEAF_SKIP_ANDROID_SYNC: 'false',
        },
        platform: 'linux',
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        discoverSubprojects: () => subprojects,
        verifyLockfiles: () => {},
        verifyAndroidGitClean: () => {},
        run: vi.fn(async (cmd, args) => {
          unsyncedCalls.push([cmd, ...args].join(' '));
        }),
        log: () => {},
        errorLog: () => {},
      });

      expect(unsyncedCalls).toEqual(['npm exec -- cap sync android', './gradlew :app:lintDebug']);
      expect(process.exitCode).toBeUndefined();

      const missingSyncDir = createTempAndroidDir();
      writeFileSync(join(missingSyncDir, 'settings.gradle'), "include ':app'\n");
      const missingSyncCalls = [];
      const missingSyncErrors = [];

      await main('release', ['--', '--no-daemon'], {
        environment: {
          TURNLEAF_REUSE_WEB_BUILD: 'true',
          TURNLEAF_SKIP_ANDROID_SYNC: 'true',
        },
        platform: 'linux',
        androidDir: missingSyncDir,
        validateSdk: () => ({ ok: true, sdk: { path: '/opt/android-sdk' } }),
        detectJava: () => ({ ok: true, major: 21 }),
        verifyWrapper: async () => ({}),
        verifyLockfiles: () => {},
        verifyAndroidGitClean: () => {},
        run: vi.fn(async (cmd, args) => {
          missingSyncCalls.push([cmd, ...args].join(' '));
        }),
        log: () => {},
        errorLog: (msg) => missingSyncErrors.push(msg),
      });

      expect(missingSyncCalls).toEqual([]);
      expect(missingSyncErrors).toEqual([
        'Missing android/capacitor.settings.gradle. Run `npm run android:lock` or `npm run cap:sync`.',
      ]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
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
