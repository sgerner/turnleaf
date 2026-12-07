import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvironment } from './android-build.mjs';
import {
  buildToolsVersions,
  detectJavaCompatibility,
  formatFailure,
  formatJavaFailure,
  sdkCandidates,
  validateAndroidSdk,
} from './check-android-sdk.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = dirname(scriptDirectory);
const defaultVariablesGradlePath = join(projectRoot, 'android', 'variables.gradle');
const defaultPackageJsonPath = join(projectRoot, 'package.json');
export const DEFAULT_RELEASE_APK_RELATIVE_PATH = join(
  'android',
  'app',
  'build',
  'outputs',
  'apk',
  'release',
  'app-release.apk',
);
export const EXPECTED_RELEASE_CERT_SHA256 =
  '062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c';
export const EXPECTED_PACKAGE_NAME = 'app.turnleaf.reader';
export const APK_TOOL_TIMEOUT_MS = 30_000;
export const ALLOWED_APK_STATIC_PERMISSIONS = Object.freeze([
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.USE_BIOMETRIC',
  'android.permission.USE_FINGERPRINT',
]);

export function allowedApkPermissions(expectedPackageName = EXPECTED_PACKAGE_NAME) {
  return new Set([
    ...ALLOWED_APK_STATIC_PERMISSIONS,
    `${expectedPackageName}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`,
  ]);
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const COLON_SHA256_PATTERN = /^[0-9a-f]{2}(?::[0-9a-f]{2}){31}$/i;
const SIGNER_CERT_SHA256_LINE_PATTERN =
  /^\s*(?:V\d+(?:\.\d+)?(?:\s+Hybrid\s+[A-Za-z0-9_-]+)?\s+)?Signer(?:\s+#\d+)?:?(?:\s+\((?:[^()]|\([^()]*\))*\))?\s+certificate\s+SHA-256\s+digest:\s*(\S+)\s*$/i;
const RELEASE_VERSION_NAME_PATTERN =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const LINUX_RUNNER_SDK_PATH = '/usr/local/lib/android/sdk';

function defaultIsDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadDirectory(path) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function defaultIsExecutable(path, platform = process.platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') {
      accessSync(path, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function apksignerExecutableName(platform = process.platform) {
  return platform === 'win32' ? 'apksigner.bat' : 'apksigner';
}

export function aapt2ExecutableName(platform = process.platform) {
  return platform === 'win32' ? 'aapt2.exe' : 'aapt2';
}

export function parseMinSdkVersion(contents) {
  const withoutBlockComments = contents.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const line of withoutBlockComments.split(/\r?\n/)) {
    const cleanLine = line.replace(/\/\/.*$/, '').trim();
    if (!cleanLine) continue;
    const match = /^minSdkVersion\s*=\s*(\d+)$/.exec(cleanLine);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed) && parsed >= 1) return parsed;
    }
  }
  throw new Error('Could not parse a valid minSdkVersion from android/variables.gradle.');
}

function parseVersionParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-.](.+))?$/.exec(version);
  if (!match) return { major: 0, minor: 0, patch: 0, prerelease: version };
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ?? '',
  };
}

export function compareBuildToolsVersions(left, right) {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  if (!a.prerelease && b.prerelease) return -1;
  if (a.prerelease && !b.prerelease) return 1;
  return b.prerelease.localeCompare(a.prerelease, undefined, { numeric: true });
}

export function releaseSdkCandidates(options = {}) {
  const platform = options.platform ?? process.platform;
  const candidates = [...sdkCandidates(options)];
  if (
    platform === 'linux' &&
    !candidates.some((candidate) => candidate.path === LINUX_RUNNER_SDK_PATH)
  ) {
    candidates.push({ path: LINUX_RUNNER_SDK_PATH, source: 'Linux runner default' });
  }
  return candidates;
}

