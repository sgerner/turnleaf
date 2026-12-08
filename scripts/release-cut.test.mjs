import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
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
import { afterEach, describe, expect, it } from 'vitest';
import {
  bumpSemver,
  compareSemver,
  hasOnlyExpectedPreCommitChanges,
  inspectRemoteReleaseState,
  main,
  validateUnreleasedNotes,
} from './release-cut.mjs';
import { evaluateReleaseInputs } from './check-release-inputs.mjs';
import { extractReleaseNotes } from './release-notes.mjs';
import {
  shouldSkipReleaseNoteSubject,
  updateReleaseNotesForSubject,
} from './update-release-notes.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDir, '..');
const originalCwd = process.cwd();
const tempDirs = [];

function createTempDir(prefix = 'turnleaf-release-cut-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Turnleaf Test',
      GIT_AUTHOR_EMAIL: 'test@turnleaf.local',
      GIT_COMMITTER_NAME: 'Turnleaf Test',
      GIT_COMMITTER_EMAIL: 'test@turnleaf.local',
      ...extraEnv,
    },
  });
}

function setupReleaseRepoFixture({
  version = '0.4.0',
  hasShippingChanges = true,
  releaseNotes = [
    '# Release Notes',
    '',
    '## Unreleased',
    '',
    '- feat: add offline chapter bookmarks',
    '- chore: tidy CI cache keys',
    '',
    '## 0.4.0',
    '',
    '- feat: initial release notes entry',
    '',
  ].join('\n'),
} = {}) {
  const sandbox = createTempDir();
  const remoteDir = join(sandbox, 'origin.git');
  const seedDir = join(sandbox, 'seed');
  const worktree = join(sandbox, 'worktree');

  git(sandbox, ['init', '--bare', '--initial-branch=master', remoteDir]);
  git(sandbox, ['init', '--initial-branch=master', seedDir]);
  git(seedDir, ['config', 'user.name', 'Turnleaf Test']);
  git(seedDir, ['config', 'user.email', 'test@turnleaf.local']);

  mkdirSync(join(seedDir, '.githooks'), { recursive: true });
  mkdirSync(join(seedDir, 'scripts'), { recursive: true });
  mkdirSync(join(seedDir, 'ios', 'App', 'App.xcodeproj'), { recursive: true });
  mkdirSync(join(seedDir, 'ios', 'App', 'CapApp-SPM'), { recursive: true });
  mkdirSync(join(seedDir, 'src', 'nested'), { recursive: true });

  copyFileSync(
    join(projectRoot, '.githooks', 'post-commit'),
    join(seedDir, '.githooks', 'post-commit'),
  );
  chmodSync(join(seedDir, '.githooks', 'post-commit'), 0o755);

  for (const scriptName of [
    'run-command.mjs',
    'capacitor-plugins.mjs',
    'github-release.mjs',
    'check-release-inputs.mjs',
    'release-notes-source.mjs',
    'finalize-release-notes.mjs',
    'release-notes.mjs',
    'update-release-notes.mjs',
    'release-cut.mjs',
  ]) {
    copyFileSync(join(projectRoot, 'scripts', scriptName), join(seedDir, 'scripts', scriptName));
  }

  writeFileSync(
    join(seedDir, 'scripts', 'test-ios-sync.mjs'),
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const pkg = JSON.parse(readFileSync('package.json', 'utf8'));",
      "const pbxPath = 'ios/App/App.xcodeproj/project.pbxproj';",
      "const pbx = readFileSync(pbxPath, 'utf8').replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${pkg.version};`);",
      'writeFileSync(pbxPath, pbx);',
      "if (process.env.TEST_MUTATE_WORKTREE_DURING_IOS_SYNC === '1') {",
      "  writeFileSync('src/nested/placeholder.txt', 'concurrent-during-ios-sync\\n');",
      '}',
      "if (process.env.TEST_FAIL_IOS_SYNC === '1') {",
      "  console.error('Simulated ios:sync failure');",
      '  process.exit(1);',
      '}',
    ].join('\n'),
  );

  writeFileSync(
    join(seedDir, 'scripts', 'test-verify.mjs'),
    [
      "import { execFileSync } from 'node:child_process';",
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "if (process.env.TEST_MUTATE_TRACKED_DURING_VERIFY === '1') {",
      "  writeFileSync('src/nested/placeholder.txt', 'concurrent-tracked-edit\\n');",
      '}',
      "if (process.env.TEST_MUTATE_STAGED_DURING_VERIFY === '1') {",
      "  writeFileSync('src/nested/placeholder.txt', 'concurrent-staged-edit\\n');",
      "  execFileSync('git', ['add', 'src/nested/placeholder.txt']);",
      '}',
      "if (process.env.TEST_CREATE_UNTRACKED_DURING_VERIFY === '1') {",
      "  writeFileSync('src/nested/concurrent-untracked.txt', 'concurrent-untracked\\n');",
      '}',
      "if (process.env.TEST_ADVANCE_MASTER_DURING_VERIFY === '1') {",
      "  writeFileSync('src/nested/placeholder.txt', 'concurrent-master-commit\\n');",
      "  execFileSync('git', ['add', 'src/nested/placeholder.txt']);",
      "  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '--no-verify', '-m', 'fix: concurrent local master commit']);",
      '}',
      "if (process.env.TEST_MOVE_MASTER_REF_ONLY_DURING_VERIFY === '1') {",
      "  const parentSha = execFileSync('git', ['rev-parse', 'HEAD^'], { encoding: 'utf8' }).trim();",
      "  execFileSync('git', ['checkout', '--detach', 'HEAD'], { stdio: 'ignore' });",
      "  execFileSync('git', ['update-ref', 'refs/heads/master', parentSha]);",
      '}',
      "if (process.env.TEST_SWITCH_BRANCH_DURING_VERIFY === '1') {",
      "  execFileSync('git', ['checkout', '-b', 'feature/concurrent-during-verify'], { stdio: 'ignore' });",
      '}',
      "if (process.env.TEST_FAIL_VERIFY === '1') {",
      "  console.error('Simulated verify failure');",
      '  process.exit(1);',
      '}',
      'if (process.env.TEST_RACE_REMOTE_TAG) {',
      "  const head = execFileSync('git', ['rev-parse', 'HEAD~1'], { encoding: 'utf8' }).trim();",
      "  execFileSync('git', ['-C', process.env.TEST_REMOTE_DIR, 'update-ref', `refs/tags/${process.env.TEST_RACE_REMOTE_TAG}`, head]);",
      '}',
      "if (process.env.TEST_RACE_REMOTE_MASTER === '1') {",
      "  execFileSync('git', ['push', process.env.TEST_REMOTE_DIR, 'HEAD:refs/heads/other'], { stdio: 'ignore' });",
      '}',
      "const pkg = JSON.parse(readFileSync('package.json', 'utf8'));",
      "const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));",
      "if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {",
      "  console.error('package-lock.json version mismatch in verify');",
      '  process.exit(1);',
      '}',
    ].join('\n'),
  );

  writeFileSync(
    join(seedDir, 'scripts', 'test-ios-check.mjs'),
    [
      "import { execFileSync } from 'node:child_process';",
      "import { readFileSync } from 'node:fs';",
      "if (process.env.TURNLEAF_REUSE_WEB_BUILD !== 'true') {",
      "  console.error('Expected TURNLEAF_REUSE_WEB_BUILD=true for ios:check');",
      '  process.exit(1);',
      '}',
      "if (process.env.TEST_FAIL_IOS_CHECK === '1') {",
      "  console.error('Simulated ios:check failure');",
      '  process.exit(1);',
      '}',
      "const dirtyIos = execFileSync('git', ['status', '--porcelain', '--', 'ios'], { encoding: 'utf8' }).trim();",
      'if (dirtyIos) {',
      '  console.error(`Dirty ios tree: ${dirtyIos}`);',
      '  process.exit(1);',
      '}',
      "const pkg = JSON.parse(readFileSync('package.json', 'utf8'));",
      "const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));",
      "if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {",
      "  console.error('package-lock.json version mismatch in ios:check');",
      '  process.exit(1);',
      '}',
      "const pbx = readFileSync('ios/App/App.xcodeproj/project.pbxproj', 'utf8');",
      'if (!pbx.includes(`MARKETING_VERSION = ${pkg.version};`)) {',
      "  console.error('MARKETING_VERSION mismatch');",
      '  process.exit(1);',
      '}',
    ].join('\n'),
  );

  writeFileSync(join(seedDir, '.gitignore'), 'node_modules\n');
  writeFileSync(
    join(seedDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'turnleaf-release-fixture',
        private: true,
        version,
        type: 'module',
        scripts: {
          'release:cut': 'node scripts/release-cut.mjs',
          'release:finalize': 'node scripts/finalize-release-notes.mjs',
          'release:notes': 'node scripts/release-notes.mjs',
          'ios:sync': 'node scripts/test-ios-sync.mjs',
          verify: 'node scripts/test-verify.mjs',
          'ios:check': 'node scripts/test-ios-check.mjs',
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(seedDir, 'package-lock.json'),
    `${JSON.stringify(
      {
        name: 'turnleaf-release-fixture',
        version,
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': {
            name: 'turnleaf-release-fixture',
            version,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(seedDir, 'RELEASE_NOTES.md'),
    hasShippingChanges
      ? [
          '# Release Notes',
          '',
          '## Unreleased',
          '',
          `## ${version}`,
          '',
          '- feat: initial release notes entry',
          '',
        ].join('\n')
      : releaseNotes,
  );
  writeFileSync(
    join(seedDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj'),
    [
      '// !$*UTF8*$!',
      '{',
      `  MARKETING_VERSION = ${version};`,
      `  MARKETING_VERSION = ${version};`,
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(seedDir, 'ios', 'App', 'CapApp-SPM', 'Package.swift'),
    '// swift-tools-version: 5.9\n',
  );
  writeFileSync(
    join(seedDir, 'src', 'nested', 'placeholder.txt'),
    hasShippingChanges ? 'baseline\n' : 'fixture\n',
  );

  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-m', 'chore: seed fixture repo']);
  git(seedDir, ['tag', '-a', `v${version}`, '-m', `Release v${version}`]);
  if (hasShippingChanges) {
    writeFileSync(join(seedDir, 'RELEASE_NOTES.md'), releaseNotes);
    writeFileSync(join(seedDir, 'src', 'nested', 'placeholder.txt'), 'fixture\n');
    git(seedDir, ['add', 'RELEASE_NOTES.md', 'src/nested/placeholder.txt']);
    git(seedDir, ['commit', '-m', 'feat: seed shipping fixture changes']);
  }
  git(seedDir, ['remote', 'add', 'origin', remoteDir]);
  git(seedDir, ['push', '-u', 'origin', 'master', `refs/tags/v${version}`]);

  git(sandbox, ['clone', remoteDir, worktree]);
  git(worktree, ['config', 'user.name', 'Turnleaf Test']);
  git(worktree, ['config', 'user.email', 'test@turnleaf.local']);
  git(worktree, ['config', 'core.hooksPath', '.githooks']);
  symlinkSync(join(projectRoot, 'node_modules'), join(worktree, 'node_modules'), 'dir');

  return { sandbox, remoteDir, seedDir, worktree };
}

afterEach(() => {
  process.chdir(originalCwd);
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('bumpSemver and compareSemver', () => {
  it('increments patch, minor, major, and higher explicit versions cleanly', () => {
    expect(bumpSemver('0.3.5', 'patch')).toBe('0.3.6');
    expect(bumpSemver('0.3.5', 'minor')).toBe('0.4.0');
    expect(bumpSemver('0.3.5', 'major')).toBe('1.0.0');
    expect(bumpSemver('0.3.5', '0.5.2')).toBe('0.5.2');
    expect(compareSemver('0.5.0', '0.4.9')).toBe(1);
    expect(compareSemver('0.4.0', '0.4.0')).toBe(0);
    expect(compareSemver('0.3.9', '0.4.0')).toBe(-1);
  });

  it('rejects invalid versions, invalid bump tokens, equal versions, and SemVer downgrades', () => {
    expect(() => bumpSemver('0.3.5+284', 'minor')).toThrow(/Invalid SemVer/);
    expect(() => bumpSemver('0.3.5', 'nightly')).toThrow(/Invalid bump/);
    expect(() => bumpSemver('0.4.0', '0.4.0')).toThrow(/must be greater than current version/);
    expect(() => bumpSemver('0.4.0', '0.3.9')).toThrow(/must be greater than current version/);
    expect(() => bumpSemver('1.0.0', '0.9.9')).toThrow(/must be greater than current version/);
    expect(() => bumpSemver('0.4.2', '0.4.1')).toThrow(/must be greater than current version/);
  });

  it('recognizes only expected release-managed file modifications before commit', () => {
    expect(hasOnlyExpectedPreCommitChanges('')).toBe(true);
    expect(
      hasOnlyExpectedPreCommitChanges(
        ' M package.json\0 M package-lock.json\0 M RELEASE_NOTES.md\0M  ios/App/App.xcodeproj/project.pbxproj\0',
      ),
    ).toBe(true);
    expect(hasOnlyExpectedPreCommitChanges(' M src/App.svelte\0')).toBe(false);
    expect(hasOnlyExpectedPreCommitChanges('?? notes.txt\0')).toBe(false);
    expect(hasOnlyExpectedPreCommitChanges(' D package.json\0')).toBe(false);
    expect(hasOnlyExpectedPreCommitChanges(' D package-lock.json\0')).toBe(false);
    expect(hasOnlyExpectedPreCommitChanges('R  package.json\0pkg.json\0')).toBe(false);
  });

  it('classifies remote master and tag state conservatively after push failure', () => {
    const baseSha = '1'.repeat(40);
    const verifiedCommitSha = '2'.repeat(40);
    const createdTagObjectSha = '3'.repeat(40);
    const otherSha = '4'.repeat(40);

    const lsRemoteCalls = [];
    expect(
      inspectRemoteReleaseState({
        exec: (command, args) => {
          lsRemoteCalls.push([command, ...args]);
          return [
            `${verifiedCommitSha}\trefs/heads/master`,
            `${createdTagObjectSha}\trefs/tags/v0.5.0`,
            `${verifiedCommitSha}\trefs/tags/v0.5.0^{}`,
            '',
          ].join('\n');
        },
        tag: 'v0.5.0',
        baseHeadSha: baseSha,
        verifiedCommitSha,
        createdTagObjectSha,
      }),
    ).toEqual({
      status: 'published',
      remoteMasterSha: verifiedCommitSha,
      remoteTagObjectSha: createdTagObjectSha,
    });
    expect(lsRemoteCalls).toEqual([
      [
        'git',
        'ls-remote',
        'origin',
        'refs/heads/master',
        'refs/tags/v0.5.0',
        'refs/tags/v0.5.0^{}',
      ],
    ]);

    expect(
      inspectRemoteReleaseState({
        exec: () => `${baseSha}\trefs/heads/master\n`,
        tag: 'v0.5.0',
        baseHeadSha: baseSha,
        verifiedCommitSha,
        createdTagObjectSha,
      }),
    ).toEqual({
      status: 'not_published',
      remoteMasterSha: baseSha,
      remoteTagObjectSha: null,
    });

    expect(
      inspectRemoteReleaseState({
        exec: () => `${otherSha}\trefs/heads/master\n`,
        tag: 'v0.5.0',
        baseHeadSha: baseSha,
        verifiedCommitSha,
        createdTagObjectSha,
      }).status,
    ).toBe('indeterminate');

    expect(
      inspectRemoteReleaseState({
        exec: () => {
          throw new Error('fatal: unable to access origin');
        },
        tag: 'v0.5.0',
        baseHeadSha: baseSha,
        verifiedCommitSha,
        createdTagObjectSha,
      }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'fatal: unable to access origin',
    });

    for (const indeterminateOutput of [
      '',
      'malformed-line\n',
      `${'Z'.repeat(40)}\trefs/heads/master\n`,
      `${verifiedCommitSha}\trefs/heads/master\n`,
      `${baseSha}\trefs/heads/master\n${createdTagObjectSha}\trefs/tags/v0.5.0\n`,
      `${baseSha}\trefs/heads/master\n${verifiedCommitSha}\trefs/tags/v0.5.0\n`,
      `${verifiedCommitSha}\trefs/heads/master\n${verifiedCommitSha}\trefs/tags/v0.5.0\n`,
      `${verifiedCommitSha}\trefs/heads/master\n${createdTagObjectSha}\trefs/tags/v0.5.0\n${otherSha}\trefs/tags/v0.5.0^{}\n`,
      `${baseSha}\trefs/heads/master\n${otherSha}\trefs/tags/v0.5.0\n${verifiedCommitSha}\trefs/tags/v0.5.0^{}\n`,
    ]) {
      expect(
        inspectRemoteReleaseState({
          exec: () => indeterminateOutput,
          tag: 'v0.5.0',
          baseHeadSha: baseSha,
          verifiedCommitSha,
          createdTagObjectSha,
        }).status,
      ).toBe('indeterminate');
    }

    expect(
      inspectRemoteReleaseState({
        exec: () => `${verifiedCommitSha}\trefs/heads/master\n`,
        tag: 'v0.5.0',
        baseHeadSha: baseSha,
        verifiedCommitSha,
        createdTagObjectSha: verifiedCommitSha,
      }).status,
    ).toBe('indeterminate');
  });
});

describe('release notes hooks, extraction, and workflow guards', () => {
  it('skips Merge and chore(release): subjects in update-release-notes and post-commit', () => {
    expect(shouldSkipReleaseNoteSubject('')).toBe(true);
    expect(shouldSkipReleaseNoteSubject('Merge pull request #42 from feature')).toBe(true);
    expect(shouldSkipReleaseNoteSubject('chore(release): v0.4.0')).toBe(true);
    expect(shouldSkipReleaseNoteSubject('CHORE(release): v1.0.0')).toBe(true);
    expect(shouldSkipReleaseNoteSubject('feat: add German locale')).toBe(false);

    const { worktree } = setupReleaseRepoFixture();
    const beforeNotes = readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8');

    expect(updateReleaseNotesForSubject('chore(release): v0.5.0', { rootDir: worktree })).toBe(
      false,
    );
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toBe(beforeNotes);

    // Even a direct commit with chore(release): subject and active .githooks/post-commit must not amend RELEASE_NOTES.md
    writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'updated\n');
    git(worktree, ['add', 'src/nested/placeholder.txt']);
    git(worktree, ['commit', '--no-verify', '-m', 'chore(release): v0.5.0']);
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toBe(beforeNotes);

    // Normal commits with active .githooks/post-commit still append to ## Unreleased
    writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'feature change\n');
    git(worktree, ['add', 'src/nested/placeholder.txt']);
    git(worktree, ['commit', '-m', 'fix: preserve bookmark order']);
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toContain(
      '- fix: preserve bookmark order',
    );
  });

  it('validates release notes extraction and rejects missing or chore(release):-polluted sections', () => {
    const dir = createTempDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.5.0' }));
    writeFileSync(
      join(dir, 'RELEASE_NOTES.md'),
      ['# Release Notes', '', '## Unreleased', '', '## 0.5.0', '', '- feat: ship sync', ''].join(
        '\n',
      ),
    );

    expect(extractReleaseNotes({ rootDir: dir })).toBe('## 0.5.0\n\n- feat: ship sync\n');
    expect(() => extractReleaseNotes({ rootDir: dir, version: '0.6.0' })).toThrow(
      /Could not find release notes under ## 0\.6\.0/,
    );

    writeFileSync(
      join(dir, 'RELEASE_NOTES.md'),
      [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '## 0.5.0',
        '',
        '- feat: ship sync',
        '- chore(release): v0.5.0',
        '',
      ].join('\n'),
    );
    expect(() => extractReleaseNotes({ rootDir: dir })).toThrow(
      /must not contain chore\(release\): entries/,
    );
  });

  it('restricts release:finalize to workflow_dispatch and validates tag notes in android-release.yml', () => {
    const workflow = readFileSync(
      join(projectRoot, '.github', 'workflows', 'android-release.yml'),
      'utf8',
    );
    expect(workflow).toContain(
      "- name: Finalize release notes\n        if: steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.release_check.outputs.should_release == 'true' && github.event_name == 'workflow_dispatch'\n        run: npm run release:finalize",
    );
    expect(workflow).toContain(
      "- name: Validate release notes\n        if: steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.release_check.outputs.should_release == 'true'\n        run: npm run --silent release:notes > /dev/null",
    );

    const repoNotes = readFileSync(join(projectRoot, 'RELEASE_NOTES.md'), 'utf8');
    expect(repoNotes).not.toMatch(/^-\s+chore\(release\):/m);
  });
});

describe('release-cut main() integration with bare remote', { timeout: 90_000 }, () => {
  it('cuts a clean minor release from a subdirectory, leaves Unreleased empty, and pushes master + tag atomically', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const logs = [];

    process.chdir(join(worktree, 'src', 'nested'));
    const result = await main(['minor'], {
      root: worktree,
      stdio: 'pipe',
      log: (msg) => logs.push(msg),
    });

    const localHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const localTagObject = git(worktree, ['rev-parse', '--verify', 'refs/tags/v0.5.0']).trim();
    expect(result).toEqual({
      dryRun: false,
      previousVersion: '0.4.0',
      nextVersion: '0.5.0',
      tag: 'v0.5.0',
      commitSha: localHead,
      tagObjectSha: localTagObject,
    });
    expect(logs).toContain('Cut and pushed release v0.5.0.');

    const updatedPkg = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8'));
    expect(updatedPkg.version).toBe('0.5.0');
    const updatedLock = JSON.parse(readFileSync(join(worktree, 'package-lock.json'), 'utf8'));
    expect(updatedLock.version).toBe('0.5.0');
    expect(updatedLock.packages[''].version).toBe('0.5.0');

    const notes = readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8');
    expect(notes).toContain('## Unreleased\n\n## 0.5.0\n\n- feat: add offline chapter bookmarks');
    expect(notes).not.toContain('chore(release):');

    const extracted = extractReleaseNotes({ rootDir: worktree });
    expect(extracted).toContain('## 0.5.0');
    expect(extracted).not.toContain('chore(release):');

    const remoteMaster = git(remoteDir, ['rev-parse', 'refs/heads/master']).trim();
    const remoteTagObject = git(remoteDir, ['rev-parse', 'refs/tags/v0.5.0']).trim();
    const remoteTagCommit = git(remoteDir, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim();
    expect(remoteMaster).toBe(localHead);
    expect(remoteTagObject).toBe(localTagObject);
    expect(remoteTagCommit).toBe(localHead);
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');

    // Consecutive no-op cut fails immediately without modifying tracked files or refs
    await expect(main(['patch'], { root: worktree, stdio: 'pipe', log: () => {} })).rejects.toThrow(
      /feat: or fix: entries under ## Unreleased/,
    );
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(localHead);
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
  });

  it('cuts a clean patch release via CLI from a nested subdirectory when Unreleased has fix: notes', () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture({
      releaseNotes: [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '## 0.4.0',
        '',
        '- feat: initial release notes entry',
        '',
      ].join('\n'),
    });

    writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'patched\n');
    git(worktree, ['add', 'src/nested/placeholder.txt']);
    git(worktree, ['commit', '-m', 'fix: handle intermittent timeout']);
    git(worktree, ['push', 'origin', 'master']);

    const cliRun = spawnSync(process.execPath, ['../../scripts/release-cut.mjs', 'patch'], {
      cwd: join(worktree, 'src', 'nested'),
      encoding: 'utf8',
    });
    expect(cliRun.status).toBe(0);
    expect(cliRun.stdout).toContain('Cut and pushed release v0.4.1.');
    expect(git(remoteDir, ['rev-parse', 'refs/tags/v0.4.1^{commit}']).trim()).toBe(
      git(worktree, ['rev-parse', 'HEAD']).trim(),
    );
    const patchedLock = JSON.parse(readFileSync(join(worktree, 'package-lock.json'), 'utf8'));
    expect(patchedLock.version).toBe('0.4.1');
    expect(patchedLock.packages[''].version).toBe('0.4.1');
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).not.toContain(
      'chore(release):',
    );

    const failedCliRun = spawnSync(process.execPath, ['../../scripts/release-cut.mjs'], {
      cwd: join(worktree, 'src', 'nested'),
      encoding: 'utf8',
    });
    expect(failedCliRun.status).toBe(1);
    expect(failedCliRun.stderr).toContain('Usage: npm run release:cut');
  });

  it('runs read-only preflights during --dry-run and rejects invalid state before exiting', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const initialPkg = readFileSync(join(worktree, 'package.json'), 'utf8');
    const initialLock = readFileSync(join(worktree, 'package-lock.json'), 'utf8');
    const logs = [];

    process.chdir(join(worktree, 'src', 'nested'));
    const dryResult = await main(['minor', '--dry-run'], {
      root: worktree,
      stdio: 'pipe',
      log: (msg) => logs.push(msg),
    });

    expect(dryResult).toEqual({
      dryRun: true,
      previousVersion: '0.4.0',
      nextVersion: '0.5.0',
      tag: 'v0.5.0',
    });
    expect(logs).toEqual(['[dry-run] Would bump 0.4.0 -> 0.5.0 and tag v0.5.0']);
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(initialPkg);
    expect(readFileSync(join(worktree, 'package-lock.json'), 'utf8')).toBe(initialLock);
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');

    // --dry-run still enforces policy, version, lockfile structure, clean tree, and remote sync gates
    await expect(
      main(['patch', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Cannot cut a patch release when ## Unreleased contains feat: changes/);
    await expect(
      main(['0.4.1', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Cannot cut a patch release when ## Unreleased contains feat: changes/);
    await expect(
      main(['0.4.0', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/must be greater than current version/);
    await expect(main([], { root: worktree, stdio: 'pipe', log: () => {} })).rejects.toThrow(
      /Usage:/,
    );
    await expect(
      main(['minor', '--bogus'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Usage:/);

    rmSync(join(worktree, 'package-lock.json'));
    await expect(
      main(['minor', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Missing package-lock\.json/);
    writeFileSync(join(worktree, 'package-lock.json'), '{invalid');
    await expect(
      main(['minor', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Invalid JSON in package-lock\.json/);
    writeFileSync(
      join(worktree, 'package-lock.json'),
      JSON.stringify({ name: 'turnleaf', version: '0.4.0', lockfileVersion: 1 }),
    );
    await expect(
      main(['minor', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Expected package-lock\.json to contain a packages\[""\] root entry/);
    writeFileSync(join(worktree, 'package-lock.json'), initialLock);
  });

  it('rejects non-shipping notes, stray chore(release): bullets, dirty worktrees, and non-master branches without changing files', async () => {
    const { worktree } = setupReleaseRepoFixture({
      releaseNotes: [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '- chore(deps): bump vitest',
        '- refactor: simplify helper',
        '',
        '## 0.4.0',
        '',
        '- feat: initial release',
        '',
      ].join('\n'),
    });
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const snapshotPkg = readFileSync(join(worktree, 'package.json'), 'utf8');

    await expect(main(['patch'], { root: worktree, stdio: 'pipe', log: () => {} })).rejects.toThrow(
      /feat: or fix: entries under ## Unreleased/,
    );
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(snapshotPkg);
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);

    expect(() =>
      validateUnreleasedNotes({
        rootDir: worktree,
        currentVersion: '0.4.0',
        nextVersion: '0.5.0',
        bump: 'minor',
      }),
    ).toThrow(/feat: or fix:/);

    const notesDir = createTempDir();
    writeFileSync(
      join(notesDir, 'RELEASE_NOTES.md'),
      [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '- feat: add reader bookmark',
        '- chore(release): v0.4.0',
        '',
      ].join('\n'),
    );
    expect(() =>
      validateUnreleasedNotes({
        rootDir: notesDir,
        currentVersion: '0.4.0',
        nextVersion: '0.5.0',
        bump: 'minor',
      }),
    ).toThrow(/stray chore\(release\): entry/);

    writeFileSync(
      join(notesDir, 'RELEASE_NOTES.md'),
      '# Release Notes\n\n## 0.4.0\n\n- feat: init\n',
    );
    expect(() =>
      validateUnreleasedNotes({
        rootDir: notesDir,
        currentVersion: '0.4.0',
        nextVersion: '0.5.0',
        bump: 'minor',
      }),
    ).toThrow(/Could not find an Unreleased section/);

    // Dirty working tree check
    writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'uncommitted\n');
    await expect(
      main(['minor', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Working tree is not clean/);
    git(worktree, ['checkout', '--', 'src/nested/placeholder.txt']);

    // Non-master branch check
    git(worktree, ['checkout', '-b', 'feature/test-branch']);
    await expect(
      main(['minor', '--dry-run'], { root: worktree, stdio: 'pipe', log: () => {} }),
    ).rejects.toThrow(/Releases must be cut from master/);
  });

  it('rejects non-shipping master cuts in normal and --dry-run modes without mutating files, and allows --allow-non-shipping cuts', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture({
      hasShippingChanges: false,
      releaseNotes: [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '## 0.4.0',
        '',
        '- feat: initial release notes entry',
        '',
      ].join('\n'),
    });

    const baselineTagSha = git(worktree, ['rev-parse', 'refs/tags/v0.4.0^{commit}']).trim();

    // Commit iOS-only + docs changes with a user-facing fix(ios): bullet
    writeFileSync(
      join(worktree, 'ios', 'App', 'CapApp-SPM', 'Package.swift'),
      '// swift-tools-version: 5.9\n// iOS-only SwiftPM tweak\n',
    );
    writeFileSync(join(worktree, 'README.md'), '# Turnleaf\n\niOS Accessibility notes.\n');
    git(worktree, ['add', 'ios/App/CapApp-SPM/Package.swift', 'README.md']);
    git(worktree, ['commit', '-m', 'fix(ios): preserve VoiceOver focus order']);
    git(worktree, ['push', 'origin', 'master']);

    const nonShippingHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const initialPkg = readFileSync(join(worktree, 'package.json'), 'utf8');
    const initialNotes = readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8');

    // 1. --dry-run rejects non-shipping cut (even if ambient GITHUB_EVENT_NAME=workflow_dispatch is set)
    await expect(
      main(['patch', '--dry-run'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch' },
        log: () => {},
      }),
    ).rejects.toThrow(/without Android shipping changes.*--allow-non-shipping/);

    // 2. Normal mode and CLI reject non-shipping cut without mutating files, refs, or tags
    await expect(
      main(['patch'], {
        root: worktree,
        stdio: 'pipe',
        log: () => {},
      }),
    ).rejects.toThrow(/without Android shipping changes.*--allow-non-shipping/);

    const rejectedCli = spawnSync(process.execPath, ['scripts/release-cut.mjs', 'patch'], {
      cwd: worktree,
      encoding: 'utf8',
    });
    expect(rejectedCli.status).toBe(1);
    expect(rejectedCli.stderr).toContain('--allow-non-shipping');
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(initialPkg);
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toBe(initialNotes);
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(nonShippingHead);
    expect(git(worktree, ['tag', '-l', 'v0.4.1']).trim()).toBe('');
    expect(git(remoteDir, ['tag', '-l', 'v0.4.1']).trim()).toBe('');
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');

    // 3. --dry-run with --allow-non-shipping succeeds without mutating files
    const dryLogs = [];
    const dryAllowed = await main(['patch', '--dry-run', '--allow-non-shipping'], {
      root: worktree,
      stdio: 'pipe',
      log: (msg) => dryLogs.push(msg),
    });
    expect(dryAllowed).toEqual({
      dryRun: true,
      previousVersion: '0.4.0',
      nextVersion: '0.4.1',
      tag: 'v0.4.1',
    });
    expect(dryLogs).toEqual(['[dry-run] Would bump 0.4.0 -> 0.4.1 and tag v0.4.1']);
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(initialPkg);
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(nonShippingHead);

    // 4. Real cut with --allow-non-shipping publishes v0.4.1, and check-release-inputs reports shouldRelease=false on the pushed tag
    const cutResult = await main(['patch', '--allow-non-shipping'], {
      root: worktree,
      stdio: 'pipe',
      log: () => {},
    });
    expect(cutResult.tag).toBe('v0.4.1');
    expect(git(remoteDir, ['rev-parse', 'refs/tags/v0.4.1^{commit}']).trim()).toBe(
      cutResult.commitSha,
    );

    const ciTagCheck = await evaluateReleaseInputs({
      cwd: worktree,
      env: {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: 'v0.4.1',
        TESTED_REVISION: cutResult.commitSha,
      },
    });
    expect(ciTagCheck.shouldRelease).toBe(false);
    expect(ciTagCheck.baseRevision).toBe(baselineTagSha);
  });

  it('rejects diverged origin/master and pre-existing local or remote tags, and aborts atomically on race collisions', async () => {
    const { worktree, seedDir, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();

    // 1. Remote tag collision detected during preflight
    git(remoteDir, ['update-ref', 'refs/tags/v0.5.0', initialHead]);
    await expect(main(['minor'], { root: worktree, stdio: 'pipe', log: () => {} })).rejects.toThrow(
      /Tag v0\.5\.0 already exists on origin/,
    );
    git(remoteDir, ['update-ref', '-d', 'refs/tags/v0.5.0']);

    // 2. Local tag collision detected during preflight
    git(worktree, ['tag', 'v0.5.0']);
    await expect(main(['minor'], { root: worktree, stdio: 'pipe', log: () => {} })).rejects.toThrow(
      /Tag v0\.5\.0 already exists locally/,
    );
    git(worktree, ['tag', '-d', 'v0.5.0']);

    // 3. Concurrent remote tag race during verify -> git push --atomic rejects BOTH master and tag
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: {
          ...process.env,
          TEST_REMOTE_DIR: remoteDir,
          TEST_RACE_REMOTE_TAG: 'v0.5.0',
        },
        log: () => {},
      }),
    ).rejects.toThrow();
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(git(worktree, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    git(remoteDir, ['update-ref', '-d', 'refs/tags/v0.5.0']);

    // 4. origin/master advances ahead of local master -> git fetch catches divergence in preflight
    writeFileSync(join(seedDir, 'src', 'nested', 'placeholder.txt'), 'upstream commit\n');
    git(seedDir, ['add', 'src/nested/placeholder.txt']);
    git(seedDir, ['commit', '-m', 'fix: upstream hotfix']);
    git(seedDir, ['push', 'origin', 'master']);

    await expect(main(['minor'], { root: worktree, stdio: 'pipe', log: () => {} })).rejects.toThrow(
      /out of sync with origin\/master/,
    );
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
  });

  it('syncs missing remote clean SemVer tags when gh is offline and rejects conflicting local tags without overwriting them', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture({
      hasShippingChanges: false,
      releaseNotes: [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '- fix: update docs only',
        '',
        '## 0.4.0',
        '',
        '- feat: initial release notes entry',
        '',
      ].join('\n'),
    });

    const v040CommitSha = git(remoteDir, ['rev-parse', 'refs/tags/v0.4.0^{commit}']).trim();

    // Commit a non-shipping docs edit on master and push it to origin
    writeFileSync(join(worktree, 'README.md'), '# Turnleaf\n\nOffline tag sync test.\n');
    git(worktree, ['add', 'README.md']);
    git(worktree, ['commit', '-m', 'docs: offline tag sync test']);
    git(worktree, ['push', 'origin', 'master']);
    const headSha = git(worktree, ['rev-parse', 'HEAD']).trim();

    // Add a snapshot tag on origin to confirm sync skips non-clean tags
    git(remoteDir, ['update-ref', 'refs/tags/v0.4.0+999', headSha]);

    // Simulate offline gh for evaluateReleaseInputs
    const offlineGhSpawn = (command, args, options) => {
      if (command === 'gh') {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from('offline: gh unavailable\n', 'utf8'));
          child.emit('close', 1, null);
        });
        return child;
      }
      return spawn(command, args, options);
    };

    // 1. Delete local v0.4.0 tag -> release-cut syncs missing clean v0.4.0 from origin (skipping v0.4.0+999) and blocks non-shipping cut
    git(worktree, ['tag', '-d', 'v0.4.0']);
    expect(git(worktree, ['tag', '-l', 'v0.4.0']).trim()).toBe('');

    await expect(
      main(['patch', '--dry-run'], {
        root: worktree,
        stdio: 'pipe',
        spawnImpl: offlineGhSpawn,
        log: () => {},
      }),
    ).rejects.toThrow(/without Android shipping changes.*--allow-non-shipping/);

    expect(git(worktree, ['rev-parse', 'refs/tags/v0.4.0^{commit}']).trim()).toBe(v040CommitSha);
    expect(git(worktree, ['tag', '-l', 'v0.4.0+999']).trim()).toBe('');

    // 2. Local lightweight tag pointing to the SAME peeled commit SHA as annotated remote tag -> accepted without overwriting
    git(worktree, ['tag', '-d', 'v0.4.0']);
    git(worktree, ['tag', 'v0.4.0', v040CommitSha]);
    expect(git(worktree, ['cat-file', '-t', 'refs/tags/v0.4.0']).trim()).toBe('commit');

    const drySamePeeled = await main(['patch', '--dry-run', '--allow-non-shipping'], {
      root: worktree,
      stdio: 'pipe',
      spawnImpl: offlineGhSpawn,
      log: () => {},
    });
    expect(drySamePeeled.tag).toBe('v0.4.1');
    expect(git(worktree, ['cat-file', '-t', 'refs/tags/v0.4.0']).trim()).toBe('commit');

    // 3. Conflicting local v0.4.0 tag pointing to a different commit -> rejected without overwriting local tag
    git(worktree, ['tag', '-f', 'v0.4.0', headSha]);
    expect(git(worktree, ['rev-parse', 'refs/tags/v0.4.0^{commit}']).trim()).toBe(headSha);

    await expect(
      main(['patch', '--dry-run', '--allow-non-shipping'], {
        root: worktree,
        stdio: 'pipe',
        spawnImpl: offlineGhSpawn,
        log: () => {},
      }),
    ).rejects.toThrow(/Local tag v0\.4\.0 .* conflicts with origin/);

    expect(git(worktree, ['rev-parse', 'refs/tags/v0.4.0^{commit}']).trim()).toBe(headSha);
  });

  it('resets HEAD without tagging or pushing when verify or ios:check fails during a subdirectory run', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const initialPkg = readFileSync(join(worktree, 'package.json'), 'utf8');
    const initialLock = readFileSync(join(worktree, 'package-lock.json'), 'utf8');
    const initialNotes = readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8');

    process.chdir(join(worktree, 'src', 'nested'));

    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_FAIL_VERIFY: '1' },
        log: () => {},
      }),
    ).rejects.toThrow();

    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    expect(git(worktree, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(initialPkg);
    expect(readFileSync(join(worktree, 'package-lock.json'), 'utf8')).toBe(initialLock);
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toBe(initialNotes);

    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_FAIL_IOS_CHECK: '1' },
        log: () => {},
      }),
    ).rejects.toThrow();

    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    expect(git(worktree, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(initialPkg);
    expect(readFileSync(join(worktree, 'package-lock.json'), 'utf8')).toBe(initialLock);
    expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toBe(initialNotes);
  });

  it('retains the exact commit-tree and mktag object SHAs through verify, ios:check, tag, and atomic push', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const recordedGitCalls = [];

    const cutResult = await main(['minor'], {
      root: worktree,
      stdio: 'pipe',
      execFileSyncImpl: (command, args, options) => {
        if (command === 'git') {
          recordedGitCalls.push({ args, input: options?.input });
        }
        return execFileSync(command, args, options);
      },
      log: () => {},
    });

    const releaseCommitSha = git(worktree, ['rev-parse', 'HEAD']).trim();
    const tagObjectSha = git(worktree, ['rev-parse', '--verify', 'refs/tags/v0.5.0']).trim();
    expect(cutResult.commitSha).toBe(releaseCommitSha);
    expect(cutResult.tagObjectSha).toBe(tagObjectSha);
    expect(tagObjectSha).not.toBe(releaseCommitSha);

    const commitTreeCall = recordedGitCalls.find(({ args }) => args[0] === 'commit-tree');
    expect(commitTreeCall?.args).toEqual([
      'commit-tree',
      expect.stringMatching(/^[0-9a-f]{40}$/),
      '-p',
      initialHead,
      '-m',
      'chore(release): v0.5.0',
    ]);

    const mktagCall = recordedGitCalls.find(({ args }) => args[0] === 'mktag');
    expect(mktagCall?.input).toContain(`object ${releaseCommitSha}\ntype commit\ntag v0.5.0\n`);

    const tagInstallCall = recordedGitCalls.find(
      ({ args, input }) =>
        args[0] === 'update-ref' && args[1] === '--stdin' && input?.includes('refs/tags/v0.5.0'),
    );
    expect(tagInstallCall?.input).toBe(
      `verify refs/heads/master ${releaseCommitSha}\nupdate refs/tags/v0.5.0 ${tagObjectSha} ${'0'.repeat(40)}\n`,
    );

    const pushCall = recordedGitCalls.find(({ args }) => args[0] === 'push');
    expect(pushCall?.args).toEqual([
      'push',
      '--atomic',
      `--force-with-lease=refs/heads/master:${initialHead}`,
      '--force-with-lease=refs/tags/v0.5.0:',
      'origin',
      `${releaseCommitSha}:refs/heads/master`,
      `${tagObjectSha}:refs/tags/v0.5.0`,
    ]);
    expect(
      recordedGitCalls.some(({ args }) => args[0] === 'reset' && args.includes('--hard')),
    ).toBe(false);
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(releaseCommitSha);
    expect(git(remoteDir, ['rev-parse', 'refs/tags/v0.5.0']).trim()).toBe(tagObjectSha);
    expect(git(remoteDir, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim()).toBe(
      releaseCommitSha,
    );

    // 1. If refs/tags/v0.6.0 is concurrently repointed to a different commit before push, release-cut aborts without pushing or deleting the external tag
    writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'next feature\n');
    git(worktree, ['add', 'src/nested/placeholder.txt']);
    git(worktree, ['commit', '-m', 'feat: add reading statistics']);
    git(worktree, ['push', 'origin', 'master']);
    const preSecondCutHead = git(worktree, ['rev-parse', 'HEAD']).trim();

    let pushAttemptedOnMismatch = false;
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        execFileSyncImpl: (command, args, options) => {
          if (command === 'git' && args[0] === 'push') {
            pushAttemptedOnMismatch = true;
          }
          const output = execFileSync(command, args, options);
          if (
            command === 'git' &&
            args[0] === 'update-ref' &&
            args[1] === '--stdin' &&
            options?.input?.includes('refs/tags/v0.6.0')
          ) {
            git(worktree, ['tag', '-f', 'v0.6.0', initialHead]);
          }
          return output;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Tag v0\.6\.0 drifted before push/);

    expect(pushAttemptedOnMismatch).toBe(false);
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(preSecondCutHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.6.0']).trim()).toBe('');
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(preSecondCutHead);
    expect(git(worktree, ['rev-parse', 'refs/tags/v0.6.0^{commit}']).trim()).toBe(initialHead);
    git(worktree, ['tag', '-d', 'v0.6.0']);

    // 2. Even if refs/tags/v0.6.0 is replaced with a lightweight tag pointing to the SAME verified commit, release-cut rejects the drifted tag object and preserves the external tag
    let verifiedCandidateSha = null;
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        execFileSyncImpl: (command, args, options) => {
          const output = execFileSync(command, args, options);
          if (command === 'git' && args[0] === 'commit-tree') {
            verifiedCandidateSha = output.trim();
          }
          if (
            command === 'git' &&
            args[0] === 'update-ref' &&
            args[1] === '--stdin' &&
            options?.input?.includes('refs/tags/v0.6.0')
          ) {
            git(worktree, ['tag', '-f', 'v0.6.0', verifiedCandidateSha]);
          }
          return output;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Tag v0\.6\.0 drifted before push \(expected tag object .* found commit /);

    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(preSecondCutHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.6.0']).trim()).toBe('');
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(preSecondCutHead);
    expect(git(worktree, ['cat-file', '-t', 'refs/tags/v0.6.0']).trim()).toBe('commit');
    expect(git(worktree, ['rev-parse', 'refs/tags/v0.6.0']).trim()).toBe(verifiedCandidateSha);
    git(worktree, ['tag', '-d', 'v0.6.0']);

    // 3. Remote origin/master rewound after fetch -> push fails and local release state is preserved as indeterminate
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        execFileSyncImpl: (command, args, options) => {
          if (command === 'git' && args[0] === 'push') {
            git(remoteDir, ['update-ref', 'refs/heads/master', initialHead]);
          }
          return execFileSync(command, args, options);
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Remote release state is indeterminate/);
    const preservedReleaseSha = git(worktree, ['rev-parse', 'HEAD']).trim();
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.6.0']).trim()).toBe('');
    expect(preservedReleaseSha).not.toBe(preSecondCutHead);
    expect(git(worktree, ['rev-parse', 'refs/heads/master']).trim()).toBe(preservedReleaseSha);
    expect(git(worktree, ['cat-file', '-t', 'refs/tags/v0.6.0']).trim()).toBe('tag');
    expect(git(worktree, ['rev-parse', 'refs/tags/v0.6.0^{commit}']).trim()).toBe(
      preservedReleaseSha,
    );
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
  });

  it('re-checks branch, cleanliness, and master SHA after git fetch before dry-run or file mutations', async () => {
    const { worktree } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
    const initialPkg = readFileSync(join(worktree, 'package.json'), 'utf8');

    // 1. Worktree dirtied concurrently during git fetch
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        execFileSyncImpl: (command, args, options) => {
          const output = execFileSync(command, args, options);
          if (command === 'git' && args[0] === 'fetch') {
            writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'dirty-in-fetch\n');
          }
          return output;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Working tree is not clean/);

    expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
      'dirty-in-fetch\n',
    );
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(initialPkg);
    git(worktree, ['checkout', '--', 'src/nested/placeholder.txt']);

    // 2. Branch switched concurrently during git fetch (including --dry-run)
    await expect(
      main(['minor', '--dry-run'], {
        root: worktree,
        stdio: 'pipe',
        execFileSyncImpl: (command, args, options) => {
          const output = execFileSync(command, args, options);
          if (command === 'git' && args[0] === 'fetch') {
            git(worktree, ['checkout', '-b', 'feature/switched-during-fetch']);
          }
          return output;
        },
        log: () => {},
      }),
    ).rejects.toThrow(
      /Releases must be cut from master \(current branch: feature\/switched-during-fetch\)/,
    );

    expect(git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(
      'feature/switched-during-fetch',
    );
    git(worktree, ['checkout', 'master']);
    git(worktree, ['branch', '-D', 'feature/switched-during-fetch']);
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);

    // 3. Local master commit added concurrently during git fetch
    await expect(
      main(['minor', '--dry-run'], {
        root: worktree,
        stdio: 'pipe',
        execFileSyncImpl: (command, args, options) => {
          const output = execFileSync(command, args, options);
          if (command === 'git' && args[0] === 'fetch') {
            writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'moved-in-fetch\n');
            git(worktree, ['add', 'src/nested/placeholder.txt']);
            git(worktree, [
              '-c',
              'core.hooksPath=/dev/null',
              'commit',
              '--no-verify',
              '-m',
              'fix: concurrent commit during fetch',
            ]);
          }
          return output;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Local master moved during preflight/);

    expect(git(worktree, ['log', '-1', '--format=%s', 'HEAD']).trim()).toBe(
      'fix: concurrent commit during fetch',
    );
    git(worktree, ['reset', '--hard', initialHead]);
  });

  it('guards pre-commit rollback during release preparation (clean reset vs concurrent worktree edit)', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();

    // 1. Clean pre-commit failure (ios:sync fails with no concurrent edits) rolls back release-managed files cleanly
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_FAIL_IOS_SYNC: '1' },
        log: () => {},
      }),
    ).rejects.toThrow();
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');

    // 2. Pre-commit concurrent edit during ios:sync aborts before commit and preserves the concurrent edit
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_MUTATE_WORKTREE_DURING_IOS_SYNC: '1' },
        log: () => {},
      }),
    ).rejects.toThrow(
      /Unexpected working tree or index changes detected during release preparation.*Rollback skipped/,
    );
    expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
    expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
      'concurrent-during-ios-sync\n',
    );
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
  });

  it('aborts without publishing and guards rollback when worktree or index changes occur during verification', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();

    // 1. Unstaged tracked edit during passing verify -> aborts before tag/push and preserves the edit
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_MUTATE_TRACKED_DURING_VERIFY: '1' },
        log: () => {},
      }),
    ).rejects.toThrow(/Working tree changed during release verification.*Rollback skipped/);
    expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
      'concurrent-tracked-edit\n',
    );
    expect(git(worktree, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    git(worktree, ['reset', '--hard', initialHead]);

    // 2. Staged edit + failing verify -> skips git reset --hard and preserves the staged edit
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: {
          ...process.env,
          TEST_MUTATE_STAGED_DURING_VERIFY: '1',
          TEST_FAIL_VERIFY: '1',
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);
    expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
      'concurrent-staged-edit\n',
    );
    expect(git(worktree, ['status', '--porcelain'])).toContain('M  src/nested/placeholder.txt');
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    git(worktree, ['reset', '--hard', initialHead]);

    // 3. Untracked file created during verify -> aborts before tag/push and preserves untracked file
    const untrackedPath = join(worktree, 'src', 'nested', 'concurrent-untracked.txt');
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_CREATE_UNTRACKED_DURING_VERIFY: '1' },
        log: () => {},
      }),
    ).rejects.toThrow(/Working tree changed during release verification.*Rollback skipped/);
    expect(readFileSync(untrackedPath, 'utf8')).toBe('concurrent-untracked\n');
    expect(git(worktree, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
  });

  it('aborts without publishing and preserves local commits when local master advances during verification', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();

    // 1. Concurrent commit added to local master while verify passes -> neither pushed nor reset away
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_ADVANCE_MASTER_DURING_VERIFY: '1' },
        log: () => {},
      }),
    ).rejects.toThrow(/Local master moved during release verification.*Rollback skipped/);

    expect(git(worktree, ['log', '-1', '--format=%s', 'HEAD']).trim()).toBe(
      'fix: concurrent local master commit',
    );
    expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
      'concurrent-master-commit\n',
    );
    expect(git(worktree, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    git(worktree, ['reset', '--hard', initialHead]);

    // 2. Concurrent commit added to local master AND ios:check subsequently fails -> concurrent commit still preserved
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: {
          ...process.env,
          TEST_ADVANCE_MASTER_DURING_VERIFY: '1',
          TEST_FAIL_IOS_CHECK: '1',
        },
        log: () => {},
      }),
    ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

    expect(git(worktree, ['log', '-1', '--format=%s', 'HEAD']).trim()).toBe(
      'fix: concurrent local master commit',
    );
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
  });

  it('aborts without publishing and preserves branches when HEAD switches or detaches during verification', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture();
    const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();

    // 1. Branch switched during verification -> aborts and preserves branch
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_SWITCH_BRANCH_DURING_VERIFY: '1' },
        log: () => {},
      }),
    ).rejects.toThrow(
      /Branch changed during release verification \(current branch: feature\/concurrent-during-verify\).*Rollback skipped/,
    );
    expect(git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(
      'feature/concurrent-during-verify',
    );
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
    git(worktree, ['checkout', 'master']);
    git(worktree, ['branch', '-D', 'feature/concurrent-during-verify']);
    git(worktree, ['reset', '--hard', initialHead]);

    // 2. HEAD detached while refs/heads/master moved during verification -> aborts and skips reset
    await expect(
      main(['minor'], {
        root: worktree,
        stdio: 'pipe',
        env: { ...process.env, TEST_MOVE_MASTER_REF_ONLY_DURING_VERIFY: '1' },
        log: () => {},
      }),
    ).rejects.toThrow(
      /Branch changed during release verification \(current branch: detached HEAD\).*Rollback skipped/,
    );
    expect(git(worktree, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
  });

  it('protects rollback against concurrent ref or worktree/index changes injected AFTER the rollback state check without using git reset --hard', async () => {
    // 1. Concurrent master commit injected right AFTER rollback's initial git status check
    {
      const { worktree, remoteDir } = setupReleaseRepoFixture();
      const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      const gitCalls = [];
      let verifyFailed = false;
      let injectedAfterStateCheck = false;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_VERIFY: '1' },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'git') gitCalls.push(args);
            if (command === 'npm' && args[0] === 'run' && args[1] === 'verify') {
              try {
                return execFileSync(command, args, options);
              } catch (err) {
                verifyFailed = true;
                throw err;
              }
            }
            const output = execFileSync(command, args, options);
            if (
              verifyFailed &&
              !injectedAfterStateCheck &&
              command === 'git' &&
              args[0] === 'status' &&
              args[1] === '--porcelain=v1'
            ) {
              injectedAfterStateCheck = true;
              writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'raced-commit\n');
              git(worktree, ['add', 'src/nested/placeholder.txt']);
              git(worktree, [
                '-c',
                'core.hooksPath=/dev/null',
                'commit',
                '--no-verify',
                '-m',
                'fix: concurrent commit after rollback check',
              ]);
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(gitCalls.some((args) => args[0] === 'reset')).toBe(false);
      expect(git(worktree, ['log', '-1', '--format=%s', 'HEAD']).trim()).toBe(
        'fix: concurrent commit after rollback check',
      );
      expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
        'raced-commit\n',
      );
      expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
      expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    }

    // 2. Concurrent branch switch injected right AFTER rollback's read-tree (before update-ref)
    {
      const { worktree, remoteDir } = setupReleaseRepoFixture();
      const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      let injectedBranchSwitch = false;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_VERIFY: '1' },
          execFileSyncImpl: (command, args, options) => {
            const output = execFileSync(command, args, options);
            if (
              !injectedBranchSwitch &&
              command === 'git' &&
              args[0] === 'read-tree' &&
              args[1] === '-u' &&
              args[2] === '-m'
            ) {
              injectedBranchSwitch = true;
              git(worktree, ['checkout', '-b', 'feature/raced-branch']);
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(
        'feature/raced-branch',
      );
      expect(JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8')).version).toBe(
        '0.5.0',
      );
      expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
      expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
    }

    // 3. Concurrent unstaged edit to release-managed package.json right AFTER rollback's status check -> read-tree -u -m aborts atomically
    {
      const { worktree } = setupReleaseRepoFixture();
      let verifyFailed = false;
      let injectedManagedEdit = false;
      const customPkg = `${JSON.stringify({ name: 'concurrent-user-edit', version: '0.9.9' }, null, 2)}\n`;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_VERIFY: '1' },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'npm' && args[0] === 'run' && args[1] === 'verify') {
              try {
                return execFileSync(command, args, options);
              } catch (err) {
                verifyFailed = true;
                throw err;
              }
            }
            const output = execFileSync(command, args, options);
            if (
              verifyFailed &&
              !injectedManagedEdit &&
              command === 'git' &&
              args[0] === 'status' &&
              args[1] === '--porcelain=v1'
            ) {
              injectedManagedEdit = true;
              writeFileSync(join(worktree, 'package.json'), customPkg);
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(customPkg);
    }

    // 4. Concurrent staged + unstaged edits to non-release file right AFTER rollback's status check -> preserved untouched
    {
      const { worktree } = setupReleaseRepoFixture();
      let verifyFailed = false;
      let injectedWorktreeEdit = false;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_VERIFY: '1' },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'npm' && args[0] === 'run' && args[1] === 'verify') {
              try {
                return execFileSync(command, args, options);
              } catch (err) {
                verifyFailed = true;
                throw err;
              }
            }
            const output = execFileSync(command, args, options);
            if (
              verifyFailed &&
              !injectedWorktreeEdit &&
              command === 'git' &&
              args[0] === 'status' &&
              args[1] === '--porcelain=v1'
            ) {
              injectedWorktreeEdit = true;
              writeFileSync(
                join(worktree, 'src', 'nested', 'placeholder.txt'),
                'staged-after-check\n',
              );
              git(worktree, ['add', 'src/nested/placeholder.txt']);
              writeFileSync(
                join(worktree, 'src', 'nested', 'placeholder.txt'),
                'unstaged-on-top-after-check\n',
              );
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(readFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'utf8')).toBe(
        'unstaged-on-top-after-check\n',
      );
      expect(git(worktree, ['status', '--porcelain'])).toContain('MM src/nested/placeholder.txt');
      expect(JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8')).version).toBe(
        '0.5.0',
      );
    }

    // 5. Concurrent pre-commit edit to package.json right AFTER rollback's initial status check -> preserved untouched
    {
      const { worktree } = setupReleaseRepoFixture();
      let iosSyncFailed = false;
      let injectedPreCommitEdit = false;
      const customPkg = `${JSON.stringify({ name: 'precommit-raced-edit', version: '0.8.0' }, null, 2)}\n`;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_IOS_SYNC: '1' },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'npm' && args[0] === 'run' && args[1] === 'ios:sync') {
              try {
                return execFileSync(command, args, options);
              } catch (err) {
                iosSyncFailed = true;
                throw err;
              }
            }
            const output = execFileSync(command, args, options);
            if (
              iosSyncFailed &&
              !injectedPreCommitEdit &&
              command === 'git' &&
              args[0] === 'status' &&
              args[1] === '--porcelain=v1'
            ) {
              injectedPreCommitEdit = true;
              writeFileSync(join(worktree, 'package.json'), customPkg);
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe(customPkg);
    }

    // 5b. Concurrent pre-commit and post-commit edits to package-lock.json right AFTER rollback's status check -> preserved untouched
    {
      const { worktree } = setupReleaseRepoFixture();
      let iosSyncFailed = false;
      let injectedLockEdit = false;
      const customLock = `${JSON.stringify({ name: 'precommit-lock-edit', version: '0.8.0', lockfileVersion: 3, packages: { '': { version: '0.8.0' } } }, null, 2)}\n`;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_IOS_SYNC: '1' },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'npm' && args[0] === 'run' && args[1] === 'ios:sync') {
              try {
                return execFileSync(command, args, options);
              } catch (err) {
                iosSyncFailed = true;
                throw err;
              }
            }
            const output = execFileSync(command, args, options);
            if (
              iosSyncFailed &&
              !injectedLockEdit &&
              command === 'git' &&
              args[0] === 'status' &&
              args[1] === '--porcelain=v1'
            ) {
              injectedLockEdit = true;
              writeFileSync(join(worktree, 'package-lock.json'), customLock);
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(readFileSync(join(worktree, 'package-lock.json'), 'utf8')).toBe(customLock);
    }

    {
      const { worktree } = setupReleaseRepoFixture();
      let verifyFailed = false;
      let injectedPostCommitLockEdit = false;
      const customLock = `${JSON.stringify({ name: 'postcommit-lock-edit', version: '0.9.9', lockfileVersion: 3, packages: { '': { version: '0.9.9' } } }, null, 2)}\n`;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: { ...process.env, TEST_FAIL_VERIFY: '1' },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'npm' && args[0] === 'run' && args[1] === 'verify') {
              try {
                return execFileSync(command, args, options);
              } catch (err) {
                verifyFailed = true;
                throw err;
              }
            }
            const output = execFileSync(command, args, options);
            if (
              verifyFailed &&
              !injectedPostCommitLockEdit &&
              command === 'git' &&
              args[0] === 'status' &&
              args[1] === '--porcelain=v1'
            ) {
              injectedPostCommitLockEdit = true;
              writeFileSync(join(worktree, 'package-lock.json'), customLock);
            }
            return output;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/Rollback skipped to preserve concurrent local changes/);

      expect(readFileSync(join(worktree, 'package-lock.json'), 'utf8')).toBe(customLock);
    }

    // 6. Concurrent tag replacement right before tag rollback -> atomic update-ref -d CAS preserves the replacement tag
    {
      const { worktree, remoteDir } = setupReleaseRepoFixture();
      const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          env: {
            ...process.env,
            TEST_REMOTE_DIR: remoteDir,
            TEST_RACE_REMOTE_TAG: 'v0.5.0',
          },
          execFileSyncImpl: (command, args, options) => {
            if (command === 'git' && args[0] === 'update-ref' && args[1] === '-d') {
              git(worktree, ['tag', '-f', 'v0.5.0', initialHead]);
            }
            return execFileSync(command, args, options);
          },
          log: () => {},
        }),
      ).rejects.toThrow();

      expect(git(worktree, ['rev-parse', 'refs/tags/v0.5.0']).trim()).toBe(initialHead);
      expect(git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(initialHead);
      expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    }
  });

  it('preserves local release commit and tag when git push fails after origin accepts both refs or when remote state is unavailable or indeterminate', async () => {
    // 1. Fixture remote accepts both refs on disk via real git-receive-pack and then returns a transport error before report-status
    {
      const { sandbox, worktree, remoteDir } = setupReleaseRepoFixture();
      const dropAfterAcceptScript = join(sandbox, 'drop-after-accept-receive-pack.mjs');
      writeFileSync(
        dropAfterAcceptScript,
        [
          '#!/usr/bin/env node',
          "import { spawn } from 'node:child_process';",
          'const repoPath = process.argv[2];',
          "const child = spawn('git', ['receive-pack', repoPath], {",
          "  stdio: ['pipe', 'pipe', 'inherit'],",
          '});',
          'process.stdin.pipe(child.stdin);',
          'let forwardingAdvertisement = true;',
          'let pending = Buffer.alloc(0);',
          "child.stdout.on('data', (chunk) => {",
          '  if (!forwardingAdvertisement) return;',
          '  pending = Buffer.concat([pending, chunk]);',
          '  while (forwardingAdvertisement && pending.length >= 4) {',
          "    const hex = pending.subarray(0, 4).toString('ascii');",
          '    const pktLen = Number.parseInt(hex, 16);',
          '    if (!Number.isFinite(pktLen) || pktLen < 0) {',
          '      forwardingAdvertisement = false;',
          '      return;',
          '    }',
          '    if (pktLen === 0) {',
          '      process.stdout.write(pending.subarray(0, 4));',
          '      forwardingAdvertisement = false;',
          '      pending = Buffer.alloc(0);',
          '      return;',
          '    }',
          '    if (pktLen < 4) {',
          '      process.stdout.write(pending.subarray(0, 4));',
          '      pending = pending.subarray(4);',
          '      continue;',
          '    }',
          '    if (pending.length < pktLen) break;',
          '    process.stdout.write(pending.subarray(0, pktLen));',
          '    pending = pending.subarray(pktLen);',
          '  }',
          '});',
          "child.on('close', (code) => {",
          '  process.stderr.write(`fatal: simulated transport error after receive-pack (status ${code})\\n`);',
          '  process.exit(128);',
          '});',
        ].join('\n'),
      );
      chmodSync(dropAfterAcceptScript, 0o755);
      git(worktree, ['config', 'remote.origin.receivepack', dropAfterAcceptScript]);

      const postPushGitCalls = [];
      let sawPush = false;
      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          execFileSyncImpl: (command, args, options) => {
            if (command === 'git') {
              if (sawPush) postPushGitCalls.push(args);
              if (args[0] === 'push') sawPush = true;
            }
            return execFileSync(command, args, options);
          },
          log: () => {},
        }),
      ).rejects.toThrow(
        /Remote origin already accepted master .* and v0\.5\.0 .* preserved local release/,
      );

      expect(postPushGitCalls).toEqual([
        ['ls-remote', 'origin', 'refs/heads/master', 'refs/tags/v0.5.0', 'refs/tags/v0.5.0^{}'],
      ]);

      const localHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      const localMaster = git(worktree, ['rev-parse', 'refs/heads/master']).trim();
      const localTagObject = git(worktree, ['rev-parse', '--verify', 'refs/tags/v0.5.0']).trim();
      const localTagType = git(worktree, ['cat-file', '-t', localTagObject]).trim();
      const localTaggedCommit = git(worktree, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim();
      const remoteMaster = git(remoteDir, ['rev-parse', 'refs/heads/master']).trim();
      const remoteTagObject = git(remoteDir, ['rev-parse', 'refs/tags/v0.5.0']).trim();
      const remoteTaggedCommit = git(remoteDir, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim();

      expect(localHead).toBe(localMaster);
      expect(localTagType).toBe('tag');
      expect(localTaggedCommit).toBe(localHead);
      expect(remoteMaster).toBe(localHead);
      expect(remoteTagObject).toBe(localTagObject);
      expect(remoteTaggedCommit).toBe(localHead);
      expect(JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8')).version).toBe(
        '0.5.0',
      );
      expect(readFileSync(join(worktree, 'RELEASE_NOTES.md'), 'utf8')).toContain('## 0.5.0');
      expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    }

    // 2. Push fails AND remote state is unavailable (post-push ls-remote fails) -> preserves local release commit and tag
    {
      const { worktree, remoteDir } = setupReleaseRepoFixture();
      const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      let pushFailed = false;
      const recordedTimeouts = [];

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          execFileSyncImpl: (command, args, options) => {
            if (command === 'git' && args[0] === 'push') {
              recordedTimeouts.push(['push', options?.timeout]);
              pushFailed = true;
              const timeoutError = new Error('spawnSync git ETIMEDOUT');
              timeoutError.code = 'ETIMEDOUT';
              throw timeoutError;
            }
            if (pushFailed && command === 'git' && args[0] === 'ls-remote') {
              recordedTimeouts.push(['ls-remote', options?.timeout]);
              const lsTimeoutError = new Error('spawnSync git ls-remote ETIMEDOUT');
              lsTimeoutError.code = 'ETIMEDOUT';
              throw lsTimeoutError;
            }
            return execFileSync(command, args, options);
          },
          log: () => {},
        }),
      ).rejects.toThrow(
        /Remote release state is unavailable .* preserved local release commit and tag/,
      );

      expect(recordedTimeouts).toEqual([
        ['push', 120_000],
        ['ls-remote', 30_000],
      ]);

      const localHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      expect(localHead).not.toBe(initialHead);
      expect(git(worktree, ['rev-parse', 'refs/heads/master']).trim()).toBe(localHead);
      expect(git(worktree, ['cat-file', '-t', 'refs/tags/v0.5.0']).trim()).toBe('tag');
      expect(git(worktree, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim()).toBe(localHead);
      expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(initialHead);
      expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    }

    // 3. Push fails AND remote master has advanced independently without the release tag -> preserves local release commit and tag
    {
      const { worktree, remoteDir } = setupReleaseRepoFixture();
      const initialHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      let pushFailed = false;
      let remoteAdvanceSha = null;

      await expect(
        main(['minor'], {
          root: worktree,
          stdio: 'pipe',
          execFileSyncImpl: (command, args, options) => {
            if (command === 'git' && args[0] === 'push') {
              pushFailed = true;
              throw new Error('fatal: RPC failed; HTTP 502');
            }
            if (pushFailed && command === 'git' && args[0] === 'ls-remote') {
              const initialTree = git(worktree, ['rev-parse', `${initialHead}^{tree}`]).trim();
              remoteAdvanceSha = git(worktree, [
                'commit-tree',
                initialTree,
                '-p',
                initialHead,
                '-m',
                'concurrent remote master update',
              ]).trim();
              git(worktree, ['push', 'origin', `${remoteAdvanceSha}:refs/heads/master`]);
              return execFileSync(command, args, options);
            }
            return execFileSync(command, args, options);
          },
          log: () => {},
        }),
      ).rejects.toThrow(
        /Remote release state is indeterminate .* preserved local release commit and tag/,
      );

      const localHead = git(worktree, ['rev-parse', 'HEAD']).trim();
      expect(remoteAdvanceSha).not.toBeNull();
      expect(localHead).not.toBe(initialHead);
      expect(git(worktree, ['rev-parse', 'refs/heads/master']).trim()).toBe(localHead);
      expect(git(worktree, ['cat-file', '-t', 'refs/tags/v0.5.0']).trim()).toBe('tag');
      expect(git(worktree, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim()).toBe(localHead);
      expect(git(remoteDir, ['rev-parse', 'refs/heads/master']).trim()).toBe(remoteAdvanceSha);
      expect(git(remoteDir, ['tag', '-l', 'v0.5.0']).trim()).toBe('');
      expect(git(worktree, ['status', '--porcelain']).trim()).toBe('');
    }
  });

  it('cuts a patch release without --allow-non-shipping when a v0.5.0+287 snapshot is published on HEAD and evaluates should_release=true in tag CI', async () => {
    const { worktree, remoteDir } = setupReleaseRepoFixture({
      version: '0.5.0',
      hasShippingChanges: false,
      releaseNotes: [
        '# Release Notes',
        '',
        '## Unreleased',
        '',
        '## 0.5.0',
        '',
        '- feat: initial 0.5.0 release notes entry',
        '',
      ].join('\n'),
    });

    const v050Sha = git(worktree, ['rev-parse', 'refs/tags/v0.5.0^{commit}']).trim();

    // Ship a fix on master and tag + publish manual snapshot v0.5.0+287 on HEAD
    writeFileSync(join(worktree, 'src', 'nested', 'placeholder.txt'), 'shipping fix after 0.5.0\n');
    git(worktree, ['add', 'src/nested/placeholder.txt']);
    git(worktree, ['commit', '-m', 'fix: restore reader bookmark position']);
    const snapshotHeadSha = git(worktree, ['rev-parse', 'HEAD']).trim();
    git(worktree, ['tag', 'v0.5.0+287', snapshotHeadSha]);
    git(worktree, ['push', 'origin', 'master', 'refs/tags/v0.5.0+287']);

    // Map https://github.com/sgerner/turnleaf.git to local bare origin so release-cut exercises the GitHub API baseline path too
    git(worktree, ['remote', 'set-url', 'origin', 'https://github.com/sgerner/turnleaf.git']);
    git(worktree, [
      'config',
      `url.${remoteDir}.insteadOf`,
      'https://github.com/sgerner/turnleaf.git',
    ]);

    const ghCalls = [];
    const snapshotReleaseSpawn = (command, args, options) => {
      if (command !== 'gh') {
        return spawn(command, args, options);
      }
      ghCalls.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        let payload;
        if (args[1] === 'repos/sgerner/turnleaf/releases/latest') {
          payload = {
            tag_name: 'v0.5.0+287',
            draft: false,
            prerelease: false,
            body: `## 0.5.0\n\n- fix: restore reader bookmark position\n\nTested revision: \`${snapshotHeadSha}\`\n`,
          };
        } else {
          payload = [
            {
              tag_name: 'v0.5.0+287',
              draft: false,
              prerelease: false,
              body: `## 0.5.0\n\n- fix: restore reader bookmark position\n\nTested revision: \`${snapshotHeadSha}\`\n`,
            },
            {
              tag_name: 'v0.5.0',
              draft: false,
              prerelease: false,
              body: `## 0.5.0\n\n- feat: initial 0.5.0 release notes entry\n\nTested revision: \`${v050Sha}\`\n`,
            },
          ];
        }
        child.stdout.emit('data', Buffer.from(JSON.stringify(payload), 'utf8'));
        child.emit('close', 0, null);
      });
      return child;
    };

    const cutResult = await main(['patch'], {
      root: worktree,
      stdio: 'pipe',
      spawnImpl: snapshotReleaseSpawn,
      log: () => {},
    });

    expect(cutResult.tag).toBe('v0.5.1');
    expect(cutResult.nextVersion).toBe('0.5.1');
    expect(git(remoteDir, ['rev-parse', 'refs/tags/v0.5.1^{commit}']).trim()).toBe(
      cutResult.commitSha,
    );
    expect(ghCalls).toEqual([
      ['api', 'repos/sgerner/turnleaf/releases/latest'],
      ['api', '--paginate', 'repos/sgerner/turnleaf/releases?per_page=100'],
    ]);

    const tagCiDecision = await evaluateReleaseInputs({
      cwd: worktree,
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: 'v0.5.1',
        TESTED_REVISION: cutResult.commitSha,
      },
      spawnImpl: snapshotReleaseSpawn,
    });
    expect(tagCiDecision.shouldRelease).toBe(true);
    expect(tagCiDecision.baseRevision).toBe(v050Sha);
    expect(tagCiDecision.reason).toContain('src/nested/placeholder.txt');
  });
});
