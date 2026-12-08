import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractNodeModulesPackageChain,
  extractPackageSwiftNodeModuleKeys,
  normalizeRepoPath,
  parseSupportedLocalesFromSource,
  parseXmlPlist,
  resolveInstalledCapacitorPlugins,
  stripCodeComments,
} from './capacitor-plugins.mjs';
import { runCommand } from './run-command.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = dirname(scriptDirectory);
const PACKAGE_RESOLVED_RELATIVE_PATH =
  'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved';
export const LOCKSTEP_CAPACITOR_PACKAGES = [
  '@capacitor/core',
  '@capacitor/cli',
  '@capacitor/android',
  '@capacitor/ios',
];
export const IOS_WEB_BUILD_TIMEOUT_MS = 300_000;
export const IOS_CAP_SYNC_TIMEOUT_MS = 180_000;
export const IOS_SPM_RESOLVE_TIMEOUT_MS = 180_000;
export const IOS_GIT_LS_REMOTE_TIMEOUT_MS = 30_000;
export const IOS_XCODE_VERSION_TIMEOUT_MS = 15_000;
export const IOS_GIT_CLEAN_TIMEOUT_MS = 15_000;

const LOWERCASE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function canReuseWebBuild(environment = process.env) {
  return environment.TURNLEAF_REUSE_WEB_BUILD === 'true';
}

function computeSwiftPackageIdentity(location) {
  const cleaned = String(location ?? '')
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
  const slashIndex = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf(':'));
  const lastSegment = slashIndex === -1 ? cleaned : cleaned.slice(slashIndex + 1);
  return lastSegment.replace(/\.git$/i, '').toLowerCase();
}

function normalizeSwiftPackageUrl(location) {
  return String(location ?? '')
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

function parseSemver(versionString) {
  const match = SEMVER_PATTERN.exec(String(versionString ?? '').trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

function comparePrereleaseIdentifiers(leftIds, rightIds) {
  const length = Math.max(leftIds.length, rightIds.length);
  for (let index = 0; index < length; index += 1) {
    const left = leftIds[index];
    const right = rightIds[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const diff = Number(left) - Number(right);
      if (diff !== 0) return diff;
    } else if (leftNumeric) {
      return -1;
    } else if (rightNumeric) {
      return 1;
    } else {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

function compareSemver(leftVersion, rightVersion) {
  const left = typeof leftVersion === 'string' ? parseSemver(leftVersion) : leftVersion;
  const right = typeof rightVersion === 'string' ? parseSemver(rightVersion) : rightVersion;
  if (!left || !right) {
    throw new Error(`Invalid SemVer comparison: "${leftVersion}" vs "${rightVersion}".`);
  }

  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;

  if (!left.prerelease && !right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return comparePrereleaseIdentifiers(left.prerelease, right.prerelease);
}

function versionSatisfiesRequirement(versionString, requirement) {
  const version = parseSemver(versionString);
  if (!version || !requirement) {
    return false;
  }

  if (requirement.kind === 'exact') {
    const target = parseSemver(requirement.version);
    return Boolean(target && compareSemver(version, target) === 0);
  }

  if (requirement.kind === 'upToNextMajor') {
    const lower = parseSemver(requirement.lower);
    if (!lower) return false;
    if (version.prerelease && !lower.prerelease) return false;
    const upper = { major: lower.major + 1, minor: 0, patch: 0, prerelease: null };
    return compareSemver(version, lower) >= 0 && compareSemver(version, upper) < 0;
  }

  if (requirement.kind === 'upToNextMinor') {
    const lower = parseSemver(requirement.lower);
    if (!lower) return false;
    if (version.prerelease && !lower.prerelease) return false;
    const upper = { major: lower.major, minor: lower.minor + 1, patch: 0, prerelease: null };
    return compareSemver(version, lower) >= 0 && compareSemver(version, upper) < 0;
  }

  if (requirement.kind === 'halfOpenRange' || requirement.kind === 'closedRange') {
    const lower = parseSemver(requirement.lower);
    const upper = parseSemver(requirement.upper);
    if (!lower || !upper) return false;
    if (version.prerelease && !lower.prerelease && !upper.prerelease) return false;
    const upperComparison = compareSemver(version, upper);
    const withinUpper =
      requirement.kind === 'closedRange' ? upperComparison <= 0 : upperComparison < 0;
    return compareSemver(version, lower) >= 0 && withinUpper;
  }

  return false;
}

function stripSwiftComments(content) {
  let result = '';
  let index = 0;
  let inString = false;
  let blockCommentDepth = 0;

  while (index < content.length) {
    const char = content[index];
    const next = content[index + 1];

    if (blockCommentDepth > 0) {
      if (char === '/' && next === '*') {
        blockCommentDepth += 1;
        result += '  ';
        index += 2;
      } else if (char === '*' && next === '/') {
        blockCommentDepth -= 1;
        result += '  ';
        index += 2;
      } else {
        result += char === '\n' ? '\n' : ' ';
        index += 1;
      }
      continue;
    }

    if (inString) {
      result += char;
      if (char === '\\' && next !== undefined) {
        result += next;
        index += 2;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;
      index += 1;
      continue;
    }

    if (char === '/' && next === '/') {
      while (index < content.length && content[index] !== '\n') {
        index += 1;
      }
      continue;
    }

    if (char === '/' && next === '*') {
      blockCommentDepth = 1;
      result += '  ';
      index += 2;
      continue;
    }

    result += char;
    index += 1;
  }

  return result;
}

function extractSwiftPackageCalls(manifestContent) {
  const cleaned = stripSwiftComments(manifestContent);
  const calls = [];
  const callStartPattern = /\.package\s*\(/g;
  let match;

  while ((match = callStartPattern.exec(cleaned)) !== null) {
    const openParenIndex = match.index + match[0].length - 1;
    let depth = 1;
    let cursor = openParenIndex + 1;
    let inString = false;

    while (cursor < cleaned.length && depth > 0) {
      const char = cleaned[cursor];
      if (inString) {
        if (char === '\\') {
          cursor += 2;
          continue;
        }
        if (char === '"') {
          inString = false;
        }
      } else if (char === '"') {
        inString = true;
      } else if (char === '(') {
        depth += 1;
      } else if (char === ')') {
        depth -= 1;
      }
      cursor += 1;
    }

    if (depth === 0) {
      calls.push(cleaned.slice(openParenIndex + 1, cursor - 1));
    }
  }

  return calls;
}

function parseRemoteRequirement(remainder, sourceLabel) {
  const exactMatch =
    /\bexact\s*:\s*"([^"]+)"/.exec(remainder) ?? /\.exact\s*\(\s*"([^"]+)"\s*\)/.exec(remainder);
  if (exactMatch) {
    return {
      kind: 'exact',
      version: exactMatch[1].trim(),
      raw: `exact: "${exactMatch[1].trim()}"`,
      source: sourceLabel,
    };
  }

  const upToMinorMatch = /\.upToNextMinor\s*\(\s*from\s*:\s*"([^"]+)"\s*\)/.exec(remainder);
  if (upToMinorMatch) {
    return {
      kind: 'upToNextMinor',
      lower: upToMinorMatch[1].trim(),
      raw: `.upToNextMinor(from: "${upToMinorMatch[1].trim()}")`,
      source: sourceLabel,
    };
  }

  const upToMajorMatch =
    /\.upToNextMajor\s*\(\s*from\s*:\s*"([^"]+)"\s*\)/.exec(remainder) ??
    /\bfrom\s*:\s*"([^"]+)"/.exec(remainder);
  if (upToMajorMatch) {
    return {
      kind: 'upToNextMajor',
      lower: upToMajorMatch[1].trim(),
      raw: `from: "${upToMajorMatch[1].trim()}"`,
      source: sourceLabel,
    };
  }

  const halfOpenMatch = /"([^"]+)"\s*\.\.<\s*"([^"]+)"/.exec(remainder);
  if (halfOpenMatch) {
    const lower = halfOpenMatch[1].trim();
    const upper = halfOpenMatch[2].trim();
    return {
      kind: 'halfOpenRange',
      lower,
      upper,
      raw: `"${lower}"..<"${upper}"`,
      source: sourceLabel,
    };
  }

  const closedMatch = /"([^"]+)"\s*\.\.\.\s*"([^"]+)"/.exec(remainder);
  if (closedMatch) {
    const lower = closedMatch[1].trim();
    const upper = closedMatch[2].trim();
    return {
      kind: 'closedRange',
      lower,
      upper,
      raw: `"${lower}"..."${upper}"`,
      source: sourceLabel,
    };
  }

  return {
    kind: 'unsupported',
    raw: remainder.replace(/^\s*,\s*/, '').trim() || 'unrecognized requirement',
    source: sourceLabel,
  };
}

function parseSwiftPackageManifest(manifestContent, sourceLabel = 'Package.swift') {
  const localPackages = [];
  const remotePackages = [];

  for (const callBody of extractSwiftPackageCalls(manifestContent)) {
    const pathMatch = /\bpath\s*:\s*"([^"]+)"/.exec(callBody);
    if (pathMatch) {
      const nameMatch = /\bname\s*:\s*"([^"]+)"/.exec(callBody);
      localPackages.push({
        name: nameMatch?.[1]?.trim() ?? null,
        path: pathMatch[1].trim(),
        source: sourceLabel,
      });
      continue;
    }

    const urlMatch = /\burl\s*:\s*"([^"]+)"/.exec(callBody);
    if (urlMatch) {
      const url = urlMatch[1].trim();
      const remainder = callBody.slice(urlMatch.index + urlMatch[0].length);
      remotePackages.push({
        identity: computeSwiftPackageIdentity(url),
        location: url,
        normalizedUrl: normalizeSwiftPackageUrl(url),
        requirement: parseRemoteRequirement(remainder, sourceLabel),
      });
    }
  }

  return {
    localPackages,
    remotePackages,
  };
}

