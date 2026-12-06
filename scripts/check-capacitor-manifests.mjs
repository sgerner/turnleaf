import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  projectRoot,
  resolveInstalledCapacitorPlugins,
  stripCodeComments,
  toPosixPath,
} from './capacitor-plugins.mjs';
import { readIosManifestState, validateIosManifests } from './ios-sync.mjs';

export const ANDROID_GIT_CLEAN_TIMEOUT_MS = 15_000;

function parseAndroidSettingsGradle(content) {
  const stripped = stripCodeComments(content);
  const includedProjects = [];
  for (const includeMatch of stripped.matchAll(/^\s*include\s+([^\r\n]+)/gm)) {
    for (const token of includeMatch[1].matchAll(/(['"])(:[^'"]+)\1/g)) {
      includedProjects.push(token[2]);
    }
  }

  const projectDirs = [];
  const projectDirPattern =
    /\bproject\(\s*(['"])(:[^'"]+)\1\s*\)\.projectDir\s*=\s*new\s+File\(\s*(['"])([^'"]+)\3\s*\)/g;
  for (const match of stripped.matchAll(projectDirPattern)) {
    projectDirs.push({
      project: match[2],
      projectDir: match[4],
    });
  }

  return {
    includedProjects,
    projectDirs,
  };
}

function parseCapacitorBuildGradlePlugins(content) {
  const stripped = stripCodeComments(content);
  const implementationProjects = [];
  const pattern = /\bimplementation\s*\(?\s*project\(\s*(['"])(:[^'"]+)\1\s*\)\s*\)?/g;
  for (const match of stripped.matchAll(pattern)) {
    implementationProjects.push(match[2]);
  }
  return implementationProjects;
}

function parseAndroidApplicationIds(buildGradleContent) {
  const stripped = stripCodeComments(buildGradleContent);
  return Array.from(
    stripped.matchAll(/^\s*applicationId(?:\s*=|\s+)\s*(['"])([^'"]+)\1/gm),
    (match) => match[2].trim(),
  );
}

function extractBalancedBraces(source, openBraceIndex) {
  if (source[openBraceIndex] !== '{') {
    return null;
  }
  let depth = 0;
  let quote = null;
  for (let index = openBraceIndex; index < source.length; index += 1) {
    const ch = source[index];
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
    if (ch === "'" || ch === '"') {
      quote = ch;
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

function extractQuotedTokens(segment) {
  return Array.from(segment.matchAll(/(['"])([^'"]+)\1/g), (match) => match[2].trim());
}

function parseAndroidJavaCompileInfo(buildGradleContent) {
  const stripped = stripCodeComments(buildGradleContent);
  const blockPattern =
    /\btasks\s*\.\s*withType\s*\(\s*JavaCompile(?:\s*\.\s*class)?\s*\)(?:\s*\.\s*(?:configureEach|all))?\s*\{/g;

  let hasBlock = false;
  let warningsDisabled = false;
  let compilerArgs = [];

  for (const match of stripped.matchAll(blockPattern)) {
    const openBraceIndex = match.index + match[0].length - 1;
    const extracted = extractBalancedBraces(stripped, openBraceIndex);
    if (!extracted) {
      continue;
    }
    hasBlock = true;
    if (/\b(?:options\s*\.\s*)?warnings\s*=\s*false\b/.test(extracted.body)) {
      warningsDisabled = true;
    }

    const statementPattern =
      /\b(?:options\s*\.\s*)?compilerArgs\s*(?:(=(?!=))\s*\[([^\]]*)\]|\.\s*(?:addAll|add)\s*\(([^)]*)\)|\+=\s*\[([^\]]*)\]|<<\s*([^\r\n;]+))/g;
    for (const stmt of extracted.body.matchAll(statementPattern)) {
      const isResetAssignment = stmt[1] === '=';
      const rawTokens = stmt[2] ?? stmt[3] ?? stmt[4] ?? stmt[5] ?? '';
      const tokens = extractQuotedTokens(rawTokens);
      if (isResetAssignment) {
        compilerArgs = tokens;
      } else {
        compilerArgs.push(...tokens);
      }
    }
  }

  const lintWarningsDisabled = /\bwarningsAsErrors\s*=\s*false\b/.test(stripped);
  const disabledCompilerFlags = Array.from(
    new Set(
      compilerArgs.filter(
        (arg) => arg === '-nowarn' || arg === '-Xlint:none' || /^-Xlint:-/.test(arg),
      ),
    ),
  );

  return {
    hasBlock,
    compilerArgs,
    warningsDisabled,
    lintWarningsDisabled,
    disabledCompilerFlags,
  };
}

export function validateAndroidManifests({
  expectedAppId,
  androidDir,
  capacitorAndroidProjectDir = '../node_modules/@capacitor/android/capacitor',
  androidPlugins = [],
  pluginResolutionErrors = [],
  appBuildGradleContent,
  capacitorBuildGradleContent,
  capacitorSettingsGradleContent,
  checkPathsOnDisk = Boolean(androidDir),
}) {
  const errors = [...pluginResolutionErrors];

  const applicationIds = parseAndroidApplicationIds(appBuildGradleContent);
  if (!expectedAppId || applicationIds.length !== 1 || applicationIds[0] !== expectedAppId) {
    errors.push(
      `android/app/build.gradle applicationId (${applicationIds.join(', ') || 'missing'}) does not match capacitor.config.ts appId ${expectedAppId || 'missing'}.`,
    );
  }

  const javaCompile = parseAndroidJavaCompileInfo(appBuildGradleContent);
  if (!javaCompile.hasBlock || !javaCompile.compilerArgs.includes('-Xlint:all')) {
    errors.push(
      'android/app/build.gradle must configure JavaCompile tasks with "-Xlint:all" in options.compilerArgs.',
    );
  }
  if (!javaCompile.hasBlock || !javaCompile.compilerArgs.includes('-Werror')) {
    errors.push(
      'android/app/build.gradle must configure JavaCompile tasks with "-Werror" in options.compilerArgs.',
    );
  }
  if (javaCompile.warningsDisabled) {
    errors.push(
      'android/app/build.gradle must not set options.warnings = false in JavaCompile tasks.',
    );
  }
  if (javaCompile.disabledCompilerFlags.length > 0) {
    errors.push(
      `android/app/build.gradle must not disable javac warnings in JavaCompile tasks (found ${javaCompile.disabledCompilerFlags.join(', ')}).`,
    );
  }
  if (javaCompile.lintWarningsDisabled) {
    errors.push('android/app/build.gradle must not set lint warningsAsErrors = false.');
  }

  const capacitorCorePlugins = androidPlugins.filter((plugin) => plugin.type === 'capacitor');
  const expectedSettingsMap = new Map([
    [':capacitor-android', capacitorAndroidProjectDir],
    ...capacitorCorePlugins.map((plugin) => [plugin.gradleProject, plugin.projectDir]),
  ]);

  const { includedProjects, projectDirs } = parseAndroidSettingsGradle(
    capacitorSettingsGradleContent,
  );
  const includedSet = new Set();
  for (const projectName of includedProjects) {
    if (includedSet.has(projectName)) {
      errors.push(
        `android/capacitor.settings.gradle includes duplicate Gradle project "${projectName}".`,
      );
    }
    includedSet.add(projectName);
  }

  const projectDirMap = new Map();
  for (const entry of projectDirs) {
    if (projectDirMap.has(entry.project)) {
      errors.push(
        `android/capacitor.settings.gradle defines duplicate projectDir for "${entry.project}".`,
      );
    }
    projectDirMap.set(entry.project, entry.projectDir);
  }

  for (const [expectedProject, expectedPath] of expectedSettingsMap) {
    if (!includedSet.has(expectedProject)) {
      errors.push(`android/capacitor.settings.gradle is missing \`include '${expectedProject}'\`.`);
    }
    const actualPath = projectDirMap.get(expectedProject);
    if (!actualPath) {
      errors.push(
        `android/capacitor.settings.gradle is missing projectDir for "${expectedProject}".`,
      );
    } else if (expectedPath && actualPath !== expectedPath) {
      errors.push(
        `android/capacitor.settings.gradle maps "${expectedProject}" projectDir to "${actualPath}", expected "${expectedPath}".`,
      );
    }
  }

  for (const projectName of includedSet) {
    if (!expectedSettingsMap.has(projectName)) {
      errors.push(
        `android/capacitor.settings.gradle includes unexpected Gradle project "${projectName}" not present in installed Capacitor plugins.`,
      );
    }
  }

  for (const [projectName, declaredPath] of projectDirMap) {
    if (!expectedSettingsMap.has(projectName)) {
      errors.push(
        `android/capacitor.settings.gradle configures projectDir for unexpected Gradle project "${projectName}".`,
      );
    }
    if (checkPathsOnDisk && androidDir) {
      const resolvedPath = resolve(androidDir, declaredPath);
      let isDirectory;
      try {
        isDirectory = existsSync(resolvedPath) && statSync(resolvedPath).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        errors.push(
          `android/capacitor.settings.gradle project("${projectName}").projectDir "${declaredPath}" does not exist on disk.`,
        );
      }
    }
  }

  const buildGradleProjects = parseCapacitorBuildGradlePlugins(capacitorBuildGradleContent);
  const buildGradleSet = new Set();
  for (const projectName of buildGradleProjects) {
    if (buildGradleSet.has(projectName)) {
      errors.push(
        `android/app/capacitor.build.gradle declares duplicate dependency project("${projectName}").`,
      );
    }
    buildGradleSet.add(projectName);
  }

  const expectedPluginProjects = new Set(
    capacitorCorePlugins.map((plugin) => plugin.gradleProject),
  );

  for (const plugin of capacitorCorePlugins) {
    if (!buildGradleSet.has(plugin.gradleProject)) {
      errors.push(
        `android/app/capacitor.build.gradle is missing \`implementation project('${plugin.gradleProject}')\` for plugin "${plugin.id}".`,
      );
    }
  }

  for (const projectName of buildGradleSet) {
    if (!expectedPluginProjects.has(projectName)) {
      errors.push(
        `android/app/capacitor.build.gradle declares unexpected plugin dependency "${projectName}" not present in installed Capacitor plugins.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function readAndroidManifestState(rootDir = projectRoot) {
  const resolved = resolveInstalledCapacitorPlugins(rootDir);
  const androidDir = join(rootDir, 'android');
  const appBuildGradlePath = join(androidDir, 'app', 'build.gradle');
  const capacitorBuildGradlePath = join(androidDir, 'app', 'capacitor.build.gradle');
  const capacitorSettingsGradlePath = join(androidDir, 'capacitor.settings.gradle');

  const capacitorAndroidPkgPath = join(
    rootDir,
    'node_modules',
    '@capacitor',
    'android',
    'package.json',
  );
  const pluginResolutionErrors = [...resolved.errors];
  let capacitorAndroidProjectDir = '../node_modules/@capacitor/android/capacitor';

  if (!existsSync(capacitorAndroidPkgPath)) {
    pluginResolutionErrors.push(
      'Dependency "@capacitor/android" is missing from node_modules. Run `npm ci`.',
    );
  } else {
    const capAndroidDir = join(dirname(capacitorAndroidPkgPath), 'capacitor');
    capacitorAndroidProjectDir = toPosixPath(relative(androidDir, capAndroidDir));
  }

  for (const requiredPath of [
    appBuildGradlePath,
    capacitorBuildGradlePath,
    capacitorSettingsGradlePath,
  ]) {
    if (!existsSync(requiredPath)) {
      pluginResolutionErrors.push(
        `Missing Android manifest at ${toPosixPath(relative(rootDir, requiredPath))}.`,
      );
    }
  }

  return {
    expectedAppId: resolved.appId,
    androidDir,
    capacitorAndroidProjectDir,
    androidPlugins: resolved.androidPlugins,
    pluginResolutionErrors,
    appBuildGradlePath,
    appBuildGradleContent: existsSync(appBuildGradlePath)
      ? readFileSync(appBuildGradlePath, 'utf8')
      : '',
    capacitorBuildGradlePath,
    capacitorBuildGradleContent: existsSync(capacitorBuildGradlePath)
      ? readFileSync(capacitorBuildGradlePath, 'utf8')
      : '',
    capacitorSettingsGradlePath,
    capacitorSettingsGradleContent: existsSync(capacitorSettingsGradlePath)
      ? readFileSync(capacitorSettingsGradlePath, 'utf8')
      : '',
  };
}

export function validateCapacitorManifests(rootDir = projectRoot) {
  const iosState = readIosManifestState(rootDir);
  const iosResult = validateIosManifests({
    ...iosState,
    packageLockExists: Boolean(iosState.packageLockExists),
    packageLockContent: iosState.packageLockContent ?? '',
  });
  const androidResult = validateAndroidManifests(readAndroidManifestState(rootDir));

  // Deduplicate any shared config/plugin resolution error messages across platforms.
  const errors = Array.from(new Set([...iosResult.errors, ...androidResult.errors]));

  return {
    ok: errors.length === 0,
    iosOk: iosResult.ok,
    androidOk: androidResult.ok,
    errors,
  };
}

export function formatCapacitorManifestFailure(errors) {
  const hasPackageLockError = errors.some((error) => error.includes('package-lock.json'));
  const remediation = hasPackageLockError
    ? 'Synchronize `package-lock.json` with `package.json` (for example `npm install --package-lock-only`), run `npm run cap:sync` (or `npm run ios:sync` for iOS-only version/manifest sync), and commit the updated manifests.'
    : 'Run `npm run cap:sync` (or `npm run ios:sync` for iOS-only version/manifest sync) and commit the updated native manifests.';
  return [
    'Capacitor native manifest validation failed:',
    ...errors.map((error) => `  - ${error}`),
    remediation,
  ].join('\n');
}

export function verifyGitCleanAndroid({
  cwd = projectRoot,
  execFileSyncImpl = execFileSync,
  errorLog = console.error,
} = {}) {
  const status = execFileSyncImpl('git', ['status', '--porcelain', '--', 'android'], {
    cwd,
    encoding: 'utf8',
    timeout: ANDROID_GIT_CLEAN_TIMEOUT_MS,
  }).trim();

  if (!status) {
    return;
  }

  const diff = execFileSyncImpl('git', ['--no-pager', 'diff', '--', 'android'], {
    cwd,
    encoding: 'utf8',
    timeout: ANDROID_GIT_CLEAN_TIMEOUT_MS,
  }).trim();
  if (diff) {
    errorLog(diff);
  }

  throw new Error(
    `Android project files have uncommitted or out-of-sync changes:\n${status}\nRun \`npm run cap:sync\` and commit the updated files in android/.`,
  );
}

export function runCli(
  args = process.argv.slice(2),
  {
    rootDir = projectRoot,
    log = console.log,
    errorLog = console.error,
    execFileSyncImpl = execFileSync,
  } = {},
) {
  const checkAndroidGitClean = args.includes('--git-clean-android');
  const rootFlagIndex = args.indexOf('--root');
  const targetRoot =
    rootFlagIndex !== -1 && args[rootFlagIndex + 1] ? resolve(args[rootFlagIndex + 1]) : rootDir;

  const result = validateCapacitorManifests(targetRoot);
  if (!result.ok) {
    errorLog(formatCapacitorManifestFailure(result.errors));
    return 1;
  }

  if (checkAndroidGitClean) {
    try {
      verifyGitCleanAndroid({ cwd: targetRoot, execFileSyncImpl, errorLog });
    } catch (error) {
      errorLog(error.message);
      return 1;
    }
  }

  log('Verified iOS and Android Capacitor manifests statically.');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = runCli();
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