function resolveBuildToolBinary(
  executableName,
  missingReason,
  pathProperty,
  candidates = releaseSdkCandidates(),
  {
    isDirectory = defaultIsDirectory,
    readDirectory = defaultReadDirectory,
    isExecutable,
    platform = process.platform,
  } = {},
) {
  const checkExecutable =
    isExecutable ?? ((binaryPath) => defaultIsExecutable(binaryPath, platform));
  const existingCandidates = candidates.filter((candidate) => isDirectory(candidate.path));
  if (existingCandidates.length === 0) {
    return {
      ok: false,
      reason: 'missing-sdk',
      [pathProperty]: null,
      sdk: null,
      version: null,
      candidates,
    };
  }

  const validated = validateAndroidSdk(existingCandidates, { isDirectory, readDirectory });
  const prioritizedCandidates = validated.ok
    ? [
        validated.sdk,
        ...existingCandidates.filter((candidate) => candidate.path !== validated.sdk.path),
      ]
    : existingCandidates;

  for (const candidate of prioritizedCandidates) {
    const versions = buildToolsVersions(candidate.path, { isDirectory, readDirectory }).sort(
      compareBuildToolsVersions,
    );
    for (const version of versions) {
      const binaryPath = join(candidate.path, 'build-tools', version, executableName);
      if (checkExecutable(binaryPath)) {
        return {
          ok: true,
          reason: null,
          [pathProperty]: binaryPath,
          sdk: candidate,
          version,
          candidates,
        };
      }
    }
  }

  return {
    ok: false,
    reason: missingReason,
    [pathProperty]: null,
    sdk: existingCandidates[0],
    version: null,
    candidates,
  };
}

export function resolveApksigner(candidates = releaseSdkCandidates(), options = {}) {
  const platform = options.platform ?? process.platform;
  return resolveBuildToolBinary(
    apksignerExecutableName(platform),
    'missing-apksigner',
    'apksignerPath',
    candidates,
    options,
  );
}

export function resolveAapt2(candidates = releaseSdkCandidates(), options = {}) {
  const platform = options.platform ?? process.platform;
  return resolveBuildToolBinary(
    aapt2ExecutableName(platform),
    'missing-aapt2',
    'aapt2Path',
    candidates,
    options,
  );
}

export function formatApksignerFailure(result, ioOptions = {}) {
  if (result.reason === 'missing-sdk') {
    return formatFailure(validateAndroidSdk(result.candidates, ioOptions));
  }

  return [
    `No executable apksigner binary was found under ${join(result.sdk.path, 'build-tools')}.`,
    'Install Android SDK Build Tools and ensure apksigner is executable, then re-run:',
    '  npm run android:doctor',
    '  npm run android:verify-release',
  ].join('\n');
}

export function formatAapt2Failure(result, ioOptions = {}) {
  if (result.reason === 'missing-sdk') {
    return formatFailure(validateAndroidSdk(result.candidates, ioOptions));
  }

  return [
    `No executable aapt2 binary was found under ${join(result.sdk.path, 'build-tools')}.`,
    'Install Android SDK Build Tools and ensure aapt2 is executable, then re-run:',
    '  npm run android:doctor',
    '  npm run android:verify-release',
  ].join('\n');
}

export function computeFileSha256(filePath) {
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    throw new Error(`Release APK not found at ${filePath}.`);
  }
  if (!stats.isFile()) {
    throw new Error(`Release APK path is not a regular file: ${filePath}.`);
  }
  if (stats.size === 0) {
    throw new Error(`Release APK is empty: ${filePath}.`);
  }

  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function parseSha256Checksum(contents, expectedFileName) {
  const lines = String(contents)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    throw new Error('Invalid SHA-256 checksum file: expected exactly one checksum entry.');
  }

  const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(lines[0]);
  if (!match) {
    throw new Error('Invalid SHA-256 checksum format: expected a 64-character hex digest.');
  }

  if (match[2] && expectedFileName) {
    const recordedName = basename(match[2].trim());
    if (recordedName !== expectedFileName) {
      throw new Error(
        `SHA-256 checksum target mismatch: expected ${expectedFileName}, got ${match[2].trim()}.`,
      );
    }
  }

  return match[1].toLowerCase();
}