function collectSwiftPackageRequirements(packageSwiftContent, localPackageManifests = []) {
  const errors = [];
  const packages = new Map();
  const rootLabel = 'ios/App/CapApp-SPM/Package.swift';
  const rootParsed = parseSwiftPackageManifest(packageSwiftContent, rootLabel);

  const registerRemoteDependencies = (remotePackages) => {
    for (const remote of remotePackages) {
      if (!remote.identity) {
        errors.push(
          `Invalid remote SwiftPM URL "${remote.location}" in ${remote.requirement.source}.`,
        );
        continue;
      }
      if (remote.requirement.kind === 'unsupported') {
        errors.push(
          `Unsupported SwiftPM version requirement (${remote.requirement.raw}) for "${remote.identity}" in ${remote.requirement.source}.`,
        );
        continue;
      }

      const existing = packages.get(remote.identity);
      if (!existing) {
        packages.set(remote.identity, {
          identity: remote.identity,
          location: remote.location,
          normalizedUrl: remote.normalizedUrl,
          requirements: [remote.requirement],
        });
      } else {
        if (existing.normalizedUrl !== remote.normalizedUrl) {
          errors.push(
            `Conflicting SwiftPM URLs for "${remote.identity}": "${existing.location}" vs "${remote.location}".`,
          );
        }
        existing.requirements.push(remote.requirement);
      }
    }
  };

  registerRemoteDependencies(rootParsed.remotePackages);

  const manifestByPath = new Map();
  for (const manifest of localPackageManifests) {
    if (manifest.path) {
      manifestByPath.set(manifest.path, manifest);
    }
  }

  for (const localPkg of rootParsed.localPackages) {
    const matchedManifest = manifestByPath.get(localPkg.path);
    if (!matchedManifest) {
      errors.push(
        `Missing local SwiftPM manifest for "${localPkg.name ?? localPkg.path}" (${localPkg.path}) referenced by ${rootLabel}.`,
      );
    }
  }

  for (const localManifest of localPackageManifests) {
    const label =
      localManifest.relativePath ||
      localManifest.name ||
      localManifest.path ||
      'local Package.swift';
    if (localManifest.exists === false) {
      errors.push(`Missing local SwiftPM manifest at ${label} referenced by ${rootLabel}.`);
      continue;
    }
    const parsedLocal = parseSwiftPackageManifest(localManifest.content ?? '', label);
    registerRemoteDependencies(parsedLocal.remotePackages);
  }

  return {
    packages,
    errors,
  };
}

