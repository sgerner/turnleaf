import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseNotes } from './release-notes-source.mjs';

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const FEAT_BULLET_PATTERN = /^-\s+feat(?:\([^)\r\n]+\))?!?\s*:/i;
const FIX_BULLET_PATTERN = /^-\s+fix(?:\([^)\r\n]+\))?!?\s*:/i;
const RELEASE_CHORE_BULLET_PATTERN = /^-\s+chore\(release\):/i;
const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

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

  const branch = exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
  if (branch !== 'master') {
    throw new Error(`Releases must be cut from master (current branch: ${branch}).`);
  }

  const dirty = exec('git', ['status', '--porcelain'], { capture: true }).trim();
  if (dirty) {
    throw new Error('Working tree is not clean. Commit or stash changes before cutting a release.');
  }

  exec('git', ['fetch', '--no-tags', 'origin'], { capture: true });

  const headSha = exec('git', ['rev-parse', 'HEAD'], { capture: true }).trim();
  const originMasterSha = exec('git', ['rev-parse', 'refs/remotes/origin/master'], {
    capture: true,
  }).trim();
  if (headSha !== originMasterSha) {
    throw new Error(
      `Local master (${headSha.slice(0, 7)}) is out of sync with origin/master (${originMasterSha.slice(0, 7)}). Pull or reconcile before cutting a release.`,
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

  if (dryRun) {
    log(`[dry-run] Would bump ${currentVersion} -> ${nextVersion} and tag ${tag}`);
    return { dryRun: true, previousVersion: currentVersion, nextVersion, tag };
  }

  let tagCreated = false;
  try {
    pkg.version = nextVersion;
    writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);

    exec('npm', ['run', 'release:finalize']);
    exec('npm', ['run', 'ios:sync']);
    exec('npx', ['prettier', '--write', 'package.json', 'RELEASE_NOTES.md']);

    exec('git', [
      'add',
      'package.json',
      'RELEASE_NOTES.md',
      'ios/App/App.xcodeproj/project.pbxproj',
      'ios/App/CapApp-SPM/Package.swift',
    ]);
    exec('git', [
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--no-verify',
      '-m',
      `chore(release): ${tag}`,
    ]);

    exec('npm', ['run', 'verify']);
    exec('npm', ['run', 'ios:check'], {
      env: { ...env, TURNLEAF_REUSE_WEB_BUILD: 'true' },
    });

    exec('git', ['tag', '-a', tag, '-m', `Release ${tag}`]);
    tagCreated = true;
    exec('git', ['push', '--atomic', 'origin', 'master', `refs/tags/${tag}`]);
  } catch (error) {
    if (tagCreated) {
      try {
        exec('git', ['tag', '-d', tag], { capture: true });
      } catch {
        // Preserve original release failure if tag cleanup fails.
      }
    }
    try {
      exec('git', ['reset', '--hard', headSha], { capture: true });
    } catch {
      // Preserve original release failure if reset fails.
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
