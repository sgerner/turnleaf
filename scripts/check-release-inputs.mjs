import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXACT_SHIPPING_PATHS = new Set([
  '.nvmrc',
  'index.html',
  'vite.config.ts',
  'tsconfig.app.json',
  'capacitor.config.ts',
  'scripts/android-build.mjs',
  'scripts/capacitor-plugins.mjs',
  'scripts/check-android-sdk.mjs',
  'scripts/check-capacitor-manifests.mjs',
  'scripts/dev-proxy.ts',
  'scripts/epubjs-bundle-stubs.ts',
  'scripts/run-command.mjs',
]);

export const EXACT_BUILD_DEV_DEPENDENCIES = new Set([
  'vite',
  'svelte',
  'tailwindcss',
  'typescript',
  '@capacitor/android',
  '@capacitor/cli',
]);

export const SCOPED_BUILD_DEV_DEPENDENCY_PREFIXES = [
  '@sveltejs/',
  '@tailwindcss/',
  '@skeletonlabs/',
];

const NON_SHIPPING_SRC_FILE_PATTERN = /^.+\.(?:test|spec|bench)\..+$/;
const SRC_FIXTURES_SEGMENT_PATTERN = /^src\/(?:.+\/)?fixtures\//;
const TESTED_REVISION_LINE_PATTERN = /^Tested revision:\s*`([0-9a-fA-F]{7,40})`\s*$/m;
const REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CLEAN_SEMVER_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;

export function isCleanSemverTag(tagName) {
  return CLEAN_SEMVER_TAG_PATTERN.test(String(tagName ?? '').trim());
}

export function normalizeRepoPath(filePath) {
  return String(filePath ?? '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

export function isBuildDevDependency(packageName) {
  const name = String(packageName ?? '').trim();
  if (!name) return false;
  if (EXACT_BUILD_DEV_DEPENDENCIES.has(name)) return true;
  return SCOPED_BUILD_DEV_DEPENDENCY_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isShippingPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath) return false;

  if (EXACT_SHIPPING_PATHS.has(filePath)) {
    return true;
  }

  if (filePath.startsWith('public/') || filePath.startsWith('android/')) {
    return true;
  }

  if (filePath.startsWith('src/')) {
    if (SRC_FIXTURES_SEGMENT_PATTERN.test(filePath)) {
      return false;
    }
    const baseName = posix.basename(filePath);
    if (NON_SHIPPING_SRC_FILE_PATTERN.test(baseName)) {
      return false;
    }
    return true;
  }

  return false;
}

export function extractTestedRevision(releaseBody) {
  const normalized = String(releaseBody ?? '').replace(/\r\n?/g, '\n');
  const match = TESTED_REVISION_LINE_PATTERN.exec(normalized);
  return match ? match[1].toLowerCase() : null;
}

export function parseGithubRepositoryFromRemote(remoteUrl) {
  const raw = String(remoteUrl ?? '').trim();
  if (!raw) return null;

  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (httpsMatch) {
    const slug = `${httpsMatch[1]}/${httpsMatch[2]}`;
    return REPOSITORY_SLUG_PATTERN.test(slug) ? slug : null;
  }

  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    raw,
  );
  if (sshMatch) {
    const slug = `${sshMatch[1]}/${sshMatch[2]}`;
    return REPOSITORY_SLUG_PATTERN.test(slug) ? slug : null;
  }

  return null;
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeValue(value[key]);
      }
    }
    return sorted;
  }
  return value ?? null;
}

function pickBuildDevDependencies(devDependencies) {
  if (!devDependencies || typeof devDependencies !== 'object') {
    return {};
  }
  const selected = {};
  for (const key of Object.keys(devDependencies).sort()) {
    if (isBuildDevDependency(key)) {
      selected[key] = devDependencies[key];
    }
  }
  return selected;
}

function diffRecordKeys(left = {}, right = {}) {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  return [...keys]
    .sort()
    .filter(
      (key) =>
        JSON.stringify(canonicalizeValue(left?.[key])) !==
        JSON.stringify(canonicalizeValue(right?.[key])),
    );
}

