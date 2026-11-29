import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  buildXcodeSimulatorArgs,
  defaultSpmCacheDir,
  extractXcodeErrors,
  main as runIosSimulatorMain,
  resolveSimulatorArchs,
  runXcodeBuild,
  shouldCleanXcodeBuild,
  shouldSkipIosSync,
  verifyBuiltSimulatorApp,
} from './ios-simulator-build.mjs';
import {
  IOS_CAP_SYNC_TIMEOUT_MS,
  IOS_WEB_BUILD_TIMEOUT_MS,
  canReuseWebBuild,
  computeIosCacheKeys,
  computeIosIntermediatesCacheKeys,
  computeIosSpmCacheKey,
  extractIosLockfileEntries,
  readIosManifestState,
  syncIosProject,
  syncMarketingVersion,
  validateIosManifests,
} from './ios-sync.mjs';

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

const samplePbxproj = `// !$*UTF8*$!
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
\t\t504EC3171FED79650016851F /* Debug */ = {
\t\t\tbuildSettings = {
\t\t\tMARKETING_VERSION = 0.3.5;
\t\t\t};
\t\t};
\t\t504EC3181FED79650016851F /* Release */ = {
\t\t\tbuildSettings = {
\t\t\tMARKETING_VERSION = 0.3.5;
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
    const validation = validateIosManifests(readIosManifestState());
    expect(validation).toEqual({ ok: true, errors: [] });
  });

  it('bounds web build and Capacitor iOS sync child commands with timeoutMs', async () => {
    const runSpy = vi.fn().mockResolvedValue(undefined);
    await syncIosProject({ check: true, env: {}, run: runSpy });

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
      run: reuseRunSpy,
    });

    expect(reuseRunSpy).toHaveBeenCalledTimes(1);
    expect(reuseRunSpy.mock.calls[0][1]).toEqual(['exec', '--', 'cap', 'sync', 'ios']);
    expect(reuseRunSpy.mock.calls[0][2]).toMatchObject({
      label: 'cap sync ios',
      timeoutMs: IOS_CAP_SYNC_TIMEOUT_MS,
    });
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

    const baseSwiftFiles = [
      { path: 'AppDelegate.swift', content: 'import UIKit\n' },
      { path: 'TurnleafBridgeViewController.swift', content: 'import Capacitor\n' },
    ];
    const baseIntermediates = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      swiftFiles: baseSwiftFiles,
    });

    const xcodeUpdated = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.3\nBuild version 16E140',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      swiftFiles: baseSwiftFiles,
    });
    expect(xcodeUpdated.xcodeKey).not.toBe(baseIntermediates.xcodeKey);
    expect(xcodeUpdated.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const swiftEdited = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = true\n',
      swiftFiles: [
        baseSwiftFiles[0],
        { path: 'TurnleafBridgeViewController.swift', content: 'import Capacitor\n// updated\n' },
      ],
    });
    expect(swiftEdited.xcodeKey).toBe(baseIntermediates.xcodeKey);
    expect(swiftEdited.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const xcconfigEdited = computeIosIntermediatesCacheKeys({
      spmKey: baseSpmKey,
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      pbxprojContent: samplePbxproj,
      debugXcconfigContent: 'CAPACITOR_DEBUG = false\n',
      swiftFiles: baseSwiftFiles,
    });
    expect(xcconfigEdited.intermediatesKey).not.toBe(baseIntermediates.intermediatesKey);

    const repoKeys = computeIosCacheKeys({
      xcodeVersion: 'Xcode 16.2\nBuild version 16C5032a',
      env: {},
    });
    expect(repoKeys.spmKey).toMatch(/^[0-9a-f]{64}$/);
    expect(repoKeys.xcodeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(repoKeys.intermediatesKey).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('iOS simulator build helpers', () => {
  it('resolves host simulator architectures and constructs unsigned xcodebuild arguments', () => {
    expect(defaultSpmCacheDir({}, '/Users/runner')).toBe('/Users/runner/.cache/turnleaf-spm');
    expect(defaultSpmCacheDir({ TURNLEAF_SPM_CACHE_DIR: '/tmp/spm' }, '/Users/runner')).toBe(
      '/tmp/spm',
    );
    expect(shouldCleanXcodeBuild({ TURNLEAF_XCODE_CLEAN: 'true' })).toBe(true);
    expect(shouldCleanXcodeBuild({})).toBe(false);
    expect(shouldSkipIosSync({ TURNLEAF_SKIP_IOS_SYNC: 'true' })).toBe(true);
    expect(shouldSkipIosSync({})).toBe(false);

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

  it('extracts compiler errors and emits GitHub Actions annotations when xcodebuild fails', async () => {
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
  });
});
