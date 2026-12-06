import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipedCommand } from './run-command.mjs';

export const GH_COMMAND_TIMEOUT_MS = 60_000;
export const GH_UPLOAD_TIMEOUT_MS = 300_000;

export const REQUIRED_RELEASE_ASSETS = [
  'app-release.apk',
  'app-release.apk.sha256',
  'app-release.apk.intoto.jsonl',
];

const CLEAN_SEMVER_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const RELEASE_SEARCH_OPTION_KEYS = new Set([
  'releaseTag',
  'requireCleanSemver',
  'expectedSizes',
  'expectedDigests',
]);

export function isCleanSemverTag(tagName) {
  return CLEAN_SEMVER_TAG_PATTERN.test(String(tagName ?? '').trim());
}

function resolveTargetReleaseTag(env = {}) {
  const explicitTag = String(env.RELEASE_TAG ?? '').trim();
  if (explicitTag) return explicitTag;

  const refType = String(env.GITHUB_REF_TYPE ?? '').trim();
  const refName = String(env.GITHUB_REF_NAME ?? '').trim();
  if (refType === 'tag' && refName) {
    return refName;
  }

  const githubRef = String(env.GITHUB_REF ?? '').trim();
  if (githubRef.startsWith('refs/tags/')) {
    return githubRef.slice('refs/tags/'.length);
  }

  if (!githubRef && !refType && isCleanSemverTag(refName)) {
    return refName;
  }

  return '';
}

