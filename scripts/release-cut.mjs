import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseNotes } from './release-notes-source.mjs';

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const FEAT_BULLET_PATTERN = /^-\s+feat(?:\([^)\r\n]+\))?!?\s*:/i;
const FIX_BULLET_PATTERN = /^-\s+fix(?:\([^)\r\n]+\))?!?\s*:/i;
const RELEASE_CHORE_BULLET_PATTERN = /^-\s+chore\(release\):/i;
const RELEASE_MANAGED_PATHS = [
  'package.json',
  'RELEASE_NOTES.md',
  'ios/App/App.xcodeproj/project.pbxproj',
  'ios/App/CapApp-SPM/Package.swift',
];
const RELEASE_MANAGED_PATH_SET = new Set(RELEASE_MANAGED_PATHS);
const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function readSymbolicHead(exec) {
  try {
    return exec('git', ['symbolic-ref', '--quiet', 'HEAD'], { capture: true }).trim();
  } catch {
    return null;
  }
}

function formatBranchLabel(symbolicHead) {
  return symbolicHead ? symbolicHead.replace(/^refs\/heads\//, '') : 'detached HEAD';
}

function assertPreflightMasterAndClean(exec) {
  const symbolicHead = readSymbolicHead(exec);
  if (symbolicHead !== 'refs/heads/master') {
    throw new Error(
      `Releases must be cut from master (current branch: ${formatBranchLabel(symbolicHead)}).`,
    );
  }

  const rawPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
  if (rawPorcelainZ.length > 0) {
    throw new Error('Working tree is not clean. Commit or stash changes before cutting a release.');
  }
}

function assertMasterHeadAt(exec, expectedSha, stageDescription) {
  const symbolicHead = readSymbolicHead(exec);
  if (symbolicHead !== 'refs/heads/master') {
    throw new Error(
      `Branch changed ${stageDescription} (current branch: ${formatBranchLabel(symbolicHead)}). Aborting release without publishing.`,
    );
  }

  const currentHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim();
  const currentMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
    capture: true,
  }).trim();
  if (currentHeadSha !== expectedSha || currentMasterSha !== expectedSha) {
    throw new Error(
      `Local master moved ${stageDescription} (expected ${expectedSha.slice(0, 7)}, found HEAD=${currentHeadSha.slice(0, 7)}, master=${currentMasterSha.slice(0, 7)}). Aborting release without publishing.`,
    );
  }
}

function assertCleanWorkingTree(exec, errorMessage) {
  const rawPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
  if (rawPorcelainZ.length > 0) {
    throw new Error(errorMessage);
  }
}

export function hasOnlyExpectedPreCommitChanges(rawPorcelainZ) {
  if (!rawPorcelainZ) return true;
  const tokens = rawPorcelainZ.split('\0');
  if (tokens[tokens.length - 1] === '') {
    tokens.pop();
  }

  for (const entry of tokens) {
    if (entry.length < 4 || entry[2] !== ' ') {
      return false;
    }
    const indexStatus = entry[0];
    const worktreeStatus = entry[1];
    const filePath = entry.slice(3);
    if (indexStatus === 'R' || indexStatus === 'C') {
      return false;
    }
    const expectedModification =
      (indexStatus === ' ' && worktreeStatus === 'M') ||
      (indexStatus === 'M' && (worktreeStatus === ' ' || worktreeStatus === 'M'));
    if (!expectedModification || !RELEASE_MANAGED_PATH_SET.has(filePath)) {
      return false;
    }
  }
  return true;
}

function canSafelyRollbackToBase({ exec, baseHeadSha, releaseCommitSha }) {
  try {
    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      return false;
    }
    const currentHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], {
      capture: true,
    }).trim();
    const currentMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim();
    const rawPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });

    if (releaseCommitSha !== null) {
      return (
        currentHeadSha === releaseCommitSha &&
        currentMasterSha === releaseCommitSha &&
        rawPorcelainZ.length === 0
      );
    }

    return (
      currentHeadSha === baseHeadSha &&
      currentMasterSha === baseHeadSha &&
      hasOnlyExpectedPreCommitChanges(rawPorcelainZ)
    );
  } catch {
    return false;
  }
}