function isIosOnlyPackageName(packageName) {
  const normalized = String(packageName ?? '')
    .trim()
    .toLowerCase();
  if (!normalized) {
    return false;
  }
  return (
    normalized === '@capacitor/ios' ||
    normalized === 'cordova-ios' ||
    normalized.startsWith('cordova-plugin-ios-')
  );
}

function extractNodeModulesPackageChain(lockfileKey) {
  const normalized = normalizeRepoPath(lockfileKey);
  if (!normalized) {
    return [];
  }
  const firstMarker = normalized.startsWith('node_modules/')
    ? 0
    : normalized.indexOf('/node_modules/');
  if (firstMarker === -1) {
    return [];
  }
  const tail =
    firstMarker === 0
      ? normalized.slice('node_modules/'.length)
      : normalized.slice(firstMarker + '/node_modules/'.length);
  return tail
    .split('/node_modules/')
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function extractNodeModulesPackageName(lockfileKey) {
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

function collectShippingOverridePackageNames(
  overrides,
  { names = new Set(), nonShippingDevRoots = new Set(), ancestorExcluded = false } = {},
) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return names;
  }
  for (const [rawKey, value] of Object.entries(overrides)) {
    const packageName = extractOverridePackageName(rawKey);
    const excluded =
      ancestorExcluded ||
      isIosOnlyPackageName(packageName) ||
      (packageName ? nonShippingDevRoots.has(packageName) : false);
    if (packageName && !excluded) {
      names.add(packageName);
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      collectShippingOverridePackageNames(value, {
        names,
        nonShippingDevRoots,
        ancestorExcluded: excluded,
      });
    }
  }
  return names;
}

function extractOverridePackageName(spec) {
  const trimmed = String(spec ?? '').trim();
  if (!trimmed || trimmed === '.') return null;
  if (trimmed.startsWith('@')) {
    const secondAt = trimmed.indexOf('@', 1);
    return secondAt === -1 ? trimmed : trimmed.slice(0, secondAt);
  }
  const atIndex = trimmed.indexOf('@');
  return atIndex === -1 ? trimmed : trimmed.slice(0, atIndex);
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

export function extractShippingLockSnapshot(lockJson, packageJson = null) {
  if (!lockJson || typeof lockJson !== 'object') {
    return null;
  }

  const packages =
    lockJson.packages && typeof lockJson.packages === 'object' ? lockJson.packages : {};
  const rootEntry = packages[''] && typeof packages[''] === 'object' ? packages[''] : {};

  const runtimeRoots = new Set([
    ...Object.keys(rootEntry.dependencies ?? {}),
    ...Object.keys(packageJson?.dependencies ?? {}),
  ]);
  const buildRoots = new Set([
    ...Object.keys(pickBuildDevDependencies(rootEntry.devDependencies)),
    ...Object.keys(pickBuildDevDependencies(packageJson?.devDependencies)),
  ]);

  const allDevRoots = new Set([
    ...Object.keys(rootEntry.devDependencies ?? {}),
    ...Object.keys(packageJson?.devDependencies ?? {}),
  ]);
  const nonShippingDevRoots = new Set(
    [...allDevRoots].filter((name) => !runtimeRoots.has(name) && !buildRoots.has(name)),
  );

  const overrideNames = collectShippingOverridePackageNames(packageJson?.overrides, {
    nonShippingDevRoots,
  });
  collectShippingOverridePackageNames(rootEntry.overrides, {
    names: overrideNames,
    nonShippingDevRoots,
  });
  collectShippingOverridePackageNames(lockJson.overrides, {
    names: overrideNames,
    nonShippingDevRoots,
  });

  const trackedPaths = new Set();
  const queue = [];

  const enqueue = (lockKey) => {
    if (!lockKey || trackedPaths.has(lockKey) || !Object.hasOwn(packages, lockKey)) {
      return;
    }
    const chain = extractNodeModulesPackageChain(lockKey);
    if (chain.some(isIosOnlyPackageName)) {
      return;
    }
    const leafName = extractNodeModulesPackageName(lockKey);
    if (isIosOnlyPackageName(leafName)) {
      return;
    }
    trackedPaths.add(lockKey);
    queue.push(lockKey);
  };

  for (const name of [...runtimeRoots, ...buildRoots]) {
    if (isIosOnlyPackageName(name)) continue;
    const directPath = resolveLockPackagePath(packages, '', name);
    if (directPath) {
      enqueue(directPath);
    }
  }

  if (overrideNames.size > 0) {
    for (const key of Object.keys(packages)) {
      if (!key) continue;
      const leafName = extractNodeModulesPackageName(key);
      if (leafName && overrideNames.has(leafName)) {
        enqueue(key);
      }
    }
  }

  do {
    while (queue.length > 0) {
      const currentPath = queue.shift();
      const entry = packages[currentPath];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;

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
        if (isIosOnlyPackageName(depName)) continue;
        const resolved = resolveLockPackagePath(packages, currentPath, depName);
        if (resolved) {
          enqueue(resolved);
        }
      }
    }

    if (trackedPaths.size > 0) {
      const seedPrefixes = [...trackedPaths].map((key) => `${key}/node_modules/`);
      for (const key of Object.keys(packages)) {
        if (!key || trackedPaths.has(key)) continue;
        if (seedPrefixes.some((prefix) => key.startsWith(prefix))) {
          enqueue(key);
        }
      }
    }
  } while (queue.length > 0);

  const resolvedPackages = {};
  for (const pkgPath of [...trackedPaths].sort()) {
    const entry = packages[pkgPath];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    resolvedPackages[pkgPath] = {
      version: entry.version ?? null,
      resolved: entry.resolved ?? null,
      integrity: entry.integrity ?? null,
      ...(entry.link === true ? { link: true } : {}),
    };
  }

  return canonicalizeValue({
    dependencies: rootEntry.dependencies ?? {},
    overrides: rootEntry.overrides ?? lockJson.overrides ?? {},
    buildDevDependencies: pickBuildDevDependencies(rootEntry.devDependencies),
    resolvedPackages,
  });
}