function computeSha256Digest(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

function normalizeExpectedDigest(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (SHA256_DIGEST_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (SHA256_HEX_PATTERN.test(trimmed)) {
    return `sha256:${trimmed}`;
  }
  return null;
}

function readOptionalExpectedDigest(env, name) {
  if (!env || env[name] === undefined) {
    return null;
  }
  const normalized = normalizeExpectedDigest(env[name]);
  if (!normalized) {
    throw new Error(
      `Invalid ${name} digest: expected a 64-character lowercase hex SHA-256 or sha256:<64-hex>.`,
    );
  }
  return normalized;
}

function parseApkSha256File(contents, filePath) {
  const lines = String(contents)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    throw new Error(
      `Invalid SHA-256 checksum file ${filePath}: expected exactly one checksum entry.`,
    );
  }

  const match = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/.exec(lines[0]);
  if (!match) {
    throw new Error(
      `Invalid SHA-256 checksum file ${filePath}: expected a 64-character lowercase hex digest.`,
    );
  }

  if (match[2] !== undefined) {
    const recordedTarget = match[2].trim();
    if (recordedTarget !== 'app-release.apk') {
      throw new Error(
        `SHA-256 checksum target mismatch in ${filePath}: expected app-release.apk, got ${recordedTarget}.`,
      );
    }
  }

  return `sha256:${match[1]}`;
}

export function normalizeReleaseNotes(body) {
  return String(body ?? '').replace(/\r\n?/g, '\n');
}

export function testedRevisionMarker(testedRevision) {
  return `Tested revision: \`${testedRevision}\``;
}

export function matchesTestedRevision(body, testedRevision) {
  const revision = String(testedRevision ?? '').trim();
  if (!revision) return false;
  const marker = testedRevisionMarker(revision);
  return normalizeReleaseNotes(body)
    .split('\n')
    .some((line) => line === marker);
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

export function hasCompleteReleaseAssets(release, expectedSizes = null, expectedDigests = null) {
  if (
    !release ||
    typeof release !== 'object' ||
    !Array.isArray(release.assets) ||
    release.assets.length !== REQUIRED_RELEASE_ASSETS.length
  ) {
    return false;
  }

  return REQUIRED_RELEASE_ASSETS.every((requiredName) => {
    const matchingAssets = release.assets.filter(
      (asset) => asset && typeof asset === 'object' && asset.name === requiredName,
    );
    if (matchingAssets.length !== 1) return false;

    const [asset] = matchingAssets;
    if (typeof asset.size !== 'number' || !Number.isInteger(asset.size) || asset.size <= 0) {
      return false;
    }
    if (asset.state !== undefined && asset.state !== 'uploaded') {
      return false;
    }
    if (expectedSizes && expectedSizes[requiredName] !== undefined) {
      if (asset.size !== expectedSizes[requiredName]) {
        return false;
      }
    }
    if (asset.digest !== undefined && asset.digest !== null) {
      if (typeof asset.digest !== 'string' || !SHA256_DIGEST_PATTERN.test(asset.digest)) {
        return false;
      }
    }
    if (expectedDigests && expectedDigests[requiredName] !== undefined) {
      const expectedDigest = normalizeExpectedDigest(expectedDigests[requiredName]);
      if (!expectedDigest || asset.digest !== expectedDigest) {
        return false;
      }
    }
    return true;
  });
}

function normalizeReleaseSearchOptions(optionsOrExpectedSizes = {}, maybeExpectedDigests = null) {
  if (!optionsOrExpectedSizes || typeof optionsOrExpectedSizes !== 'object') {
    return {
      requireCleanSemver: false,
      expectedSizes: null,
      expectedDigests: maybeExpectedDigests,
    };
  }

  const keys = Object.keys(optionsOrExpectedSizes);
  const isOptionsObject =
    maybeExpectedDigests === null &&
    (keys.length === 0 || keys.some((key) => RELEASE_SEARCH_OPTION_KEYS.has(key)));

  if (!isOptionsObject) {
    return {
      requireCleanSemver: false,
      expectedSizes: optionsOrExpectedSizes,
      expectedDigests: maybeExpectedDigests,
    };
  }

  const releaseTag = String(optionsOrExpectedSizes.releaseTag ?? '').trim();
  const requireCleanSemver =
    optionsOrExpectedSizes.requireCleanSemver ?? isCleanSemverTag(releaseTag);
  return {
    requireCleanSemver: Boolean(requireCleanSemver),
    expectedSizes: optionsOrExpectedSizes.expectedSizes ?? null,
    expectedDigests: optionsOrExpectedSizes.expectedDigests ?? null,
  };
}

export function findPublishedReleaseForRevision(
  releases,
  testedRevision,
  optionsOrExpectedSizes = {},
  maybeExpectedDigests = null,
) {
  if (!Array.isArray(releases)) return null;

  const { requireCleanSemver, expectedSizes, expectedDigests } = normalizeReleaseSearchOptions(
    optionsOrExpectedSizes,
    maybeExpectedDigests,
  );

  return (
    releases.find(
      (release) =>
        release &&
        typeof release === 'object' &&
        release.draft === false &&
        release.prerelease === false &&
        (!requireCleanSemver || isCleanSemverTag(release.tag_name)) &&
        matchesTestedRevision(release.body, testedRevision) &&
        hasCompleteReleaseAssets(release, expectedSizes, expectedDigests),
    ) ?? null
  );
}

export function runGh(
  args,
  {
    label = `gh ${args[0] ?? ''}`.trim(),
    env = process.env,
    spawnImpl,
    timeoutMs = GH_COMMAND_TIMEOUT_MS,
    killGraceMs,
  } = {},
) {
  return runPipedCommand('gh', args, {
    label,
    env,
    timeoutMs,
    ...(spawnImpl ? { spawnImpl } : {}),
    ...(killGraceMs !== undefined ? { killGraceMs } : {}),
  });
}

function requireEnvValue(env, name) {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name}.`);
  }
  return value;
}

export async function fetchAllReleases({
  repository,
  env = process.env,
  spawnImpl,
  timeoutMs = GH_COMMAND_TIMEOUT_MS,
  killGraceMs,
}) {
  const { stdout } = await runGh(
    ['api', '--paginate', `repos/${repository}/releases?per_page=100`],
    {
      label: 'gh api releases',
      env,
      spawnImpl,
      timeoutMs,
      killGraceMs,
    },
  );
  return parsePaginatedReleases(stdout);
}

export async function fetchMasterRevision({
  repository,
  env = process.env,
  spawnImpl,
  timeoutMs = GH_COMMAND_TIMEOUT_MS,
  killGraceMs,
}) {
  const { stdout } = await runGh(['api', `repos/${repository}/git/ref/heads/master`], {
    label: 'gh api master ref',
    env,
    spawnImpl,
    timeoutMs,
    killGraceMs,
  });
  const payload = JSON.parse(stdout);
  const sha = payload?.object?.sha;
  if (typeof sha !== 'string' || !sha.trim()) {
    throw new Error('Unable to read current master SHA from GitHub API.');
  }
  return sha.trim();
}

export async function runPreflight({
  env = process.env,
  spawnImpl,
  timeoutMs = GH_COMMAND_TIMEOUT_MS,
  killGraceMs,
  log = console.log,
} = {}) {
  const repository = requireEnvValue(env, 'GITHUB_REPOSITORY');
  const testedRevision = requireEnvValue(env, 'TESTED_REVISION');
  const releaseTag = resolveTargetReleaseTag(env);
  const releases = await fetchAllReleases({
    repository,
    env,
    spawnImpl,
    timeoutMs,
    killGraceMs,
  });
  const existingRelease = findPublishedReleaseForRevision(releases, testedRevision, {
    releaseTag,
  });
  const alreadyReleased = existingRelease !== null;

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `already_released=${alreadyReleased}\n`, 'utf8');
  }

  if (alreadyReleased) {
    log(
      `Complete release ${existingRelease.tag_name} already exists for tested revision ${testedRevision}.`,
    );
  } else {
    log(`No complete published release found for tested revision ${testedRevision}.`);
  }

  return {
    alreadyReleased,
    release: existingRelease,
  };
}

export function validateLocalPayload(payloadDir, testedRevision, env = {}) {
  const notesPath = join(payloadDir, 'turnleaf-release-notes.md');
  const notesBuffer = readFileSync(notesPath);
  const notesContent = notesBuffer.toString('utf8');
  if (!notesContent.trim()) {
    throw new Error(`Release notes file ${notesPath} is empty.`);
  }
  if (!matchesTestedRevision(notesContent, testedRevision)) {
    throw new Error(
      `Release notes file ${notesPath} does not contain ${testedRevisionMarker(testedRevision)}.`,
    );
  }
  const notesDigest = computeSha256Digest(notesBuffer);

  const expectedSizes = {};
  const expectedDigests = {};
  const assetPaths = [];
  let sha256FilePath = '';
  let sha256FileContent = '';

  for (const assetName of REQUIRED_RELEASE_ASSETS) {
    const assetPath = join(payloadDir, assetName);
    const stat = statSync(assetPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Release asset ${assetPath} is missing or empty.`);
    }
    const assetBuffer = readFileSync(assetPath);
    expectedSizes[assetName] = stat.size;
    expectedDigests[assetName] = computeSha256Digest(assetBuffer);
    assetPaths.push(assetPath);
    if (assetName === 'app-release.apk.sha256') {
      sha256FilePath = assetPath;
      sha256FileContent = assetBuffer.toString('utf8');
    }
  }

  const checksumApkDigest = parseApkSha256File(sha256FileContent, sha256FilePath);
  if (expectedDigests['app-release.apk'] !== checksumApkDigest) {
    throw new Error(
      `APK SHA-256 digest mismatch against app-release.apk.sha256: expected ${checksumApkDigest}, got ${expectedDigests['app-release.apk']}.`,
    );
  }

  const expectedApkDigest = readOptionalExpectedDigest(env, 'EXPECTED_APK_SHA256');
  if (expectedApkDigest && expectedDigests['app-release.apk'] !== expectedApkDigest) {
    throw new Error(
      `APK SHA-256 digest mismatch against EXPECTED_APK_SHA256: expected ${expectedApkDigest}, got ${expectedDigests['app-release.apk']}.`,
    );
  }

  const expectedBundleDigest = readOptionalExpectedDigest(env, 'EXPECTED_BUNDLE_SHA256');
  if (
    expectedBundleDigest &&
    expectedDigests['app-release.apk.intoto.jsonl'] !== expectedBundleDigest
  ) {
    throw new Error(
      `Provenance bundle SHA-256 digest mismatch against EXPECTED_BUNDLE_SHA256: expected ${expectedBundleDigest}, got ${expectedDigests['app-release.apk.intoto.jsonl']}.`,
    );
  }

  const expectedNotesDigest = readOptionalExpectedDigest(env, 'EXPECTED_NOTES_SHA256');
  if (expectedNotesDigest && notesDigest !== expectedNotesDigest) {
    throw new Error(
      `Release notes SHA-256 digest mismatch against EXPECTED_NOTES_SHA256: expected ${expectedNotesDigest}, got ${notesDigest}.`,
    );
  }

  return {
    notesPath,
    notesDigest,
    assetPaths,
    expectedSizes,
    expectedDigests,
  };
}

