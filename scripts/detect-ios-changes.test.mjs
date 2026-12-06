import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyChangedPath,
  compareManifestIosSnapshots,
  detectIosChanges,
  evaluateChangedFiles,
  extractNodeModulesPackageChain,
  extractNodeModulesPackageName,
  extractOverridePackageName,
  extractPackageLockIosSnapshot,
  extractPackageSwiftNodeModuleKeys,
  fetchLastPassingPushSha,
  isIosRelatedPackageName,
  normalizeRepoPath,
  projectRoot,
  resolveLockPackagePath,
  runCli,
} from './detect-ios-changes.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function writeRepoFile(repoDir, relativePath, content) {
  const fullPath = join(repoDir, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, 'utf8');
}

function createPassingPushFetch(headSha, { runId = 100, branch = 'master' } = {}) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      workflow_runs: [
        {
          id: runId,
          event: 'push',
          conclusion: 'success',
          head_branch: branch,
          head_sha: headSha,
        },
      ],
    }),
  }));
}

async function initTempGitRepo() {
  const repoDir = await mkdtemp(join(tmpdir(), 'turnleaf-ios-changes-'));
  git(repoDir, ['init', '-b', 'master']);
  git(repoDir, ['config', 'user.name', 'Turnleaf Test']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);

  await writeRepoFile(
    repoDir,
    'package.json',
    JSON.stringify(
      {
        name: 'turnleaf',
        version: '0.3.5',
        scripts: {
          verify: 'vitest run',
          'cap:sync': 'npm run build && cap sync',
          'ios:sync': 'node scripts/ios-sync.mjs',
          'ios:check': 'node scripts/ios-sync.mjs --check',
          'ios:simulator': 'node scripts/ios-simulator-build.mjs',
          'ios:open': 'node scripts/capacitor-open.mjs ios',
        },
        dependencies: {
          '@aparajita/capacitor-secure-storage': '^8.0.1',
          '@capacitor-community/sqlite': '^8.1.1',
          '@capacitor/core': '^8.6.2',
          svelte: '^5.59.2',
        },
        devDependencies: {
          '@capacitor/android': '^8.6.2',
          '@capacitor/cli': '^8.6.0',
          '@capacitor/ios': '^8.6.2',
          eslint: '^10.15.0',
        },
        overrides: {
          '@capacitor/cli': {
            tar: '8.0.4',
          },
        },
      },
      null,
      2,
    ),
  );

  await writeRepoFile(
    repoDir,
    'package-lock.json',
    JSON.stringify(
      {
        name: 'turnleaf',
        version: '0.3.5',
        lockfileVersion: 3,
        packages: {
          '': {
            version: '0.3.5',
            dependencies: {
              '@aparajita/capacitor-secure-storage': '^8.0.1',
              '@capacitor-community/sqlite': '^8.1.1',
              '@capacitor/core': '^8.6.2',
              svelte: '^5.59.2',
            },
            devDependencies: {
              '@capacitor/android': '^8.6.2',
              '@capacitor/cli': '^8.6.0',
              '@capacitor/ios': '^8.6.2',
              eslint: '^10.15.0',
            },
          },
          'node_modules/@capacitor/android': {
            version: '8.6.2',
            resolved: 'https://registry.npmjs.org/@capacitor/android/-/android-8.6.2.tgz',
          },
          'node_modules/@capacitor/cli': {
            version: '8.6.0',
            resolved: 'https://registry.npmjs.org/@capacitor/cli/-/cli-8.6.0.tgz',
            dependencies: {
              tar: '8.0.4',
            },
          },
          'node_modules/@capacitor/core': {
            version: '8.6.2',
            resolved: 'https://registry.npmjs.org/@capacitor/core/-/core-8.6.2.tgz',
          },
          'node_modules/@capacitor/ios': {
            version: '8.6.2',
            resolved: 'https://registry.npmjs.org/@capacitor/ios/-/ios-8.6.2.tgz',
          },
          'node_modules/svelte': {
            version: '5.59.2',
            resolved: 'https://registry.npmjs.org/svelte/-/svelte-5.59.2.tgz',
          },
          'node_modules/tar': {
            version: '8.0.4',
            resolved: 'https://registry.npmjs.org/tar/-/tar-8.0.4.tgz',
          },
        },
      },
      null,
      2,
    ),
  );

  await writeRepoFile(repoDir, '.nvmrc', '22\n');
  await writeRepoFile(repoDir, 'src/lib/app.ts', 'export const ready = true;\n');
  await writeRepoFile(repoDir, 'android/build.gradle', '// android build\n');
  await writeRepoFile(repoDir, 'ios/App/App/Info.plist', '<plist/>\n');
  await writeRepoFile(repoDir, 'capacitor.config.ts', 'export default {};\n');

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'initial']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, baseSha };
}