export function validatePackageResolved({
  packageSwiftContent,
  localPackageManifests = [],
  packageResolvedExists,
  packageResolvedContent = '',
}) {
  const { packages: requiredPackages, errors } = collectSwiftPackageRequirements(
    packageSwiftContent,
    localPackageManifests,
  );

  if (!packageResolvedExists) {
    errors.push(`Missing SwiftPM lockfile at ${PACKAGE_RESOLVED_RELATIVE_PATH}.`);
    return { ok: false, errors };
  }

  let parsed;
  try {
    parsed = JSON.parse(packageResolvedContent);
  } catch {
    errors.push(`${PACKAGE_RESOLVED_RELATIVE_PATH} is not valid JSON.`);
    return { ok: false, errors };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push(`${PACKAGE_RESOLVED_RELATIVE_PATH} root value must be a JSON object.`);
    return { ok: false, errors };
  }

  if (parsed.version !== 2 && parsed.version !== 3) {
    errors.push(
      `${PACKAGE_RESOLVED_RELATIVE_PATH} has unsupported schema version ${JSON.stringify(parsed.version)}; expected 2 or 3.`,
    );
    return { ok: false, errors };
  }

  if (!Array.isArray(parsed.pins)) {
    errors.push(`${PACKAGE_RESOLVED_RELATIVE_PATH} is missing a pins array.`);
    return { ok: false, errors };
  }

  const pinsByIdentity = new Map();
  for (const pin of parsed.pins) {
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) {
      errors.push(`${PACKAGE_RESOLVED_RELATIVE_PATH} contains a non-object pin entry.`);
      continue;
    }

    const identity = typeof pin.identity === 'string' ? pin.identity.trim() : '';
    const location = typeof pin.location === 'string' ? pin.location.trim() : '';
    if (!identity) {
      errors.push(`${PACKAGE_RESOLVED_RELATIVE_PATH} contains a pin without a valid identity.`);
      continue;
    }

    if (pinsByIdentity.has(identity)) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} contains duplicate SwiftPM pin "${identity}".`,
      );
      continue;
    }
    pinsByIdentity.set(identity, pin);

    if (pin.kind !== 'remoteSourceControl') {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} pin "${identity}" has unsupported kind ${JSON.stringify(pin.kind)}; expected "remoteSourceControl".`,
      );
    }

    if (!location || computeSwiftPackageIdentity(location) !== identity) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} pin "${identity}" location ${JSON.stringify(pin.location)} does not match identity.`,
      );
    }

    const revision = pin.state?.revision;
    if (typeof revision !== 'string' || !LOWERCASE_SHA_PATTERN.test(revision)) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} pin "${identity}" has malformed revision ${JSON.stringify(revision)}; expected a 40-character lowercase hex commit SHA.`,
      );
    }

    const version = pin.state?.version;
    if (typeof version !== 'string' || !parseSemver(version)) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} pin "${identity}" has invalid SemVer version ${JSON.stringify(version)}.`,
      );
    }

    if (!requiredPackages.has(identity)) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} contains orphaned SwiftPM pin "${identity}" (${location || 'unknown location'}).`,
      );
    }
  }

  const sortedRequiredPackages = Array.from(requiredPackages.entries()).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

  for (const [identity, requiredPkg] of sortedRequiredPackages) {
    const pin = pinsByIdentity.get(identity);
    if (!pin) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} is missing required SwiftPM pin "${identity}" (${requiredPkg.location}).`,
      );
      continue;
    }

    if (
      typeof pin.location === 'string' &&
      normalizeSwiftPackageUrl(pin.location) !== requiredPkg.normalizedUrl
    ) {
      errors.push(
        `${PACKAGE_RESOLVED_RELATIVE_PATH} pin "${identity}" points to "${pin.location}", expected "${requiredPkg.location}".`,
      );
    }

    const pinnedVersion = pin.state?.version;
    if (typeof pinnedVersion === 'string' && parseSemver(pinnedVersion)) {
      for (const requirement of requiredPkg.requirements) {
        if (!versionSatisfiesRequirement(pinnedVersion, requirement)) {
          errors.push(
            `${PACKAGE_RESOLVED_RELATIVE_PATH} pins "${identity}" to ${pinnedVersion}, which does not satisfy ${requirement.raw} in ${requirement.source}.`,
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function parseGitLsRemoteTags(lsRemoteOutput) {
  const byRawTag = new Map();
  for (const rawLine of String(lsRemoteOutput ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/i.exec(line);
    if (!match) continue;
    const sha = match[1].toLowerCase();
    const rawTag = match[2];
    const peeled = Boolean(match[3]);
    const existing = byRawTag.get(rawTag);
    if (!existing || (!existing.peeled && peeled)) {
      byRawTag.set(rawTag, { rawTag, sha, peeled });
    }
  }

  const byVersion = new Map();
  for (const entry of byRawTag.values()) {
    const normalizedVersion = entry.rawTag.replace(/^[vV](?=\d)/, '');
    if (!parseSemver(normalizedVersion)) continue;
    const existing = byVersion.get(normalizedVersion);
    const isExactSemverTag = entry.rawTag === normalizedVersion;
    if (!existing || (!existing.isExactSemverTag && isExactSemverTag)) {
      byVersion.set(normalizedVersion, {
        version: normalizedVersion,
        revision: entry.sha,
        rawTag: entry.rawTag,
        peeled: entry.peeled,
        isExactSemverTag,
      });
    }
  }

  return Array.from(byVersion.values())
    .sort((left, right) => compareSemver(left.version, right.version))
    .map(({ version, revision, rawTag, peeled }) => ({ version, revision, rawTag, peeled }));
}

function serializeXcodeJson(value, indentLevel = 0) {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const childIndent = '  '.repeat(indentLevel + 1);
    const closingIndent = '  '.repeat(indentLevel);
    const items = value.map((item) => `${childIndent}${serializeXcodeJson(item, indentLevel + 1)}`);
    return `[\n${items.join(',\n')}\n${closingIndent}]`;
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    const childIndent = '  '.repeat(indentLevel + 1);
    const closingIndent = '  '.repeat(indentLevel);
    const lines = entries.map(
      ([key, entryValue]) =>
        `${childIndent}${JSON.stringify(key)} : ${serializeXcodeJson(entryValue, indentLevel + 1)}`,
    );
    return `{\n${lines.join(',\n')}\n${closingIndent}}`;
  }

  return JSON.stringify(value);
}

export function formatPackageResolved(pins, schemaVersion = 2) {
  const sortedPins = [...pins]
    .sort((left, right) => {
      const leftLower = left.identity.toLowerCase();
      const rightLower = right.identity.toLowerCase();
      if (leftLower !== rightLower) return leftLower < rightLower ? -1 : 1;
      return left.identity < right.identity ? -1 : left.identity > right.identity ? 1 : 0;
    })
    .map((pin) => ({
      identity: pin.identity,
      kind: 'remoteSourceControl',
      location: pin.location,
      state: {
        revision: pin.state.revision.toLowerCase(),
        version: pin.state.version,
      },
    }));

  return `${serializeXcodeJson({ pins: sortedPins, version: schemaVersion })}\n`;
}

export function resolvePackageResolvedPins({
  packageSwiftContent,
  localPackageManifests = [],
  existingPackageResolvedContent = '',
  execFileSyncImpl = execFileSync,
}) {
  const { packages: requiredPackages, errors } = collectSwiftPackageRequirements(
    packageSwiftContent,
    localPackageManifests,
  );
  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }

  const existingPinsByIdentity = new Map();
  if (existingPackageResolvedContent) {
    try {
      const parsed = JSON.parse(existingPackageResolvedContent);
      if (parsed && Array.isArray(parsed.pins)) {
        for (const pin of parsed.pins) {
          if (pin && typeof pin.identity === 'string') {
            existingPinsByIdentity.set(pin.identity.trim(), pin);
          }
        }
      }
    } catch {
      // Ignore malformed existing lockfiles when regenerating pins.
    }
  }

  const resolvedPins = [];
  for (const [identity, requiredPkg] of requiredPackages.entries()) {
    const existingPin = existingPinsByIdentity.get(identity);
    const existingRevision = existingPin?.state?.revision;
    const existingVersion = existingPin?.state?.version;
    const canKeepExistingPin =
      existingPin?.kind === 'remoteSourceControl' &&
      typeof existingPin.location === 'string' &&
      normalizeSwiftPackageUrl(existingPin.location) === requiredPkg.normalizedUrl &&
      typeof existingRevision === 'string' &&
      LOWERCASE_SHA_PATTERN.test(existingRevision) &&
      typeof existingVersion === 'string' &&
      Boolean(parseSemver(existingVersion)) &&
      requiredPkg.requirements.every((requirement) =>
        versionSatisfiesRequirement(existingVersion, requirement),
      );

    if (canKeepExistingPin) {
      resolvedPins.push({
        identity,
        kind: 'remoteSourceControl',
        location: requiredPkg.location,
        state: {
          revision: existingRevision,
          version: existingVersion,
        },
      });
      continue;
    }

    const lsRemoteOutput = execFileSyncImpl('git', ['ls-remote', '--tags', requiredPkg.location], {
      encoding: 'utf8',
      timeout: IOS_GIT_LS_REMOTE_TIMEOUT_MS,
    });
    const matchingTags = parseGitLsRemoteTags(lsRemoteOutput).filter((tag) =>
      requiredPkg.requirements.every((requirement) =>
        versionSatisfiesRequirement(tag.version, requirement),
      ),
    );
    const bestTag = matchingTags.at(-1);
    if (!bestTag) {
      const formattedReqs = requiredPkg.requirements
        .map((req) => `${req.raw} (${req.source})`)
        .join(', ');
      throw new Error(
        `Unable to resolve a SemVer tag for SwiftPM package "${identity}" (${requiredPkg.location}) matching ${formattedReqs}.`,
      );
    }

    resolvedPins.push({
      identity,
      kind: 'remoteSourceControl',
      location: requiredPkg.location,
      state: {
        revision: bestTag.revision,
        version: bestTag.version,
      },
    });
  }

  return {
    pins: resolvedPins,
    content: formatPackageResolved(resolvedPins, 2),
  };
}

function extractPbxprojSection(pbxprojContent, sectionName) {
  const beginMarker = `/* Begin ${sectionName} section */`;
  const endMarker = `/* End ${sectionName} section */`;
  const start = pbxprojContent.indexOf(beginMarker);
  const end = pbxprojContent.indexOf(endMarker);
  if (start === -1 || end === -1 || end < start) {
    return '';
  }
  return pbxprojContent.slice(start + beginMarker.length, end);
}

function extractPbxprojBalancedBraces(source, openBraceIndex) {
  if (source[openBraceIndex] !== '{') {
    return null;
  }
  let depth = 0;
  let quote = null;

  for (let index = openBraceIndex; index < source.length; index += 1) {
    const ch = source[index];
    const next = source[index + 1];

    if (quote !== null) {
      if (ch === '\\' && index + 1 < source.length) {
        index += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        index += 1;
      }
      index += 1;
      continue;
    }

    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          body: source.slice(openBraceIndex + 1, index),
          endIndex: index,
        };
      }
    }
  }

  return null;
}

function parseXcBuildConfigurations(pbxprojContent) {
  const section = extractPbxprojSection(pbxprojContent, 'XCBuildConfiguration');
  const configs = [];
  const entryHeaderPattern = /([0-9A-Za-z]{24})(?:\s*\/\*\s*([^*]*?)\s*\*\/)?\s*=\s*\{/g;
  let searchFrom = 0;

  while (searchFrom < section.length) {
    entryHeaderPattern.lastIndex = searchFrom;
    const match = entryHeaderPattern.exec(section);
    if (!match) {
      break;
    }
    const openBraceIndex = match.index + match[0].length - 1;
    const extracted = extractPbxprojBalancedBraces(section, openBraceIndex);
    if (!extracted) {
      break;
    }

    const strippedBody = stripCodeComments(extracted.body);
    const nameMatch = /^\s*name\s*=\s*([^;]+);/m.exec(strippedBody);
    const configName = (nameMatch?.[1] ?? match[2] ?? match[1]).trim().replace(/^"(.*)"$/, '$1');
    const baseConfigMatch = /^\s*baseConfigurationReference\s*=\s*([^;]+);/m.exec(strippedBody);
    const baseConfigurationReference = baseConfigMatch
      ? baseConfigMatch[1].trim().replace(/^"(.*)"$/, '$1')
      : null;

    let buildSettingsBody = '';
    const buildSettingsMatch = /\bbuildSettings\s*=\s*\{/.exec(strippedBody);
    if (buildSettingsMatch) {
      const settingsBraceIndex = buildSettingsMatch.index + buildSettingsMatch[0].length - 1;
      const extractedSettings = extractPbxprojBalancedBraces(strippedBody, settingsBraceIndex);
      buildSettingsBody = extractedSettings?.body ?? '';
    }

    configs.push({
      id: match[1],
      name: configName,
      baseConfigurationReference,
      buildSettingsBody,
    });

    searchFrom = extracted.endIndex + 1;
  }

  return configs;
}

export function syncMarketingVersion(pbxprojContent, expectedVersion) {
  const pattern = /^(\s*MARKETING_VERSION = )([^;]+)(;)$/gm;
  let matchCount = 0;
  const content = pbxprojContent.replace(pattern, (_full, prefix, _current, suffix) => {
    matchCount += 1;
    return `${prefix}${expectedVersion}${suffix}`;
  });

  if (matchCount < 2) {
    throw new Error(
      'Expected Debug and Release MARKETING_VERSION settings in ios/App/App.xcodeproj/project.pbxproj.',
    );
  }

  return {
    content,
    updated: content !== pbxprojContent,
  };
}

function validatePackageSwiftPlugins({
  strippedPackageSwift,
  iosPlugins,
  packageSwiftPath,
  checkPathsOnDisk,
  errors,
}) {
  const localPackageMatches = Array.from(
    strippedPackageSwift.matchAll(
      /\.package\(\s*name:\s*"([^"]+)"\s*,\s*path:\s*"([^"]+)"(?:\s*,[^)]*)?\)/g,
    ),
  );
  const declaredPackages = new Map();
  for (const match of localPackageMatches) {
    const [, pkgName, pkgPath] = match;
    if (declaredPackages.has(pkgName)) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift declares duplicate Swift package "${pkgName}".`,
      );
    }
    declaredPackages.set(pkgName, pkgPath);
  }

  for (const plugin of iosPlugins) {
    if (!declaredPackages.has(plugin.packageName)) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift is missing Swift package "${plugin.packageName}" for plugin "${plugin.id}".`,
      );
      continue;
    }

    const declaredPath = declaredPackages.get(plugin.packageName);
    if (plugin.packagePath && declaredPath !== plugin.packagePath) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift maps Swift package "${plugin.packageName}" to "${declaredPath}", expected "${plugin.packagePath}".`,
      );
    }

    if (checkPathsOnDisk && packageSwiftPath) {
      const resolvedPath = resolve(dirname(packageSwiftPath), declaredPath);
      if (!existsSync(resolvedPath)) {
        errors.push(
          `ios/App/CapApp-SPM/Package.swift references missing package directory "${declaredPath}" for "${plugin.packageName}".`,
        );
      }
    }
  }

  const expectedPackageNames = new Set(iosPlugins.map((plugin) => plugin.packageName));
  for (const declaredName of declaredPackages.keys()) {
    if (!expectedPackageNames.has(declaredName)) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift declares unexpected Swift package "${declaredName}" not present in installed Capacitor plugins.`,
      );
    }
  }

  const productMatches = Array.from(
    strippedPackageSwift.matchAll(
      /\.product\(\s*name:\s*"([^"]+)"\s*,\s*package:\s*"([^"]+)"(?:\s*,[^)]*)?\)/g,
    ),
  );
  const declaredProducts = new Map();
  for (const match of productMatches) {
    const [, productName, packageName] = match;
    const key = `${productName}@${packageName}`;
    if (declaredProducts.has(key)) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift target CapApp-SPM declares duplicate product "${productName}" (package "${packageName}").`,
      );
    }
    declaredProducts.set(key, { productName, packageName });
  }

  const expectedProducts = [
    { productName: 'Capacitor', packageName: 'capacitor-swift-pm', label: '@capacitor/ios' },
    { productName: 'Cordova', packageName: 'capacitor-swift-pm', label: '@capacitor/ios' },
    ...iosPlugins.map((plugin) => ({
      productName: plugin.productName,
      packageName: plugin.packageName,
      label: plugin.id,
    })),
  ];

  const expectedProductKeys = new Set();
  for (const expected of expectedProducts) {
    const key = `${expected.productName}@${expected.packageName}`;
    expectedProductKeys.add(key);
    if (!declaredProducts.has(key)) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift target CapApp-SPM is missing product "${expected.productName}" from package "${expected.packageName}" (${expected.label}).`,
      );
    }
  }

  for (const [key, entry] of declaredProducts) {
    if (!expectedProductKeys.has(key)) {
      errors.push(
        `ios/App/CapApp-SPM/Package.swift target CapApp-SPM declares unexpected product "${entry.productName}" (package "${entry.packageName}").`,
      );
    }
  }
}

function parseDeclaredNpmRequirement(rawRange) {
  const trimmed = typeof rawRange === 'string' ? rawRange.trim() : '';
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('^')) {
    const lower = trimmed.slice(1).trim();
    const parsed = parseSemver(lower);
    if (!parsed || parsed.major === 0) {
      return null;
    }
    return { kind: 'upToNextMajor', lower };
  }
  if (trimmed.startsWith('~')) {
    const lower = trimmed.slice(1).trim();
    if (!parseSemver(lower)) {
      return null;
    }
    return { kind: 'upToNextMinor', lower };
  }
  if (parseSemver(trimmed)) {
    return { kind: 'exact', version: trimmed };
  }
  return null;
}

function validateCapacitorLockstep({
  capacitorDeclaredVersions,
  capacitorInstalledVersions,
  errors,
}) {
  const normalizeVersionEntry = (record, pkgName) => {
    const value = record?.[pkgName];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };

  if (capacitorDeclaredVersions !== undefined) {
    const declaredEntries = LOCKSTEP_CAPACITOR_PACKAGES.map((pkgName) => [
      pkgName,
      normalizeVersionEntry(capacitorDeclaredVersions, pkgName),
    ]);
    const presentDeclared = declaredEntries
      .map(([, range]) => range)
      .filter((range) => range !== null);
    const uniqueDeclared = new Set(presentDeclared);

    if (presentDeclared.length !== LOCKSTEP_CAPACITOR_PACKAGES.length || uniqueDeclared.size > 1) {
      const summary = declaredEntries
        .map(([pkgName, range]) => `${pkgName}@${range ?? 'missing'}`)
        .join(', ');
      errors.push(
        `package.json must declare matching version ranges across ${LOCKSTEP_CAPACITOR_PACKAGES.join(', ')} (found ${summary}).`,
      );
    }
  }

  if (capacitorInstalledVersions !== undefined) {
    const installedEntries = LOCKSTEP_CAPACITOR_PACKAGES.map((pkgName) => [
      pkgName,
      normalizeVersionEntry(capacitorInstalledVersions, pkgName),
    ]);
    const presentInstalled = installedEntries
      .map(([, version]) => version)
      .filter((version) => version !== null);
    const uniqueInstalled = new Set(presentInstalled);

    if (
      presentInstalled.length !== LOCKSTEP_CAPACITOR_PACKAGES.length ||
      uniqueInstalled.size > 1
    ) {
      const summary = installedEntries
        .map(([pkgName, version]) => `${pkgName}@${version ?? 'missing'}`)
        .join(', ');
      errors.push(
        `Installed Capacitor packages must resolve to the same version across ${LOCKSTEP_CAPACITOR_PACKAGES.join(', ')} (found ${summary}).`,
      );
    } else if (capacitorDeclaredVersions !== undefined) {
      for (const [pkgName, installedVersion] of installedEntries) {
        const declaredRange = normalizeVersionEntry(capacitorDeclaredVersions, pkgName);
        const requirement = parseDeclaredNpmRequirement(declaredRange);
        if (
          installedVersion &&
          requirement &&
          !versionSatisfiesRequirement(installedVersion, requirement)
        ) {
          errors.push(
            `Installed ${pkgName}@${installedVersion} in node_modules does not satisfy declared range ${declaredRange} in package.json. Run \`npm ci\`.`,
          );
        }
      }
    }
  }
}

