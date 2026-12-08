import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { collectPublishSparseCheckoutClosure } from './check-android-release-workflow.mjs';
import {
  ALLOWED_APK_STATIC_PERMISSIONS,
  APK_TOOL_TIMEOUT_MS,
  EXPECTED_PACKAGE_NAME,
  EXPECTED_RELEASE_CERT_SHA256,
  allowedApkPermissions,
  compareBuildToolsVersions,
  computeFileSha256,
  formatAapt2Failure,
  formatApksignerFailure,
  normalizeCertSha256,
  parseApkManifestXmlTree,
  parseCliArgs,
  parseMinSdkVersion,
  parseSha256Checksum,
  parseSignerCertDigests,
  resolveAapt2,
  resolveApksigner,
  verifyApkBadging,
  verifyApkCertificates,
  verifyApkDigest,
  verifyApkManifestXmlTree,
  verifyReleaseApk,
} from './verify-release-apk.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const variablesGradlePath = join(projectRoot, 'android', 'variables.gradle');
const REAL_SIGNING_TEST_TIMEOUT_MS = 30_000;
const tempDirectories = [];

const VALID_APKSIGNER_STDOUT = [
  'Signer #1 certificate DN: CN=Turnleaf Release',
  `Signer #1 certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
  'Signer #1 certificate SHA-1 digest: 818050d29466409b2af0644ca77a83f61d9f3e24',
].join('\n');

const VALID_BADGING_STDOUT = [
  `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='285' versionName='0.4.0+285' compileSdkVersion='36'`,
  "minSdkVersion:'24'",
  "targetSdkVersion:'36'",
  "uses-permission: name='android.permission.INTERNET'",
  "uses-permission: name='android.permission.ACCESS_NETWORK_STATE'",
  "uses-permission: name='android.permission.USE_BIOMETRIC'",
  "uses-permission: name='android.permission.USE_FINGERPRINT'",
  `uses-permission: name='${EXPECTED_PACKAGE_NAME}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'`,
  "application: label='Turnleaf' icon='res/mipmap-anydpi-v26/ic_launcher.xml'",
].join('\n');

const VALID_XMLTREE_STDOUT = [
  'N: android=http://schemas.android.com/apk/res/android (line=2)',
  '  E: manifest (line=2)',
  '    A: http://schemas.android.com/apk/res/android:versionCode(0x0101021b)=285',
  '    A: http://schemas.android.com/apk/res/android:versionName(0x0101021c)="0.4.0+285" (Raw: "0.4.0+285")',
  `    A: package="${EXPECTED_PACKAGE_NAME}" (Raw: "${EXPECTED_PACKAGE_NAME}")`,
  '      E: uses-permission (line=7)',
  '        A: http://schemas.android.com/apk/res/android:name(0x01010003)="android.permission.INTERNET" (Raw: "android.permission.INTERNET")',
  '      E: uses-permission (line=8)',
  '        A: http://schemas.android.com/apk/res/android:name(0x01010003)="android.permission.ACCESS_NETWORK_STATE" (Raw: "android.permission.ACCESS_NETWORK_STATE")',
  '      E: permission (line=9)',
  `        A: http://schemas.android.com/apk/res/android:name(0x01010003)="${EXPECTED_PACKAGE_NAME}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"`,
  '      E: application (line=12)',
  '        A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false',
  '          E: provider (line=20)',
  '            A: http://schemas.android.com/apk/res/android:name(0x01010003)="androidx.core.content.FileProvider" (Raw: "androidx.core.content.FileProvider")',
  '            A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false',
  `            A: http://schemas.android.com/apk/res/android:authorities(0x01010018)="${EXPECTED_PACKAGE_NAME}.fileprovider" (Raw: "${EXPECTED_PACKAGE_NAME}.fileprovider")`,
  '            A: http://schemas.android.com/apk/res/android:grantUriPermissions(0x0101001b)=true',
  '          E: provider (line=26)',
  '            A: http://schemas.android.com/apk/res/android:name(0x01010003)="androidx.startup.InitializationProvider" (Raw: "androidx.startup.InitializationProvider")',
  '            A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false',
  `            A: http://schemas.android.com/apk/res/android:authorities(0x01010018)="${EXPECTED_PACKAGE_NAME}.androidx-startup"`,
].join('\n');

function createTempDirectory() {
  const dir = mkdtempSync(join(tmpdir(), 'turnleaf-verify-apk-'));
  tempDirectories.push(dir);
  return dir;
}

function detectRealAndroidSigningTools() {
  const apksigner = resolveApksigner();
  const aapt2 = resolveAapt2();
  if (!apksigner.ok || !aapt2.ok) return null;

  const androidJarPath = join(apksigner.sdk.path, 'platforms', 'android-36', 'android.jar');
  if (!existsSync(androidJarPath)) return null;

  const keytoolProbe = spawnSync('keytool', ['-help'], { encoding: 'utf8' });
  if (keytoolProbe.error) return null;

  return {
    apksignerPath: apksigner.apksignerPath,
    aapt2Path: aapt2.aapt2Path,
    androidJarPath,
    sdkPath: apksigner.sdk.path,
  };
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    rmSync(tempDirectories.pop(), { recursive: true, force: true });
  }
});

