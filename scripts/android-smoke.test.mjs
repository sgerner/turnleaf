import { expect, it, vi } from 'vitest';
import { readProcessPid, redactDiagnostics } from './android-smoke.mjs';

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
