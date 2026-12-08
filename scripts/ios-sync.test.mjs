import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  PLUTIL_TIMEOUT_MS,
  XCODE_SIMULATOR_BUILD_TIMEOUT_MS,
  buildXcodeSimulatorArgs,
  defaultSpmCacheDir,
  extractXcodeErrors,
  lintPlistFile,
  main as runIosSimulatorMain,
  readPlistShortVersion,
  resolveSimulatorArchs,
  runXcodeBuild,
  shouldCleanXcodeBuild,
  shouldSkipIosSync,
  verifyBuiltSimulatorApp,
} from './ios-simulator-build.mjs';
import {
  IOS_CAP_SYNC_TIMEOUT_MS,
  IOS_GIT_CLEAN_TIMEOUT_MS,
  IOS_GIT_LS_REMOTE_TIMEOUT_MS,
  IOS_SPM_RESOLVE_TIMEOUT_MS,
  IOS_WEB_BUILD_TIMEOUT_MS,
  IOS_XCODE_VERSION_TIMEOUT_MS,
  LOCKSTEP_CAPACITOR_PACKAGES,
  canReuseWebBuild,
  computeIosCacheKeys,
  computeIosIntermediatesCacheKeys,
  computeIosSpmCacheKey,
  extractIosLockfileEntries,
  formatPackageResolved,
  parseGitLsRemoteTags,
  readIosManifestState,
  resolvePackageResolvedPins,
  resolveSimulatorArchs as resolveIosSyncSimulatorArchs,
  syncIosProject,
  syncMarketingVersion,
  validateIosManifests,
  validatePackageResolved,
} from './ios-sync.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const samplePrivacyManifest = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>NSPrivacyAccessedAPITypes</key>
  <array/>
  <key>NSPrivacyTracking</key>
  <false/>
</dict>
</plist>
`;

const sampleInfoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
</dict>
</plist>
`;

const samplePackageSwift = `// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CapApp-SPM",
    platforms: [.iOS(.v15)],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.6.2")
    ]
)
`;

const samplePbxproj = `
/* Begin PBXProject section */
  knownRegions = (en, "zh-Hans", "zh-Hant", es, fr, hi, pt, de, ja, Base,);
/* End PBXProject section */// !$*UTF8*$!
{
/* Begin PBXBuildFile section */
\t\t9D8A0D4C2CEB8C6A00A1B001 /* PrivacyInfo.xcprivacy in Resources */ = {isa = PBXBuildFile; fileRef = 9D8A0D4B2CEB8C6A00A1B001 /* PrivacyInfo.xcprivacy */; };
/* End PBXBuildFile section */
/* Begin PBXFileReference section */
\t\t9D8A0D4B2CEB8C6A00A1B001 /* PrivacyInfo.xcprivacy */ = {isa = PBXFileReference; lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = "<group>"; };
/* End PBXFileReference section */
/* Begin PBXResourcesBuildPhase section */
\t\t504EC3021FED79650016851F /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tfiles = (
\t\t\t\t9D8A0D4C2CEB8C6A00A1B001 /* PrivacyInfo.xcprivacy in Resources */,
\t\t\t);
\t\t};
/* End PBXResourcesBuildPhase section */
/* Begin XCBuildConfiguration section */
\t\t504EC3141FED79650016851F /* Debug */ = {
\t\t\tbuildSettings = {
\t\t\t\tGCC_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t};
\t\t};
\t\t504EC3151FED79650016851F /* Release */ = {
\t\t\tbuildSettings = {
\t\t\t\tGCC_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t};
\t\t};
\t\t504EC3171FED79650016851F /* Debug */ = {
\t\t\tbuildSettings = {
\t\t\t\tGCC_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\tMARKETING_VERSION = 0.3.5;
\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t};
\t\t};
\t\t504EC3181FED79650016851F /* Release */ = {
\t\t\tbuildSettings = {
\t\t\t\tGCC_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\tMARKETING_VERSION = 0.3.5;
\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t};
\t\t};
/* End XCBuildConfiguration section */
}
`;

