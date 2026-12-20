import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripCodeComments } from './capacitor-plugins.mjs';
import { verifyGitCleanAndroid } from './check-capacitor-manifests.mjs';
import { runCommand } from './run-command.mjs';
import {
  detectJavaCompatibility,
  formatFailure,
  formatJavaFailure,
  sdkCandidates,
  validateAndroidSdk,
} from './check-android-sdk.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = dirname(scriptDirectory);
const androidDirectory = join(projectRoot, 'android');

export const ANDROID_WEB_BUILD_TIMEOUT_MS = 300_000;
export const ANDROID_CAP_SYNC_TIMEOUT_MS = 180_000;
export const ANDROID_GRADLE_TIMEOUT_MS = 900_000;
export const ANDROID_GRADLE_STOP_TIMEOUT_MS = 60_000;
export const ANDROID_WRAPPER_FETCH_TIMEOUT_MS = 15_000;

const LOWERCASE_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const OFFICIAL_GRADLE_BIN_URL_PATTERN =
  /^https:\/\/services\.gradle\.org\/distributions\/gradle-([0-9]+(?:\.[0-9]+)+)-bin\.zip$/;

export const KNOWN_GRADLE_DISTRIBUTIONS = new Map([
  [
    '9.9.2',
    {
      binSha256: '971fcd7150ca4ba04852c0b2ca0d2d0ab9468e14b03473eab19528809914c76b',
      wrapperJarSha256: '621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8',
    },
  ],
  [
    '9.9.3',
    {
      binSha256: '4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b',
      wrapperJarSha256: '621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8',
    },
  ],
  [
    '9.9.4',
    {
      binSha256: 'b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b',
      wrapperJarSha256: '621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8',
    },
  ],
]);

const SIGNING_ENV_KEYS = [
  'TURNLEAF_STORE_FILE',
  'TURNLEAF_STORE_PASSWORD',
  'TURNLEAF_KEY_ALIAS',
  'TURNLEAF_KEY_PASSWORD',
];

export function childEnvironment(
  sdkPath,
  environment = process.env,
  { includeSigningSecrets = true } = {},
) {
  const next = {
    ...environment,
    ANDROID_HOME: sdkPath,
    ANDROID_SDK_ROOT: sdkPath,
  };
  if (!includeSigningSecrets) {
    for (const key of SIGNING_ENV_KEYS) {
      delete next[key];
    }
  }
  return next;
}

function unescapeJavaProperty(raw) {
  let result = '';
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (ch === '\\' && index + 1 < raw.length) {
      index += 1;
      result += raw[index];
    } else {
      result += ch;
    }
  }
  return result;
}

export function parseGradleProperties(content) {
  const entries = new Map();
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
      continue;
    }

    let separatorIndex = -1;
    for (let index = 0; index < trimmed.length; index += 1) {
      const ch = trimmed[index];
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === '=' || ch === ':') {
        separatorIndex = index;
        break;
      }
    }
    if (separatorIndex <= 0) {
      continue;
    }

    const key = unescapeJavaProperty(trimmed.slice(0, separatorIndex).trim());
    const value = unescapeJavaProperty(trimmed.slice(separatorIndex + 1).trim());
    entries.set(key, value);
  }
  return entries;
}

