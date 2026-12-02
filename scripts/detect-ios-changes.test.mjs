import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyChangedPath,
  compareManifestIosSnapshots,
  detectIosChanges,
  evaluateChangedFiles,
  extractPackageLockIosSnapshot,
  isIosRelatedPackageName,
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
        },
      },
      null,
      2,
    ),
  );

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
  it('classifies iOS paths, Capacitor config, iOS scripts, and workflows accurately', () => {
    expect(classifyChangedPath('ios/App/App/AppDelegate.swift')).toContain('ios path');
    expect(classifyChangedPath('capacitor.config.ts')).toContain('Capacitor config');
    expect(classifyChangedPath('scripts/ios-sync.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/ios-simulator-build.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/detect-ios-changes.mjs')).toContain('iOS script');
    expect(classifyChangedPath('scripts/run-command.mjs')).toContain('iOS script');
    expect(classifyChangedPath('.github/workflows/ci.yml')).toContain('workflow');
    expect(classifyChangedPath('.github/workflows/codeql.yml')).toContain('workflow');

    expect(classifyChangedPath('src/lib/components/Library.svelte')).toBeNull();
    expect(classifyChangedPath('android/app/src/main/AndroidManifest.xml')).toBeNull();
    expect(classifyChangedPath('scripts/android-build.mjs')).toBeNull();
    expect(classifyChangedPath('README.md')).toBeNull();
  });

  it('recognizes Capacitor packages while excluding Android-only @capacitor/android', () => {
    expect(isIosRelatedPackageName('@capacitor/ios')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor/core')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor/cli')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor-community/sqlite')).toBe(true);
    expect(isIosRelatedPackageName('@aparajita/capacitor-secure-storage')).toBe(true);
    expect(isIosRelatedPackageName('@capacitor/android')).toBe(false);
    expect(isIosRelatedPackageName('svelte')).toBe(false);
  });

  it('distinguishes web/Android npm updates from Capacitor version changes', () => {
    const basePkg = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.58.0' },
      devDependencies: { '@capacitor/android': '^8.6.2', '@capacitor/ios': '^8.6.2' },
    });
    const svelteAndAndroidBump = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.59.2' },
      devDependencies: { '@capacitor/android': '^8.6.3', '@capacitor/ios': '^8.6.2' },
    });
    const capacitorIosBump = JSON.stringify({
      version: '0.3.5',
      dependencies: { '@capacitor/core': '^8.6.2', svelte: '^5.58.0' },
      devDependencies: { '@capacitor/android': '^8.6.2', '@capacitor/ios': '^8.6.3' },
    });

    expect(compareManifestIosSnapshots(basePkg, svelteAndAndroidBump, 'package.json').changed).toBe(
      false,
    );
    expect(compareManifestIosSnapshots(basePkg, capacitorIosBump, 'package.json').changed).toBe(
      true,
    );
    expect(compareManifestIosSnapshots('{invalid', capacitorIosBump, 'package.json').changed).toBe(
      true,
    );
  });

  it('evaluates lockfile-only resolved Capacitor updates as iOS changes', () => {
    const baseLock = JSON.stringify({
      version: '0.3.5',
      lockfileVersion: 3,
      packages: {
        '': { version: '0.3.5', devDependencies: { '@capacitor/ios': '^8.6.2' } },
        'node_modules/@capacitor/ios': { version: '8.6.2' },
      },
    });
    const updatedLock = JSON.stringify({
      version: '0.3.5',
      lockfileVersion: 3,
      packages: {
        '': { version: '0.3.5', devDependencies: { '@capacitor/ios': '^8.6.2' } },
        'node_modules/@capacitor/ios': { version: '8.6.3' },
      },
    });

    const result = evaluateChangedFiles(['package-lock.json'], {
      baseCommit: 'base',
      headCommit: 'head',
      readRevisionFile: (rev) => (rev === 'base' ? baseLock : updatedLock),
    });
    expect(result.iosChanged).toBe(true);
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
});

describe('detectIosChanges git event and diff integration', () => {
  it('defaults to true on workflow_dispatch, schedule, and missing diff bases', async () => {
    const { repoDir, baseSha } = await initTempGitRepo();
    try {
      expect(
        detectIosChanges({
          cwd: repoDir,
          env: { GITHUB_EVENT_NAME: 'workflow_dispatch' },
          allowFetch: false,
        }),
      ).toEqual({
        iosChanged: true,
        reason: 'workflow_dispatch event defaults to true',
      });

      expect(
        detectIosChanges({
          cwd: repoDir,
          env: { GITHUB_EVENT_NAME: 'schedule' },
          allowFetch: false,
        }),
      ).toEqual({
        iosChanged: true,
        reason: 'schedule event defaults to true',
      });

      expect(
        detectIosChanges({
          cwd: repoDir,
          env: {
            GITHUB_EVENT_NAME: 'push',
            PUSH_BEFORE_SHA: '0000000000000000000000000000000000000000',
            HEAD_SHA: baseSha,
          },
          allowFetch: false,
        }).iosChanged,
      ).toBe(true);

      expect(
        detectIosChanges({
          cwd: repoDir,
          env: {
            GITHUB_EVENT_NAME: 'pull_request',
            PULL_REQUEST_BASE_SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
            PULL_REQUEST_HEAD_SHA: baseSha,
          },
          allowFetch: false,
        }).iosChanged,
      ).toBe(true);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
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

      const prResult = runCli({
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

  it('returns true on pushes or PRs touching ios/, capacitor.config.ts, or Capacitor versions', async () => {
    const { repoDir, baseSha } = await initTempGitRepo();
    try {
      await writeRepoFile(repoDir, 'capacitor.config.ts', 'export default { appName: "Test" };\n');
      git(repoDir, ['add', 'capacitor.config.ts']);
      git(repoDir, ['commit', '-m', 'update capacitor config']);
      const configSha = git(repoDir, ['rev-parse', 'HEAD']);

      expect(
        detectIosChanges({
          cwd: repoDir,
          env: {
            GITHUB_EVENT_NAME: 'push',
            PUSH_BEFORE_SHA: baseSha,
            HEAD_SHA: configSha,
          },
          allowFetch: false,
        }).iosChanged,
      ).toBe(true);

      const lock = JSON.parse(await readFile(join(repoDir, 'package-lock.json'), 'utf8'));
      lock.packages['node_modules/@capacitor/core'].version = '8.6.3';
      await writeRepoFile(repoDir, 'package-lock.json', JSON.stringify(lock, null, 2));
      git(repoDir, ['add', 'package-lock.json']);
      git(repoDir, ['commit', '-m', 'bump @capacitor/core in lockfile']);
      const lockBumpSha = git(repoDir, ['rev-parse', 'HEAD']);

      expect(
        detectIosChanges({
          cwd: repoDir,
          env: {
            GITHUB_EVENT_NAME: 'push',
            PUSH_BEFORE_SHA: configSha,
            HEAD_SHA: lockBumpSha,
          },
          allowFetch: false,
        }).iosChanged,
      ).toBe(true);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