describe('iOS sync and manifest validation', () => {
  it('reuses web builds only when TURNLEAF_REUSE_WEB_BUILD is true', () => {
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: 'true' })).toBe(true);
    expect(canReuseWebBuild({ TURNLEAF_REUSE_WEB_BUILD: 'false' })).toBe(false);
    expect(canReuseWebBuild({})).toBe(false);
  });

  it('updates stale Debug and Release MARKETING_VERSION values cleanly', () => {
    const stale = samplePbxproj.replaceAll('0.3.5', '0.3.3');
    const synced = syncMarketingVersion(stale, '0.3.5');
    expect(synced.updated).toBe(true);
    expect(synced.content).toBe(samplePbxproj);
    expect(syncMarketingVersion(synced.content, '0.3.5').updated).toBe(false);
  });

  it('passes when Package.swift, MARKETING_VERSION, and PrivacyInfo.xcprivacy match', () => {
    const result = validateIosManifests({
      packageVersion: '0.3.5',
      capacitorIosVersion: '8.6.2',
      packageSwiftContent: samplePackageSwift,
      pbxprojContent: samplePbxproj,
      infoPlistContent: sampleInfoPlist,
      privacyManifestExists: true,
      privacyManifestContent: samplePrivacyManifest,
    });
    expect(result).toEqual({ ok: true, errors: [] });
  });

  it('detects capacitor-swift-pm version drift, MARKETING_VERSION drift, and missing PrivacyInfo resource membership', () => {
    const withoutPrivacyInResources = samplePbxproj.replace(
      '\t\t\t\t9D8A0D4C2CEB8C6A00A1B001 /* PrivacyInfo.xcprivacy in Resources */,\n',
      '',
    );
    const result = validateIosManifests({
      packageVersion: '0.3.5',
      capacitorIosVersion: '8.6.2',
      packageSwiftContent: samplePackageSwift.replace('8.6.2', '8.4.1'),
      pbxprojContent: withoutPrivacyInResources.replaceAll('0.3.5', '0.3.3'),
      infoPlistContent: sampleInfoPlist,
      privacyManifestExists: true,
      privacyManifestContent: samplePrivacyManifest,
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      'ios/App/CapApp-SPM/Package.swift pins capacitor-swift-pm to 8.4.1, expected 8.6.2 from @capacitor/ios.',
      'ios/App/App.xcodeproj/project.pbxproj MARKETING_VERSION (0.3.3, 0.3.3) does not match package.json version 0.3.5.',
      'ios/App/App.xcodeproj/project.pbxproj omits PrivacyInfo.xcprivacy from PBXResourcesBuildPhase target resources.',
    ]);
  });

  it('validates the checked-in repository iOS manifests', () => {
    expect(LOCKSTEP_CAPACITOR_PACKAGES).toEqual([
      '@capacitor/core',
      '@capacitor/cli',
      '@capacitor/android',
      '@capacitor/ios',
    ]);
    const state = readIosManifestState();
    expect(Object.keys(state)).toEqual([
      'packageVersion',
      'packageNodeEngines',
      'nvmrcPath',
      'nvmrcExists',
      'nvmrcContent',
      'capacitorIosVersion',
      'capacitorDeclaredVersions',
      'capacitorInstalledVersions',
      'packageLockPath',
      'packageLockExists',
      'packageLockContent',
      'expectedAppId',
      'iosPlugins',
      'pluginResolutionErrors',
      'packageSwiftPath',
      'packageSwiftContent',
      'pbxprojPath',
      'pbxprojContent',
      'infoPlistContent',
      'privacyManifestExists',
      'privacyManifestContent',
      'debugXcconfigPath',
      'debugXcconfigExists',
      'debugXcconfigContent',
      'expectedLocales',
      'packageResolvedPath',
      'packageResolvedExists',
      'packageResolvedContent',
      'localPackageManifests',
    ]);
    expect(state.packageLockExists).toBe(true);
    expect(state.packageResolvedExists).toBe(true);
    expect(state.localPackageManifests).toHaveLength(6);
    for (const manifest of state.localPackageManifests) {
      expect(Object.keys(manifest)).toEqual(['name', 'path', 'relativePath', 'exists', 'content']);
    }
    expect(state.capacitorDeclaredVersions).toEqual({
      '@capacitor/core': '^8.6.3',
      '@capacitor/cli': '^8.6.3',
      '@capacitor/android': '^8.6.3',
      '@capacitor/ios': '^8.6.3',
    });
    expect(state.capacitorInstalledVersions).toEqual({
      '@capacitor/core': '8.6.3',
      '@capacitor/cli': '8.6.3',
      '@capacitor/android': '8.6.3',
      '@capacitor/ios': '8.6.3',
    });
    const validation = validateIosManifests(state);
    expect(validation).toEqual({ ok: true, errors: [] });
  });

  it('rejects missing or disabled warning-as-error settings and stale COCOAPODS flags in project.pbxproj', () => {
    const state = readIosManifestState();

    const missingSwiftWarnError = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        '\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;\n',
        '',
      ),
    });
    expect(missingSwiftWarnError.ok).toBe(false);
    expect(missingSwiftWarnError.errors).toEqual([
      'ios/App/App.xcodeproj/project.pbxproj must set SWIFT_TREAT_WARNINGS_AS_ERRORS = YES across all 4 XCBuildConfiguration blocks (Debug [504EC3141FED79650016851F]=missing).',
    ]);

    const missingGccWarnError = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        '\t\t\t\tGCC_TREAT_WARNINGS_AS_ERRORS = YES;\n',
        '',
      ),
    });
    expect(missingGccWarnError.ok).toBe(false);
    expect(missingGccWarnError.errors).toEqual([
      'ios/App/App.xcodeproj/project.pbxproj must set GCC_TREAT_WARNINGS_AS_ERRORS = YES across all 4 XCBuildConfiguration blocks (Debug [504EC3141FED79650016851F]=missing).',
    ]);

    const disabledSwiftWarnError = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        'SWIFT_TREAT_WARNINGS_AS_ERRORS = YES;',
        'SWIFT_TREAT_WARNINGS_AS_ERRORS = NO;',
      ),
    });
    expect(disabledSwiftWarnError.ok).toBe(false);
    expect(disabledSwiftWarnError.errors).toEqual([
      'ios/App/App.xcodeproj/project.pbxproj must set SWIFT_TREAT_WARNINGS_AS_ERRORS = YES across all 4 XCBuildConfiguration blocks (Debug [504EC3141FED79650016851F]=NO).',
    ]);

    const disabledGccWarnError = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replaceAll(
        'GCC_TREAT_WARNINGS_AS_ERRORS = YES;',
        'GCC_TREAT_WARNINGS_AS_ERRORS = NO;',
      ),
    });
    expect(disabledGccWarnError.ok).toBe(false);
    expect(disabledGccWarnError.errors).toEqual([
      'ios/App/App.xcodeproj/project.pbxproj must set GCC_TREAT_WARNINGS_AS_ERRORS = YES across all 4 XCBuildConfiguration blocks (Debug [504EC3141FED79650016851F]=NO; Release [504EC3151FED79650016851F]=NO; Debug [504EC3171FED79650016851F]=NO; Release [504EC3181FED79650016851F]=NO).',
    ]);

    const fewerThanFourBlocks = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        /\t\t504EC3141FED79650016851F \/\* Debug \*\/ = \{[\s\S]*?\n\t\t\};\n/,
        '',
      ),
    });
    expect(fewerThanFourBlocks.ok).toBe(false);
    expect(fewerThanFourBlocks.errors).toEqual([
      'ios/App/App.xcodeproj/project.pbxproj must define all 4 XCBuildConfiguration blocks (found 3).',
    ]);

    const staleCocoapods = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        'OTHER_SWIFT_FLAGS = "$(inherited) \\"-DDEBUG\\"";',
        'OTHER_SWIFT_FLAGS = "$(inherited) \\"-D\\" \\"COCOAPODS\\" \\"-DDEBUG\\"";',
      ),
    });
    expect(staleCocoapods.ok).toBe(false);
    expect(staleCocoapods.errors).toEqual([
      'ios/App/App.xcodeproj/project.pbxproj must not define stale COCOAPODS flags in build settings.',
    ]);
  });

  it('rejects Capacitor declared range skew, installed version skew, and stale node_modules versions', () => {
    const state = readIosManifestState();

    const declaredSkew = validateIosManifests({
      ...state,
      capacitorDeclaredVersions: {
        '@capacitor/core': '^8.6.2',
        '@capacitor/cli': '^8.6.3',
        '@capacitor/android': '^8.6.3',
        '@capacitor/ios': '^8.6.2',
      },
    });
    expect(declaredSkew.ok).toBe(false);
    expect(declaredSkew.errors).toEqual([
      'package.json must declare matching version ranges across @capacitor/core, @capacitor/cli, @capacitor/android, @capacitor/ios (found @capacitor/core@^8.6.2, @capacitor/cli@^8.6.3, @capacitor/android@^8.6.3, @capacitor/ios@^8.6.2).',
    ]);

    const installedSkew = validateIosManifests({
      ...state,
      capacitorIosVersion: '8.6.2',
      capacitorInstalledVersions: {
        '@capacitor/core': '8.6.2',
        '@capacitor/cli': '8.6.3',
        '@capacitor/android': '8.6.3',
        '@capacitor/ios': '8.6.2',
      },
    });
    expect(installedSkew.ok).toBe(false);
    expect(installedSkew.errors).toEqual([
      'Installed Capacitor packages must resolve to the same version across @capacitor/core, @capacitor/cli, @capacitor/android, @capacitor/ios (found @capacitor/core@8.6.2, @capacitor/cli@8.6.3, @capacitor/android@8.6.3, @capacitor/ios@8.6.2).',
      'ios/App/CapApp-SPM/Package.swift pins capacitor-swift-pm to 8.6.3, expected 8.6.2 from @capacitor/ios.',
    ]);

    const staleInstalled = validateIosManifests({
      ...state,
      packageSwiftContent: state.packageSwiftContent.replace('8.6.3', '8.6.2'),
      packageResolvedExists: undefined,
      packageResolvedContent: undefined,
      capacitorIosVersion: '8.6.2',
      capacitorDeclaredVersions: {
        '@capacitor/core': '^8.6.3',
        '@capacitor/cli': '^8.6.3',
        '@capacitor/android': '^8.6.3',
        '@capacitor/ios': '^8.6.3',
      },
      capacitorInstalledVersions: {
        '@capacitor/core': '8.6.2',
        '@capacitor/cli': '8.6.2',
        '@capacitor/android': '8.6.2',
        '@capacitor/ios': '8.6.2',
      },
    });
    expect(staleInstalled.ok).toBe(false);
    expect(staleInstalled.errors).toEqual([
      'Installed @capacitor/core@8.6.2 in node_modules does not satisfy declared range ^8.6.3 in package.json. Run `npm ci`.',
      'Installed @capacitor/cli@8.6.2 in node_modules does not satisfy declared range ^8.6.3 in package.json. Run `npm ci`.',
      'Installed @capacitor/android@8.6.2 in node_modules does not satisfy declared range ^8.6.3 in package.json. Run `npm ci`.',
      'Installed @capacitor/ios@8.6.2 in node_modules does not satisfy declared range ^8.6.3 in package.json. Run `npm ci`.',
    ]);

    const tempRepo = mkdtempSync(join(tmpdir(), 'turnleaf-cap-skew-'));
    try {
      for (const pkg of ['core', 'cli', 'android', 'ios']) {
        mkdirSync(join(tempRepo, 'node_modules', '@capacitor', pkg), { recursive: true });
      }
      mkdirSync(join(tempRepo, 'ios', 'App', 'CapApp-SPM'), { recursive: true });
      mkdirSync(join(tempRepo, 'ios', 'App', 'App.xcodeproj'), { recursive: true });
      mkdirSync(join(tempRepo, 'ios', 'App', 'App'), { recursive: true });

      writeFileSync(
        join(tempRepo, 'package.json'),
        JSON.stringify({
          version: '0.4.1',
          dependencies: { '@capacitor/core': '^8.6.2' },
          devDependencies: {
            '@capacitor/android': '^8.6.3',
            '@capacitor/cli': '^8.6.3',
            '@capacitor/ios': '^8.6.3',
          },
        }),
      );
      writeFileSync(
        join(tempRepo, 'capacitor.config.ts'),
        "export default { appId: 'app.turnleaf.reader' };\n",
      );
      for (const [pkg, ver] of [
        ['core', '8.6.2'],
        ['cli', '8.6.3'],
        ['android', '8.6.3'],
        ['ios', '8.6.3'],
      ]) {
        writeFileSync(
          join(tempRepo, 'node_modules', '@capacitor', pkg, 'package.json'),
          JSON.stringify({ version: ver }),
        );
      }
      writeFileSync(
        join(tempRepo, 'ios', 'App', 'CapApp-SPM', 'Package.swift'),
        samplePackageSwift.replace('8.6.2', '8.6.3'),
      );
      writeFileSync(
        join(tempRepo, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj'),
        samplePbxproj.replaceAll('0.3.5', '0.4.1'),
      );
      writeFileSync(join(tempRepo, 'ios', 'App', 'App', 'Info.plist'), state.infoPlistContent);
      writeFileSync(
        join(tempRepo, 'ios', 'App', 'App', 'PrivacyInfo.xcprivacy'),
        state.privacyManifestContent,
      );

      const rawDiskState = readIosManifestState(tempRepo);
      expect(rawDiskState.packageLockExists).toBe(false);

      const diskValidation = validateIosManifests({
        ...rawDiskState,
        iosPlugins: undefined,
        packageNodeEngines: undefined,
        nvmrcExists: undefined,
        nvmrcContent: undefined,
        packageLockExists: undefined,
        packageLockContent: undefined,
        packageResolvedExists: undefined,
        packageResolvedContent: undefined,
        expectedAppId: undefined,
      });
      expect(diskValidation.ok).toBe(false);
      expect(diskValidation.errors).toEqual([
        'package.json must declare matching version ranges across @capacitor/core, @capacitor/cli, @capacitor/android, @capacitor/ios (found @capacitor/core@^8.6.2, @capacitor/cli@^8.6.3, @capacitor/android@^8.6.3, @capacitor/ios@^8.6.3).',
        'Installed Capacitor packages must resolve to the same version across @capacitor/core, @capacitor/cli, @capacitor/android, @capacitor/ios (found @capacitor/core@8.6.2, @capacitor/cli@8.6.3, @capacitor/android@8.6.3, @capacitor/ios@8.6.3).',
      ]);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('enforces package-lock.json root and packages[""] version parity while skipping omitted in-memory lockfiles', () => {
    const state = readIosManifestState();
    const baseLock = JSON.parse(state.packageLockContent);

    // Omitting packageLockExists and packageLockContent on in-memory fixtures skips lockfile checks
    expect(
      validateIosManifests({
        ...state,
        packageLockExists: undefined,
        packageLockContent: undefined,
      }),
    ).toEqual({ ok: true, errors: [] });

    expect(
      validateIosManifests({
        ...state,
        packageLockExists: false,
        packageLockContent: '',
      }),
    ).toEqual({
      ok: false,
      errors: ['Missing npm lockfile at package-lock.json.'],
    });

    expect(
      validateIosManifests({
        ...state,
        packageLockExists: true,
        packageLockContent: '{malformed',
      }),
    ).toEqual({
      ok: false,
      errors: ['package-lock.json is not valid JSON.'],
    });

    expect(
      validateIosManifests({
        ...state,
        packageLockExists: true,
        packageLockContent: '[]',
      }),
    ).toEqual({
      ok: false,
      errors: ['package-lock.json root value must be a JSON object.'],
    });

    const missingRootPkg = structuredClone(baseLock);
    delete missingRootPkg.packages[''];
    expect(
      validateIosManifests({
        ...state,
        packageLockExists: true,
        packageLockContent: JSON.stringify(missingRootPkg),
      }),
    ).toEqual({
      ok: false,
      errors: ['package-lock.json is missing packages[""] root package metadata.'],
    });

    const skewedTopLevelOnly = structuredClone(baseLock);
    skewedTopLevelOnly.version = '0.4.0';
    expect(
      validateIosManifests({
        ...state,
        packageLockExists: true,
        packageLockContent: JSON.stringify(skewedTopLevelOnly),
      }),
    ).toEqual({
      ok: false,
      errors: [
        `package-lock.json version (0.4.0) does not match package.json version ${state.packageVersion}.`,
      ],
    });

    const skewedRootEntryOnly = structuredClone(baseLock);
    skewedRootEntryOnly.packages[''].version = '0.4.0';
    expect(
      validateIosManifests({
        ...state,
        packageLockExists: true,
        packageLockContent: JSON.stringify(skewedRootEntryOnly),
      }),
    ).toEqual({
      ok: false,
      errors: [
        `package-lock.json packages[""].version (0.4.0) does not match package.json version ${state.packageVersion}.`,
      ],
    });

    const skewedBoth = structuredClone(baseLock);
    skewedBoth.version = '0.4.0';
    skewedBoth.packages[''].version = '0.4.0';
    expect(
      validateIosManifests({
        ...state,
        packageLockExists: true,
        packageLockContent: JSON.stringify(skewedBoth),
      }),
    ).toEqual({
      ok: false,
      errors: [
        `package-lock.json version (0.4.0) does not match package.json version ${state.packageVersion}.`,
        `package-lock.json packages[""].version (0.4.0) does not match package.json version ${state.packageVersion}.`,
      ],
    });
  });

  it('fails when any resolved plugin package or product is removed from Package.swift', () => {
    const state = readIosManifestState();
    expect(state.iosPlugins.length).toBeGreaterThanOrEqual(6);

    for (const plugin of state.iosPlugins) {
      const withoutPackage = validateIosManifests({
        ...state,
        packageSwiftContent: state.packageSwiftContent.replace(
          new RegExp(`^.*\\.package\\(name:\\s*"${plugin.packageName}".*$\\n?`, 'm'),
          '',
        ),
      });
      expect(withoutPackage.ok).toBe(false);
      expect(withoutPackage.errors.join('\n')).toContain(plugin.packageName);

      const withoutProduct = validateIosManifests({
        ...state,
        packageSwiftContent: state.packageSwiftContent.replace(
          new RegExp(`^.*\\.product\\(name:\\s*"${plugin.productName}".*$\\n?`, 'm'),
          '',
        ),
      });
      expect(withoutProduct.ok).toBe(false);
      expect(withoutProduct.errors.join('\n')).toContain(plugin.productName);
    }
  });

  it('rejects unexpected SPM plugins, commented-out plugins, and mismatched package paths', () => {
    const state = readIosManifestState();
    const commentedOut = state.packageSwiftContent.replace(
      '.package(name: "CapacitorApp"',
      '// .package(name: "CapacitorApp"',
    );
    const commentedResult = validateIosManifests({
      ...state,
      packageSwiftContent: commentedOut,
    });
    expect(commentedResult.ok).toBe(false);
    expect(commentedResult.errors.join('\n')).toContain(
      'missing Swift package "CapacitorApp" for plugin "@capacitor/app"',
    );

    const wrongPath = state.packageSwiftContent.replace(
      'path: "../../../node_modules/@capacitor/app"',
      'path: "../../../node_modules/@capacitor/wrong-path"',
    );
    const wrongPathResult = validateIosManifests({
      ...state,
      packageSwiftContent: wrongPath,
    });
    expect(wrongPathResult.ok).toBe(false);
    expect(wrongPathResult.errors.join('\n')).toContain('maps Swift package "CapacitorApp"');

    const extraPlugin = state.packageSwiftContent.replace(
      '.package(name: "CapacitorNetwork", path: "../../../node_modules/@capacitor/network")',
      '.package(name: "CapacitorNetwork", path: "../../../node_modules/@capacitor/network"),\n        .package(name: "CapacitorCamera", path: "../../../node_modules/@capacitor/camera")',
    );
    const extraResult = validateIosManifests({
      ...state,
      packageSwiftContent: extraPlugin,
      checkPathsOnDisk: false,
    });
    expect(extraResult.ok).toBe(false);
    expect(extraResult.errors.join('\n')).toContain(
      'declares unexpected Swift package "CapacitorCamera"',
    );
  });

  it('rejects malformed XML and missing bundle/privacy keys in Info.plist and PrivacyInfo.xcprivacy', () => {
    const state = readIosManifestState();

    const malformedInfo = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace('</dict>', '<unclosed></dict>'),
    });
    expect(malformedInfo.ok).toBe(false);
    expect(malformedInfo.errors.join('\n')).toContain(
      'ios/App/App/Info.plist contains malformed XML',
    );

    const malformedPrivacy = validateIosManifests({
      ...state,
      privacyManifestContent: state.privacyManifestContent.replace('<false/>', '<false></true>'),
    });
    expect(malformedPrivacy.ok).toBe(false);
    expect(malformedPrivacy.errors.join('\n')).toContain(
      'ios/App/App/PrivacyInfo.xcprivacy contains malformed XML',
    );

    const missingBundleIdKey = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        /<key>CFBundleIdentifier<\/key>\s*<string>\$\(PRODUCT_BUNDLE_IDENTIFIER\)<\/string>/,
        '',
      ),
    });
    expect(missingBundleIdKey.ok).toBe(false);
    expect(missingBundleIdKey.errors).toContain(
      'ios/App/App/Info.plist must set CFBundleIdentifier to $(PRODUCT_BUNDLE_IDENTIFIER).',
    );
  });

  it('rejects all 12 static iOS privacy, debug, storage, transport, and locale mutations', () => {
    const state = readIosManifestState();
    expect(state.debugXcconfigExists).toBe(true);
    expect(state.expectedLocales).toEqual([
      'en',
      'zh-Hans',
      'zh-Hant',
      'es',
      'fr',
      'hi',
      'pt',
      'de',
      'ja',
    ]);

    // 1-3: PrivacyInfo.xcprivacy value rules
    const trackingEnabled = validateIosManifests({
      ...state,
      privacyManifestContent: state.privacyManifestContent.replace(
        '<key>NSPrivacyTracking</key>\n    <false/>',
        '<key>NSPrivacyTracking</key>\n    <true/>',
      ),
    });
    expect(trackingEnabled.ok).toBe(false);
    expect(trackingEnabled.errors).toContain(
      'ios/App/App/PrivacyInfo.xcprivacy must set NSPrivacyTracking to false.',
    );

    const collectedDataNonEmpty = validateIosManifests({
      ...state,
      privacyManifestContent: state.privacyManifestContent.replace(
        '<key>NSPrivacyCollectedDataTypes</key>\n    <array/>',
        '<key>NSPrivacyCollectedDataTypes</key>\n    <array><dict><key>NSPrivacyCollectedDataType</key><string>NSPrivacyCollectedDataTypeName</string></dict></array>',
      ),
    });
    expect(collectedDataNonEmpty.ok).toBe(false);
    expect(collectedDataNonEmpty.errors).toContain(
      'ios/App/App/PrivacyInfo.xcprivacy must declare an empty NSPrivacyCollectedDataTypes array.',
    );

    const missingFileTimestampReason = validateIosManifests({
      ...state,
      privacyManifestContent: state.privacyManifestContent.replace(
        '<string>C617.1</string>',
        '<string>DDA9.1</string>',
      ),
    });
    expect(missingFileTimestampReason.ok).toBe(false);
    expect(missingFileTimestampReason.errors).toContain(
      'ios/App/App/PrivacyInfo.xcprivacy NSPrivacyAccessedAPITypes must declare NSPrivacyAccessedAPICategoryFileTimestamp with reason C617.1.',
    );

    // 4-8: Info.plist debug, transport, storage, and locale rules
    const hardcodedCapDebug = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '<string>$(CAPACITOR_DEBUG)</string>',
        '<string>true</string>',
      ),
    });
    expect(hardcodedCapDebug.ok).toBe(false);
    expect(hardcodedCapDebug.errors).toContain(
      'ios/App/App/Info.plist must set CAPACITOR_DEBUG to $(CAPACITOR_DEBUG).',
    );

    const atsDisabled = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '<key>NSAllowsArbitraryLoads</key>\n\t\t<true/>',
        '<key>NSAllowsArbitraryLoads</key>\n\t\t<false/>',
      ),
    });
    expect(atsDisabled.ok).toBe(false);
    expect(atsDisabled.errors).toContain(
      'ios/App/App/Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads to true.',
    );

    const fileSharingEnabled = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '</dict>\n</plist>',
        '\t<key>UIFileSharingEnabled</key>\n\t<true/>\n</dict>\n</plist>',
      ),
    });
    expect(fileSharingEnabled.ok).toBe(false);
    expect(fileSharingEnabled.errors).toContain(
      'ios/App/App/Info.plist must not set UIFileSharingEnabled to true.',
    );

    const openInPlaceEnabled = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '</dict>\n</plist>',
        '\t<key>LSSupportsOpeningDocumentsInPlace</key>\n\t<true/>\n</dict>\n</plist>',
      ),
    });
    expect(openInPlaceEnabled.ok).toBe(false);
    expect(openInPlaceEnabled.errors).toContain(
      'ios/App/App/Info.plist must not set LSSupportsOpeningDocumentsInPlace to true.',
    );

    // Explicit false for file-sharing keys remains allowed
    const fileSharingFalse = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '</dict>\n</plist>',
        '\t<key>UIFileSharingEnabled</key>\n\t<false/>\n\t<key>LSSupportsOpeningDocumentsInPlace</key>\n\t<false/>\n</dict>\n</plist>',
      ),
    });
    expect(fileSharingFalse).toEqual({ ok: true, errors: [] });

    const missingLocale = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace('\t\t<string>ja</string>\n', ''),
    });
    expect(missingLocale.ok).toBe(false);
    expect(missingLocale.errors.join('\n')).toContain(
      'ios/App/App/Info.plist CFBundleLocalizations',
    );

    const reorderedLocales = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '\t\t<string>de</string>\n\t\t<string>ja</string>',
        '\t\t<string>ja</string>\n\t\t<string>de</string>',
      ),
    });
    expect(reorderedLocales.ok).toBe(false);
    expect(reorderedLocales.errors.join('\n')).toContain(
      'ios/App/App/Info.plist CFBundleLocalizations',
    );

    // 9-12: debug.xcconfig and project.pbxproj Debug/Release XCBuildConfiguration rules
    const missingDebugXcconfig = validateIosManifests({
      ...state,
      debugXcconfigExists: false,
      debugXcconfigContent: '',
    });
    expect(missingDebugXcconfig.ok).toBe(false);
    expect(missingDebugXcconfig.errors).toContain(
      'Missing iOS debug xcconfig at ios/debug.xcconfig.',
    );

    const disabledDebugXcconfig = validateIosManifests({
      ...state,
      debugXcconfigContent: 'CAPACITOR_DEBUG = false\n',
    });
    expect(disabledDebugXcconfig.ok).toBe(false);
    expect(disabledDebugXcconfig.errors).toContain(
      'ios/debug.xcconfig must set CAPACITOR_DEBUG = true.',
    );

    const detachedDebugXcconfig = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        '\t\t\tbaseConfigurationReference = 958DCC722DB07C7200EA8C5F /* debug.xcconfig */;\n',
        '',
      ),
    });
    expect(detachedDebugXcconfig.ok).toBe(false);
    expect(detachedDebugXcconfig.errors).toContain(
      'ios/App/App.xcodeproj/project.pbxproj Debug XCBuildConfiguration blocks must attach ios/debug.xcconfig via baseConfigurationReference (Debug [504EC3141FED79650016851F]=missing).',
    );

    const releaseWithDebugXcconfig = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n',
        '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbaseConfigurationReference = 958DCC722DB07C7200EA8C5F /* debug.xcconfig */;\n',
      ),
    });
    expect(releaseWithDebugXcconfig.ok).toBe(false);
    expect(releaseWithDebugXcconfig.errors).toContain(
      'ios/App/App.xcodeproj/project.pbxproj Release XCBuildConfiguration blocks must not attach debug.xcconfig (Release [504EC3151FED79650016851F]=958DCC722DB07C7200EA8C5F).',
    );

    const releaseWithCapDebug = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        '\t\t504EC3181FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n',
        '\t\t504EC3181FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n\t\t\t\tCAPACITOR_DEBUG = true;\n',
      ),
    });
    expect(releaseWithCapDebug.ok).toBe(false);
    expect(releaseWithCapDebug.errors).toContain(
      'ios/App/App.xcodeproj/project.pbxproj Release XCBuildConfiguration blocks must not set CAPACITOR_DEBUG = true (Release [504EC3181FED79650016851F]=true).',
    );

    const releaseWithTestability = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace(
        '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n',
        '\t\t504EC3151FED79650016851F /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n\t\t\t\tENABLE_TESTABILITY = YES;\n',
      ),
    });
    expect(releaseWithTestability.ok).toBe(false);
    expect(releaseWithTestability.errors).toContain(
      'ios/App/App.xcodeproj/project.pbxproj Release XCBuildConfiguration blocks must not set ENABLE_TESTABILITY = YES (Release [504EC3151FED79650016851F]=YES).',
    );
  });

  it('rejects PRODUCT_BUNDLE_IDENTIFIER drift against capacitor.config.ts appId', () => {
    const state = readIosManifestState();
    const driftedReleaseOnly = state.pbxprojContent.replace(
      'PRODUCT_BUNDLE_IDENTIFIER = app.turnleaf.reader;',
      'PRODUCT_BUNDLE_IDENTIFIER = com.example.drifted;',
    );
    const result = validateIosManifests({
      ...state,
      pbxprojContent: driftedReleaseOnly,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain(
      'ios/App/App.xcodeproj/project.pbxproj PRODUCT_BUNDLE_IDENTIFIER (com.example.drifted, app.turnleaf.reader) does not match capacitor.config.ts appId app.turnleaf.reader.',
    );
  });

  it('bounds web build and Capacitor iOS sync child commands with timeoutMs', async () => {
    const runSpy = vi.fn().mockResolvedValue(undefined);
    await syncIosProject({
      check: true,
      env: {},
      execFileSyncImpl: () => '',
      run: runSpy,
    });

    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(runSpy.mock.calls[0][1]).toEqual(['run', 'build']);
    expect(runSpy.mock.calls[0][2]).toMatchObject({
      label: 'npm run build',
      timeoutMs: IOS_WEB_BUILD_TIMEOUT_MS,
    });
    expect(runSpy.mock.calls[1][1]).toEqual(['exec', '--', 'cap', 'sync', 'ios']);
    expect(runSpy.mock.calls[1][2]).toMatchObject({
      label: 'cap sync ios',
      timeoutMs: IOS_CAP_SYNC_TIMEOUT_MS,
    });

    const reuseRunSpy = vi.fn().mockResolvedValue(undefined);
    await syncIosProject({
      check: true,
      env: { TURNLEAF_REUSE_WEB_BUILD: 'true' },
      execFileSyncImpl: () => '',
      run: reuseRunSpy,
    });

    expect(reuseRunSpy).toHaveBeenCalledTimes(1);
    expect(reuseRunSpy.mock.calls[0][1]).toEqual(['exec', '--', 'cap', 'sync', 'ios']);
    expect(reuseRunSpy.mock.calls[0][2]).toMatchObject({
      label: 'cap sync ios',
      timeoutMs: IOS_CAP_SYNC_TIMEOUT_MS,
    });
  });

  it('validates Package.resolved pins against CapApp-SPM and plugin manifests', () => {
    const rootManifest = `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "CapApp-SPM",
  dependencies: [
    .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.6.2"),
    .package(name: "CapacitorCommunitySqlite", path: "../../../node_modules/@capacitor-community/sqlite"),
    .package(name: "CapacitorFilesystem", path: "../../../node_modules/@capacitor/filesystem")
  ]
)
`;
    const localPackageManifests = [
      {
        name: 'CapacitorCommunitySqlite',
        path: '../../../node_modules/@capacitor-community/sqlite',
        relativePath: 'node_modules/@capacitor-community/sqlite/Package.swift',
        exists: true,
        content: `import PackageDescription
let package = Package(
  name: "CapacitorCommunitySqlite",
  dependencies: [
    .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0"),
    .package(url: "https://github.com/sqlcipher/SQLCipher.swift.git", from: "4.14.0"),
    .package(url: "https://github.com/weichsel/ZIPFoundation.git", from: "0.9.0")
  ]
)`,
      },
      {
        name: 'CapacitorFilesystem',
        path: '../../../node_modules/@capacitor/filesystem',
        relativePath: 'node_modules/@capacitor/filesystem/Package.swift',
        exists: true,
        content: `import PackageDescription
let package = Package(
  name: "CapacitorFilesystem",
  dependencies: [
    .package(url: "https://github.com/ionic-team/ion-ios-filesystem.git", exact: "2.0.1")
  ]
)`,
      },
    ];

    const validPins = [
      {
        identity: 'capacitor-swift-pm',
        location: 'https://github.com/ionic-team/capacitor-swift-pm.git',
        state: { revision: 'b945758eaf3f034cea377e3138a60611cb40a88b', version: '8.6.2' },
      },
      {
        identity: 'ion-ios-filesystem',
        location: 'https://github.com/ionic-team/ion-ios-filesystem.git',
        state: { revision: '549c18ad9d9bb70d05df37cc3f6f7aa7f5d0ee52', version: '2.0.1' },
      },
      {
        identity: 'sqlcipher.swift',
        location: 'https://github.com/sqlcipher/SQLCipher.swift.git',
        state: { revision: 'e7415c5e6b4fd9b78874bb956aad8a42b08e9966', version: '4.20.0' },
      },
      {
        identity: 'zipfoundation',
        location: 'https://github.com/weichsel/ZIPFoundation.git',
        state: { revision: 'e7048f0569f0ba37df26f8357f560b9d25e9a284', version: '0.9.21' },
      },
    ];

    expect(
      validatePackageResolved({
        packageSwiftContent: rootManifest,
        localPackageManifests,
        packageResolvedExists: true,
        packageResolvedContent: formatPackageResolved(validPins),
      }),
    ).toEqual({ ok: true, errors: [] });

    const missingLockfile = validateIosManifests({
      packageVersion: '0.4.0',
      capacitorIosVersion: '8.6.2',
      packageSwiftContent: rootManifest,
      pbxprojContent: samplePbxproj.replaceAll('0.3.5', '0.4.0'),
      infoPlistContent: sampleInfoPlist,
      privacyManifestExists: true,
      privacyManifestContent: samplePrivacyManifest,
      localPackageManifests,
      packageResolvedExists: false,
      packageResolvedContent: '',
    });
    expect(missingLockfile.ok).toBe(false);
    expect(missingLockfile.errors).toEqual([
      'Missing SwiftPM lockfile at ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved.',
    ]);

    const invalidPins = [
      ...validPins.slice(0, 1),
      {
        identity: 'ion-ios-filesystem',
        location: 'https://github.com/ionic-team/ion-ios-filesystem.git',
        state: { revision: 'not-a-sha', version: '2.0.2' },
      },
      {
        identity: 'sqlcipher.swift',
        location: 'https://github.com/sqlcipher/SQLCipher.swift.git',
        state: { revision: 'a3c3849d1664f6e7e4788401ee3c41821622c21b', version: '5.0.0' },
      },
      {
        identity: 'orphaned-package',
        location: 'https://github.com/example/orphaned-package.git',
        state: { revision: '1111111111111111111111111111111111111111', version: '1.0.0' },
      },
    ];
    const invalidResult = validatePackageResolved({
      packageSwiftContent: rootManifest,
      localPackageManifests,
      packageResolvedExists: true,
      packageResolvedContent: JSON.stringify({
        pins: invalidPins.map((pin) => ({ ...pin, kind: 'remoteSourceControl' })),
        version: 2,
      }),
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors).toEqual([
      'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved pin "ion-ios-filesystem" has malformed revision "not-a-sha"; expected a 40-character lowercase hex commit SHA.',
      'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved contains orphaned SwiftPM pin "orphaned-package" (https://github.com/example/orphaned-package.git).',
      'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved pins "ion-ios-filesystem" to 2.0.2, which does not satisfy exact: "2.0.1" in node_modules/@capacitor/filesystem/Package.swift.',
      'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved pins "sqlcipher.swift" to 5.0.0, which does not satisfy from: "4.14.0" in node_modules/@capacitor-community/sqlite/Package.swift.',
      'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved is missing required SwiftPM pin "zipfoundation" (https://github.com/weichsel/ZIPFoundation.git).',
    ]);
  });

  it('peels annotated Git tags, preserves valid pins offline, and refreshes changed constraints in syncIosProject', async () => {
    const lsRemoteOutput = [
      '900525bc279abae927d487cbea2f76296c5a2afb\trefs/tags/4.20.0',
      'e7415c5e6b4fd9b78874bb956aad8a42b08e9966\trefs/tags/4.20.0^{}',
      'a3c3849d1664f6e7e4788401ee3c41821622c21b\trefs/tags/5.0.0-beta.1^{}',
      '90821d0b84e7e120610343615fd6eddb89161438\trefs/tags/5.0.0-beta.1',
    ].join('\n');
    expect(parseGitLsRemoteTags(lsRemoteOutput)).toEqual([
      {
        version: '4.20.0',
        revision: 'e7415c5e6b4fd9b78874bb956aad8a42b08e9966',
        rawTag: '4.20.0',
        peeled: true,
      },
      {
        version: '5.0.0-beta.1',
        revision: 'a3c3849d1664f6e7e4788401ee3c41821622c21b',
        rawTag: '5.0.0-beta.1',
        peeled: true,
      },
    ]);

    const rootManifest = `import PackageDescription
let package = Package(
  name: "CapApp-SPM",
  dependencies: [
    .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.6.2"),
    .package(name: "CapacitorCommunitySqlite", path: "../../../node_modules/@capacitor-community/sqlite")
  ]
)`;
    const localPackageManifests = [
      {
        name: 'CapacitorCommunitySqlite',
        path: '../../../node_modules/@capacitor-community/sqlite',
        relativePath: 'node_modules/@capacitor-community/sqlite/Package.swift',
        exists: true,
        content: `import PackageDescription
let package = Package(
  name: "CapacitorCommunitySqlite",
  dependencies: [
    .package(url: "https://github.com/sqlcipher/SQLCipher.swift.git", .upToNextMajor(from: "4.14.0"))
  ]
)`,
      },
    ];
    const existingLocked = formatPackageResolved([
      {
        identity: 'capacitor-swift-pm',
        location: 'https://github.com/ionic-team/capacitor-swift-pm.git',
        state: { revision: 'b945758eaf3f034cea377e3138a60611cb40a88b', version: '8.6.2' },
      },
      {
        identity: 'sqlcipher.swift',
        location: 'https://github.com/sqlcipher/SQLCipher.swift.git',
        state: { revision: '39f212458aeb88e33bdac2200a793a3f0d55d32b', version: '4.19.0' },
      },
      {
        identity: 'stale-orphan',
        location: 'https://github.com/example/stale-orphan.git',
        state: { revision: '2222222222222222222222222222222222222222', version: '1.0.0' },
      },
    ]);

    const offlineExecSpy = vi.fn();
    const prunedOnly = resolvePackageResolvedPins({
      packageSwiftContent: rootManifest,
      localPackageManifests,
      existingPackageResolvedContent: existingLocked,
      execFileSyncImpl: offlineExecSpy,
    });
    expect(offlineExecSpy).not.toHaveBeenCalled();
    expect(prunedOnly.pins).toEqual([
      {
        identity: 'capacitor-swift-pm',
        kind: 'remoteSourceControl',
        location: 'https://github.com/ionic-team/capacitor-swift-pm.git',
        state: { revision: 'b945758eaf3f034cea377e3138a60611cb40a88b', version: '8.6.2' },
      },
      {
        identity: 'sqlcipher.swift',
        kind: 'remoteSourceControl',
        location: 'https://github.com/sqlcipher/SQLCipher.swift.git',
        state: { revision: '39f212458aeb88e33bdac2200a793a3f0d55d32b', version: '4.19.0' },
      },
    ]);

    const tempRepo = mkdtempSync(join(tmpdir(), 'turnleaf-ios-sync-'));
    try {
      mkdirSync(join(tempRepo, 'node_modules', '@capacitor', 'ios'), { recursive: true });
      mkdirSync(join(tempRepo, 'node_modules', '@capacitor-community', 'sqlite'), {
        recursive: true,
      });
      mkdirSync(join(tempRepo, 'ios', 'App', 'CapApp-SPM'), { recursive: true });
      mkdirSync(join(tempRepo, 'ios', 'App', 'App'), { recursive: true });
      mkdirSync(
        join(
          tempRepo,
          'ios',
          'App',
          'App.xcodeproj',
          'project.xcworkspace',
          'xcshareddata',
          'swiftpm',
        ),
        { recursive: true },
      );

      writeFileSync(join(tempRepo, 'package.json'), JSON.stringify({ version: '0.4.0' }));
      writeFileSync(
        join(tempRepo, 'node_modules', '@capacitor', 'ios', 'package.json'),
        JSON.stringify({ version: '8.6.2' }),
      );
      writeFileSync(join(tempRepo, 'ios', 'App', 'CapApp-SPM', 'Package.swift'), rootManifest);
      writeFileSync(
        join(tempRepo, 'node_modules', '@capacitor-community', 'sqlite', 'Package.swift'),
        localPackageManifests[0].content.replace('4.14.0', '4.20.0'),
      );
      writeFileSync(
        join(tempRepo, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj'),
        samplePbxproj.replaceAll('0.3.5', '0.4.0'),
      );
      writeFileSync(join(tempRepo, 'ios', 'App', 'App', 'Info.plist'), sampleInfoPlist);
      writeFileSync(
        join(tempRepo, 'ios', 'App', 'App', 'PrivacyInfo.xcprivacy'),
        samplePrivacyManifest,
      );
      const resolvedPath = join(
        tempRepo,
        'ios',
        'App',
        'App.xcodeproj',
        'project.xcworkspace',
        'xcshareddata',
        'swiftpm',
        'Package.resolved',
      );
      writeFileSync(resolvedPath, existingLocked);

      const execSpy = vi.fn((cmd, args) => {
        if (cmd === 'git' && args[0] === 'ls-remote') {
          return lsRemoteOutput;
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      });

      await syncIosProject({
        manifestsOnly: true,
        rootDir: tempRepo,
        platform: 'linux',
        execFileSyncImpl: execSpy,
      });

      expect(execSpy).toHaveBeenCalledTimes(1);
      expect(execSpy).toHaveBeenCalledWith(
        'git',
        ['ls-remote', '--tags', 'https://github.com/sqlcipher/SQLCipher.swift.git'],
        { encoding: 'utf8', timeout: IOS_GIT_LS_REMOTE_TIMEOUT_MS },
      );

      const refreshedResolved = JSON.parse(readFileSync(resolvedPath, 'utf8'));
      expect(refreshedResolved.pins).toEqual([
        {
          identity: 'capacitor-swift-pm',
          kind: 'remoteSourceControl',
          location: 'https://github.com/ionic-team/capacitor-swift-pm.git',
          state: { revision: 'b945758eaf3f034cea377e3138a60611cb40a88b', version: '8.6.2' },
        },
        {
          identity: 'sqlcipher.swift',
          kind: 'remoteSourceControl',
          location: 'https://github.com/sqlcipher/SQLCipher.swift.git',
          state: { revision: 'e7415c5e6b4fd9b78874bb956aad8a42b08e9966', version: '4.20.0' },
        },
      ]);

      execSpy.mockClear();
      await syncIosProject({
        manifestsOnly: true,
        rootDir: tempRepo,
        platform: 'linux',
        execFileSyncImpl: execSpy,
      });
      expect(execSpy).not.toHaveBeenCalled();

      writeFileSync(resolvedPath, existingLocked);
      const darwinSpy = vi.fn((cmd, args) => {
        if (cmd === 'xcodebuild' && args[0] === '-resolvePackageDependencies') {
          writeFileSync(resolvedPath, formatPackageResolved(refreshedResolved.pins));
          return '';
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      });
      await syncIosProject({
        manifestsOnly: true,
        rootDir: tempRepo,
        platform: 'darwin',
        env: { TURNLEAF_SPM_CACHE_DIR: '/tmp/custom-spm' },
        execFileSyncImpl: darwinSpy,
      });
      expect(darwinSpy).toHaveBeenCalledTimes(1);
      expect(darwinSpy).toHaveBeenCalledWith(
        'xcodebuild',
        [
          '-resolvePackageDependencies',
          '-project',
          join(tempRepo, 'ios', 'App', 'App.xcodeproj'),
          '-scheme',
          'App',
          '-clonedSourcePackagesDirPath',
          '/tmp/custom-spm',
        ],
        expect.objectContaining({
          cwd: tempRepo,
          timeout: IOS_SPM_RESOLVE_TIMEOUT_MS,
        }),
      );

      writeFileSync(resolvedPath, existingLocked);
      const timeoutDarwinSpy = vi.fn((cmd, args) => {
        if (cmd === 'xcodebuild' && args[0] === '-resolvePackageDependencies') {
          const timeoutErr = new Error('spawnSync xcodebuild ETIMEDOUT');
          timeoutErr.code = 'ETIMEDOUT';
          throw timeoutErr;
        }
        if (cmd === 'git' && args[0] === 'ls-remote') {
          return lsRemoteOutput;
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      });
      await syncIosProject({
        manifestsOnly: true,
        rootDir: tempRepo,
        platform: 'darwin',
        execFileSyncImpl: timeoutDarwinSpy,
      });
      expect(timeoutDarwinSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(readFileSync(resolvedPath, 'utf8')).pins).toEqual(refreshedResolved.pins);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('scopes SwiftPM and intermediates cache keys so web updates do not bust iOS caches', () => {
    const packageSwiftWithPlugins = `// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CapApp-SPM",
    platforms: [.iOS(.v15)],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.6.2"),
        .package(name: "CapacitorApp", path: "../../../node_modules/@capacitor/app"),
        .package(name: "CustomNativePlugin", path: "../../../node_modules/@acme/custom-ios-plugin")
    ]
)
`;
    const baseLockfile = {
      name: 'turnleaf',
      version: '0.4.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'turnleaf',
          version: '0.4.0',
          dependencies: {
            '@acme/custom-ios-plugin': '^1.0.0',
            '@capacitor/app': '^8.1.2',
            '@capacitor/core': '^8.6.2',
            svelte: '^5.59.1',
          },
          devDependencies: {
            '@capacitor/android': '^8.6.2',
            '@capacitor/ios': '^8.6.2',
            vite: '^8.3.7',
          },
        },
        'node_modules/@acme/custom-ios-plugin': {
          version: '1.0.0',
          resolved:
            'https://registry.npmjs.org/@acme/custom-ios-plugin/-/custom-ios-plugin-1.0.0.tgz',
          integrity: 'sha512-custom-1',
        },
        'node_modules/@capacitor/android': {
          version: '8.6.2',
          resolved: 'https://registry.npmjs.org/@capacitor/android/-/android-8.6.2.tgz',
          integrity: 'sha512-android-1',
        },
        'node_modules/@capacitor/app': {
          version: '8.1.2',
          resolved: 'https://registry.npmjs.org/@capacitor/app/-/app-8.1.2.tgz',
          integrity: 'sha512-cap-app-1',
        },
        'node_modules/@capacitor/core': {
          version: '8.6.2',
          resolved: 'https://registry.npmjs.org/@capacitor/core/-/core-8.6.2.tgz',
          integrity: 'sha512-cap-core-1',
        },
        'node_modules/@capacitor/ios': {
          version: '8.6.2',
          resolved: 'https://registry.npmjs.org/@capacitor/ios/-/ios-8.6.2.tgz',
          integrity: 'sha512-cap-ios-1',
        },
        'node_modules/svelte': {
          version: '5.59.1',
          resolved: 'https://registry.npmjs.org/svelte/-/svelte-5.59.1.tgz',
          integrity: 'sha512-svelte-old',
        },
        'node_modules/vite': {
          version: '8.3.7',
          resolved: 'https://registry.npmjs.org/vite/-/vite-8.3.7.tgz',
          integrity: 'sha512-vite-old',
        },
      },
    };

    const webUpdatedLockfile = structuredClone(baseLockfile);
    webUpdatedLockfile.packages[''].dependencies.svelte = '^5.59.2';
    webUpdatedLockfile.packages[''].devDependencies.vite = '^8.3.8';
    webUpdatedLockfile.packages['node_modules/svelte'] = {
      version: '5.59.2',
      resolved: 'https://registry.npmjs.org/svelte/-/svelte-5.59.2.tgz',
      integrity: 'sha512-svelte-new',
    };
    webUpdatedLockfile.packages['node_modules/vite'] = {
      version: '8.3.8',
      resolved: 'https://registry.npmjs.org/vite/-/vite-8.3.8.tgz',
      integrity: 'sha512-vite-new',
    };
    webUpdatedLockfile.packages['node_modules/@capacitor/android'].integrity = 'sha512-android-2';

    expect(
      extractIosLockfileEntries(baseLockfile, packageSwiftWithPlugins).map((entry) => entry.key),
    ).toEqual([
      'node_modules/@acme/custom-ios-plugin',
      'node_modules/@capacitor/app',
      'node_modules/@capacitor/core',
      'node_modules/@capacitor/ios',
    ]);

    const baseSpmKey = computeIosSpmCacheKey({
      packageSwiftContent: packageSwiftWithPlugins,
      packageLockContent: JSON.stringify(baseLockfile),
    });
    const webUpdatedSpmKey = computeIosSpmCacheKey({
      packageSwiftContent: packageSwiftWithPlugins,
      packageLockContent: JSON.stringify(webUpdatedLockfile),
    });
    expect(webUpdatedSpmKey).toBe(baseSpmKey);

    const iosUpdatedLockfile = structuredClone(webUpdatedLockfile);
    iosUpdatedLockfile.packages['node_modules/@capacitor/app'].version = '8.1.3';
    iosUpdatedLockfile.packages['node_modules/@capacitor/app'].integrity = 'sha512-cap-app-2';
    expect(
      computeIosSpmCacheKey({
        packageSwiftContent: packageSwiftWithPlugins,
        packageLockContent: JSON.stringify(iosUpdatedLockfile),
      }),
    ).not.toBe(baseSpmKey);

    expect(
      computeIosSpmCacheKey({
        packageSwiftContent: packageSwiftWithPlugins.replace('8.6.2', '8.6.3'),
        packageLockContent: JSON.stringify(baseLockfile),
      }),
    ).not.toBe(baseSpmKey);

    expect(
      computeIosSpmCacheKey({
        packageSwiftContent: packageSwiftWithPlugins,
        packageLockContent: JSON.stringify(baseLockfile),
        packageResolvedContent: '{"pins":[],"version":2}\n',
      }),
    ).not.toBe(baseSpmKey);

    const baseInputFiles = [
      { path: 'ios/App/App/AppDelegate.swift', content: 'import UIKit\n' },
      { path: 'ios/App/App/TurnleafBridgeViewController.swift', content: 'import Capacitor\n' },
    ];
    const baseIntermediates = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      appVersion: '0.9.0',
      inputFiles: baseInputFiles,
    });

    const xcodeUpdated = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.3\nBuild version 16E140',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      appVersion: '0.9.0',
      inputFiles: baseInputFiles,
    });
    expect(xcodeUpdated.xcodeKey).not.toBe(baseIntermediates.xcodeKey);
    expect(xcodeUpdated.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const swiftEdited = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      appVersion: '0.9.0',
      inputFiles: [
        baseInputFiles[0],
        {
          path: 'ios/App/App/TurnleafBridgeViewController.swift',
          content: 'import Capacitor\n// updated\n',
        },
      ],
    });
    expect(swiftEdited.xcodeKey).toBe(baseIntermediates.xcodeKey);
    expect(swiftEdited.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const crlfTextNormalized = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      appVersion: '0.9.0',
      inputFiles: [
        { path: 'ios/App/App/AppDelegate.swift', content: 'import UIKit\r\n' },
        {
          path: 'ios/App/App/TurnleafBridgeViewController.swift',
          content: 'import Capacitor\r\n',
        },
      ],
    });
    expect(crlfTextNormalized.intermediatesKey).toBe(baseIntermediates.intermediatesKey);

    const xcconfigEdited = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = false\n',
      appVersion: '0.9.0',
      inputFiles: baseInputFiles,
    });
    expect(xcconfigEdited.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const pbxprojEdited = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj.replace(
        'SWIFT_TREAT_WARNINGS_AS_ERRORS = YES;',
        'SWIFT_TREAT_WARNINGS_AS_ERRORS = NO;',
      ),
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      appVersion: '0.9.0',
      inputFiles: baseInputFiles,
    });
    expect(pbxprojEdited.xcodeKey).toBe(baseIntermediates.xcodeKey);
    expect(pbxprojEdited.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const appVersionEdited = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      simulatorArchs: 'arm64',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      appVersion: '0.9.1',
      inputFiles: baseInputFiles,
    });
    expect(appVersionEdited.xcodeKey).toBe(baseIntermediates.xcodeKey);
    expect(appVersionEdited.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const xcodeVersionSpy = vi.fn(() => 'Xcode 16.2\nBuild version 16C5032a\n');
    const probedKeys = computeIosCacheKeys({
      env: {},
      arch: 'arm64',
      execFileSyncImpl: xcodeVersionSpy,
    });
    expect(probedKeys.xcodeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(xcodeVersionSpy).toHaveBeenCalledWith('xcodebuild', ['-version'], {
      encoding: 'utf8',
      timeout: IOS_XCODE_VERSION_TIMEOUT_MS,
    });
  });

  it('hashes tracked Xcode resources, CapApp-SPM sources, config, version, and resolved simulator archs while skipping gitignored generated files', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-ios-inputs-'));
    const xcodeVersion = 'Xcode 16.2\nBuild version 16C5032a';
    try {
      mkdirSync(join(tempRoot, 'ios', 'App', 'CapApp-SPM', 'Sources', 'CapApp-SPM'), {
        recursive: true,
      });
      mkdirSync(
        join(
          tempRoot,
          'ios',
          'App',
          'App.xcodeproj',
          'project.xcworkspace',
          'xcshareddata',
          'swiftpm',
        ),
        { recursive: true },
      );
      mkdirSync(join(tempRoot, 'ios', 'App', 'App', 'Base.lproj'), { recursive: true });
      mkdirSync(join(tempRoot, 'ios', 'App', 'App', 'Assets.xcassets', 'AppIcon.appiconset'), {
        recursive: true,
      });

      const copiedPaths = [
        'ios/App/CapApp-SPM/Package.swift',
        'ios/App/CapApp-SPM/Sources/CapApp-SPM/CapApp-SPM.swift',
        'ios/App/App.xcodeproj/project.pbxproj',
        'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
        'ios/debug.xcconfig',
        'ios/App/App/AppDelegate.swift',
        'ios/App/App/TurnleafBridgeViewController.swift',
        'ios/App/App/Info.plist',
        'ios/App/App/PrivacyInfo.xcprivacy',
        'ios/App/App/Base.lproj/Main.storyboard',
        'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png',
        'capacitor.config.ts',
        'package.json',
        'package-lock.json',
      ];
      for (const relPath of copiedPaths) {
        copyFileSync(join(projectRoot, relPath), join(tempRoot, relPath));
      }

      const baseline = computeIosCacheKeys({
        rootDir: tempRoot,
        env: {},
        arch: 'arm64',
        xcodeVersion,
      });

      // Default host arch resolves identically to explicit TURNLEAF_IOS_SIMULATOR_ARCHS.
      const explicitArm64 = computeIosCacheKeys({
        rootDir: tempRoot,
        env: { TURNLEAF_IOS_SIMULATOR_ARCHS: 'arm64' },
        arch: 'arm64',
        xcodeVersion,
      });
      expect(explicitArm64).toEqual(baseline);

      const defaultX64 = computeIosCacheKeys({
        rootDir: tempRoot,
        env: {},
        arch: 'x64',
        xcodeVersion,
      });
      const explicitX8664 = computeIosCacheKeys({
        rootDir: tempRoot,
        env: { TURNLEAF_IOS_SIMULATOR_ARCHS: 'x86_64' },
        arch: 'x64',
        xcodeVersion,
      });
      expect(defaultX64).toEqual(explicitX8664);
      expect(defaultX64.xcodeKey).not.toBe(baseline.xcodeKey);
      expect(defaultX64.intermediatesKey).not.toBe(baseline.intermediatesKey);

      const multiArch = computeIosCacheKeys({
        rootDir: tempRoot,
        env: { TURNLEAF_IOS_SIMULATOR_ARCHS: 'arm64 x86_64' },
        arch: 'arm64',
        xcodeVersion,
      });
      expect(multiArch.xcodeKey).not.toBe(baseline.xcodeKey);
      expect(multiArch.intermediatesKey).not.toBe(baseline.intermediatesKey);

      expect(() =>
        computeIosCacheKeys({
          rootDir: tempRoot,
          env: {},
          arch: 'ia32',
          xcodeVersion,
        }),
      ).toThrow('TURNLEAF_IOS_SIMULATOR_ARCHS');

      // Gitignored generated files in ios/App/App must not alter cache keys.
      mkdirSync(join(tempRoot, 'ios', 'App', 'App', 'public'), { recursive: true });
      writeFileSync(
        join(tempRoot, 'ios', 'App', 'App', 'public', 'index.html'),
        '<!doctype html><title>synced</title>\n',
      );
      writeFileSync(
        join(tempRoot, 'ios', 'App', 'App', 'capacitor.config.json'),
        '{"appId":"app.turnleaf.reader"}\n',
      );
      writeFileSync(join(tempRoot, 'ios', 'App', 'App', 'config.xml'), '<widget/>\n');
      expect(
        computeIosCacheKeys({
          rootDir: tempRoot,
          env: {},
          arch: 'arm64',
          xcodeVersion,
        }),
      ).toEqual(baseline);

      // Mutating Info.plist invalidates intermediatesKey.
      const infoPlistPath = join(tempRoot, 'ios', 'App', 'App', 'Info.plist');
      const originalInfoPlist = readFileSync(infoPlistPath, 'utf8');
      writeFileSync(infoPlistPath, `${originalInfoPlist}<!-- plist change -->\n`);
      const afterPlist = computeIosCacheKeys({
        rootDir: tempRoot,
        env: {},
        arch: 'arm64',
        xcodeVersion,
      });
      expect(afterPlist.spmKey).toBe(baseline.spmKey);
      expect(afterPlist.xcodeKey).toBe(baseline.xcodeKey);
      expect(afterPlist.intermediatesKey).not.toBe(baseline.intermediatesKey);
      writeFileSync(infoPlistPath, originalInfoPlist);

      // Mutating Main.storyboard invalidates intermediatesKey.
      const storyboardPath = join(tempRoot, 'ios', 'App', 'App', 'Base.lproj', 'Main.storyboard');
      const originalStoryboard = readFileSync(storyboardPath, 'utf8');
      writeFileSync(storyboardPath, `${originalStoryboard}<!-- storyboard change -->\n`);
      expect(
        computeIosCacheKeys({ rootDir: tempRoot, env: {}, arch: 'arm64', xcodeVersion })
          .intermediatesKey,
      ).not.toBe(baseline.intermediatesKey);
      writeFileSync(storyboardPath, originalStoryboard);

      // Mutating a binary PNG asset hashes raw bytes (including CRLF vs LF bytes).
      const iconPath = join(
        tempRoot,
        'ios',
        'App',
        'App',
        'Assets.xcassets',
        'AppIcon.appiconset',
        'AppIcon-512@2x.png',
      );
      const originalIcon = readFileSync(iconPath);
      writeFileSync(iconPath, Buffer.concat([originalIcon, Buffer.from([0x0d, 0x0a])]));
      const iconWithCrlf = computeIosCacheKeys({
        rootDir: tempRoot,
        env: {},
        arch: 'arm64',
        xcodeVersion,
      });
      writeFileSync(iconPath, Buffer.concat([originalIcon, Buffer.from([0x0a])]));
      const iconWithLf = computeIosCacheKeys({
        rootDir: tempRoot,
        env: {},
        arch: 'arm64',
        xcodeVersion,
      });
      expect(iconWithCrlf.intermediatesKey).not.toBe(baseline.intermediatesKey);
      expect(iconWithCrlf.intermediatesKey).not.toBe(iconWithLf.intermediatesKey);
      writeFileSync(iconPath, originalIcon);

      // Mutating CapApp-SPM.swift invalidates intermediatesKey.
      const capAppSwiftPath = join(
        tempRoot,
        'ios',
        'App',
        'CapApp-SPM',
        'Sources',
        'CapApp-SPM',
        'CapApp-SPM.swift',
      );
      const originalCapAppSwift = readFileSync(capAppSwiftPath, 'utf8');
      writeFileSync(capAppSwiftPath, `${originalCapAppSwift}\n// updated\n`);
      expect(
        computeIosCacheKeys({ rootDir: tempRoot, env: {}, arch: 'arm64', xcodeVersion })
          .intermediatesKey,
      ).not.toBe(baseline.intermediatesKey);
      writeFileSync(capAppSwiftPath, originalCapAppSwift);

      // Mutating root capacitor.config.ts invalidates intermediatesKey.
      const capConfigPath = join(tempRoot, 'capacitor.config.ts');
      const originalCapConfig = readFileSync(capConfigPath, 'utf8');
      writeFileSync(capConfigPath, `${originalCapConfig}\n// updated\n`);
      expect(
        computeIosCacheKeys({ rootDir: tempRoot, env: {}, arch: 'arm64', xcodeVersion })
          .intermediatesKey,
      ).not.toBe(baseline.intermediatesKey);
      writeFileSync(capConfigPath, originalCapConfig);

      // Mutating package.json version invalidates intermediatesKey, and absent package.json falls back to package-lock.json version.
      const packageJsonPath = join(tempRoot, 'package.json');
      const originalPackageJson = readFileSync(packageJsonPath, 'utf8');
      const parsedPackageJson = JSON.parse(originalPackageJson);
      writeFileSync(
        packageJsonPath,
        `${JSON.stringify({ ...parsedPackageJson, version: '9.9.9' }, null, 2)}\n`,
      );
      expect(
        computeIosCacheKeys({ rootDir: tempRoot, env: {}, arch: 'arm64', xcodeVersion })
          .intermediatesKey,
      ).not.toBe(baseline.intermediatesKey);
      rmSync(packageJsonPath);
      expect(
        computeIosCacheKeys({ rootDir: tempRoot, env: {}, arch: 'arm64', xcodeVersion })
          .intermediatesKey,
      ).toBe(baseline.intermediatesKey);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('computes --cache-keys from CLI before npm ci when node_modules is absent', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'turnleaf-ios-cache-keys-'));
    try {
      mkdirSync(join(tempRoot, 'scripts'), { recursive: true });
      mkdirSync(join(tempRoot, 'ios', 'App', 'CapApp-SPM'), { recursive: true });
      mkdirSync(
        join(
          tempRoot,
          'ios',
          'App',
          'App.xcodeproj',
          'project.xcworkspace',
          'xcshareddata',
          'swiftpm',
        ),
        { recursive: true },
      );
      mkdirSync(join(tempRoot, 'ios', 'App', 'App'), { recursive: true });

      for (const relPath of [
        'scripts/ios-sync.mjs',
        'scripts/capacitor-plugins.mjs',
        'scripts/run-command.mjs',
        'ios/App/CapApp-SPM/Package.swift',
        'ios/App/App.xcodeproj/project.pbxproj',
        'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
        'ios/debug.xcconfig',
        'ios/App/App/AppDelegate.swift',
        'package-lock.json',
      ]) {
        copyFileSync(join(projectRoot, relPath), join(tempRoot, relPath));
      }

      const spmOnlyRun = spawnSync(
        process.execPath,
        [join(tempRoot, 'scripts', 'ios-sync.mjs'), '--cache-keys', '--spm-only'],
        { cwd: tempRoot, encoding: 'utf8' },
      );
      expect(spmOnlyRun.status).toBe(0);
      expect(spmOnlyRun.stdout).toMatch(/^spm_key=[0-9a-f]{64}\n$/);

      const fullRun = spawnSync(
        process.execPath,
        [join(tempRoot, 'scripts', 'ios-sync.mjs'), '--cache-keys'],
        {
          cwd: tempRoot,
          encoding: 'utf8',
          env: { ...process.env, TURNLEAF_XCODE_VERSION: 'Xcode 16.2\nBuild version 16C5032a' },
        },
      );
      expect(fullRun.status).toBe(0);
      expect(fullRun.stdout).toMatch(
        /^spm_key=[0-9a-f]{64}\nxcode_key=[0-9a-f]{64}\nintermediates_key=[0-9a-f]{64}\n$/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps iOS Swift sources free of deprecated @UIApplicationMain and MPVolumeView.showsRouteButton APIs', () => {
    const appDelegateSource = readFileSync(
      join(projectRoot, 'ios', 'App', 'App', 'AppDelegate.swift'),
      'utf8',
    );
    const bridgeViewControllerSource = readFileSync(
      join(projectRoot, 'ios', 'App', 'App', 'TurnleafBridgeViewController.swift'),
      'utf8',
    );

    expect(appDelegateSource).toMatch(/(?:^|\r?\n)@main\r?\nclass AppDelegate:/);
    expect(appDelegateSource).not.toContain('@UIApplicationMain');
    expect(appDelegateSource).not.toContain('showsRouteButton');

    expect(bridgeViewControllerSource).toContain('showsVolumeSlider = true');
    expect(bridgeViewControllerSource).not.toContain('@UIApplicationMain');
    expect(bridgeViewControllerSource).not.toContain('showsRouteButton');
  });
});

