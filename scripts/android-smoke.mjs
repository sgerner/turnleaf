import { access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { resolveDeviceSerial } from './android-device.mjs';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const defaultApkPath = resolve(
  projectRoot,
  process.env.ANDROID_APK_PATH || 'android/app/build/outputs/apk/debug/app-debug.apk',
);
const defaultPackageName = process.env.ANDROID_PACKAGE_NAME || 'app.turnleaf.reader.debug';

const run = promisify(execFile);

function readStdout(result) {
  return (typeof result === 'string' ? result : (result?.stdout ?? '')).trim();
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
    return readStdout(await adb('shell', 'pidof', packageName));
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

export const readPid = readProcessPid;

export async function collectProcessDiagnostics(adb, packageName) {
  const [exitInfo, crashes, processEvents] = await Promise.all([
    adb('shell', 'dumpsys', 'activity', 'exit-info', packageName)
      .then(readStdout)
      .catch(() => ''),
    adb('logcat', '-d', '-b', 'crash', '-t', '80')
      .then(readStdout)
      .catch(() => ''),
    adb('logcat', '-d', '-b', 'main,system', '-t', '500')
      .then((result) =>
        readStdout(result)
          .split('\n')
          .filter(
            (line) =>
              line.includes(packageName) ||
              line.includes('ActivityManager') ||
              line.includes('AndroidRuntime') ||
              line.includes('WindowManager') ||
              line.includes('Capacitor') ||
              line.includes('WebView') ||
              line.includes('chromium') ||
              line.includes('lowmemorykiller') ||
              line.includes('lmkd'),
          )
          .slice(-40)
          .join('\n')
          .trim(),
      )
      .catch(() => ''),
  ]);
  return redactDiagnostics(
    [
      exitInfo ? `Exit info:\n${exitInfo}` : '',
      crashes ? `Crash log:\n${crashes}` : '',
      processEvents ? `Process log:\n${processEvents}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
  );
}

export async function main({
  apkPath = defaultApkPath,
  packageName = defaultPackageName,
  resetData = false,
  serial = process.env.ANDROID_SERIAL,
  exec = run,
  resolveSerial = resolveDeviceSerial,
  wait = delay,
  checkAccess = access,
  log = console.log,
} = {}) {
  const targetApkPath = resolve(apkPath);
  const activity = `${packageName}/app.turnleaf.reader.MainActivity`;
  const targetSerial = await resolveSerial({ requestedSerial: serial });
  const adb = (...args) => exec('adb', ['-s', targetSerial, ...args], { timeout: 90_000 });

  await checkAccess(targetApkPath);
  await adb('wait-for-device');
  await adb('install', '-r', targetApkPath);
  if (resetData) await adb('shell', 'pm', 'clear', packageName);
  const launch = await adb('shell', 'am', 'start', '-S', '-W', '-n', activity);
  if (!/^Status: ok\s*$/m.test(launch.stdout) || /^(Error|Exception):/m.test(launch.stdout)) {
    throw new Error(
      `Android failed to launch ${activity}: ${redactDiagnostics(launch.stdout).trim()}`,
    );
  }
  const firstPid = await readProcessPid(adb, packageName);
  await wait(3_000);
  const appProcess = await readProcessPid(adb, packageName);
  const { stdout: activities } = await adb('shell', 'dumpsys', 'activity', 'activities');
  const resumedLines = activities
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /(?:topResumedActivity|mResumedActivity)/.test(line));
  const resumed = resumedLines.some((line) => line.includes(packageName + '/'));
  if (!firstPid || !appProcess || firstPid !== appProcess || !resumed) {
    const processDiagnostics = await collectProcessDiagnostics(adb, packageName);
    const activeSummary =
      !resumed && resumedLines.length > 0 ? ` active=${resumedLines.join(' | ')}` : '';
    const summary = `firstPid=${firstPid || 'none'} currentPid=${appProcess || 'none'} resumed=${resumed}${activeSummary}`;
    const details = redactDiagnostics([summary, processDiagnostics].filter(Boolean).join('\n\n'));
    throw new Error(`Android app ${packageName} did not stay in the foreground.\n${details}`);
  }
  log(`Android smoke check passed for ${packageName} (pid ${appProcess}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
