import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const projectRoot = dirname(scriptDirectory);

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
export const GIT_COMMAND_TIMEOUT_MS = 30_000;
const GITHUB_API_TIMEOUT_MS = 10_000;
const DEFAULT_PUSH_WORKFLOW_FILE = 'ci.yml';
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const ALL_ZERO_SHA_PATTERN = /^0+$/;
const REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CAPACITOR_CONFIG_PATTERN = /^capacitor\.config\.[A-Za-z0-9]+$/;
const PACKAGE_SWIFT_REPO_PATH = 'ios/App/CapApp-SPM/Package.swift';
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

function isAndroidOnlyPackageName(packageName) {
  const normalized = String(packageName ?? '')
    .trim()
    .toLowerCase();
  if (!normalized) {
    return false;
  }
  return (
    normalized === '@capacitor/android' ||
    normalized === 'cordova-android' ||
    normalized.startsWith('cordova-plugin-android-')
  );
}

export function isIosRelatedPackageName(packageName, extraIosPackageNames = null) {
  const normalized = String(packageName ?? '')
    .trim()
    .toLowerCase();
  if (!normalized || isAndroidOnlyPackageName(normalized)) {
    return false;
  }
  if (extraIosPackageNames?.has(normalized)) {
    return true;
  }
  if (normalized.includes('capacitor')) {
    return true;
  }
  if (
    normalized === 'cordova-ios' ||
    normalized.startsWith('cordova-plugin-') ||
    normalized.startsWith('@cordova/') ||
    /(?:^|\/)cordova-plugin-/.test(normalized)
  ) {
    return true;
  }
  if (
    normalized.startsWith('@ionic/') ||
    normalized.startsWith('@ionic-native/') ||
    normalized.startsWith('@awesome-cordova-plugins/') ||
    normalized.startsWith('ionic-plugin-')
  ) {
    return true;
  }
  return false;
}

export function extractNodeModulesPackageChain(lockfileKey) {
  const normalized = normalizeRepoPath(lockfileKey);
  if (!normalized || !normalized.startsWith('node_modules/')) {
    return [];
  }
  return normalized
    .slice('node_modules/'.length)
    .split('/node_modules/')
    .map((segment) => segment.trim())
    .filter(Boolean);
}

export function extractNodeModulesPackageName(lockfileKey) {
  const chain = extractNodeModulesPackageChain(lockfileKey);
  if (chain.length > 0) {
    return chain[chain.length - 1];
  }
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

function extractPackageSwiftNodeModuleKeys(packageSwiftContent) {
  const keys = new Set();
  const normalizedSource = String(packageSwiftContent ?? '').replace(/\r\n?/g, '\n');
  const pattern = /\bpath:\s*"([^"]+)"/g;
  for (const match of normalizedSource.matchAll(pattern)) {
    const normalized = posix.normalize(match[1].replaceAll('\\', '/'));
    const nodeModulesIndex = normalized.indexOf('node_modules/');
    if (nodeModulesIndex !== -1) {
      keys.add(normalized.slice(nodeModulesIndex));
    }
  }
  return keys;
}

function extractExtraIosPackageNames(packageSwiftContent) {
  const names = new Set();
  for (const key of extractPackageSwiftNodeModuleKeys(packageSwiftContent)) {
    const leaf = extractNodeModulesPackageName(key).toLowerCase();
    if (leaf && !isAndroidOnlyPackageName(leaf)) {
      names.add(leaf);
    }
  }
  return names;
}

