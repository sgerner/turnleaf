import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  parseCapacitorConfig,
  parseXmlPlist,
  projectRoot,
  resolveInstalledCapacitorPlugins,
  stripCodeComments,
  toCapacitorSwiftPackageName,
  toGradleProjectName,
} from './capacitor-plugins.mjs';
import {
  readAndroidManifestState,
  runCli,
  validateAndroidManifests,
  validateCapacitorManifests,
  verifyGitCleanAndroid,
} from './check-capacitor-manifests.mjs';

const cliScriptPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'check-capacitor-manifests.mjs',
);

describe('Capacitor plugin resolution and XML plist parsing', () => {
  it('resolves appId and all 7 installed Capacitor plugins for iOS and Android', () => {
    const resolved = resolveInstalledCapacitorPlugins(projectRoot);
    expect(resolved.errors).toEqual([]);
    expect(resolved.appId).toBe('app.turnleaf.reader');
    expect(resolved.iosPlugins.map((plugin) => plugin.packageName)).toEqual([
      'AparajitaCapacitorSecureStorage',
      'CapacitorCommunitySqlite',
      'CapacitorApp',
      'CapacitorFileTransfer',
      'CapacitorFilesystem',
      'CapacitorNetwork',
      'CapacitorStatusBar',
    ]);
    expect(resolved.androidPlugins.map((plugin) => plugin.gradleProject)).toEqual([
      ':aparajita-capacitor-secure-storage',
      ':capacitor-community-sqlite',
      ':capacitor-app',
      ':capacitor-file-transfer',
      ':capacitor-filesystem',
      ':capacitor-network',
      ':capacitor-status-bar',
    ]);
  });

  it('converts scoped and unscoped Capacitor package names accurately', () => {
    expect(toCapacitorSwiftPackageName('@aparajita/capacitor-secure-storage')).toBe(
      'AparajitaCapacitorSecureStorage',
    );
    expect(toCapacitorSwiftPackageName('@capacitor-community/sqlite')).toBe(
      'CapacitorCommunitySqlite',
    );
    expect(toGradleProjectName('@aparajita/capacitor-secure-storage')).toBe(
      ':aparajita-capacitor-secure-storage',
    );
    expect(toGradleProjectName('@capacitor/file-transfer')).toBe(':capacitor-file-transfer');
  });

  it('strips comments without corrupting URLs inside string literals and parses capacitor.config.ts', () => {
    const source = `
      // appId: 'com.commented.out'
      const url = "https://github.com/ionic-team/capacitor-swift-pm.git"; /* block */
      export default {
        appId: 'app.turnleaf.reader',
      };
    `;
    expect(stripCodeComments(source)).toContain(
      '"https://github.com/ionic-team/capacitor-swift-pm.git"',
    );
    expect(parseCapacitorConfig(source)).toEqual({
      appId: 'app.turnleaf.reader',
      includePlugins: null,
    });
    expect(() => parseCapacitorConfig('export default { appName: "Turnleaf" };')).toThrow(
      'must define a non-empty string literal appId',
    );
  });

  it('rejects malformed XML tags and invalid PropertyList structures', () => {
    expect(
      parseXmlPlist(
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>OK</key><true/></dict></plist>',
      ),
    ).toEqual({
      ok: true,
      dict: { OK: true },
      fieldTypes: { OK: 'boolean' },
    });

    for (const badXml of [
      '',
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Broken</dict></plist>',
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Unescaped & Amp</key><true/></dict></plist>',
      '<?xml version="1.0"?><plist version="1.0"><dict><key>DanglingKey</key></dict></plist>',
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Dup</key><true/><key>Dup</key><false/></dict></plist>',
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Unknown</key><bogus/></dict></plist>',
    ]) {
      const parsed = parseXmlPlist(badXml, 'test.plist');
      expect(parsed.ok).toBe(false);
    }
  });
});