export function verifyApkDigest(apkPath, { expectedSha256, sha256FilePath } = {}) {
  const actualSha256 = computeFileSha256(apkPath);

  if (expectedSha256 !== undefined) {
    const normalizedExpected = String(expectedSha256).trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(normalizedExpected)) {
      throw new Error('Expected SHA-256 digest must be a non-empty 64-character hex string.');
    }
    if (actualSha256 !== normalizedExpected) {
      throw new Error(
        `APK SHA-256 digest mismatch for ${apkPath}: expected ${normalizedExpected}, got ${actualSha256}.`,
      );
    }
  }

  if (sha256FilePath !== undefined) {
    const resolvedChecksumPath = String(sha256FilePath).trim();
    if (!resolvedChecksumPath) {
      throw new Error('SHA-256 checksum file path must not be empty.');
    }
    let checksumContents;
    try {
      checksumContents = readFileSync(resolvedChecksumPath, 'utf8');
    } catch {
      throw new Error(`SHA-256 checksum file not found at ${resolvedChecksumPath}.`);
    }
    const recordedDigest = parseSha256Checksum(checksumContents, basename(apkPath));
    if (actualSha256 !== recordedDigest) {
      throw new Error(
        `APK SHA-256 checksum file mismatch for ${apkPath}: expected ${recordedDigest}, got ${actualSha256}.`,
      );
    }
  }

  return actualSha256;
}

export function normalizeCertSha256(value, label = 'Expected certificate SHA-256 digest') {
  const trimmed = String(value ?? '').trim();
  if (SHA256_HEX_PATTERN.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (COLON_SHA256_PATTERN.test(trimmed)) {
    return trimmed.replaceAll(':', '').toLowerCase();
  }
  throw new Error(
    `${label} must be a non-empty 64-character hex string or colon-delimited SHA-256 fingerprint.`,
  );
}

export function parseSignerCertDigests(apksignerOutput) {
  const digests = [];
  for (const line of String(apksignerOutput ?? '').split(/\r?\n/)) {
    const match = SIGNER_CERT_SHA256_LINE_PATTERN.exec(line);
    if (!match?.[1]) continue;
    digests.push(normalizeCertSha256(match[1], 'apksigner certificate SHA-256 digest'));
  }
  return digests;
}

function resolveCertVerificationConfig({ expectedCertSha256, allowAnyCert = false } = {}) {
  if (typeof allowAnyCert !== 'boolean') {
    throw new Error('allowAnyCert must be a boolean.');
  }
  if (allowAnyCert && expectedCertSha256 !== undefined) {
    throw new Error('Cannot combine --allow-any-cert with an explicit certificate SHA-256 digest.');
  }
  if (allowAnyCert) {
    return { allowAnyCert: true, expectedCertDigest: null };
  }
  const expectedCertDigest = normalizeCertSha256(
    expectedCertSha256 === undefined ? EXPECTED_RELEASE_CERT_SHA256 : expectedCertSha256,
  );
  return { allowAnyCert: false, expectedCertDigest };
}

export function verifyApkCertificates(
  apksignerOutput,
  { apkPath = 'APK', expectedCertSha256, allowAnyCert = false } = {},
) {
  const { expectedCertDigest } = resolveCertVerificationConfig({
    expectedCertSha256,
    allowAnyCert,
  });
  const digests = parseSignerCertDigests(apksignerOutput);

  if (digests.length === 0) {
    throw new Error(
      `APK signature verification did not report a signer certificate SHA-256 digest for ${apkPath}.`,
    );
  }
  if (digests.length > 1) {
    throw new Error(
      `APK signature verification reported ${digests.length} signers for ${apkPath}; expected exactly one signer.`,
    );
  }

  const [actualCertDigest] = digests;
  if (!allowAnyCert && actualCertDigest !== expectedCertDigest) {
    throw new Error(
      `APK signing certificate SHA-256 mismatch for ${apkPath}: expected ${expectedCertDigest}, got ${actualCertDigest}. ` +
        'Pass --cert-sha256 <sha256> (ANDROID_EXPECTED_CERT_SHA256) or --allow-any-cert (ANDROID_ALLOW_ANY_CERT=true) when verifying a local test keystore.',
    );
  }

  return actualCertDigest;
}

function parsePositiveInteger(value, label) {
  const trimmed = String(value ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${label} must be a positive integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

export function parseReleaseVersionCode(value, label = 'versionCode') {
  const parsed = parsePositiveInteger(value, label);
  if (parsed <= 1) {
    throw new Error(
      `${label} must be an integer greater than 1 (1 is the unconfigured Gradle default fallback).`,
    );
  }
  return parsed;
}

export function parseReleaseVersionName(value, label = 'versionName') {
  const trimmed = String(value ?? '').trim();
  const match = RELEASE_VERSION_NAME_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(
      `${label} must be a valid SemVer string (X.Y.Z with optional -prerelease and +build metadata, without a leading "v").`,
    );
  }
  return {
    versionName: trimmed,
    baseVersion: `${match[1]}.${match[2]}.${match[3]}`,
    prerelease: match[4] ?? null,
    buildMetadata: match[5] ?? null,
  };
}

function parseBooleanEnv(value, label) {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`${label} must be "true", "false", "1", or "0".`);
}

function readPackageVersion(packageJsonPath = defaultPackageJsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    return typeof parsed?.version === 'string' ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

export function parseApkBadging(badgingOutput) {
  const lines = String(badgingOutput ?? '').split(/\r?\n/);
  const packageLine = lines.find((line) => /^package:\s+/.test(line));
  if (!packageLine) {
    throw new Error('Could not parse package metadata from aapt2 dump badging output.');
  }

  const packageName = /\bname='([^']*)'/.exec(packageLine)?.[1] ?? '';
  const rawVersionCode = /\bversionCode='([^']*)'/.exec(packageLine)?.[1] ?? '';
  const versionName = /\bversionName='([^']*)'/.exec(packageLine)?.[1] ?? '';
  const debuggable = lines.some((line) => line.trim() === 'application-debuggable');
  const permissions = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^uses-permission(?:-sdk-23)?:\s+/.test(trimmed)) {
      continue;
    }
    const permName = /\bname='([^']*)'/.exec(trimmed)?.[1] ?? '';
    permissions.push(permName);
  }

  return {
    packageName,
    rawVersionCode,
    versionName,
    debuggable,
    permissions,
  };
}