async function fetchOfficialSha256(url, fetchImpl, timeoutMs = ANDROID_WRAPPER_FETCH_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') {
    throw new Error(`Cannot fetch Gradle checksum from ${url}: fetch is unavailable.`);
  }
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch official Gradle checksum from ${url} (HTTP ${response.status}).`,
    );
  }
  const text = (await response.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!LOWERCASE_SHA256_PATTERN.test(text)) {
    throw new Error(`Invalid SHA-256 digest returned from ${url}: "${text || '<empty>'}".`);
  }
  return text;
}

export async function verifyGradleWrapper({
  androidDir = androidDirectory,
  knownDistributions = KNOWN_GRADLE_DISTRIBUTIONS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const propertiesPath = join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.properties');
  const wrapperJarPath = join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.jar');

  if (!existsSync(propertiesPath)) {
    throw new Error(
      'Missing Gradle Wrapper configuration at android/gradle/wrapper/gradle-wrapper.properties.',
    );
  }
  if (!existsSync(wrapperJarPath)) {
    throw new Error('Missing Gradle Wrapper binary at android/gradle/wrapper/gradle-wrapper.jar.');
  }

  const props = parseGradleProperties(readFileSync(propertiesPath, 'utf8'));
  const distributionUrl = props.get('distributionUrl') ?? '';
  const urlMatch = OFFICIAL_GRADLE_BIN_URL_PATTERN.exec(distributionUrl);
  if (!urlMatch) {
    throw new Error(
      `android/gradle/wrapper/gradle-wrapper.properties distributionUrl must target https://services.gradle.org/distributions/gradle-<version>-bin.zip (got "${distributionUrl || '<missing>'}").`,
    );
  }

  if (props.get('validateDistributionUrl') !== 'true') {
    throw new Error(
      'android/gradle/wrapper/gradle-wrapper.properties must set validateDistributionUrl=true.',
    );
  }

  const distributionSha256Sum = props.get('distributionSha256Sum') ?? '';
  if (!LOWERCASE_SHA256_PATTERN.test(distributionSha256Sum)) {
    throw new Error(
      `android/gradle/wrapper/gradle-wrapper.properties must set a 64-character lowercase hex distributionSha256Sum (got "${distributionSha256Sum || '<missing>'}").`,
    );
  }

  const wrapperJarBytes = readFileSync(wrapperJarPath);
  if (wrapperJarBytes.length === 0) {
    throw new Error('Gradle Wrapper binary at android/gradle/wrapper/gradle-wrapper.jar is empty.');
  }
  const actualWrapperJarSha256 = createHash('sha256').update(wrapperJarBytes).digest('hex');

  const gradleVersion = urlMatch[1];
  let expected = knownDistributions.get(gradleVersion);
  if (!expected) {
    const [binSha256, wrapperJarSha256] = await Promise.all([
      fetchOfficialSha256(
        `https://services.gradle.org/distributions/gradle-${gradleVersion}-bin.zip.sha256`,
        fetchImpl,
      ),
      fetchOfficialSha256(
        `https://services.gradle.org/distributions/gradle-${gradleVersion}-wrapper.jar.sha256`,
        fetchImpl,
      ),
    ]);
    expected = { binSha256, wrapperJarSha256 };
  }

  if (distributionSha256Sum !== expected.binSha256) {
    throw new Error(
      `Gradle ${gradleVersion} distributionSha256Sum mismatch: expected ${expected.binSha256}, got ${distributionSha256Sum}.`,
    );
  }

  if (actualWrapperJarSha256 !== expected.wrapperJarSha256) {
    throw new Error(
      `android/gradle/wrapper/gradle-wrapper.jar SHA-256 mismatch for Gradle ${gradleVersion}: expected ${expected.wrapperJarSha256}, got ${actualWrapperJarSha256}.`,
    );
  }

  return {
    gradleVersion,
    distributionSha256Sum,
    wrapperJarSha256: actualWrapperJarSha256,
  };
}