export function diffShippingPackages({
  basePackageJson = null,
  headPackageJson = null,
  basePackageLock = null,
  headPackageLock = null,
} = {}) {
  const reasons = [];

  if (Boolean(basePackageJson) !== Boolean(headPackageJson)) {
    reasons.push('package.json added or removed');
  } else if (basePackageJson && headPackageJson) {
    const changedRuntimeDeps = diffRecordKeys(
      basePackageJson.dependencies,
      headPackageJson.dependencies,
    );
    if (changedRuntimeDeps.length > 0) {
      reasons.push(`package.json dependencies (${changedRuntimeDeps.join(', ')})`);
    }

    const baseOverrides = canonicalizeValue(basePackageJson.overrides ?? {});
    const headOverrides = canonicalizeValue(headPackageJson.overrides ?? {});
    if (JSON.stringify(baseOverrides) !== JSON.stringify(headOverrides)) {
      reasons.push('package.json overrides');
    }

    const changedBuildDevDeps = diffRecordKeys(
      pickBuildDevDependencies(basePackageJson.devDependencies),
      pickBuildDevDependencies(headPackageJson.devDependencies),
    );
    if (changedBuildDevDeps.length > 0) {
      reasons.push(`package.json build devDependencies (${changedBuildDevDeps.join(', ')})`);
    }
  }

  if (basePackageLock !== null || headPackageLock !== null) {
    if (Boolean(basePackageLock) !== Boolean(headPackageLock)) {
      reasons.push('package-lock.json added or removed');
    } else if (basePackageLock && headPackageLock) {
      const baseSnapshot = extractShippingLockSnapshot(basePackageLock, basePackageJson);
      const headSnapshot = extractShippingLockSnapshot(headPackageLock, headPackageJson);

      const lockRuntimeDiffs = diffRecordKeys(baseSnapshot.dependencies, headSnapshot.dependencies);
      if (lockRuntimeDiffs.length > 0 && reasons.length === 0) {
        reasons.push(`package-lock.json dependencies (${lockRuntimeDiffs.join(', ')})`);
      }

      if (
        JSON.stringify(baseSnapshot.overrides) !== JSON.stringify(headSnapshot.overrides) &&
        reasons.length === 0
      ) {
        reasons.push('package-lock.json overrides');
      }

      const lockBuildDevDiffs = diffRecordKeys(
        baseSnapshot.buildDevDependencies,
        headSnapshot.buildDevDependencies,
      );
      if (lockBuildDevDiffs.length > 0 && reasons.length === 0) {
        reasons.push(`package-lock.json build devDependencies (${lockBuildDevDiffs.join(', ')})`);
      }

      const changedResolved = diffRecordKeys(
        baseSnapshot.resolvedPackages,
        headSnapshot.resolvedPackages,
      );
      if (changedResolved.length > 0) {
        const preview = changedResolved
          .slice(0, 4)
          .map((pkgPath) => pkgPath.replace(/^node_modules\//, ''))
          .join(', ');
        const suffix = changedResolved.length > 4 ? ` (+${changedResolved.length - 4} more)` : '';
        reasons.push(`package-lock.json resolved versions (${preview}${suffix})`);
      }
    }
  }

  return {
    changed: reasons.length > 0,
    reasons,
  };
}

export function parseCliArgs(argv = []) {
  const parsed = {
    base: null,
    head: null,
    force: false,
    event: null,
    repo: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;

    if (arg === '--force') {
      parsed.force = true;
      continue;
    }

    if (arg === '--base' || arg === '--head' || arg === '--event' || arg === '--repo') {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}.`);
      }
      parsed[arg.slice(2)] = next.trim();
      index += 1;
      continue;
    }

    if (arg.startsWith('--base=')) {
      parsed.base = arg.slice('--base='.length).trim();
      if (!parsed.base) throw new Error('Missing value for --base.');
      continue;
    }

    if (arg.startsWith('--head=')) {
      parsed.head = arg.slice('--head='.length).trim();
      if (!parsed.head) throw new Error('Missing value for --head.');
      continue;
    }

    if (arg.startsWith('--event=')) {
      parsed.event = arg.slice('--event='.length).trim();
      if (!parsed.event) throw new Error('Missing value for --event.');
      continue;
    }

    if (arg.startsWith('--repo=')) {
      parsed.repo = arg.slice('--repo='.length).trim();
      if (!parsed.repo) throw new Error('Missing value for --repo.');
      continue;
    }

    throw new Error(
      `Unknown argument "${arg}". Usage: node scripts/check-release-inputs.mjs [--base <rev>] [--head <rev>] [--force]`,
    );
  }

  return parsed;
}

export function runProcess(
  command,
  args,
  { cwd = process.cwd(), env = process.env, spawnImpl = spawn } = {},
) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnImpl(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];

    child.stdout?.on('data', (chunk) => {
      stdoutChunks.push(Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(Buffer.from(chunk));
    });

    child.once('error', rejectPromise);
    child.once('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      const detail = stderr.trim();
      const summary = signal
        ? `${command} ${args[0] ?? ''} terminated by ${signal}`.trim()
        : `${command} ${args[0] ?? ''} exited with code ${code}`.trim();
      const error = new Error(detail ? `${summary}: ${detail}` : summary);
      error.exitCode = code ?? 1;
      error.stderr = stderr;
      rejectPromise(error);
    });
  });
}

async function tryResolveCommit(revSpec, options) {
  const trimmed = String(revSpec ?? '').trim();
  if (!trimmed) return null;
  try {
    const { stdout } = await runProcess(
      'git',
      ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`],
      options,
    );
    const sha = stdout.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function resolveRepositorySlug({ explicitRepo, env, cwd, spawnImpl }) {
  const candidate = (explicitRepo ?? env.GITHUB_REPOSITORY ?? '').trim();
  if (candidate) {
    if (!REPOSITORY_SLUG_PATTERN.test(candidate)) {
      throw new Error(`Invalid GitHub repository slug "${candidate}".`);
    }
    return candidate;
  }

  try {
    const { stdout } = await runProcess('git', ['config', '--get', 'remote.origin.url'], {
      cwd,
      env,
      spawnImpl,
    });
    return parseGithubRepositoryFromRemote(stdout);
  } catch {
    return null;
  }
}

function isCleanGithubRelease(release) {
  return Boolean(
    release &&
    typeof release === 'object' &&
    !Array.isArray(release) &&
    release.draft !== true &&
    release.prerelease !== true &&
    isCleanSemverTag(release.tag_name),
  );
}

export function parsePaginatedReleases(rawOutput) {
  const source = String(rawOutput ?? '').trim();
  if (!source) {
    throw new Error('GitHub releases API returned an empty response.');
  }

  const releases = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      if (depth === 0) {
        throw new Error('Unexpected JSON string at top level of GitHub releases response.');
      }
      inString = true;
      continue;
    }

    if (char === '[' || char === '{') {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
      continue;
    }

    if (char === ']' || char === '}') {
      depth -= 1;
      if (depth < 0) {
        throw new Error('Malformed JSON in GitHub releases response.');
      }
      if (depth === 0) {
        const chunk = JSON.parse(source.slice(start, index + 1));
        if (!Array.isArray(chunk)) {
          throw new Error('Expected GitHub releases API page to be a JSON array.');
        }
        for (const entry of chunk) {
          if (Array.isArray(entry)) {
            releases.push(...entry);
          } else {
            releases.push(entry);
          }
        }
        start = -1;
      }
      continue;
    }

    if (depth === 0 && !/\s/.test(char)) {
      throw new Error('Unexpected token in GitHub releases response.');
    }
  }

  if (depth !== 0 || inString) {
    throw new Error('Unterminated JSON in GitHub releases response.');
  }

  return releases;
}

