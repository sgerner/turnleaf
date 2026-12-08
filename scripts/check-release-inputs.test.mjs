import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  diffShippingPackages,
  evaluateReleaseInputs,
  extractShippingLockSnapshot,
  extractTestedRevision,
  formatReleaseCheckOutput,
  isBuildDevDependency,
  isCleanSemverTag,
  isShippingPath,
  parseCliArgs,
  parseGithubRepositoryFromRemote,
  resolveBaselineRevision,
  runReleaseCheck,
} from './check-release-inputs.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HISTORICAL_BASE_SHA = 'a85cc1b152a4723eaa10e14c593b24b79d936def';
const HISTORICAL_NOOP_SHA = '75df3f338d4a2476b3d71c870cdc9aff30110836';

function hasGitCommit(rev) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

const HAS_FULL_TAG_HISTORY =
  hasGitCommit(HISTORICAL_BASE_SHA) &&
  hasGitCommit(HISTORICAL_NOOP_SHA) &&
  hasGitCommit('refs/tags/v0.1.3+6') &&
  hasGitCommit('refs/tags/v0.3.5+225');

function createFakeSpawn(handler) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();

    queueMicrotask(async () => {
      try {
        const response = (await handler(command, args, options, calls.length - 1)) ?? {};
        if (response.delegateToGit && command === 'git') {
          try {
            const stdout = execFileSync(command, args, {
              cwd: options?.cwd,
              env: options?.env,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            if (stdout) {
              child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
            }
            child.emit('close', 0, null);
          } catch (gitError) {
            if (gitError.stderr) {
              child.stderr.emit('data', Buffer.from(String(gitError.stderr), 'utf8'));
            }
            child.emit('close', gitError.status ?? 1, null);
          }
          return;
        }

        if (response.stdout) {
          child.stdout.emit('data', Buffer.from(response.stdout, 'utf8'));
        }
        if (response.stderr) {
          child.stderr.emit('data', Buffer.from(response.stderr, 'utf8'));
        }
        child.emit('close', response.exitCode ?? 0, response.signal ?? null);
      } catch (error) {
        child.emit('error', error);
      }
    });

    return child;
  };

  return { calls, spawnImpl };
}