function extractOverridePackageName(rawSpec) {
  const trimmed = String(rawSpec ?? '').trim();
  if (!trimmed || trimmed === '.') {
    return '';
  }
  if (trimmed.startsWith('@')) {
    const versionAtIndex = trimmed.indexOf('@', 1);
    return versionAtIndex === -1 ? trimmed : trimmed.slice(0, versionAtIndex);
  }
  const versionAtIndex = trimmed.indexOf('@');
  return versionAtIndex === -1 ? trimmed : trimmed.slice(0, versionAtIndex);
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

  if (filePath === '.nvmrc' || filePath === '.node-version') {
    return `Node version (${filePath})`;
  }

  if (
    filePath.startsWith('scripts/ios-') ||
    filePath.startsWith('scripts/capacitor-') ||
    filePath.startsWith('scripts/check-capacitor-manifests') ||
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

function collectCapacitorOverrides(
  node,
  { prefix = '', target = {}, ancestorMatched = false, extraIosPackageNames = null } = {},
) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return target;
  }

  for (const key of Object.keys(node).sort()) {
    const value = node[key];
    const nextPath = prefix ? `${prefix}>${key}` : key;
    const pkgName = extractOverridePackageName(key);
    if (isAndroidOnlyPackageName(pkgName)) {
      continue;
    }
    const keyMatched = ancestorMatched || isIosRelatedPackageName(pkgName, extraIosPackageNames);
    if (keyMatched && (typeof value === 'string' || value === null)) {
      target[nextPath] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      collectCapacitorOverrides(value, {
        prefix: nextPath,
        target,
        ancestorMatched: keyMatched,
        extraIosPackageNames,
      });
    }
  }

  return target;
}

export function extractPackageJsonIosSnapshot(packageJson, { packageSwiftContent = '' } = {}) {
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
    throw new Error('Expected package.json root to be a JSON object.');
  }

  const extraIosPackageNames = extractExtraIosPackageNames(packageSwiftContent);
  const capacitorPackages = {};
  for (const section of DEPENDENCY_SECTIONS) {
    const entries = packageJson[section];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      continue;
    }
    for (const name of Object.keys(entries).sort()) {
      if (isIosRelatedPackageName(name, extraIosPackageNames)) {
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
      if (
        scriptName === 'cap:sync' ||
        scriptName === 'cap:check' ||
        scriptName.startsWith('ios:')
      ) {
        iosScripts[scriptName] = packageJson.scripts[scriptName];
      }
    }
  }

  return {
    version: typeof packageJson.version === 'string' ? packageJson.version : null,
    capacitorPackages,
    capacitorOverrides: collectCapacitorOverrides(packageJson.overrides, {
      extraIosPackageNames,
    }),
    iosScripts,
  };
}

function resolveLockPackagePath(packages, fromDir, dependencyName) {
  let current = fromDir;
  while (true) {
    const candidate = current
      ? `${current}/node_modules/${dependencyName}`
      : `node_modules/${dependencyName}`;
    if (Object.hasOwn(packages, candidate)) {
      return candidate;
    }
    if (!current) {
      return null;
    }
    const nestedIndex = current.lastIndexOf('/node_modules/');
    current = nestedIndex === -1 ? '' : current.slice(0, nestedIndex);
  }
}

function hasIosPluginMetadata(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  if (entry.capacitor && typeof entry.capacitor === 'object' && entry.capacitor.ios) {
    return true;
  }
  if (entry.cordova && typeof entry.cordova === 'object') {
    const platforms = entry.cordova.platforms;
    if (Array.isArray(platforms)) {
      return platforms.some((platform) => String(platform ?? '').toLowerCase() === 'ios');
    }
  }
  return false;
}

function isDirectIosLockfileKey(key, entry, localSpmPackageKeys, extraIosPackageNames) {
  const chain = extractNodeModulesPackageChain(key);
  if (chain.length === 0) {
    return false;
  }
  const leafName = chain[chain.length - 1];
  if (isAndroidOnlyPackageName(leafName)) {
    return false;
  }

  for (const spmKey of localSpmPackageKeys) {
    if (key === spmKey || key.startsWith(`${spmKey}/node_modules/`)) {
      return true;
    }
  }

  if (chain.some((segment) => isIosRelatedPackageName(segment, extraIosPackageNames))) {
    return true;
  }

  return hasIosPluginMetadata(entry);
}