async function fetchCleanGithubReleases({ repository, env, cwd, spawnImpl }) {
  if (!repository) return [];

  let latestParsed;
  try {
    const { stdout } = await runProcess('gh', ['api', `repos/${repository}/releases/latest`], {
      cwd,
      env,
      spawnImpl,
    });
    latestParsed = JSON.parse(stdout);
  } catch {
    return [];
  }

  if (!latestParsed || typeof latestParsed !== 'object' || Array.isArray(latestParsed)) {
    return [];
  }

  if (isCleanGithubRelease(latestParsed)) {
    return [latestParsed];
  }

  try {
    const { stdout } = await runProcess(
      'gh',
      ['api', '--paginate', `repos/${repository}/releases?per_page=100`],
      {
        cwd,
        env,
        spawnImpl,
      },
    );
    return parsePaginatedReleases(stdout).filter(isCleanGithubRelease);
  } catch {
    return [];
  }
}

async function findNearestVersionTagAncestor(headRevision, { env, cwd, spawnImpl }) {
  const excludedPatterns = ['*+*', '*-*'];
  const currentRefType = (env.GITHUB_REF_TYPE ?? '').trim();
  const currentRefName = (env.GITHUB_REF_NAME ?? '').trim();
  if (currentRefType === 'tag' && currentRefName) {
    excludedPatterns.push(currentRefName);
  }

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const describeArgs = ['describe', '--tags', '--match', 'v[0-9]*.[0-9]*.[0-9]*'];
    for (const pattern of excludedPatterns) {
      describeArgs.push('--exclude', pattern);
    }
    describeArgs.push('--abbrev=0', headRevision);

    let tagName;
    try {
      const { stdout } = await runProcess('git', describeArgs, { cwd, env, spawnImpl });
      tagName = stdout.trim();
    } catch {
      return null;
    }

    if (!tagName) return null;
    if (!isCleanSemverTag(tagName)) {
      excludedPatterns.push(tagName);
      continue;
    }

    const sha =
      (await tryResolveCommit(`refs/tags/${tagName}`, { cwd, env, spawnImpl })) ??
      (await tryResolveCommit(tagName, { cwd, env, spawnImpl }));
    return sha ? { sha, tagName } : null;
  }

  return null;
}