describe('detect-ios-changes path and package rules', () => {
  it('classifies iOS paths, Capacitor config, .nvmrc, Capacitor/iOS scripts, and workflows accurately', () => {
    expect(classifyChangedPath('ios/App/App/AppDelegate.swift')).toContain('ios path');
    expect(classifyChangedPath('capacitor.config.ts')).toContain('Capacitor config');
    expect(classifyChangedPath('.nvmrc')).toContain('Node version');
    expect(classifyChangedPath('.node-version')).toContain('Node version');
    expect(classifyChangedPath('scripts/ios-sync.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/ios-simulator-build.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/capacitor-open.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/capacitor-plugins.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/check-capacitor-manifests.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/detect-ios-changes.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/run-command.mjs')).toContain('iOS script');
    expect(classifyChangedPath('.github/workflows/ci.yml')).toContain('workflow');
    expect(classifyChangedPath('.github/workflows/codeql.yml')).toContain('workflow');

    expect(classifyChangedPath('src/lib/components/Library.svelte')).toBeNull();
    expect(classifyChangedPath('android/app/src/main/AndroidManifest.xml')).toBeNull();
    expect(classifyChangedPath('scripts/android-build.mjs')).toBeNull();
    expect(classifyChangedPath('README.md')).toBeNull();
  });

  it('recognizes Capacitor, Cordova, and Ionic packages while excluding Android-only packages', () => {
    expect(isIosRelatedPackageName('@capacitor/ios')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor/core')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor/cli')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor-community/sqlite')).toBe(true);
    expect(isIosRelatedPackageName('@aparajita/capacitor-secure-storage')).toBe(true);
    expect(isIosRelatedPackageName('cordova-plugin-camera')).toBe(true);
    expect(isIosRelatedPackageName('cordova-ios')).toBe(true);
    expect(isIosRelatedPackageName('@awesome-cordova-plugins/core')).toBe(true);
    expect(isIosRelatedPackageName('@ionic-native/core')).toBe(true);
    expect(isIosRelatedPackageName('@ionic/utils-subprocess')).toBe(true);

    expect(isIosRelatedPackageName('@capacitor/android')).toBe(false);
    expect(isIosRelatedPackageName('cordova-android')).toBe(false);
    expect(isIosRelatedPackageName('cordova-plugin-android-permissions')).toBe(false);
    expect(isIosRelatedPackageName('svelte')).toBe(false);
  });

  it('extracts nested and workspace node_modules package chains and re-exports shared leaf helpers', () => {
    expect(normalizeRepoPath('  ./ios\\App\\Info.plist  ')).toBe('ios/App/Info.plist');
    expect(extractNodeModulesPackageChain('node_modules/@capacitor/cli/node_modules/tar')).toEqual([
      '@capacitor/cli',
      'tar',
    ]);
    expect(
      extractNodeModulesPackageChain(
        'packages/local-ios-plugin/node_modules/@capacitor/ios/node_modules/tar',
      ),
    ).toEqual(['@capacitor/ios', 'tar']);
    expect(
      extractNodeModulesPackageName(
        'packages/local-ios-plugin/node_modules/@capacitor/ios/node_modules/tar',
      ),
    ).toBe('tar');
    expect(extractNodeModulesPackageChain('src/lib/app.ts')).toEqual([]);
    expect(extractOverridePackageName('@capacitor/cli@^8.6.3')).toBe('@capacitor/cli');
    expect(extractOverridePackageName('.')).toBe('');
    expect([
      ...extractPackageSwiftNodeModuleKeys(
        '.package(name: "CapIos", path: "../../../node_modules/@capacitor/ios")',
      ),
    ]).toEqual(['node_modules/@capacitor/ios']);
    expect(
      resolveLockPackagePath(
        { 'node_modules/tar': { version: '8.0.4' } },
        'node_modules/@capacitor/cli',
        'tar',
      ),
    ).toBe('node_modules/tar');
  });

  it('distinguishes web/Android npm updates from Capacitor, Cordova, and nested override changes', () => {
    const basePkg = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.58.0' },
      devDependencies: { '@capacitor/android': '^8.6.2', '@capacitor/ios': '^8.6.2' },
      overrides: { '@capacitor/cli': { tar: '8.0.4' } },
    });
    const svelteAndAndroidBump = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.59.2' },
      devDependencies: { '@capacitor/android': '^8.6.3', '@capacitor/ios': '^8.6.2' },
      overrides: { '@capacitor/cli': { tar: '8.0.4' } },
    });
    const capacitorIosBump = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.58.0' },
      devDependencies: { '@capacitor/android': '^8.6.2', '@capacitor/ios': '^8.6.3' },
      overrides: { '@capacitor/cli': { tar: '8.0.4' } },
    });
    const nestedTarOverrideBump = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.58.0' },
      devDependencies: { '@capacitor/android': '^8.6.2', '@capacitor/ios': '^8.6.2' },
      overrides: { '@capacitor/cli': { tar: '8.0.5' } },
    });
    const cordovaPluginAdded = JSON.stringify({
      version: '0.3.5',
      dependencies: {
        '@capacitor/core': '^8.6.2',
        'cordova-plugin-file': '^8.1.0',
        svelte: '^5.58.0',
      },
      devDependencies: { '@capacitor/android': '^8.6.2', '@capacitor/ios': '^8.6.2' },
      overrides: { '@capacitor/cli': { tar: '8.0.4' } },
    });

    expect(compareManifestIosSnapshots(basePkg, svelteAndAndroidBump, 'package.json').changed).toBe(
      false,
    );
    expect(compareManifestIosSnapshots(basePkg, capacitorIosBump, 'package.json').changed).toBe(
      true,
    );
    expect(
      compareManifestIosSnapshots(basePkg, nestedTarOverrideBump, 'package.json').changed,
    ).toBe(true);
    expect(compareManifestIosSnapshots(basePkg, cordovaPluginAdded, 'package.json').changed).toBe(
      true,
    );
    expect(compareManifestIosSnapshots('{invalid', capacitorIosBump, 'package.json').changed).toBe(
      true,
    );
  });

  it('evaluates hoisted, nested, Cordova, and Package.swift local SwiftPM lockfile updates as iOS changes', () => {
    const customPackageSwift = `
      let package = Package(
        name: "CapApp-SPM",
        dependencies: [
          .package(name: "CustomPlugin", path: "../../../node_modules/@acme/custom-ios-plugin")
        ]
      )
    `;
    const baseLockObj = {
      version: '0.3.5',
      lockfileVersion: 3,
      packages: {
        '': {
          version: '0.3.5',
          dependencies: {
            '@acme/custom-ios-plugin': '^1.0.0',
            'cordova-plugin-camera': '^7.0.0',
          },
          devDependencies: {
            '@capacitor/android': '^8.6.2',
            '@capacitor/cli': '^8.6.2',
            '@capacitor/ios': '^8.6.2',
          },
        },
        'node_modules/@acme/custom-ios-plugin': {
          version: '1.0.0',
          dependencies: { 'plist-helper': '^2.0.0' },
        },
        'node_modules/@capacitor/android': { version: '8.6.2' },
        'node_modules/@capacitor/cli': {
          version: '8.6.2',
          dependencies: { tar: '^8.0.4' },
        },
        'node_modules/@capacitor/cli/node_modules/tar': { version: '8.0.4' },
        'node_modules/@capacitor/ios': { version: '8.6.2' },
        'node_modules/cordova-plugin-camera': {
          version: '7.0.0',
          dependencies: { 'cordova-helper': '^1.1.0' },
        },
        'node_modules/cordova-helper': { version: '1.1.0' },
        'node_modules/plist-helper': { version: '2.0.0' },
        'node_modules/svelte': { version: '5.59.2' },
      },
    };
    const baseLock = JSON.stringify(baseLockObj);

    const checkMutation = (mutateFn) => {
      const clone = structuredClone(baseLockObj);
      mutateFn(clone);
      return evaluateChangedFiles(['package-lock.json'], {
        baseCommit: 'base',
        headCommit: 'head',
        readRevisionFile: (rev, path) => {
          if (path === 'ios/App/CapApp-SPM/Package.swift') return customPackageSwift;
          return rev === 'base' ? baseLock : JSON.stringify(clone);
        },
      }).iosChanged;
    };

    expect(
      checkMutation((lock) => {
        lock.packages['node_modules/@capacitor/ios'].version = '8.6.3';
      }),
    ).toBe(true);
    expect(
      checkMutation((lock) => {
        lock.packages['node_modules/@capacitor/cli/node_modules/tar'].version = '8.0.5';
      }),
    ).toBe(true);
    expect(
      checkMutation((lock) => {
        lock.packages['node_modules/cordova-helper'].version = '1.1.1';
      }),
    ).toBe(true);
    expect(
      checkMutation((lock) => {
        lock.packages['node_modules/plist-helper'].version = '2.0.1';
      }),
    ).toBe(true);

    expect(
      checkMutation((lock) => {
        lock.packages['node_modules/@capacitor/android'].version = '8.6.3';
        lock.packages['node_modules/svelte'].version = '5.60.0';
      }),
    ).toBe(false);
  });

  it('tracks linked workspace targets, optional/required peers, and multi-hop transitive packages beneath nested node_modules while ignoring optional peers', () => {
    const richLock = {
      version: '0.4.1',
      lockfileVersion: 3,
      packages: {
        '': {
          version: '0.4.1',
          dependencies: {
            '@capacitor/core': '^8.6.3',
            svelte: '^5.59.2',
          },
          devDependencies: {
            '@capacitor/android': '^8.6.3',
            '@capacitor/cli': '^8.6.3',
            '@capacitor/ios': '^8.6.3',
          },
        },
        'node_modules/@capacitor/android': { version: '8.6.3' },
        'node_modules/@capacitor/core': { version: '8.6.3' },
        'node_modules/@capacitor/ios': { version: '8.6.3' },
        'node_modules/@capacitor/cli': {
          version: '8.6.3',
          dependencies: {
            'ios-bridge': '^1.0.0',
            'local-ios-helper': 'file:packages/local-ios-helper',
            'cordova-android': '^13.0.0',
          },
          optionalDependencies: {
            fsevents: '~2.3.3',
          },
          peerDependencies: {
            '@types/node': '^22.12.0',
            'required-ios-peer': '^1.0.0',
          },
          peerDependenciesMeta: {
            '@types/node': { optional: true },
          },
        },
        'node_modules/fsevents': { version: '2.3.3', optional: true },
        'node_modules/required-ios-peer': { version: '1.0.0' },
        'node_modules/@types/node': { version: '26.6.11' },
        'node_modules/cordova-android': { version: '13.0.0' },
        'node_modules/local-ios-helper': {
          resolved: './packages/local-ios-helper',
          link: true,
        },
        'packages/local-ios-helper': {
          version: '0.1.0',
          dependencies: {
            'linked-ios-leaf': '^1.0.0',
          },
        },
        'node_modules/linked-ios-leaf': { version: '1.0.0' },
        'node_modules/ios-bridge': {
          version: '1.0.0',
        },
        // Nested node_modules entry discovered via prefix scan whose own transitive dependency must be enqueued by do...while BFS
        'node_modules/ios-bridge/node_modules/nested-helper': {
          version: '2.0.0',
          dependencies: {
            'deep-nested-leaf': '^3.0.0',
          },
        },
        'node_modules/deep-nested-leaf': { version: '3.0.0' },
        'node_modules/svelte': { version: '5.59.2' },
      },
    };

    const baseRaw = JSON.stringify(richLock);

    for (const trackedKey of [
      'node_modules/fsevents',
      'node_modules/required-ios-peer',
      'node_modules/linked-ios-leaf',
      'node_modules/ios-bridge/node_modules/nested-helper',
      'node_modules/deep-nested-leaf',
    ]) {
      const next = structuredClone(richLock);
      next.packages[trackedKey].version = '9.9.9';
      expect(
        compareManifestIosSnapshots(baseRaw, JSON.stringify(next), 'package-lock.json').changed,
        `expected ${trackedKey} mutation to trigger iOS change`,
      ).toBe(true);
    }

    const ignored = structuredClone(richLock);
    ignored.packages['node_modules/@types/node'].version = '26.6.99';
    ignored.packages['node_modules/cordova-android'].version = '13.1.0';
    ignored.packages['node_modules/@capacitor/android'].version = '8.6.99';
    ignored.packages['node_modules/svelte'].version = '5.60.0';
    expect(
      compareManifestIosSnapshots(baseRaw, JSON.stringify(ignored), 'package-lock.json').changed,
    ).toBe(false);
  });

  it('tracks all 114+ transitive iOS packages in repository package-lock.json while ignoring web/Android packages', async () => {
    const [rawLock, packageSwiftContent] = await Promise.all([
      readFile(join(projectRoot, 'package-lock.json'), 'utf8'),
      readFile(join(projectRoot, 'ios', 'App', 'CapApp-SPM', 'Package.swift'), 'utf8'),
    ]);
    const parsedLock = JSON.parse(rawLock);
    const snapshot = extractPackageLockIosSnapshot(parsedLock, { packageSwiftContent });
    const trackedKeys = Object.keys(snapshot.resolvedPackages);
    const uniquePackageNames = new Set(
      trackedKeys.map((key) => key.replace(/^.*node_modules\//, '')),
    );

    expect(uniquePackageNames.size).toBeGreaterThanOrEqual(114);
    expect(trackedKeys).toContain('node_modules/tar');
    expect(trackedKeys).toContain('node_modules/jeep-sqlite');
    expect(trackedKeys).toContain('node_modules/plist');
    expect(trackedKeys).toContain('node_modules/native-run');
    expect(trackedKeys).not.toContain('node_modules/@capacitor/android');
    expect(trackedKeys).not.toContain('node_modules/svelte');
    expect(trackedKeys).not.toContain('node_modules/vite');
    expect(trackedKeys).not.toContain('node_modules/eslint');

    for (const key of ['node_modules/tar', 'node_modules/plist', 'node_modules/jeep-sqlite']) {
      const mutated = structuredClone(parsedLock);
      mutated.packages[key].integrity = 'sha512-updated-integrity';
      expect(
        compareManifestIosSnapshots(rawLock, JSON.stringify(mutated), 'package-lock.json', {
          basePackageSwift: packageSwiftContent,
          headPackageSwift: packageSwiftContent,
        }).changed,
      ).toBe(true);
    }

    const webAndroidOnly = structuredClone(parsedLock);
    webAndroidOnly.packages['node_modules/@capacitor/android'].version = '8.6.99';
    webAndroidOnly.packages['node_modules/svelte'].version = '5.99.0';
    webAndroidOnly.packages['node_modules/vite'].version = '8.99.0';
    expect(
      compareManifestIosSnapshots(rawLock, JSON.stringify(webAndroidOnly), 'package-lock.json', {
        basePackageSwift: packageSwiftContent,
        headPackageSwift: packageSwiftContent,
      }).changed,
    ).toBe(false);
  });

  it('extracts iOS lockfile snapshots from packages while excluding @capacitor/android and ignoring legacy dependencies', () => {
    const snapshot = extractPackageLockIosSnapshot({
      name: 'turnleaf',
      version: '0.4.1',
      lockfileVersion: 3,
      packages: {
        '': {
          version: '0.4.1',
          dependencies: {
            '@capacitor/core': '^8.6.3',
            svelte: '^5.59.2',
          },
          devDependencies: {
            '@capacitor/android': '^8.6.3',
            '@capacitor/ios': '^8.6.3',
            eslint: '^10.16.0',
          },
          optionalDependencies: {
            '@capacitor-community/sqlite': '^8.1.1',
          },
          peerDependencies: {
            '@capacitor/app': '^8.1.2',
          },
        },
        'node_modules/@capacitor/android': {
          version: '8.6.3',
          resolved: 'https://registry.npmjs.org/@capacitor/android/-/android-8.6.3.tgz',
          integrity: 'sha512-android',
        },
        'node_modules/@capacitor/core': {
          version: '8.6.3',
          resolved: 'https://registry.npmjs.org/@capacitor/core/-/core-8.6.3.tgz',
          integrity: 'sha512-core',
        },
        'node_modules/@capacitor/ios': {
          version: '8.6.3',
          link: true,
        },
        'node_modules/@capacitor-community/sqlite/node_modules/@capacitor/core': {
          version: '8.6.2',
        },
        'node_modules/svelte': {
          version: '5.59.2',
        },
      },
      dependencies: {
        '@capacitor/status-bar': {
          version: '8.0.4',
          resolved: 'https://registry.npmjs.org/@capacitor/status-bar/-/status-bar-8.0.4.tgz',
          integrity: 'sha512-legacy',
        },
      },
    });

    expect(snapshot).toEqual({
      version: '0.4.1',
      rootPackages: {
        'dependencies:@capacitor/core': '^8.6.3',
        'devDependencies:@capacitor/ios': '^8.6.3',
        'optionalDependencies:@capacitor-community/sqlite': '^8.1.1',
        'peerDependencies:@capacitor/app': '^8.1.2',
      },
      resolvedPackages: {
        'node_modules/@capacitor-community/sqlite/node_modules/@capacitor/core': {
          version: '8.6.2',
          resolved: null,
          integrity: null,
          link: false,
        },
        'node_modules/@capacitor/core': {
          version: '8.6.3',
          resolved: 'https://registry.npmjs.org/@capacitor/core/-/core-8.6.3.tgz',
          integrity: 'sha512-core',
          link: false,
        },
        'node_modules/@capacitor/ios': {
          version: '8.6.3',
          resolved: null,
          integrity: null,
          link: true,
        },
      },
    });

    expect(() =>
      extractPackageLockIosSnapshot({
        lockfileVersion: 1,
        dependencies: {
          '@capacitor/ios': {
            version: '8.6.3',
            dependencies: {
              '@capacitor/core': { version: '8.6.3' },
            },
          },
        },
      }),
    ).toThrow('Expected a modern package-lock.json packages map.');

    const legacyLock = JSON.stringify({
      lockfileVersion: 1,
      dependencies: { '@capacitor/ios': { version: '8.6.3' } },
    });
    expect(compareManifestIosSnapshots(legacyLock, legacyLock, 'package-lock.json').changed).toBe(
      true,
    );

    expect(() => extractPackageLockIosSnapshot(null)).toThrow(
      'Expected package-lock.json root to be a JSON object.',
    );
    expect(() => extractPackageLockIosSnapshot('invalid')).toThrow(
      'Expected package-lock.json root to be a JSON object.',
    );
    expect(() => extractPackageLockIosSnapshot([])).toThrow(
      'Expected package-lock.json root to be a JSON object.',
    );
  });

  it('ignores redundant package-lock.json root versions when package.json is present while preserving fallback and fail-closed checks', () => {
    const makeLock = (version) => ({
      name: 'turnleaf',
      version,
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'turnleaf',
          version,
          dependencies: {
            '@capacitor/core': '^8.6.3',
          },
          devDependencies: {
            '@capacitor/ios': '^8.6.3',
          },
        },
        'node_modules/@capacitor/core': {
          version: '8.6.3',
          resolved: 'https://registry.npmjs.org/@capacitor/core/-/core-8.6.3.tgz',
          integrity: 'sha512-core',
        },
        'node_modules/@capacitor/ios': {
          version: '8.6.3',
          resolved: 'https://registry.npmjs.org/@capacitor/ios/-/ios-8.6.3.tgz',
          integrity: 'sha512-ios',
        },
      },
    });

    const skewedLockRaw = JSON.stringify(makeLock('0.4.0'));
    const normalizedLockRaw = JSON.stringify(makeLock('0.4.1'));
    const pkg041Obj = {
      name: 'turnleaf',
      version: '0.4.1',
      dependencies: { '@capacitor/core': '^8.6.3' },
      devDependencies: { '@capacitor/ios': '^8.6.3' },
    };
    const pkg040Raw = JSON.stringify({ ...pkg041Obj, version: '0.4.0' });
    const pkg041Raw = JSON.stringify(pkg041Obj);

    expect(
      extractPackageLockIosSnapshot(makeLock('0.4.1'), { packageJson: pkg041Obj }).version,
    ).toBe(null);
    expect(extractPackageLockIosSnapshot(makeLock('0.4.1')).version).toBe('0.4.1');

    // When packageJson is provided, normalizing skewed package-lock.json version is not an iOS change
    expect(
      compareManifestIosSnapshots(skewedLockRaw, normalizedLockRaw, 'package-lock.json', {
        basePackageJson: pkg041Obj,
        headPackageJson: pkg041Obj,
      }),
    ).toEqual({
      changed: false,
      reason: 'no Capacitor or iOS version changes in package-lock.json',
    });

    // Standalone compareManifestIosSnapshots without packageJson keeps fallback tracking of packageLock.version
    expect(
      compareManifestIosSnapshots(skewedLockRaw, normalizedLockRaw, 'package-lock.json').changed,
    ).toBe(true);

    // evaluateChangedFiles on lockfile-only normalization (PR #363 / commit 40f5299d) returns iosChanged=false
    expect(
      evaluateChangedFiles(['package-lock.json'], {
        baseCommit: 'base',
        headCommit: 'head',
        readRevisionFile: (rev, path) => {
          if (path === 'package.json') return pkg041Raw;
          if (path === 'package-lock.json')
            return rev === 'base' ? skewedLockRaw : normalizedLockRaw;
          return '';
        },
      }),
    ).toEqual({
      iosChanged: false,
      reason: 'no iOS, Capacitor, script, or workflow changes across 1 changed file(s)',
    });

    // Real version bumps touching package.json + package-lock.json still trigger iosChanged=true via package.json
    expect(
      evaluateChangedFiles(['package.json', 'package-lock.json'], {
        baseCommit: 'base',
        headCommit: 'head',
        readRevisionFile: (rev, path) => {
          if (path === 'package.json') return rev === 'base' ? pkg040Raw : pkg041Raw;
          if (path === 'package-lock.json')
            return rev === 'base' ? skewedLockRaw : normalizedLockRaw;
          return '';
        },
      }),
    ).toEqual({
      iosChanged: true,
      reason: 'Capacitor or iOS manifest version changed in package.json',
    });

    // Fallback when package.json is absent at both endpoints tracks packageLock.version
    expect(
      evaluateChangedFiles(['package-lock.json'], {
        baseCommit: 'base',
        headCommit: 'head',
        readRevisionFile: (rev, path) => {
          if (path === 'package.json') return null;
          if (path === 'package-lock.json')
            return rev === 'base' ? skewedLockRaw : normalizedLockRaw;
          return '';
        },
      }).iosChanged,
    ).toBe(true);

    // Fail closed when package.json is missing at one endpoint or malformed
    expect(
      evaluateChangedFiles(['package-lock.json'], {
        baseCommit: 'base',
        headCommit: 'head',
        readRevisionFile: (rev, path) => {
          if (path === 'package.json') return rev === 'base' ? pkg041Raw : null;
          if (path === 'package-lock.json')
            return rev === 'base' ? skewedLockRaw : normalizedLockRaw;
          return '';
        },
      }),
    ).toEqual({
      iosChanged: true,
      reason: 'package.json missing at diff endpoint',
    });
    expect(
      evaluateChangedFiles(['package-lock.json'], {
        baseCommit: 'base',
        headCommit: 'head',
        readRevisionFile: (rev, path) => {
          if (path === 'package.json') return rev === 'base' ? pkg041Raw : '{invalid';
          if (path === 'package-lock.json')
            return rev === 'base' ? skewedLockRaw : normalizedLockRaw;
          return '';
        },
      }),
    ).toEqual({
      iosChanged: true,
      reason: 'unable to parse package.json JSON across diff',
    });
  });
});

