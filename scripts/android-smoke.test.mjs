import { describe, expect, it, vi } from 'vitest';
import {
  collectProcessDiagnostics,
  main,
  readPid,
  readProcessPid,
  redactDiagnostics,
} from './android-smoke.mjs';

function pidofMissingError() {
  const error = new Error('Command failed: adb -s emulator-5554 shell pidof app.turnleaf.reader');
  error.code = 1;
  error.stdout = '';
  error.stderr = '';
  return error;
}

describe('Android smoke check', () => {
  it('passes when the launched process stays alive and resumed across the 3s window', async () => {
    const exec = vi.fn(async (_cmd, args) => {
      const joined = args.join(' ');
      if (
        joined.endsWith(
          'shell am start -S -W -n app.turnleaf.reader.debug/app.turnleaf.reader.MainActivity',
        )
      ) {
        return { stdout: 'Starting: Intent\nStatus: ok\nWaitTime: 120\n', stderr: '' };
      }
      if (joined.endsWith('shell pidof app.turnleaf.reader.debug')) {
        return { stdout: '4242\n', stderr: '' };
      }
      if (joined.endsWith('shell dumpsys activity activities')) {
        return {
          stdout:
            '  topResumedActivity=ActivityRecord{123 u0 app.turnleaf.reader.debug/.MainActivity t9}\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });
    const log = vi.fn();

    await main({
      apkPath: '/tmp/app-debug.apk',
      resetData: true,
      serial: 'emulator-5554',
      exec,
      resolveSerial: async () => 'emulator-5554',
      wait: async () => undefined,
      checkAccess: async () => undefined,
      log,
    });

    expect(log).toHaveBeenCalledWith(
      'Android smoke check passed for app.turnleaf.reader.debug (pid 4242).',
    );
  });

  it('treats an absent Android process as a crash candidate', async () => {
    const adb = vi.fn().mockRejectedValue({ code: 1, stderr: '' });
    await expect(readProcessPid(adb, 'app.turnleaf.reader.debug')).resolves.toBe('');
    expect(adb).toHaveBeenCalledWith('shell', 'pidof', 'app.turnleaf.reader.debug');
  });

  it('preserves adb failures when stderr indicates a transport error', async () => {
    const failure = { code: 1, stderr: 'adb: device offline' };
    await expect(
      readProcessPid(vi.fn().mockRejectedValue(failure), 'app.turnleaf.reader.debug'),
    ).rejects.toBe(failure);
  });

  it('redacts API credentials from smoke diagnostics', () => {
    expect(redactDiagnostics('x-api-key: example-key')).toBe('x-api-key: [REDACTED]');
    expect(redactDiagnostics('Authorization: Bearer example-token')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
  });

  it('collects exit-info, crash, and ActivityManager diagnostics when pidof exits 1 for an absent process', async () => {
    let pidChecks = 0;
    const exec = vi.fn(async (_cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('shell am start')) {
        return { stdout: 'Status: ok\n', stderr: '' };
      }
      if (joined.endsWith('shell pidof app.turnleaf.reader.debug')) {
        pidChecks += 1;
        if (pidChecks === 1) {
          return { stdout: '4242\n', stderr: '' };
        }
        throw pidofMissingError();
      }
      if (joined.endsWith('shell dumpsys activity activities')) {
        return {
          stdout:
            '  topResumedActivity=ActivityRecord{999 u0 com.google.android.apps.nexuslauncher/.NexusLauncherActivity t1}\n',
          stderr: '',
        };
      }
      if (joined.endsWith('shell dumpsys activity exit-info app.turnleaf.reader.debug')) {
        return {
          stdout: 'ApplicationExitInfo #0: reason=REASON_LOW_MEMORY (3) status=0',
          stderr: '',
        };
      }
      if (joined.endsWith('logcat -d -b crash -t 80')) {
        return { stdout: '', stderr: '' };
      }
      if (joined.endsWith('logcat -d -b main,system -t 500')) {
        return {
          stdout: [
            '12-01 08:00:20.100  1000  1200 I ActivityManager: Process app.turnleaf.reader.debug (pid 4242) has died: fg TOP',
            '12-01 08:00:20.105  2000  2000 I UnrelatedTag: ignored line',
          ].join('\n'),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(
      main({
        apkPath: '/tmp/app-debug.apk',
        serial: 'emulator-5554',
        exec,
        resolveSerial: async () => 'emulator-5554',
        wait: async () => undefined,
        checkAccess: async () => undefined,
      }),
    ).rejects.toThrow(
      /firstPid=4242 currentPid=none resumed=false active=topResumedActivity=ActivityRecord\{999 u0 com\.google\.android\.apps\.nexuslauncher\/\.NexusLauncherActivity t1\}[\s\S]*REASON_LOW_MEMORY[\s\S]*Process app\.turnleaf\.reader\.debug \(pid 4242\) has died/,
    );
  });

  it('supports string-returning adb helpers in readPid and collectProcessDiagnostics, redacts credentials, and rethrows transport errors', async () => {
    const stringAdb = vi.fn(async (...args) => {
      const joined = args.join(' ');
      if (joined === 'shell pidof app.turnleaf.reader.debug') {
        throw pidofMissingError();
      }
      if (joined === 'shell dumpsys activity exit-info app.turnleaf.reader.debug') {
        return 'ApplicationExitInfo #0: reason=REASON_CRASH_NATIVE (5)';
      }
      if (joined === 'logcat -d -b crash -t 80') {
        return 'Fatal signal 11 (SIGSEGV) x-api-key: example-key';
      }
      return '12-01 08:00:21.000  1000  1200 E chromium: Render process gone Authorization: Bearer example-token';
    });

    await expect(readPid(stringAdb, 'app.turnleaf.reader.debug')).resolves.toBe('');
    await expect(collectProcessDiagnostics(stringAdb, 'app.turnleaf.reader.debug')).resolves.toBe(
      [
        'Exit info:\nApplicationExitInfo #0: reason=REASON_CRASH_NATIVE (5)',
        'Crash log:\nFatal signal 11 (SIGSEGV) x-api-key: [REDACTED]',
        'Process log:\n12-01 08:00:21.000  1000  1200 E chromium: Render process gone Authorization: Bearer [REDACTED]',
      ].join('\n\n'),
    );

    const adbError = new Error('adb failed');
    adbError.code = 1;
    adbError.stderr = 'adb: device offline';
    const brokenAdb = vi.fn(async () => {
      throw adbError;
    });

    await expect(readPid(brokenAdb, 'app.turnleaf.reader.debug')).rejects.toBe(adbError);
  });
});