export async function resolveBaselineRevision({
  headRevision,
  explicitBase = null,
  explicitRepo = null,
  env = process.env,
  cwd = process.cwd(),
  spawnImpl = spawn,
}) {
  if (explicitBase) {
    const resolvedExplicit = await tryResolveCommit(explicitBase, { cwd, env, spawnImpl });
    if (!resolvedExplicit) {
      throw new Error(`Unable to resolve --base revision "${explicitBase}".`);
    }
    return {
      baseRevision: resolvedExplicit,
      source: 'explicit --base',
    };
  }

  const repository = await resolveRepositorySlug({ explicitRepo, env, cwd, spawnImpl });
  const candidateReleases = await fetchCleanGithubReleases({ repository, env, cwd, spawnImpl });

  for (const release of candidateReleases) {
    const releaseTag = String(release.tag_name ?? '').trim();
    const testedRevision = extractTestedRevision(release.body);
    if (testedRevision) {
      const resolvedTested = await tryResolveCommit(testedRevision, { cwd, env, spawnImpl });
      if (resolvedTested) {
        return {
          baseRevision: resolvedTested,
          source: `latest release ${releaseTag} Tested revision`,
        };
      }
    }

    if (releaseTag) {
      const resolvedTag =
        (await tryResolveCommit(`refs/tags/${releaseTag}`, { cwd, env, spawnImpl })) ??
        (await tryResolveCommit(releaseTag, { cwd, env, spawnImpl }));
      if (resolvedTag) {
        return {
          baseRevision: resolvedTag,
          source: `latest release tag ${releaseTag}`,
        };
      }
    }
  }

  const ancestorTag = await findNearestVersionTagAncestor(headRevision, { env, cwd, spawnImpl });
  if (ancestorTag) {
    return {
      baseRevision: ancestorTag.sha,
      source: `nearest ancestor tag ${ancestorTag.tagName}`,
    };
  }

  return {
    baseRevision: '',
    source: 'none',
  };
}

