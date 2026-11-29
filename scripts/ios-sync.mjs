import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './run-command.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const projectRoot = dirname(scriptDirectory);

export function canReuseWebBuild(environment = process.env) {
  return environment.TURNLEAF_REUSE_WEB_BUILD === 'true';
}

export function extractPbxprojSection(pbxprojContent, sectionName) {
  const beginMarker = `/* Begin ${sectionName} section */`;
  const endMarker = `/* End ${sectionName} section */`;
  const start = pbxprojContent.indexOf(beginMarker);
  const end = pbxprojContent.indexOf(endMarker);
  if (start === -1 || end === -1 || end < start) {
    return '';
  }
  return pbxprojContent.slice(start + beginMarker.length, end);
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

export function validateIosManifests({
  packageVersion,
  capacitorIosVersion,
  packageSwiftContent,
  pbxprojContent,
  infoPlistContent,
  privacyManifestExists,
  privacyManifestContent = '',
}) {
  const errors = [];

  const spmMatch =
    /\.package\(\s*url:\s*"https:\/\/github\.com\/ionic-team\/capacitor-swift-pm\.git",\s*exact:\s*"([^"]+)"\s*\)/.exec(
      packageSwiftContent,
    );
  const pinnedSpmVersion = spmMatch?.[1] ?? null;
  if (pinnedSpmVersion !== capacitorIosVersion) {
    errors.push(
      `ios/App/CapApp-SPM/Package.swift pins capacitor-swift-pm to ${pinnedSpmVersion ?? 'missing'}, expected ${capacitorIosVersion} from @capacitor/ios.`,
    );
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

  if (
    !/<key>CFBundleShortVersionString<\/key>\s*<string>\$\(MARKETING_VERSION\)<\/string>/.test(
      infoPlistContent,
    )
  ) {
    errors.push(
      'ios/App/App/Info.plist must set CFBundleShortVersionString to $(MARKETING_VERSION).',
    );
  }

  if (!privacyManifestExists) {
    errors.push('Missing privacy manifest at ios/App/App/PrivacyInfo.xcprivacy.');
  } else if (
    !privacyManifestContent.includes('<key>NSPrivacyAccessedAPITypes</key>') ||
    !privacyManifestContent.includes('<key>NSPrivacyTracking</key>')
  ) {
    errors.push(
      'ios/App/App/PrivacyInfo.xcprivacy is missing required Apple privacy manifest keys.',
    );
  }

  const fileReferenceSection = extractPbxprojSection(pbxprojContent, 'PBXFileReference');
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

export function readIosManifestState(rootDir = projectRoot) {
  const packageJson = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const capacitorIosJson = JSON.parse(
    readFileSync(join(rootDir, 'node_modules', '@capacitor', 'ios', 'package.json'), 'utf8'),
  );
  const packageSwiftPath = join(rootDir, 'ios', 'App', 'CapApp-SPM', 'Package.swift');
  const pbxprojPath = join(rootDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  const infoPlistPath = join(rootDir, 'ios', 'App', 'App', 'Info.plist');
  const privacyManifestPath = join(rootDir, 'ios', 'App', 'App', 'PrivacyInfo.xcprivacy');
  const privacyManifestExists = existsSync(privacyManifestPath);

  return {
    packageVersion: packageJson.version,
    capacitorIosVersion: capacitorIosJson.version,
    packageSwiftPath,
    packageSwiftContent: readFileSync(packageSwiftPath, 'utf8'),
    pbxprojPath,
    pbxprojContent: readFileSync(pbxprojPath, 'utf8'),
    infoPlistPath,
    infoPlistContent: readFileSync(infoPlistPath, 'utf8'),
    privacyManifestPath,
    privacyManifestExists,
    privacyManifestContent: privacyManifestExists ? readFileSync(privacyManifestPath, 'utf8') : '',
  };
}

const IOS_NPM_PACKAGE_NAME_PATTERN =
  /^(?:@capacitor\/(?!android$)[^/]+|@capacitor-community\/[^/]+|@aparajita\/capacitor-[^/]+|capacitor-[^/]+)$/;

function normalizeLineEndings(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

function sha256Hex(payload) {
  return createHash('sha256').update(payload).digest('hex');
}

function extractPackageSwiftNodeModuleKeys(packageSwiftContent) {
  const keys = new Set();
  const pattern = /\bpath:\s*"([^"]+)"/g;
  for (const match of normalizeLineEndings(packageSwiftContent).matchAll(pattern)) {
    const normalized = posix.normalize(match[1].replaceAll('\\', '/'));
    const nodeModulesIndex = normalized.indexOf('node_modules/');
    if (nodeModulesIndex !== -1) {
      keys.add(normalized.slice(nodeModulesIndex));
    }
  }
  return keys;
}

function isIosLockfilePackageKey(packageKey, localSpmPackageKeys) {
  if (!packageKey || !packageKey.startsWith('node_modules/')) {
    return false;
  }
  for (const spmKey of localSpmPackageKeys) {
    if (packageKey === spmKey || packageKey.startsWith(`${spmKey}/node_modules/`)) {
      return true;
    }
  }
  const topSegment = packageKey.slice('node_modules/'.length).split('/node_modules/')[0];
  return IOS_NPM_PACKAGE_NAME_PATTERN.test(topSegment);
}

export function extractIosLockfileEntries(packageLockInput, packageSwiftContent = '') {
  const lockfile =
    typeof packageLockInput === 'string' ? JSON.parse(packageLockInput) : packageLockInput;
  const packages = lockfile?.packages ?? {};
  const localSpmPackageKeys = extractPackageSwiftNodeModuleKeys(packageSwiftContent);
  const entries = [];
  const matchedRootNames = new Set();

  for (const key of Object.keys(packages).sort()) {
    if (!isIosLockfilePackageKey(key, localSpmPackageKeys)) {
      continue;
    }
    const entry = packages[key] ?? {};
    const topName = key.slice('node_modules/'.length).split('/node_modules/')[0];
    matchedRootNames.add(topName);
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

export function computeIosSpmCacheKey({ packageSwiftContent, packageLockContent }) {
  const iosLockEntries = extractIosLockfileEntries(packageLockContent, packageSwiftContent);
  return sha256Hex(
    JSON.stringify({
      packageSwift: normalizeLineEndings(packageSwiftContent),
      iosPackages: iosLockEntries,
    }),
  );
}

export function readIosSwiftFiles(appDir = join(projectRoot, 'ios', 'App', 'App')) {
  const files = [];

  const visit = (currentDir, relativePrefix = '') => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      if (relativePrefix === '' && entry.name === 'public') {
        continue;
      }
      const absolutePath = join(currentDir, entry.name);
      const relativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(absolutePath, relativePath);
      } else if (entry.isFile() && entry.name.endsWith('.swift')) {
        files.push({
          path: relativePath,
          content: normalizeLineEndings(readFileSync(absolutePath, 'utf8')),
        });
      }
    }
  };

  if (existsSync(appDir)) {
    visit(appDir);
  }
  return files;
}

