import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { AUDIT_TIMEOUT_MS, auditArguments, npmExecutable, runAudit } from './security-audit.mjs';

describe('security audit command', () => {
  it('uses the platform npm executable', () => {
    expect(npmExecutable('linux')).toBe('npm');
    expect(npmExecutable('win32')).toBe('npm.cmd');
  });

  it('isolates npm configuration and skips lifecycle scripts', () => {
    expect(auditArguments('/tmp/turnleaf-audit.npmrc')).toEqual([
      'audit',
      '--omit=dev',
      '--ignore-scripts',
      '--userconfig',
      '/tmp/turnleaf-audit.npmrc',
    ]);
  });
  it('includes build tools and gates high or critical findings in the full audit', () => {
    expect(auditArguments('/tmp/turnleaf-audit.npmrc', true)).toEqual([
      'audit',
      '--include=dev',
      '--audit-level=high',
      '--ignore-scripts',
      '--userconfig',
      '/tmp/turnleaf-audit.npmrc',
    ]);
  });

  it('bounds production and full audit commands with timeoutMs and cleans up temporary config on timeout', async () => {
    const runSpy = vi.fn().mockResolvedValue(undefined);
    await runAudit({ cwd: '/repo', run: runSpy });

    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(runSpy.mock.calls[0][2]).toMatchObject({
      cwd: '/repo',
      label: 'npm audit production dependencies',
      timeoutMs: AUDIT_TIMEOUT_MS,
    });
    expect(runSpy.mock.calls[1][2]).toMatchObject({
      cwd: '/repo',
      label: 'npm audit all dependencies',
      timeoutMs: AUDIT_TIMEOUT_MS,
    });

    let capturedUserConfigPath;
    const hungSpawn = vi.fn((_cmd, args) => {
      capturedUserConfigPath = args[args.indexOf('--userconfig') + 1];
      const child = new EventEmitter();
      child.kill = vi.fn((signal) => {
        queueMicrotask(() => child.emit('exit', null, signal));
      });
      return child;
    });

    await expect(runAudit({ spawnImpl: hungSpawn, timeoutMs: 20 })).rejects.toThrow(
      'npm audit production dependencies timed out after 20ms',
    );
    expect(capturedUserConfigPath).toBeTruthy();
    expect(existsSync(capturedUserConfigPath)).toBe(false);
  });
});
