import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateReleaseInputs, isCleanSemverTag } from './check-release-inputs.mjs';
import { readReleaseNotes } from './release-notes-source.mjs';

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const OBJECT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const ZERO_OID = '0000000000000000000000000000000000000000';
const FEAT_BULLET_PATTERN = /^-\s+feat(?:\([^)\r\n]+\))?!?\s*:/i;
const FIX_BULLET_PATTERN = /^-\s+fix(?:\([^)\r\n]+\))?!?\s*:/i;
const RELEASE_CHORE_BULLET_PATTERN = /^-\s+chore\(release\):/i;
const RELEASE_MANAGED_PATHS = [
  'package.json',
  'package-lock.json',
  'RELEASE_NOTES.md',
  'ios/App/App.xcodeproj/project.pbxproj',
  'ios/App/CapApp-SPM/Package.swift',
];
const RELEASE_MANAGED_PATH_SET = new Set(RELEASE_MANAGED_PATHS);
const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const RELEASE_COMMAND_TIMEOUT_MS = 30_000;
export const RELEASE_GIT_FETCH_TIMEOUT_MS = 60_000;
export const RELEASE_PREP_TIMEOUT_MS = 60_000;
export const RELEASE_IOS_SYNC_TIMEOUT_MS = 600_000;
export const RELEASE_VERIFY_TIMEOUT_MS = 900_000;
export const RELEASE_IOS_CHECK_TIMEOUT_MS = 300_000;
export const RELEASE_GIT_PUSH_TIMEOUT_MS = 120_000;

export function parseRemoteSemverTags(lsRemoteOutput, { excludeTag = null } = {}) {
  const rawEntries = new Map();
  for (const rawLine of String(lsRemoteOutput ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40})\s+refs\/tags\/(.+)$/i.exec(line);
    if (!match) continue;
    const sha = match[1].toLowerCase();
    const rawRef = match[2];
    const isPeeled = rawRef.endsWith('^{}');
    const tagName = isPeeled ? rawRef.slice(0, -3) : rawRef;
    if (!isCleanSemverTag(tagName)) continue;
    if (excludeTag && tagName === excludeTag) continue;

    const current = rawEntries.get(tagName) ?? { objectSha: null, peeledSha: null };
    if (isPeeled) {
      current.peeledSha = sha;
    } else {
      current.objectSha = sha;
    }
    rawEntries.set(tagName, current);
  }

  const parsed = new Map();
  for (const [tagName, entry] of rawEntries) {
    const peeledSha = entry.peeledSha ?? entry.objectSha;
    if (peeledSha) {
      parsed.set(tagName, {
        objectSha: entry.objectSha ?? peeledSha,
        peeledSha,
      });
    }
  }
  return parsed;
}

function readLocalSemverTags(exec) {
  const output = exec(
    'git',
    ['for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(*objectname)', 'refs/tags/v*'],
    { capture: true },
  );
  const localTags = new Map();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [tagName, objectSha = '', derefSha = ''] = line.split('\t');
    if (!isCleanSemverTag(tagName)) continue;
    const normalizedObjectSha = objectSha.trim().toLowerCase();
    const normalizedDerefSha = derefSha.trim().toLowerCase();
    localTags.set(tagName, {
      objectSha: normalizedObjectSha,
      peeledSha: normalizedDerefSha || normalizedObjectSha,
    });
  }
  return localTags;
}

function resolveLocalTagPeeledSha(exec, tagName, fallbackSha) {
  try {
    const sha = exec('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tagName}^{commit}`], {
      capture: true,
    })
      .trim()
      .toLowerCase();
    if (OBJECT_SHA_PATTERN.test(sha)) {
      return sha;
    }
  } catch {
    // Fall back to the ref's recorded object SHA if it does not peel to a commit.
  }
  return fallbackSha;
}

