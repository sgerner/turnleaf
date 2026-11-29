import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const projectRoot = dirname(scriptDirectory);

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const ALL_ZERO_SHA_PATTERN = /^0+$/;
const CAPACITOR_CONFIG_PATTERN = /^capacitor\.config\.[A-Za-z0-9]+$/;
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

export function normalizeRepoPath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function isIosRelatedPackageName(packageName) {
  const normalized = String(packageName ?? '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized === '@capacitor/android') {
    return false;
  }
  return normalized.includes('capacitor');
}

export function extractNodeModulesPackageName(lockfileKey) {
  const normalized = normalizeRepoPath(lockfileKey);
  if (!normalized) {
    return '';
  }
  const marker = 'node_modules/';
  const lastIndex = normalized.lastIndexOf(marker);
  if (lastIndex === -1) {
    return '';
  }
  return normalized.slice(lastIndex + marker.length);
}

export function classifyChangedPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath) {
    return null;
  }

  if (filePath === 'ios' || filePath.startsWith('ios/')) {
    return `ios path (${filePath})`;
  }

  if (CAPACITOR_CONFIG_PATTERN.test(filePath)) {
    return `Capacitor config (${filePath})`;
  }

  if (
    filePath.startsWith('scripts/ios-') ||
    filePath.startsWith('scripts/detect-ios-changes') ||
    filePath === 'scripts/run-command.mjs'
  ) {
    return `iOS script (${filePath})`;
  }

  if (filePath.startsWith('.github/workflows/')) {
    return `workflow (${filePath})`;
  }

  return null;
}

function collectCapacitorOverrides(node, prefix = '', target = {}) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return target;
  }

  for (const key of Object.keys(node).sort()) {
    const value = node[key];
    const nextPath = prefix ? `${prefix}>${key}` : key;
    if (isIosRelatedPackageName(key) && (typeof value === 'string' || value === null)) {
      target[nextPath] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      collectCapacitorOverrides(value, nextPath, target);
    }
  }

  return target;
}

export function extractPackageJsonIosSnapshot(packageJson) {
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
    throw new Error('Expected package.json root to be a JSON object.');
  }

  const capacitorPackages = {};
  for (const section of DEPENDENCY_SECTIONS) {
    const entries = packageJson[section];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      continue;
    }
    for (const name of Object.keys(entries).sort()) {
      if (isIosRelatedPackageName(name)) {
        capacitorPackages[`${section}:${name}`] = entries[name];
      }
    }
  }

  const iosScripts = {};
  if (
    packageJson.scripts &&
    typeof packageJson.scripts === 'object' &&
    !Array.isArray(packageJson.scripts)
  ) {
    for (const scriptName of Object.keys(packageJson.scripts).sort()) {
      if (scriptName === 'cap:sync' || scriptName.startsWith('ios:')) {
        iosScripts[scriptName] = packageJson.scripts[scriptName];
      }
    }
  }

  return {
    version: typeof packageJson.version === 'string' ? packageJson.version : null,
    capacitorPackages,
    capacitorOverrides: collectCapacitorOverrides(packageJson.overrides),
    iosScripts,
  };
}

function collectLegacyLockDependencies(dependencies, prefix = '', target = {}) {
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    return target;
  }

  for (const name of Object.keys(dependencies).sort()) {
    const entry = dependencies[name];
    const entryPath = prefix ? `${prefix}>${name}` : name;
    if (isIosRelatedPackageName(name) && entry && typeof entry === 'object') {
      target[entryPath] = {
        version: entry.version ?? null,
        resolved: entry.resolved ?? null,
        integrity: entry.integrity ?? null,
      };
    }
    if (entry && typeof entry === 'object' && entry.dependencies) {
      collectLegacyLockDependencies(entry.dependencies, entryPath, target);
    }
  }

  return target;
}

