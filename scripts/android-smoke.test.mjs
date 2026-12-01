import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  REDACTED_DIAGNOSTIC_FILES,
  main as runSmoke,
  redactDiagnostics,
} from './android-smoke.mjs';

const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pidofExitOne() {
  return Object.assign(new Error('Command failed: adb shell pidof app.turnleaf.reader.debug'), {
    code: 1,
    killed: false,
    signal: null,
    stdout: '',
    stderr: '',
  });
}

describe('Android smoke check', () => {
  it('catches initial pidof exit code 1 and includes redacted crash logcat in the error', async () => {
    const calls = [];
    const execFileImpl = vi.fn(async (_cmd, args) => {
      calls.push(args);
      const subcommand = args.slice(2).join(' ');
      if (
        subcommand ===
        'shell am start -S -W -n app.turnleaf.reader.debug/app.turnleaf.reader.MainActivity'
      ) {
        return { stdout: 'Starting: Intent\nStatus: ok\n', stderr: '' };
      }
      if (subcommand === 'shell pidof app.turnleaf.reader.debug') {
        throw pidofExitOne();
      }
      if (subcommand === 'shell dumpsys activity activities') {
        return { stdout: '', stderr: '' };
      }
      if (subcommand === 'logcat -d -b crash -t 60') {
        return {
          stdout:
            'AndroidRuntime: FATAL EXCEPTION: main\nx-api-key: turnleaf-ci-only\njava.lang.RuntimeException: boom\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(
      runSmoke({
        apkPath: '/tmp/app-debug.apk',
        packageName: 'app.turnleaf.reader.debug',
        serial: 'emulator-5554',
        diagnosticsDir: '',
        execFileImpl,
        accessImpl: async () => {},
        resolveSerial: async () => 'emulator-5554',
        sleep: async () => {},
      }),
    ).rejects.toThrow(
      /Android app app\.turnleaf\.reader\.debug did not stay in the foreground\.\nAndroidRuntime: FATAL EXCEPTION: main\nx-api-key: \[REDACTED\]\njava\.lang\.RuntimeException: boom/,
    );

    expect(calls).toContainEqual([
      '-s',
      'emulator-5554',
      'logcat',
      '-d',
      '-b',
      'crash',
      '-t',
      '60',
    ]);
  });

  it('catches post-delay pidof exit code 1 and saves redacted diagnostics without raw screenshots by default', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'turnleaf-smoke-diag-'));
    try {
      let pidofCalls = 0;
      const adbCommands = [];
      const execFileImpl = vi.fn(async (_cmd, args) => {
        const subcommand = args.slice(2).join(' ');
        adbCommands.push(subcommand);
        if (
          subcommand ===
          'shell am start -S -W -n app.turnleaf.reader/app.turnleaf.reader.MainActivity'
        ) {
          return { stdout: 'Status: ok\n', stderr: '' };
        }
        if (subcommand === 'shell pidof app.turnleaf.reader') {
          pidofCalls += 1;
          if (pidofCalls === 1) return { stdout: '4242\n', stderr: '' };
          throw pidofExitOne();
        }
        if (subcommand === 'shell dumpsys activity activities') {
          return { stdout: '', stderr: '' };
        }
        if (
          subcommand === 'logcat -d -b crash -t 60' ||
          subcommand === 'logcat -d -b crash -t 80'
        ) {
          return { stdout: 'Fatal signal 11 (SIGSEGV), key=turnleaf-ci-only\n', stderr: '' };
        }
        if (subcommand === 'logcat -d -t 500') {
          return { stdout: '{"headers":{"x-api-key":"secret-value"}}\n', stderr: '' };
        }
        if (subcommand === 'shell dumpsys connectivity') {
          return { stdout: 'NetworkAgentInfo WIFI CONNECTED/CONNECTED\n', stderr: '' };
        }
        if (subcommand === 'exec-out screencap -p') {
          return { stdout: pngHeader, stderr: Buffer.alloc(0) };
        }
        return { stdout: '', stderr: '' };
      });

      await expect(
        runSmoke({
          apkPath: '/tmp/app-release.apk',
          packageName: 'app.turnleaf.reader',
          serial: 'emulator-5554',
          diagnosticsDir: tempDir,
          allowAttachedDevice: false,
          includeScreenshot: false,
          execFileImpl,
          accessImpl: async () => {},
          resolveSerial: async () => 'emulator-5554',
          sleep: async () => {},
        }),
      ).rejects.toThrow(/Fatal signal 11 \(SIGSEGV\), key=\[REDACTED\]/);

      const writtenFiles = (await readdir(tempDir)).sort();
      expect(writtenFiles).toEqual([...REDACTED_DIAGNOSTIC_FILES].sort());
      expect(writtenFiles).not.toContain('screencap.png');
      expect(adbCommands).not.toContain('exec-out screencap -p');

      const logcat = await readFile(join(tempDir, 'logcat.txt'), 'utf8');
      const crashLogcat = await readFile(join(tempDir, 'crash-logcat.txt'), 'utf8');
      const connectivity = await readFile(join(tempDir, 'connectivity.txt'), 'utf8');
      const webViewState = await readFile(join(tempDir, 'webview-state.json'), 'utf8');

      expect(logcat).toContain('"x-api-key":"[REDACTED]"');
      expect(logcat).not.toContain('secret-value');
      expect(crashLogcat).not.toContain('turnleaf-ci-only');
      expect(connectivity).toContain('WIFI CONNECTED');
      expect(webViewState).not.toContain('turnleaf-ci-only');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('requires explicit opt-in for attached-device diagnostics and local raw screenshots', async () => {
    const blockedDir = await mkdtemp(join(tmpdir(), 'turnleaf-smoke-device-blocked-'));
    const optedInDir = await mkdtemp(join(tmpdir(), 'turnleaf-smoke-device-optin-'));
    try {
      const blockedCommands = [];
      const blockedExec = vi.fn(async (_cmd, args) => {
        const subcommand = args.slice(2).join(' ');
        blockedCommands.push(subcommand);
        if (subcommand.startsWith('shell am start')) {
          return { stdout: 'Status: ok\n', stderr: '' };
        }
        if (subcommand === 'shell pidof app.turnleaf.reader.debug') {
          throw pidofExitOne();
        }
        return { stdout: '', stderr: '' };
      });

      await expect(
        runSmoke({
          apkPath: '/tmp/app-debug.apk',
          packageName: 'app.turnleaf.reader.debug',
          serial: 'R5CT123456A',
          diagnosticsDir: blockedDir,
          allowAttachedDevice: false,
          includeScreenshot: true,
          execFileImpl: blockedExec,
          accessImpl: async () => {},
          resolveSerial: async () => 'R5CT123456A',
          sleep: async () => {},
        }),
      ).rejects.toThrow('Android app app.turnleaf.reader.debug did not stay in the foreground.');

      expect(await readdir(blockedDir)).toEqual([]);
      expect(blockedCommands).not.toContain('logcat -d -b crash -t 60');
      expect(blockedCommands).not.toContain('logcat -d -t 500');
      expect(blockedCommands).not.toContain('exec-out screencap -p');

      const optedInExec = vi.fn(async (_cmd, args) => {
        const subcommand = args.slice(2).join(' ');
        if (subcommand.startsWith('shell am start')) {
          return { stdout: 'Status: ok\n', stderr: '' };
        }
        if (subcommand === 'shell pidof app.turnleaf.reader.debug') {
          throw pidofExitOne();
        }
        if (subcommand === 'exec-out screencap -p') {
          return { stdout: pngHeader, stderr: Buffer.alloc(0) };
        }
        return { stdout: 'x-api-key=device-secret\n', stderr: '' };
      });

      await expect(
        runSmoke({
          apkPath: '/tmp/app-debug.apk',
          packageName: 'app.turnleaf.reader.debug',
          serial: 'R5CT123456A',
          diagnosticsDir: optedInDir,
          allowAttachedDevice: true,
          includeScreenshot: true,
          execFileImpl: optedInExec,
          accessImpl: async () => {},
          resolveSerial: async () => 'R5CT123456A',
          sleep: async () => {},
        }),
      ).rejects.toThrow(/x-api-key=\[REDACTED\]/);

      const optedInFiles = (await readdir(optedInDir)).sort();
      expect(optedInFiles).toEqual([...REDACTED_DIAGNOSTIC_FILES, 'screencap.png'].sort());
      const screencap = await readFile(join(optedInDir, 'screencap.png'));
      expect(Buffer.compare(screencap, pngHeader)).toBe(0);
    } finally {
      await rm(blockedDir, { recursive: true, force: true });
      await rm(optedInDir, { recursive: true, force: true });
    }
  });

  it('rethrows adb transport errors when pidof fails with stderr output', async () => {
    const execFileImpl = vi.fn(async (_cmd, args) => {
      const subcommand = args.slice(2).join(' ');
      if (subcommand.startsWith('shell am start')) {
        return { stdout: 'Status: ok\n', stderr: '' };
      }
      if (subcommand === 'shell pidof app.turnleaf.reader.debug') {
        throw Object.assign(new Error('adb: device offline'), {
          code: 1,
          killed: false,
          signal: null,
          stdout: '',
          stderr: 'adb: device offline\n',
        });
      }
      return { stdout: '', stderr: '' };
    });

    await expect(
      runSmoke({
        apkPath: '/tmp/app-debug.apk',
        packageName: 'app.turnleaf.reader.debug',
        serial: 'emulator-5554',
        diagnosticsDir: '',
        execFileImpl,
        accessImpl: async () => {},
        resolveSerial: async () => 'emulator-5554',
        sleep: async () => {},
      }),
    ).rejects.toThrow('adb: device offline');
  });

  it('passes when process stays alive with matching PID and resumed activity', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const execFileImpl = vi.fn(async (_cmd, args) => {
        const subcommand = args.slice(2).join(' ');
        if (subcommand.startsWith('shell am start')) {
          return { stdout: 'Status: ok\n', stderr: '' };
        }
        if (subcommand === 'shell pidof app.turnleaf.reader.debug') {
          return { stdout: '9101\n', stderr: '' };
        }
        if (subcommand === 'shell dumpsys activity activities') {
          return {
            stdout:
              '  topResumedActivity=ActivityRecord{123 u0 app.turnleaf.reader.debug/app.turnleaf.reader.MainActivity t9}\n',
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      });

      await expect(
        runSmoke({
          apkPath: '/tmp/app-debug.apk',
          packageName: 'app.turnleaf.reader.debug',
          serial: 'emulator-5554',
          diagnosticsDir: '',
          execFileImpl,
          accessImpl: async () => {},
          resolveSerial: async () => 'emulator-5554',
          sleep: async () => {},
        }),
      ).resolves.toBeUndefined();
      expect(redactDiagnostics('x-api-key: top-secret')).toBe('x-api-key: [REDACTED]');
    } finally {
      logSpy.mockRestore();
    }
  });
});