const MIN_NODE_SQLITE_VERSION = [22, 5, 0];

function compareSemverTriples(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) {
      return left[i] - right[i];
    }
  }
  return 0;
}

function parseNvmrcVersion(rawContent) {
  const nonEmptyLines = String(rawContent ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length !== 1) {
    return null;
  }
  const match = /^v?(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(nonEmptyLines[0]);
  if (!match) {
    return null;
  }
  return {
    raw: nonEmptyLines[0],
    major: Number(match[1]),
    minor: match[2] !== undefined ? Number(match[2]) : null,
    patch: match[3] !== undefined ? Number(match[3]) : null,
  };
}

function parseNodeEngineRange(rangeSpec) {
  if (typeof rangeSpec !== 'string') {
    return null;
  }
  const normalized = rangeSpec.trim().replace(/\s+/g, ' ');
  const caretMatch = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(normalized);
  if (caretMatch) {
    const major = Number(caretMatch[1]);
    return {
      min: [major, Number(caretMatch[2]), Number(caretMatch[3])],
      maxExclusive: [major + 1, 0, 0],
    };
  }
  const boundedMatch = /^>=(\d+)\.(\d+)\.(\d+)\s+<(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(normalized);
  if (boundedMatch) {
    return {
      min: [Number(boundedMatch[1]), Number(boundedMatch[2]), Number(boundedMatch[3])],
      maxExclusive: [
        Number(boundedMatch[4]),
        boundedMatch[5] !== undefined ? Number(boundedMatch[5]) : 0,
        boundedMatch[6] !== undefined ? Number(boundedMatch[6]) : 0,
      ],
    };
  }
  return null;
}

export function validateNodeEngineParity({
  nvmrcExists,
  nvmrcContent = '',
  packageNodeEngines = null,
  errors,
}) {
  if (!nvmrcExists) {
    errors.push('Missing Node.js runtime pin at .nvmrc.');
    return;
  }

  const nvmrc = parseNvmrcVersion(nvmrcContent);
  if (!nvmrc) {
    errors.push('.nvmrc must declare a single-line Node.js version (for example "22").');
    return;
  }

  if (typeof packageNodeEngines !== 'string' || packageNodeEngines.trim() === '') {
    errors.push(
      `package.json must declare engines.node within the .nvmrc major range (${nvmrc.major}.x) requiring >=22.5.0.`,
    );
    return;
  }

  const parsedRange = parseNodeEngineRange(packageNodeEngines);
  if (!parsedRange) {
    errors.push(
      `package.json engines.node ("${packageNodeEngines}") must declare a bounded major range (for example ">=22.5.0 <23.0.0" or "^22.5.0") matching .nvmrc (${nvmrc.raw}).`,
    );
    return;
  }

  if (
    parsedRange.min[0] !== nvmrc.major ||
    compareSemverTriples(parsedRange.maxExclusive, [nvmrc.major + 1, 0, 0]) !== 0
  ) {
    errors.push(
      `package.json engines.node ("${packageNodeEngines}") does not stay within .nvmrc (${nvmrc.raw}) major range ${nvmrc.major}.x.`,
    );
    return;
  }

  if (compareSemverTriples(parsedRange.min, MIN_NODE_SQLITE_VERSION) < 0) {
    errors.push(
      `package.json engines.node ("${packageNodeEngines}") must require at least Node.js >=22.5.0 for node:sqlite.`,
    );
    return;
  }

  if (nvmrc.minor !== null) {
    const nvmrcTriple = [nvmrc.major, nvmrc.minor, nvmrc.patch ?? 0];
    if (
      compareSemverTriples(nvmrcTriple, parsedRange.min) < 0 ||
      compareSemverTriples(nvmrcTriple, parsedRange.maxExclusive) >= 0
    ) {
      errors.push(
        `.nvmrc (${nvmrc.raw}) does not satisfy package.json engines.node ("${packageNodeEngines}").`,
      );
    }
  }
}

function validatePackageLockVersionParity({
  packageVersion,
  packageNodeEngines,
  packageLockExists,
  packageLockContent = '',
  errors,
}) {
  if (!packageLockExists) {
    errors.push('Missing npm lockfile at package-lock.json.');
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(packageLockContent);
  } catch {
    errors.push('package-lock.json is not valid JSON.');
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('package-lock.json root value must be a JSON object.');
    return;
  }

  const lockRootVersion =
    typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : null;
  if (lockRootVersion !== packageVersion) {
    errors.push(
      `package-lock.json version (${lockRootVersion ?? 'missing'}) does not match package.json version ${packageVersion}.`,
    );
  }

  const rootPackageEntry =
    parsed.packages &&
    typeof parsed.packages === 'object' &&
    !Array.isArray(parsed.packages) &&
    parsed.packages[''] &&
    typeof parsed.packages[''] === 'object' &&
    !Array.isArray(parsed.packages[''])
      ? parsed.packages['']
      : null;
  if (!rootPackageEntry) {
    errors.push('package-lock.json is missing packages[""] root package metadata.');
    return;
  }

  const rootPackageVersion =
    typeof rootPackageEntry.version === 'string' && rootPackageEntry.version !== ''
      ? rootPackageEntry.version
      : null;
  if (rootPackageVersion !== packageVersion) {
    errors.push(
      `package-lock.json packages[""].version (${rootPackageVersion ?? 'missing'}) does not match package.json version ${packageVersion}.`,
    );
  }

  if (packageNodeEngines !== undefined) {
    const rootPackageNodeEngines =
      typeof rootPackageEntry.engines?.node === 'string' &&
      rootPackageEntry.engines.node.trim() !== ''
        ? rootPackageEntry.engines.node.trim()
        : null;
    if (rootPackageNodeEngines !== packageNodeEngines) {
      errors.push(
        `package-lock.json packages[""].engines.node (${rootPackageNodeEngines ?? 'missing'}) does not match package.json engines.node (${packageNodeEngines ?? 'missing'}).`,
      );
    }
  }
}

function parseXcconfigSettingValues(xcconfigContent, settingName) {
  const values = [];
  for (const rawLine of String(xcconfigContent ?? '').split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/\/\/.*$/, '').trim();
    if (!withoutComment) {
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(withoutComment);
    if (match && match[1] === settingName) {
      values.push(match[2].trim().replace(/^"(.*)"$/, '$1'));
    }
  }
  return values;
}

function extractBuildSettingValues(buildSettingsBody, settingName) {
  const settingPattern = new RegExp(`^\\s*${settingName}\\s*=\\s*([^;]+);`, 'gm');
  return Array.from(buildSettingsBody.matchAll(settingPattern), (match) =>
    match[1].trim().replace(/^"(.*)"$/, '$1'),
  );
}

function isTruthyBuildSetting(value) {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  return normalized === 'true' || normalized === 'yes' || normalized === '1';
}

export function validateIosManifests({
  packageVersion,
  packageNodeEngines,
  nvmrcExists,
  nvmrcContent,
  capacitorIosVersion,
  capacitorDeclaredVersions,
  capacitorInstalledVersions,
  packageLockExists,
  packageLockContent,
  packageSwiftPath,
  packageSwiftContent,
  pbxprojContent,
  infoPlistContent,
  privacyManifestExists,
  privacyManifestContent = '',
  debugXcconfigExists,
  debugXcconfigContent = '',
  expectedLocales = [],
  expectedAppId,
  iosPlugins,
  pluginResolutionErrors = [],
  checkPathsOnDisk = Boolean(packageSwiftPath),
  packageResolvedExists,
  packageResolvedContent,
  localPackageManifests = [],
}) {
  const errors = [...pluginResolutionErrors];
  validateCapacitorLockstep({
    capacitorDeclaredVersions,
    capacitorInstalledVersions,
    errors,
  });
  if (nvmrcExists !== undefined || nvmrcContent !== undefined || packageNodeEngines !== undefined) {
    validateNodeEngineParity({
      nvmrcExists: nvmrcExists ?? true,
      nvmrcContent: nvmrcContent ?? '',
      packageNodeEngines: packageNodeEngines ?? null,
      errors,
    });
  }
  if (packageLockExists !== undefined || packageLockContent !== undefined) {
    validatePackageLockVersionParity({
      packageVersion,
      packageNodeEngines,
      packageLockExists: packageLockExists ?? true,
      packageLockContent: packageLockContent ?? '',
      errors,
    });
  }

  const strippedPackageSwift = stripCodeComments(packageSwiftContent);
  const expectedCapacitorIosVersion =
    capacitorIosVersion !== undefined
      ? capacitorIosVersion
      : (capacitorInstalledVersions?.['@capacitor/ios'] ?? null);

  const spmMatch =
    /\.package\(\s*url:\s*"https:\/\/github\.com\/ionic-team\/capacitor-swift-pm\.git",\s*exact:\s*"([^"]+)"\s*\)/.exec(
      strippedPackageSwift,
    );
  const pinnedSpmVersion = spmMatch?.[1] ?? null;
  if (pinnedSpmVersion !== expectedCapacitorIosVersion) {
    errors.push(
      `ios/App/CapApp-SPM/Package.swift pins capacitor-swift-pm to ${pinnedSpmVersion ?? 'missing'}, expected ${expectedCapacitorIosVersion} from @capacitor/ios.`,
    );
  }

  if (Array.isArray(iosPlugins)) {
    validatePackageSwiftPlugins({
      strippedPackageSwift,
      iosPlugins,
      packageSwiftPath,
      checkPathsOnDisk,
      errors,
    });
  }

  if (packageResolvedExists !== undefined || packageResolvedContent !== undefined) {
    const resolvedValidation = validatePackageResolved({
      packageSwiftContent,
      localPackageManifests,
      packageResolvedExists: Boolean(packageResolvedExists),
      packageResolvedContent: packageResolvedContent ?? '',
    });
    errors.push(...resolvedValidation.errors);
  }

  const marketingVersions = Array.from(
    pbxprojContent.matchAll(/^\s*MARKETING_VERSION = ([^;]+);$/gm),
    (match) => match[1].trim().replace(/^"(.*)"$/, '$1'),
  );
  if (
    marketingVersions.length < 2 ||
    marketingVersions.some((version) => version !== packageVersion)
  ) {
    errors.push(
      `ios/App/App.xcodeproj/project.pbxproj MARKETING_VERSION (${marketingVersions.join(', ') || 'missing'}) does not match package.json version ${packageVersion}.`,
    );
  }

  if (expectedAppId !== undefined) {
    const bundleIdentifiers = Array.from(
      pbxprojContent.matchAll(/^\s*PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);$/gm),
      (match) => match[1].trim().replace(/^"(.*)"$/, '$1'),
    );
    if (
      !expectedAppId ||
      bundleIdentifiers.length < 2 ||
      bundleIdentifiers.some((bundleId) => bundleId !== expectedAppId)
    ) {
      errors.push(
        `ios/App/App.xcodeproj/project.pbxproj PRODUCT_BUNDLE_IDENTIFIER (${bundleIdentifiers.join(', ') || 'missing'}) does not match capacitor.config.ts appId ${expectedAppId || 'missing'}.`,
      );
    }
  }

  const fileReferenceSection = extractPbxprojSection(pbxprojContent, 'PBXFileReference');
  const xcBuildConfigs = parseXcBuildConfigurations(pbxprojContent);
  if (xcBuildConfigs.length !== 4) {
    errors.push(
      `ios/App/App.xcodeproj/project.pbxproj must define all 4 XCBuildConfiguration blocks (found ${xcBuildConfigs.length}).`,
    );
  }

  for (const warningSetting of ['SWIFT_TREAT_WARNINGS_AS_ERRORS', 'GCC_TREAT_WARNINGS_AS_ERRORS']) {
    const invalidBlocks = xcBuildConfigs
      .map((config) => {
        const values = extractBuildSettingValues(config.buildSettingsBody, warningSetting);
        if (values.length === 1 && values[0] === 'YES') {
          return null;
        }
        const rendered = values.length === 0 ? 'missing' : values.join(', ');
        return `${config.name} [${config.id}]=${rendered}`;
      })
      .filter(Boolean);

    if (xcBuildConfigs.length === 0 || invalidBlocks.length > 0) {
      const detail =
        invalidBlocks.length > 0 ? invalidBlocks.join('; ') : 'no build configurations';
      errors.push(
        `ios/App/App.xcodeproj/project.pbxproj must set ${warningSetting} = YES across all 4 XCBuildConfiguration blocks (${detail}).`,
      );
    }
  }

  if (expectedAppId !== undefined) {
    if (!debugXcconfigExists) {
      errors.push('Missing iOS debug xcconfig at ios/debug.xcconfig.');
    } else {
      const capDebugValues = parseXcconfigSettingValues(debugXcconfigContent, 'CAPACITOR_DEBUG');
      if (capDebugValues.length === 0 || capDebugValues.some((value) => value !== 'true')) {
        errors.push('ios/debug.xcconfig must set CAPACITOR_DEBUG = true.');
      }
    }

    const debugXcconfigRefMatch =
      /^\s*([0-9A-Za-z]{24})\b[^\n]*=\s*\{isa = PBXFileReference;[^\n]*\bpath = "?\.\.\/debug\.xcconfig"?;/m.exec(
        fileReferenceSection,
      );
    const debugXcconfigFileRefId = debugXcconfigRefMatch?.[1] ?? null;

    const debugXcconfigRefIds = new Set();
    for (const refMatch of fileReferenceSection.matchAll(
      /^\s*([0-9A-Za-z]{24})\b[^\n]*=\s*\{isa = PBXFileReference;[^\n]*(?:\bname\s*=\s*"?debug\.xcconfig"?|\bpath\s*=\s*"?(?:[^";]*\/)?debug\.xcconfig"?)/gm,
    )) {
      debugXcconfigRefIds.add(refMatch[1]);
    }

    const debugConfigs = xcBuildConfigs.filter((config) => config.name === 'Debug');
    const releaseConfigs = xcBuildConfigs.filter((config) => config.name === 'Release');
    if (xcBuildConfigs.length === 4 && (debugConfigs.length !== 2 || releaseConfigs.length !== 2)) {
      errors.push(
        `ios/App/App.xcodeproj/project.pbxproj must define 2 Debug and 2 Release XCBuildConfiguration blocks (found ${debugConfigs.length} Debug, ${releaseConfigs.length} Release).`,
      );
    }

    if (!debugXcconfigFileRefId) {
      errors.push(
        'ios/App/App.xcodeproj/project.pbxproj is missing a PBXFileReference for ../debug.xcconfig.',
      );
    } else {
      const invalidDebugBlocks = debugConfigs
        .filter((config) => config.baseConfigurationReference !== debugXcconfigFileRefId)
        .map(
          (config) =>
            `${config.name} [${config.id}]=${config.baseConfigurationReference ?? 'missing'}`,
        );
      if (invalidDebugBlocks.length > 0) {
        errors.push(
          `ios/App/App.xcodeproj/project.pbxproj Debug XCBuildConfiguration blocks must attach ios/debug.xcconfig via baseConfigurationReference (${invalidDebugBlocks.join('; ')}).`,
        );
      }
    }

    const releaseWithDebugXcconfig = releaseConfigs
      .filter(
        (config) =>
          config.baseConfigurationReference !== null &&
          debugXcconfigRefIds.has(config.baseConfigurationReference),
      )
      .map((config) => `${config.name} [${config.id}]=${config.baseConfigurationReference}`);
    if (releaseWithDebugXcconfig.length > 0) {
      errors.push(
        `ios/App/App.xcodeproj/project.pbxproj Release XCBuildConfiguration blocks must not attach debug.xcconfig (${releaseWithDebugXcconfig.join('; ')}).`,
      );
    }

    const releaseWithCapacitorDebug = releaseConfigs
      .map((config) => {
        const truthyValues = extractBuildSettingValues(
          config.buildSettingsBody,
          'CAPACITOR_DEBUG',
        ).filter(isTruthyBuildSetting);
        return truthyValues.length > 0
          ? `${config.name} [${config.id}]=${truthyValues.join(', ')}`
          : null;
      })
      .filter(Boolean);
    if (releaseWithCapacitorDebug.length > 0) {
      errors.push(
        `ios/App/App.xcodeproj/project.pbxproj Release XCBuildConfiguration blocks must not set CAPACITOR_DEBUG = true (${releaseWithCapacitorDebug.join('; ')}).`,
      );
    }

    const releaseWithTestability = releaseConfigs
      .map((config) => {
        const truthyValues = extractBuildSettingValues(
          config.buildSettingsBody,
          'ENABLE_TESTABILITY',
        ).filter(isTruthyBuildSetting);
        return truthyValues.length > 0
          ? `${config.name} [${config.id}]=${truthyValues.join(', ')}`
          : null;
      })
      .filter(Boolean);
    if (releaseWithTestability.length > 0) {
      errors.push(
        `ios/App/App.xcodeproj/project.pbxproj Release XCBuildConfiguration blocks must not set ENABLE_TESTABILITY = YES (${releaseWithTestability.join('; ')}).`,
      );
    }
  }

  if (/COCOAPODS/.test(stripCodeComments(pbxprojContent))) {
    errors.push(
      'ios/App/App.xcodeproj/project.pbxproj must not define stale COCOAPODS flags in build settings.',
    );
  }

  const infoPlistParsed = parseXmlPlist(infoPlistContent, 'ios/App/App/Info.plist');
  if (!infoPlistParsed.ok) {
    errors.push(infoPlistParsed.error);
  } else {
    if (
      infoPlistParsed.fieldTypes.CFBundleShortVersionString !== 'string' ||
      infoPlistParsed.dict.CFBundleShortVersionString !== '$(MARKETING_VERSION)'
    ) {
      errors.push(
        'ios/App/App/Info.plist must set CFBundleShortVersionString to $(MARKETING_VERSION).',
      );
    }

    if (expectedAppId !== undefined) {
      const bundleIdentifierValue = infoPlistParsed.dict.CFBundleIdentifier;
      if (
        infoPlistParsed.fieldTypes.CFBundleIdentifier !== 'string' ||
        (bundleIdentifierValue !== '$(PRODUCT_BUNDLE_IDENTIFIER)' &&
          bundleIdentifierValue !== expectedAppId)
      ) {
        errors.push(
          'ios/App/App/Info.plist must set CFBundleIdentifier to $(PRODUCT_BUNDLE_IDENTIFIER).',
        );
      }

      const requiredNonEmptyStrings = [
        'CFBundleDisplayName',
        'CFBundleExecutable',
        'CFBundleName',
        'CFBundleVersion',
      ];
      for (const keyName of requiredNonEmptyStrings) {
        if (
          infoPlistParsed.fieldTypes[keyName] !== 'string' ||
          infoPlistParsed.dict[keyName].trim() === ''
        ) {
          errors.push(`ios/App/App/Info.plist is missing required string key ${keyName}.`);
        }
      }

      if (
        infoPlistParsed.fieldTypes.CFBundlePackageType !== 'string' ||
        infoPlistParsed.dict.CFBundlePackageType !== 'APPL'
      ) {
        errors.push('ios/App/App/Info.plist must set CFBundlePackageType to APPL.');
      }

      if (
        infoPlistParsed.fieldTypes.CFBundleDevelopmentRegion !== 'string' ||
        infoPlistParsed.dict.CFBundleDevelopmentRegion !== 'en'
      ) {
        errors.push('ios/App/App/Info.plist must set CFBundleDevelopmentRegion to en.');
      }

      if (
        infoPlistParsed.fieldTypes.CAPACITOR_DEBUG !== 'string' ||
        infoPlistParsed.dict.CAPACITOR_DEBUG !== '$(CAPACITOR_DEBUG)'
      ) {
        errors.push('ios/App/App/Info.plist must set CAPACITOR_DEBUG to $(CAPACITOR_DEBUG).');
      }

      if (
        infoPlistParsed.fieldTypes.NSAppTransportSecurity !== 'dict' ||
        infoPlistParsed.dict.NSAppTransportSecurity?.NSAllowsArbitraryLoads !== true
      ) {
        errors.push(
          'ios/App/App/Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads to true.',
        );
      }

      if (
        Object.hasOwn(infoPlistParsed.dict, 'UIFileSharingEnabled') &&
        infoPlistParsed.dict.UIFileSharingEnabled !== false
      ) {
        errors.push('ios/App/App/Info.plist must not set UIFileSharingEnabled to true.');
      }

      if (
        Object.hasOwn(infoPlistParsed.dict, 'LSSupportsOpeningDocumentsInPlace') &&
        infoPlistParsed.dict.LSSupportsOpeningDocumentsInPlace !== false
      ) {
        errors.push(
          'ios/App/App/Info.plist must not set LSSupportsOpeningDocumentsInPlace to true.',
        );
      }

      const plistLocales = infoPlistParsed.dict.CFBundleLocalizations;
      if (
        infoPlistParsed.fieldTypes.CFBundleLocalizations !== 'array' ||
        !Array.isArray(plistLocales) ||
        plistLocales.some((entry) => typeof entry !== 'string' || entry.trim() === '')
      ) {
        errors.push(
          'ios/App/App/Info.plist must declare CFBundleLocalizations as an array of locale strings matching SUPPORTED_LOCALES.',
        );
      } else if (Array.isArray(expectedLocales) && expectedLocales.length > 0) {
        const matchesExactly =
          plistLocales.length === expectedLocales.length &&
          plistLocales.every((code, index) => code === expectedLocales[index]);
        if (!matchesExactly) {
          errors.push(
            `ios/App/App/Info.plist CFBundleLocalizations [${plistLocales.join(', ')}] do not match src/lib/i18n/index.svelte.ts SUPPORTED_LOCALES [${expectedLocales.join(', ')}].`,
          );
        }
      }
    }
  }

  if (Array.isArray(expectedLocales) && expectedLocales.length > 0) {
    const projectSection = extractPbxprojSection(pbxprojContent, 'PBXProject');
    const knownRegionsMatch = /\bknownRegions\s*=\s*\(([^)]*)\)\s*;/.exec(
      stripCodeComments(projectSection),
    );
    if (!knownRegionsMatch) {
      errors.push(
        'ios/App/App.xcodeproj/project.pbxproj PBXProject must define knownRegions matching src/lib/i18n/index.svelte.ts SUPPORTED_LOCALES.',
      );
    } else {
      const rawRegions = knownRegionsMatch[1]
        .split(',')
        .map((token) => token.trim())
        .filter(Boolean)
        .map((token) => token.replace(/^"(.*)"$/, '$1'));
      const seenRegions = new Set();
      let hasBase = false;
      const localeRegions = [];
      for (const region of rawRegions) {
        if (seenRegions.has(region)) {
          errors.push(
            `ios/App/App.xcodeproj/project.pbxproj knownRegions declares duplicate region "${region}".`,
          );
        }
        seenRegions.add(region);
        if (region === 'Base') {
          hasBase = true;
        } else {
          localeRegions.push(region);
        }
      }
      if (!hasBase) {
        errors.push(
          'ios/App/App.xcodeproj/project.pbxproj knownRegions must include Base for Base.lproj storyboards.',
        );
      }
      const matchesExactly =
        localeRegions.length === expectedLocales.length &&
        localeRegions.every((code, index) => code === expectedLocales[index]);
      if (!matchesExactly) {
        errors.push(
          `ios/App/App.xcodeproj/project.pbxproj knownRegions [${localeRegions.join(', ')}] do not match src/lib/i18n/index.svelte.ts SUPPORTED_LOCALES [${expectedLocales.join(', ')}].`,
        );
      }
    }
  }

  if (!privacyManifestExists) {
    errors.push('Missing privacy manifest at ios/App/App/PrivacyInfo.xcprivacy.');
  } else {
    const privacyParsed = parseXmlPlist(
      privacyManifestContent,
      'ios/App/App/PrivacyInfo.xcprivacy',
    );
    if (!privacyParsed.ok) {
      errors.push(privacyParsed.error);
    } else if (expectedAppId === undefined) {
      if (
        privacyParsed.fieldTypes.NSPrivacyAccessedAPITypes !== 'array' ||
        privacyParsed.fieldTypes.NSPrivacyTracking !== 'boolean'
      ) {
        errors.push(
          'ios/App/App/PrivacyInfo.xcprivacy is missing required Apple privacy manifest keys.',
        );
      }
    } else {
      if (
        privacyParsed.fieldTypes.NSPrivacyTracking !== 'boolean' ||
        privacyParsed.dict.NSPrivacyTracking !== false
      ) {
        errors.push('ios/App/App/PrivacyInfo.xcprivacy must set NSPrivacyTracking to false.');
      }

      if (
        privacyParsed.fieldTypes.NSPrivacyCollectedDataTypes !== 'array' ||
        !Array.isArray(privacyParsed.dict.NSPrivacyCollectedDataTypes) ||
        privacyParsed.dict.NSPrivacyCollectedDataTypes.length !== 0
      ) {
        errors.push(
          'ios/App/App/PrivacyInfo.xcprivacy must declare an empty NSPrivacyCollectedDataTypes array.',
        );
      }

      const apiTypes = privacyParsed.dict.NSPrivacyAccessedAPITypes;
      const hasFileTimestampC6171 =
        privacyParsed.fieldTypes.NSPrivacyAccessedAPITypes === 'array' &&
        Array.isArray(apiTypes) &&
        apiTypes.some(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            !Array.isArray(entry) &&
            entry.NSPrivacyAccessedAPIType === 'NSPrivacyAccessedAPICategoryFileTimestamp' &&
            Array.isArray(entry.NSPrivacyAccessedAPITypeReasons) &&
            entry.NSPrivacyAccessedAPITypeReasons.includes('C617.1'),
        );
      if (!hasFileTimestampC6171) {
        errors.push(
          'ios/App/App/PrivacyInfo.xcprivacy NSPrivacyAccessedAPITypes must declare NSPrivacyAccessedAPICategoryFileTimestamp with reason C617.1.',
        );
      }
    }
  }

  const fileRefMatch =
    /^\s*([0-9A-F]{24})\b[^\n]*=\s*\{isa = PBXFileReference;[^\n]*\bpath = "?PrivacyInfo\.xcprivacy"?;/m.exec(
      fileReferenceSection,
    );
  const privacyFileRefId = fileRefMatch?.[1] ?? null;

  if (!privacyFileRefId) {
    errors.push(
      'ios/App/App.xcodeproj/project.pbxproj is missing a PBXFileReference for PrivacyInfo.xcprivacy.',
    );
  } else {
    const buildFileSection = extractPbxprojSection(pbxprojContent, 'PBXBuildFile');
    const buildFileMatch = new RegExp(
      `^\\s*([0-9A-F]{24})\\b[^\\n]*=\\s*\\{isa = PBXBuildFile;[^\\n]*\\bfileRef = ${privacyFileRefId}\\b`,
      'm',
    ).exec(buildFileSection);
    const privacyBuildFileId = buildFileMatch?.[1] ?? null;

    if (!privacyBuildFileId) {
      errors.push(
        'ios/App/App.xcodeproj/project.pbxproj is missing a PBXBuildFile for PrivacyInfo.xcprivacy.',
      );
    } else {
      const resourcesSection = extractPbxprojSection(pbxprojContent, 'PBXResourcesBuildPhase');
      const inResources = new RegExp(`\\b${privacyBuildFileId}\\b`).test(resourcesSection);
      if (!inResources) {
        errors.push(
          'ios/App/App.xcodeproj/project.pbxproj omits PrivacyInfo.xcprivacy from PBXResourcesBuildPhase target resources.',
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function readLocalPackageManifests(rootDir, packageSwiftPath, packageSwiftContent) {
  const localPackageManifests = [];
  const visitedPaths = new Set([resolve(packageSwiftPath)]);

  const collectFromManifest = (manifestPath, manifestContent, isRoot = false) => {
    const label = relative(rootDir, manifestPath).replaceAll('\\', '/');
    const parsed = parseSwiftPackageManifest(manifestContent, label);
    for (const localPkg of parsed.localPackages) {
      const resolvedDir = resolve(dirname(manifestPath), localPkg.path);
      const childManifestPath = join(resolvedDir, 'Package.swift');
      if (visitedPaths.has(childManifestPath)) {
        continue;
      }
      visitedPaths.add(childManifestPath);

      const exists = existsSync(childManifestPath);
      const childContent = exists ? readFileSync(childManifestPath, 'utf8') : '';
      localPackageManifests.push({
        name: localPkg.name ?? basename(resolvedDir),
        path: isRoot
          ? localPkg.path
          : relative(dirname(packageSwiftPath), resolvedDir).replaceAll('\\', '/'),
        relativePath: relative(rootDir, childManifestPath).replaceAll('\\', '/'),
        exists,
        content: childContent,
      });

      if (exists) {
        collectFromManifest(childManifestPath, childContent, false);
      }
    }
  };

  collectFromManifest(packageSwiftPath, packageSwiftContent, true);
  return localPackageManifests;
}

export function readIosManifestState(rootDir = projectRoot) {
  const packageJson = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const hasCapacitorConfig =
    existsSync(join(rootDir, 'capacitor.config.ts')) ||
    existsSync(join(rootDir, 'capacitor.config.json'));
  const hasPackageDependencies =
    packageJson.dependencies !== undefined || packageJson.devDependencies !== undefined;
  const resolvedPlugins =
    hasCapacitorConfig || hasPackageDependencies ? resolveInstalledCapacitorPlugins(rootDir) : null;

  const capacitorIosPkgPath = join(rootDir, 'node_modules', '@capacitor', 'ios', 'package.json');
  const pluginResolutionErrors = resolvedPlugins ? [...resolvedPlugins.errors] : [];
  let capacitorDeclaredVersions;
  let capacitorInstalledVersions;

  if (hasPackageDependencies) {
    capacitorDeclaredVersions = {};
    capacitorInstalledVersions = {};

    for (const pkgName of LOCKSTEP_CAPACITOR_PACKAGES) {
      const depSpec = packageJson.dependencies?.[pkgName];
      const devDepSpec = packageJson.devDependencies?.[pkgName];
      if (
        typeof depSpec === 'string' &&
        typeof devDepSpec === 'string' &&
        depSpec.trim() !== devDepSpec.trim()
      ) {
        pluginResolutionErrors.push(
          `package.json declares conflicting version ranges for "${pkgName}" across dependencies (${depSpec.trim()}) and devDependencies (${devDepSpec.trim()}).`,
        );
      }
      const declaredSpec = depSpec ?? devDepSpec;
      capacitorDeclaredVersions[pkgName] =
        typeof declaredSpec === 'string' && declaredSpec.trim() !== '' ? declaredSpec.trim() : null;

      const pkgJsonPath = join(rootDir, 'node_modules', ...pkgName.split('/'), 'package.json');
      if (existsSync(pkgJsonPath)) {
        const installedVersion = JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version;
        capacitorInstalledVersions[pkgName] =
          typeof installedVersion === 'string' && installedVersion.trim() !== ''
            ? installedVersion.trim()
            : null;
      } else {
        capacitorInstalledVersions[pkgName] = null;
      }
    }
  }

  let capacitorIosVersion = capacitorInstalledVersions?.['@capacitor/ios'] ?? null;
  if (capacitorIosVersion === null) {
    if (existsSync(capacitorIosPkgPath)) {
      capacitorIosVersion = JSON.parse(readFileSync(capacitorIosPkgPath, 'utf8')).version;
    } else {
      pluginResolutionErrors.push(
        'Dependency "@capacitor/ios" is missing from node_modules. Run `npm ci`.',
      );
    }
  }

  const packageLockPath = join(rootDir, 'package-lock.json');
  const hasPackageLock = existsSync(packageLockPath);
  const shouldCheckPackageLock = hasPackageLock || hasCapacitorConfig || hasPackageDependencies;
  const nvmrcPath = join(rootDir, '.nvmrc');
  const hasNvmrc = existsSync(nvmrcPath);
  const shouldCheckNvmrc = hasNvmrc || hasCapacitorConfig || hasPackageDependencies;
  const packageNodeEngines =
    typeof packageJson.engines?.node === 'string' && packageJson.engines.node.trim() !== ''
      ? packageJson.engines.node.trim()
      : null;
  const packageSwiftPath = join(rootDir, 'ios', 'App', 'CapApp-SPM', 'Package.swift');
  const packageSwiftContent = readFileSync(packageSwiftPath, 'utf8');
  const pbxprojPath = join(rootDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  const infoPlistPath = join(rootDir, 'ios', 'App', 'App', 'Info.plist');
  const privacyManifestPath = join(rootDir, 'ios', 'App', 'App', 'PrivacyInfo.xcprivacy');
  const privacyManifestExists = existsSync(privacyManifestPath);
  const debugXcconfigPath = join(rootDir, 'ios', 'debug.xcconfig');
  const debugXcconfigExists = existsSync(debugXcconfigPath);

  const rootI18nPath = join(rootDir, 'src', 'lib', 'i18n', 'index.svelte.ts');
  const fallbackI18nPath = join(projectRoot, 'src', 'lib', 'i18n', 'index.svelte.ts');
  let expectedLocales = [];
  if (existsSync(rootI18nPath)) {
    const parsedLocales = parseSupportedLocalesFromSource(readFileSync(rootI18nPath, 'utf8'));
    if (!parsedLocales.ok) {
      pluginResolutionErrors.push(parsedLocales.error);
    } else {
      expectedLocales = parsedLocales.locales;
    }
  } else if (!existsSync(join(rootDir, 'src')) && existsSync(fallbackI18nPath)) {
    const parsedLocales = parseSupportedLocalesFromSource(readFileSync(fallbackI18nPath, 'utf8'));
    if (!parsedLocales.ok) {
      pluginResolutionErrors.push(parsedLocales.error);
    } else {
      expectedLocales = parsedLocales.locales;
    }
  } else {
    pluginResolutionErrors.push('Missing web locale registry at src/lib/i18n/index.svelte.ts.');
  }

  const packageResolvedPath = join(
    rootDir,
    'ios',
    'App',
    'App.xcodeproj',
    'project.xcworkspace',
    'xcshareddata',
    'swiftpm',
    'Package.resolved',
  );
  const packageResolvedExists = existsSync(packageResolvedPath);
  const localPackageManifests = readLocalPackageManifests(
    rootDir,
    packageSwiftPath,
    packageSwiftContent,
  );

  return {
    packageVersion: resolvedPlugins ? resolvedPlugins.packageVersion : packageJson.version,
    packageNodeEngines: shouldCheckNvmrc ? packageNodeEngines : undefined,
    nvmrcPath,
    nvmrcExists: shouldCheckNvmrc ? hasNvmrc : undefined,
    nvmrcContent: hasNvmrc ? readFileSync(nvmrcPath, 'utf8') : shouldCheckNvmrc ? '' : undefined,
    capacitorIosVersion,
    capacitorDeclaredVersions,
    capacitorInstalledVersions,
    packageLockPath,
    packageLockExists: shouldCheckPackageLock ? hasPackageLock : undefined,
    packageLockContent: hasPackageLock
      ? readFileSync(packageLockPath, 'utf8')
      : shouldCheckPackageLock
        ? ''
        : undefined,
    expectedAppId: resolvedPlugins ? resolvedPlugins.appId : undefined,
    iosPlugins: resolvedPlugins ? resolvedPlugins.iosPlugins : undefined,
    pluginResolutionErrors,
    packageSwiftPath,
    packageSwiftContent,
    pbxprojPath,
    pbxprojContent: readFileSync(pbxprojPath, 'utf8'),
    infoPlistContent: readFileSync(infoPlistPath, 'utf8'),
    privacyManifestExists,
    privacyManifestContent: privacyManifestExists ? readFileSync(privacyManifestPath, 'utf8') : '',
    debugXcconfigPath,
    debugXcconfigExists,
    debugXcconfigContent: debugXcconfigExists ? readFileSync(debugXcconfigPath, 'utf8') : '',
    expectedLocales,
    packageResolvedPath,
    packageResolvedExists,
    packageResolvedContent: packageResolvedExists ? readFileSync(packageResolvedPath, 'utf8') : '',
    localPackageManifests,
  };
}

function syncPackageResolved({
  rootDir = projectRoot,
  env = process.env,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  const state = readIosManifestState(rootDir);
  const currentValidation = validatePackageResolved({
    packageSwiftContent: state.packageSwiftContent,
    localPackageManifests: state.localPackageManifests,
    packageResolvedExists: state.packageResolvedExists,
    packageResolvedContent: state.packageResolvedContent,
  });
  if (currentValidation.ok) {
    return;
  }

  if (platform === 'darwin') {
    const spmCachePath = env.TURNLEAF_SPM_CACHE_DIR || join(homedir(), '.cache', 'turnleaf-spm');
    try {
      execFileSyncImpl(
        'xcodebuild',
        [
          '-resolvePackageDependencies',
          '-project',
          join(rootDir, 'ios', 'App', 'App.xcodeproj'),
          '-scheme',
          'App',
          '-clonedSourcePackagesDirPath',
          spmCachePath,
        ],
        {
          cwd: rootDir,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: IOS_SPM_RESOLVE_TIMEOUT_MS,
        },
      );
      const afterXcodeState = readIosManifestState(rootDir);
      const afterXcodeValidation = validatePackageResolved({
        packageSwiftContent: afterXcodeState.packageSwiftContent,
        localPackageManifests: afterXcodeState.localPackageManifests,
        packageResolvedExists: afterXcodeState.packageResolvedExists,
        packageResolvedContent: afterXcodeState.packageResolvedContent,
      });
      if (afterXcodeValidation.ok) {
        return;
      }
    } catch {
      // Fall back to git ls-remote tag resolution when xcodebuild is unavailable or cannot resolve.
    }
  }

  const resolved = resolvePackageResolvedPins({
    packageSwiftContent: state.packageSwiftContent,
    localPackageManifests: state.localPackageManifests,
    existingPackageResolvedContent: state.packageResolvedContent,
    execFileSyncImpl,
  });
  mkdirSync(dirname(state.packageResolvedPath), { recursive: true });
  writeFileSync(state.packageResolvedPath, resolved.content);
}

const IOS_NPM_PACKAGE_NAME_PATTERN =
  /^(?:@capacitor\/(?!android$)[^/]+|@capacitor-community\/[^/]+|@aparajita\/capacitor-[^/]+|capacitor-[^/]+)$/;

function normalizeLineEndings(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

function sha256Hex(payload) {
  return createHash('sha256').update(payload).digest('hex');
}

function isIosLockfilePackageKey(packageKey, localSpmPackageKeys) {
  const chain = extractNodeModulesPackageChain(packageKey);
  if (chain.length === 0) {
    return false;
  }
  const normalizedKey = normalizeRepoPath(packageKey);
  for (const spmKey of localSpmPackageKeys) {
    if (normalizedKey === spmKey || normalizedKey.startsWith(`${spmKey}/node_modules/`)) {
      return true;
    }
  }
  return IOS_NPM_PACKAGE_NAME_PATTERN.test(chain[0]);
}

export function extractIosLockfileEntries(packageLockInput, packageSwiftContent = '') {
  const lockfile =
    typeof packageLockInput === 'string' ? JSON.parse(packageLockInput) : packageLockInput;
  const packages = lockfile?.packages ?? {};
  const localSpmPackageKeys = extractPackageSwiftNodeModuleKeys(packageSwiftContent);
  const entries = [];
  const matchedRootNames = new Set();

  for (const key of Object.keys(packages).sort()) {
    const chain = extractNodeModulesPackageChain(key);
    if (chain.length === 0 || !isIosLockfilePackageKey(key, localSpmPackageKeys)) {
      continue;
    }
    const entry = packages[key] ?? {};
    matchedRootNames.add(chain[0]);
    entries.push({
      key,
      version: entry.version ?? null,
      resolved: entry.resolved ?? null,
      integrity: entry.integrity ?? null,
    });
  }

  const rootEntry = packages[''] ?? {};
  const rootSpecs = {
    ...(rootEntry.dependencies ?? {}),
    ...(rootEntry.devDependencies ?? {}),
  };
  for (const pkgName of Object.keys(rootSpecs).sort()) {
    const nodeModulesKey = `node_modules/${pkgName}`;
    if (matchedRootNames.has(pkgName)) {
      continue;
    }
    if (localSpmPackageKeys.has(nodeModulesKey) || IOS_NPM_PACKAGE_NAME_PATTERN.test(pkgName)) {
      entries.push({
        key: `root:${pkgName}`,
        version: rootSpecs[pkgName],
        resolved: null,
        integrity: null,
      });
    }
  }

  return entries;
}

export function computeIosSpmCacheKey({
  packageSwiftContent,
  packageLockContent,
  packageResolvedContent = '',
}) {
  const iosLockEntries = extractIosLockfileEntries(packageLockContent, packageSwiftContent);
  return sha256Hex(
    JSON.stringify({
      packageSwift: normalizeLineEndings(packageSwiftContent),
      packageResolved: normalizeLineEndings(packageResolvedContent),
      iosPackages: iosLockEntries,
    }),
  );
}

const IOS_APP_IGNORED_ROOT_ENTRIES = new Set(['public', 'capacitor.config.json', 'config.xml']);
const BINARY_ASSET_EXTENSIONS = new Set([
  '.car',
  '.gif',
  '.icns',
  '.ico',
  '.jpeg',
  '.jpg',
  '.mp3',
  '.nib',
  '.otf',
  '.pdf',
  '.png',
  '.ttf',
  '.wav',
  '.webp',
  '.woff',
  '.woff2',
  '.zip',
]);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export function resolveSimulatorArchs({ env = process.env, arch = process.arch } = {}) {
  const configured = env.TURNLEAF_IOS_SIMULATOR_ARCHS?.trim();
  if (configured) {
    return configured;
  }
  if (arch === 'arm64') {
    return 'arm64';
  }
  if (arch === 'x64') {
    return 'x86_64';
  }
  throw new Error(
    `Unsupported host architecture "${arch}" for iOS Simulator build; set TURNLEAF_IOS_SIMULATOR_ARCHS explicitly.`,
  );
}

function readIosCacheInputFile(absolutePath, relativePath) {
  const rawBytes = readFileSync(absolutePath);
  const lowerName = basename(relativePath).toLowerCase();
  const dotIndex = lowerName.lastIndexOf('.');
  const extension = dotIndex === -1 ? '' : lowerName.slice(dotIndex);

  if (BINARY_ASSET_EXTENSIONS.has(extension) || rawBytes.includes(0)) {
    return {
      path: relativePath,
      content: rawBytes,
    };
  }

  try {
    return {
      path: relativePath,
      content: normalizeLineEndings(UTF8_DECODER.decode(rawBytes)),
    };
  } catch {
    return {
      path: relativePath,
      content: rawBytes,
    };
  }
}

function readTrackedDirectoryFiles(directoryPath, repoPrefix, ignoredRootEntries = null) {
  const files = [];

  const visit = (currentDir, relativePrefix = '') => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      if (relativePrefix === '' && ignoredRootEntries?.has(entry.name)) {
        continue;
      }
      const absolutePath = join(currentDir, entry.name);
      const localPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(absolutePath, localPath);
      } else if (entry.isFile()) {
        files.push(readIosCacheInputFile(absolutePath, `${repoPrefix}/${localPath}`));
      }
    }
  };

  if (existsSync(directoryPath)) {
    visit(directoryPath);
  }
  return files;
}

function readRootCapacitorConfigFiles(rootDir = projectRoot) {
  if (!existsSync(rootDir)) {
    return [];
  }
  return readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith('capacitor.config.'))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => readIosCacheInputFile(join(rootDir, entry.name), entry.name));
}

function readIosXcodeInputFiles(rootDir = projectRoot) {
  return [
    ...readTrackedDirectoryFiles(
      join(rootDir, 'ios', 'App', 'App'),
      'ios/App/App',
      IOS_APP_IGNORED_ROOT_ENTRIES,
    ),
    ...readTrackedDirectoryFiles(
      join(rootDir, 'ios', 'App', 'CapApp-SPM', 'Sources'),
      'ios/App/CapApp-SPM/Sources',
    ),
    ...readRootCapacitorConfigFiles(rootDir),
  ];
}

function readIosAppVersion(rootDir, packageLockContent) {
  const packageJsonPath = join(rootDir, 'package.json');
  if (existsSync(packageJsonPath)) {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    if (typeof packageJson?.version === 'string' && packageJson.version.trim()) {
      return packageJson.version.trim();
    }
  }
  const lockfile = JSON.parse(packageLockContent);
  const fallbackVersion = lockfile?.version ?? lockfile?.packages?.['']?.version ?? '';
  return typeof fallbackVersion === 'string' ? fallbackVersion.trim() : '';
}

function normalizeCacheInputFile(file) {
  const normalizedPath = file.path.replaceAll('\\', '/');
  if (Buffer.isBuffer(file.content) || file.content instanceof Uint8Array) {
    return {
      path: normalizedPath,
      encoding: 'binary',
      sha256: sha256Hex(file.content),
    };
  }
  return {
    path: normalizedPath,
    encoding: 'utf8',
    sha256: sha256Hex(normalizeLineEndings(file.content)),
  };
}

function readXcodeVersion(execFileSyncImpl = execFileSync) {
  return execFileSyncImpl('xcodebuild', ['-version'], {
    encoding: 'utf8',
    timeout: IOS_XCODE_VERSION_TIMEOUT_MS,
  }).trim();
}

export function computeIosIntermediatesCacheKeys({
  spmKey,
  xcodeVersion,
  simulatorArchs = '',
  pbxprojContent,
  debugXcconfigContent,
  appVersion = '',
  inputFiles = [],
}) {
  const normalizedXcodeVersion = normalizeLineEndings(xcodeVersion).trim();
  if (!normalizedXcodeVersion) {
    throw new Error(
      'xcodebuild -version output is required to compute iOS intermediates cache keys.',
    );
  }
  const normalizedArchs = String(simulatorArchs ?? '').trim();
  const normalizedAppVersion = String(appVersion ?? '').trim();
  const normalizedInputFiles = [...inputFiles]
    .map(normalizeCacheInputFile)
    .sort((left, right) => left.path.localeCompare(right.path));

  const xcodeKey = sha256Hex(
    JSON.stringify({
      xcodeVersion: normalizedXcodeVersion,
      simulatorArchs: normalizedArchs,
    }),
  );

  const intermediatesKey = sha256Hex(
    JSON.stringify({
      spmKey,
      xcodeVersion: normalizedXcodeVersion,
      simulatorArchs: normalizedArchs,
      appVersion: normalizedAppVersion,
      pbxproj: normalizeLineEndings(pbxprojContent),
      debugXcconfig: normalizeLineEndings(debugXcconfigContent),
      inputFiles: normalizedInputFiles,
    }),
  );

  return {
    xcodeKey,
    intermediatesKey,
  };
}

export function computeIosCacheKeys({
  rootDir = projectRoot,
  spmOnly = false,
  env = process.env,
  arch = process.arch,
  xcodeVersion,
  execFileSyncImpl = execFileSync,
} = {}) {
  const packageSwiftContent = readFileSync(
    join(rootDir, 'ios', 'App', 'CapApp-SPM', 'Package.swift'),
    'utf8',
  );
  const packageResolvedPath = join(rootDir, ...PACKAGE_RESOLVED_RELATIVE_PATH.split('/'));
  const packageResolvedContent = existsSync(packageResolvedPath)
    ? readFileSync(packageResolvedPath, 'utf8')
    : '';
  const packageLockContent = readFileSync(join(rootDir, 'package-lock.json'), 'utf8');
  const spmKey = computeIosSpmCacheKey({
    packageSwiftContent,
    packageLockContent,
    packageResolvedContent,
  });

  if (spmOnly) {
    return { spmKey };
  }

  const resolvedXcodeVersion =
    xcodeVersion ?? env.TURNLEAF_XCODE_VERSION?.trim() ?? readXcodeVersion(execFileSyncImpl);
  const resolvedSimulatorArchs = resolveSimulatorArchs({ env, arch });
  const pbxprojContent = readFileSync(
    join(rootDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj'),
    'utf8',
  );
  const debugXcconfigContent = readFileSync(join(rootDir, 'ios', 'debug.xcconfig'), 'utf8');
  const appVersion = readIosAppVersion(rootDir, packageLockContent);
  const inputFiles = readIosXcodeInputFiles(rootDir);
  const { xcodeKey, intermediatesKey } = computeIosIntermediatesCacheKeys({
    spmKey,
    xcodeVersion: resolvedXcodeVersion,
    simulatorArchs: resolvedSimulatorArchs,
    pbxprojContent,
    debugXcconfigContent,
    appVersion,
    inputFiles,
  });

  return {
    spmKey,
    xcodeKey,
    intermediatesKey,
  };
}

function verifyGitCleanIos({ cwd = projectRoot, execFileSyncImpl = execFileSync } = {}) {
  const status = execFileSyncImpl('git', ['status', '--porcelain', '--', 'ios'], {
    cwd,
    encoding: 'utf8',
    timeout: IOS_GIT_CLEAN_TIMEOUT_MS,
  }).trim();

  if (!status) {
    return;
  }

  const diff = execFileSyncImpl('git', ['--no-pager', 'diff', '--', 'ios'], {
    cwd,
    encoding: 'utf8',
    timeout: IOS_GIT_CLEAN_TIMEOUT_MS,
  }).trim();
  if (diff) {
    console.error(diff);
  }
  throw new Error(
    `iOS project files have uncommitted or out-of-sync changes:\n${status}\nRun \`npm run ios:sync\` and commit the updated files in ios/.`,
  );
}

export async function syncIosProject({
  check = false,
  manifestsOnly = false,
  env = process.env,
  rootDir = projectRoot,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  run = runCommand,
  webBuildTimeoutMs = IOS_WEB_BUILD_TIMEOUT_MS,
  capSyncTimeoutMs = IOS_CAP_SYNC_TIMEOUT_MS,
} = {}) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

  if (check) {
    const preSyncValidation = validateIosManifests(readIosManifestState(rootDir));
    if (!preSyncValidation.ok) {
      throw new Error(
        `${preSyncValidation.errors.join('\n')}\nRun \`npm run ios:sync\` and commit the updated files in ios/.`,
      );
    }
  }

  if (!manifestsOnly) {
    if (!canReuseWebBuild(env)) {
      await run(npm, ['run', 'build'], {
        cwd: rootDir,
        env,
        label: 'npm run build',
        timeoutMs: webBuildTimeoutMs,
      });
    }
    await run(npm, ['exec', '--', 'cap', 'sync', 'ios'], {
      cwd: rootDir,
      env,
      label: 'cap sync ios',
      timeoutMs: capSyncTimeoutMs,
    });
  }

  if (!check) {
    const state = readIosManifestState(rootDir);
    const synced = syncMarketingVersion(state.pbxprojContent, state.packageVersion);
    if (synced.updated) {
      writeFileSync(state.pbxprojPath, synced.content);
    }
    syncPackageResolved({ rootDir, env, platform, execFileSyncImpl });
  }

  const postSyncValidation = validateIosManifests(readIosManifestState(rootDir));
  if (!postSyncValidation.ok) {
    throw new Error(postSyncValidation.errors.join('\n'));
  }

  if (check) {
    verifyGitCleanIos({ cwd: rootDir, execFileSyncImpl });
  }
}

async function main(args = process.argv.slice(2), { env = process.env } = {}) {
  const check = args.includes('--check');
  const manifestsOnly = args.includes('--manifests-only');
  const cacheKeys = args.includes('--cache-keys');
  const spmOnly = args.includes('--spm-only');

  try {
    if (cacheKeys) {
      const keys = computeIosCacheKeys({ spmOnly, env });
      const outputLines = [`spm_key=${keys.spmKey}`];
      if (!spmOnly) {
        outputLines.push(
          `xcode_key=${keys.xcodeKey}`,
          `intermediates_key=${keys.intermediatesKey}`,
        );
      }
      const serialized = `${outputLines.join('\n')}\n`;
      if (env.GITHUB_OUTPUT) {
        appendFileSync(env.GITHUB_OUTPUT, serialized);
      }
      process.stdout.write(serialized);
      return;
    }
    await syncIosProject({ check, manifestsOnly, env });
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