describe('detectIosChanges git event, API push recovery, and diff integration', () => {
  it('defaults to true on workflow_dispatch, schedule, missing diff bases, and push API failures', async () => {
    const { repoDir, baseSha } = await initTempGitRepo();
    try {
      expect(
        await detectIosChanges({
          cwd: repoDir,
          env: { GITHUB_EVENT_NAME: 'workflow_dispatch' },
          allowFetch: false,
        }),
      ).toEqual({
        iosChanged: true,
        reason: 'workflow_dispatch event defaults to true',
      });

      expect(
        await detectIosChanges({
          cwd: repoDir,
          env: { GITHUB_EVENT_NAME: 'schedule' },
          allowFetch: false,
        }),
      ).toEqual({
        iosChanged: true,
        reason: 'schedule event defaults to true',
      });

      expect(
        (
          await detectIosChanges({
            cwd: repoDir,
            env: {
              GITHUB_EVENT_NAME: 'push',
              PUSH_BEFORE_SHA: '0000000000000000000000000000000000000000',
              HEAD_SHA: baseSha,
            },
            allowFetch: false,
          })
        ).iosChanged,
      ).toBe(true);

      expect(
        (
          await detectIosChanges({
            cwd: repoDir,
            env: {
              GITHUB_EVENT_NAME: 'pull_request',
              PULL_REQUEST_BASE_SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
              PULL_REQUEST_HEAD_SHA: baseSha,
            },
            allowFetch: false,
          })
        ).iosChanged,
      ).toBe(true);

      const fetchCallTimeouts = [];
      const hungFetchResult = await detectIosChanges({
        cwd: repoDir,
        env: {
          GITHUB_EVENT_NAME: 'pull_request',
          PULL_REQUEST_BASE_SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          PULL_REQUEST_HEAD_SHA: baseSha,
        },
        allowFetch: true,
        execFileSyncImpl: (command, args, options) => {
          if (args[0] === 'fetch') {
            fetchCallTimeouts.push(options?.timeout);
            const timeoutErr = new Error('spawnSync git ETIMEDOUT');
            timeoutErr.code = 'ETIMEDOUT';
            throw timeoutErr;
          }
          return execFileSync(command, args, options);
        },
      });
      expect(fetchCallTimeouts).toEqual([30_000]);
      expect(hungFetchResult.iosChanged).toBe(true);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('fails closed on push history HTTP errors, empty runs, malformed payloads, and API timeouts', async () => {
    const baseEnv = {
      GITHUB_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'sgerner/turnleaf',
      GITHUB_BRANCH: 'master',
      GITHUB_WORKFLOW_FILE: 'ci.yml',
      GITHUB_RUN_ID: '200',
    };

    const httpError = await fetchLastPassingPushSha({
      env: baseEnv,
      fetchImpl: vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    });
    expect(httpError).toEqual({
      ok: false,
      sha: null,
      reason: 'GitHub API push history lookup returned HTTP 503',
    });

    const emptyRuns = await fetchLastPassingPushSha({
      env: baseEnv,
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ workflow_runs: [] }),
      })),
    });
    expect(emptyRuns.ok).toBe(false);
    expect(emptyRuns.reason).toContain('no passing push workflow run found');

    const malformed = await fetchLastPassingPushSha({
      env: baseEnv,
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ unexpected: true }),
      })),
    });
    expect(malformed).toEqual({
      ok: false,
      sha: null,
      reason: 'GitHub API push history response missing workflow_runs array',
    });

    const hungFetch = await fetchLastPassingPushSha({
      env: baseEnv,
      apiTimeoutMs: 25,
      fetchImpl: vi.fn(
        (_url, options) =>
          new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => {
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          }),
      ),
    });
    expect(hungFetch).toEqual({
      ok: false,
      sha: null,
      reason: 'GitHub API push history lookup timed out after 25ms',
    });
  });

  it('returns false on web/Android-only PRs and ignores unrelated master iOS commits via merge-base', async () => {
    const { repoDir, baseSha } = await initTempGitRepo();
    const outputFile = join(repoDir, 'github-output.txt');
    try {
      // Advance master with an iOS change after the PR branched
      await writeRepoFile(repoDir, 'ios/App/App/Info.plist', '<plist><dict/></plist>\n');
      git(repoDir, ['add', 'ios/App/App/Info.plist']);
      git(repoDir, ['commit', '-m', 'ios commit on master']);
      const masterAdvancedSha = git(repoDir, ['rev-parse', 'HEAD']);

      // Create PR branch from original baseSha touching only web, Android, and svelte
      git(repoDir, ['checkout', '-b', 'fix/web-android', baseSha]);
      await writeRepoFile(repoDir, 'src/lib/app.ts', 'export const ready = false;\n');
      await writeRepoFile(repoDir, 'android/build.gradle', '// updated android\n');
      const pkg = JSON.parse(await readFile(join(repoDir, 'package.json'), 'utf8'));
      pkg.dependencies.svelte = '^5.60.0';
      await writeRepoFile(repoDir, 'package.json', JSON.stringify(pkg, null, 2));
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'web and android update']);
      const prHeadSha = git(repoDir, ['rev-parse', 'HEAD']);

      const prResult = await runCli({
        cwd: repoDir,
        argv: [],
        env: {
          GITHUB_EVENT_NAME: 'pull_request',
          PULL_REQUEST_BASE_SHA: masterAdvancedSha,
          PULL_REQUEST_HEAD_SHA: prHeadSha,
          GITHUB_OUTPUT: outputFile,
        },
        log: () => {},
      });

      expect(prResult.iosChanged).toBe(false);
      expect(await readFile(outputFile, 'utf8')).toBe('ios_changed=false\n');
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('recovers unrecovered iOS failures on subsequent web pushes while keeping healthy web pushes false', async () => {
    const { repoDir, baseSha } = await initTempGitRepo();
    try {
      // Commit 2: iOS script change whose CI push run failed (so baseSha remains last passing push)
      await writeRepoFile(repoDir, 'scripts/capacitor-open.mjs', '// updated launcher\n');
      git(repoDir, ['add', 'scripts/capacitor-open.mjs']);
      git(repoDir, ['commit', '-m', 'update capacitor-open']);
      const failedIosSha = git(repoDir, ['rev-parse', 'HEAD']);

      // Commit 3: Web-only push following the failed iOS push
      await writeRepoFile(repoDir, 'src/lib/app.ts', 'export const ready = false;\n');
      git(repoDir, ['add', 'src/lib/app.ts']);
      git(repoDir, ['commit', '-m', 'web tweak after failed ios push']);
      const webAfterFailedIosSha = git(repoDir, ['rev-parse', 'HEAD']);

      // Diffing against last passing push (baseSha) detects the unrecovered iOS change!
      const recoveredResult = await detectIosChanges({
        cwd: repoDir,
        env: {
          GITHUB_EVENT_NAME: 'push',
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          GITHUB_REF_NAME: 'master',
          GITHUB_WORKFLOW_FILE: 'ci.yml',
          GITHUB_RUN_ID: '301',
          PUSH_BEFORE_SHA: failedIosSha,
          HEAD_SHA: webAfterFailedIosSha,
        },
        fetchImpl: createPassingPushFetch(baseSha, { runId: 299 }),
        allowFetch: false,
      });
      expect(recoveredResult.iosChanged).toBe(true);
      expect(recoveredResult.reason).toContain('scripts/capacitor-open.mjs');

      // Once failedIosSha passes, a web-only push diffs from failedIosSha -> iosChanged=false
      const healthyWebResult = await detectIosChanges({
        cwd: repoDir,
        env: {
          GITHUB_EVENT_NAME: 'push',
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          GITHUB_REF_NAME: 'master',
          GITHUB_WORKFLOW_FILE: 'ci.yml',
          GITHUB_RUN_ID: '302',
          PUSH_BEFORE_SHA: failedIosSha,
          HEAD_SHA: webAfterFailedIosSha,
        },
        fetchImpl: createPassingPushFetch(failedIosSha, { runId: 300 }),
        allowFetch: false,
      });
      expect(healthyWebResult.iosChanged).toBe(false);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('returns true on pushes or PRs touching ios/, capacitor.config.ts, .nvmrc, or transitive Capacitor versions', async () => {
    const { repoDir, baseSha } = await initTempGitRepo();
    try {
      await writeRepoFile(repoDir, 'capacitor.config.ts', 'export default { appName: "Test" };\n');
      git(repoDir, ['add', 'capacitor.config.ts']);
      git(repoDir, ['commit', '-m', 'update capacitor config']);
      const configSha = git(repoDir, ['rev-parse', 'HEAD']);

      expect(
        (
          await detectIosChanges({
            cwd: repoDir,
            env: {
              GITHUB_EVENT_NAME: 'push',
              GITHUB_TOKEN: 'test-token',
              GITHUB_REPOSITORY: 'sgerner/turnleaf',
              GITHUB_REF_NAME: 'master',
              PUSH_BEFORE_SHA: baseSha,
              HEAD_SHA: configSha,
            },
            fetchImpl: createPassingPushFetch(baseSha),
            allowFetch: false,
          })
        ).iosChanged,
      ).toBe(true);

      const lock = JSON.parse(await readFile(join(repoDir, 'package-lock.json'), 'utf8'));
      lock.packages['node_modules/tar'].version = '8.0.5';
      await writeRepoFile(repoDir, 'package-lock.json', JSON.stringify(lock, null, 2));
      git(repoDir, ['add', 'package-lock.json']);
      git(repoDir, ['commit', '-m', 'bump transitive tar in lockfile']);
      const lockBumpSha = git(repoDir, ['rev-parse', 'HEAD']);

      expect(
        (
          await detectIosChanges({
            cwd: repoDir,
            env: {
              GITHUB_EVENT_NAME: 'push',
              GITHUB_TOKEN: 'test-token',
              GITHUB_REPOSITORY: 'sgerner/turnleaf',
              GITHUB_REF_NAME: 'master',
              PUSH_BEFORE_SHA: configSha,
              HEAD_SHA: lockBumpSha,
            },
            fetchImpl: createPassingPushFetch(configSha),
            allowFetch: false,
          })
        ).iosChanged,
      ).toBe(true);

      await writeRepoFile(repoDir, '.nvmrc', '22.14.0\n');
      git(repoDir, ['add', '.nvmrc']);
      git(repoDir, ['commit', '-m', 'pin exact node version']);
      const nvmrcSha = git(repoDir, ['rev-parse', 'HEAD']);

      expect(
        (
          await detectIosChanges({
            cwd: repoDir,
            argv: ['--base', lockBumpSha, '--head', nvmrcSha],
            allowFetch: false,
          })
        ).iosChanged,
      ).toBe(true);

      // Normalizing skewed package-lock.json root/packages[""] version without changing package.json stays false
      const skewedRepoLock = JSON.parse(await readFile(join(repoDir, 'package-lock.json'), 'utf8'));
      skewedRepoLock.version = '0.3.4';
      skewedRepoLock.packages[''].version = '0.3.4';
      await writeRepoFile(repoDir, 'package-lock.json', JSON.stringify(skewedRepoLock, null, 2));
      git(repoDir, ['add', 'package-lock.json']);
      git(repoDir, ['commit', '-m', 'seed skewed lockfile version']);
      const skewedSha = git(repoDir, ['rev-parse', 'HEAD']);

      skewedRepoLock.version = '0.3.5';
      skewedRepoLock.packages[''].version = '0.3.5';
      await writeRepoFile(repoDir, 'package-lock.json', JSON.stringify(skewedRepoLock, null, 2));
      git(repoDir, ['add', 'package-lock.json']);
      git(repoDir, ['commit', '-m', 'chore: sync package-lock version']);
      const normalizedSha = git(repoDir, ['rev-parse', 'HEAD']);

      expect(
        await detectIosChanges({
          cwd: repoDir,
          argv: ['--base', skewedSha, '--head', normalizedSha],
          allowFetch: false,
        }),
      ).toEqual({
        iosChanged: false,
        reason: 'no iOS, Capacitor, script, or workflow changes across 1 changed file(s)',
      });
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