export function readXcodeVersion(execFileSyncImpl = execFileSync) {
  return execFileSyncImpl('xcodebuild', ['-version'], { encoding: 'utf8' }).trim();
}

export function computeIosIntermediatesCacheKeys({
  spmKey,
  xcodeVersion,
  simulatorArchs = '',
  pbxprojContent,
  debugXcconfigContent,
  swiftFiles,
}) {
  const normalizedXcodeVersion = normalizeLineEndings(xcodeVersion).trim();
  if (!normalizedXcodeVersion) {
    throw new Error(
      'xcodebuild -version output is required to compute iOS intermediates cache keys.',
    );
  }
  const normalizedArchs = String(simulatorArchs ?? '').trim();
  const normalizedSwiftFiles = [...swiftFiles]
    .map((file) => ({
      path: file.path.replaceAll('\\', '/'),
      content: normalizeLineEndings(file.content),
    }))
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
      pbxproj: normalizeLineEndings(pbxprojContent),
      debugXcconfig: normalizeLineEndings(debugXcconfigContent),
      swiftFiles: normalizedSwiftFiles,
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
  xcodeVersion,
  execFileSyncImpl = execFileSync,
} = {}) {
  const packageSwiftContent = readFileSync(
    join(rootDir, 'ios', 'App', 'CapApp-SPM', 'Package.swift'),
    'utf8',
  );
  const packageLockContent = readFileSync(join(rootDir, 'package-lock.json'), 'utf8');
  const spmKey = computeIosSpmCacheKey({ packageSwiftContent, packageLockContent });

  if (spmOnly) {
    return { spmKey };
  }

  const resolvedXcodeVersion =
    xcodeVersion ?? env.TURNLEAF_XCODE_VERSION?.trim() ?? readXcodeVersion(execFileSyncImpl);
  const pbxprojContent = readFileSync(
    join(rootDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj'),
    'utf8',
  );
  const debugXcconfigContent = readFileSync(join(rootDir, 'ios', 'debug.xcconfig'), 'utf8');
  const swiftFiles = readIosSwiftFiles(join(rootDir, 'ios', 'App', 'App'));
  const { xcodeKey, intermediatesKey } = computeIosIntermediatesCacheKeys({
    spmKey,
    xcodeVersion: resolvedXcodeVersion,
    simulatorArchs: env.TURNLEAF_IOS_SIMULATOR_ARCHS ?? '',
    pbxprojContent,
    debugXcconfigContent,
    swiftFiles,
  });

  return {
    spmKey,
    xcodeKey,
    intermediatesKey,
  };
}

export function verifyGitCleanIos({ cwd = projectRoot, execFileSyncImpl = execFileSync } = {}) {
  const status = execFileSyncImpl('git', ['status', '--porcelain', '--', 'ios'], {
    cwd,
    encoding: 'utf8',
  }).trim();

  if (!status) {
    return;
  }

  const diff = execFileSyncImpl('git', ['--no-pager', 'diff', '--', 'ios'], {
    cwd,
    encoding: 'utf8',
  }).trim();
  if (diff) {
    console.error(diff);
  }
  throw new Error(
    `iOS project files have uncommitted or out-of-sync changes:\n${status}\nRun \`npm run ios:sync\` and commit the updated files in ios/.`,
  );
}

export const IOS_WEB_BUILD_TIMEOUT_MS = 300_000;
export const IOS_CAP_SYNC_TIMEOUT_MS = 180_000;

export async function syncIosProject({
  check = false,
  manifestsOnly = false,
  env = process.env,
  rootDir = projectRoot,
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
  }

  const postSyncValidation = validateIosManifests(readIosManifestState(rootDir));
  if (!postSyncValidation.ok) {
    throw new Error(postSyncValidation.errors.join('\n'));
  }

  if (check) {
    verifyGitCleanIos({ cwd: rootDir });
  }
}

export async function main(args = process.argv.slice(2), { env = process.env } = {}) {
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