function collectUnexpectedAssetNames(release) {
  const seen = new Set();
  const names = [];
  for (const asset of Array.isArray(release?.assets) ? release.assets : []) {
    if (
      asset &&
      typeof asset === 'object' &&
      typeof asset.name === 'string' &&
      asset.name.trim() &&
      !REQUIRED_RELEASE_ASSETS.includes(asset.name) &&
      !seen.has(asset.name)
    ) {
      seen.add(asset.name);
      names.push(asset.name);
    }
  }
  return names;
}

export async function runPublish({
  env = process.env,
  payloadDir = 'release-payload',
  spawnImpl,
  timeoutMs = GH_COMMAND_TIMEOUT_MS,
  uploadTimeoutMs = GH_UPLOAD_TIMEOUT_MS,
  killGraceMs,
  log = console.log,
} = {}) {
  const repository = requireEnvValue(env, 'GITHUB_REPOSITORY');
  const releaseTag = requireEnvValue(env, 'RELEASE_TAG');
  const versionBase = requireEnvValue(env, 'VERSION_BASE');
  const testedRevision = requireEnvValue(env, 'TESTED_REVISION');
  const releaseTitle = `Turnleaf ${versionBase}`;

  const { notesPath, assetPaths, expectedSizes, expectedDigests } = validateLocalPayload(
    payloadDir,
    testedRevision,
    env,
  );

  const releases = await fetchAllReleases({
    repository,
    env,
    spawnImpl,
    timeoutMs,
    killGraceMs,
  });
  const existingComplete = findPublishedReleaseForRevision(releases, testedRevision, {
    releaseTag,
    expectedSizes,
    expectedDigests,
  });
  if (existingComplete) {
    log(
      `Complete release ${existingComplete.tag_name} already exists for tested revision ${testedRevision}.`,
    );
    return { skipped: true, releaseTag: existingComplete.tag_name };
  }

  const existingTagRelease = releases.find(
    (release) => release && typeof release === 'object' && release.tag_name === releaseTag,
  );

  const deletedUnexpectedAssets = new Set();

  if (!existingTagRelease) {
    await runGh(
      [
        'release',
        'create',
        releaseTag,
        '--draft',
        '--title',
        releaseTitle,
        '--notes-file',
        notesPath,
        '--repo',
        repository,
        '--target',
        testedRevision,
      ],
      { label: 'gh release create', env, spawnImpl, timeoutMs, killGraceMs },
    );
  } else if (existingTagRelease.draft === true) {
    await runGh(
      [
        'release',
        'edit',
        releaseTag,
        '--draft',
        '--title',
        releaseTitle,
        '--notes-file',
        notesPath,
        '--target',
        testedRevision,
        '--repo',
        repository,
      ],
      { label: 'gh release edit draft', env, spawnImpl, timeoutMs, killGraceMs },
    );
  } else if (
    existingTagRelease.prerelease !== false ||
    !matchesTestedRevision(existingTagRelease.body, testedRevision)
  ) {
    throw new Error(
      `Release ${releaseTag} already exists and does not match tested revision ${testedRevision}.`,
    );
  } else {
    await runGh(
      [
        'release',
        'edit',
        releaseTag,
        '--title',
        releaseTitle,
        '--notes-file',
        notesPath,
        '--target',
        testedRevision,
        '--repo',
        repository,
      ],
      { label: 'gh release edit', env, spawnImpl, timeoutMs, killGraceMs },
    );
  }

  for (const unexpectedName of collectUnexpectedAssetNames(existingTagRelease)) {
    await runGh(
      ['release', 'delete-asset', releaseTag, unexpectedName, '--yes', '--repo', repository],
      { label: 'gh release delete-asset', env, spawnImpl, timeoutMs, killGraceMs },
    );
    deletedUnexpectedAssets.add(unexpectedName);
  }

  await runGh(['release', 'upload', releaseTag, ...assetPaths, '--clobber', '--repo', repository], {
    label: 'gh release upload',
    env,
    spawnImpl,
    timeoutMs: uploadTimeoutMs,
    killGraceMs,
  });

  let updatedReleases = await fetchAllReleases({
    repository,
    env,
    spawnImpl,
    timeoutMs,
    killGraceMs,
  });
  let stagedRelease = updatedReleases.find(
    (release) => release && typeof release === 'object' && release.tag_name === releaseTag,
  );

  if (!stagedRelease) {
    throw new Error(`Staged release ${releaseTag} could not be found via GitHub API.`);
  }

  const remainingUnexpected = collectUnexpectedAssetNames(stagedRelease).filter(
    (name) => !deletedUnexpectedAssets.has(name),
  );
  if (remainingUnexpected.length > 0) {
    for (const unexpectedName of remainingUnexpected) {
      await runGh(
        ['release', 'delete-asset', releaseTag, unexpectedName, '--yes', '--repo', repository],
        { label: 'gh release delete-asset', env, spawnImpl, timeoutMs, killGraceMs },
      );
    }
    updatedReleases = await fetchAllReleases({
      repository,
      env,
      spawnImpl,
      timeoutMs,
      killGraceMs,
    });
    stagedRelease = updatedReleases.find(
      (release) => release && typeof release === 'object' && release.tag_name === releaseTag,
    );
    if (!stagedRelease) {
      throw new Error(`Staged release ${releaseTag} could not be found via GitHub API.`);
    }
  }

  if (!hasCompleteReleaseAssets(stagedRelease, expectedSizes, expectedDigests)) {
    const summaryParts = REQUIRED_RELEASE_ASSETS.map((name) => {
      const asset = Array.isArray(stagedRelease.assets)
        ? stagedRelease.assets.find((item) => item?.name === name)
        : null;
      if (!asset) {
        return `${name}: expected ${expectedSizes[name]} bytes (${expectedDigests[name]}), got missing`;
      }
      return `${name}: expected ${expectedSizes[name]} bytes (${expectedDigests[name]}), got ${asset.size} bytes (${asset.digest ?? 'no digest'})`;
    });
    const lingeringUnexpected = collectUnexpectedAssetNames(stagedRelease);
    if (lingeringUnexpected.length > 0) {
      summaryParts.push(`unexpected assets: ${lingeringUnexpected.join(', ')}`);
    }
    const actualSummary = summaryParts.join('; ');
    throw new Error(
      `Uploaded release assets for ${releaseTag} failed verification (${actualSummary}).`,
    );
  }

  const currentMaster = await fetchMasterRevision({
    repository,
    env,
    spawnImpl,
    timeoutMs,
    killGraceMs,
  });
  if (currentMaster !== testedRevision) {
    throw new Error(
      'Master moved before release promotion; keeping staged draft release unpublished.',
    );
  }

  const latestFlag = isCleanSemverTag(releaseTag) ? '--latest' : '--latest=false';
  await runGh(['release', 'edit', releaseTag, '--draft=false', latestFlag, '--repo', repository], {
    label: 'gh release edit promote',
    env,
    spawnImpl,
    timeoutMs,
    killGraceMs,
  });

  log(`Published verified GitHub release ${releaseTag} for tested revision ${testedRevision}.`);
  return { skipped: false, releaseTag };
}

export async function main(
  argv = process.argv.slice(2),
  {
    env = process.env,
    spawnImpl,
    payloadDir = 'release-payload',
    timeoutMs = GH_COMMAND_TIMEOUT_MS,
    uploadTimeoutMs = GH_UPLOAD_TIMEOUT_MS,
    killGraceMs,
    log = console.log,
  } = {},
) {
  const [subcommand] = argv;
  if (subcommand === 'preflight') {
    await runPreflight({ env, spawnImpl, timeoutMs, killGraceMs, log });
    return;
  }
  if (subcommand === 'publish') {
    await runPublish({ env, payloadDir, spawnImpl, timeoutMs, uploadTimeoutMs, killGraceMs, log });
    return;
  }
  throw new Error('Usage: node scripts/github-release.mjs <preflight|publish>');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