async function readJsonFileAtRevision(revision, repoFilePath, options) {
  let existsAtRevision = true;
  try {
    await runProcess('git', ['cat-file', '-e', `${revision}:${repoFilePath}`], options);
  } catch {
    existsAtRevision = false;
  }

  if (!existsAtRevision) {
    return { exists: false, parsed: null, parseError: null };
  }

  const { stdout } = await runProcess('git', ['show', `${revision}:${repoFilePath}`], options);
  try {
    return { exists: true, parsed: JSON.parse(stdout), parseError: null };
  } catch (error) {
    return { exists: true, parsed: null, parseError: error };
  }
}

function summarizeReasons(items, maxItems = 4) {
  const preview = items.slice(0, maxItems).join(', ');
  return items.length > maxItems ? `${preview} (+${items.length - maxItems} more)` : preview;
}

export async function evaluateReleaseInputs({
  argv = [],
  env = process.env,
  cwd = process.cwd(),
  spawnImpl = spawn,
} = {}) {
  const args = parseCliArgs(argv);
  const eventName = (args.event ?? env.GITHUB_EVENT_NAME ?? '').trim();
  const headSpec = (args.head ?? env.TESTED_REVISION ?? '').trim() || 'HEAD';
  const execOptions = { cwd, env, spawnImpl };

  const headRevision = await tryResolveCommit(headSpec, execOptions);
  if (!headRevision) {
    throw new Error(`Unable to resolve head revision "${headSpec}".`);
  }

  if (args.force || eventName === 'workflow_dispatch') {
    let baseRevision;
    if (args.base) {
      const resolvedExplicit = await tryResolveCommit(args.base, execOptions);
      if (!resolvedExplicit) {
        throw new Error(`Unable to resolve --base revision "${args.base}".`);
      }
      baseRevision = resolvedExplicit;
    } else {
      try {
        const baseline = await resolveBaselineRevision({
          headRevision,
          explicitRepo: args.repo,
          env,
          cwd,
          spawnImpl,
        });
        baseRevision = baseline.baseRevision;
      } catch {
        baseRevision = '';
      }
    }

    return {
      shouldRelease: true,
      baseRevision,
      headRevision,
      reason: args.force
        ? 'Forced release via --force'
        : 'Manual release requested via workflow_dispatch',
    };
  }

  const baseline = await resolveBaselineRevision({
    headRevision,
    explicitBase: args.base,
    explicitRepo: args.repo,
    env,
    cwd,
    spawnImpl,
  });

  if (!baseline.baseRevision) {
    return {
      shouldRelease: true,
      baseRevision: '',
      headRevision,
      reason: 'No previous release baseline found',
    };
  }

  const { baseRevision } = baseline;
  if (headRevision === baseRevision) {
    return {
      shouldRelease: false,
      baseRevision,
      headRevision,
      reason: `Tested revision ${headRevision.slice(0, 7)} matches baseline revision (${baseline.source})`,
    };
  }

  const { stdout: diffStdout } = await runProcess(
    'git',
    ['diff', '--name-only', '--no-renames', '-z', baseRevision, headRevision],
    execOptions,
  );

  const changedFiles = diffStdout
    .split('\0')
    .map((entry) => normalizeRepoPath(entry))
    .filter(Boolean);

  const shippingFiles = changedFiles.filter(isShippingPath);
  const packageJsonChanged = changedFiles.includes('package.json');
  const packageLockChanged = changedFiles.includes('package-lock.json');

  const packageReasons = [];

  if (shippingFiles.length === 0 && (packageJsonChanged || packageLockChanged)) {
    const [basePkgResult, headPkgResult] = await Promise.all([
      readJsonFileAtRevision(baseRevision, 'package.json', execOptions),
      readJsonFileAtRevision(headRevision, 'package.json', execOptions),
    ]);

    if (basePkgResult.parseError || headPkgResult.parseError) {
      packageReasons.push('package.json invalid JSON');
    } else {
      const pkgOnlyDiff = diffShippingPackages({
        basePackageJson: basePkgResult.parsed,
        headPackageJson: headPkgResult.parsed,
      });

      if (pkgOnlyDiff.changed) {
        packageReasons.push(...pkgOnlyDiff.reasons);
      } else if (packageLockChanged) {
        const [baseLockResult, headLockResult] = await Promise.all([
          readJsonFileAtRevision(baseRevision, 'package-lock.json', execOptions),
          readJsonFileAtRevision(headRevision, 'package-lock.json', execOptions),
        ]);

        if (baseLockResult.parseError || headLockResult.parseError) {
          packageReasons.push('package-lock.json invalid JSON');
        } else {
          const fullPkgDiff = diffShippingPackages({
            basePackageJson: basePkgResult.parsed,
            headPackageJson: headPkgResult.parsed,
            basePackageLock: baseLockResult.parsed,
            headPackageLock: headLockResult.parsed,
          });
          if (fullPkgDiff.changed) {
            packageReasons.push(...fullPkgDiff.reasons);
          }
        }
      }
    }
  }

  if (shippingFiles.length > 0 || packageReasons.length > 0) {
    const details = summarizeReasons([...shippingFiles, ...packageReasons]);
    return {
      shouldRelease: true,
      baseRevision,
      headRevision,
      reason: `Shipping inputs changed since ${baseRevision.slice(0, 7)}: ${details}`,
    };
  }

  const nonShippingSummary =
    changedFiles.length === 0
      ? 'empty diff'
      : `${changedFiles.length} non-shipping file(s): ${summarizeReasons(changedFiles)}`;

  return {
    shouldRelease: false,
    baseRevision,
    headRevision,
    reason: `No shipping inputs changed between ${baseRevision.slice(0, 7)} and ${headRevision.slice(0, 7)} (${nonShippingSummary})`,
  };
}

export function formatReleaseCheckOutput({ shouldRelease, baseRevision, reason }) {
  const cleanReason = String(reason ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const cleanBase = String(baseRevision ?? '')
    .replace(/[\r\n]+/g, '')
    .trim();
  return [
    `should_release=${Boolean(shouldRelease)}`,
    `base_revision=${cleanBase}`,
    `reason=${cleanReason}`,
  ].join('\n');
}

export async function runReleaseCheck({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  spawnImpl = spawn,
  log = console.log,
} = {}) {
  const result = await evaluateReleaseInputs({ argv, env, cwd, spawnImpl });
  const formatted = formatReleaseCheckOutput(result);

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `${formatted}\n`, 'utf8');
  }

  log(formatted);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runReleaseCheck().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
