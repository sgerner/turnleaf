import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

export function bumpSemver(currentVersion, bump) {
  const match = SEMVER_PATTERN.exec(String(currentVersion ?? '').trim());
  if (!match) {
    throw new Error(`Invalid SemVer version "${currentVersion}". Expected X.Y.Z.`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (SEMVER_PATTERN.test(String(bump ?? ''))) return String(bump);

  throw new Error(
    `Invalid bump "${bump}". Use "patch", "minor", "major", or an explicit X.Y.Z version.`,
  );
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    ...options,
  });
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const positional = args.filter((arg) => arg !== '--dry-run');
  const bump = positional[0];

  if (!bump) {
    console.error('Usage: npm run release:cut -- <patch|minor|major|X.Y.Z> [--dry-run]');
    process.exit(1);
  }

  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const packageJsonPath = resolve(root, 'package.json');
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const nextVersion = bumpSemver(pkg.version, bump);
  const tag = `v${nextVersion}`;

  if (dryRun) {
    console.log(`[dry-run] Would bump ${pkg.version} -> ${nextVersion} and tag ${tag}`);
    return;
  }

  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
  if (branch !== 'master') {
    throw new Error(`Releases must be cut from master (current branch: ${branch}).`);
  }

  const dirty = run('git', ['status', '--porcelain'], { capture: true }).trim();
  if (dirty) {
    throw new Error('Working tree is not clean. Commit or stash changes before cutting a release.');
  }

  pkg.version = nextVersion;
  writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);

  run('npm', ['run', 'release:finalize']);
  run('npm', ['run', 'ios:sync']);
  run('npx', ['prettier', '--write', 'package.json', 'RELEASE_NOTES.md']);

  run('git', [
    'add',
    'package.json',
    'RELEASE_NOTES.md',
    'ios/App/App.xcodeproj/project.pbxproj',
    'ios/App/CapApp-SPM/Package.swift',
  ]);
  run('git', ['commit', '--no-verify', '-m', `chore(release): ${tag}`]);
  run('git', ['tag', '-a', tag, '-m', `Release ${tag}`]);
  run('git', ['push', 'origin', 'master', tag]);

  console.log(`Cut and pushed release ${tag}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
