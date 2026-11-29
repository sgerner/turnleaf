import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseXmlPlist,
  resolveInstalledCapacitorPlugins,
  stripCodeComments,
} from './capacitor-plugins.mjs';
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

export function validateIosManifests({
  packageVersion,
  capacitorIosVersion,
  packageSwiftPath,
  packageSwiftContent,
  pbxprojContent,
  infoPlistContent,
  privacyManifestExists,
  privacyManifestContent = '',
  expectedAppId,
  iosPlugins,
  pluginResolutionErrors = [],
  checkPathsOnDisk = Boolean(packageSwiftPath),
}) {
  const errors = [...pluginResolutionErrors];
  const strippedPackageSwift = stripCodeComments(packageSwiftContent);

  const spmMatch =
    /\.package\(\s*url:\s*"https:\/\/github\.com\/ionic-team\/capacitor-swift-pm\.git",\s*exact:\s*"([^"]+)"\s*\)/.exec(
      strippedPackageSwift,
    );
  const pinnedSpmVersion = spmMatch?.[1] ?? null;
  if (pinnedSpmVersion !== capacitorIosVersion) {
    errors.push(
      `ios/App/CapApp-SPM/Package.swift pins capacitor-swift-pm to ${pinnedSpmVersion ?? 'missing'}, expected ${capacitorIosVersion} from @capacitor/ios.`,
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
    } else if (
      privacyParsed.fieldTypes.NSPrivacyAccessedAPITypes !== 'array' ||
      privacyParsed.fieldTypes.NSPrivacyTracking !== 'boolean' ||
      (expectedAppId !== undefined &&
        privacyParsed.fieldTypes.NSPrivacyCollectedDataTypes !== 'array')
    ) {
      errors.push(
        'ios/App/App/PrivacyInfo.xcprivacy is missing required Apple privacy manifest keys.',
      );
    }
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
  const resolvedPlugins = resolveInstalledCapacitorPlugins(rootDir);
  const capacitorIosPkgPath = join(rootDir, 'node_modules', '@capacitor', 'ios', 'package.json');
  const pluginResolutionErrors = [...resolvedPlugins.errors];
  let capacitorIosVersion = null;
  if (existsSync(capacitorIosPkgPath)) {
    capacitorIosVersion = JSON.parse(readFileSync(capacitorIosPkgPath, 'utf8')).version;
  } else {
    pluginResolutionErrors.push(
      'Dependency "@capacitor/ios" is missing from node_modules. Run `npm ci`.',
    );
  }

  const packageSwiftPath = join(rootDir, 'ios', 'App', 'CapApp-SPM', 'Package.swift');
  const pbxprojPath = join(rootDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  const infoPlistPath = join(rootDir, 'ios', 'App', 'App', 'Info.plist');
  const privacyManifestPath = join(rootDir, 'ios', 'App', 'App', 'PrivacyInfo.xcprivacy');
  const privacyManifestExists = existsSync(privacyManifestPath);

  return {
    packageVersion: resolvedPlugins.packageVersion,
    capacitorIosVersion,
    expectedAppId: resolvedPlugins.appId,
    iosPlugins: resolvedPlugins.iosPlugins,
    pluginResolutionErrors,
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

export async function syncIosProject({
  check = false,
  manifestsOnly = false,
  env = process.env,
  rootDir = projectRoot,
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
      await runCommand(npm, ['run', 'build'], { cwd: rootDir, env });
    }
    await runCommand(npm, ['exec', '--', 'cap', 'sync', 'ios'], { cwd: rootDir, env });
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