function parseIncludedProjectsFromGradle(content) {
  const stripped = stripCodeComments(content);
  const included = [];
  for (const includeMatch of stripped.matchAll(/^\s*include\s+([^\r\n]+)/gm)) {
    for (const token of includeMatch[1].matchAll(/(['"])(:[^'"]+)\1/g)) {
      included.push(token[2]);
    }
  }
  return included;
}

export function discoverGradleSubprojects(androidDir = androidDirectory) {
  const settingsPath = join(androidDir, 'settings.gradle');
  const capacitorSettingsPath = join(androidDir, 'capacitor.settings.gradle');

  if (!existsSync(settingsPath)) {
    throw new Error('Missing android/settings.gradle.');
  }
  if (!existsSync(capacitorSettingsPath)) {
    throw new Error(
      'Missing android/capacitor.settings.gradle. Run `npm run android:lock` or `npm run cap:sync`.',
    );
  }

  const ordered = [];
  const seen = new Set();
  for (const filePath of [settingsPath, capacitorSettingsPath]) {
    for (const projectPath of parseIncludedProjectsFromGradle(readFileSync(filePath, 'utf8'))) {
      if (!seen.has(projectPath)) {
        seen.add(projectPath);
        ordered.push(projectPath);
      }
    }
  }

  if (!seen.has(':app')) {
    throw new Error('android/settings.gradle must include `:app`.');
  }

  return ordered;
}

export function gradleLockTasks(subprojects) {
  return ['buildEnvironment', ...subprojects.map((projectPath) => `${projectPath}:dependencies`)];
}

export function gradleCheckTasks(subprojects) {
  return [
    'buildEnvironment',
    ...subprojects.map((projectPath) => `${projectPath}:verifyDependencyLocks`),
  ];
}

export function gradleVerifyTasks(subprojects) {
  return [
    ...gradleCheckTasks(subprojects),
    'assembleDebug',
    ':app:lintDebug',
    ':app:testDebugUnitTest',
  ];
}

export function pruneStaleSubprojectLocks(androidDir = androidDirectory, subprojects = []) {
  const locksDir = join(androidDir, 'gradle', 'dependency-locks');
  if (!existsSync(locksDir)) {
    return [];
  }

  const expectedLockFiles = new Set(
    subprojects
      .filter((projectPath) => projectPath !== ':app')
      .map((projectPath) => `${projectPath.replace(/^:/, '')}.lockfile`),
  );

  const removed = [];
  for (const entry of readdirSync(locksDir).sort()) {
    if (!entry.endsWith('.lockfile')) {
      continue;
    }
    if (!expectedLockFiles.has(entry)) {
      const targetPath = join(locksDir, entry);
      unlinkSync(targetPath);
      removed.push(entry);
    }
  }
  return removed;
}

const LOCKFILE_EMPTY_LINE_PATTERN = /^empty=(?:[^#=\s,]+(?:,[^#=\s,]+)*)?$/;
const LOCKFILE_MODULE_LINE_PATTERN = /^[^#=\s:]+:[^#=\s:]+:[^#=\s]+=[^#=\s,]+(?:,[^#=\s,]+)*$/;

function hasValidGradleLockEntries(content) {
  let hasLockEntry = false;
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (!LOCKFILE_EMPTY_LINE_PATTERN.test(trimmed) && !LOCKFILE_MODULE_LINE_PATTERN.test(trimmed)) {
      return false;
    }
    hasLockEntry = true;
  }
  return hasLockEntry;
}

export function verifyTrackedLockfiles(androidDir = androidDirectory, subprojects = []) {
  const missingOrEmpty = [];
  const invalidLocks = [];
  const requiredRelativePaths = [
    'settings-gradle.lockfile',
    'buildscript-gradle.lockfile',
    'app/gradle.lockfile',
    ...subprojects
      .filter((projectPath) => projectPath !== ':app')
      .map((projectPath) => `gradle/dependency-locks/${projectPath.replace(/^:/, '')}.lockfile`),
  ];

  for (const relativePath of requiredRelativePaths) {
    const fullPath = join(androidDir, relativePath);
    let nonEmptyFile;
    let validEntries = false;
    try {
      const stats = existsSync(fullPath) ? statSync(fullPath) : null;
      nonEmptyFile = Boolean(stats && stats.isFile() && stats.size > 0);
      if (nonEmptyFile) {
        validEntries = hasValidGradleLockEntries(readFileSync(fullPath, 'utf8'));
      }
    } catch {
      nonEmptyFile = false;
      validEntries = false;
    }
    if (!nonEmptyFile) {
      missingOrEmpty.push(`android/${relativePath}`);
    } else if (!validEntries) {
      invalidLocks.push(`android/${relativePath}`);
    }
  }

  const locksDir = join(androidDir, 'gradle', 'dependency-locks');
  const expectedLockNames = new Set(
    subprojects
      .filter((projectPath) => projectPath !== ':app')
      .map((projectPath) => `${projectPath.replace(/^:/, '')}.lockfile`),
  );
  const staleLocks = [];
  if (existsSync(locksDir)) {
    for (const entry of readdirSync(locksDir).sort()) {
      if (entry.endsWith('.lockfile') && !expectedLockNames.has(entry)) {
        staleLocks.push(`android/gradle/dependency-locks/${entry}`);
      }
    }
  }

  if (missingOrEmpty.length > 0 || invalidLocks.length > 0 || staleLocks.length > 0) {
    const details = [
      ...missingOrEmpty.map((path) => `  - missing or empty: ${path}`),
      ...invalidLocks.map((path) => `  - invalid or unlocked: ${path}`),
      ...staleLocks.map((path) => `  - stale lockfile: ${path}`),
    ].join('\n');
    throw new Error(
      `Android Gradle dependency lockfiles are incomplete or out of sync:\n${details}\nRun \`npm run android:lock\` and commit the updated lockfiles in android/.`,
    );
  }
}

export function gradleTask(mode) {
  if (mode === 'debug') return 'assembleDebug';
  if (mode === 'release') return 'assembleRelease';
  if (mode === 'lint') return ':app:lintDebug';
  if (mode === 'test') return ':app:testDebugUnitTest';
  if (mode === 'lock' || mode === 'check' || mode === 'verify') return 'buildEnvironment';
  throw new Error(`Unsupported Android build mode: ${mode}`);
}

export function gradleArgs(mode, extraArgs = [], { subprojects = null } = {}) {
  const primaryTask = gradleTask(mode);
  const forwarded = (extraArgs[0] === '--' ? extraArgs.slice(1) : extraArgs).filter(
    (arg) => arg !== '--check-git-clean',
  );

  if (mode === 'lock' || mode === 'check' || mode === 'verify') {
    const resolvedSubprojects = subprojects ?? discoverGradleSubprojects(androidDirectory);
    if (mode === 'lock') {
      return [...gradleLockTasks(resolvedSubprojects), '--write-locks', ...forwarded];
    }
    if (mode === 'verify') {
      return [...gradleVerifyTasks(resolvedSubprojects), ...forwarded];
    }
    return [...gradleCheckTasks(resolvedSubprojects), ...forwarded];
  }

  return [primaryTask, ...forwarded];
}

export function canReuseWebBuild(environment = process.env) {
  return environment.TURNLEAF_REUSE_WEB_BUILD === 'true';
}

export function shouldSkipAndroidSync(environment = process.env) {
  return environment.TURNLEAF_SKIP_ANDROID_SYNC === 'true';
}

export function shouldVerifyAndroidGitClean(
  environment = process.env,
  extraArgs = [],
  mode = null,
) {
  if (mode === 'lock') {
    return false;
  }
  if (mode === 'check' || mode === 'verify') {
    return true;
  }
  return (
    environment.CI === 'true' ||
    environment.GITHUB_ACTIONS === 'true' ||
    environment.TURNLEAF_CHECK_ANDROID_GIT_CLEAN === 'true' ||
    extraArgs.includes('--check-git-clean')
  );
}

export async function main(
  mode = process.argv[2],
  extraArgs = process.argv.slice(3),
  {
    environment = process.env,
    platform = process.platform,
    androidDir = androidDirectory,
    rootDir = projectRoot,
    validateSdk = () => validateAndroidSdk(sdkCandidates({ env: environment, platform })),
    detectJava = detectJavaCompatibility,
    verifyWrapper = verifyGradleWrapper,
    discoverSubprojects = discoverGradleSubprojects,
    verifyLockfiles = verifyTrackedLockfiles,
    pruneLocks = pruneStaleSubprojectLocks,
    run = runCommand,
    verifyAndroidGitClean = verifyGitCleanAndroid,
    log = console.log,
    errorLog = console.error,
  } = {},
) {
  try {
    gradleTask(mode);
  } catch (error) {
    errorLog(error.message);
    process.exitCode = 1;
    return;
  }

  const sdk = validateSdk();
  if (!sdk.ok) {
    errorLog(formatFailure(sdk));
    process.exitCode = 1;
    return;
  }

  const java = detectJava();
  if (!java.ok) {
    errorLog(formatJavaFailure(java));
    process.exitCode = 1;
    return;
  }

  try {
    await verifyWrapper({ androidDir });
  } catch (error) {
    errorLog(error.message);
    process.exitCode = 1;
    return;
  }

  const baseEnv = childEnvironment(sdk.sdk.path, environment, { includeSigningSecrets: false });
  const gradleEnv = childEnvironment(sdk.sdk.path, environment, {
    includeSigningSecrets: mode === 'release',
  });
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  const gradle = platform === 'win32' ? 'gradlew.bat' : './gradlew';
  const reuseWebBuild = canReuseWebBuild(baseEnv);
  const skipAndroidSync = shouldSkipAndroidSync(baseEnv);
  const checkAndroidGitClean = shouldVerifyAndroidGitClean(baseEnv, extraArgs, mode);
  log(`Using Android SDK at ${sdk.sdk.path} for Capacitor and Gradle.`);

  try {
    if (!reuseWebBuild) {
      await run(npm, ['run', 'build'], {
        cwd: rootDir,
        env: baseEnv,
        label: 'npm run build',
        timeoutMs: ANDROID_WEB_BUILD_TIMEOUT_MS,
      });
    }
    if (!skipAndroidSync) {
      await run(npm, ['exec', '--', 'cap', 'sync', 'android'], {
        cwd: rootDir,
        env: baseEnv,
        label: 'cap sync android',
        timeoutMs: ANDROID_CAP_SYNC_TIMEOUT_MS,
      });
    }

    const subprojects = discoverSubprojects(androidDir);

    if (mode === 'lock') {
      pruneLocks(androidDir, subprojects);
    } else {
      verifyLockfiles(androidDir, subprojects);
    }

    if (checkAndroidGitClean) {
      verifyAndroidGitClean({ cwd: rootDir, errorLog });
    }

    const args = gradleArgs(mode, extraArgs, { subprojects });
    let buildError;
    let stopError;
    try {
      await run(gradle, args, {
        cwd: androidDir,
        env: gradleEnv,
        label: `${gradle} ${args[0]}`,
        timeoutMs: ANDROID_GRADLE_TIMEOUT_MS,
      });
    } catch (error) {
      buildError = error;
    } finally {
      if (mode === 'release') {
        try {
          await run(gradle, ['--stop'], {
            cwd: androidDir,
            env: baseEnv,
            label: `${gradle} --stop`,
            timeoutMs: ANDROID_GRADLE_STOP_TIMEOUT_MS,
          });
        } catch (error) {
          stopError = error;
        }
      }
    }
    if (buildError) throw buildError;
    if (stopError) throw stopError;
    if (checkAndroidGitClean) {
      verifyAndroidGitClean({ cwd: rootDir, errorLog });
    }
  } catch (error) {
    errorLog(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
