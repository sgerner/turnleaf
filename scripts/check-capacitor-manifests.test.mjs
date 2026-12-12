import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  extractNodeModulesPackageChain,
  extractNodeModulesPackageName,
  extractOverridePackageName,
  extractPackageSwiftNodeModuleKeys,
  normalizeRepoPath,
  parseCapacitorConfig,
  parseSupportedLocalesFromSource,
  parseXmlDocument,
  parseXmlPlist,
  projectRoot,
  resolveInstalledCapacitorPlugins,
  resolveLockPackagePath,
  stripCodeComments,
  toCapacitorSwiftPackageName,
  toGradleProjectName,
} from './capacitor-plugins.mjs';
import {
  parseAndroidLintInfo,
  readAndroidManifestState,
  runCli,
  validateAndroidManifests,
  validateCapacitorManifests,
  verifyGitCleanAndroid,
} from './check-capacitor-manifests.mjs';
import { readIosManifestState } from './ios-sync.mjs';

const cliScriptPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'check-capacitor-manifests.mjs',
);

describe('Capacitor plugin resolution and XML plist parsing', () => {
  it('resolves appId and all 6 installed Capacitor plugins for iOS and Android', () => {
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
    ]);
    expect(resolved.androidPlugins.map((plugin) => plugin.gradleProject)).toEqual([
      ':aparajita-capacitor-secure-storage',
      ':capacitor-community-sqlite',
      ':capacitor-app',
      ':capacitor-file-transfer',
      ':capacitor-filesystem',
      ':capacitor-network',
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

    const parsedDoc = parseXmlDocument(
      '<?xml version="1.0" encoding="utf-8"?><paths xmlns:android="http://schemas.android.com/apk/res/android"><cache-path name="shared_cache" path="shared/" /></paths>',
      'file_paths.xml',
    );
    expect(parsedDoc).toEqual({
      ok: true,
      root: {
        tagName: 'paths',
        attributes: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
        children: [
          {
            tagName: 'cache-path',
            attributes: { name: 'shared_cache', path: 'shared/' },
            children: [],
            textContent: '',
          },
        ],
        textContent: '',
      },
    });

    for (const badDoc of [
      '',
      '<manifest><unclosed></manifest>',
      '<manifest><uses-permission android:name="android.permission.INTERNET" /></manifest>',
      '<!DOCTYPE foo [<!ENTITY xxe "secret">]><foo>&xxe;</foo>',
    ]) {
      expect(parseXmlDocument(badDoc, 'bad.xml').ok).toBe(false);
    }
  });

  it('normalizes repo paths and parses lockfile chains, overrides, Package.swift keys, and hoisted paths without loading jsdom', () => {
    expect(normalizeRepoPath('  ././scripts\\capacitor-plugins.mjs  ')).toBe(
      'scripts/capacitor-plugins.mjs',
    );
    expect(normalizeRepoPath('/packages/local-plugin/')).toBe('packages/local-plugin/');
    expect(normalizeRepoPath('.nvmrc')).toBe('.nvmrc');
    expect(normalizeRepoPath('')).toBe('');
    expect(normalizeRepoPath(null)).toBe('');

    expect(extractNodeModulesPackageChain('node_modules/@capacitor/cli/node_modules/tar')).toEqual([
      '@capacitor/cli',
      'tar',
    ]);
    expect(
      extractNodeModulesPackageChain(
        'packages/local-plugin/node_modules/@capacitor/core/node_modules/tar',
      ),
    ).toEqual(['@capacitor/core', 'tar']);
    expect(extractNodeModulesPackageChain('src/lib/app.ts')).toEqual([]);
    expect(extractNodeModulesPackageChain('my_node_modules/pkg')).toEqual([]);

    expect(extractNodeModulesPackageName('node_modules/@capacitor/cli/node_modules/tar')).toBe(
      'tar',
    );
    expect(
      extractNodeModulesPackageName('packages/local-plugin/node_modules/@aparajita/secure'),
    ).toBe('@aparajita/secure');
    expect(extractNodeModulesPackageName('src/App.svelte')).toBe('');

    expect(extractOverridePackageName('tar@^8.0.4')).toBe('tar');
    expect(extractOverridePackageName('tar')).toBe('tar');
    expect(extractOverridePackageName('@capacitor/cli@^8.6.3')).toBe('@capacitor/cli');
    expect(extractOverridePackageName('@capacitor/cli')).toBe('@capacitor/cli');
    expect(extractOverridePackageName('.')).toBe('');
    expect(extractOverridePackageName('')).toBe('');

    const swiftKeys = extractPackageSwiftNodeModuleKeys(
      [
        '.package(name: "CapApp", path: "../../../node_modules/@capacitor/app"),\r',
        '.package(name: "Custom", path: "..\\\\..\\\\..\\\\node_modules\\\\@acme\\\\custom-plugin/"),\r',
        '.package(name: "Cordova", path: "../../capacitor-cordova-ios-plugins"),\r',
      ].join('\n'),
    );
    expect([...swiftKeys]).toEqual([
      'node_modules/@capacitor/app',
      'node_modules/@acme/custom-plugin',
    ]);

    const packages = {
      'node_modules/tar': { version: '8.0.4' },
      'node_modules/shared-leaf': { version: '1.0.0' },
      'node_modules/@capacitor/cli': { version: '8.6.3' },
      'node_modules/@capacitor/cli/node_modules/tar': { version: '7.5.0' },
      'packages/local-plugin': { version: '0.1.0' },
    };
    expect(resolveLockPackagePath(packages, 'node_modules/@capacitor/cli', 'tar')).toBe(
      'node_modules/@capacitor/cli/node_modules/tar',
    );
    expect(resolveLockPackagePath(packages, 'node_modules/@capacitor/cli', 'shared-leaf')).toBe(
      'node_modules/shared-leaf',
    );
    expect(resolveLockPackagePath(packages, './packages/local-plugin', 'shared-leaf')).toBe(
      'node_modules/shared-leaf',
    );
    expect(resolveLockPackagePath(packages, '', 'missing-pkg')).toBeNull();

    const isolatedDir = mkdtempSync(join(tmpdir(), 'turnleaf-cap-leaf-preinstall-'));
    try {
      mkdirSync(join(isolatedDir, 'scripts'), { recursive: true });
      copyFileSync(
        join(projectRoot, 'scripts', 'capacitor-plugins.mjs'),
        join(isolatedDir, 'scripts', 'capacitor-plugins.mjs'),
      );
      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import { normalizeRepoPath, extractOverridePackageName } from "./scripts/capacitor-plugins.mjs"; console.log(normalizeRepoPath("./a\\\\b"), extractOverridePackageName("@capacitor/cli@^8.6.3"));',
        ],
        { cwd: isolatedDir, encoding: 'utf8' },
      );
      expect(probe.status).toBe(0);
      expect(probe.stdout.trim()).toBe('a/b @capacitor/cli');
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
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
    expect(state.androidPlugins.length).toBeGreaterThanOrEqual(6);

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
        "implementation project(':capacitor-network')",
        "implementation project(':capacitor-network')\n    implementation project(':capacitor-camera')",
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
      timeout: 15_000,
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
      symlinkSync(join(projectRoot, '.nvmrc'), join(tempRoot, '.nvmrc'));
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
      symlinkSync(join(projectRoot, '.nvmrc'), join(tempRoot, '.nvmrc'));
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

  it('parses balanced Gradle lint blocks and rejects missing flags, disable overrides, checkReleaseBuilds = false, and deprecated lintOptions', () => {
    const state = readAndroidManifestState(projectRoot);
    expect(parseAndroidLintInfo(state.appBuildGradleContent)).toMatchObject({
      hasLintBlock: true,
      hasLintOptionsBlock: false,
      abortOnError: true,
      warningsAsErrors: true,
      checkTestSources: true,
      checkReleaseBuildsDisabled: false,
      hasDisableDirective: false,
    });

    const missingAbortOnError = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace('abortOnError = true', ''),
    });
    expect(missingAbortOnError.ok).toBe(false);
    expect(missingAbortOnError.errors).toEqual([
      'android/app/build.gradle must configure android.lint with abortOnError = true.',
    ]);

    const falseAbortOnError = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        'abortOnError = true',
        'abortOnError false',
      ),
    });
    expect(falseAbortOnError.ok).toBe(false);
    expect(falseAbortOnError.errors).toEqual([
      'android/app/build.gradle must configure android.lint with abortOnError = true.',
    ]);

    const missingWarningsAsErrors = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace('warningsAsErrors = true', ''),
    });
    expect(missingWarningsAsErrors.ok).toBe(false);
    expect(missingWarningsAsErrors.errors).toEqual([
      'android/app/build.gradle must configure android.lint with warningsAsErrors = true.',
    ]);

    const missingCheckTestSources = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace('checkTestSources = true', ''),
    });
    expect(missingCheckTestSources.ok).toBe(false);
    expect(missingCheckTestSources.errors).toEqual([
      'android/app/build.gradle must configure android.lint with checkTestSources = true.',
    ]);

    const falseCheckTestSources = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        'checkTestSources = true',
        'checkTestSources = false',
      ),
    });
    expect(falseCheckTestSources.ok).toBe(false);
    expect(falseCheckTestSources.errors).toEqual([
      'android/app/build.gradle must configure android.lint with checkTestSources = true.',
    ]);

    for (const releaseBypass of ['checkReleaseBuilds = false', 'checkReleaseBuilds false']) {
      const disabledReleaseLint = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          'checkTestSources = true',
          `checkTestSources = true\n        ${releaseBypass}`,
        ),
      });
      expect(disabledReleaseLint.ok).toBe(false);
      expect(disabledReleaseLint.errors).toEqual([
        'android/app/build.gradle must not set lint checkReleaseBuilds = false.',
      ]);
    }

    for (const disableSnippet of [
      "disable 'NewApi'",
      "disable('NewApi', 'InlinedApi')",
      "disable += ['NewApi']",
      "disable = ['NewApi']",
      "disable.add('NewApi')",
      "ignore 'NewApi'",
    ]) {
      const withDisable = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          'checkTestSources = true',
          `checkTestSources = true\n        ${disableSnippet}`,
        ),
      });
      expect(withDisable.ok).toBe(false);
      expect(withDisable.errors.join('\n')).toContain(
        'android/app/build.gradle must not disable Android Lint checks in lint (found NewApi',
      );
    }

    const commentedLintBlock = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        /\blint\s*\{[\s\S]*?\}/,
        (block) => `/* ${block} */`,
      ),
    });
    expect(commentedLintBlock.ok).toBe(false);
    expect(commentedLintBlock.errors).toEqual([
      'android/app/build.gradle must configure android.lint with warningsAsErrors = true.',
      'android/app/build.gradle must configure android.lint with abortOnError = true.',
      'android/app/build.gradle must configure android.lint with checkTestSources = true.',
    ]);

    const deprecatedLintOptions = validateAndroidManifests({
      ...state,
      appBuildGradleContent: `${state.appBuildGradleContent}\nandroid {\n    lintOptions {\n        abortOnError true\n    }\n}\n`,
    });
    expect(deprecatedLintOptions.ok).toBe(false);
    expect(deprecatedLintOptions.errors).toContain(
      'android/app/build.gradle must use the android.lint block instead of deprecated lintOptions.',
    );
  });

  it('rejects ignoreWarnings, isIgnoreWarnings, and unauthorized or non-literal informational lint rules', () => {
    const state = readAndroidManifestState(projectRoot);
    expect(state.lintBaselineXmlExists).toBe(true);
    expect(state.androidLintXmlExists).toBe(false);
    expect(state.androidAppLintXmlExists).toBe(false);
    expect(parseAndroidLintInfo(state.appBuildGradleContent)).toMatchObject({
      ignoreWarnings: null,
      ignoreWarningsEnabled: false,
      ignoreWarningsNonLiteral: false,
      informationalRules: [
        'AndroidGradlePluginVersion',
        'GradleDependency',
        'NewerVersionAvailable',
      ],
      hasNonLiteralInformational: false,
      hasLintConfigDirective: false,
      baselineValues: ["file('lint-baseline.xml')"],
    });

    // 1. ignoreWarnings and isIgnoreWarnings (block and dotted, true and non-literal)
    const explicitFalseIgnoreWarnings = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        'checkTestSources = true',
        'checkTestSources = true\n        ignoreWarnings = false',
      ),
    });
    expect(explicitFalseIgnoreWarnings.ok).toBe(true);

    for (const snippet of [
      'ignoreWarnings = true',
      'ignoreWarnings true',
      'isIgnoreWarnings = true',
      'ignoreWarnings = someFlag',
      'isIgnoreWarnings = someFlag',
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          'checkTestSources = true',
          `checkTestSources = true\n        ${snippet}`,
        ),
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        'android/app/build.gradle must not enable lint ignoreWarnings (or assign a non-literal value).',
      ]);
    }

    for (const dottedSnippet of [
      'android.lint.ignoreWarnings = true',
      'android.lint.isIgnoreWarnings = true',
      'android.lint.ignoreWarnings = someFlag',
      'lint.isIgnoreWarnings = someFlag',
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: `${state.appBuildGradleContent}\n${dottedSnippet}\n`,
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        'android/app/build.gradle must not enable lint ignoreWarnings (or assign a non-literal value).',
      ]);
    }

    // 2. informational allowlist and non-literal expressions (block and dotted)
    for (const extraInformational of [
      "informational += ['NewApi']",
      "informational.add('NewApi')",
      "informational 'NewApi'",
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          'checkTestSources = true',
          `checkTestSources = true\n        ${extraInformational}`,
        ),
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        'android/app/build.gradle lint informational must only allow [AndroidGradlePluginVersion, GradleDependency, NewerVersionAvailable] (found NewApi).',
      ]);
    }

    for (const dottedInformational of [
      "android.lint.informational += ['AuthLeak']",
      "lint.informational.add('AuthLeak')",
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: `${state.appBuildGradleContent}\n${dottedInformational}\n`,
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        'android/app/build.gradle lint informational must only allow [AndroidGradlePluginVersion, GradleDependency, NewerVersionAvailable] (found AuthLeak).',
      ]);
    }

    for (const nonLiteralInformational of [
      'informational += extraRules',
      "informational = ['GradleDependency', extraRule]",
      'informational += ["${dynamicRule}"]',
      'informational.add(extraRule)',
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          'checkTestSources = true',
          `checkTestSources = true\n        ${nonLiteralInformational}`,
        ),
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toContain(
        'android/app/build.gradle must only configure literal rule IDs in lint informational.',
      );
    }

    const dottedNonLiteralInformational = validateAndroidManifests({
      ...state,
      appBuildGradleContent: `${state.appBuildGradleContent}\nandroid.lint.informational = extraRules\n`,
    });
    expect(dottedNonLiteralInformational.ok).toBe(false);
    expect(dottedNonLiteralInformational.errors).toContain(
      'android/app/build.gradle must only configure literal rule IDs in lint informational.',
    );
  });

  it('rejects lintConfig directives and redirected lint baseline assignments in android/app/build.gradle', () => {
    const state = readAndroidManifestState(projectRoot);

    for (const lintConfigSnippet of [
      "lintConfig = file('custom-lint.xml')",
      "lintConfig file('custom-lint.xml')",
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          'checkTestSources = true',
          `checkTestSources = true\n        ${lintConfigSnippet}`,
        ),
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        'android/app/build.gradle must not configure lintConfig in android.lint.',
      ]);
    }

    const dottedLintConfig = validateAndroidManifests({
      ...state,
      appBuildGradleContent: `${state.appBuildGradleContent}\nandroid.lint.lintConfig = file('custom-lint.xml')\n`,
    });
    expect(dottedLintConfig.ok).toBe(false);
    expect(dottedLintConfig.errors).toEqual([
      'android/app/build.gradle must not configure lintConfig in android.lint.',
    ]);

    const doubleQuotedBaseline = validateAndroidManifests({
      ...state,
      appBuildGradleContent: state.appBuildGradleContent.replace(
        "baseline = file('lint-baseline.xml')",
        'baseline = file("lint-baseline.xml")',
      ),
    });
    expect(doubleQuotedBaseline.ok).toBe(true);

    for (const badBaseline of [
      "file('other-baseline.xml')",
      "file('../lint-baseline.xml')",
      "rootProject.file('lint-baseline.xml')",
      'customBaselineFile',
    ]) {
      const result = validateAndroidManifests({
        ...state,
        appBuildGradleContent: state.appBuildGradleContent.replace(
          "baseline = file('lint-baseline.xml')",
          `baseline = ${badBaseline}`,
        ),
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        `android/app/build.gradle lint baseline must only point to file('lint-baseline.xml') (found ${badBaseline}).`,
      ]);
    }

    const dottedBadBaseline = validateAndroidManifests({
      ...state,
      appBuildGradleContent: `${state.appBuildGradleContent}\nandroid.lint.baseline = file('other-baseline.xml')\n`,
    });
    expect(dottedBadBaseline.ok).toBe(false);
    expect(dottedBadBaseline.errors).toEqual([
      "android/app/build.gradle lint baseline must only point to file('lint-baseline.xml') (found file('other-baseline.xml')).",
    ]);
  });

  it('rejects malformed or out-of-scope lint-baseline.xml entries and auto-discovered lint.xml files', () => {
    const state = readAndroidManifestState(projectRoot);

    const malformedBaseline = validateAndroidManifests({
      ...state,
      lintBaselineXmlContent: '<issues><issue id="IconLauncherShape"></issues>',
    });
    expect(malformedBaseline.ok).toBe(false);
    expect(malformedBaseline.errors.join('\n')).toContain('contains malformed XML');

    const wrongRootBaseline = validateAndroidManifests({
      ...state,
      lintBaselineXmlContent: '<?xml version="1.0" encoding="UTF-8"?><baseline />',
    });
    expect(wrongRootBaseline.ok).toBe(false);
    expect(wrongRootBaseline.errors).toEqual([
      'android/app/lint-baseline.xml root XML element must be <issues>, found <baseline>.',
    ]);

    const unauthorizedBaselineRule = validateAndroidManifests({
      ...state,
      lintBaselineXmlContent: `<?xml version="1.0" encoding="UTF-8"?>
<issues format="6">
  <issue id="AuthLeak" message="Hardcoded credentials">
    <location file="src/main/res/mipmap-hdpi/ic_launcher_round.png"/>
  </issue>
</issues>`,
    });
    expect(unauthorizedBaselineRule.ok).toBe(false);
    expect(unauthorizedBaselineRule.errors).toEqual([
      'android/app/lint-baseline.xml <issue> id "AuthLeak" is not allowlisted (only IconLauncherShape, MonochromeLauncherIcon, IconDuplicates are permitted).',
    ]);

    for (const disallowedPath of [
      'src/test/java/app/turnleaf/reader/ExampleUnitTest.java',
      'src/main/java/app/turnleaf/reader/MainActivity.java',
      'src/main/res/xml/network_security_config.xml',
      'src/main/res/mipmap-hdpi/../../../java/MainActivity.java',
    ]) {
      const result = validateAndroidManifests({
        ...state,
        lintBaselineXmlContent: `<?xml version="1.0" encoding="UTF-8"?>
<issues format="6">
  <issue id="IconLauncherShape" message="Disallowed path">
    <location file="${disallowedPath}"/>
  </issue>
</issues>`,
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        `android/app/lint-baseline.xml <issue id="IconLauncherShape"> <location> file "${disallowedPath}" must point to a src/main/res/mipmap-* asset.`,
      ]);
    }

    const missingLocationBaseline = validateAndroidManifests({
      ...state,
      lintBaselineXmlContent: `<?xml version="1.0" encoding="UTF-8"?>
<issues format="6">
  <issue id="IconLauncherShape" message="Missing location" />
</issues>`,
    });
    expect(missingLocationBaseline.ok).toBe(false);
    expect(missingLocationBaseline.errors).toEqual([
      'android/app/lint-baseline.xml <issue id="IconLauncherShape"> must declare at least one <location> element.',
    ]);

    const rootLintXml = validateAndroidManifests({
      ...state,
      androidLintXmlExists: true,
    });
    expect(rootLintXml.ok).toBe(false);
    expect(rootLintXml.errors).toEqual([
      'android/lint.xml must not exist; Android Lint configuration is enforced strictly in android/app/build.gradle.',
    ]);

    const appLintXml = validateAndroidManifests({
      ...state,
      androidAppLintXmlExists: true,
    });
    expect(appLintXml.ok).toBe(false);
    expect(appLintXml.errors).toEqual([
      'android/app/lint.xml must not exist; Android Lint configuration is enforced strictly in android/app/build.gradle.',
    ]);

    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-cap-lint-xml-'));
    try {
      symlinkSync(join(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir');
      symlinkSync(join(projectRoot, '.nvmrc'), join(tempRoot, '.nvmrc'));
      symlinkSync(join(projectRoot, 'package.json'), join(tempRoot, 'package.json'));
      symlinkSync(join(projectRoot, 'package-lock.json'), join(tempRoot, 'package-lock.json'));
      symlinkSync(join(projectRoot, 'capacitor.config.ts'), join(tempRoot, 'capacitor.config.ts'));
      symlinkSync(join(projectRoot, 'ios'), join(tempRoot, 'ios'), 'dir');
      symlinkSync(join(projectRoot, 'src'), join(tempRoot, 'src'), 'dir');

      const resXmlDir = join(tempRoot, 'android', 'app', 'src', 'main', 'res', 'xml');
      mkdirSync(resXmlDir, { recursive: true });
      writeFileSync(join(tempRoot, 'android', 'app', 'build.gradle'), state.appBuildGradleContent);
      writeFileSync(
        join(tempRoot, 'android', 'app', 'capacitor.build.gradle'),
        state.capacitorBuildGradleContent,
      );
      writeFileSync(
        join(tempRoot, 'android', 'capacitor.settings.gradle'),
        state.capacitorSettingsGradleContent,
      );
      writeFileSync(
        join(tempRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
        state.androidManifestContent,
      );
      writeFileSync(join(resXmlDir, 'backup_rules.xml'), state.backupRulesXmlContent);
      writeFileSync(
        join(resXmlDir, 'data_extraction_rules.xml'),
        state.dataExtractionRulesXmlContent,
      );
      writeFileSync(join(resXmlDir, 'file_paths.xml'), state.filePathsXmlContent);
      writeFileSync(join(resXmlDir, 'locales_config.xml'), state.localesConfigXmlContent);
      writeFileSync(
        join(resXmlDir, 'network_security_config.xml'),
        state.networkSecurityConfigXmlContent,
      );
      writeFileSync(
        join(tempRoot, 'android', 'app', 'lint-baseline.xml'),
        state.lintBaselineXmlContent,
      );

      const runTempCli = () => {
        const errors = [];
        const status = runCli(['--root', tempRoot], {
          log: () => {},
          errorLog: (msg) => errors.push(msg),
        });
        return { status, errorOutput: errors.join('\n') };
      };

      expect(runTempCli().status).toBe(0);

      const rootLintXmlPath = join(tempRoot, 'android', 'lint.xml');
      writeFileSync(rootLintXmlPath, '<lint />');
      const rootResult = runTempCli();
      expect(rootResult.status).toBe(1);
      expect(rootResult.errorOutput).toContain('android/lint.xml must not exist');
      rmSync(rootLintXmlPath);

      const appLintXmlPath = join(tempRoot, 'android', 'app', 'lint.xml');
      writeFileSync(appLintXmlPath, '<lint />');
      const appResult = runTempCli();
      expect(appResult.status).toBe(1);
      expect(appResult.errorOutput).toContain('android/app/lint.xml must not exist');
      rmSync(appLintXmlPath);

      expect(runTempCli().status).toBe(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('enforces AndroidManifest.xml, backup/extraction rules, FileProvider paths, network security, and locales_config.xml parity', () => {
    const state = readAndroidManifestState(projectRoot);
    expect(state.expectedLocales).toEqual([
      'en',
      'zh-Hans',
      'zh-Hant',
      'es',
      'fr',
      'hi',
      'pt',
      'de',
      'ja',
    ]);
    expect(parseSupportedLocalesFromSource('export const OTHER = [];').ok).toBe(false);

    // 1. AndroidManifest.xml permissions, backup attributes, MainActivity locale configChanges, and FileProvider
    const extraPermission = validateAndroidManifests({
      ...state,
      androidManifestContent: state.androidManifestContent.replace(
        '<uses-permission android:name="android.permission.INTERNET" />',
        '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />',
      ),
    });
    expect(extraPermission.ok).toBe(false);
    expect(extraPermission.errors.join('\n')).toContain(
      'must declare only android.permission.INTERNET',
    );

    const enabledBackup = validateAndroidManifests({
      ...state,
      androidManifestContent: state.androidManifestContent.replace(
        'android:allowBackup="false"',
        'android:allowBackup="true"',
      ),
    });
    expect(enabledBackup.ok).toBe(false);
    expect(enabledBackup.errors).toContain(
      'android/app/src/main/AndroidManifest.xml <application> must set android:allowBackup="false".',
    );

    for (const [attr, xmlRef] of [
      ['android:fullBackupContent', '@xml/backup_rules'],
      ['android:dataExtractionRules', '@xml/data_extraction_rules'],
      ['android:localeConfig', '@xml/locales_config'],
      ['android:networkSecurityConfig', '@xml/network_security_config'],
    ]) {
      const missingRef = validateAndroidManifests({
        ...state,
        androidManifestContent: state.androidManifestContent.replace(`${attr}="${xmlRef}"`, ''),
      });
      expect(missingRef.ok).toBe(false);
      expect(missingRef.errors).toContain(
        `android/app/src/main/AndroidManifest.xml <application> must set ${attr}="${xmlRef}".`,
      );
    }

    const missingLocaleConfigChange = validateAndroidManifests({
      ...state,
      androidManifestContent: state.androidManifestContent.replace('|locale|', '|'),
    });
    expect(missingLocaleConfigChange.ok).toBe(false);
    expect(missingLocaleConfigChange.errors).toContain(
      'android/app/src/main/AndroidManifest.xml .MainActivity must include "locale" in android:configChanges.',
    );

    const exportedProvider = validateAndroidManifests({
      ...state,
      androidManifestContent: state.androidManifestContent.replace(
        'android:exported="false"',
        'android:exported="true"',
      ),
    });
    expect(exportedProvider.ok).toBe(false);
    expect(exportedProvider.errors).toContain(
      'android/app/src/main/AndroidManifest.xml <provider androidx.core.content.FileProvider> must set android:exported="false".',
    );

    const wrongProviderAuthority = validateAndroidManifests({
      ...state,
      androidManifestContent: state.androidManifestContent.replace(
        '${applicationId}.fileprovider',
        'com.example.fileprovider',
      ),
    });
    expect(wrongProviderAuthority.ok).toBe(false);
    expect(wrongProviderAuthority.errors).toContain(
      'android/app/src/main/AndroidManifest.xml androidx.core.content.FileProvider must set android:authorities="${applicationId}.fileprovider".',
    );

    // 2. backup_rules.xml and data_extraction_rules.xml
    const backupIncludeLeak = validateAndroidManifests({
      ...state,
      backupRulesXmlContent: state.backupRulesXmlContent.replace(
        '<exclude domain="root" path="." />',
        '<include domain="file" path="." />\n    <exclude domain="root" path="." />',
      ),
    });
    expect(backupIncludeLeak.ok).toBe(false);
    expect(backupIncludeLeak.errors).toContain(
      'android/app/src/main/res/xml/backup_rules.xml must not contain <include> tags.',
    );

    const backupWrongDomain = validateAndroidManifests({
      ...state,
      backupRulesXmlContent: state.backupRulesXmlContent.replace('domain="root"', 'domain="cache"'),
    });
    expect(backupWrongDomain.ok).toBe(false);
    expect(backupWrongDomain.errors).toContain(
      'android/app/src/main/res/xml/backup_rules.xml <full-backup-content> must include <exclude domain="root" path="." />.',
    );

    const extractionIncludeLeak = validateAndroidManifests({
      ...state,
      dataExtractionRulesXmlContent: state.dataExtractionRulesXmlContent.replace(
        '<device-transfer>',
        '<device-transfer>\n        <include domain="database" path="." />',
      ),
    });
    expect(extractionIncludeLeak.ok).toBe(false);
    expect(extractionIncludeLeak.errors).toContain(
      'android/app/src/main/res/xml/data_extraction_rules.xml must not contain <include> tags.',
    );

    const extractionMissingDeviceTransferExclude = validateAndroidManifests({
      ...state,
      dataExtractionRulesXmlContent: [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<data-extraction-rules>',
        '  <cloud-backup><exclude domain="root" path="." /></cloud-backup>',
        '  <device-transfer><exclude domain="cache" path="." /></device-transfer>',
        '</data-extraction-rules>',
      ].join('\n'),
    });
    expect(extractionMissingDeviceTransferExclude.ok).toBe(false);
    expect(extractionMissingDeviceTransferExclude.errors).toContain(
      'android/app/src/main/res/xml/data_extraction_rules.xml <device-transfer> must include <exclude domain="root" path="." />.',
    );

    // 3. file_paths.xml
    for (const forbiddenTag of ['files-path', 'external-path', 'root-path']) {
      const widenedPaths = validateAndroidManifests({
        ...state,
        filePathsXmlContent: state.filePathsXmlContent.replace(
          '</paths>',
          `    <${forbiddenTag} name="leaked" path="." />\n</paths>`,
        ),
      });
      expect(widenedPaths.ok).toBe(false);
      expect(widenedPaths.errors.join('\n')).toContain(`must not declare <${forbiddenTag}>`);
    }

    const widenedCacheRoot = validateAndroidManifests({
      ...state,
      filePathsXmlContent: state.filePathsXmlContent.replace('path="shared/"', 'path="."'),
    });
    expect(widenedCacheRoot.ok).toBe(false);
    expect(widenedCacheRoot.errors).toContain(
      'android/app/src/main/res/xml/file_paths.xml <cache-path> must set name="shared_cache" and path="shared/" without extra attributes or children.',
    );

    // 4. locales_config.xml parity
    const missingJaLocale = validateAndroidManifests({
      ...state,
      localesConfigXmlContent: state.localesConfigXmlContent.replace(
        '    <locale android:name="ja" />\n',
        '',
      ),
    });
    expect(missingJaLocale.ok).toBe(false);
    expect(missingJaLocale.errors.join('\n')).toContain(
      'do not match src/lib/i18n/index.svelte.ts SUPPORTED_LOCALES',
    );

    const extraKoLocale = validateAndroidManifests({
      ...state,
      localesConfigXmlContent: state.localesConfigXmlContent.replace(
        '</locale-config>',
        '    <locale android:name="ko" />\n</locale-config>',
      ),
    });
    expect(extraKoLocale.ok).toBe(false);
    expect(extraKoLocale.errors.join('\n')).toContain(
      'do not match src/lib/i18n/index.svelte.ts SUPPORTED_LOCALES',
    );

    // 5. network_security_config.xml
    const userTrustAnchor = validateAndroidManifests({
      ...state,
      networkSecurityConfigXmlContent: state.networkSecurityConfigXmlContent.replace(
        '<certificates src="system" />',
        '<certificates src="system" />\n            <certificates src="user" />',
      ),
    });
    expect(userTrustAnchor.ok).toBe(false);
    expect(userTrustAnchor.errors.join('\n')).toContain('must trust only system CA certificates');

    // 6. Malformed XML in any of the 6 files fails closed
    for (const key of [
      'androidManifestContent',
      'backupRulesXmlContent',
      'dataExtractionRulesXmlContent',
      'filePathsXmlContent',
      'localesConfigXmlContent',
      'networkSecurityConfigXmlContent',
    ]) {
      const broken = validateAndroidManifests({
        ...state,
        [key]: '<broken><unclosed></broken>',
      });
      expect(broken.ok).toBe(false);
      expect(broken.errors.join('\n')).toContain('contains malformed XML');
    }
  });

  it('exits 1 from cap:check CLI for all six XML mutations, unexpected res/xml files, and all five Gradle lint bypasses, and 0 when clean', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-cap-cli-mutations-'));
    try {
      symlinkSync(join(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir');
      symlinkSync(join(projectRoot, '.nvmrc'), join(tempRoot, '.nvmrc'));
      symlinkSync(join(projectRoot, 'package.json'), join(tempRoot, 'package.json'));
      symlinkSync(join(projectRoot, 'package-lock.json'), join(tempRoot, 'package-lock.json'));
      symlinkSync(join(projectRoot, 'capacitor.config.ts'), join(tempRoot, 'capacitor.config.ts'));
      symlinkSync(join(projectRoot, 'ios'), join(tempRoot, 'ios'), 'dir');
      symlinkSync(join(projectRoot, 'src'), join(tempRoot, 'src'), 'dir');

      const state = readAndroidManifestState(projectRoot);
      const resXmlDir = join(tempRoot, 'android', 'app', 'src', 'main', 'res', 'xml');
      mkdirSync(resXmlDir, { recursive: true });

      const files = {
        buildGradle: {
          path: join(tempRoot, 'android', 'app', 'build.gradle'),
          clean: state.appBuildGradleContent,
        },
        capBuildGradle: {
          path: join(tempRoot, 'android', 'app', 'capacitor.build.gradle'),
          clean: state.capacitorBuildGradleContent,
        },
        capSettingsGradle: {
          path: join(tempRoot, 'android', 'capacitor.settings.gradle'),
          clean: state.capacitorSettingsGradleContent,
        },
        androidManifest: {
          path: join(tempRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
          clean: state.androidManifestContent,
        },
        backupRules: {
          path: join(resXmlDir, 'backup_rules.xml'),
          clean: state.backupRulesXmlContent,
        },
        dataExtractionRules: {
          path: join(resXmlDir, 'data_extraction_rules.xml'),
          clean: state.dataExtractionRulesXmlContent,
        },
        filePaths: {
          path: join(resXmlDir, 'file_paths.xml'),
          clean: state.filePathsXmlContent,
        },
        localesConfig: {
          path: join(resXmlDir, 'locales_config.xml'),
          clean: state.localesConfigXmlContent,
        },
        networkSecurity: {
          path: join(resXmlDir, 'network_security_config.xml'),
          clean: state.networkSecurityConfigXmlContent,
        },
      };

      const restoreClean = () => {
        for (const entry of Object.values(files)) {
          writeFileSync(entry.path, entry.clean);
        }
      };
      restoreClean();
      // Capacitor-generated gitignored config.xml is allowed after `npx cap sync android`
      writeFileSync(join(resXmlDir, 'config.xml'), '<widget />');

      const runTempCli = () => {
        const errors = [];
        const status = runCli(['--root', tempRoot], {
          log: () => {},
          errorLog: (msg) => errors.push(msg),
        });
        return { status, errorOutput: errors.join('\n') };
      };

      expect(runTempCli().status).toBe(0);

      // Unexpected XML file in res/xml fails
      const unexpectedXmlPath = join(resXmlDir, 'extra_paths.xml');
      writeFileSync(unexpectedXmlPath, '<paths />');
      const unexpectedRes = runTempCli();
      expect(unexpectedRes.status).toBe(1);
      expect(unexpectedRes.errorOutput).toContain('extra_paths.xml is unexpected');
      rmSync(unexpectedXmlPath);

      const mutations = [
        // Six audited XML files
        [
          'androidManifest',
          state.androidManifestContent.replace(
            'android:allowBackup="false"',
            'android:allowBackup="true"',
          ),
          'android:allowBackup="false"',
        ],
        [
          'backupRules',
          state.backupRulesXmlContent.replace(
            '</full-backup-content>',
            '  <include domain="file" path="." />\n</full-backup-content>',
          ),
          'backup_rules.xml must not contain <include>',
        ],
        [
          'dataExtractionRules',
          state.dataExtractionRulesXmlContent.replace('domain="root"', 'domain="cache"'),
          'data_extraction_rules.xml <cloud-backup> must include <exclude domain="root" path="." />',
        ],
        [
          'filePaths',
          state.filePathsXmlContent.replace(
            '</paths>',
            '  <files-path name="private" path="." />\n</paths>',
          ),
          'file_paths.xml must not declare <files-path>',
        ],
        [
          'localesConfig',
          state.localesConfigXmlContent.replace('    <locale android:name="ja" />\n', ''),
          'locales_config.xml locales',
        ],
        [
          'networkSecurity',
          state.networkSecurityConfigXmlContent.replace(
            '<certificates src="system" />',
            '<certificates src="user" />',
          ),
          'network_security_config.xml',
        ],
        // Five Gradle lint bypasses
        [
          'buildGradle',
          state.appBuildGradleContent.replace('abortOnError = true', 'abortOnError = false'),
          'abortOnError = true',
        ],
        [
          'buildGradle',
          state.appBuildGradleContent.replace(
            'warningsAsErrors = true',
            'warningsAsErrors = false',
          ),
          'warningsAsErrors = false',
        ],
        [
          'buildGradle',
          state.appBuildGradleContent.replace(
            'checkTestSources = true',
            'checkTestSources = false',
          ),
          'checkTestSources = true',
        ],
        [
          'buildGradle',
          state.appBuildGradleContent.replace(
            'checkTestSources = true',
            'checkTestSources = true\n        checkReleaseBuilds = false',
          ),
          'checkReleaseBuilds = false',
        ],
        [
          'buildGradle',
          state.appBuildGradleContent.replace(
            'checkTestSources = true',
            "checkTestSources = true\n        disable 'NewApi'",
          ),
          'must not disable Android Lint checks',
        ],
      ];

      for (const [key, mutatedContent, expectedMessage] of mutations) {
        writeFileSync(files[key].path, mutatedContent);
        const result = runTempCli();
        expect(result.status).toBe(1);
        expect(result.errorOutput).toContain(expectedMessage);
        restoreClean();
      }

      expect(runTempCli().status).toBe(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects missing .nvmrc, mismatched package.json engines.node, and drifted package-lock.json engines.node', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-cap-nvmrc-'));
    try {
      symlinkSync(join(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir');
      symlinkSync(join(projectRoot, 'capacitor.config.ts'), join(tempRoot, 'capacitor.config.ts'));
      symlinkSync(join(projectRoot, 'ios'), join(tempRoot, 'ios'), 'dir');
      symlinkSync(join(projectRoot, 'android'), join(tempRoot, 'android'), 'dir');

      const basePkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
      const baseLock = JSON.parse(readFileSync(join(projectRoot, 'package-lock.json'), 'utf8'));

      writeFileSync(join(tempRoot, 'package.json'), `${JSON.stringify(basePkg, null, 2)}\n`);
      writeFileSync(join(tempRoot, 'package-lock.json'), `${JSON.stringify(baseLock, null, 2)}\n`);

      // 1. Missing .nvmrc fails cap:check
      const missingNvmrc = validateCapacitorManifests(tempRoot);
      expect(missingNvmrc.ok).toBe(false);
      expect(missingNvmrc.errors).toContain('Missing Node.js runtime pin at .nvmrc.');

      // 2. .nvmrc mismatch with package.json engines.node fails
      writeFileSync(join(tempRoot, '.nvmrc'), '24\n');
      const majorDrift = validateCapacitorManifests(tempRoot);
      expect(majorDrift.ok).toBe(false);
      expect(majorDrift.errors).toContain(
        'package.json engines.node (">=22.5.0 <23.0.0") does not stay within .nvmrc (24) major range 24.x.',
      );

      // 3. Lower bound below >=22.5.0 fails node:sqlite requirement
      writeFileSync(join(tempRoot, '.nvmrc'), '22\n');
      const lowEnginePkg = { ...basePkg, engines: { node: '>=22.0.0 <23.0.0' } };
      const lowEngineLock = {
        ...baseLock,
        packages: {
          ...baseLock.packages,
          '': { ...baseLock.packages[''], engines: { node: '>=22.0.0 <23.0.0' } },
        },
      };
      writeFileSync(join(tempRoot, 'package.json'), `${JSON.stringify(lowEnginePkg, null, 2)}\n`);
      writeFileSync(
        join(tempRoot, 'package-lock.json'),
        `${JSON.stringify(lowEngineLock, null, 2)}\n`,
      );
      const lowEngine = validateCapacitorManifests(tempRoot);
      expect(lowEngine.ok).toBe(false);
      expect(lowEngine.errors).toContain(
        'package.json engines.node (">=22.0.0 <23.0.0") must require at least Node.js >=22.5.0 for node:sqlite.',
      );

      // 4. package-lock.json packages[""].engines.node drift fails
      writeFileSync(join(tempRoot, 'package.json'), `${JSON.stringify(basePkg, null, 2)}\n`);
      const driftedLock = {
        ...baseLock,
        packages: {
          ...baseLock.packages,
          '': { ...baseLock.packages[''], engines: { node: '>=20.0.0 <21.0.0' } },
        },
      };
      writeFileSync(
        join(tempRoot, 'package-lock.json'),
        `${JSON.stringify(driftedLock, null, 2)}\n`,
      );
      const lockDrift = validateCapacitorManifests(tempRoot);
      expect(lockDrift.ok).toBe(false);
      expect(lockDrift.errors).toContain(
        'package-lock.json packages[""].engines.node (>=20.0.0 <21.0.0) does not match package.json engines.node (>=22.5.0 <23.0.0).',
      );

      // 5. Aligned .nvmrc, package.json, and package-lock.json passes
      writeFileSync(join(tempRoot, 'package-lock.json'), `${JSON.stringify(baseLock, null, 2)}\n`);
      expect(validateCapacitorManifests(tempRoot)).toEqual({
        ok: true,
        iosOk: true,
        androidOk: true,
        errors: [],
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('exits 1 from cap:check CLI for all 12 static iOS privacy, debug, storage, transport, and locale mutations, and 0 when clean', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-cap-cli-ios-mutations-'));
    try {
      symlinkSync(join(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir');
      symlinkSync(join(projectRoot, '.nvmrc'), join(tempRoot, '.nvmrc'));
      symlinkSync(join(projectRoot, 'package.json'), join(tempRoot, 'package.json'));
      symlinkSync(join(projectRoot, 'package-lock.json'), join(tempRoot, 'package-lock.json'));
      symlinkSync(join(projectRoot, 'capacitor.config.ts'), join(tempRoot, 'capacitor.config.ts'));
      symlinkSync(join(projectRoot, 'android'), join(tempRoot, 'android'), 'dir');
      symlinkSync(join(projectRoot, 'src'), join(tempRoot, 'src'), 'dir');

      const iosState = readIosManifestState(projectRoot);
      const iosSpmDir = join(tempRoot, 'ios', 'App', 'CapApp-SPM');
      const iosAppDir = join(tempRoot, 'ios', 'App', 'App');
      const iosProjDir = join(tempRoot, 'ios', 'App', 'App.xcodeproj');
      const iosSwiftPmDir = join(iosProjDir, 'project.xcworkspace', 'xcshareddata', 'swiftpm');
      mkdirSync(iosSpmDir, { recursive: true });
      mkdirSync(iosAppDir, { recursive: true });
      mkdirSync(iosSwiftPmDir, { recursive: true });

      writeFileSync(join(iosSpmDir, 'Package.swift'), iosState.packageSwiftContent);
      writeFileSync(join(iosSwiftPmDir, 'Package.resolved'), iosState.packageResolvedContent);

      const files = {
        privacyManifest: {
          path: join(iosAppDir, 'PrivacyInfo.xcprivacy'),
          clean: iosState.privacyManifestContent,
        },
        infoPlist: {
          path: join(iosAppDir, 'Info.plist'),
          clean: iosState.infoPlistContent,
        },
        debugXcconfig: {
          path: join(tempRoot, 'ios', 'debug.xcconfig'),
          clean: iosState.debugXcconfigContent,
        },
        pbxproj: {
          path: join(iosProjDir, 'project.pbxproj'),
          clean: iosState.pbxprojContent,
        },
      };

      const restoreClean = () => {
        for (const entry of Object.values(files)) {
          writeFileSync(entry.path, entry.clean);
        }
      };
      restoreClean();

      const runTempCli = () => {
        const errors = [];
        const status = runCli(['--root', tempRoot], {
          log: () => {},
          errorLog: (msg) => errors.push(msg),
        });
        return { status, errorOutput: errors.join('\n') };
      };

      expect(runTempCli().status).toBe(0);

      const mutations = [
        [
          'privacyManifest',
          iosState.privacyManifestContent.replace('<false/>', '<true/>'),
          'NSPrivacyTracking to false',
        ],
        [
          'privacyManifest',
          iosState.privacyManifestContent.replace(
            '<key>NSPrivacyCollectedDataTypes</key>\n    <array/>',
            '<key>NSPrivacyCollectedDataTypes</key>\n    <array><dict><key>NSPrivacyCollectedDataType</key><string>NSPrivacyCollectedDataTypeEmailAddress</string></dict></array>',
          ),
          'empty NSPrivacyCollectedDataTypes array',
        ],
        [
          'privacyManifest',
          iosState.privacyManifestContent.replace(
            '<string>C617.1</string>',
            '<string>DDA9.1</string>',
          ),
          'NSPrivacyAccessedAPICategoryFileTimestamp with reason C617.1',
        ],
        [
          'infoPlist',
          iosState.infoPlistContent.replace(
            '<string>$(CAPACITOR_DEBUG)</string>',
            '<string>true</string>',
          ),
          'CAPACITOR_DEBUG to $(CAPACITOR_DEBUG)',
        ],
        [
          'infoPlist',
          iosState.infoPlistContent.replace(
            '<key>NSAllowsArbitraryLoads</key>\n\t\t<true/>',
            '<key>NSAllowsArbitraryLoads</key>\n\t\t<false/>',
          ),
          'NSAppTransportSecurity.NSAllowsArbitraryLoads to true',
        ],
        [
          'infoPlist',
          iosState.infoPlistContent.replace(
            '</dict>\n</plist>',
            '\t<key>UIFileSharingEnabled</key>\n\t<true/>\n</dict>\n</plist>',
          ),
          'UIFileSharingEnabled to true',
        ],
        [
          'infoPlist',
          iosState.infoPlistContent.replace(
            '</dict>\n</plist>',
            '\t<key>LSSupportsOpeningDocumentsInPlace</key>\n\t<true/>\n</dict>\n</plist>',
          ),
          'LSSupportsOpeningDocumentsInPlace to true',
        ],
        [
          'infoPlist',
          iosState.infoPlistContent.replace('\t\t<string>ja</string>\n', ''),
          'CFBundleLocalizations',
        ],
        [
          'debugXcconfig',
          'CAPACITOR_DEBUG = false\n',
          'ios/debug.xcconfig must set CAPACITOR_DEBUG = true',
        ],
        [
          'pbxproj',
          iosState.pbxprojContent.replace(
            '\t\t\tbaseConfigurationReference = 958DCC722DB07C7200EA8C5F /* debug.xcconfig */;\n',
            '',
          ),
          'Debug XCBuildConfiguration blocks must attach ios/debug.xcconfig',
        ],
        [
          'pbxproj',
          iosState.pbxprojContent.replace(
            '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n',
            '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbaseConfigurationReference = 958DCC722DB07C7200EA8C5F /* debug.xcconfig */;\n',
          ),
          'Release XCBuildConfiguration blocks must not attach debug.xcconfig',
        ],
        [
          'pbxproj',
          iosState.pbxprojContent.replace(
            '\t\t504EC3181FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n',
            '\t\t504EC3181FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n\t\t\t\tCAPACITOR_DEBUG = true;\n',
          ),
          'Release XCBuildConfiguration blocks must not set CAPACITOR_DEBUG = true',
        ],
        [
          'pbxproj',
          iosState.pbxprojContent.replace(
            '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n',
            '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n\t\t\t\tENABLE_TESTABILITY = YES;\n',
          ),
          'Release XCBuildConfiguration blocks must not set ENABLE_TESTABILITY = YES',
        ],
      ];

      for (const [key, mutatedContent, expectedMessage] of mutations) {
        writeFileSync(files[key].path, mutatedContent);
        const result = runTempCli();
        expect(result.status).toBe(1);
        expect(result.errorOutput).toContain(expectedMessage);
        restoreClean();
      }

      expect(runTempCli().status).toBe(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