function gitInDir(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRepoFile(cwd, relativePath, content) {
  const fullPath = join(cwd, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function makeCompleteReleaseAssets() {
  return [
    {
      name: 'app-release.apk',
      size: 12_345_678,
      state: 'uploaded',
      digest: `sha256:${'a'.repeat(64)}`,
    },
    {
      name: 'app-release.apk.sha256',
      size: 82,
      state: 'uploaded',
      digest: `sha256:${'b'.repeat(64)}`,
    },
    {
      name: 'app-release.apk.intoto.jsonl',
      size: 4_096,
      state: 'uploaded',
      digest: `sha256:${'c'.repeat(64)}`,
    },
  ];
}

describe('check-release-inputs', () => {
  const tempDirs = [];

  function createTempRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'turnleaf-release-inputs-test-'));
    tempDirs.push(dir);
    gitInDir(dir, ['init', '-b', 'master']);
    gitInDir(dir, ['remote', 'add', 'origin', 'https://github.com/sgerner/turnleaf.git']);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  describe('shipping path classification', () => {
    it('marks app code, assets, Android files, and bundler/build configs as shipping', () => {
      const shippingExamples = [
        '.nvmrc',
        'index.html',
        'public/logo.png',
        'public/assets/sql-wasm.wasm',
        'android/app/build.gradle',
        'android/app/gradle.lockfile',
        'android/app/src/main/java/app/turnleaf/reader/MainActivity.java',
        'android/build.gradle',
        'android/buildscript-gradle.lockfile',
        'android/gradle/dependency-locks/aparajita-capacitor-secure-storage.lockfile',
        'android/gradle/dependency-locks/capacitor-android.lockfile',
        'android/gradle/dependency-locks/capacitor-app.lockfile',
        'android/gradle/dependency-locks/capacitor-community-sqlite.lockfile',
        'android/gradle/dependency-locks/capacitor-cordova-android-plugins.lockfile',
        'android/gradle/dependency-locks/capacitor-file-transfer.lockfile',
        'android/gradle/dependency-locks/capacitor-filesystem.lockfile',
        'android/gradle/dependency-locks/capacitor-network.lockfile',
        'android/gradle/dependency-locks/capacitor-status-bar.lockfile',
        'android/gradle/wrapper/gradle-wrapper.jar',
        'android/gradle/wrapper/gradle-wrapper.properties',
        'android/settings-gradle.lockfile',
        'android/settings.gradle',
        'vite.config.ts',
        'tsconfig.app.json',
        'capacitor.config.ts',
        'scripts/android-build.mjs',
        'scripts/android-smoke.mjs',
        'scripts/capacitor-plugins.mjs',
        'scripts/check-android-sdk.mjs',
        'scripts/check-capacitor-manifests.mjs',
        'scripts/dev-proxy.ts',
        'scripts/epubjs-bundle-stubs.ts',
        'scripts/finalize-release-notes.mjs',
        'scripts/github-release.mjs',
        'scripts/release-notes.mjs',
        'scripts/run-command.mjs',
        'scripts/verify-release-apk.mjs',
        'src/App.svelte',
        'src/main.ts',
        'src/app.css',
        'src/lib/github/releases.ts',
        'src/lib/i18n/en.ts',
        'src/lib/i18n/index.svelte.ts',
      ];

      for (const path of shippingExamples) {
        expect(isShippingPath(path), `expected ${path} to be shipping`).toBe(true);
      }
    });

    it('ignores src test/spec/bench/fixture files, CI workflows, docs, iOS files, and helper scripts', () => {
      const nonShippingExamples = [
        '.stitch.json',
        'RELEASE_NOTES.md',
        'README.md',
        'AGENTS.md',
        'CONTRIBUTING.md',
        '.github/workflows/ci.yml',
        '.github/workflows/android-release.yml',
        'eslint.config.js',
        'tsconfig.node.json',
        'ios/App/App.xcodeproj/project.pbxproj',
        'ios/App/CapApp-SPM/Package.swift',
        'scripts/android-build.test.mjs',
        'scripts/check-capacitor-manifests.test.mjs',
        'scripts/dev-proxy.test.ts',
        'scripts/epubjs-bundle-stubs.test.ts',
        'scripts/check-release-inputs.mjs',
        'scripts/check-release-inputs.test.mjs',
        'src/App.test.ts',
        'src/App.boot-theme.test.ts',
        'src/lib/reader/session.spec.ts',
        'src/lib/components/library-virtualization.bench.ts',
        'src/fixtures/sample.epub',
        'src/lib/kavita/fixtures/series-response.json',
      ];

      for (const path of nonShippingExamples) {
        expect(isShippingPath(path), `expected ${path} to be non-shipping`).toBe(false);
      }
    });
  });

  describe('package.json and package-lock.json diffing', () => {
    const basePkg = {
      name: 'turnleaf',
      version: '0.4.0',
      scripts: {
        verify: 'vitest run',
      },
      dependencies: {
        '@capacitor/core': '^8.6.2',
        '@capacitor-community/sqlite': '^8.1.1',
        epubjs: '^0.3.93',
        svelte: '^5.59.2',
      },
      devDependencies: {
        '@capacitor/android': '^8.6.2',
        '@capacitor/cli': '^8.6.0',
        '@capacitor/ios': '^8.6.2',
        '@skeletonlabs/skeleton': '^5.0.6',
        '@sveltejs/vite-plugin-svelte': '^7.3.2',
        '@tailwindcss/vite': '^4.3.5',
        '@types/node': '^26.6.6',
        eslint: '^10.15.0',
        jsdom: '^31.0.1',
        prettier: '^3.10.1',
        'svelte-check': '^4.7.8',
        tailwindcss: '^4.3.4',
        typescript: '^6.0.3',
        'typescript-eslint': '^8.74.0',
        vite: '^8.3.8',
        vitest: '^5.1.1',
      },
      overrides: {
        epubjs: {
          '@xmldom/xmldom': '0.9.12',
        },
      },
    };

    function makeLock(overrides = {}) {
      return {
        name: 'turnleaf',
        version: '0.4.0',
        lockfileVersion: 3,
        packages: {
          '': {
            name: 'turnleaf',
            version: '0.4.0',
            dependencies: { ...basePkg.dependencies },
            devDependencies: { ...basePkg.devDependencies },
          },
          'node_modules/@capacitor/core': { version: '8.6.2', integrity: 'sha512-core-1' },
          'node_modules/@capacitor-community/sqlite': {
            version: '8.1.1',
            integrity: 'sha512-sqlite-1',
            dependencies: { 'jeep-sqlite': '^2.7.2' },
          },
          'node_modules/jeep-sqlite': { version: '2.7.2', integrity: 'sha512-jeep-1' },
          'node_modules/epubjs': {
            version: '0.3.93',
            integrity: 'sha512-epub-1',
            dependencies: { '@xmldom/xmldom': '0.9.12' },
          },
          'node_modules/@xmldom/xmldom': { version: '0.9.12', integrity: 'sha512-xml-1' },
          'node_modules/svelte': { version: '5.59.2', integrity: 'sha512-svelte-1' },
          'node_modules/@capacitor/android': {
            version: '8.6.2',
            dev: true,
            integrity: 'sha512-cap-android-1',
          },
          'node_modules/@capacitor/cli': {
            version: '8.6.0',
            dev: true,
            integrity: 'sha512-cap-cli-1',
          },
          'node_modules/@capacitor/ios': {
            version: '8.6.2',
            dev: true,
            integrity: 'sha512-cap-ios-1',
          },
          'node_modules/@skeletonlabs/skeleton': {
            version: '5.0.6',
            dev: true,
            integrity: 'sha512-skel-1',
          },
          'node_modules/@sveltejs/vite-plugin-svelte': {
            version: '7.3.2',
            dev: true,
            integrity: 'sha512-vps-1',
          },
          'node_modules/@tailwindcss/vite': {
            version: '4.3.5',
            dev: true,
            integrity: 'sha512-twv-1',
            dependencies: { '@tailwindcss/oxide': '4.3.5' },
          },
          'node_modules/@tailwindcss/oxide': {
            version: '4.3.5',
            dev: true,
            integrity: 'sha512-two-1',
          },
          'node_modules/tailwindcss': { version: '4.3.4', dev: true, integrity: 'sha512-tw-1' },
          'node_modules/typescript': { version: '6.0.3', dev: true, integrity: 'sha512-ts-1' },
          'node_modules/vite': { version: '8.3.8', dev: true, integrity: 'sha512-vite-1' },
          'node_modules/eslint': { version: '10.15.0', dev: true, integrity: 'sha512-eslint-1' },
          'node_modules/vitest': { version: '5.1.1', dev: true, integrity: 'sha512-vitest-1' },
          ...overrides,
        },
      };
    }

    it('matches only build devDependencies and excludes iOS, lint, and test packages', () => {
      expect(isBuildDevDependency('vite')).toBe(true);
      expect(isBuildDevDependency('svelte')).toBe(true);
      expect(isBuildDevDependency('tailwindcss')).toBe(true);
      expect(isBuildDevDependency('typescript')).toBe(true);
      expect(isBuildDevDependency('@capacitor/android')).toBe(true);
      expect(isBuildDevDependency('@capacitor/cli')).toBe(true);
      expect(isBuildDevDependency('@sveltejs/vite-plugin-svelte')).toBe(true);
      expect(isBuildDevDependency('@tailwindcss/vite')).toBe(true);
      expect(isBuildDevDependency('@skeletonlabs/skeleton')).toBe(true);
      expect(isBuildDevDependency('@vitejs/plugin-legacy')).toBe(true);
      expect(isBuildDevDependency('rolldown')).toBe(true);
      expect(isBuildDevDependency('lightningcss')).toBe(true);
      expect(isBuildDevDependency('postcss')).toBe(true);
      expect(isBuildDevDependency('esbuild')).toBe(true);
      expect(isBuildDevDependency('terser')).toBe(true);

      expect(isBuildDevDependency('@capacitor/ios')).toBe(false);
      expect(isBuildDevDependency('eslint')).toBe(false);
      expect(isBuildDevDependency('vitest')).toBe(false);
      expect(isBuildDevDependency('svelte-check')).toBe(false);
      expect(isBuildDevDependency('typescript-eslint')).toBe(false);
      expect(isBuildDevDependency('@types/node')).toBe(false);
      expect(isBuildDevDependency('prettier')).toBe(false);
    });

    it('ignores @capacitor/ios, scripts, and lint/test bumps when resolved runtime/build versions stay unchanged', () => {
      const headPkg = structuredClone(basePkg);
      headPkg.scripts.lint = 'eslint --max-warnings=0 .';
      headPkg.devDependencies['@capacitor/ios'] = '^8.7.0';
      headPkg.devDependencies.eslint = '^10.16.0';
      headPkg.devDependencies.vitest = '^5.2.0';

      const baseLock = makeLock();
      const headLock = makeLock({
        '': {
          name: 'turnleaf',
          version: '0.4.0',
          dependencies: { ...headPkg.dependencies },
          devDependencies: { ...headPkg.devDependencies },
        },
        'node_modules/@capacitor/ios': {
          version: '8.7.0',
          dev: true,
          integrity: 'sha512-cap-ios-2',
        },
        'node_modules/eslint': { version: '10.16.0', dev: true, integrity: 'sha512-eslint-2' },
        'node_modules/vitest': { version: '5.2.0', dev: true, integrity: 'sha512-vitest-2' },
      });

      const diff = diffShippingPackages({
        basePackageJson: basePkg,
        headPackageJson: headPkg,
        basePackageLock: baseLock,
        headPackageLock: headLock,
      });

      expect(diff).toEqual({ changed: false, reasons: [] });
    });

    it('ignores root version bumps in package.json and package-lock.json while flagging dependencies, overrides, and build devDependencies', () => {
      const bumpedVersion = structuredClone(basePkg);
      bumpedVersion.version = '0.4.1';
      const bumpedLock = makeLock({
        '': {
          name: 'turnleaf',
          version: '0.4.1',
          dependencies: { ...bumpedVersion.dependencies },
          devDependencies: { ...bumpedVersion.devDependencies },
        },
      });
      bumpedLock.version = '0.4.1';

      expect(
        diffShippingPackages({
          basePackageJson: basePkg,
          headPackageJson: bumpedVersion,
        }),
      ).toEqual({ changed: false, reasons: [] });

      expect(
        diffShippingPackages({
          basePackageJson: basePkg,
          headPackageJson: bumpedVersion,
          basePackageLock: makeLock(),
          headPackageLock: bumpedLock,
        }),
      ).toEqual({ changed: false, reasons: [] });

      expect(
        diffShippingPackages({
          basePackageLock: makeLock(),
          headPackageLock: bumpedLock,
        }),
      ).toEqual({ changed: false, reasons: [] });

      const bumpedRuntime = structuredClone(basePkg);
      bumpedRuntime.dependencies.epubjs = '^0.3.94';
      expect(
        diffShippingPackages({ basePackageJson: basePkg, headPackageJson: bumpedRuntime }).changed,
      ).toBe(true);

      const bumpedOverride = structuredClone(basePkg);
      bumpedOverride.overrides.epubjs['@xmldom/xmldom'] = '0.9.13';
      expect(
        diffShippingPackages({ basePackageJson: basePkg, headPackageJson: bumpedOverride }).changed,
      ).toBe(true);

      const bumpedBuildDev = structuredClone(basePkg);
      bumpedBuildDev.devDependencies['@tailwindcss/vite'] = '^4.3.6';
      expect(
        diffShippingPackages({ basePackageJson: basePkg, headPackageJson: bumpedBuildDev }).changed,
      ).toBe(true);

      const addedVitePlugin = structuredClone(basePkg);
      addedVitePlugin.devDependencies['@vitejs/plugin-legacy'] = '^6.0.0';
      expect(
        diffShippingPackages({ basePackageJson: basePkg, headPackageJson: addedVitePlugin })
          .changed,
      ).toBe(true);

      for (const bundlerDep of ['rolldown', 'lightningcss', 'postcss', 'esbuild', 'terser']) {
        const addedBundler = structuredClone(basePkg);
        addedBundler.devDependencies[bundlerDep] = '^1.0.0';
        expect(
          diffShippingPackages({ basePackageJson: basePkg, headPackageJson: addedBundler }).changed,
          `expected ${bundlerDep} devDependency to be shipping`,
        ).toBe(true);
      }
    });

    it('flags resolved runtime, transitive svelte/bundler/@ionic, optional, required peer, linked, and nested node_modules package changes', () => {
      const headPkgEslintOnly = structuredClone(basePkg);
      headPkgEslintOnly.devDependencies.eslint = '^10.16.0';
      headPkgEslintOnly.devDependencies.prettier = '^3.11.0';

      const richBaseLock = makeLock({
        'node_modules/svelte': {
          version: '5.59.2',
          integrity: 'sha512-svelte-1',
          dependencies: {
            clsx: '^2.1.1',
            'esm-env': '^1.2.2',
          },
        },
        'node_modules/clsx': { version: '2.1.1', integrity: 'sha512-clsx-1' },
        'node_modules/esm-env': { version: '1.2.2', integrity: 'sha512-esmenv-1' },
        'node_modules/vite': {
          version: '8.3.8',
          dev: true,
          integrity: 'sha512-vite-1',
          dependencies: {
            lightningcss: '^1.33.0',
            postcss: '^8.5.33',
            rolldown: '~1.3.2',
          },
          optionalDependencies: {
            fsevents: '~2.3.3',
          },
          peerDependencies: {
            '@types/node': '^20.19.0 || >=22.12.0',
            'required-bundler-peer': '^1.0.0',
          },
          peerDependenciesMeta: {
            '@types/node': { optional: true },
          },
        },
        'node_modules/lightningcss': { version: '1.33.0', dev: true, integrity: 'sha512-lcss-1' },
        'node_modules/postcss': { version: '8.5.33', dev: true, integrity: 'sha512-pcss-1' },
        'node_modules/rolldown': { version: '1.3.2', dev: true, integrity: 'sha512-roll-1' },
        'node_modules/fsevents': {
          version: '2.3.3',
          dev: true,
          optional: true,
          integrity: 'sha512-fsev-1',
        },
        'node_modules/required-bundler-peer': {
          version: '1.0.0',
          dev: true,
          integrity: 'sha512-req-peer-1',
        },
        'node_modules/@types/node': {
          version: '26.6.6',
          dev: true,
          integrity: 'sha512-types-node-1',
        },
        'node_modules/@capacitor/cli': {
          version: '8.6.0',
          dev: true,
          integrity: 'sha512-cap-cli-1',
          dependencies: {
            '@ionic/utils-fs': '^3.1.7',
            'cordova-ios': '^7.1.0',
            'local-build-helper': 'file:packages/local-build-helper',
          },
        },
        'node_modules/@ionic/utils-fs': {
          version: '3.1.7',
          dev: true,
          integrity: 'sha512-ionic-fs-1',
          dependencies: {
            'fs-extra': '^9.0.0',
          },
        },
        'node_modules/@ionic/utils-fs/node_modules/fs-extra': {
          version: '9.1.0',
          dev: true,
          integrity: 'sha512-nested-fse-1',
        },
        'node_modules/local-build-helper': {
          resolved: 'packages/local-build-helper',
          link: true,
        },
        'packages/local-build-helper': {
          version: '0.1.0',
          dependencies: {
            'linked-leaf': '^1.0.0',
          },
        },
        'node_modules/linked-leaf': {
          version: '1.0.0',
          integrity: 'sha512-linked-leaf-1',
        },
        'node_modules/cordova-ios': {
          version: '7.1.0',
          dev: true,
          integrity: 'sha512-cordova-ios-1',
        },
        'node_modules/prettier': {
          version: '3.10.1',
          dev: true,
          integrity: 'sha512-prettier-1',
        },
      });

      for (const [pkgKey, expectedLabel] of [
        ['node_modules/jeep-sqlite', 'jeep-sqlite'],
        ['node_modules/@tailwindcss/oxide', '@tailwindcss/oxide'],
        ['node_modules/clsx', 'clsx'],
        ['node_modules/esm-env', 'esm-env'],
        ['node_modules/rolldown', 'rolldown'],
        ['node_modules/lightningcss', 'lightningcss'],
        ['node_modules/postcss', 'postcss'],
        ['node_modules/fsevents', 'fsevents'],
        ['node_modules/required-bundler-peer', 'required-bundler-peer'],
        ['node_modules/@ionic/utils-fs', '@ionic/utils-fs'],
        [
          'node_modules/@ionic/utils-fs/node_modules/fs-extra',
          '@ionic/utils-fs/node_modules/fs-extra',
        ],
        ['node_modules/linked-leaf', 'linked-leaf'],
      ]) {
        const nextLock = structuredClone(richBaseLock);
        nextLock.packages[pkgKey] = {
          ...nextLock.packages[pkgKey],
          integrity: `${nextLock.packages[pkgKey].integrity}-updated`,
        };
        const diff = diffShippingPackages({
          basePackageJson: basePkg,
          headPackageJson: headPkgEslintOnly,
          basePackageLock: richBaseLock,
          headPackageLock: nextLock,
        });
        expect(diff.changed, `expected ${pkgKey} bump to be shipping`).toBe(true);
        expect(diff.reasons[0]).toContain(expectedLabel);
      }

      // Optional peerDependencies (@types/node when unreferenced elsewhere), cordova-ios, and prettier stay ignored
      const nonShippingLock = structuredClone(richBaseLock);
      nonShippingLock.packages['node_modules/@types/node'].version = '26.6.11';
      nonShippingLock.packages['node_modules/cordova-ios'].version = '7.2.0';
      nonShippingLock.packages['node_modules/prettier'].version = '3.11.0';
      expect(
        diffShippingPackages({
          basePackageJson: basePkg,
          headPackageJson: headPkgEslintOnly,
          basePackageLock: richBaseLock,
          headPackageLock: nonShippingLock,
        }),
      ).toEqual({ changed: false, reasons: [] });
    });

    it('tracks shipping roots and transitive packages in the repository lockfile', () => {
      const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
      const repoLock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
      const snapshot = extractShippingLockSnapshot(repoLock, repoPkg);
      const trackedKeys = Object.keys(snapshot.resolvedPackages);

      for (const expectedPkg of [
        'node_modules/svelte',
        'node_modules/clsx',
        'node_modules/esm-env',
        'node_modules/rolldown',
        'node_modules/lightningcss',
        'node_modules/postcss',
        'node_modules/@ionic/utils-fs',
        'node_modules/@ionic/utils-fs/node_modules/fs-extra',
        'node_modules/localforage/node_modules/lie',
      ]) {
        expect(trackedKeys, `expected ${expectedPkg} in snapshot`).toContain(expectedPkg);
      }

      for (const excludedPkg of [
        'node_modules/@capacitor/ios',
        'node_modules/eslint',
        'node_modules/vitest',
        'node_modules/prettier',
      ]) {
        expect(trackedKeys, `expected ${excludedPkg} to be excluded`).not.toContain(excludedPkg);
      }
    });
  });

  describe('baseline resolution, overrides, and CLI outputs', () => {
    it('parses Tested revision markers and GitHub remote URLs cleanly', () => {
      expect(
        extractTestedRevision(
          '## Changes\r\n\r\n- Fix reader\r\n\r\nTested revision: `AbCdEf1234567`\r\n',
        ),
      ).toBe('abcdef1234567');
      expect(extractTestedRevision('No revision marker here')).toBeNull();

      expect(parseGithubRepositoryFromRemote('https://github.com/sgerner/turnleaf.git')).toBe(
        'sgerner/turnleaf',
      );
      expect(parseGithubRepositoryFromRemote('git@github.com:sgerner/turnleaf.git')).toBe(
        'sgerner/turnleaf',
      );
      expect(parseGithubRepositoryFromRemote('https://gitlab.com/example/repo.git')).toBeNull();
    });

    it('rejects unknown CLI flags or missing flag values', () => {
      expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown argument/);
      expect(() => parseCliArgs(['--base'])).toThrow(/Missing value for --base/);
    });

    it('resolves baseline from latest release Tested revision, falls back to tag_name, then v* ancestor, then should_release=true', async () => {
      const repoDir = createTempRepo();

      // First commit: no release or tag exists -> should_release=true
      writeRepoFile(repoDir, 'README.md', '# Turnleaf\n');
      writeRepoFile(
        repoDir,
        'package.json',
        JSON.stringify({ name: 'turnleaf', version: '0.1.0', dependencies: {} }, null, 2),
      );
      gitInDir(repoDir, ['add', '.']);
      gitInDir(repoDir, ['commit', '-m', 'Initial commit']);
      const firstSha = gitInDir(repoDir, ['rev-parse', 'HEAD']);

      const noReleaseSpawn = createFakeSpawn((command) => {
        if (command === 'gh') {
          return { exitCode: 1, stderr: 'HTTP 404: Not Found' };
        }
        return { delegateToGit: true };
      });

      const initialDecision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: firstSha },
        spawnImpl: noReleaseSpawn.spawnImpl,
      });
      expect(initialDecision.shouldRelease).toBe(true);
      expect(initialDecision.baseRevision).toBe('');
      expect(initialDecision.reason).toContain('No previous release baseline');

      // Tag v0.1.0 on firstSha, then commit a non-shipping doc update
      gitInDir(repoDir, ['tag', 'v0.1.0']);
      writeRepoFile(repoDir, 'README.md', '# Turnleaf\n\nUpdated docs.\n');
      gitInDir(repoDir, ['add', 'README.md']);
      gitInDir(repoDir, ['commit', '-m', 'docs: update readme']);
      const docsSha = gitInDir(repoDir, ['rev-parse', 'HEAD']);

      // 1. Latest clean SemVer release body contains Tested revision -> uses firstSha
      const testedRevSpawn = createFakeSpawn((command) => {
        if (command === 'gh') {
          return {
            stdout: JSON.stringify({
              tag_name: 'v0.1.0',
              draft: false,
              prerelease: false,
              body: `- Initial release\n\nTested revision: \`${firstSha}\`\n`,
              assets: makeCompleteReleaseAssets(),
            }),
          };
        }
        return { delegateToGit: true };
      });

      const fromTestedRevision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: docsSha },
        spawnImpl: testedRevSpawn.spawnImpl,
      });
      expect(fromTestedRevision.shouldRelease).toBe(false);
      expect(fromTestedRevision.baseRevision).toBe(firstSha);

      // 2. Latest release body has no Tested revision -> falls back to latest release tag v0.1.0
      const releaseTagSpawn = createFakeSpawn((command) => {
        if (command === 'gh') {
          return {
            stdout: JSON.stringify({
              tag_name: 'v0.1.0',
              draft: false,
              prerelease: false,
              body: 'Manual release notes without marker',
              assets: makeCompleteReleaseAssets(),
            }),
          };
        }
        return { delegateToGit: true };
      });

      const fromReleaseTag = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: docsSha },
        spawnImpl: releaseTagSpawn.spawnImpl,
      });
      expect(fromReleaseTag.shouldRelease).toBe(false);
      expect(fromReleaseTag.baseRevision).toBe(firstSha);

      // 3. GitHub API unavailable -> falls back to nearest refs/tags/v* ancestor (v0.1.0)
      const fromAncestorTag = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: docsSha },
        spawnImpl: noReleaseSpawn.spawnImpl,
      });
      expect(fromAncestorTag.shouldRelease).toBe(false);
      expect(fromAncestorTag.baseRevision).toBe(firstSha);

      // 3b. Hung gh api call times out with SIGTERM -> SIGKILL and still falls back to nearest v* ancestor (v0.1.0)
      const hungGhSignals = [];
      const hungGhSpawn = (command, args, options) => {
        if (command === 'gh') {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = (signal) => {
            hungGhSignals.push(signal);
          };
          return child;
        }
        return noReleaseSpawn.spawnImpl(command, args, options);
      };
      const fromHungGhFallback = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: docsSha },
        spawnImpl: hungGhSpawn,
        timeoutMs: 25,
        killGraceMs: 25,
      });
      expect(hungGhSignals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(fromHungGhFallback.shouldRelease).toBe(false);
      expect(fromHungGhFallback.baseRevision).toBe(firstSha);

      // 4. TESTED_REVISION equals base_revision -> should_release=false
      const sameRevision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: firstSha },
        spawnImpl: testedRevSpawn.spawnImpl,
      });
      expect(sameRevision.shouldRelease).toBe(false);
      expect(sameRevision.baseRevision).toBe(firstSha);
      expect(sameRevision.reason).toContain('matches baseline revision');

      // 5. GITHUB_EVENT_NAME=workflow_dispatch and --force override non-shipping & same-revision checks
      const outputDir = mkdtempSync(join(tmpdir(), 'turnleaf-gh-out-'));
      tempDirs.push(outputDir);
      const githubOutputFile = join(outputDir, 'output.txt');
      const loggedLines = [];

      const dispatchDecision = await runReleaseCheck({
        cwd: repoDir,
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          TESTED_REVISION: docsSha,
          GITHUB_OUTPUT: githubOutputFile,
        },
        spawnImpl: testedRevSpawn.spawnImpl,
        log: (text) => loggedLines.push(text),
      });

      expect(dispatchDecision.shouldRelease).toBe(true);
      expect(dispatchDecision.baseRevision).toBe(firstSha);
      expect(loggedLines[0]).toBe(formatReleaseCheckOutput(dispatchDecision));
      expect(readFileSync(githubOutputFile, 'utf8')).toBe(
        `${formatReleaseCheckOutput(dispatchDecision)}\n`,
      );

      const forcedDecision = await evaluateReleaseInputs({
        argv: ['--force', '--base', firstSha, '--head', firstSha],
        cwd: repoDir,
        env: {},
        spawnImpl: noReleaseSpawn.spawnImpl,
      });
      expect(forcedDecision.shouldRelease).toBe(true);
      expect(forcedDecision.baseRevision).toBe(firstSha);

      // 6. Shipping file edit triggers should_release=true
      writeRepoFile(repoDir, 'src/App.svelte', '<main>Updated</main>\n');
      gitInDir(repoDir, ['add', 'src/App.svelte']);
      gitInDir(repoDir, ['commit', '-m', 'feat: update app shell']);
      const shippingSha = gitInDir(repoDir, ['rev-parse', 'HEAD']);

      const shippingDecision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: shippingSha },
        spawnImpl: testedRevSpawn.spawnImpl,
      });
      expect(shippingDecision.shouldRelease).toBe(true);
      expect(shippingDecision.baseRevision).toBe(firstSha);
      expect(shippingDecision.reason).toContain('src/App.svelte');

      // 7. SemVer tag commit (chore(release): vX.Y.Z) with only RELEASE_MANAGED_PATHS, docs, workflow, or iOS changes -> should_release=false
      gitInDir(repoDir, ['tag', 'v0.2.0', shippingSha]);
      writeRepoFile(repoDir, 'README.md', '# Turnleaf\n\niOS-only release docs.\n');
      writeRepoFile(repoDir, '.github/workflows/ci.yml', 'name: CI\n');
      writeRepoFile(
        repoDir,
        'RELEASE_NOTES.md',
        '# Release Notes\n\n## 0.2.1\n\n- fix: iOS sync\n',
      );
      writeRepoFile(
        repoDir,
        'ios/App/App.xcodeproj/project.pbxproj',
        'MARKETING_VERSION = 0.2.1;\n',
      );
      writeRepoFile(repoDir, 'ios/App/CapApp-SPM/Package.swift', '// swift-tools-version: 5.9\n');
      writeRepoFile(
        repoDir,
        'package.json',
        JSON.stringify({ name: 'turnleaf', version: '0.2.1', dependencies: {} }, null, 2),
      );
      gitInDir(repoDir, ['add', '.']);
      gitInDir(repoDir, ['commit', '-m', 'chore(release): v0.2.1']);
      const nonShippingTagSha = gitInDir(repoDir, ['rev-parse', 'HEAD']);
      gitInDir(repoDir, ['tag', '-a', 'v0.2.1', '-m', 'Release v0.2.1']);

      const nonShippingTagDecision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v0.2.1',
          TESTED_REVISION: nonShippingTagSha,
        },
        spawnImpl: noReleaseSpawn.spawnImpl,
      });
      expect(nonShippingTagDecision.shouldRelease).toBe(false);
      expect(nonShippingTagDecision.baseRevision).toBe(shippingSha);
      expect(nonShippingTagDecision.reason).toContain('No shipping inputs changed');
    });

    it('skips vX.Y.Z+<run> snapshot releases and tags across GitHub API pagination and git tag fallbacks', async () => {
      expect(isCleanSemverTag('v0.5.0')).toBe(true);
      expect(isCleanSemverTag('v0.5.0+287')).toBe(false);
      expect(isCleanSemverTag('v0.5.0-beta.1')).toBe(false);
      expect(isCleanSemverTag('v0.5.0.1')).toBe(false);

      const repoDir = createTempRepo();

      // Baseline clean SemVer release v0.5.0
      writeRepoFile(repoDir, 'src/App.svelte', '<main>v0.5.0</main>\n');
      writeRepoFile(
        repoDir,
        'package.json',
        JSON.stringify({ name: 'turnleaf', version: '0.5.0', dependencies: {} }, null, 2),
      );
      gitInDir(repoDir, ['add', '.']);
      gitInDir(repoDir, ['commit', '-m', 'chore(release): v0.5.0']);
      const v050Sha = gitInDir(repoDir, ['rev-parse', 'HEAD']);
      gitInDir(repoDir, ['tag', '-a', 'v0.5.0', '-m', 'Release v0.5.0']);

      // Shipping commit on master followed by manual snapshot tag v0.5.0+287 on HEAD
      writeRepoFile(repoDir, 'src/App.svelte', '<main>v0.5.0 shipping fix</main>\n');
      gitInDir(repoDir, ['add', 'src/App.svelte']);
      gitInDir(repoDir, ['commit', '-m', 'fix: preserve offline bookmark sync']);
      const snapshotHeadSha = gitInDir(repoDir, ['rev-parse', 'HEAD']);
      gitInDir(repoDir, ['tag', 'v0.5.0+287']);
      gitInDir(repoDir, ['tag', 'v0.5.0-rc.1']);
      gitInDir(repoDir, ['tag', 'v0.5.0.1']);

      // 1. releases/latest holds v0.5.0+287 -> queries paginated releases and resolves clean v0.5.0
      const paginatedFallbackSpawn = createFakeSpawn((command, args) => {
        if (command === 'gh') {
          if (args[1] === 'repos/sgerner/turnleaf/releases/latest') {
            return {
              stdout: JSON.stringify({
                tag_name: 'v0.5.0+287',
                draft: false,
                prerelease: false,
                body: `## 0.5.0\n\nTested revision: \`${snapshotHeadSha}\`\n`,
              }),
            };
          }
          if (
            args[1] === '--paginate' &&
            args[2] === 'repos/sgerner/turnleaf/releases?per_page=100'
          ) {
            const pageOne = [
              {
                tag_name: 'v0.5.0+287',
                draft: false,
                prerelease: false,
                body: `Tested revision: \`${snapshotHeadSha}\`\n`,
              },
              {
                tag_name: 'v0.5.1',
                draft: true,
                prerelease: false,
                body: `Tested revision: \`${snapshotHeadSha}\`\n`,
              },
            ];
            const pageTwo = [
              {
                tag_name: 'v0.5.0',
                draft: false,
                prerelease: false,
                body: `## 0.5.0\n\nTested revision: \`${v050Sha}\`\n`,
                assets: makeCompleteReleaseAssets(),
              },
            ];
            return {
              stdout: `${JSON.stringify(pageOne)}${JSON.stringify(pageTwo)}`,
            };
          }
        }
        return { delegateToGit: true };
      });

      const apiBaseline = await resolveBaselineRevision({
        headRevision: snapshotHeadSha,
        explicitRepo: 'sgerner/turnleaf',
        cwd: repoDir,
        env: {},
        spawnImpl: paginatedFallbackSpawn.spawnImpl,
      });
      expect(apiBaseline).toEqual({
        baseRevision: v050Sha,
        source: 'latest release v0.5.0 Tested revision',
      });
      expect(
        paginatedFallbackSpawn.calls
          .filter((call) => call.command === 'gh')
          .map((call) => call.args),
      ).toEqual([
        ['api', 'repos/sgerner/turnleaf/releases/latest'],
        ['api', '--paginate', 'repos/sgerner/turnleaf/releases?per_page=100'],
      ]);

      const shippingAfterSnapshot = await evaluateReleaseInputs({
        cwd: repoDir,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: snapshotHeadSha },
        spawnImpl: paginatedFallbackSpawn.spawnImpl,
      });
      expect(shippingAfterSnapshot.shouldRelease).toBe(true);
      expect(shippingAfterSnapshot.baseRevision).toBe(v050Sha);
      expect(shippingAfterSnapshot.reason).toContain('src/App.svelte');

      // 2. Git tag fallback (when GitHub API is unavailable or has only +build releases) skips v0.5.0+287, v0.5.0-rc.1, and v0.5.0.1
      const snapshotsOnlyApiSpawn = createFakeSpawn((command, args) => {
        if (command === 'gh') {
          if (args[1] === 'repos/sgerner/turnleaf/releases/latest') {
            return {
              stdout: JSON.stringify({
                tag_name: 'v0.5.0+287',
                draft: false,
                prerelease: false,
                body: `Tested revision: \`${snapshotHeadSha}\`\n`,
              }),
            };
          }
          return {
            stdout: JSON.stringify([
              {
                tag_name: 'v0.5.0+287',
                draft: false,
                prerelease: false,
                body: `Tested revision: \`${snapshotHeadSha}\`\n`,
              },
            ]),
          };
        }
        return { delegateToGit: true };
      });

      const gitFallbackBaseline = await resolveBaselineRevision({
        headRevision: snapshotHeadSha,
        explicitRepo: 'sgerner/turnleaf',
        cwd: repoDir,
        env: {},
        spawnImpl: snapshotsOnlyApiSpawn.spawnImpl,
      });
      expect(gitFallbackBaseline).toEqual({
        baseRevision: v050Sha,
        source: 'nearest ancestor tag v0.5.0',
      });

      // 2b. Hung paginated gh api call after +build releases/latest times out via runPipedCommand (SIGTERM -> SIGKILL) and falls back to clean v0.5.0 ancestor tag
      const hungPaginateSignals = [];
      const hungPaginateSpawn = (command, args, options) => {
        if (
          command === 'gh' &&
          args[1] === '--paginate' &&
          args[2] === 'repos/sgerner/turnleaf/releases?per_page=100'
        ) {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = (signal) => {
            hungPaginateSignals.push(signal);
          };
          return child;
        }
        return snapshotsOnlyApiSpawn.spawnImpl(command, args, options);
      };

      const hungPaginateBaseline = await resolveBaselineRevision({
        headRevision: snapshotHeadSha,
        explicitRepo: 'sgerner/turnleaf',
        cwd: repoDir,
        env: {},
        spawnImpl: hungPaginateSpawn,
        timeoutMs: 25,
        killGraceMs: 25,
      });
      expect(hungPaginateSignals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(hungPaginateBaseline).toEqual({
        baseRevision: v050Sha,
        source: 'nearest ancestor tag v0.5.0',
      });

      // 3. Tag CI on v0.5.1 after v0.5.0+287 skips both v0.5.1 and v0.5.0+287 and evaluates should_release=true
      writeRepoFile(
        repoDir,
        'package.json',
        JSON.stringify({ name: 'turnleaf', version: '0.5.1', dependencies: {} }, null, 2),
      );
      gitInDir(repoDir, ['add', 'package.json']);
      gitInDir(repoDir, ['commit', '-m', 'chore(release): v0.5.1']);
      const v051Sha = gitInDir(repoDir, ['rev-parse', 'HEAD']);
      gitInDir(repoDir, ['tag', '-a', 'v0.5.1', '-m', 'Release v0.5.1']);

      const tagCiDecision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v0.5.1',
          TESTED_REVISION: v051Sha,
        },
        spawnImpl: snapshotsOnlyApiSpawn.spawnImpl,
      });
      expect(tagCiDecision.shouldRelease).toBe(true);
      expect(tagCiDecision.baseRevision).toBe(v050Sha);
      expect(tagCiDecision.reason).toContain('src/App.svelte');

      // 4. Repo with only +build tags and no clean vX.Y.Z tags resolves baseRevision='' (should_release=true)
      const snapshotOnlyRepo = createTempRepo();
      writeRepoFile(snapshotOnlyRepo, 'src/App.svelte', '<main>snapshot only</main>\n');
      gitInDir(snapshotOnlyRepo, ['add', '.']);
      gitInDir(snapshotOnlyRepo, ['commit', '-m', 'feat: initial snapshot']);
      const onlySnapshotSha = gitInDir(snapshotOnlyRepo, ['rev-parse', 'HEAD']);
      gitInDir(snapshotOnlyRepo, ['tag', 'v0.1.0+1']);

      const onlySnapshotDecision = await evaluateReleaseInputs({
        cwd: snapshotOnlyRepo,
        env: { GITHUB_REPOSITORY: 'sgerner/turnleaf', TESTED_REVISION: onlySnapshotSha },
        spawnImpl: snapshotsOnlyApiSpawn.spawnImpl,
      });
      expect(onlySnapshotDecision.shouldRelease).toBe(true);
      expect(onlySnapshotDecision.baseRevision).toBe('');
      expect(onlySnapshotDecision.reason).toContain('No previous release baseline');
    });

    it('skips incomplete published releases and excludes GITHUB_REF_NAME during tag repair runs', async () => {
      const repoDir = createTempRepo();

      // Baseline v0.6.0
      writeRepoFile(repoDir, 'src/App.svelte', '<main>v0.6.0</main>\n');
      writeRepoFile(
        repoDir,
        'package.json',
        JSON.stringify({ name: 'turnleaf', version: '0.6.0', dependencies: {} }, null, 2),
      );
      gitInDir(repoDir, ['add', '.']);
      gitInDir(repoDir, ['commit', '-m', 'chore(release): v0.6.0']);
      const v060Sha = gitInDir(repoDir, ['rev-parse', 'HEAD']);
      gitInDir(repoDir, ['tag', '-a', 'v0.6.0', '-m', 'Release v0.6.0']);

      // Shipping fix + v0.6.1 tag
      writeRepoFile(repoDir, 'src/App.svelte', '<main>v0.6.1 repair</main>\n');
      writeRepoFile(
        repoDir,
        'package.json',
        JSON.stringify({ name: 'turnleaf', version: '0.6.1', dependencies: {} }, null, 2),
      );
      gitInDir(repoDir, ['add', '.']);
      gitInDir(repoDir, ['commit', '-m', 'fix: repair broken release']);
      const v061Sha = gitInDir(repoDir, ['rev-parse', 'HEAD']);
      gitInDir(repoDir, ['tag', '-a', 'v0.6.1', '-m', 'Release v0.6.1']);

      // 1. releases/latest is incomplete v0.6.1 (missing .intoto.jsonl) -> falls back to paginated complete v0.6.0
      const incompleteLatestSpawn = createFakeSpawn((command, args) => {
        if (command === 'gh') {
          if (args[1] === 'repos/sgerner/turnleaf/releases/latest') {
            return {
              stdout: JSON.stringify({
                tag_name: 'v0.6.1',
                draft: false,
                prerelease: false,
                body: `## 0.6.1\n\nTested revision: \`${v061Sha}\`\n`,
                assets: makeCompleteReleaseAssets().slice(0, 2),
              }),
            };
          }
          if (
            args[1] === '--paginate' &&
            args[2] === 'repos/sgerner/turnleaf/releases?per_page=100'
          ) {
            return {
              stdout: JSON.stringify([
                {
                  tag_name: 'v0.6.1',
                  draft: false,
                  prerelease: false,
                  body: `## 0.6.1\n\nTested revision: \`${v061Sha}\`\n`,
                  assets: makeCompleteReleaseAssets().slice(0, 2),
                },
                {
                  tag_name: 'v0.6.0',
                  draft: false,
                  prerelease: false,
                  body: `## 0.6.0\n\nTested revision: \`${v060Sha}\`\n`,
                  assets: makeCompleteReleaseAssets(),
                },
              ]),
            };
          }
        }
        return { delegateToGit: true };
      });

      const repairDecision = await evaluateReleaseInputs({
        cwd: repoDir,
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v0.6.1',
          TESTED_REVISION: v061Sha,
        },
        spawnImpl: incompleteLatestSpawn.spawnImpl,
      });
      expect(repairDecision.shouldRelease).toBe(true);
      expect(repairDecision.baseRevision).toBe(v060Sha);
      expect(repairDecision.reason).toContain('src/App.svelte');

      // 2. Even if releases/latest has complete assets for GITHUB_REF_NAME=v0.6.1, tag runs exclude v0.6.1 and use prior complete v0.6.0
      const completeTargetTagSpawn = createFakeSpawn((command, args) => {
        if (command === 'gh') {
          if (args[1] === 'repos/sgerner/turnleaf/releases/latest') {
            return {
              stdout: JSON.stringify({
                tag_name: 'v0.6.1',
                draft: false,
                prerelease: false,
                body: `## 0.6.1\n\nTested revision: \`${v061Sha}\`\n`,
                assets: makeCompleteReleaseAssets(),
              }),
            };
          }
          if (
            args[1] === '--paginate' &&
            args[2] === 'repos/sgerner/turnleaf/releases?per_page=100'
          ) {
            return {
              stdout: JSON.stringify([
                {
                  tag_name: 'v0.6.1',
                  draft: false,
                  prerelease: false,
                  body: `## 0.6.1\n\nTested revision: \`${v061Sha}\`\n`,
                  assets: makeCompleteReleaseAssets(),
                },
                {
                  tag_name: 'v0.6.0',
                  draft: false,
                  prerelease: false,
                  body: `## 0.6.0\n\nTested revision: \`${v060Sha}\`\n`,
                  assets: makeCompleteReleaseAssets(),
                },
              ]),
            };
          }
        }
        return { delegateToGit: true };
      });

      const excludedTargetBaseline = await resolveBaselineRevision({
        headRevision: v061Sha,
        explicitRepo: 'sgerner/turnleaf',
        cwd: repoDir,
        env: {
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v0.6.1',
        },
        spawnImpl: completeTargetTagSpawn.spawnImpl,
      });
      expect(excludedTargetBaseline).toEqual({
        baseRevision: v060Sha,
        source: 'latest release v0.6.0 Tested revision',
      });

      // 3. All published GitHub releases are incomplete -> falls back to nearest clean ancestor tag v0.6.0 (skipping v0.6.1)
      const allIncompleteSpawn = createFakeSpawn((command, args) => {
        if (command === 'gh') {
          if (args[1] === 'repos/sgerner/turnleaf/releases/latest') {
            return {
              stdout: JSON.stringify({
                tag_name: 'v0.6.1',
                draft: false,
                prerelease: false,
                body: `Tested revision: \`${v061Sha}\`\n`,
                assets: [],
              }),
            };
          }
          return {
            stdout: JSON.stringify([
              {
                tag_name: 'v0.6.1',
                draft: false,
                prerelease: false,
                body: `Tested revision: \`${v061Sha}\`\n`,
                assets: [],
              },
              {
                tag_name: 'v0.6.0',
                draft: false,
                prerelease: false,
                body: `Tested revision: \`${v060Sha}\`\n`,
                assets: makeCompleteReleaseAssets().map((asset, index) =>
                  index === 0 ? { ...asset, size: 0 } : asset,
                ),
              },
            ]),
          };
        }
        return { delegateToGit: true };
      });

      const fallbackToAncestor = await resolveBaselineRevision({
        headRevision: v061Sha,
        explicitRepo: 'sgerner/turnleaf',
        cwd: repoDir,
        env: {
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v0.6.1',
        },
        spawnImpl: allIncompleteSpawn.spawnImpl,
      });
      expect(fallbackToAncestor).toEqual({
        baseRevision: v060Sha,
        source: 'nearest ancestor tag v0.6.0',
      });
    });
  });

  describe('workflow guardrails in .github/workflows/android-release.yml', () => {
    it('gates build, keystore decoding, smoke test, and publish on release_check while preserving permissions and workflow_dispatch', () => {
      const workflowPath = join(REPO_ROOT, '.github', 'workflows', 'android-release.yml');
      const workflow = readFileSync(workflowPath, 'utf8');

      expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
      expect(workflow).toContain('fetch-depth: 0');
      expect(workflow).toContain(
        'should_release: ${{ steps.release_check.outputs.should_release }}',
      );

      const setupNodeIndex = workflow.indexOf('- name: Set up Node.js');
      const releaseCheckIndex = workflow.indexOf('- name: Check shipping release inputs');
      const setupJavaIndex = workflow.indexOf('- name: Set up Java');
      const restoreKeyIndex = workflow.indexOf('- name: Restore signing key');

      expect(setupNodeIndex).toBeGreaterThan(0);
      expect(releaseCheckIndex).toBeGreaterThan(setupNodeIndex);
      expect(setupJavaIndex).toBeGreaterThan(releaseCheckIndex);
      expect(restoreKeyIndex).toBeGreaterThan(setupJavaIndex);

      const releaseCheckBlock = workflow.slice(releaseCheckIndex, setupJavaIndex);
      expect(releaseCheckBlock).toContain('id: release_check');
      expect(releaseCheckBlock).toContain('GH_TOKEN: ${{ github.token }}');
      expect(releaseCheckBlock).toContain('GITHUB_REPOSITORY: ${{ github.repository }}');
      expect(releaseCheckBlock).toContain('GITHUB_EVENT_NAME: ${{ github.event_name }}');
      expect(releaseCheckBlock).toContain('GITHUB_REF_TYPE: ${{ github.ref_type }}');
      expect(releaseCheckBlock).toContain('GITHUB_REF_NAME: ${{ github.ref_name }}');
      expect(releaseCheckBlock).toContain('TESTED_REVISION: ${{ env.TESTED_REVISION }}');
      expect(releaseCheckBlock).toContain('run: npm run release:check');

      const attestJobIndex = workflow.indexOf('  attest-release-apk:');
      const publishJobIndex = workflow.indexOf('  publish-github-release:');
      expect(attestJobIndex).toBeGreaterThan(0);
      expect(publishJobIndex).toBeGreaterThan(attestJobIndex);
      const buildSection = workflow.slice(0, attestJobIndex);
      const attestSection = workflow.slice(attestJobIndex, publishJobIndex);
      const buildSteps = buildSection
        .split(/\n {6}- name: /)
        .slice(1)
        .map((chunk) => {
          const newlineIdx = chunk.indexOf('\n');
          return {
            name: chunk.slice(0, newlineIdx).trim(),
            body: chunk.slice(newlineIdx + 1),
          };
        });

      const releaseCheckStepIndex = buildSteps.findIndex(
        (step) => step.name === 'Check shipping release inputs',
      );
      expect(releaseCheckStepIndex).toBeGreaterThan(0);

      for (const step of buildSteps.slice(releaseCheckStepIndex + 1)) {
        if (step.name === 'Clean up signing files') {
          expect(step.body).toContain('if: always()');
          continue;
        }
        expect(step.body, `Expected step "${step.name}" to gate on should_release`).toContain(
          "steps.release_check.outputs.should_release == 'true'",
        );
      }

      for (const manualStepName of [
        'Build debug APK for manual release journey',
        'Run Android lint for manual release',
        'Verify manually dispatched revision with reading journey',
      ]) {
        const step = buildSteps.find((entry) => entry.name === manualStepName);
        expect(step?.body).toContain("github.event_name == 'workflow_dispatch'");
      }

      expect(attestSection).toContain("needs.build-release-apk.outputs.should_release == 'true'");

      const publishSection = workflow.slice(publishJobIndex);
      expect(publishSection).toContain("needs.build-release-apk.outputs.should_release == 'true'");
      expect(publishSection).toContain('contents: write');
    });
  });

  describe('historical repository tag transitions', () => {
    it.runIf(HAS_FULL_TAG_HISTORY)(
      'marks non-shipping commit 75df3f3 as should_release=false against baseline a85cc1b',
      async () => {
        const result = await evaluateReleaseInputs({
          argv: ['--base', HISTORICAL_BASE_SHA, '--head', HISTORICAL_NOOP_SHA],
          cwd: REPO_ROOT,
          env: {},
        });
        expect(result.shouldRelease).toBe(false);
        expect(result.baseRevision).toBe(HISTORICAL_BASE_SHA);
      },
    );

    it.runIf(HAS_FULL_TAG_HISTORY && hasGitCommit('refs/tags/v0.4.1'))(
      'marks SemVer release commit v0.4.1 as should_release=false against parent commit v0.4.1~1',
      async () => {
        const result = await evaluateReleaseInputs({
          argv: ['--base', 'v0.4.1~1', '--head', 'v0.4.1'],
          cwd: REPO_ROOT,
          env: {},
        });
        expect(result.shouldRelease).toBe(false);
        expect(result.reason).toContain('No shipping inputs changed');
      },
    );

    it.runIf(HAS_FULL_TAG_HISTORY && hasGitCommit('refs/tags/v0.4.1'))(
      'classifies historical v* tag transitions across legacy and SemVer tags accurately',
      async () => {
        const allTags = execFileSync('git', ['tag', '-l', 'v*', '--sort=creatordate'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        })
          .trim()
          .split('\n')
          .filter(Boolean);

        const startIdx = allTags.indexOf('v0.1.3+6');
        const legacyEndIdx = allTags.indexOf('v0.3.5+225');
        const semverEndIdx = allTags.indexOf('v0.4.1');
        const fullSlice = allTags.slice(startIdx, semverEndIdx + 1);
        expect(legacyEndIdx - startIdx).toBe(176);
        expect(fullSlice.length - 1).toBe(184);

        let legacyShippingCount = 0;
        let legacyNonShippingCount = 0;
        let totalShippingCount = 0;
        let totalNonShippingCount = 0;

        for (let i = 0; i < fullSlice.length - 1; i += 1) {
          const decision = await evaluateReleaseInputs({
            argv: ['--base', fullSlice[i], '--head', fullSlice[i + 1]],
            cwd: REPO_ROOT,
            env: {},
          });
          if (decision.shouldRelease) {
            totalShippingCount += 1;
            if (startIdx + i < legacyEndIdx) {
              legacyShippingCount += 1;
            }
          } else {
            totalNonShippingCount += 1;
            if (startIdx + i < legacyEndIdx) {
              legacyNonShippingCount += 1;
            }
          }
        }

        expect(legacyNonShippingCount).toBe(37);
        expect(legacyShippingCount).toBe(139);
        expect(totalNonShippingCount).toBe(37);
        expect(totalShippingCount).toBe(147);
      },
      30_000,
    );
  });
});