describe('Android Capacitor Gradle manifest validation', () => {
  it('validates the checked-in repository Android manifests and unified Capacitor manifests', () => {
    expect(validateAndroidManifests(readAndroidManifestState(projectRoot))).toEqual({
      ok: true,
      errors: [],
    });
    expect(validateCapacitorManifests(projectRoot)).toEqual({
      ok: true,
      iosOk: true,
      androidOk: true,
      errors: [],
    });
  });

  it('fails when any plugin is removed from capacitor.build.gradle or capacitor.settings.gradle', () => {
    const state = readAndroidManifestState(projectRoot);
    expect(state.androidPlugins.length).toBeGreaterThanOrEqual(7);

    for (const plugin of state.androidPlugins) {
      const escapedProject = plugin.gradleProject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const withoutBuildDep = validateAndroidManifests({
        ...state,
        capacitorBuildGradleContent: state.capacitorBuildGradleContent.replace(
          new RegExp(`^.*implementation\\s+project\\('${escapedProject}'\\).*$\\n?`, 'm'),
          '',
        ),
      });
      expect(withoutBuildDep.ok).toBe(false);
      expect(withoutBuildDep.errors.join('\n')).toContain(
        `android/app/capacitor.build.gradle is missing \`implementation project('${plugin.gradleProject}')\``,
      );

      const withoutSettingsInclude = validateAndroidManifests({
        ...state,
        capacitorSettingsGradleContent: state.capacitorSettingsGradleContent.replace(
          new RegExp(`^include\\s+'${escapedProject}'$\\n?`, 'm'),
          '',
        ),
      });
      expect(withoutSettingsInclude.ok).toBe(false);
      expect(withoutSettingsInclude.errors.join('\n')).toContain(
        `android/capacitor.settings.gradle is missing \`include '${plugin.gradleProject}'\``,
      );
    }
  });

  it('rejects applicationId drift, stale plugins, and non-existent projectDir paths', () => {
    const state = readAndroidManifestState(projectRoot);

    const driftedAppId = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        'applicationId "app.turnleaf.reader"',
        'applicationId "com.example.other"',
      ),
    });
    expect(driftedAppId.ok).toBe(false);
    expect(driftedAppId.errors).toContain(
      'android/app/build.gradle applicationId (com.example.other) does not match capacitor.config.ts appId app.turnleaf.reader.',
    );

    const missingProjectDir = validateAndroidManifests({
      ...state,
      capacitorSettingsGradleContent: state.capacitorSettingsGradleContent.replace(
        '../node_modules/@capacitor/app/android',
        '../node_modules/@capacitor/nonexistent-plugin/android',
      ),
    });
    expect(missingProjectDir.ok).toBe(false);
    expect(missingProjectDir.errors.join('\n')).toContain('does not exist on disk');

    const stalePlugin = validateAndroidManifests({
      ...state,
      capacitorBuildGradleContent: state.capacitorBuildGradleContent.replace(
        "implementation project(':capacitor-status-bar')",
        "implementation project(':capacitor-status-bar')\n    implementation project(':capacitor-camera')",
      ),
    });
    expect(stalePlugin.ok).toBe(false);
    expect(stalePlugin.errors.join('\n')).toContain(
      'android/app/capacitor.build.gradle declares unexpected plugin dependency ":capacitor-camera"',
    );
  });

  it('rejects missing, commented-out, overwritten, or disabled JavaCompile warning flags in android/app/build.gradle', () => {
    const state = readAndroidManifestState(projectRoot);

    const missingXlint = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        "['-Xlint:all', '-Werror']",
        "['-Werror']",
      ),
    });
    expect(missingXlint.ok).toBe(false);
    expect(missingXlint.errors).toEqual([
      'android/app/build.gradle must configure JavaCompile tasks with "-Xlint:all" in options.compilerArgs.',
    ]);

    const missingWerror = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        "['-Xlint:all', '-Werror']",
        "['-Xlint:all']",
      ),
    });
    expect(missingWerror.ok).toBe(false);
    expect(missingWerror.errors).toEqual([
      'android/app/build.gradle must configure JavaCompile tasks with "-Werror" in options.compilerArgs.',
    ]);

    const commentedJavaCompile = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        /tasks\.withType\(JavaCompile\)\.configureEach\s*\{[\s\S]*?\}/,
        (block) => `/* ${block} */`,
      ),
    });
    expect(commentedJavaCompile.ok).toBe(false);
    expect(commentedJavaCompile.errors).toEqual([
      'android/app/build.gradle must configure JavaCompile tasks with "-Xlint:all" in options.compilerArgs.',
      'android/app/build.gradle must configure JavaCompile tasks with "-Werror" in options.compilerArgs.',
    ]);

    const overwrittenArgs = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        "options.compilerArgs.addAll(['-Xlint:all', '-Werror'])",
        "options.compilerArgs.addAll(['-Xlint:all', '-Werror'])\n    options.compilerArgs = ['-Werror']",
      ),
    });
    expect(overwrittenArgs.ok).toBe(false);
    expect(overwrittenArgs.errors).toEqual([
      'android/app/build.gradle must configure JavaCompile tasks with "-Xlint:all" in options.compilerArgs.',
    ]);

    for (const disabledFlag of ['-Xlint:none', '-Xlint:-deprecation', '-nowarn']) {
      const weakenedFlags = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          "['-Xlint:all', '-Werror']",
          `['-Xlint:all', '-Werror', '${disabledFlag}']`,
        ),
      });
      expect(weakenedFlags.ok).toBe(false);
      expect(weakenedFlags.errors).toEqual([
        `android/app/build.gradle must not disable javac warnings in JavaCompile tasks (found ${disabledFlag}).`,
      ]);
    }

    const disabledOptionsWarnings = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        "options.compilerArgs.addAll(['-Xlint:all', '-Werror'])",
        "options.warnings = false\n    options.compilerArgs.addAll(['-Xlint:all', '-Werror'])",
      ),
    });
    expect(disabledOptionsWarnings.ok).toBe(false);
    expect(disabledOptionsWarnings.errors).toEqual([
      'android/app/build.gradle must not set options.warnings = false in JavaCompile tasks.',
    ]);

    const disabledLintWarnings = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        'warningsAsErrors = true',
        'warningsAsErrors = false',
      ),
    });
    expect(disabledLintWarnings.ok).toBe(false);
    expect(disabledLintWarnings.errors).toEqual([
      'android/app/build.gradle must not set lint warningsAsErrors = false.',
    ]);
  });

  it('enforces clean git status --porcelain -- android and prints git diff -- android when dirty', () => {
    const cleanExec = vi.fn(() => '');
    expect(() =>
      verifyGitCleanAndroid({ cwd: '/repo', execFileSyncImpl: cleanExec }),
    ).not.toThrow();
    expect(cleanExec).toHaveBeenCalledWith('git', ['status', '--porcelain', '--', 'android'], {
      cwd: '/repo',
      encoding: 'utf8',
    });

    const loggedDiffs = [];
    const dirtyExec = vi.fn((_cmd, args) => {
      if (args[0] === 'status') {
        return ' M android/app/capacitor.build.gradle\n';
      }
      return 'diff --git a/android/app/capacitor.build.gradle b/android/app/capacitor.build.gradle\n-old\n+new\n';
    });

    expect(() =>
      verifyGitCleanAndroid({
        cwd: '/repo',
        execFileSyncImpl: dirtyExec,
        errorLog: (msg) => loggedDiffs.push(msg),
      }),
    ).toThrow('Run `npm run cap:sync` and commit the updated files in android/.');
    expect(loggedDiffs).toEqual([
      'diff --git a/android/app/capacitor.build.gradle b/android/app/capacitor.build.gradle\n-old\n+new',
    ]);
  });

  it('runs the CLI read-only without mutating files and instructs contributors to run npm run cap:sync on drift', () => {
    const okRun = spawnSync(process.execPath, [cliScriptPath], { encoding: 'utf8' });
    expect(okRun.status).toBe(0);
    expect(okRun.stdout).toContain('Verified iOS and Android Capacitor manifests statically.');

    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-cap-manifests-'));
    try {
      symlinkSync(join(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir');
      symlinkSync(join(projectRoot, 'package.json'), join(tempRoot, 'package.json'));
      symlinkSync(join(projectRoot, 'package-lock.json'), join(tempRoot, 'package-lock.json'));
      symlinkSync(join(projectRoot, 'capacitor.config.ts'), join(tempRoot, 'capacitor.config.ts'));
      symlinkSync(join(projectRoot, 'ios'), join(tempRoot, 'ios'), 'dir');

      mkdirSync(join(tempRoot, 'android', 'app'), { recursive: true });
      const androidState = readAndroidManifestState(projectRoot);
      writeFileSync(
        join(tempRoot, 'android', 'app', 'build.gradle'),
        androidState.appBuildGradleContent,
      );
      writeFileSync(
        join(tempRoot, 'android', 'capacitor.settings.gradle'),
        androidState.capacitorSettingsGradleContent,
      );
      const driftedBuildGradle = androidState.capacitorBuildGradleContent.replace(
        "    implementation project(':capacitor-network')\n",
        '',
      );
      writeFileSync(join(tempRoot, 'android', 'app', 'capacitor.build.gradle'), driftedBuildGradle);

      const logs = [];
      const errors = [];
      const exitCode = runCli(['--root', tempRoot], {
        log: (msg) => logs.push(msg),
        errorLog: (msg) => errors.push(msg),
      });
      expect(exitCode).toBe(1);
      expect(logs).toEqual([]);
      expect(errors.join('\n')).toContain('android/app/capacitor.build.gradle');
      expect(errors.join('\n')).toContain('npm run cap:sync');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('surfaces missing or version-skewed package-lock.json through validateCapacitorManifests and cap:check CLI', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-cap-lockfile-'));
    try {
      symlinkSync(join(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir');
      symlinkSync(join(projectRoot, 'package.json'), join(tempRoot, 'package.json'));
      symlinkSync(join(projectRoot, 'capacitor.config.ts'), join(tempRoot, 'capacitor.config.ts'));
      symlinkSync(join(projectRoot, 'ios'), join(tempRoot, 'ios'), 'dir');
      symlinkSync(join(projectRoot, 'android'), join(tempRoot, 'android'), 'dir');

      // 1. Missing package-lock.json fails cap:check
      const missingResult = validateCapacitorManifests(tempRoot);
      expect(missingResult).toEqual({
        ok: false,
        iosOk: false,
        androidOk: true,
        errors: ['Missing npm lockfile at package-lock.json.'],
      });

      // 2. Skewed package-lock.json version and packages[""].version fails cap:check CLI
      const parsedPkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
      const skewedLock = JSON.parse(readFileSync(join(projectRoot, 'package-lock.json'), 'utf8'));
      skewedLock.version = '0.4.0';
      skewedLock.packages[''].version = '0.4.0';
      writeFileSync(
        join(tempRoot, 'package-lock.json'),
        `${JSON.stringify(skewedLock, null, 2)}\n`,
      );

      const skewedResult = validateCapacitorManifests(tempRoot);
      expect(skewedResult).toEqual({
        ok: false,
        iosOk: false,
        androidOk: true,
        errors: [
          `package-lock.json version (0.4.0) does not match package.json version ${parsedPkg.version}.`,
          `package-lock.json packages[""].version (0.4.0) does not match package.json version ${parsedPkg.version}.`,
        ],
      });

      const cliErrors = [];
      const exitCode = runCli(['--root', tempRoot], {
        log: () => {},
        errorLog: (msg) => cliErrors.push(msg),
      });
      expect(exitCode).toBe(1);
      expect(cliErrors.join('\n')).toContain('package-lock.json version (0.4.0)');
      expect(cliErrors.join('\n')).toContain('package-lock.json packages[""].version (0.4.0)');
      expect(cliErrors.join('\n')).toContain('npm install --package-lock-only');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