function collectTransitiveIosLockfileKeys(packages, localSpmPackageKeys, extraIosPackageNames) {
  const trackedKeys = new Set();
  const queue = [];

  const enqueue = (lockKey) => {
    if (!lockKey || trackedKeys.has(lockKey) || !Object.hasOwn(packages, lockKey)) {
      return;
    }
    const leafName = extractNodeModulesPackageName(lockKey);
    if (isAndroidOnlyPackageName(leafName)) {
      return;
    }
    trackedKeys.add(lockKey);
    queue.push(lockKey);
  };

  const rootEntry = packages[''];
  if (rootEntry && typeof rootEntry === 'object' && !Array.isArray(rootEntry)) {
    for (const section of DEPENDENCY_SECTIONS) {
      const entries = rootEntry[section];
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
        continue;
      }
      for (const name of Object.keys(entries)) {
        if (isIosRelatedPackageName(name, extraIosPackageNames)) {
          const resolved = resolveLockPackagePath(packages, '', name);
          if (resolved) {
            enqueue(resolved);
          }
        }
      }
    }
  }

  for (const spmKey of localSpmPackageKeys) {
    enqueue(spmKey);
  }

  for (const key of Object.keys(packages)) {
    if (!key) continue;
    if (isDirectIosLockfileKey(key, packages[key], localSpmPackageKeys, extraIosPackageNames)) {
      enqueue(key);
    }
  }

  while (queue.length > 0) {
    const currentKey = queue.shift();
    const entry = packages[currentKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }

    if (typeof entry.resolved === 'string' && entry.link === true) {
      const linkedKey = normalizeRepoPath(entry.resolved);
      if (linkedKey) {
        enqueue(linkedKey);
      }
    }

    const dependencyNames = new Set([
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.optionalDependencies ?? {}),
    ]);

    if (entry.peerDependencies && typeof entry.peerDependencies === 'object') {
      for (const peerName of Object.keys(entry.peerDependencies)) {
        if (entry.peerDependenciesMeta?.[peerName]?.optional === true) {
          continue;
        }
        dependencyNames.add(peerName);
      }
    }

    for (const depName of dependencyNames) {
      if (isAndroidOnlyPackageName(depName)) {
        continue;
      }
      const resolvedKey = resolveLockPackagePath(packages, currentKey, depName);
      if (resolvedKey) {
        enqueue(resolvedKey);
      }
    }
  }

  if (trackedKeys.size > 0) {
    const seedPrefixes = [...trackedKeys].map((key) => `${key}/node_modules/`);
    for (const key of Object.keys(packages)) {
      if (!key || trackedKeys.has(key)) continue;
      const leafName = extractNodeModulesPackageName(key);
      if (isAndroidOnlyPackageName(leafName)) continue;
      if (seedPrefixes.some((prefix) => key.startsWith(prefix))) {
        trackedKeys.add(key);
      }
    }
  }

  return trackedKeys;
}

export function extractPackageLockIosSnapshot(
  packageLock,
  { packageSwiftContent = '', packageJson = null } = {},
) {
  if (!packageLock || typeof packageLock !== 'object' || Array.isArray(packageLock)) {
    throw new Error('Expected package-lock.json root to be a JSON object.');
  }

  if (
    !packageLock.packages ||
    typeof packageLock.packages !== 'object' ||
    Array.isArray(packageLock.packages)
  ) {
    throw new Error('Expected a modern package-lock.json packages map.');
  }

  const localSpmPackageKeys = extractPackageSwiftNodeModuleKeys(packageSwiftContent);
  const extraIosPackageNames = extractExtraIosPackageNames(packageSwiftContent);
  const rootPackages = {};
  const resolvedPackages = {};

  const rootEntry = packageLock.packages[''];
  if (rootEntry && typeof rootEntry === 'object' && !Array.isArray(rootEntry)) {
    for (const section of DEPENDENCY_SECTIONS) {
      const entries = rootEntry[section];
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
        continue;
      }
      for (const name of Object.keys(entries).sort()) {
        if (isIosRelatedPackageName(name, extraIosPackageNames)) {
          rootPackages[`${section}:${name}`] = entries[name];
        }
      }
    }
  }

  const trackedKeys = collectTransitiveIosLockfileKeys(
    packageLock.packages,
    localSpmPackageKeys,
    extraIosPackageNames,
  );

  for (const key of [...trackedKeys].sort()) {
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

  const hasPackageJson = Boolean(
    packageJson && typeof packageJson === 'object' && !Array.isArray(packageJson),
  );
  const fallbackVersion =
    typeof packageLock.version === 'string'
      ? packageLock.version
      : rootEntry &&
          typeof rootEntry === 'object' &&
          !Array.isArray(rootEntry) &&
          typeof rootEntry.version === 'string'
        ? rootEntry.version
        : null;

  return {
    version: hasPackageJson ? null : fallbackVersion,
    rootPackages,
    resolvedPackages,
  };
}