describe('iOS simulator build helpers', () => {
  it('resolves host simulator architectures and constructs unsigned xcodebuild arguments with frozen resolution', () => {
    expect(defaultSpmCacheDir({}, '/Users/runner')).toBe('/Users/runner/.cache/turnleaf-spm');
    expect(defaultSpmCacheDir({ TURNLEAF_SPM_CACHE_DIR: '/tmp/spm' }, '/Users/runner')).toBe(
      '/tmp/spm',
    );
    expect(shouldCleanXcodeBuild({ TURNLEAF_XCODE_CLEAN: 'true' })).toBe(true);
    expect(shouldCleanXcodeBuild({})).toBe(false);
    expect(shouldSkipIosSync({ TURNLEAF_SKIP_IOS_SYNC: 'true' })).toBe(true);
    expect(shouldSkipIosSync({})).toBe(false);

    expect(resolveSimulatorArchs).toBe(resolveIosSyncSimulatorArchs);
    expect(resolveSimulatorArchs({ env: {}, arch: 'arm64' })).toBe('arm64');
    expect(resolveSimulatorArchs({ env: {}, arch: 'x64' })).toBe('x86_64');
    expect(
      resolveSimulatorArchs({
        env: { TURNLEAF_IOS_SIMULATOR_ARCHS: ' arm64 x86_64 ' },
        arch: 'arm64',
      }),
    ).toBe('arm64 x86_64');
    expect(() => resolveSimulatorArchs({ env: {}, arch: 'ia32' })).toThrow(
      'TURNLEAF_IOS_SIMULATOR_ARCHS',
    );

    expect(
      buildXcodeSimulatorArgs({
        projectPath: '/repo/ios/App/App.xcodeproj',
        derivedDataPath: '/repo/ios/App/DerivedData',
        spmCachePath: '/Users/runner/.cache/turnleaf-spm',
        env: {},
        arch: 'arm64',
        clean: true,
      }),
    ).toEqual([
      '-project',
      '/repo/ios/App/App.xcodeproj',
      '-scheme',
      'App',
      '-configuration',
      'Debug',
      '-destination',
      'generic/platform=iOS Simulator',
      '-derivedDataPath',
      '/repo/ios/App/DerivedData',
      '-clonedSourcePackagesDirPath',
      '/Users/runner/.cache/turnleaf-spm',
      '-onlyUsePackageVersionsFromResolvedFile',
      '-disableAutomaticPackageResolution',
      'ARCHS=arm64',
      'ONLY_ACTIVE_ARCH=YES',
      'CODE_SIGNING_ALLOWED=NO',
      'clean',
      'build',
    ]);

    expect(
      buildXcodeSimulatorArgs({
        projectPath: '/repo/ios/App/App.xcodeproj',
        derivedDataPath: '/repo/ios/App/DerivedData',
        spmCachePath: '/Users/runner/.cache/turnleaf-spm',
        env: {},
        arch: 'x64',
      }),
    ).toContain('ARCHS=x86_64');

    expect(
      buildXcodeSimulatorArgs({
        projectPath: '/repo/ios/App/App.xcodeproj',
        derivedDataPath: '/repo/ios/App/DerivedData',
        spmCachePath: '/Users/runner/.cache/turnleaf-spm',
        env: { TURNLEAF_IOS_SIMULATOR_ARCHS: 'arm64 x86_64' },
        arch: 'arm64',
      }),
    ).toContain('ARCHS=arm64 x86_64');
  });

  it('removes stale App.app bundles before invoking xcodebuild', async () => {
    const callOrder = [];
    const rmSyncImpl = vi.fn((targetPath, options) => {
      callOrder.push(['rm', targetPath, options]);
    });
    const runXcodeBuildImpl = vi.fn(async (args) => {
      callOrder.push(['xcodebuild', args]);
    });
    const verifyBuiltSimulatorAppImpl = vi.fn(({ appBundlePath }) => {
      callOrder.push(['verify', appBundlePath]);
    });

    await runIosSimulatorMain({
      platform: 'darwin',
      arch: 'arm64',
      env: {
        TURNLEAF_SKIP_IOS_SYNC: 'true',
        TURNLEAF_SPM_CACHE_DIR: '/Users/runner/.cache/turnleaf-spm',
      },
      rmSyncImpl,
      runXcodeBuildImpl,
      verifyBuiltSimulatorAppImpl,
    });

    expect(callOrder.map(([step]) => step)).toEqual(['rm', 'xcodebuild', 'verify']);
    expect(callOrder[0][1]).toMatch(
      /DerivedData\/Build\/Products\/Debug-iphonesimulator\/App\.app$/,
    );
    expect(callOrder[0][2]).toEqual({ recursive: true, force: true });
    expect(callOrder[1][1]).toContain('ARCHS=arm64');
    expect(callOrder[1][1]).toContain('ONLY_ACTIVE_ARCH=YES');
  });

  it('extracts compiler errors and promoted warnings and emits GitHub Actions annotations when xcodebuild fails', async () => {
    expect(
      extractXcodeErrors([
        'Build settings from command line:',
        'SwiftCompile normal arm64 TurnleafBridgeViewController.swift',
        '/repo/ios/App/App/TurnleafBridgeViewController.swift:22:45: error: inaccessible due to private protection level',
        '** BUILD FAILED **',
      ]),
    ).toEqual([
      '/repo/ios/App/App/TurnleafBridgeViewController.swift:22:45: error: inaccessible due to private protection level',
    ]);

    expect(
      extractXcodeErrors([
        'SwiftCompile normal arm64 TurnleafBridgeViewController.swift',
        "/repo/ios/App/App/TurnleafBridgeViewController.swift:126:20: warning: 'showsRouteButton' was deprecated in iOS 13.0",
        'UIKit.MPVolumeView:3:14: note: explicitly marked deprecated here',
        '** BUILD FAILED **',
      ]),
    ).toEqual([
      "/repo/ios/App/App/TurnleafBridgeViewController.swift:126:20: warning: 'showsRouteButton' was deprecated in iOS 13.0",
    ]);

    const annotations = [];
    const stdoutSink = new PassThrough();
    const stderrSink = new PassThrough();
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.write('SwiftCompile normal arm64 TurnleafBridgeViewController.swift\n');
        child.stderr.write(
          '/repo/ios/App/App/TurnleafBridgeViewController.swift:22:45: error: inaccessible due to private protection level\n** BUILD FAILED **\n',
        );
        child.emit('close', 65, null);
      });
      return child;
    });

    await expect(
      runXcodeBuild(['build'], {
        cwd: '/repo',
        env: { GITHUB_ACTIONS: 'true' },
        spawnImpl,
        stdout: stdoutSink,
        stderr: stderrSink,
        onErrorAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).rejects.toThrow('xcodebuild exited with code 65');

    expect(annotations).toEqual([
      '::error title=xcodebuild simulator build failed::/repo/ios/App/App/TurnleafBridgeViewController.swift:22:45: error: inaccessible due to private protection level',
    ]);

    const warningAnnotations = [];
    const warningSpawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stderr.write(
          "/repo/ios/App/App/TurnleafBridgeViewController.swift:126:20: warning: 'showsRouteButton' was deprecated in iOS 13.0\n",
        );
        for (let index = 0; index < 45; index += 1) {
          child.stdout.write(`CompileC step ${index}\n`);
        }
        child.stderr.write('** BUILD FAILED **\n');
        child.emit('close', 65, null);
      });
      return child;
    });

    await expect(
      runXcodeBuild(['build'], {
        cwd: '/repo',
        env: { GITHUB_ACTIONS: 'true' },
        spawnImpl: warningSpawnImpl,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        onErrorAnnotation: (annotation) => warningAnnotations.push(annotation),
      }),
    ).rejects.toThrow('xcodebuild exited with code 65');

    expect(warningAnnotations).toEqual([
      "::error title=xcodebuild simulator build failed::/repo/ios/App/App/TurnleafBridgeViewController.swift:126:20: warning: 'showsRouteButton' was deprecated in iOS 13.0",
    ]);
  });

  it('verifies PrivacyInfo.xcprivacy and CFBundleShortVersionString in App.app', () => {
    const lintSpy = vi.fn();
    expect(() =>
      verifyBuiltSimulatorApp({
        appBundlePath: '/DerivedData/Build/Products/Debug-iphonesimulator/App.app',
        expectedVersion: '0.3.5',
        existsSyncImpl: () => true,
        statSyncImpl: () => ({ size: 642 }),
        readShortVersionImpl: () => '0.3.5',
        lintPlistImpl: lintSpy,
      }),
    ).not.toThrow();
    expect(lintSpy).toHaveBeenCalledWith(
      '/DerivedData/Build/Products/Debug-iphonesimulator/App.app/PrivacyInfo.xcprivacy',
    );

    expect(() =>
      verifyBuiltSimulatorApp({
        appBundlePath: '/DerivedData/Build/Products/Debug-iphonesimulator/App.app',
        expectedVersion: '0.3.5',
        existsSyncImpl: (path) => !path.endsWith('PrivacyInfo.xcprivacy'),
        statSyncImpl: () => ({ size: 642 }),
        readShortVersionImpl: () => '0.3.5',
        lintPlistImpl: lintSpy,
      }),
    ).toThrow('PrivacyInfo.xcprivacy');

    expect(() =>
      verifyBuiltSimulatorApp({
        appBundlePath: '/DerivedData/Build/Products/Debug-iphonesimulator/App.app',
        expectedVersion: '0.3.5',
        existsSyncImpl: () => true,
        statSyncImpl: () => ({ size: 642 }),
        readShortVersionImpl: () => '0.3.3',
        lintPlistImpl: lintSpy,
      }),
    ).toThrow('CFBundleShortVersionString (0.3.3)');

    const plutilExecSpy = vi.fn(() => '0.5.0\n');
    expect(readPlistShortVersion('/App.app/Info.plist', plutilExecSpy)).toBe('0.5.0');
    expect(plutilExecSpy).toHaveBeenCalledWith(
      'plutil',
      ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', '/App.app/Info.plist'],
      { encoding: 'utf8', timeout: PLUTIL_TIMEOUT_MS },
    );

    lintPlistFile('/App.app/PrivacyInfo.xcprivacy', plutilExecSpy);
    expect(plutilExecSpy).toHaveBeenLastCalledWith(
      'plutil',
      ['-lint', '/App.app/PrivacyInfo.xcprivacy'],
      { encoding: 'utf8', timeout: PLUTIL_TIMEOUT_MS },
    );
  });

  it('bounds runXcodeBuild with XCODE_SIMULATOR_BUILD_TIMEOUT_MS above cold CodeQL Swift build durations and escalates hung builds from SIGTERM to SIGKILL', async () => {
    expect(XCODE_SIMULATOR_BUILD_TIMEOUT_MS).toBe(2_100_000);
    expect(IOS_GIT_CLEAN_TIMEOUT_MS).toBe(15_000);

    const codeqlWorkflow = readFileSync(
      join(projectRoot, '.github', 'workflows', 'codeql.yml'),
      'utf8',
    );
    const analyzeSwiftTimeoutMatch = codeqlWorkflow.match(
      /analyze-swift:[\s\S]*?timeout-minutes:\s*(\d+)/,
    );
    expect(analyzeSwiftTimeoutMatch).not.toBeNull();
    const analyzeSwiftJobTimeoutMs = Number(analyzeSwiftTimeoutMatch[1]) * 60_000;
    expect(XCODE_SIMULATOR_BUILD_TIMEOUT_MS).toBeGreaterThanOrEqual(30 * 60_000);
    expect(XCODE_SIMULATOR_BUILD_TIMEOUT_MS).toBeLessThan(analyzeSwiftJobTimeoutMs - 5 * 60_000);

    vi.useFakeTimers();
    try {
      const slowTracedSpawnImpl = vi.fn(() => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = vi.fn();
        setTimeout(() => {
          child.stdout.write('SwiftDriver App normal arm64 com.apple.xcode.tools.swift.compiler\n');
          child.emit('close', 0, null);
        }, 22 * 60_000);
        return child;
      });

      const slowBuildPromise = runXcodeBuild(['build'], {
        cwd: '/repo',
        env: { GITHUB_ACTIONS: 'true' },
        spawnImpl: slowTracedSpawnImpl,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });

      await vi.advanceTimersByTimeAsync(22 * 60_000);
      await expect(slowBuildPromise).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    const killSignals = [];
    const annotations = [];
    const hungSpawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn((signal) => {
        killSignals.push(signal);
      });
      queueMicrotask(() => {
        child.stdout.write(
          'SwiftDriver FileTransferPlugin normal arm64 com.apple.xcode.tools.swift.compiler\n',
        );
      });
      return child;
    });

    await expect(
      runXcodeBuild(['build'], {
        cwd: '/repo',
        env: { GITHUB_ACTIONS: 'true' },
        spawnImpl: hungSpawnImpl,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        timeoutMs: 25,
        killGraceMs: 25,
        onErrorAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).rejects.toMatchObject({
      message: 'xcodebuild timed out after 25ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });

    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(annotations).toEqual([
      '::error title=xcodebuild simulator build failed::xcodebuild timed out after 25ms%0ASwiftDriver FileTransferPlugin normal arm64 com.apple.xcode.tools.swift.compiler',
    ]);

    const silentAnnotations = [];
    const silentHungSpawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      return child;
    });

    await expect(
      runXcodeBuild(['build'], {
        cwd: '/repo',
        env: { GITHUB_ACTIONS: 'true' },
        spawnImpl: silentHungSpawnImpl,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        timeoutMs: 20,
        killGraceMs: 20,
        onErrorAnnotation: (annotation) => silentAnnotations.push(annotation),
      }),
    ).rejects.toMatchObject({
      message: 'xcodebuild timed out after 20ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
    expect(silentAnnotations).toEqual([
      '::error title=xcodebuild simulator build failed::xcodebuild timed out after 20ms',
    ]);
  });

  it('enforces exact CFBundleLocalizations and knownRegions parity with SUPPORTED_LOCALES', () => {
    const state = readIosManifestState();
    expect(state.expectedLocales).toEqual([
      'en',
      'zh-Hans',
      'zh-Hant',
      'es',
      'fr',
      'hi',
      'pt',
      'de',
      'ja',
    ]);
    expect(validateIosManifests(state).ok).toBe(true);

    const missingPlistLocales = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        /\s*<key>CFBundleLocalizations<\/key>\s*<array>[\s\S]*?<\/array>/,
        '',
      ),
    });
    expect(missingPlistLocales.ok).toBe(false);
    expect(missingPlistLocales.errors).toContainEqual(
      expect.stringContaining('CFBundleLocalizations'),
    );

    const reorderedPlistLocales = validateIosManifests({
      ...state,
      infoPlistContent: state.infoPlistContent.replace(
        '<string>zh-Hans</string>\n\t\t<string>zh-Hant</string>',
        '<string>zh-Hant</string>\n\t\t<string>zh-Hans</string>',
      ),
    });
    expect(reorderedPlistLocales.ok).toBe(false);
    expect(reorderedPlistLocales.errors).toContainEqual(
      expect.stringContaining('CFBundleLocalizations'),
    );

    const missingKnownRegion = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace('\t\t\t\t"zh-Hant",\n', ''),
    });
    expect(missingKnownRegion.ok).toBe(false);
    expect(missingKnownRegion.errors).toContainEqual(expect.stringContaining('knownRegions'));

    const missingBaseRegion = validateIosManifests({
      ...state,
      pbxprojContent: state.pbxprojContent.replace('\t\t\t\tBase,\n', ''),
    });
    expect(missingBaseRegion.ok).toBe(false);
    expect(missingBaseRegion.errors).toContainEqual(
      expect.stringContaining('knownRegions must include Base'),
    );
  });
});