function assertAllowedApkPermissions(permissions, expectedPackageName, apkPath) {
  const allowed = allowedApkPermissions(expectedPackageName);
  const unexpected = [];
  for (const perm of permissions) {
    const normalized = String(perm ?? '').trim();
    if (!normalized) {
      unexpected.push('<unnamed>');
    } else if (!allowed.has(normalized)) {
      unexpected.push(normalized);
    }
  }
  if (unexpected.length > 0) {
    const unique = Array.from(new Set(unexpected));
    throw new Error(
      `Release APK declares unexpected permission(s) for ${apkPath}: ${unique.join(', ')}.`,
    );
  }
}

export function verifyApkBadging(
  badgingOutput,
  {
    apkPath = 'APK',
    expectedPackageName = EXPECTED_PACKAGE_NAME,
    expectedVersionCode,
    expectedVersionName,
    packageJsonPath = defaultPackageJsonPath,
  } = {},
) {
  const resolvedExpectedVersionCode =
    expectedVersionCode !== undefined
      ? parseReleaseVersionCode(expectedVersionCode, 'Expected versionCode')
      : undefined;
  const resolvedExpectedVersionName =
    expectedVersionName !== undefined
      ? parseReleaseVersionName(expectedVersionName, 'Expected versionName')
      : undefined;

  const badging = parseApkBadging(badgingOutput);

  if (badging.packageName !== expectedPackageName) {
    throw new Error(
      `APK package name mismatch for ${apkPath}: expected ${expectedPackageName}, got ${badging.packageName || '<empty>'}.`,
    );
  }

  if (badging.debuggable) {
    throw new Error(
      `Release APK must not be debuggable (found application-debuggable in manifest badging for ${apkPath}).`,
    );
  }

  assertAllowedApkPermissions(badging.permissions, expectedPackageName, apkPath);

  const versionCode = parseReleaseVersionCode(badging.rawVersionCode, 'APK manifest versionCode');
  if (resolvedExpectedVersionCode !== undefined && versionCode !== resolvedExpectedVersionCode) {
    throw new Error(
      `APK versionCode mismatch for ${apkPath}: expected ${resolvedExpectedVersionCode}, got ${versionCode}.`,
    );
  }

  const parsedVersionName = parseReleaseVersionName(
    badging.versionName,
    'APK manifest versionName',
  );
  if (resolvedExpectedVersionName !== undefined) {
    if (parsedVersionName.versionName !== resolvedExpectedVersionName.versionName) {
      throw new Error(
        `APK versionName mismatch for ${apkPath}: expected ${resolvedExpectedVersionName.versionName}, got ${parsedVersionName.versionName}.`,
      );
    }
  } else if (!parsedVersionName.buildMetadata) {
    const fallbackVersion = readPackageVersion(packageJsonPath);
    const fallbackHint =
      fallbackVersion && parsedVersionName.versionName === fallbackVersion
        ? ` (matches unconfigured package.json fallback "${fallbackVersion}")`
        : '';
    throw new Error(
      `APK manifest versionName "${parsedVersionName.versionName}" for ${apkPath} is missing +build metadata${fallbackHint}; ` +
        `set TURNLEAF_VERSION_NAME (for example "${parsedVersionName.versionName}+<build>") or pass --version-name "${parsedVersionName.versionName}" when verifying a clean SemVer tag release.`,
    );
  }

  return {
    packageName: badging.packageName,
    versionCode,
    versionName: parsedVersionName.versionName,
  };
}