function syncRemoteSemverTags(exec, { targetTag }) {
  const lsRemoteOutput = exec('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*'], {
    capture: true,
    timeout: RELEASE_GIT_FETCH_TIMEOUT_MS,
  });
  const remoteTags = parseRemoteSemverTags(lsRemoteOutput, { excludeTag: targetTag });
  if (remoteTags.size === 0) {
    return { fetched: [] };
  }

  const localTags = readLocalSemverTags(exec);
  const missingTags = [];

  for (const [tagName, remoteEntry] of [...remoteTags.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const localEntry = localTags.get(tagName);
    if (!localEntry) {
      missingTags.push(tagName);
      continue;
    }

    let localPeeledSha = localEntry.peeledSha;
    if (localPeeledSha !== remoteEntry.peeledSha) {
      localPeeledSha = resolveLocalTagPeeledSha(exec, tagName, localPeeledSha);
    }
    if (localPeeledSha !== remoteEntry.peeledSha) {
      throw new Error(
        `Local tag ${tagName} (${localPeeledSha.slice(0, 7)}) conflicts with origin (${remoteEntry.peeledSha.slice(0, 7)}). Reconcile local tags before cutting a release.`,
      );
    }
  }

  const batchSize = 50;
  for (let index = 0; index < missingTags.length; index += batchSize) {
    const batch = missingTags.slice(index, index + batchSize);
    const refspecs = batch.map((tagName) => `refs/tags/${tagName}:refs/tags/${tagName}`);
    exec('git', ['fetch', '--no-tags', 'origin', ...refspecs], {
      capture: true,
      timeout: RELEASE_GIT_FETCH_TIMEOUT_MS,
    });
  }

  return { fetched: missingTags };
}

function assertValidObjectSha(sha, label) {
  if (!OBJECT_SHA_PATTERN.test(sha)) {
    throw new Error(`Expected 40-character lowercase SHA for ${label}, got "${sha}".`);
  }
  return sha;
}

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

function assertVerifiedCommitState(
  exec,
  expectedCommitSha,
  expectedTreeSha,
  stageDescription,
  dirtyMessage,
) {
  assertMasterHeadAt(exec, expectedCommitSha, stageDescription);
  assertCleanWorkingTree(exec, dirtyMessage);
  const currentIndexTreeSha = exec('git', ['write-tree'], { capture: true }).trim();
  if (currentIndexTreeSha !== expectedTreeSha) {
    throw new Error(
      `Index tree drifted ${stageDescription} (expected ${expectedTreeSha.slice(0, 7)}, found ${currentIndexTreeSha.slice(0, 7)}). Aborting release without publishing.`,
    );
  }
}