export function extractPackageLockIosSnapshot(packageLock) {
  if (!packageLock || typeof packageLock !== 'object' || Array.isArray(packageLock)) {
    throw new Error('Expected package-lock.json root to be a JSON object.');
  }

  const rootPackages = {};
  const resolvedPackages = {};

  if (
    packageLock.packages &&
    typeof packageLock.packages === 'object' &&
    !Array.isArray(packageLock.packages)
  ) {
    const rootEntry = packageLock.packages[''];
    if (rootEntry && typeof rootEntry === 'object' && !Array.isArray(rootEntry)) {
      for (const section of DEPENDENCY_SECTIONS) {
        const entries = rootEntry[section];
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
          continue;
        }
        for (const name of Object.keys(entries).sort()) {
          if (isIosRelatedPackageName(name)) {
            rootPackages[`${section}:${name}`] = entries[name];
          }
        }
      }
    }

    for (const key of Object.keys(packageLock.packages).sort()) {
      if (!key) continue;
      const packageName = extractNodeModulesPackageName(key);
      if (!isIosRelatedPackageName(packageName)) {
        continue;
      }
      const info = packageLock.packages[key];
      if (!info || typeof info !== 'object' || Array.isArray(info)) {
        continue;
      }
      resolvedPackages[key] = {
        version: info.version ?? null,
        resolved: info.resolved ?? null,
        integrity: info.integrity ?? null,
        link: info.link ?? false,
      };
    }
  }

  const legacyDependencies =
    Object.keys(resolvedPackages).length === 0
      ? collectLegacyLockDependencies(packageLock.dependencies)
      : {};

  return {
    version: typeof packageLock.version === 'string' ? packageLock.version : null,
    rootPackages,
    resolvedPackages,
    legacyDependencies,
  };
}

export function compareManifestIosSnapshots(baseRaw, headRaw, kind) {
  if (baseRaw === null || headRaw === null) {
    return {
      changed: true,
      reason: `${kind} missing at diff endpoint`,
    };
  }

  let baseParsed;
  let headParsed;
  try {
    baseParsed = JSON.parse(baseRaw);
    headParsed = JSON.parse(headRaw);
  } catch {
    return {
      changed: true,
      reason: `unable to parse ${kind} JSON across diff`,
    };
  }

  try {
    const extractor =
      kind === 'package.json' ? extractPackageJsonIosSnapshot : extractPackageLockIosSnapshot;
    const baseSnapshot = extractor(baseParsed);
    const headSnapshot = extractor(headParsed);

    if (JSON.stringify(baseSnapshot) !== JSON.stringify(headSnapshot)) {
      return {
        changed: true,
        reason: `Capacitor or iOS manifest version changed in ${kind}`,
      };
    }

    return {
      changed: false,
      reason: `no Capacitor or iOS version changes in ${kind}`,
    };
  } catch {
    return {
      changed: true,
      reason: `unable to inspect ${kind} across diff`,
    };
  }
}

function runGit(args, { cwd = projectRoot, execFileSyncImpl = execFileSync } = {}) {
  return execFileSyncImpl('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveCommit(
  ref,
  { cwd = projectRoot, execFileSyncImpl = execFileSync, allowFetch = true } = {},
) {
  const candidate = String(ref ?? '').trim();
  if (!candidate || ALL_ZERO_SHA_PATTERN.test(candidate)) {
    return null;
  }

  try {
    return runGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd,
      execFileSyncImpl,
    }).trim();
  } catch {
    if (!allowFetch || !COMMIT_SHA_PATTERN.test(candidate)) {
      return null;
    }
  }

  try {
    runGit(['fetch', '--no-tags', '--quiet', '--depth=100', 'origin', candidate], {
      cwd,
      execFileSyncImpl,
    });
    return runGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd,
      execFileSyncImpl,
    }).trim();
  } catch {
    return null;
  }
}

function readGitFileAtRevision(
  revision,
  filePath,
  { cwd = projectRoot, execFileSyncImpl = execFileSync } = {},
) {
  try {
    return runGit(['show', `${revision}:${filePath}`], { cwd, execFileSyncImpl });
  } catch {
    return null;
  }
}

export function parseCliArgs(argv = []) {
  let baseRef = null;
  let headRef = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base' && index + 1 < argv.length) {
      baseRef = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length);
    } else if (arg === '--head' && index + 1 < argv.length) {
      headRef = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--head=')) {
      headRef = arg.slice('--head='.length);
    }
  }

  return { baseRef, headRef };
}

export function evaluateChangedFiles(
  changedFiles,
  { readRevisionFile = () => null, baseCommit, headCommit } = {},
) {
  const triggers = [];
  let packageJsonChanged = false;
  let packageLockChanged = false;

  for (const rawFile of changedFiles) {
    const normalized = normalizeRepoPath(rawFile);
    if (!normalized) continue;

    const directTrigger = classifyChangedPath(normalized);
    if (directTrigger) {
      triggers.push(directTrigger);
      continue;
    }

    if (normalized === 'package.json') {
      packageJsonChanged = true;
    } else if (normalized === 'package-lock.json') {
      packageLockChanged = true;
    }
  }

  if (triggers.length > 0) {
    return {
      iosChanged: true,
      reason: `matched ${triggers.slice(0, 5).join(', ')}`,
    };
  }

  if (packageJsonChanged) {
    const pkgCheck = compareManifestIosSnapshots(
      readRevisionFile(baseCommit, 'package.json'),
      readRevisionFile(headCommit, 'package.json'),
      'package.json',
    );
    if (pkgCheck.changed) {
      return {
        iosChanged: true,
        reason: pkgCheck.reason,
      };
    }
  }

  if (packageLockChanged) {
    const lockCheck = compareManifestIosSnapshots(
      readRevisionFile(baseCommit, 'package-lock.json'),
      readRevisionFile(headCommit, 'package-lock.json'),
      'package-lock.json',
    );
    if (lockCheck.changed) {
      return {
        iosChanged: true,
        reason: lockCheck.reason,
      };
    }
  }

  return {
    iosChanged: false,
    reason: `no iOS, Capacitor, script, or workflow changes across ${changedFiles.length} changed file(s)`,
  };
}