function parseSemverTuple(version, errorMessage) {
  const match = SEMVER_PATTERN.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(errorMessage);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(left, right) {
  const [leftMajor, leftMinor, leftPatch] = parseSemverTuple(
    left,
    `Invalid SemVer version "${left}". Expected X.Y.Z.`,
  );
  const [rightMajor, rightMinor, rightPatch] = parseSemverTuple(
    right,
    `Invalid SemVer version "${right}". Expected X.Y.Z.`,
  );

  if (leftMajor !== rightMajor) return leftMajor > rightMajor ? 1 : -1;
  if (leftMinor !== rightMinor) return leftMinor > rightMinor ? 1 : -1;
  if (leftPatch !== rightPatch) return leftPatch > rightPatch ? 1 : -1;
  return 0;
}

export function bumpSemver(currentVersion, bump) {
  const normalizedCurrent = String(currentVersion ?? '').trim();
  const [major, minor, patch] = parseSemverTuple(
    normalizedCurrent,
    `Invalid SemVer version "${currentVersion}". Expected X.Y.Z.`,
  );
  const normalizedBump = String(bump ?? '').trim();

  if (normalizedBump === 'major') return `${major + 1}.0.0`;
  if (normalizedBump === 'minor') return `${major}.${minor + 1}.0`;
  if (normalizedBump === 'patch') return `${major}.${minor}.${patch + 1}`;

  if (SEMVER_PATTERN.test(normalizedBump)) {
    if (compareSemver(normalizedBump, normalizedCurrent) <= 0) {
      throw new Error(
        `Target version "${normalizedBump}" must be greater than current version "${normalizedCurrent}".`,
      );
    }
    return normalizedBump;
  }

  throw new Error(
    `Invalid bump "${bump}". Use "patch", "minor", "major", or an explicit X.Y.Z version.`,
  );
}

export function validateUnreleasedNotes({ rootDir, currentVersion, nextVersion, bump }) {
  const { lines, sections } = readReleaseNotes(rootDir);
  const unreleased = sections.find((section) => section.heading === '## Unreleased');
  if (!unreleased) {
    throw new Error('Could not find an Unreleased section in RELEASE_NOTES.md.');
  }

  const bulletLines = lines
    .slice(unreleased.start + 1, unreleased.end)
    .map((line) => line.trim())
    .filter(Boolean);

  if (bulletLines.some((line) => RELEASE_CHORE_BULLET_PATTERN.test(line))) {
    throw new Error(
      '## Unreleased in RELEASE_NOTES.md contains a stray chore(release): entry; remove it before cutting a release.',
    );
  }

  const hasFeat = bulletLines.some((line) => FEAT_BULLET_PATTERN.test(line));
  const hasFix = bulletLines.some((line) => FIX_BULLET_PATTERN.test(line));

  if (!hasFeat && !hasFix) {
    throw new Error(
      'Cannot cut a release without user-facing feat: or fix: entries under ## Unreleased in RELEASE_NOTES.md.',
    );
  }

  const [currentMajor, currentMinor] = parseSemverTuple(
    currentVersion,
    `Invalid SemVer version "${currentVersion}". Expected X.Y.Z.`,
  );
  const [nextMajor, nextMinor] = parseSemverTuple(
    nextVersion,
    `Invalid SemVer version "${nextVersion}". Expected X.Y.Z.`,
  );
  const isPatchBump =
    String(bump).trim() === 'patch' || (nextMajor === currentMajor && nextMinor === currentMinor);

  if (hasFeat && isPatchBump) {
    throw new Error(
      'Cannot cut a patch release when ## Unreleased contains feat: changes; use "minor" or "major".',
    );
  }
}

export function run(command, args, options = {}) {
  const {
    capture = false,
    cwd = defaultRoot,
    execFileSyncImpl = execFileSync,
    ...execOptions
  } = options;
  return execFileSyncImpl(command, args, {
    cwd,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    ...execOptions,
  });
}

export function main(
  argv = process.argv.slice(2),
  {
    root: rootOption = defaultRoot,
    env = process.env,
    execFileSyncImpl = execFileSync,
    stdio = 'inherit',
    log = console.log,
  } = {},
) {
  const dryRun = argv.includes('--dry-run');
  const unknownFlags = argv.filter((arg) => arg.startsWith('-') && arg !== '--dry-run');
  const positional = argv.filter((arg) => !arg.startsWith('-'));
  const bump = positional[0];

  if (unknownFlags.length > 0 || !bump || positional.length > 1) {
    throw new Error('Usage: npm run release:cut -- <patch|minor|major|X.Y.Z> [--dry-run]');
  }

  const root = resolve(rootOption);
  const exec = (command, commandArgs, options = {}) =>
    run(command, commandArgs, {
      cwd: root,
      env,
      execFileSyncImpl,
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : stdio,
      ...options,
    });

  const packageJsonPath = resolve(root, 'package.json');
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const currentVersion = pkg.version;
  const nextVersion = bumpSemver(currentVersion, bump);
  const tag = `v${nextVersion}`;

  assertPreflightMasterAndClean(exec);

  const initialHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim();
  const initialMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
    capture: true,
  }).trim();
  if (initialHeadSha !== initialMasterSha) {
    throw new Error(
      `Local HEAD (${initialHeadSha.slice(0, 7)}) does not match refs/heads/master (${initialMasterSha.slice(0, 7)}).`,
    );
  }

  exec('git', ['fetch', '--no-tags', 'origin'], { capture: true });

  const originMasterSha = exec('git', ['rev-parse', '--verify', 'refs/remotes/origin/master'], {
    capture: true,
  }).trim();
  if (initialHeadSha !== originMasterSha) {
    throw new Error(
      `Local master (${initialHeadSha.slice(0, 7)}) is out of sync with origin/master (${originMasterSha.slice(0, 7)}). Pull or reconcile before cutting a release.`,
    );
  }

  let localTagExists;
  try {
    exec('git', ['show-ref', '--verify', '--quiet', `refs/tags/${tag}`], { capture: true });
    localTagExists = true;
  } catch {
    localTagExists = false;
  }
  if (localTagExists) {
    throw new Error(`Tag ${tag} already exists locally.`);
  }

  const remoteTag = exec('git', ['ls-remote', 'origin', `refs/tags/${tag}`], {
    capture: true,
  }).trim();
  if (remoteTag) {
    throw new Error(`Tag ${tag} already exists on origin.`);
  }

  validateUnreleasedNotes({ rootDir: root, currentVersion, nextVersion, bump });

  assertPreflightMasterAndClean(exec);
  const headSha = exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim();
  const masterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
    capture: true,
  }).trim();
  if (headSha !== initialHeadSha || masterSha !== initialHeadSha) {
    throw new Error(
      `Local master moved during preflight (${initialHeadSha.slice(0, 7)} -> ${masterSha.slice(0, 7)}). Re-run from a stable worktree.`,
    );
  }

  if (dryRun) {
    log(`[dry-run] Would bump ${currentVersion} -> ${nextVersion} and tag ${tag}`);
    return { dryRun: true, previousVersion: currentVersion, nextVersion, tag };
  }

  let releaseCommitSha = null;
  let tagCreated = false;
  try {
    pkg.version = nextVersion;
    writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);

    exec('npm', ['run', 'release:finalize']);
    exec('npm', ['run', 'ios:sync']);
    exec('npx', ['prettier', '--write', 'package.json', 'RELEASE_NOTES.md']);

    assertMasterHeadAt(exec, headSha, 'during release preparation');
    const preCommitPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (!hasOnlyExpectedPreCommitChanges(preCommitPorcelainZ)) {
      throw new Error(
        'Unexpected working tree or index changes detected during release preparation. Aborting release without publishing.',
      );
    }

    exec('git', ['add', '--', ...RELEASE_MANAGED_PATHS]);
    exec('git', [
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--no-verify',
      '-m',
      `chore(release): ${tag}`,
    ]);
    releaseCommitSha = exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim();

    assertMasterHeadAt(exec, releaseCommitSha, 'immediately after release commit');
    const releaseParentSha = exec('git', ['rev-parse', '--verify', `${releaseCommitSha}^`], {
      capture: true,
    }).trim();
    if (releaseParentSha !== headSha) {
      throw new Error(
        `Release commit parent (${releaseParentSha.slice(0, 7)}) does not match preflight master (${headSha.slice(0, 7)}). Aborting release without publishing.`,
      );
    }
    assertCleanWorkingTree(
      exec,
      'Working tree is not clean after creating release commit. Aborting release without publishing.',
    );

    exec('npm', ['run', 'verify']);
    exec('npm', ['run', 'ios:check'], {
      env: { ...env, TURNLEAF_REUSE_WEB_BUILD: 'true' },
    });

    assertMasterHeadAt(exec, releaseCommitSha, 'during release verification');
    assertCleanWorkingTree(
      exec,
      'Working tree changed during release verification. Aborting release without publishing.',
    );

    exec('git', ['tag', '-a', tag, releaseCommitSha, '-m', `Release ${tag}`]);
    tagCreated = true;

    const publishCommitSha = releaseCommitSha;
    assertMasterHeadAt(exec, publishCommitSha, 'before release push');
    assertCleanWorkingTree(
      exec,
      'Working tree changed before release push. Aborting release without publishing.',
    );

    const tagObjectSha = exec('git', ['rev-parse', '--verify', `refs/tags/${tag}`], {
      capture: true,
    }).trim();
    const taggedCommitSha = exec('git', ['rev-parse', '--verify', `${tagObjectSha}^{commit}`], {
      capture: true,
    }).trim();
    if (taggedCommitSha !== publishCommitSha) {
      throw new Error(
        `Tag ${tag} resolves to ${taggedCommitSha.slice(0, 7)} instead of verified release commit ${publishCommitSha.slice(0, 7)}. Aborting release without publishing.`,
      );
    }

    exec('git', [
      'push',
      '--atomic',
      'origin',
      `${publishCommitSha}:refs/heads/master`,
      `${tagObjectSha}:refs/tags/${tag}`,
    ]);
  } catch (error) {
    if (tagCreated && releaseCommitSha) {
      try {
        const currentTaggedCommitSha = exec(
          'git',
          ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`],
          { capture: true },
        ).trim();
        if (currentTaggedCommitSha === releaseCommitSha) {
          exec('git', ['tag', '-d', tag], { capture: true });
        }
      } catch {
        // Preserve original release failure if tag cleanup fails.
      }
    }

    let rolledBack = false;
    if (canSafelyRollbackToBase({ exec, baseHeadSha: headSha, releaseCommitSha })) {
      try {
        exec('git', ['reset', '--hard', headSha], { capture: true });
        rolledBack = true;
      } catch {
        // Preserve original release failure if reset fails.
      }
    }

    if (!rolledBack) {
      const baseMessage = error instanceof Error ? error.message : String(error);
      if (!baseMessage.includes('Rollback skipped')) {
        throw new Error(`${baseMessage} Rollback skipped to preserve concurrent local changes.`, {
          cause: error,
        });
      }
    }
    throw error;
  }

  log(`Cut and pushed release ${tag}.`);
  return { dryRun: false, previousVersion: currentVersion, nextVersion, tag };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