function parseXmlTreeAttributeValue(rawValue) {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('"')) {
    let index = 1;
    let unescaped = '';
    while (index < trimmed.length) {
      const ch = trimmed[index];
      if (ch === '\\' && index + 1 < trimmed.length) {
        unescaped += trimmed[index + 1];
        index += 2;
        continue;
      }
      if (ch === '"') {
        return unescaped;
      }
      unescaped += ch;
      index += 1;
    }
    return unescaped;
  }
  if (trimmed === 'true' || /^\(type 0x12\)0x0*[1-9a-fA-F][0-9a-fA-F]*$/.test(trimmed)) {
    return true;
  }
  if (trimmed === 'false' || /^\(type 0x12\)0x0+$/.test(trimmed)) {
    return false;
  }
  return trimmed;
}

export function parseApkManifestXmlTree(xmlTreeOutput) {
  const lines = String(xmlTreeOutput ?? '').split(/\r?\n/);
  const stack = [];
  const roots = [];

  for (const line of lines) {
    const elementMatch = /^(\s*)E:\s+([^\s(]+)/.exec(line);
    if (elementMatch) {
      const indent = elementMatch[1].length;
      const node = {
        tagName: elementMatch[2],
        attributes: {},
        children: [],
      };
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      if (stack.length > 0) {
        stack[stack.length - 1].node.children.push(node);
      } else {
        roots.push(node);
      }
      stack.push({ indent, node });
      continue;
    }

    const attrMatch = /^(\s*)A:\s+([^=\s]+)=(.*)$/.exec(line);
    if (attrMatch && stack.length > 0) {
      const rawKey = attrMatch[2].replace(/\(0x[0-9a-fA-F]+\)$/, '');
      const normalizedKey = rawKey.startsWith('http://schemas.android.com/apk/res/android:')
        ? `android:${rawKey.slice('http://schemas.android.com/apk/res/android:'.length)}`
        : rawKey;
      stack[stack.length - 1].node.attributes[normalizedKey] = parseXmlTreeAttributeValue(
        attrMatch[3],
      );
    }
  }

  const manifestRoot = roots.find((node) => node.tagName === 'manifest') ?? null;
  if (!manifestRoot) {
    throw new Error('Could not parse <manifest> element from aapt2 dump xmltree output.');
  }
  return manifestRoot;
}

export function verifyApkManifestXmlTree(
  xmlTreeOutput,
  { apkPath = 'APK', expectedPackageName = EXPECTED_PACKAGE_NAME } = {},
) {
  const manifest = parseApkManifestXmlTree(xmlTreeOutput);
  const packageName = String(manifest.attributes.package ?? '').trim();
  if (packageName && packageName !== expectedPackageName) {
    throw new Error(
      `APK package name mismatch in AndroidManifest.xml for ${apkPath}: expected ${expectedPackageName}, got ${packageName}.`,
    );
  }

  const permissions = [];
  for (const child of manifest.children) {
    if (
      child.tagName === 'uses-permission' ||
      child.tagName === 'uses-permission-sdk-23' ||
      child.tagName === 'permission'
    ) {
      permissions.push(String(child.attributes['android:name'] ?? '').trim());
    } else if (child.tagName === 'permission-tree' || child.tagName === 'permission-group') {
      throw new Error(
        `Release APK declares unexpected <${child.tagName}> element in AndroidManifest.xml for ${apkPath}.`,
      );
    }
  }
  assertAllowedApkPermissions(permissions, expectedPackageName, apkPath);

  const applications = manifest.children.filter((child) => child.tagName === 'application');
  if (applications.length !== 1) {
    throw new Error(
      `Expected exactly one <application> element in AndroidManifest.xml for ${apkPath}, found ${applications.length}.`,
    );
  }

  const application = applications[0];
  if (application.attributes['android:debuggable'] === true) {
    throw new Error(
      `Release APK must not be debuggable (found android:debuggable="true" in AndroidManifest.xml for ${apkPath}).`,
    );
  }

  const allowBackup = application.attributes['android:allowBackup'];
  if (allowBackup !== false) {
    const described =
      allowBackup === undefined ? 'omitted (defaults to true)' : String(allowBackup);
    throw new Error(
      `Release APK must disable Android backup (expected android:allowBackup="false" in AndroidManifest.xml for ${apkPath}, got ${described}).`,
    );
  }

  const providers = application.children.filter((child) => child.tagName === 'provider');
  for (const provider of providers) {
    const providerName = String(provider.attributes['android:name'] ?? '').trim() || '<unnamed>';
    const exported = provider.attributes['android:exported'];
    const hasIntentFilter = provider.children.some((child) => child.tagName === 'intent-filter');
    if (exported !== false || hasIntentFilter) {
      const described = exported === undefined ? 'omitted' : String(exported);
      throw new Error(
        `Release APK must not export content providers (provider ${providerName} has android:exported=${described}${hasIntentFilter ? ' with <intent-filter>' : ''} in ${apkPath}).`,
      );
    }

    if (providerName === 'androidx.core.content.FileProvider') {
      const expectedAuthority = `${expectedPackageName}.fileprovider`;
      const actualAuthority = String(provider.attributes['android:authorities'] ?? '').trim();
      if (actualAuthority !== expectedAuthority) {
        throw new Error(
          `Release APK FileProvider authorities mismatch for ${apkPath}: expected ${expectedAuthority}, got ${actualAuthority || '<empty>'}.`,
        );
      }
      if (provider.attributes['android:grantUriPermissions'] !== true) {
        throw new Error(
          `Release APK FileProvider must set android:grantUriPermissions="true" for ${apkPath}.`,
        );
      }
    }
  }

  return {
    allowBackup: false,
    permissions,
    providers: providers.map((provider) =>
      String(provider.attributes['android:name'] ?? '').trim(),
    ),
  };
}

export function parseCliArgs(argv = [], env = process.env, rootDirectory = projectRoot) {
  let cliApkPath;
  let cliExpectedSha256;
  let cliSha256FilePath;
  let cliMinSdkVersion;
  let cliExpectedCertSha256;
  let cliAllowAnyCert = false;
  let cliExpectedVersionCode;
  let cliExpectedVersionName;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apk') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --apk.');
      cliApkPath = argv[index + 1];
      index += 1;
    } else if (arg === '--sha256') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --sha256.');
      cliExpectedSha256 = argv[index + 1];
      index += 1;
    } else if (arg === '--sha256-file') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --sha256-file.');
      cliSha256FilePath = argv[index + 1];
      index += 1;
    } else if (arg === '--min-sdk-version') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --min-sdk-version.');
      cliMinSdkVersion = parsePositiveInteger(argv[index + 1], 'minSdkVersion');
      index += 1;
    } else if (arg === '--cert-sha256') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --cert-sha256.');
      cliExpectedCertSha256 = argv[index + 1];
      index += 1;
    } else if (arg === '--allow-any-cert') {
      cliAllowAnyCert = true;
    } else if (arg === '--version-code') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --version-code.');
      cliExpectedVersionCode = parseReleaseVersionCode(argv[index + 1], 'versionCode');
      index += 1;
    } else if (arg === '--version-name') {
      if (index + 1 >= argv.length) throw new Error('Missing value for --version-name.');
      cliExpectedVersionName = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (cliApkPath === undefined) {
      cliApkPath = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  const rawApkPath =
    cliApkPath ??
    ('ANDROID_APK_PATH' in env ? env.ANDROID_APK_PATH : DEFAULT_RELEASE_APK_RELATIVE_PATH);
  if (!String(rawApkPath ?? '').trim()) {
    throw new Error('APK path must not be empty.');
  }
  const apkPath = resolve(rootDirectory, String(rawApkPath).trim());

  const expectedSha256 =
    cliExpectedSha256 !== undefined
      ? cliExpectedSha256
      : 'ANDROID_EXPECTED_SHA256' in env
        ? env.ANDROID_EXPECTED_SHA256
        : undefined;

  let sha256FilePath;
  if (cliSha256FilePath !== undefined) {
    sha256FilePath = cliSha256FilePath.trim()
      ? resolve(rootDirectory, cliSha256FilePath.trim())
      : '';
  } else if ('ANDROID_SHA256_FILE' in env) {
    const rawFile = String(env.ANDROID_SHA256_FILE ?? '').trim();
    sha256FilePath = rawFile ? resolve(rootDirectory, rawFile) : '';
  } else if (existsSync(`${apkPath}.sha256`)) {
    sha256FilePath = `${apkPath}.sha256`;
  }

  const minSdkVersion =
    cliMinSdkVersion !== undefined
      ? cliMinSdkVersion
      : 'ANDROID_MIN_SDK_VERSION' in env
        ? parsePositiveInteger(env.ANDROID_MIN_SDK_VERSION, 'ANDROID_MIN_SDK_VERSION')
        : undefined;

  if (cliAllowAnyCert && cliExpectedCertSha256 !== undefined) {
    throw new Error('Cannot combine --allow-any-cert with an explicit certificate SHA-256 digest.');
  }

  const allowAnyCert = cliAllowAnyCert
    ? true
    : cliExpectedCertSha256 !== undefined
      ? false
      : 'ANDROID_ALLOW_ANY_CERT' in env
        ? parseBooleanEnv(env.ANDROID_ALLOW_ANY_CERT, 'ANDROID_ALLOW_ANY_CERT')
        : false;

  const expectedCertSha256 =
    cliExpectedCertSha256 !== undefined
      ? cliExpectedCertSha256
      : cliAllowAnyCert
        ? undefined
        : 'ANDROID_EXPECTED_CERT_SHA256' in env
          ? env.ANDROID_EXPECTED_CERT_SHA256
          : undefined;

  const expectedVersionCode =
    cliExpectedVersionCode !== undefined
      ? cliExpectedVersionCode
      : 'TURNLEAF_VERSION_CODE' in env
        ? parseReleaseVersionCode(env.TURNLEAF_VERSION_CODE, 'TURNLEAF_VERSION_CODE')
        : undefined;

  const expectedVersionName =
    cliExpectedVersionName !== undefined
      ? cliExpectedVersionName
      : 'TURNLEAF_VERSION_NAME' in env
        ? env.TURNLEAF_VERSION_NAME
        : undefined;

  return {
    apkPath,
    expectedSha256,
    sha256FilePath,
    minSdkVersion,
    expectedCertSha256,
    allowAnyCert,
    expectedVersionCode,
    expectedVersionName,
  };
}

export function verifyReleaseApk({
  apkPath = resolve(projectRoot, DEFAULT_RELEASE_APK_RELATIVE_PATH),
  expectedSha256,
  sha256FilePath,
  minSdkVersion,
  expectedCertSha256,
  allowAnyCert = false,
  expectedVersionCode,
  expectedVersionName,
  variablesPath = defaultVariablesGradlePath,
  packageJsonPath = defaultPackageJsonPath,
  candidates,
  ioOptions = {},
  run = spawnSync,
  toolTimeoutMs = APK_TOOL_TIMEOUT_MS,
  env = process.env,
  platform = process.platform,
} = {}) {
  const targetApkPath = resolve(apkPath);
  const resolvedMinSdk =
    minSdkVersion !== undefined
      ? parsePositiveInteger(minSdkVersion, 'minSdkVersion')
      : parseMinSdkVersion(readFileSync(variablesPath, 'utf8'));

  resolveCertVerificationConfig({ expectedCertSha256, allowAnyCert });
  if (expectedVersionCode !== undefined) {
    parseReleaseVersionCode(expectedVersionCode, 'Expected versionCode');
  }
  if (expectedVersionName !== undefined) {
    parseReleaseVersionName(expectedVersionName, 'Expected versionName');
  }

  const sha256 = verifyApkDigest(targetApkPath, { expectedSha256, sha256FilePath });

  const resolvedCandidates = candidates ?? releaseSdkCandidates({ env, platform });
  const apksigner = resolveApksigner(resolvedCandidates, { ...ioOptions, platform });
  if (!apksigner.ok) {
    throw new Error(formatApksignerFailure(apksigner, ioOptions));
  }

  const aapt2 = resolveAapt2(resolvedCandidates, { ...ioOptions, platform });
  if (!aapt2.ok) {
    throw new Error(formatAapt2Failure(aapt2, ioOptions));
  }

  const java = detectJavaCompatibility({ run });
  if (!java.ok) {
    throw new Error(formatJavaFailure(java));
  }

  const verifyResult = run(
    apksigner.apksignerPath,
    ['verify', '--min-sdk-version', String(resolvedMinSdk), '--print-certs', targetApkPath],
    {
      encoding: 'utf8',
      env: childEnvironment(apksigner.sdk.path, env, { includeSigningSecrets: false }),
      shell: platform === 'win32',
      timeout: toolTimeoutMs,
    },
  );

  if (verifyResult.error || verifyResult.status !== 0) {
    const details = [verifyResult.stdout, verifyResult.stderr, verifyResult.error?.message]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join('\n');
    throw new Error(
      details
        ? `APK signature verification failed for ${targetApkPath}:\n${details}`
        : `APK signature verification failed for ${targetApkPath}.`,
    );
  }

  const certificates = (verifyResult.stdout ?? '').trim();
  const signerCertSha256 = verifyApkCertificates(certificates, {
    apkPath: targetApkPath,
    expectedCertSha256,
    allowAnyCert,
  });

  const badgingResult = run(aapt2.aapt2Path, ['dump', 'badging', targetApkPath], {
    encoding: 'utf8',
    env: childEnvironment(aapt2.sdk.path, env, { includeSigningSecrets: false }),
    timeout: toolTimeoutMs,
  });

  if (badgingResult.error || badgingResult.status !== 0) {
    const details = [badgingResult.stdout, badgingResult.stderr, badgingResult.error?.message]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join('\n');
    throw new Error(
      details
        ? `APK manifest badging inspection failed for ${targetApkPath}:\n${details}`
        : `APK manifest badging inspection failed for ${targetApkPath}.`,
    );
  }

  const manifest = verifyApkBadging(badgingResult.stdout ?? '', {
    apkPath: targetApkPath,
    expectedVersionCode,
    expectedVersionName,
    packageJsonPath,
  });

  const xmlTreeResult = run(
    aapt2.aapt2Path,
    ['dump', 'xmltree', targetApkPath, '--file', 'AndroidManifest.xml'],
    {
      encoding: 'utf8',
      env: childEnvironment(aapt2.sdk.path, env, { includeSigningSecrets: false }),
      timeout: toolTimeoutMs,
    },
  );

  if (xmlTreeResult.error || xmlTreeResult.status !== 0) {
    const details = [xmlTreeResult.stdout, xmlTreeResult.stderr, xmlTreeResult.error?.message]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join('\n');
    throw new Error(
      details
        ? `APK manifest xmltree inspection failed for ${targetApkPath}:\n${details}`
        : `APK manifest xmltree inspection failed for ${targetApkPath}.`,
    );
  }

  verifyApkManifestXmlTree(xmlTreeResult.stdout ?? '', {
    apkPath: targetApkPath,
    expectedPackageName: manifest.packageName,
  });

  return {
    apkPath: targetApkPath,
    sha256,
    minSdkVersion: resolvedMinSdk,
    apksignerPath: apksigner.apksignerPath,
    aapt2Path: aapt2.aapt2Path,
    buildToolsVersion: apksigner.version,
    signerCertSha256,
    packageName: manifest.packageName,
    versionCode: manifest.versionCode,
    versionName: manifest.versionName,
    certificates,
  };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  try {
    const options = parseCliArgs(argv, env);
    const result = verifyReleaseApk({ ...options, env });
    console.log(
      `Verified release APK ${result.apkPath} (package ${result.packageName}, ` +
        `versionName ${result.versionName}, versionCode ${result.versionCode}, ` +
        `minSdkVersion ${result.minSdkVersion}, build-tools ${result.buildToolsVersion}, ` +
        `cert sha256 ${result.signerCertSha256}, sha256 ${result.sha256}).`,
    );
    if (result.certificates) {
      console.log(result.certificates);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
