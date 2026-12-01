import { access, mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isEmulatorSerial, resolveDeviceSerial } from './android-device.mjs';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const defaultApkPath = resolve(
  projectRoot,
  process.env.ANDROID_APK_PATH || 'android/app/build/outputs/apk/debug/app-debug.apk',
);
const defaultPackageName = process.env.ANDROID_PACKAGE_NAME || 'app.turnleaf.reader.debug';
const SCREENSHOT_MAX_BUFFER = 25 * 1024 * 1024;

export const REDACTED_DIAGNOSTIC_FILES = Object.freeze([
  'crash-logcat.txt',
  'logcat.txt',
  'connectivity.txt',
  'webview-state.json',
]);

const run = promisify(execFile);

export function isTruthyEnv(value) {
  return /^(?:1|true)$/i.test(String(value ?? '').trim());
}

export function canCaptureDeviceDiagnostics(
  serial,
  { allowAttachedDevice = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE) } = {},
) {
  if (!serial) return false;
  return isEmulatorSerial(serial) || Boolean(allowAttachedDevice);
}

export function redactDiagnostics(value) {
  return String(value ?? '')
    .replace(/\\"x-api-key\\"[ \t]*:[ \t]*\\"[^\\"]*\\"/gi, '\\"x-api-key\\":\\"[REDACTED]\\"')
    .replace(/"x-api-key"[ \t]*:[ \t]*"[^"]*"/gi, '"x-api-key":"[REDACTED]"')
    .replace(/'x-api-key'[ \t]*:[ \t]*'[^']*'/gi, "'x-api-key':'[REDACTED]'")
    .replace(/(\bx-api-key\b[ \t]*[:=][ \t]*)(?!\[REDACTED\])([^\s"',;}\]]+)/gi, '$1[REDACTED]')
    .replace(
      /(\bauthorization\b[ \t]*:[ \t]*bearer[ \t]+)(?!\[REDACTED\])([^\s"',;}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/([?&]apiKey=)(?!\[REDACTED\])([^&\s"'#]+)/gi, '$1[REDACTED]')
    .replace(/turnleaf-ci-only/gi, '[REDACTED]');
}

export async function readProcessPid(adb, packageName) {
  try {
    return (await adb('shell', 'pidof', packageName)).stdout.trim();
  } catch (error) {
    if (
      (error?.code === 1 || error?.code === '1') &&
      !error?.killed &&
      !error?.signal &&
      !String(error?.stderr ?? '').trim()
    ) {
      return '';
    }
    throw error;
  }
}

export async function captureSmokeDiagnostics({
  diagnosticsDir,
  serial,
  packageName,
  error,
  allowAttachedDevice = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE),
  includeScreenshot = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT),
  execFileImpl = run,
}) {
  if (!diagnosticsDir || !canCaptureDeviceDiagnostics(serial, { allowAttachedDevice })) return;
  const targetDir = resolve(diagnosticsDir);
  await mkdir(targetDir, { recursive: true });
  const adbText = async (...args) =>
    redactDiagnostics(
      (
        await execFileImpl('adb', ['-s', serial, ...args], {
          timeout: 20_000,
          maxBuffer: 10 * 1024 * 1024,
        }).catch(() => ({ stdout: '' }))
      ).stdout.trim(),
    );

  const [crashLogcat, fullLogcat, connectivity] = await Promise.all([
    adbText('logcat', '-d', '-b', 'crash', '-t', '80'),
    adbText('logcat', '-d', '-t', '500'),
    adbText('shell', 'dumpsys', 'connectivity'),
  ]);

  await Promise.all([
    writeFile(join(targetDir, 'crash-logcat.txt'), `${crashLogcat}\n`, 'utf8'),
    writeFile(join(targetDir, 'logcat.txt'), `${fullLogcat}\n`, 'utf8'),
    writeFile(join(targetDir, 'connectivity.txt'), `${connectivity}\n`, 'utf8'),
    writeFile(
      join(targetDir, 'webview-state.json'),
      `${redactDiagnostics(
        JSON.stringify(
          {
            connected: false,
            packageName,
            serial,
            error: redactDiagnostics(error?.stack || error?.message || error),
          },
          null,
          2,
        ),
      )}\n`,
      'utf8',
    ),
  ]);

  if (includeScreenshot) {
    const screenshot = await execFileImpl('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
      encoding: 'buffer',
      timeout: 20_000,
      maxBuffer: SCREENSHOT_MAX_BUFFER,
    }).catch(() => null);
    if (screenshot?.stdout?.length) {
      await writeFile(join(targetDir, 'screencap.png'), Buffer.from(screenshot.stdout));
    }
  }
}

export async function main({
  apkPath = defaultApkPath,
  packageName = defaultPackageName,
  resetData = false,
  serial = process.env.ANDROID_SERIAL,
  diagnosticsDir = process.env.ANDROID_DIAGNOSTICS_DIR,
  captureDiagnostics = true,
  allowAttachedDevice = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE),
  includeScreenshot = isTruthyEnv(process.env.ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT),
  execFileImpl = run,
  accessImpl = access,
  resolveSerial = resolveDeviceSerial,
  sleep = delay,
  waitMs = 3_000,
} = {}) {
  const targetApkPath = resolve(apkPath);
  const activity = `${packageName}/app.turnleaf.reader.MainActivity`;
  const targetSerial = await resolveSerial({ requestedSerial: serial });
  const allowDeviceCapture = canCaptureDeviceDiagnostics(targetSerial, { allowAttachedDevice });
  const adb = (...args) => execFileImpl('adb', ['-s', targetSerial, ...args], { timeout: 90_000 });

  try {
    await accessImpl(targetApkPath);
    await adb('wait-for-device');
    await adb('install', '-r', targetApkPath);
    if (resetData) await adb('shell', 'pm', 'clear', packageName);
    const launch = await adb('shell', 'am', 'start', '-S', '-W', '-n', activity);
    if (!/^Status: ok\s*$/m.test(launch.stdout) || /^(Error|Exception):/m.test(launch.stdout)) {
      throw new Error(
        `Android failed to launch ${activity}: ${redactDiagnostics(launch.stdout.trim())}`,
      );
    }
    const firstPid = await readProcessPid(adb, packageName);
    await sleep(waitMs);
    const appProcess = await readProcessPid(adb, packageName);
    const { stdout: activities } = await adb('shell', 'dumpsys', 'activity', 'activities');
    const resumed = activities
      .split('\n')
      .some(
        (line) =>
          /(?:topResumedActivity|mResumedActivity)/.test(line) && line.includes(packageName + '/'),
      );
    if (!firstPid || !appProcess || firstPid !== appProcess || !resumed) {
      const crashes = allowDeviceCapture
        ? (await adb('logcat', '-d', '-b', 'crash', '-t', '60').catch(() => ({ stdout: '' })))
            .stdout
        : '';
      const redactedCrashes = redactDiagnostics(crashes.trim());
      throw new Error(
        redactedCrashes
          ? `Android app ${packageName} did not stay in the foreground.\n${redactedCrashes}`
          : `Android app ${packageName} did not stay in the foreground.`,
      );
    }
    console.log(`Android smoke check passed for ${packageName} (pid ${appProcess}).`);
  } catch (error) {
    if (captureDiagnostics && diagnosticsDir && allowDeviceCapture) {
      await captureSmokeDiagnostics({
        diagnosticsDir,
        serial: targetSerial,
        packageName,
        error,
        allowAttachedDevice,
        includeScreenshot,
        execFileImpl,
      }).catch(() => {});
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(redactDiagnostics(error.message));
    process.exitCode = 1;
  });
}