export function detectIosChanges({
  env = process.env,
  argv = [],
  cwd = projectRoot,
  execFileSyncImpl = execFileSync,
  allowFetch = true,
} = {}) {
  const cli = parseCliArgs(argv);
  const eventName = String(env.GITHUB_EVENT_NAME ?? '').trim();

  if (!cli.baseRef) {
    if (eventName === 'workflow_dispatch') {
      return {
        iosChanged: true,
        reason: 'workflow_dispatch event defaults to true',
      };
    }

    if (eventName === 'schedule') {
      return {
        iosChanged: true,
        reason: 'schedule event defaults to true',
      };
    }
  }

  let rawBaseRef = cli.baseRef;
  let rawHeadRef = cli.headRef || env.HEAD_SHA || env.GITHUB_SHA || 'HEAD';
  let useMergeBase = false;

  if (!rawBaseRef) {
    if (eventName === 'pull_request') {
      rawBaseRef = env.PULL_REQUEST_BASE_SHA ?? '';
      rawHeadRef = env.PULL_REQUEST_HEAD_SHA || rawHeadRef;
      useMergeBase = true;
    } else if (eventName === 'push') {
      rawBaseRef = env.PUSH_BEFORE_SHA ?? '';
    } else {
      return {
        iosChanged: true,
        reason: `missing diff base for event "${eventName || 'unknown'}"`,
      };
    }
  }

  if (!rawBaseRef || ALL_ZERO_SHA_PATTERN.test(String(rawBaseRef).trim())) {
    return {
      iosChanged: true,
      reason: 'missing diff base SHA',
    };
  }

  const resolvedBase = resolveCommit(rawBaseRef, { cwd, execFileSyncImpl, allowFetch });
  if (!resolvedBase) {
    return {
      iosChanged: true,
      reason: `unable to resolve diff base "${rawBaseRef}"`,
    };
  }

  const resolvedHead = resolveCommit(rawHeadRef, { cwd, execFileSyncImpl, allowFetch });
  if (!resolvedHead) {
    return {
      iosChanged: true,
      reason: `unable to resolve diff head "${rawHeadRef}"`,
    };
  }

  let diffBase = resolvedBase;
  if (useMergeBase) {
    try {
      const mergeBase = runGit(['merge-base', resolvedBase, resolvedHead], {
        cwd,
        execFileSyncImpl,
      }).trim();
      if (!mergeBase) {
        return {
          iosChanged: true,
          reason: `missing merge-base between ${resolvedBase} and ${resolvedHead}`,
        };
      }
      diffBase = mergeBase;
    } catch {
      return {
        iosChanged: true,
        reason: `unable to compute merge-base between ${resolvedBase} and ${resolvedHead}`,
      };
    }
  }

  let diffOutput;
  try {
    diffOutput = runGit(['diff', '-z', '--name-only', '--no-renames', diffBase, resolvedHead], {
      cwd,
      execFileSyncImpl,
    });
  } catch {
    return {
      iosChanged: true,
      reason: `git diff failed between ${diffBase} and ${resolvedHead}`,
    };
  }

  const changedFiles = diffOutput.split('\0').filter(Boolean);
  return evaluateChangedFiles(changedFiles, {
    baseCommit: diffBase,
    headCommit: resolvedHead,
    readRevisionFile: (revision, filePath) =>
      readGitFileAtRevision(revision, filePath, { cwd, execFileSyncImpl }),
  });
}

export function runCli({
  env = process.env,
  argv = process.argv.slice(2),
  cwd = projectRoot,
  execFileSyncImpl = execFileSync,
  appendFileSyncImpl = appendFileSync,
  log = console.log,
} = {}) {
  const result = detectIosChanges({ env, argv, cwd, execFileSyncImpl });
  const serialized = result.iosChanged ? 'true' : 'false';

  if (env.GITHUB_OUTPUT) {
    appendFileSyncImpl(env.GITHUB_OUTPUT, `ios_changed=${serialized}\n`, 'utf8');
  }

  log(`iOS changes detected (${serialized}): ${result.reason}.`);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