describe('Android release APK verification', () => {
  it('reads minSdkVersion from android/variables.gradle and rejects malformed files', () => {
    expect(parseMinSdkVersion(readFileSync(variablesGradlePath, 'utf8'))).toBe(24);
    expect(
      parseMinSdkVersion(`
        ext {
          // minSdkVersion = 19
          minSdkVersion = 26 // inline comment
        }
      `),
    ).toBe(26);
    expect(() => parseMinSdkVersion('ext { compileSdkVersion = 36 }')).toThrow(
      'Could not parse a valid minSdkVersion',
    );
  });

  it('orders build-tools versions semantically and resolves the newest executable apksigner and aapt2', () => {
    expect(
      ['33.0.2', '36.0.0-rc1', '35.0.0', '36.0.0', '34.0.0'].sort(compareBuildToolsVersions),
    ).toEqual(['36.0.0', '36.0.0-rc1', '35.0.0', '34.0.0', '33.0.2']);

    const directories = new Set([
      '/sdk',
      '/sdk/platforms/android-36',
      '/sdk/build-tools',
      '/sdk/build-tools/34.0.0',
      '/sdk/build-tools/35.0.0',
      '/sdk/build-tools/36.0.0',
    ]);
    const executables = new Set([
      '/sdk/build-tools/34.0.0/apksigner',
      '/sdk/build-tools/35.0.0/apksigner',
      '/sdk/build-tools/34.0.0/aapt2',
      '/sdk/build-tools/35.0.0/aapt2',
    ]);

    const result = resolveApksigner([{ path: '/sdk', source: 'ANDROID_HOME' }], {
      platform: 'linux',
      isDirectory: (path) => directories.has(path),
      readDirectory: () => ['34.0.0', '36.0.0', '35.0.0'],
      isExecutable: (path) => executables.has(path),
    });

    expect(result.ok).toBe(true);
    expect(result.version).toBe('35.0.0');
    expect(result.apksignerPath).toBe('/sdk/build-tools/35.0.0/apksigner');

    const aapt2Result = resolveAapt2([{ path: '/sdk', source: 'ANDROID_HOME' }], {
      platform: 'linux',
      isDirectory: (path) => directories.has(path),
      readDirectory: () => ['34.0.0', '36.0.0', '35.0.0'],
      isExecutable: (path) => executables.has(path),
    });

    expect(aapt2Result.ok).toBe(true);
    expect(aapt2Result.version).toBe('35.0.0');
    expect(aapt2Result.aapt2Path).toBe('/sdk/build-tools/35.0.0/aapt2');
  });

  it('resolves apksigner.bat and aapt2.exe on Windows and falls back across SDK candidates', () => {
    const emptySdk = '/empty-sdk';
    const winSdk = '/windows-sdk';
    const directories = new Set([
      emptySdk,
      join(emptySdk, 'build-tools'),
      join(emptySdk, 'build-tools', '36.0.0'),
      winSdk,
      join(winSdk, 'build-tools'),
      join(winSdk, 'build-tools', '35.0.0'),
    ]);
    const entries = new Map([
      [join(emptySdk, 'build-tools'), ['36.0.0']],
      [join(winSdk, 'build-tools'), ['35.0.0']],
    ]);
    const executables = new Set([
      join(winSdk, 'build-tools', '35.0.0', 'apksigner.bat'),
      join(winSdk, 'build-tools', '35.0.0', 'aapt2.exe'),
    ]);

    const candidates = [
      { path: emptySdk, source: 'android/local.properties' },
      { path: winSdk, source: 'ANDROID_HOME' },
    ];
    const io = {
      platform: 'win32',
      isDirectory: (path) => directories.has(path),
      readDirectory: (path) => entries.get(path) ?? [],
      isExecutable: (path) => executables.has(path),
    };

    const result = resolveApksigner(candidates, io);
    expect(result.ok).toBe(true);
    expect(result.sdk).toEqual({ path: winSdk, source: 'ANDROID_HOME' });
    expect(result.apksignerPath).toBe(join(winSdk, 'build-tools', '35.0.0', 'apksigner.bat'));

    const aapt2Result = resolveAapt2(candidates, io);
    expect(aapt2Result.ok).toBe(true);
    expect(aapt2Result.sdk).toEqual({ path: winSdk, source: 'ANDROID_HOME' });
    expect(aapt2Result.aapt2Path).toBe(join(winSdk, 'build-tools', '35.0.0', 'aapt2.exe'));
  });

  it('fails immediately when build-tools lacks an executable apksigner or aapt2 binary', () => {
    const directories = new Set([
      '/sdk',
      '/sdk/platforms/android-36',
      '/sdk/build-tools',
      '/sdk/build-tools/36.0.0',
    ]);
    const io = {
      platform: 'linux',
      isDirectory: (path) => directories.has(path),
      readDirectory: () => ['36.0.0'],
      isExecutable: () => false,
    };

    const result = resolveApksigner([{ path: '/sdk', source: 'ANDROID_HOME' }], io);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing-apksigner');
    expect(formatApksignerFailure(result)).toContain('No executable apksigner binary');

    const aapt2Result = resolveAapt2([{ path: '/sdk', source: 'ANDROID_HOME' }], io);
    expect(aapt2Result.ok).toBe(false);
    expect(aapt2Result.reason).toBe('missing-aapt2');
    expect(formatAapt2Failure(aapt2Result)).toContain('No executable aapt2 binary');
  });

  it('computes SHA-256 digests and rejects empty, mismatched, or malformed checksums', () => {
    const dir = createTempDirectory();
    const apkPath = join(dir, 'app-release.apk');
    const emptyApkPath = join(dir, 'empty.apk');
    const checksumPath = join(dir, 'app-release.apk.sha256');
    const payload = Buffer.from('turnleaf-signed-apk-payload');
    const expectedDigest = createHash('sha256').update(payload).digest('hex');

    writeFileSync(apkPath, payload);
    writeFileSync(emptyApkPath, '');
    writeFileSync(checksumPath, `${expectedDigest}  app-release.apk\n`);

    expect(computeFileSha256(apkPath)).toBe(expectedDigest);
    expect(
      verifyApkDigest(apkPath, {
        expectedSha256: expectedDigest.toUpperCase(),
        sha256FilePath: checksumPath,
      }),
    ).toBe(expectedDigest);

    expect(() => computeFileSha256(emptyApkPath)).toThrow('Release APK is empty');
    expect(() => computeFileSha256(join(dir, 'missing.apk'))).toThrow('Release APK not found');
    expect(() => verifyApkDigest(apkPath, { expectedSha256: '' })).toThrow(
      '64-character hex string',
    );
    expect(() => verifyApkDigest(apkPath, { expectedSha256: '0'.repeat(64) })).toThrow(
      'APK SHA-256 digest mismatch',
    );

    writeFileSync(checksumPath, `${'f'.repeat(64)}  app-release.apk\n`);
    expect(() => verifyApkDigest(apkPath, { sha256FilePath: checksumPath })).toThrow(
      'APK SHA-256 checksum file mismatch',
    );
    expect(() => parseSha256Checksum(`${expectedDigest}  other.apk\n`, 'app-release.apk')).toThrow(
      'SHA-256 checksum target mismatch',
    );
  });

  it('auto-discovers adjacent .sha256 files and preserves explicit empty env overrides for fail-fast checks', () => {
    const dir = createTempDirectory();
    const apkPath = join(dir, 'app-release.apk');
    const checksumPath = `${apkPath}.sha256`;
    writeFileSync(apkPath, 'apk-bytes');
    writeFileSync(checksumPath, `${computeFileSha256(apkPath)}  app-release.apk\n`);

    const parsed = parseCliArgs(['app-release.apk'], {}, dir);
    expect(parsed.apkPath).toBe(apkPath);
    expect(parsed.sha256FilePath).toBe(checksumPath);
    expect(parsed.expectedCertSha256).toBeUndefined();
    expect(parsed.allowAnyCert).toBe(false);
    expect(parsed.expectedVersionCode).toBeUndefined();
    expect(parsed.expectedVersionName).toBeUndefined();

    const emptyDigestEnv = parseCliArgs(['app-release.apk'], { ANDROID_EXPECTED_SHA256: '' }, dir);
    expect(emptyDigestEnv.expectedSha256).toBe('');
    expect(() => verifyApkDigest(apkPath, emptyDigestEnv)).toThrow('64-character hex string');

    const emptyCertEnv = parseCliArgs(
      ['app-release.apk'],
      { ANDROID_EXPECTED_CERT_SHA256: '' },
      dir,
    );
    expect(emptyCertEnv.expectedCertSha256).toBe('');
    expect(() => verifyApkCertificates(VALID_APKSIGNER_STDOUT, emptyCertEnv)).toThrow(
      '64-character hex string or colon-delimited SHA-256 fingerprint',
    );
    expect(() =>
      verifyReleaseApk({
        ...emptyCertEnv,
        variablesPath: variablesGradlePath,
      }),
    ).toThrow('64-character hex string or colon-delimited SHA-256 fingerprint');

    expect(() => parseCliArgs(['app-release.apk'], { ANDROID_ALLOW_ANY_CERT: '' }, dir)).toThrow(
      'ANDROID_ALLOW_ANY_CERT must be',
    );
    expect(() => parseCliArgs(['app-release.apk'], { TURNLEAF_VERSION_CODE: '' }, dir)).toThrow(
      'TURNLEAF_VERSION_CODE must be a positive integer',
    );

    const emptyVersionNameEnv = parseCliArgs(
      ['app-release.apk'],
      { TURNLEAF_VERSION_NAME: '' },
      dir,
    );
    expect(emptyVersionNameEnv.expectedVersionName).toBe('');
    expect(() => verifyApkBadging(VALID_BADGING_STDOUT, emptyVersionNameEnv)).toThrow(
      'Expected versionName must be a valid SemVer string',
    );

    const cliOverrides = parseCliArgs(
      [
        '--apk',
        'app-release.apk',
        '--cert-sha256',
        EXPECTED_RELEASE_CERT_SHA256,
        '--version-code',
        '290',
        '--version-name',
        '0.4.0+290',
      ],
      {
        ANDROID_ALLOW_ANY_CERT: 'true',
        ANDROID_EXPECTED_CERT_SHA256: 'a'.repeat(64),
        TURNLEAF_VERSION_CODE: '200',
        TURNLEAF_VERSION_NAME: '0.4.0+200',
      },
      dir,
    );
    expect(cliOverrides.allowAnyCert).toBe(false);
    expect(cliOverrides.expectedCertSha256).toBe(EXPECTED_RELEASE_CERT_SHA256);
    expect(cliOverrides.expectedVersionCode).toBe(290);
    expect(cliOverrides.expectedVersionName).toBe('0.4.0+290');

    const malformedAllowAnyOverriddenByCertFlag = parseCliArgs(
      ['--apk', 'app-release.apk', '--cert-sha256', EXPECTED_RELEASE_CERT_SHA256],
      { ANDROID_ALLOW_ANY_CERT: '', ANDROID_EXPECTED_CERT_SHA256: '' },
      dir,
    );
    expect(malformedAllowAnyOverriddenByCertFlag.allowAnyCert).toBe(false);
    expect(malformedAllowAnyOverriddenByCertFlag.expectedCertSha256).toBe(
      EXPECTED_RELEASE_CERT_SHA256,
    );

    expect(() =>
      parseCliArgs(
        ['app-release.apk', '--allow-any-cert', '--cert-sha256', EXPECTED_RELEASE_CERT_SHA256],
        {},
        dir,
      ),
    ).toThrow('Cannot combine --allow-any-cert');
  });

  it('pins the production certificate SHA-256 by default, normalizes colon-delimited fingerprints, and rejects wrong or multi-signer APKs', () => {
    const colonProdFingerprint = EXPECTED_RELEASE_CERT_SHA256.match(/../g).join(':').toUpperCase();
    expect(normalizeCertSha256(colonProdFingerprint)).toBe(EXPECTED_RELEASE_CERT_SHA256);
    expect(() => normalizeCertSha256('06:2a:cb')).toThrow(
      '64-character hex string or colon-delimited SHA-256 fingerprint',
    );

    expect(verifyApkCertificates(VALID_APKSIGNER_STDOUT)).toBe(EXPECTED_RELEASE_CERT_SHA256);
    expect(
      verifyApkCertificates(
        [
          'V2 Signer: certificate DN: CN=Turnleaf Release',
          `V2 Signer: certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
          'Source Stamp Signer: certificate SHA-256 digest: ' + 'b'.repeat(64),
        ].join('\n'),
      ),
    ).toBe(EXPECTED_RELEASE_CERT_SHA256);
    expect(
      verifyApkCertificates(
        `V3.0 Signer: certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
      ),
    ).toBe(EXPECTED_RELEASE_CERT_SHA256);
    expect(
      verifyApkCertificates(
        `Signer (minSdkVersion=33 (dev release=true), maxSdkVersion=2147483647) certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
      ),
    ).toBe(EXPECTED_RELEASE_CERT_SHA256);

    const wrongCertDigest = 'a'.repeat(64);
    const wrongCertStdout = `Signer #1 certificate SHA-256 digest: ${wrongCertDigest}`;
    expect(() => verifyApkCertificates(wrongCertStdout)).toThrow(
      `expected ${EXPECTED_RELEASE_CERT_SHA256}, got ${wrongCertDigest}`,
    );

    expect(
      verifyApkCertificates(wrongCertStdout, {
        expectedCertSha256: wrongCertDigest.match(/../g).join(':').toUpperCase(),
      }),
    ).toBe(wrongCertDigest);
    expect(verifyApkCertificates(wrongCertStdout, { allowAnyCert: true })).toBe(wrongCertDigest);

    expect(() =>
      verifyApkCertificates(wrongCertStdout, {
        allowAnyCert: true,
        expectedCertSha256: wrongCertDigest,
      }),
    ).toThrow('Cannot combine --allow-any-cert');

    const multiSignerStdout = [
      `Signer #1 certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
      `Signer #2 certificate SHA-256 digest: ${wrongCertDigest}`,
    ].join('\n');
    expect(parseSignerCertDigests(multiSignerStdout)).toEqual([
      EXPECTED_RELEASE_CERT_SHA256,
      wrongCertDigest,
    ]);
    expect(() => verifyApkCertificates(multiSignerStdout)).toThrow(
      'reported 2 signers for APK; expected exactly one signer',
    );
    expect(() => verifyApkCertificates(multiSignerStdout, { allowAnyCert: true })).toThrow(
      'reported 2 signers for APK; expected exactly one signer',
    );

    const v37MultiSignerStdout = [
      `V2 Signer #1: certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
      `V2 Signer #2: certificate SHA-256 digest: ${wrongCertDigest}`,
    ].join('\n');
    expect(parseSignerCertDigests(v37MultiSignerStdout)).toEqual([
      EXPECTED_RELEASE_CERT_SHA256,
      wrongCertDigest,
    ]);
    expect(() => verifyApkCertificates(v37MultiSignerStdout)).toThrow(
      'reported 2 signers for APK; expected exactly one signer',
    );

    const v31AndHybridStdout = [
      `V3.1 Signer: (minSdkVersion=33 (dev release=true), maxSdkVersion=2147483647) certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
      `V3.2 Hybrid PQC Signer: (minSdkVersion=37, maxSdkVersion=2147483647) certificate SHA-256 digest: ${wrongCertDigest}`,
    ].join('\n');
    expect(parseSignerCertDigests(v31AndHybridStdout)).toEqual([
      EXPECTED_RELEASE_CERT_SHA256,
      wrongCertDigest,
    ]);

    expect(() =>
      verifyApkCertificates(
        [
          `Source Stamp Signer certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
          `Source Stamp Signer: certificate SHA-256 digest: ${EXPECTED_RELEASE_CERT_SHA256}`,
        ].join('\n'),
      ),
    ).toThrow('did not report a signer certificate SHA-256 digest');
    expect(() => verifyApkCertificates('Signer #1 certificate DN: CN=No Digest')).toThrow(
      'did not report a signer certificate SHA-256 digest',
    );
  });

  it('validates compiled manifest badging for package name, non-debuggable flag, versionCode, and versionName', () => {
    expect(verifyApkBadging(VALID_BADGING_STDOUT)).toEqual({
      packageName: EXPECTED_PACKAGE_NAME,
      versionCode: 285,
      versionName: '0.4.0+285',
    });

    expect(
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='284' versionName='0.4.0'`,
        {
          expectedVersionCode: 284,
          expectedVersionName: '0.4.0',
        },
      ),
    ).toEqual({
      packageName: EXPECTED_PACKAGE_NAME,
      versionCode: 284,
      versionName: '0.4.0',
    });

    expect(() =>
      verifyApkBadging(
        "package: name='app.turnleaf.reader.debug' versionCode='285' versionName='0.4.0+285'",
      ),
    ).toThrow(`expected ${EXPECTED_PACKAGE_NAME}, got app.turnleaf.reader.debug`);

    expect(() => verifyApkBadging(`${VALID_BADGING_STDOUT}\napplication-debuggable`)).toThrow(
      'Release APK must not be debuggable',
    );

    expect(() =>
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='1' versionName='0.4.0+1'`,
      ),
    ).toThrow('greater than 1');
    expect(() => verifyApkBadging(VALID_BADGING_STDOUT, { expectedVersionCode: 1 })).toThrow(
      'greater than 1',
    );
    expect(() => verifyApkBadging(VALID_BADGING_STDOUT, { expectedVersionCode: 286 })).toThrow(
      'APK versionCode mismatch for APK: expected 286, got 285',
    );

    expect(() =>
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='285' versionName='0.4.0'`,
      ),
    ).toThrow('missing +build metadata');
    expect(() =>
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='285' versionName='0.3.5'`,
      ),
    ).toThrow('missing +build metadata');
    expect(() =>
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='285' versionName='v0.4.0+285'`,
      ),
    ).toThrow('valid SemVer string');
    expect(() =>
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='285' versionName='0.4.0+'`,
      ),
    ).toThrow('valid SemVer string');
    expect(() =>
      verifyApkBadging(
        `package: name='${EXPECTED_PACKAGE_NAME}' versionCode='285' versionName='0.4.0+1..2'`,
      ),
    ).toThrow('valid SemVer string');
    expect(() =>
      verifyApkBadging(VALID_BADGING_STDOUT, { expectedVersionName: '0.4.0+286' }),
    ).toThrow('APK versionName mismatch for APK: expected 0.4.0+286, got 0.4.0+285');

    expect(allowedApkPermissions(EXPECTED_PACKAGE_NAME)).toEqual(
      new Set([
        ...ALLOWED_APK_STATIC_PERMISSIONS,
        `${EXPECTED_PACKAGE_NAME}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`,
      ]),
    );
    expect(() =>
      verifyApkBadging(
        `${VALID_BADGING_STDOUT}\nuses-permission: name='android.permission.READ_EXTERNAL_STORAGE'`,
      ),
    ).toThrow(
      'Release APK declares unexpected permission(s) for APK: android.permission.READ_EXTERNAL_STORAGE.',
    );
    expect(() =>
      verifyApkBadging(
        `${VALID_BADGING_STDOUT}\nuses-permission-sdk-23: name='android.permission.CAMERA'`,
      ),
    ).toThrow('Release APK declares unexpected permission(s) for APK: android.permission.CAMERA.');

    expect(parseApkManifestXmlTree(VALID_XMLTREE_STDOUT).tagName).toBe('manifest');
    expect(verifyApkManifestXmlTree(VALID_XMLTREE_STDOUT)).toEqual({
      allowBackup: false,
      permissions: [
        'android.permission.INTERNET',
        'android.permission.ACCESS_NETWORK_STATE',
        `${EXPECTED_PACKAGE_NAME}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`,
      ],
      providers: ['androidx.core.content.FileProvider', 'androidx.startup.InitializationProvider'],
    });

    expect(() =>
      verifyApkManifestXmlTree(
        VALID_XMLTREE_STDOUT.replace(
          'allowBackup(0x01010280)=false',
          'allowBackup(0x01010280)=true',
        ),
      ),
    ).toThrow('Release APK must disable Android backup');
    expect(() =>
      verifyApkManifestXmlTree(
        VALID_XMLTREE_STDOUT.replace(
          'allowBackup(0x01010280)=false',
          'allowBackup(0x01010280)=(type 0x12)0xffffffff',
        ),
      ),
    ).toThrow('Release APK must disable Android backup');
    expect(() =>
      verifyApkManifestXmlTree(
        VALID_XMLTREE_STDOUT.replace(
          '        A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false\n',
          '',
        ),
      ),
    ).toThrow('omitted (defaults to true)');

    expect(() =>
      verifyApkManifestXmlTree(
        VALID_XMLTREE_STDOUT.replace('exported(0x01010010)=false', 'exported(0x01010010)=true'),
      ),
    ).toThrow('Release APK must not export content providers');
    expect(() =>
      verifyApkManifestXmlTree(
        VALID_XMLTREE_STDOUT.replace(
          '            A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false\n',
          '',
        ),
      ),
    ).toThrow('Release APK must not export content providers');

    expect(() =>
      verifyApkManifestXmlTree(
        VALID_XMLTREE_STDOUT.replace(
          '      E: application (line=12)',
          '      E: uses-permission (line=10)\n        A: http://schemas.android.com/apk/res/android:name(0x01010003)="android.permission.WRITE_EXTERNAL_STORAGE"\n      E: application (line=12)',
        ),
      ),
    ).toThrow(
      'Release APK declares unexpected permission(s) for APK: android.permission.WRITE_EXTERNAL_STORAGE.',
    );
  });

  it('invokes apksigner verify and aapt2 dump badging with sanitized environments and rejects unsigned, wrong-cert, or invalid-manifest APKs', () => {
    const dir = createTempDirectory();
    const apkPath = join(dir, 'app-release.apk');
    writeFileSync(apkPath, 'apk-binary-content');

    const directories = new Set([
      '/sdk',
      '/sdk/platforms/android-36',
      '/sdk/build-tools',
      '/sdk/build-tools/36.0.0',
    ]);
    const ioOptions = {
      isDirectory: (path) => directories.has(path),
      readDirectory: () => ['36.0.0'],
      isExecutable: (path) =>
        path === '/sdk/build-tools/36.0.0/apksigner' || path === '/sdk/build-tools/36.0.0/aapt2',
    };

    const calls = [];
    const verified = verifyReleaseApk({
      apkPath,
      expectedVersionCode: 285,
      expectedVersionName: '0.4.0+285',
      variablesPath: variablesGradlePath,
      candidates: [{ path: '/sdk', source: 'ANDROID_HOME' }],
      ioOptions,
      platform: 'linux',
      env: {
        PATH: '/usr/bin',
        TURNLEAF_STORE_PASSWORD: 'secret-store-password',
        TURNLEAF_KEY_PASSWORD: 'secret-key-password',
      },
      run: (command, args, options) => {
        calls.push([command, args, options?.env, options?.timeout]);
        if (command === 'java') {
          return { status: 0, stdout: '', stderr: 'openjdk version "21.0.4" 2026-07-16' };
        }
        if (command === '/sdk/build-tools/36.0.0/apksigner') {
          return {
            status: 0,
            stdout: VALID_APKSIGNER_STDOUT,
            stderr: '',
          };
        }
        if (args?.[1] === 'xmltree') {
          return {
            status: 0,
            stdout: VALID_XMLTREE_STDOUT,
            stderr: '',
          };
        }
        return {
          status: 0,
          stdout: VALID_BADGING_STDOUT,
          stderr: '',
        };
      },
    });

    expect(verified.minSdkVersion).toBe(24);
    expect(verified.buildToolsVersion).toBe('36.0.0');
    expect(verified.signerCertSha256).toBe(EXPECTED_RELEASE_CERT_SHA256);
    expect(verified.packageName).toBe(EXPECTED_PACKAGE_NAME);
    expect(verified.versionCode).toBe(285);
    expect(verified.versionName).toBe('0.4.0+285');
    expect(calls[1][0]).toBe('/sdk/build-tools/36.0.0/apksigner');
    expect(calls[1][1]).toEqual(['verify', '--min-sdk-version', '24', '--print-certs', apkPath]);
    expect(calls[1][2]?.TURNLEAF_STORE_PASSWORD).toBeUndefined();
    expect(calls[1][2]?.TURNLEAF_KEY_PASSWORD).toBeUndefined();
    expect(calls[1][3]).toBe(APK_TOOL_TIMEOUT_MS);
    expect(calls[2][0]).toBe('/sdk/build-tools/36.0.0/aapt2');
    expect(calls[2][1]).toEqual(['dump', 'badging', apkPath]);
    expect(calls[2][2]?.TURNLEAF_STORE_PASSWORD).toBeUndefined();
    expect(calls[2][2]?.TURNLEAF_KEY_PASSWORD).toBeUndefined();
    expect(calls[2][3]).toBe(APK_TOOL_TIMEOUT_MS);
    expect(calls[3][0]).toBe('/sdk/build-tools/36.0.0/aapt2');
    expect(calls[3][1]).toEqual(['dump', 'xmltree', apkPath, '--file', 'AndroidManifest.xml']);
    expect(calls[3][2]?.TURNLEAF_STORE_PASSWORD).toBeUndefined();
    expect(calls[3][2]?.TURNLEAF_KEY_PASSWORD).toBeUndefined();
    expect(calls[3][3]).toBe(APK_TOOL_TIMEOUT_MS);

    expect(() =>
      verifyReleaseApk({
        apkPath,
        allowAnyCert: true,
        variablesPath: variablesGradlePath,
        candidates: [{ path: '/sdk', source: 'ANDROID_HOME' }],
        ioOptions,
        platform: 'linux',
        run: (command) => {
          if (command === 'java') {
            return { status: 0, stdout: '', stderr: 'openjdk version "21.0.4" 2026-07-16' };
          }
          const timeoutError = new Error('spawnSync apksigner ETIMEDOUT');
          timeoutError.code = 'ETIMEDOUT';
          return { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: timeoutError };
        },
      }),
    ).toThrow('spawnSync apksigner ETIMEDOUT');

    expect(() =>
      verifyReleaseApk({
        apkPath,
        variablesPath: variablesGradlePath,
        candidates: [{ path: '/sdk', source: 'ANDROID_HOME' }],
        ioOptions,
        platform: 'linux',
        run: (command) => {
          if (command === 'java') {
            return { status: 0, stdout: '', stderr: 'openjdk version "21.0.4" 2026-07-16' };
          }
          return {
            status: 1,
            stdout: '',
            stderr: 'DOES NOT VERIFY\nERROR: Missing META-INF/MANIFEST.MF',
          };
        },
      }),
    ).toThrow('DOES NOT VERIFY');
  });

  const realSigningTools = detectRealAndroidSigningTools();
  it.runIf(Boolean(realSigningTools))(
    'verifies a real signed APK with apksigner and aapt2 and rejects wrong certs, invalid manifests, unsigned, or tampered APKs',
    () => {
      const dir = createTempDirectory();
      const keystorePath = join(dir, 'release.jks');

      const keytoolResult = spawnSync(
        'keytool',
        [
          '-genkeypair',
          '-keystore',
          keystorePath,
          '-storepass',
          'turnleaf-test-pass',
          '-keypass',
          'turnleaf-test-pass',
          '-alias',
          'turnleaf',
          '-keyalg',
          'RSA',
          '-keysize',
          '2048',
          '-validity',
          '1',
          '-dname',
          'CN=Turnleaf Test',
        ],
        { encoding: 'utf8' },
      );
      expect(keytoolResult.status).toBe(0);

      const listResult = spawnSync(
        'keytool',
        ['-list', '-v', '-keystore', keystorePath, '-storepass', 'turnleaf-test-pass'],
        { encoding: 'utf8' },
      );
      expect(listResult.status).toBe(0);
      const colonCertMatch = /SHA256:\s*([0-9A-F:]{95})/i.exec(listResult.stdout);
      expect(colonCertMatch?.[1]).toBeTruthy();
      const testCertColonFingerprint = colonCertMatch[1];

      function buildAndSignApk(
        name,
        {
          packageName = EXPECTED_PACKAGE_NAME,
          versionCode = '282',
          versionName = '0.4.0+282',
          debuggable = false,
          allowBackup = false,
          permissions = ['android.permission.INTERNET'],
          providerXml = `<provider android:name="androidx.core.content.FileProvider" android:authorities="${packageName}.fileprovider" android:exported="false" android:grantUriPermissions="true" />`,
          sign = true,
        } = {},
      ) {
        const manifestPath = join(dir, `${name}-AndroidManifest.xml`);
        const unsignedPath = join(dir, `${name}-unsigned.apk`);
        const signedPath = join(dir, `${name}.apk`);

        const appAttrs = [];
        if (allowBackup !== null && allowBackup !== undefined) {
          appAttrs.push(`android:allowBackup="${allowBackup ? 'true' : 'false'}"`);
        }
        if (debuggable) {
          appAttrs.push('android:debuggable="true"');
        }
        const appAttrSuffix = appAttrs.length > 0 ? ` ${appAttrs.join(' ')}` : '';
        const permissionLines = permissions.map(
          (perm) => `  <uses-permission android:name="${perm}" />`,
        );

        writeFileSync(
          manifestPath,
          [
            `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${packageName}" android:versionCode="${versionCode}" android:versionName="${versionName}">`,
            '  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="36" />',
            ...permissionLines,
            providerXml
              ? `  <application${appAttrSuffix}>${providerXml}</application>`
              : `  <application${appAttrSuffix} />`,
            '</manifest>',
          ].join('\n'),
        );

        const linkResult = spawnSync(
          realSigningTools.aapt2Path,
          [
            'link',
            '-o',
            unsignedPath,
            '-I',
            realSigningTools.androidJarPath,
            '--manifest',
            manifestPath,
          ],
          { encoding: 'utf8' },
        );
        expect(linkResult.status).toBe(0);

        if (!sign) return unsignedPath;

        const signResult = spawnSync(
          realSigningTools.apksignerPath,
          [
            'sign',
            '--ks',
            keystorePath,
            '--ks-pass',
            'pass:turnleaf-test-pass',
            '--key-pass',
            'pass:turnleaf-test-pass',
            '--ks-key-alias',
            'turnleaf',
            '--min-sdk-version',
            '24',
            '--out',
            signedPath,
            unsignedPath,
          ],
          { encoding: 'utf8' },
        );
        expect(signResult.status).toBe(0);
        return signedPath;
      }

      const unsignedApkPath = buildAndSignApk('unsigned', { sign: false });
      expect(() =>
        verifyReleaseApk({
          apkPath: unsignedApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('APK signature verification failed');

      const signedApkPath = buildAndSignApk('app-release');
      const signedDigest = computeFileSha256(signedApkPath);
      writeFileSync(`${signedApkPath}.sha256`, `${signedDigest}  app-release.apk\n`);

      expect(() =>
        verifyReleaseApk({
          apkPath: signedApkPath,
          sha256FilePath: `${signedApkPath}.sha256`,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('APK signing certificate SHA-256 mismatch');

      const verifiedWithPinnedTestCert = verifyReleaseApk({
        apkPath: signedApkPath,
        sha256FilePath: `${signedApkPath}.sha256`,
        expectedCertSha256: testCertColonFingerprint,
        expectedVersionCode: 282,
        expectedVersionName: '0.4.0+282',
        variablesPath: variablesGradlePath,
      });
      expect(verifiedWithPinnedTestCert.sha256).toBe(signedDigest);
      expect(verifiedWithPinnedTestCert.minSdkVersion).toBe(24);
      expect(verifiedWithPinnedTestCert.packageName).toBe(EXPECTED_PACKAGE_NAME);
      expect(verifiedWithPinnedTestCert.versionCode).toBe(282);
      expect(verifiedWithPinnedTestCert.versionName).toBe('0.4.0+282');
      expect(verifiedWithPinnedTestCert.signerCertSha256).toBe(
        normalizeCertSha256(testCertColonFingerprint),
      );
      expect(verifiedWithPinnedTestCert.certificates).toContain('CN=Turnleaf Test');

      const verifiedWithAllowAnyCert = verifyReleaseApk({
        apkPath: signedApkPath,
        sha256FilePath: `${signedApkPath}.sha256`,
        allowAnyCert: true,
        variablesPath: variablesGradlePath,
      });
      expect(verifiedWithAllowAnyCert.versionCode).toBe(282);

      const cliPinnedRejectsEnvOverrides = spawnSync(
        process.execPath,
        [
          join(projectRoot, 'scripts', 'verify-release-apk.mjs'),
          '--apk',
          signedApkPath,
          '--sha256',
          signedDigest,
          '--sha256-file',
          `${signedApkPath}.sha256`,
          '--min-sdk-version',
          '24',
          '--cert-sha256',
          EXPECTED_RELEASE_CERT_SHA256,
          '--version-code',
          '282',
          '--version-name',
          '0.4.0+282',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            ANDROID_ALLOW_ANY_CERT: 'true',
            ANDROID_EXPECTED_CERT_SHA256: testCertColonFingerprint,
          },
        },
      );
      expect(cliPinnedRejectsEnvOverrides.status).toBe(1);
      expect(cliPinnedRejectsEnvOverrides.stderr).toContain(
        'APK signing certificate SHA-256 mismatch',
      );

      const debuggableApkPath = buildAndSignApk('debuggable', { debuggable: true });
      expect(() =>
        verifyReleaseApk({
          apkPath: debuggableApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('Release APK must not be debuggable');

      const wrongPackageApkPath = buildAndSignApk('wrong-pkg', {
        packageName: 'app.turnleaf.reader.debug',
      });
      expect(() =>
        verifyReleaseApk({
          apkPath: wrongPackageApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow(`expected ${EXPECTED_PACKAGE_NAME}, got app.turnleaf.reader.debug`);

      const defaultVersionApkPath = buildAndSignApk('default-version', {
        versionCode: '1',
        versionName: '0.4.0',
      });
      expect(() =>
        verifyReleaseApk({
          apkPath: defaultVersionApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('greater than 1');

      const extraPermissionApkPath = buildAndSignApk('extra-perm', {
        permissions: ['android.permission.INTERNET', 'android.permission.READ_EXTERNAL_STORAGE'],
      });
      expect(() =>
        verifyReleaseApk({
          apkPath: extraPermissionApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('Release APK declares unexpected permission(s)');

      const backupEnabledApkPath = buildAndSignApk('backup-enabled', {
        allowBackup: true,
      });
      expect(() =>
        verifyReleaseApk({
          apkPath: backupEnabledApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('Release APK must disable Android backup');

      const backupOmittedApkPath = buildAndSignApk('backup-omitted', {
        allowBackup: null,
      });
      expect(() =>
        verifyReleaseApk({
          apkPath: backupOmittedApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('Release APK must disable Android backup');

      const exportedProviderApkPath = buildAndSignApk('exported-provider', {
        providerXml: `<provider android:name="androidx.core.content.FileProvider" android:authorities="${EXPECTED_PACKAGE_NAME}.fileprovider" android:exported="true" android:grantUriPermissions="true" />`,
      });
      expect(() =>
        verifyReleaseApk({
          apkPath: exportedProviderApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('Release APK must not export content providers');

      const tamperedApkPath = join(dir, 'tampered.apk');
      const mutatedBytes = Buffer.from(readFileSync(signedApkPath));
      mutatedBytes[32] ^= 0xff;
      writeFileSync(tamperedApkPath, mutatedBytes);

      expect(() =>
        verifyReleaseApk({
          apkPath: tamperedApkPath,
          allowAnyCert: true,
          variablesPath: variablesGradlePath,
        }),
      ).toThrow('APK signature verification failed');
    },
    REAL_SIGNING_TEST_TIMEOUT_MS,
  );

  it('keeps release preflight deduplication, revision guards, shared verifier sparse-checkout, and provenance attestation gates wired in android-release.yml', () => {
    const workflowPath = join(projectRoot, '.github', 'workflows', 'android-release.yml');
    const workflow = readFileSync(workflowPath, 'utf8');
    const [beforePublish, publishSection] = workflow.split('\n  publish-github-release:\n');
    const [buildSection, attestSection] = (beforePublish ?? '').split('\n  attest-release-apk:\n');
    expect(buildSection).toBeTruthy();
    expect(attestSection).toBeTruthy();
    expect(publishSection).toBeTruthy();

    expect(buildSection).toContain('permissions:\n      contents: read');
    expect(buildSection).not.toContain('id-token: write');
    expect(buildSection).not.toContain('attestations: write');
    expect(buildSection).not.toContain('bundle_sha256');
    expect(buildSection).toContain(
      'already_released: ${{ steps.release_preflight.outputs.already_released }}',
    );
    expect(buildSection).toContain(
      'version_code: ${{ steps.release_version.outputs.version_code }}',
    );
    expect(buildSection).toContain(
      'version_name: ${{ steps.release_version.outputs.version_name }}',
    );
    expect(buildSection).toContain('apk_sha256: ${{ steps.stage_release.outputs.apk_sha256 }}');
    expect(buildSection).toContain('notes_sha256: ${{ steps.stage_release.outputs.notes_sha256 }}');
    expect(buildSection).toContain(
      'min_sdk_version: ${{ steps.stage_release.outputs.min_sdk_version }}',
    );

    const buildSteps = buildSection
      .split(/\n {6}- name: /)
      .slice(1)
      .map((chunk) => {
        const [name, ...rest] = chunk.split('\n');
        return { name: name.trim(), body: rest.join('\n') };
      });
    const buildStepNames = buildSteps.map((step) => step.name);

    expect(buildStepNames.slice(0, 4)).toEqual([
      'Check out source',
      'Confirm release revision is current master',
      'Set up Node.js',
      'Check for existing release',
    ]);
    const setupNodeStep = buildSteps[2];
    expect(setupNodeStep.body).toContain(
      "steps.confirm_current_master.outputs.is_current == 'true'",
    );
    expect(setupNodeStep.body).toContain('node-version-file: .nvmrc');
    const initialMasterCheckStep = buildSteps[1];
    expect(initialMasterCheckStep.name).toBe('Confirm release revision is current master');
    expect(initialMasterCheckStep.body).not.toContain('if:');
    expect(initialMasterCheckStep.body).toContain(
      'CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
    );
    const preSigningMasterCheckIndex = buildStepNames.indexOf(
      'Confirm release revision is current before signing',
    );
    expect(preSigningMasterCheckIndex).toBe(buildStepNames.indexOf('Restore signing key') - 1);
    expect(buildSteps[preSigningMasterCheckIndex].body).toContain(
      'CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
    );
    expect(buildStepNames.slice(-2)).toEqual([
      'Stage release artifacts and notes',
      'Upload staged release artifacts',
    ]);
    const stageReleaseStep = buildSteps.find(
      (step) => step.name === 'Stage release artifacts and notes',
    );
    expect(stageReleaseStep?.body).toContain('npm run android:verify-release --');
    expect(stageReleaseStep?.body).toContain(`--cert-sha256 ${EXPECTED_RELEASE_CERT_SHA256}`);
    expect(stageReleaseStep?.body).toContain('--version-code "$VERSION_CODE"');
    expect(stageReleaseStep?.body).toContain('--version-name "$VERSION_NAME"');
    expect(stageReleaseStep?.body).not.toContain('--allow-any-cert');
    expect(stageReleaseStep?.body).not.toContain('ANDROID_ALLOW_ANY_CERT');

    for (const step of buildSteps.slice(4)) {
      if (step.name === 'Clean up signing files') {
        expect(step.body).toContain('if: always()');
        continue;
      }
      expect(
        step.body,
        `Expected build-release-apk step "${step.name}" to guard against already_released`,
      ).toContain("steps.release_preflight.outputs.already_released != 'true'");
    }

    expect(attestSection).toContain("needs.build-release-apk.outputs.already_released != 'true'");
    expect(attestSection).toContain('contents: read');
    expect(attestSection).toContain('id-token: write');
    expect(attestSection).toContain('attestations: write');
    expect(attestSection).toContain(
      'bundle_sha256: ${{ steps.stage_bundle.outputs.bundle_sha256 }}',
    );
    expect(attestSection).not.toContain('actions/checkout');

    const attestStepEntries = attestSection
      .split(/\n {6}- name: /)
      .slice(1)
      .map((chunk) => {
        const [name, ...rest] = chunk.split('\n');
        return { name: name.trim(), body: rest.join('\n') };
      });
    expect(attestStepEntries.map((step) => step.name)).toEqual([
      'Download staged release artifacts',
      'Verify staged release artifacts',
      'Confirm release revision is current before attestation',
      'Attest release APK build provenance',
      'Stage provenance attestation bundle',
      'Upload release artifacts',
    ]);

    expect(publishSection).toContain("needs.build-release-apk.outputs.already_released != 'true'");
    expect(publishSection).toContain("needs.attest-release-apk.outputs.should_publish == 'true'");
    expect(publishSection).toContain(
      'EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
    );
    expect(publishSection).toContain('contents: write');
    expect(publishSection).toContain('attestations: read');

    const publishStepEntries = publishSection
      .split(/\n {6}- name: /)
      .slice(1)
      .map((chunk) => {
        const [name, ...rest] = chunk.split('\n');
        return { name: name.trim(), body: rest.join('\n') };
      });
    const publishSteps = publishStepEntries.map((step) => step.name);

    expect(publishSteps).toEqual([
      'Check out release helper',
      'Set up Node.js',
      'Download tested release artifacts',
      'Verify release provenance',
      'Verify APK provenance attestation',
      'Confirm release revision is still current master',
      'Publish GitHub release',
    ]);
    const prePublishMasterCheckStep = publishStepEntries.find(
      (step) => step.name === 'Confirm release revision is still current master',
    );
    expect(prePublishMasterCheckStep?.body).not.toContain('if:');
    expect(prePublishMasterCheckStep?.body).toContain(
      'CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
    );

    const sparseMatch = /sparse-checkout:\s*\|\n((?: {12}.+\n)+)/.exec(publishSection);
    expect(sparseMatch?.[1]).toBeTruthy();
    const sparsePaths = sparseMatch[1]
      .trim()
      .split('\n')
      .map((line) => line.trim());
    const { requiredPaths } = collectPublishSparseCheckoutClosure(projectRoot);
    expect([...sparsePaths].sort()).toEqual(requiredPaths);
    expect(sparsePaths).toEqual([
      '.nvmrc',
      'scripts/github-release.mjs',
      'scripts/verify-release-apk.mjs',
      'scripts/android-build.mjs',
      'scripts/check-capacitor-manifests.mjs',
      'scripts/capacitor-plugins.mjs',
      'scripts/check-android-sdk.mjs',
      'scripts/ios-sync.mjs',
      'scripts/run-command.mjs',
      'android/variables.gradle',
      'package.json',
    ]);

    const verifyProvenanceStep = publishStepEntries.find(
      (step) => step.name === 'Verify release provenance',
    );
    expect(verifyProvenanceStep?.body).toContain('node scripts/verify-release-apk.mjs');
    expect(verifyProvenanceStep?.body).toContain(`--cert-sha256 ${EXPECTED_RELEASE_CERT_SHA256}`);
    expect(verifyProvenanceStep?.body).toContain('--version-code "$VERSION_CODE"');
    expect(verifyProvenanceStep?.body).toContain('--version-name "$VERSION_NAME"');
    expect(verifyProvenanceStep?.body).not.toContain('--allow-any-cert');
    expect(verifyProvenanceStep?.body).not.toContain('ANDROID_ALLOW_ANY_CERT');
    expect(publishSection).not.toContain('find "$BUILD_TOOLS_DIR"');

    const isolatedCheckoutDir = createTempDirectory();
    for (const relativePath of sparsePaths) {
      const sourcePath = join(projectRoot, relativePath);
      const destinationPath = join(isolatedCheckoutDir, relativePath);
      mkdirSync(dirname(destinationPath), { recursive: true });
      cpSync(sourcePath, destinationPath);
    }

    const sparseProbe = spawnSync(
      process.execPath,
      [join(isolatedCheckoutDir, 'scripts', 'verify-release-apk.mjs'), 'missing-release.apk'],
      {
        cwd: isolatedCheckoutDir,
        encoding: 'utf8',
      },
    );
    expect(sparseProbe.status).toBe(1);
    expect(sparseProbe.stderr).toContain('Release APK not found');
    expect(sparseProbe.stderr).not.toContain('ERR_MODULE_NOT_FOUND');

    const githubReleaseProbe = spawnSync(
      process.execPath,
      [join(isolatedCheckoutDir, 'scripts', 'github-release.mjs')],
      {
        cwd: isolatedCheckoutDir,
        encoding: 'utf8',
      },
    );
    expect(githubReleaseProbe.status).toBe(1);
    expect(githubReleaseProbe.stderr).toContain(
      'Usage: node scripts/github-release.mjs <preflight|publish>',
    );
    expect(githubReleaseProbe.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  });
});