export function compareManifestIosSnapshots(
  baseRaw,
  headRaw,
  kind,
  {
    basePackageSwift = '',
    headPackageSwift = '',
    basePackageJson = null,
    headPackageJson = null,
  } = {},
) {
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
    const baseSnapshot =
      kind === 'package.json'
        ? extractPackageJsonIosSnapshot(baseParsed, {
            packageSwiftContent: basePackageSwift ?? '',
          })
        : extractPackageLockIosSnapshot(baseParsed, {
            packageSwiftContent: basePackageSwift ?? '',
            packageJson: basePackageJson,
          });
    const headSnapshot =
      kind === 'package.json'
        ? extractPackageJsonIosSnapshot(headParsed, {
            packageSwiftContent: headPackageSwift ?? '',
          })
        : extractPackageLockIosSnapshot(headParsed, {
            packageSwiftContent: headPackageSwift ?? '',
            packageJson: headPackageJson,
          });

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

function runGit(
  args,
  { cwd = projectRoot, execFileSyncImpl = execFileSync, timeout = GIT_COMMAND_TIMEOUT_MS } = {},
) {
  return execFileSyncImpl('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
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

function isAncestorCommit(
  ancestorCommit,
  descendantCommit,
  { cwd = projectRoot, execFileSyncImpl = execFileSync } = {},
) {
  try {
    runGit(['merge-base', '--is-ancestor', ancestorCommit, descendantCommit], {
      cwd,
      execFileSyncImpl,
    });
    return true;
  } catch {
    return false;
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

function resolvePushBranchName(env = {}) {
  const explicitBranch = String(env.GITHUB_BRANCH ?? env.GITHUB_REF_NAME ?? '').trim();
  if (explicitBranch) {
    return explicitBranch;
  }
  const fullRef = String(env.GITHUB_REF ?? '').trim();
  if (fullRef.startsWith('refs/heads/')) {
    return fullRef.slice('refs/heads/'.length).trim();
  }
  return '';
}

export async function fetchLastPassingPushSha({
  env = process.env,
  headCommit = '',
  fetchImpl = globalThis.fetch,
  apiTimeoutMs = GITHUB_API_TIMEOUT_MS,
} = {}) {
  const token = String(env.GITHUB_TOKEN ?? env.GH_TOKEN ?? '').trim();
  if (!token) {
    return {
      ok: false,
      sha: null,
      reason: 'missing GITHUB_TOKEN for push history lookup',
    };
  }

  const repository = String(env.GITHUB_REPOSITORY ?? '').trim();
  if (!REPOSITORY_SLUG_PATTERN.test(repository)) {
    return {
      ok: false,
      sha: null,
      reason: 'missing or invalid GITHUB_REPOSITORY for push history lookup',
    };
  }

  const branch = resolvePushBranchName(env);
  if (!branch) {
    return {
      ok: false,
      sha: null,
      reason: 'missing branch name for push history lookup',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      sha: null,
      reason: 'fetch implementation unavailable for push history lookup',
    };
  }

  if (typeof apiTimeoutMs !== 'number' || !Number.isFinite(apiTimeoutMs) || apiTimeoutMs <= 0) {
    return {
      ok: false,
      sha: null,
      reason: 'invalid GitHub API timeout for push history lookup',
    };
  }

  const apiBaseUrl = String(env.GITHUB_API_URL || 'https://api.github.com')
    .trim()
    .replace(/\/+$/, '');
  const workflowFile =
    String(env.GITHUB_WORKFLOW_FILE || DEFAULT_PUSH_WORKFLOW_FILE).trim() ||
    DEFAULT_PUSH_WORKFLOW_FILE;
  const currentRunId = String(env.GITHUB_RUN_ID ?? '').trim();
  const normalizedHead = String(headCommit ?? '')
    .trim()
    .toLowerCase();

  const url =
    `${apiBaseUrl}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
    `?branch=${encodeURIComponent(branch)}&event=push&status=success&per_page=20`;

  const controller = new AbortController();
  let timeoutId;
  let timedOut = false;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(`GitHub API push history lookup timed out after ${apiTimeoutMs}ms`));
    }, apiTimeoutMs);
  });

  let payload;
  try {
    const response = await Promise.race([
      fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'turnleaf-detect-ios-changes',
        },
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);

    if (!response || typeof response.ok !== 'boolean') {
      return {
        ok: false,
        sha: null,
        reason: 'invalid response from GitHub API push history lookup',
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        sha: null,
        reason: `GitHub API push history lookup returned HTTP ${response.status}`,
      };
    }

    payload = await Promise.race([response.json(), timeoutPromise]);
  } catch (error) {
    if (timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return {
        ok: false,
        sha: null,
        reason: `GitHub API push history lookup timed out after ${apiTimeoutMs}ms`,
      };
    }
    return {
      ok: false,
      sha: null,
      reason: 'GitHub API push history lookup failed',
    };
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }

  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.workflow_runs)) {
    return {
      ok: false,
      sha: null,
      reason: 'GitHub API push history response missing workflow_runs array',
    };
  }

  for (const run of payload.workflow_runs) {
    if (!run || typeof run !== 'object') {
      continue;
    }
    if (currentRunId && run.id !== undefined && String(run.id) === currentRunId) {
      continue;
    }
    if (run.event !== undefined && run.event !== 'push') {
      continue;
    }
    if (run.conclusion !== undefined && run.conclusion !== 'success') {
      continue;
    }
    if (run.head_branch !== undefined && run.head_branch !== branch) {
      continue;
    }

    const candidateSha = String(run.head_sha ?? '').trim();
    if (!COMMIT_SHA_PATTERN.test(candidateSha) || ALL_ZERO_SHA_PATTERN.test(candidateSha)) {
      continue;
    }
    if (normalizedHead && candidateSha.toLowerCase() === normalizedHead) {
      continue;
    }

    return {
      ok: true,
      sha: candidateSha,
      reason: `matched passing ${workflowFile} push run on "${branch}"`,
    };
  }

  return {
    ok: false,
    sha: null,
    reason: `no passing push workflow run found for ${workflowFile} on branch "${branch}"`,
  };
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

  let basePackageSwift;
  let headPackageSwift;
  const loadPackageSwiftPair = () => {
    if (basePackageSwift === undefined) {
      basePackageSwift = readRevisionFile(baseCommit, PACKAGE_SWIFT_REPO_PATH) ?? '';
      headPackageSwift = readRevisionFile(headCommit, PACKAGE_SWIFT_REPO_PATH) ?? '';
    }
    return { basePackageSwift, headPackageSwift };
  };

  let basePackageJsonRaw;
  let headPackageJsonRaw;
  const loadPackageJsonRawPair = () => {
    if (basePackageJsonRaw === undefined) {
      basePackageJsonRaw = readRevisionFile(baseCommit, 'package.json');
      headPackageJsonRaw = readRevisionFile(headCommit, 'package.json');
    }
    return { basePackageJsonRaw, headPackageJsonRaw };
  };

  if (packageJsonChanged) {
    const swiftPair = loadPackageSwiftPair();
    const { basePackageJsonRaw: basePkgRaw, headPackageJsonRaw: headPkgRaw } =
      loadPackageJsonRawPair();
    const pkgCheck = compareManifestIosSnapshots(basePkgRaw, headPkgRaw, 'package.json', swiftPair);
    if (pkgCheck.changed) {
      return {
        iosChanged: true,
        reason: pkgCheck.reason,
      };
    }
  }

  if (packageLockChanged) {
    const swiftPair = loadPackageSwiftPair();
    const { basePackageJsonRaw: basePkgRaw, headPackageJsonRaw: headPkgRaw } =
      loadPackageJsonRawPair();
    let basePackageJson = null;
    let headPackageJson = null;

    if (basePkgRaw !== null || headPkgRaw !== null) {
      if (basePkgRaw === null || headPkgRaw === null) {
        return {
          iosChanged: true,
          reason: 'package.json missing at diff endpoint',
        };
      }
      try {
        basePackageJson = JSON.parse(basePkgRaw);
        headPackageJson = JSON.parse(headPkgRaw);
      } catch {
        return {
          iosChanged: true,
          reason: 'unable to parse package.json JSON across diff',
        };
      }
      if (
        !basePackageJson ||
        typeof basePackageJson !== 'object' ||
        Array.isArray(basePackageJson) ||
        !headPackageJson ||
        typeof headPackageJson !== 'object' ||
        Array.isArray(headPackageJson)
      ) {
        return {
          iosChanged: true,
          reason: 'unable to inspect package.json across diff',
        };
      }
    }

    const lockCheck = compareManifestIosSnapshots(
      readRevisionFile(baseCommit, 'package-lock.json'),
      readRevisionFile(headCommit, 'package-lock.json'),
      'package-lock.json',
      {
        ...swiftPair,
        basePackageJson,
        headPackageJson,
      },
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

export async function detectIosChanges({
  env = process.env,
  argv = [],
  cwd = projectRoot,
  execFileSyncImpl = execFileSync,
  allowFetch = true,
  fetchImpl = globalThis.fetch,
  apiTimeoutMs = GITHUB_API_TIMEOUT_MS,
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
  let requireAncestorBase = false;

  if (!rawBaseRef && eventName === 'pull_request') {
    rawBaseRef = env.PULL_REQUEST_BASE_SHA ?? '';
    rawHeadRef = env.PULL_REQUEST_HEAD_SHA || rawHeadRef;
    useMergeBase = true;
  }

  const resolvedHead = resolveCommit(rawHeadRef, { cwd, execFileSyncImpl, allowFetch });
  if (!resolvedHead) {
    return {
      iosChanged: true,
      reason: `unable to resolve diff head "${rawHeadRef}"`,
    };
  }

  if (!rawBaseRef) {
    if (eventName === 'push') {
      const lookup = await fetchLastPassingPushSha({
        env,
        headCommit: resolvedHead,
        fetchImpl,
        apiTimeoutMs,
      });
      if (!lookup.ok || !lookup.sha) {
        return {
          iosChanged: true,
          reason: lookup.reason,
        };
      }
      rawBaseRef = lookup.sha;
      requireAncestorBase = true;
    } else if (eventName !== 'pull_request') {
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

  if (
    requireAncestorBase &&
    !isAncestorCommit(resolvedBase, resolvedHead, { cwd, execFileSyncImpl })
  ) {
    return {
      iosChanged: true,
      reason: `last passing push commit ${resolvedBase} is not an ancestor of ${resolvedHead}`,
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

export async function runCli({
  env = process.env,
  argv = process.argv.slice(2),
  cwd = projectRoot,
  execFileSyncImpl = execFileSync,
  appendFileSyncImpl = appendFileSync,
  fetchImpl = globalThis.fetch,
  apiTimeoutMs = GITHUB_API_TIMEOUT_MS,
  log = console.log,
} = {}) {
  const result = await detectIosChanges({
    env,
    argv,
    cwd,
    execFileSyncImpl,
    fetchImpl,
    apiTimeoutMs,
  });
  const serialized = result.iosChanged ? 'true' : 'false';

  if (env.GITHUB_OUTPUT) {
    appendFileSyncImpl(env.GITHUB_OUTPUT, `ios_changed=${serialized}\n`, 'utf8');
  }

  log(`iOS changes detected (${serialized}): ${result.reason}.`);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