function parsePorcelainTokens(rawPorcelainZ) {
  if (!rawPorcelainZ) return [];
  const tokens = rawPorcelainZ.split('\0');
  if (tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  return tokens;
}

export function hasOnlyExpectedPreCommitChanges(rawPorcelainZ) {
  for (const entry of parsePorcelainTokens(rawPorcelainZ)) {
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

function hasOnlyStagedPreCommitChanges(rawPorcelainZ) {
  const tokens = parsePorcelainTokens(rawPorcelainZ);
  if (tokens.length === 0) {
    return false;
  }
  for (const entry of tokens) {
    if (entry.length < 4 || entry[2] !== ' ') {
      return false;
    }
    const indexStatus = entry[0];
    const worktreeStatus = entry[1];
    const filePath = entry.slice(3);
    if (indexStatus !== 'M' || worktreeStatus !== ' ' || !RELEASE_MANAGED_PATH_SET.has(filePath)) {
      return false;
    }
  }
  return true;
}

function captureBaselineManagedFiles(root) {
  const baseline = new Map();
  for (const relPath of RELEASE_MANAGED_PATHS) {
    const fullPath = resolve(root, relPath);
    baseline.set(relPath, existsSync(fullPath) ? readFileSync(fullPath) : null);
  }
  return baseline;
}

function sameFileStat(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export function inspectRemoteReleaseState({
  exec,
  tag,
  baseHeadSha,
  verifiedCommitSha,
  createdTagObjectSha,
}) {
  if (
    !OBJECT_SHA_PATTERN.test(baseHeadSha) ||
    !OBJECT_SHA_PATTERN.test(verifiedCommitSha) ||
    !OBJECT_SHA_PATTERN.test(createdTagObjectSha) ||
    verifiedCommitSha === createdTagObjectSha
  ) {
    return {
      status: 'indeterminate',
      reason: 'invalid expected release SHAs',
    };
  }

  let rawLsRemote;
  try {
    rawLsRemote = exec(
      'git',
      ['ls-remote', 'origin', 'refs/heads/master', `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
      {
        capture: true,
      },
    );
  } catch (lsError) {
    const detail = lsError instanceof Error ? lsError.message.trim() : String(lsError).trim();
    return {
      status: 'unavailable',
      reason: detail || 'git ls-remote failed',
    };
  }

  if (typeof rawLsRemote !== 'string') {
    return {
      status: 'indeterminate',
      reason: 'unexpected non-string output from git ls-remote',
    };
  }

  const masterRef = 'refs/heads/master';
  const tagRef = `refs/tags/${tag}`;
  const peeledTagRef = `${tagRef}^{}`;

  let remoteMasterSha = null;
  let remoteTagObjectSha = null;
  let remoteTagPeeledSha = null;

  for (const line of rawLsRemote.split(/\r?\n/).filter(Boolean)) {
    const tabIndex = line.indexOf('\t');
    if (tabIndex !== 40) {
      return {
        status: 'indeterminate',
        reason: 'malformed ref line from git ls-remote',
      };
    }
    const sha = line.slice(0, 40);
    const refName = line.slice(41);
    if (!OBJECT_SHA_PATTERN.test(sha)) {
      return {
        status: 'indeterminate',
        reason: 'invalid object SHA from git ls-remote',
      };
    }
    if (refName === masterRef) {
      if (remoteMasterSha !== null) {
        return {
          status: 'indeterminate',
          reason: 'duplicate refs/heads/master entry from git ls-remote',
        };
      }
      remoteMasterSha = sha;
    } else if (refName === tagRef) {
      if (remoteTagObjectSha !== null) {
        return {
          status: 'indeterminate',
          reason: `duplicate ${tagRef} entry from git ls-remote`,
        };
      }
      remoteTagObjectSha = sha;
    } else if (refName === peeledTagRef) {
      if (remoteTagPeeledSha !== null) {
        return {
          status: 'indeterminate',
          reason: `duplicate ${peeledTagRef} entry from git ls-remote`,
        };
      }
      remoteTagPeeledSha = sha;
    } else {
      return {
        status: 'indeterminate',
        reason: `unexpected ref "${refName}" from git ls-remote`,
      };
    }
  }

  if (remoteMasterSha === null) {
    return {
      status: 'indeterminate',
      reason: 'refs/heads/master was not reported by origin',
    };
  }
  if (remoteTagPeeledSha !== null && remoteTagObjectSha === null) {
    return {
      status: 'indeterminate',
      reason: `${peeledTagRef} was reported without ${tagRef}`,
    };
  }

  if (
    remoteMasterSha === verifiedCommitSha &&
    remoteTagObjectSha === createdTagObjectSha &&
    (remoteTagPeeledSha === null || remoteTagPeeledSha === verifiedCommitSha)
  ) {
    return {
      status: 'published',
      remoteMasterSha,
      remoteTagObjectSha,
    };
  }

  if (
    remoteMasterSha === baseHeadSha &&
    remoteTagObjectSha !== createdTagObjectSha &&
    remoteTagObjectSha !== verifiedCommitSha &&
    remoteTagPeeledSha !== verifiedCommitSha
  ) {
    return {
      status: 'not_published',
      remoteMasterSha,
      remoteTagObjectSha,
    };
  }

  return {
    status: 'indeterminate',
    reason: `partial or mismatched remote refs (master=${remoteMasterSha.slice(0, 7)}, ${tag}=${remoteTagObjectSha ? remoteTagObjectSha.slice(0, 7) : 'absent'})`,
  };
}

function tryRollbackPostCommit({
  exec,
  tag,
  baseHeadSha,
  baseTreeSha,
  releaseCommitSha,
  releaseTreeSha,
}) {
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
    if (currentHeadSha !== releaseCommitSha || currentMasterSha !== releaseCommitSha) {
      return false;
    }
    const currentIndexTreeSha = exec('git', ['write-tree'], { capture: true }).trim();
    if (currentIndexTreeSha !== releaseTreeSha) {
      return false;
    }
    const rawPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (rawPorcelainZ.length > 0) {
      return false;
    }

    // Two-tree read-tree under .git/index.lock reverts ONLY release-managed path differences,
    // failing atomically if any release-managed path changed in index or worktree after the check
    // and never touching non-release paths.
    exec('git', ['read-tree', '-u', '-m', releaseTreeSha, baseTreeSha], { capture: true });

    const restoreReleaseTreeBestEffort = () => {
      try {
        exec('git', ['read-tree', '-u', '-m', baseTreeSha, releaseTreeSha], { capture: true });
      } catch {
        // Preserve any concurrent edit that now conflicts with releaseTreeSha.
      }
    };

    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      restoreReleaseTreeBestEffort();
      return false;
    }
    const postReadTreeSha = exec('git', ['write-tree'], { capture: true }).trim();
    const postReadUnstagedZ = exec('git', ['diff-files', '--name-only', '-z'], { capture: true });
    const postReadUntrackedZ = exec('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      capture: true,
    });
    if (
      postReadTreeSha !== baseTreeSha ||
      postReadUnstagedZ.length > 0 ||
      postReadUntrackedZ.length > 0
    ) {
      restoreReleaseTreeBestEffort();
      return false;
    }

    try {
      exec(
        'git',
        [
          'update-ref',
          '-m',
          `release-cut: rollback ${tag}`,
          'refs/heads/master',
          baseHeadSha,
          releaseCommitSha,
        ],
        { capture: true },
      );
    } catch {
      restoreReleaseTreeBestEffort();
      return false;
    }

    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      try {
        exec(
          'git',
          [
            'update-ref',
            '-m',
            `release-cut: preserve ${tag} after branch switch`,
            'refs/heads/master',
            releaseCommitSha,
            baseHeadSha,
          ],
          { capture: true },
        );
      } catch {
        // Ignore if refs/heads/master moved again concurrently.
      }
      restoreReleaseTreeBestEffort();
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function tryRollbackPreCommitStaged({ exec, baseHeadSha, baseTreeSha, preCommitStagedTreeSha }) {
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
    if (currentHeadSha !== baseHeadSha || currentMasterSha !== baseHeadSha) {
      return false;
    }
    const currentIndexTreeSha = exec('git', ['write-tree'], { capture: true }).trim();
    if (currentIndexTreeSha !== preCommitStagedTreeSha) {
      return false;
    }
    const rawPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (!hasOnlyStagedPreCommitChanges(rawPorcelainZ)) {
      return false;
    }

    exec('git', ['read-tree', '-u', '-m', preCommitStagedTreeSha, baseTreeSha], { capture: true });

    const restoreStagedTreeBestEffort = () => {
      try {
        exec('git', ['read-tree', '-u', '-m', baseTreeSha, preCommitStagedTreeSha], {
          capture: true,
        });
      } catch {
        // Preserve concurrent modifications.
      }
    };

    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      restoreStagedTreeBestEffort();
      return false;
    }
    const postReadHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], {
      capture: true,
    }).trim();
    const postReadMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim();
    const postReadTreeSha = exec('git', ['write-tree'], { capture: true }).trim();
    const postReadPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (
      postReadHeadSha !== baseHeadSha ||
      postReadMasterSha !== baseHeadSha ||
      postReadTreeSha !== baseTreeSha ||
      postReadPorcelainZ.length > 0
    ) {
      restoreStagedTreeBestEffort();
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function tryRollbackPreCommitUnstaged({ exec, root, baseHeadSha, baseTreeSha, baselineManaged }) {
  try {
    const preCheckSnapshots = new Map();
    for (const relPath of RELEASE_MANAGED_PATHS) {
      const fullPath = resolve(root, relPath);
      if (existsSync(fullPath)) {
        preCheckSnapshots.set(relPath, {
          relPath,
          fullPath,
          stat: statSync(fullPath, { bigint: true }),
          content: readFileSync(fullPath),
        });
      }
    }

    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      return false;
    }
    const currentHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], {
      capture: true,
    }).trim();
    const currentMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim();
    if (currentHeadSha !== baseHeadSha || currentMasterSha !== baseHeadSha) {
      return false;
    }

    const rawPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (!hasOnlyExpectedPreCommitChanges(rawPorcelainZ)) {
      return false;
    }
    const tokens = parsePorcelainTokens(rawPorcelainZ);
    if (tokens.length === 0) {
      return true;
    }

    const snapshots = [];
    let hasStagedEntries = false;
    for (const entry of tokens) {
      if (entry[0] === 'M') {
        hasStagedEntries = true;
      }
      const relPath = entry.slice(3);
      const snapshot = preCheckSnapshots.get(relPath);
      if (!snapshot) {
        return false;
      }
      snapshots.push(snapshot);
    }

    const dirtyIndexTreeSha = hasStagedEntries
      ? exec('git', ['write-tree'], { capture: true }).trim()
      : baseTreeSha;

    // Re-verify ref and worktree/index state so a concurrent change right after the initial
    // state check aborts before touching the index or any managed file on disk.
    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      return false;
    }
    const confirmHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], {
      capture: true,
    }).trim();
    const confirmMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim();
    const confirmPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (
      confirmHeadSha !== baseHeadSha ||
      confirmMasterSha !== baseHeadSha ||
      confirmPorcelainZ !== rawPorcelainZ
    ) {
      return false;
    }

    for (const snapshot of snapshots) {
      const currentStat = statSync(snapshot.fullPath, { bigint: true });
      const currentContent = readFileSync(snapshot.fullPath);
      if (
        !sameFileStat(currentStat, snapshot.stat) ||
        Buffer.compare(currentContent, snapshot.content) !== 0
      ) {
        return false;
      }
    }

    if (dirtyIndexTreeSha !== baseTreeSha) {
      exec('git', ['read-tree', '-m', dirtyIndexTreeSha, baseTreeSha], { capture: true });
    }

    const undoRestoredManagedBestEffort = () => {
      for (const previous of restoredSoFar) {
        const expectedRestored = baselineManaged.get(previous.relPath);
        if (expectedRestored !== null && expectedRestored !== undefined) {
          if (
            existsSync(previous.fullPath) &&
            Buffer.compare(readFileSync(previous.fullPath), expectedRestored) === 0
          ) {
            writeFileSync(previous.fullPath, previous.content);
          }
        } else if (!existsSync(previous.fullPath)) {
          writeFileSync(previous.fullPath, previous.content);
        }
      }
    };

    const restoredSoFar = [];
    for (const snapshot of snapshots) {
      const latestStat = statSync(snapshot.fullPath, { bigint: true });
      const latestContent = readFileSync(snapshot.fullPath);
      if (
        !sameFileStat(latestStat, snapshot.stat) ||
        Buffer.compare(latestContent, snapshot.content) !== 0
      ) {
        undoRestoredManagedBestEffort();
        return false;
      }

      const originalContent = baselineManaged.get(snapshot.relPath);
      if (originalContent === null || originalContent === undefined) {
        unlinkSync(snapshot.fullPath);
      } else {
        writeFileSync(snapshot.fullPath, originalContent);
      }
      restoredSoFar.push(snapshot);
    }

    if (readSymbolicHead(exec) !== 'refs/heads/master') {
      undoRestoredManagedBestEffort();
      return false;
    }
    const postRestoreHeadSha = exec('git', ['rev-parse', '--verify', 'HEAD'], {
      capture: true,
    }).trim();
    const postRestoreMasterSha = exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim();
    const postRestorePorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], {
      capture: true,
    });
    if (
      postRestoreHeadSha !== baseHeadSha ||
      postRestoreMasterSha !== baseHeadSha ||
      postRestorePorcelainZ.length > 0
    ) {
      undoRestoredManagedBestEffort();
      return false;
    }

    return true;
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
    timeout = RELEASE_COMMAND_TIMEOUT_MS,
    ...execOptions
  } = options;
  const stdinMode = execOptions.input !== undefined ? 'pipe' : 'ignore';
  return execFileSyncImpl(command, args, {
    cwd,
    stdio: capture ? [stdinMode, 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    ...execOptions,
    timeout,
  });
}

function readValidatedPackageLock(packageLockPath) {
  if (!existsSync(packageLockPath)) {
    throw new Error('Missing package-lock.json in repository root.');
  }
  let packageLock;
  try {
    packageLock = JSON.parse(readFileSync(packageLockPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid JSON in package-lock.json: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!packageLock || typeof packageLock !== 'object' || Array.isArray(packageLock)) {
    throw new Error('Expected package-lock.json root to be a JSON object.');
  }
  if (
    !packageLock.packages ||
    typeof packageLock.packages !== 'object' ||
    Array.isArray(packageLock.packages) ||
    !packageLock.packages[''] ||
    typeof packageLock.packages[''] !== 'object' ||
    Array.isArray(packageLock.packages[''])
  ) {
    throw new Error('Expected package-lock.json to contain a packages[""] root entry.');
  }
  return packageLock;
}

export async function main(
  argv = process.argv.slice(2),
  {
    root: rootOption = defaultRoot,
    env = process.env,
    execFileSyncImpl = execFileSync,
    spawnImpl,
    stdio = 'inherit',
    log = console.log,
  } = {},
) {
  const dryRun = argv.includes('--dry-run');
  const allowNonShipping = argv.includes('--allow-non-shipping');
  const unknownFlags = argv.filter(
    (arg) => arg.startsWith('-') && arg !== '--dry-run' && arg !== '--allow-non-shipping',
  );
  const positional = argv.filter((arg) => !arg.startsWith('-'));
  const bump = positional[0];

  if (unknownFlags.length > 0 || !bump || positional.length > 1) {
    throw new Error(
      'Usage: npm run release:cut -- <patch|minor|major|X.Y.Z> [--dry-run] [--allow-non-shipping]',
    );
  }

  const root = resolve(rootOption);
  const exec = (command, commandArgs, options = {}) => {
    const stdinMode = options.input !== undefined ? 'pipe' : 'ignore';
    return run(command, commandArgs, {
      cwd: root,
      env,
      execFileSyncImpl,
      stdio: options.capture ? [stdinMode, 'pipe', 'pipe'] : stdio,
      ...options,
    });
  };

  const packageJsonPath = resolve(root, 'package.json');
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const packageLockPath = resolve(root, 'package-lock.json');
  const packageLock = readValidatedPackageLock(packageLockPath);
  const currentVersion = pkg.version;
  const nextVersion = bumpSemver(currentVersion, bump);
  const tag = `v${nextVersion}`;

  assertPreflightMasterAndClean(exec);

  const initialHeadSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim(),
    'HEAD',
  );
  const initialMasterSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim(),
    'refs/heads/master',
  );
  if (initialHeadSha !== initialMasterSha) {
    throw new Error(
      `Local HEAD (${initialHeadSha.slice(0, 7)}) does not match refs/heads/master (${initialMasterSha.slice(0, 7)}).`,
    );
  }

  exec('git', ['fetch', '--no-tags', 'origin'], {
    capture: true,
    timeout: RELEASE_GIT_FETCH_TIMEOUT_MS,
  });

  const originMasterSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'refs/remotes/origin/master'], {
      capture: true,
    }).trim(),
    'refs/remotes/origin/master',
  );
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
  const preCheckHeadSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim(),
    'post-preflight HEAD',
  );
  const preCheckMasterSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim(),
    'post-preflight refs/heads/master',
  );
  if (preCheckHeadSha !== initialHeadSha || preCheckMasterSha !== initialHeadSha) {
    throw new Error(
      `Local master moved during preflight (${initialHeadSha.slice(0, 7)} -> ${preCheckMasterSha.slice(0, 7)}). Re-run from a stable worktree.`,
    );
  }

  syncRemoteSemverTags(exec, { targetTag: tag });

  const releaseInputs = await evaluateReleaseInputs({
    argv: ['--head', preCheckHeadSha],
    cwd: root,
    env: {
      ...env,
      GITHUB_EVENT_NAME: '',
      GITHUB_OUTPUT: '',
      GITHUB_REF_NAME: '',
      GITHUB_REF_TYPE: '',
      GITHUB_REPOSITORY: '',
      TESTED_REVISION: '',
    },
    ...(spawnImpl ? { spawnImpl } : {}),
  });
  if (!releaseInputs.shouldRelease && !allowNonShipping) {
    throw new Error(
      `Cannot cut release ${tag} without Android shipping changes (${releaseInputs.reason}). Pass --allow-non-shipping to cut an intentional non-shipping or iOS release.`,
    );
  }

  assertPreflightMasterAndClean(exec);
  const baseHeadSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'HEAD'], { capture: true }).trim(),
    'post-preflight HEAD',
  );
  const masterSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', 'refs/heads/master'], {
      capture: true,
    }).trim(),
    'post-preflight refs/heads/master',
  );
  if (baseHeadSha !== initialHeadSha || masterSha !== initialHeadSha) {
    throw new Error(
      `Local master moved during preflight (${initialHeadSha.slice(0, 7)} -> ${masterSha.slice(0, 7)}). Re-run from a stable worktree.`,
    );
  }

  if (dryRun) {
    log(`[dry-run] Would bump ${currentVersion} -> ${nextVersion} and tag ${tag}`);
    return { dryRun: true, previousVersion: currentVersion, nextVersion, tag };
  }

  const baseTreeSha = assertValidObjectSha(
    exec('git', ['rev-parse', '--verify', `${baseHeadSha}^{tree}`], { capture: true }).trim(),
    'base master tree',
  );
  const baselineManaged = captureBaselineManagedFiles(root);

  let preCommitStagedTreeSha = null;
  let releaseCommitSha = null;
  let releaseTreeSha = null;
  let verifiedCommitSha;
  let createdTagObjectSha = null;
  let preserveLocalReleaseState = false;

  try {
    pkg.version = nextVersion;
    writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);
    packageLock.version = nextVersion;
    packageLock.packages[''].version = nextVersion;
    writeFileSync(packageLockPath, `${JSON.stringify(packageLock, null, 2)}\n`);

    exec('npm', ['run', 'release:finalize'], { timeout: RELEASE_PREP_TIMEOUT_MS });
    exec('npm', ['run', 'ios:sync'], { timeout: RELEASE_IOS_SYNC_TIMEOUT_MS });
    exec('npx', ['prettier', '--write', 'package.json', 'RELEASE_NOTES.md'], {
      timeout: RELEASE_PREP_TIMEOUT_MS,
    });

    assertMasterHeadAt(exec, baseHeadSha, 'during release preparation');
    const preCommitPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (!hasOnlyExpectedPreCommitChanges(preCommitPorcelainZ)) {
      throw new Error(
        'Unexpected working tree or index changes detected during release preparation. Aborting release without publishing.',
      );
    }

    exec('git', ['add', '--', ...RELEASE_MANAGED_PATHS]);
    assertMasterHeadAt(exec, baseHeadSha, 'while staging release files');
    const stagedPorcelainZ = exec('git', ['status', '--porcelain=v1', '-z'], { capture: true });
    if (!hasOnlyStagedPreCommitChanges(stagedPorcelainZ)) {
      throw new Error(
        'Unexpected unstaged or non-release changes detected after staging release files. Aborting release without publishing.',
      );
    }

    preCommitStagedTreeSha = assertValidObjectSha(
      exec('git', ['write-tree'], { capture: true }).trim(),
      'staged release tree',
    );
    const createdCommitSha = assertValidObjectSha(
      exec(
        'git',
        ['commit-tree', preCommitStagedTreeSha, '-p', baseHeadSha, '-m', `chore(release): ${tag}`],
        { capture: true },
      ).trim(),
      'release commit',
    );

    assertMasterHeadAt(exec, baseHeadSha, 'before advancing local master');
    exec(
      'git',
      [
        'update-ref',
        '-m',
        `commit: chore(release): ${tag}`,
        'refs/heads/master',
        createdCommitSha,
        baseHeadSha,
      ],
      { capture: true },
    );
    releaseCommitSha = createdCommitSha;
    releaseTreeSha = preCommitStagedTreeSha;
    preCommitStagedTreeSha = null;

    assertVerifiedCommitState(
      exec,
      releaseCommitSha,
      releaseTreeSha,
      'immediately after release commit',
      'Working tree is not clean after creating release commit. Aborting release without publishing.',
    );

    exec('npm', ['run', 'verify'], { timeout: RELEASE_VERIFY_TIMEOUT_MS });
    assertVerifiedCommitState(
      exec,
      releaseCommitSha,
      releaseTreeSha,
      'during release verification',
      'Working tree changed during release verification. Aborting release without publishing.',
    );

    exec('npm', ['run', 'ios:check'], {
      env: { ...env, TURNLEAF_REUSE_WEB_BUILD: 'true' },
      timeout: RELEASE_IOS_CHECK_TIMEOUT_MS,
    });
    assertVerifiedCommitState(
      exec,
      releaseCommitSha,
      releaseTreeSha,
      'during release verification',
      'Working tree changed during release verification. Aborting release without publishing.',
    );
    verifiedCommitSha = releaseCommitSha;

    const taggerIdent = exec('git', ['var', 'GIT_COMMITTER_IDENT'], { capture: true }).trim();
    const tagPayload = [
      `object ${verifiedCommitSha}`,
      'type commit',
      `tag ${tag}`,
      `tagger ${taggerIdent}`,
      '',
      `Release ${tag}`,
      '',
    ].join('\n');
    const tagObjectSha = assertValidObjectSha(
      exec('git', ['mktag'], { capture: true, input: tagPayload }).trim(),
      `tag object ${tag}`,
    );

    assertVerifiedCommitState(
      exec,
      verifiedCommitSha,
      releaseTreeSha,
      'before creating release tag',
      'Working tree changed before creating release tag. Aborting release without publishing.',
    );
    exec('git', ['update-ref', '--stdin'], {
      capture: true,
      input: `verify refs/heads/master ${verifiedCommitSha}\nupdate refs/tags/${tag} ${tagObjectSha} ${ZERO_OID}\n`,
    });
    createdTagObjectSha = tagObjectSha;

    assertVerifiedCommitState(
      exec,
      verifiedCommitSha,
      releaseTreeSha,
      'before release push',
      'Working tree changed before release push. Aborting release without publishing.',
    );
    const currentTagRefSha = exec('git', ['rev-parse', '--verify', `refs/tags/${tag}`], {
      capture: true,
    }).trim();
    const currentTagType = exec('git', ['cat-file', '-t', currentTagRefSha], {
      capture: true,
    }).trim();
    const currentTaggedCommitSha = exec(
      'git',
      ['rev-parse', '--verify', `${currentTagRefSha}^{commit}`],
      { capture: true },
    ).trim();
    if (
      currentTagRefSha !== createdTagObjectSha ||
      currentTagType !== 'tag' ||
      currentTaggedCommitSha !== verifiedCommitSha
    ) {
      throw new Error(
        `Tag ${tag} drifted before push (expected tag object ${createdTagObjectSha.slice(0, 7)} -> ${verifiedCommitSha.slice(0, 7)}, found ${currentTagType} ${currentTagRefSha.slice(0, 7)} -> ${currentTaggedCommitSha.slice(0, 7)}). Aborting release without publishing.`,
      );
    }

    try {
      exec(
        'git',
        [
          'push',
          '--atomic',
          `--force-with-lease=refs/heads/master:${baseHeadSha}`,
          `--force-with-lease=refs/tags/${tag}:`,
          'origin',
          `${verifiedCommitSha}:refs/heads/master`,
          `${createdTagObjectSha}:refs/tags/${tag}`,
        ],
        { timeout: RELEASE_GIT_PUSH_TIMEOUT_MS },
      );
    } catch (pushError) {
      preserveLocalReleaseState = true;
      const remoteState = inspectRemoteReleaseState({
        exec,
        tag,
        baseHeadSha,
        verifiedCommitSha,
        createdTagObjectSha,
      });
      if (remoteState.status === 'published') {
        const baseMessage = pushError instanceof Error ? pushError.message : String(pushError);
        throw new Error(
          `${baseMessage} Remote origin already accepted master (${verifiedCommitSha.slice(0, 7)}) and ${tag} (${createdTagObjectSha.slice(0, 7)}); preserved local release commit and tag without rollback.`,
          { cause: pushError },
        );
      }
      if (remoteState.status !== 'not_published') {
        const baseMessage = pushError instanceof Error ? pushError.message : String(pushError);
        throw new Error(
          `${baseMessage} Remote release state is ${remoteState.status} (${remoteState.reason}); preserved local release commit and tag without rollback.`,
          { cause: pushError },
        );
      }
      preserveLocalReleaseState = false;
      throw pushError;
    }
  } catch (error) {
    if (preserveLocalReleaseState) {
      throw error;
    }
    if (createdTagObjectSha !== null) {
      try {
        exec('git', ['update-ref', '-d', `refs/tags/${tag}`, createdTagObjectSha], {
          capture: true,
        });
      } catch {
        // Preserve original release failure and any concurrent tag replacement.
      }
    }

    let rolledBack;
    if (releaseCommitSha !== null && releaseTreeSha !== null) {
      rolledBack = tryRollbackPostCommit({
        exec,
        tag,
        baseHeadSha,
        baseTreeSha,
        releaseCommitSha,
        releaseTreeSha,
      });
    } else if (preCommitStagedTreeSha !== null) {
      rolledBack = tryRollbackPreCommitStaged({
        exec,
        baseHeadSha,
        baseTreeSha,
        preCommitStagedTreeSha,
      });
    } else {
      rolledBack = tryRollbackPreCommitUnstaged({
        exec,
        root,
        baseHeadSha,
        baseTreeSha,
        baselineManaged,
      });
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
  return {
    dryRun: false,
    previousVersion: currentVersion,
    nextVersion,
    tag,
    commitSha: verifiedCommitSha,
    tagObjectSha: createdTagObjectSha,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
