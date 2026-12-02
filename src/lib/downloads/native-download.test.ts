// @vitest-environment node

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  body: new Uint8Array(),
  deleted: [] as string[],
  renamed: false,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    convertFileSrc: (value: string) => `web://${value}`,
  },
}));

vi.mock('@capacitor/file-transfer', () => ({
  FileTransfer: {
    downloadFile: vi.fn(),
    addListener: vi.fn(),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    stat: vi.fn(),
    mkdir: vi.fn(),
    getUri: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    readdir: vi.fn(),
    rename: vi.fn(),
    deleteFile: vi.fn(),
    rmdir: vi.fn(),
  },
}));

import { FileTransfer } from '@capacitor/file-transfer';
import { Filesystem } from '@capacitor/filesystem';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import {
  bookDownloadPath,
  cacheCover,
  clearCoverCache,
  clearDownloadedBooks,
  deleteDownloadedEpub,
  downloadEpub,
  EPUB_CONNECT_TIMEOUT_MS,
  EPUB_READ_TIMEOUT_MS,
  isServerBookDownloadPath,
  isServerBookFileName,
  listDownloadedEpubs,
  resolveCoverCacheKey,
  verifyDownloadedEpub,
} from './native-download';

function encoded(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

beforeEach(() => {
  clearDiagnostics();
  native.body = new TextEncoder().encode(`<html>${'server error '.repeat(20)}</html>`);
  native.deleted = [];
  native.renamed = false;
  vi.mocked(FileTransfer.downloadFile)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(FileTransfer.addListener)
    .mockReset()
    .mockResolvedValue({ remove: vi.fn(async () => {}) });
  vi.mocked(Filesystem.mkdir).mockReset().mockResolvedValue(undefined);
  vi.mocked(Filesystem.readdir).mockReset().mockResolvedValue({ files: [] });
  vi.mocked(Filesystem.rmdir).mockReset().mockResolvedValue(undefined);
  vi.mocked(Filesystem.rename)
    .mockReset()
    .mockImplementation(async () => {
      native.renamed = true;
    });
  vi.mocked(Filesystem.deleteFile)
    .mockReset()
    .mockImplementation(async ({ path }) => {
      native.deleted.push(path);
    });
  vi.mocked(Filesystem.getUri)
    .mockReset()
    .mockImplementation(async ({ path }) => ({
      uri: `file://${path}`,
    }));
  vi.mocked(Filesystem.stat)
    .mockReset()
    .mockImplementation(async ({ path }) => {
      if (path === 'books') throw new Error('missing directory');
      return {
        type: 'file',
        size: native.body.length,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
  vi.mocked(Filesystem.readFile)
    .mockReset()
    .mockImplementation(async ({ offset = 0, length = -1 }) => ({
      data: encoded(native.body.slice(offset, length > 0 ? offset + length : undefined)),
    }));
  vi.mocked(Filesystem.writeFile)
    .mockReset()
    .mockImplementation(async ({ data }) => {
      if (typeof data === 'string') {
        const binary = atob(data);
        native.body = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      }
      return { uri: 'file://books/written.epub' };
    });
});

afterEach(() => vi.useRealTimers());

describe('native EPUB download boundary', () => {
  it.each([
    { code: 'OS-PLUG-FLTR-0008' },
    {
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 503, body: 'private book title', source: 'https://private.example' },
    },
  ])('retries a transient transfer failure and validates the replacement', async (error) => {
    vi.useFakeTimers();
    vi.mocked(FileTransfer.downloadFile)
      .mockRejectedValueOnce(error)
      .mockImplementationOnce(async () => {
        expect(native.deleted).toEqual([
          expect.stringMatching(/^books\/server-book\.[a-z0-9-]+\.epub\.partial$/),
        ]);
        native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
        return {};
      });

    const result = expect(
      downloadEpub('https://private.example/download', 'secret', 'server-book'),
    ).resolves.toMatchObject({ relativePath: 'books/server-book.epub' });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);
    for (const [options] of vi.mocked(FileTransfer.downloadFile).mock.calls) {
      expect(options).toMatchObject({
        connectTimeout: EPUB_CONNECT_TIMEOUT_MS,
        readTimeout: EPUB_READ_TIMEOUT_MS,
      });
    }
    expect(vi.mocked(FileTransfer.downloadFile).mock.calls[0]?.[0].path).not.toBe(
      vi.mocked(FileTransfer.downloadFile).mock.calls[1]?.[0].path,
    );
    expect(native.renamed).toBe(true);
    const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
    expect(log).toContain('endpoint=/api/Download/chapter');
    expect(log).toContain('detail=download-retry');
    if (error.data) expect(log).toContain('status=503');
    expect(log).not.toMatch(/private|secret|server-book/);
  });

  it.each([
    { status: 403, attempts: 1 },
    { status: 503, attempts: 2 },
  ])('stops after $attempts attempt(s) on HTTP $status', async ({ status, attempts }) => {
    vi.useFakeTimers();
    vi.mocked(FileTransfer.downloadFile).mockRejectedValue({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: status },
    });
    const result = expect(
      downloadEpub('https://books.example.com/download', 'secret', 'server-book'),
    ).rejects.toMatchObject({ status });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(attempts);
    expect(native.deleted).toHaveLength(attempts);
    expect(native.renamed).toBe(false);
  });

  it('removes an HTML/error body from the partial path before rename', async () => {
    await expect(
      downloadEpub('https://books.example.com/download', 'secret', 'server-book'),
    ).rejects.toThrow(/EPUB|ZIP|container/i);

    expect(native.renamed).toBe(false);
    expect(native.deleted).toEqual([
      expect.stringMatching(/^books\/server-book\.[a-z0-9-]+\.epub\.partial$/),
    ]);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('passes explicit bounded timeouts and records redacted timeout diagnostics', async () => {
    vi.useFakeTimers();
    vi.mocked(FileTransfer.downloadFile).mockRejectedValue({
      code: 'OS-PLUG-FLTR-0011',
      message:
        'The operation failed with an error - Read timed out at https://private.example/secret-book (x-api-key=secret-key)',
      data: { exception: 'SocketTimeoutException: connect timed out' },
    });

    const result = expect(
      downloadEpub(
        'https://private.example/api/Download/chapter?chapterId=9&title=secret-book',
        'secret-key',
        'secret-book-title',
      ),
    ).rejects.toMatchObject({ timedOut: true });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(EPUB_CONNECT_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(EPUB_READ_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);
    expect(FileTransfer.downloadFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        connectTimeout: 10_000,
        readTimeout: 10_000,
      }),
    );
    const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
    expect(log).toContain('detail=download-timeout');
    expect(log).not.toMatch(/private\.example|secret-key|secret-book/);
  });

  it('rejects immediately with AbortError when cancelled mid-transfer and isolates attempt files', async () => {
    let resolveStalledTransfer: ((value: unknown) => void) | undefined;
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStalledTransfer = resolve;
        }) as never,
    );

    const controller = new AbortController();
    const stalledPromise = downloadEpub(
      'https://private.example/download',
      'secret-api-key',
      'Secret-Book',
      undefined,
      undefined,
      { signal: controller.signal },
    );

    await vi.waitFor(() => expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1));
    const cancelledAttemptUri = vi.mocked(FileTransfer.downloadFile).mock.calls[0]?.[0].path;
    controller.abort();

    await expect(stalledPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.renamed).toBe(false);
    // The partial file is not unlinked while FileTransfer is still writing to it.
    expect(native.deleted.filter((path) => `file://${path}` === cancelledAttemptUri)).toHaveLength(
      0,
    );

    // Start a fresh download before the stalled native transfer settles.
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    vi.mocked(FileTransfer.downloadFile).mockResolvedValueOnce({} as never);
    await expect(
      downloadEpub('https://private.example/download', 'secret-api-key', 'Secret-Book'),
    ).resolves.toMatchObject({ relativePath: 'books/Secret-Book.epub' });

    const secondAttemptUri = vi.mocked(FileTransfer.downloadFile).mock.calls[1]?.[0].path;
    expect(secondAttemptUri).not.toBe(cancelledAttemptUri);
    expect(native.deleted.filter((path) => `file://${path}` === cancelledAttemptUri)).toHaveLength(
      0,
    );

    // When the stalled native transfer finally settles, only its isolated partial path is deleted once.
    resolveStalledTransfer?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(native.deleted).not.toContain('books/Secret-Book.epub');
    expect(native.deleted.filter((path) => `file://${path}` === cancelledAttemptUri)).toHaveLength(
      1,
    );

    const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
    expect(log).toContain('detail=download-cancelled');
    expect(log).not.toMatch(/private\.example|secret-api-key|Secret-Book/i);
  });

  it('rolls back finalPath when aborted during Filesystem.rename even if a newer attempt fails', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const diskFiles = new Set<string>();
    let resolveFirstRename: (() => void) | undefined;
    vi.mocked(Filesystem.rename).mockImplementationOnce(
      ({ from, to }) =>
        new Promise<void>((resolve) => {
          resolveFirstRename = () => {
            diskFiles.delete(from);
            diskFiles.add(to);
            native.renamed = true;
            resolve();
          };
        }),
    );
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      diskFiles.delete(path);
      native.deleted.push(path);
    });

    const controller = new AbortController();
    const first = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'race-fail-book',
      undefined,
      undefined,
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(Filesystem.rename).toHaveBeenCalledTimes(1));
    const firstPartial = vi.mocked(Filesystem.rename).mock.calls[0]?.[0].from as string;
    diskFiles.add(firstPartial);

    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    // Start a second download for the same book that fails non-retryably (404),
    // which previously cleared latestAttemptByBook in its finally block.
    vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 404 },
    });
    await expect(
      downloadEpub('https://books.example.com/download', 'secret', 'race-fail-book'),
    ).rejects.toThrow();

    resolveFirstRename?.();
    await vi.waitFor(() => expect(native.deleted).toContain('books/race-fail-book.epub'));
    expect(diskFiles.has('books/race-fail-book.epub')).toBe(false);
    expect(native.deleted).not.toContain(firstPartial);
  });

  it('serializes an aborted in-flight Filesystem.rename before a replacement download commits', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const disk = new Map<string, string>();
    const ops: string[] = [];
    let resolveFirstRename: (() => void) | undefined;

    vi.mocked(Filesystem.rename)
      .mockImplementationOnce(
        ({ from, to }) =>
          new Promise<void>((resolve) => {
            resolveFirstRename = () => {
              ops.push(`rename:1:${from}->${to}`);
              disk.delete(from);
              disk.set(to, 'attempt-1');
              resolve();
            };
          }),
      )
      .mockImplementationOnce(async ({ from, to }) => {
        ops.push(`rename:2:${from}->${to}`);
        disk.delete(from);
        disk.set(to, 'attempt-2');
      });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      ops.push(`delete:${path}`);
      disk.delete(path);
      native.deleted.push(path);
    });

    const controller = new AbortController();
    const first = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'race-replace-book',
      undefined,
      undefined,
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(Filesystem.rename).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    const second = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'race-replace-book',
    );
    // Second download cannot rename until the first attempt's locked rename + rollback completes.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(Filesystem.rename).toHaveBeenCalledTimes(1);

    resolveFirstRename?.();
    const secondFile = await second;
    expect(secondFile.relativePath).toBe('books/race-replace-book.epub');
    expect(secondFile.ownerToken).toEqual(expect.any(Number));
    expect(disk.get('books/race-replace-book.epub')).toBe('attempt-2');
    expect(ops).toEqual([
      expect.stringMatching(
        /^rename:1:books\/race-replace-book\..+\.epub\.partial->books\/race-replace-book\.epub$/,
      ),
      'delete:books/race-replace-book.epub',
      expect.stringMatching(
        /^rename:2:books\/race-replace-book\..+\.epub\.partial->books\/race-replace-book\.epub$/,
      ),
    ]);
  });

  it('orders deleteDownloadedEpub after an in-flight Filesystem.rename and skips stale owner tokens', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const disk = new Set<string>(['books/race-delete-book.epub']);
    let resolveRename: (() => void) | undefined;

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'books') throw new Error('missing directory');
      if (!disk.has(path) && !path.endsWith('.epub.partial')) {
        throw { code: 'OS-PLUG-FILE-0008' };
      }
      return {
        type: 'file',
        size: native.body.length,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.rename).mockImplementation(({ from, to }) => {
      if (to === 'books/race-delete-book.epub' && !from.endsWith('.backup.epub.partial')) {
        return new Promise<void>((resolve) => {
          resolveRename = () => {
            disk.delete(from);
            disk.add(to);
            resolve();
          };
        });
      }
      disk.delete(from);
      disk.add(to);
      return Promise.resolve();
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      disk.delete(path);
      native.deleted.push(path);
    });

    const controller = new AbortController();
    const redownload = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'race-delete-book',
      undefined,
      undefined,
      { signal: controller.signal, preserveExistingOnAbort: true },
    );
    await vi.waitFor(() => expect(resolveRename).toBeTypeOf('function'));
    controller.abort();
    await expect(redownload).rejects.toMatchObject({ name: 'AbortError' });

    const explicitDelete = deleteDownloadedEpub('books/race-delete-book.epub');
    resolveRename?.();
    resolveRename = undefined;
    await explicitDelete;
    expect([...disk]).toEqual([]);

    // Next fresh download owns the path; a stale ownerToken cleanup must not delete it.
    vi.mocked(Filesystem.rename).mockImplementationOnce(async ({ from, to }) => {
      disk.delete(from);
      disk.add(to);
    });
    const fresh = await downloadEpub(
      'https://books.example.com/download',
      'secret',
      'race-delete-book',
    );
    await deleteDownloadedEpub('books/race-delete-book.epub', (fresh.ownerToken ?? 1) - 1);
    expect(disk.has('books/race-delete-book.epub')).toBe(true);
  });

  it('removes a late-resolving FileTransfer progress listener when aborted before addListener settles', async () => {
    let resolveListenerRegistration:
      ((handle: { remove: () => Promise<void> }) => void) | undefined;
    let capturedProgressCallback: Parameters<typeof FileTransfer.addListener>[1] | undefined;
    const removeSpy = vi.fn(async () => {});
    const onProgress = vi.fn();

    vi.mocked(FileTransfer.addListener).mockImplementationOnce(
      (_eventName, callback) =>
        new Promise((resolve) => {
          capturedProgressCallback = callback;
          resolveListenerRegistration = resolve as typeof resolveListenerRegistration;
        }) as never,
    );

    const controller = new AbortController();
    const pendingDownload = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'late-listener-book',
      onProgress,
      undefined,
      { signal: controller.signal },
    );

    await vi.waitFor(() => expect(FileTransfer.addListener).toHaveBeenCalledTimes(1));
    expect(removeSpy).not.toHaveBeenCalled();

    // Abort while FileTransfer.addListener('progress', ...) is still pending.
    controller.abort();
    await expect(pendingDownload).rejects.toMatchObject({ name: 'AbortError' });
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();

    // Resolve listener registration after abort + finally have already completed.
    resolveListenerRegistration?.({ remove: removeSpy });
    await vi.waitFor(() => expect(removeSpy).toHaveBeenCalledTimes(1));

    // Any late progress event fired around registration must also be ignored.
    capturedProgressCallback?.({
      type: 'download',
      url: 'https://books.example.com/download',
      lengthComputable: true,
      bytes: 512,
      contentLength: 1024,
    });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('fences listDownloadedEpubs() behind an aborted deferred Filesystem.rename so cancelled publications are never listed', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const disk = new Map<string, Uint8Array>();
    const ops: string[] = [];
    let resolveDeferredRename: (() => void) | undefined;

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      disk.set(path.replace(/^file:\/\//, ''), native.body);
      return {} as never;
    });
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      const bytes = disk.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        type: 'file',
        size: bytes.byteLength,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = disk.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
      };
    });
    vi.mocked(Filesystem.rename).mockImplementationOnce(
      ({ from, to }) =>
        new Promise<void>((resolve) => {
          resolveDeferredRename = () => {
            ops.push(`rename:${from}->${to}`);
            const bytes = disk.get(from);
            if (bytes) disk.set(to, bytes);
            disk.delete(from);
            resolve();
          };
        }),
    );
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      ops.push(`delete:${path}`);
      disk.delete(path);
      native.deleted.push(path);
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async () => {
      ops.push('readdir:books');
      const files = [...disk.entries()]
        .filter(([key]) => key.startsWith('books/'))
        .map(([key, bytes]) => ({
          name: key.slice('books/'.length),
          type: 'file' as const,
          size: bytes.byteLength,
          mtime: 0,
          uri: `file://${key}`,
        }));
      if (files.length === 0) throw { code: 'OS-PLUG-FILE-0008' };
      return { files };
    });

    const controller = new AbortController();
    const downloadPromise = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'deferred-cancel-book',
      undefined,
      undefined,
      { signal: controller.signal },
    );

    await vi.waitFor(() => expect(resolveDeferredRename).toBeTypeOf('function'));
    controller.abort();
    await expect(downloadPromise).rejects.toMatchObject({ name: 'AbortError' });

    const listingPromise = listDownloadedEpubs();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(Filesystem.readdir).not.toHaveBeenCalled();

    resolveDeferredRename?.();
    await expect(listingPromise).resolves.toEqual([]);
    expect([...disk.keys()]).toEqual([]);
    expect(ops).toEqual([
      expect.stringMatching(
        /^rename:books\/deferred-cancel-book\..+\.epub\.partial->books\/deferred-cancel-book\.epub$/,
      ),
      'delete:books/deferred-cancel-book.epub',
      'readdir:books',
    ]);
  });

  it('restores the previous offline EPUB when an existing-file replacement aborts during deferred Filesystem.rename', async () => {
    const priorBytes = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const commentBytes = new TextEncoder().encode('replacement-v2');
    const newBytes = new Uint8Array(priorBytes.byteLength + commentBytes.byteLength);
    newBytes.set(priorBytes, 0);
    // Update the 2-byte ZIP EOCD comment length at the tail of lorem-ipsum.epub and append commentBytes.
    newBytes[priorBytes.byteLength - 2] = commentBytes.byteLength & 0xff;
    newBytes[priorBytes.byteLength - 1] = (commentBytes.byteLength >>> 8) & 0xff;
    newBytes.set(commentBytes, priorBytes.byteLength);

    const finalPath = 'books/replace-preserve-book.epub';
    const disk = new Map<string, Uint8Array>([[finalPath, priorBytes]]);
    let resolvePublishRename: (() => void) | undefined;

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      disk.set(path.replace(/^file:\/\//, ''), newBytes);
      return {} as never;
    });
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      const bytes = disk.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        type: 'file',
        size: bytes.byteLength,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = disk.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
      };
    });
    vi.mocked(Filesystem.rename).mockImplementation(({ from, to }) => {
      if (to === finalPath && !from.endsWith('.backup.epub.partial')) {
        return new Promise<void>((resolve) => {
          resolvePublishRename = () => {
            const bytes = disk.get(from);
            if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
            disk.set(to, bytes);
            disk.delete(from);
            resolve();
          };
        });
      }
      const bytes = disk.get(from);
      if (!bytes) return Promise.reject({ code: 'OS-PLUG-FILE-0008' });
      disk.set(to, bytes);
      disk.delete(from);
      return Promise.resolve();
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      disk.delete(path);
      native.deleted.push(path);
    });

    const controller = new AbortController();
    const replacementPromise = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'replace-preserve-book',
      undefined,
      undefined,
      { signal: controller.signal, preserveExistingOnAbort: true },
    );

    await vi.waitFor(() => expect(resolvePublishRename).toBeTypeOf('function'));
    controller.abort();
    await expect(replacementPromise).rejects.toMatchObject({ name: 'AbortError' });

    resolvePublishRename?.();
    await listDownloadedEpubs();

    expect([...disk.keys()]).toEqual([finalPath]);
    expect(disk.get(finalPath)).toEqual(priorBytes);
    await expect(verifyDownloadedEpub(finalPath)).resolves.toMatchObject({
      relativePath: finalPath,
      size: priorBytes.byteLength,
    });
  });

  it.each([false, true])(
    'fences clearDownloadedBooks() behind deferred Filesystem.rename (preserveExistingOnAbort=%s)',
    async (preserveExistingOnAbort) => {
      const epubBytes = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
      const finalPath = `books/clear-fence-${preserveExistingOnAbort ? 'replace' : 'fresh'}.epub`;
      const disk = new Map<string, Uint8Array>(
        preserveExistingOnAbort ? [[finalPath, epubBytes]] : [],
      );
      const ops: string[] = [];
      let resolvePublishRename: (() => void) | undefined;

      vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
        disk.set(path.replace(/^file:\/\//, ''), epubBytes);
        return {} as never;
      });
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        const bytes = disk.get(path);
        if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
        return {
          type: 'file',
          size: bytes.byteLength,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      vi.mocked(Filesystem.readFile).mockImplementation(
        async ({ path, offset = 0, length = -1 }) => {
          const bytes = disk.get(path);
          if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
          return {
            data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
          };
        },
      );
      vi.mocked(Filesystem.rename).mockImplementation(({ from, to }) => {
        if (to === finalPath && !from.endsWith('.backup.epub.partial')) {
          return new Promise<void>((resolve) => {
            resolvePublishRename = () => {
              ops.push(`publish:${from}->${to}`);
              const bytes = disk.get(from);
              if (bytes) disk.set(to, bytes);
              disk.delete(from);
              resolve();
            };
          });
        }
        ops.push(`stage:${from}->${to}`);
        const bytes = disk.get(from);
        if (!bytes) return Promise.reject({ code: 'OS-PLUG-FILE-0008' });
        disk.set(to, bytes);
        disk.delete(from);
        return Promise.resolve();
      });
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        ops.push(`delete:${path}`);
        disk.delete(path);
      });
      vi.mocked(Filesystem.rmdir).mockImplementationOnce(async ({ path }) => {
        ops.push(`rmdir:${path}`);
        for (const key of [...disk.keys()]) {
          if (key === path || key.startsWith(`${path}/`)) {
            disk.delete(key);
          }
        }
      });

      const controller = new AbortController();
      const downloadPromise = downloadEpub(
        'https://books.example.com/download',
        'secret',
        `clear-fence-${preserveExistingOnAbort ? 'replace' : 'fresh'}`,
        undefined,
        undefined,
        { signal: controller.signal, preserveExistingOnAbort },
      );

      await vi.waitFor(() => expect(resolvePublishRename).toBeTypeOf('function'));
      controller.abort();
      await expect(downloadPromise).rejects.toMatchObject({ name: 'AbortError' });

      const clearPromise = clearDownloadedBooks();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(Filesystem.rmdir).not.toHaveBeenCalled();

      resolvePublishRename?.();
      await clearPromise;

      expect(Filesystem.rmdir).toHaveBeenCalledExactlyOnceWith({
        path: 'books',
        directory: 'DATA',
        recursive: true,
      });
      expect([...disk.keys()]).toEqual([]);
      expect(ops.at(-1)).toBe('rmdir:books');
    },
  );

  it('completes publication non-cancelably when signal aborts during post-commit backup unlink', async () => {
    const priorBytes = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const commentBytes = new TextEncoder().encode('committed-v2');
    const newBytes = new Uint8Array(priorBytes.byteLength + commentBytes.byteLength);
    newBytes.set(priorBytes, 0);
    newBytes[priorBytes.byteLength - 2] = commentBytes.byteLength & 0xff;
    newBytes[priorBytes.byteLength - 1] = (commentBytes.byteLength >>> 8) & 0xff;
    newBytes.set(commentBytes, priorBytes.byteLength);

    const finalPath = 'books/post-commit-backup-unlink.epub';
    const disk = new Map<string, Uint8Array>([[finalPath, priorBytes]]);
    let resolveBackupDelete: (() => void) | undefined;

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      disk.set(path.replace(/^file:\/\//, ''), newBytes);
      return {} as never;
    });
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      const bytes = disk.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        type: 'file',
        size: bytes.byteLength,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = disk.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
      };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const bytes = disk.get(from);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      disk.set(to, bytes);
      disk.delete(from);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(({ path }) => {
      if (path.endsWith('.backup.epub.partial')) {
        return new Promise<void>((resolve) => {
          resolveBackupDelete = () => {
            disk.delete(path);
            resolve();
          };
        });
      }
      disk.delete(path);
      return Promise.resolve();
    });

    const controller = new AbortController();
    const replacementPromise = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'post-commit-backup-unlink',
      undefined,
      undefined,
      { signal: controller.signal, preserveExistingOnAbort: true },
    );

    await vi.waitFor(() => expect(resolveBackupDelete).toBeTypeOf('function'));
    controller.abort();
    resolveBackupDelete?.();

    await expect(replacementPromise).resolves.toMatchObject({
      relativePath: finalPath,
      size: newBytes.byteLength,
    });
    expect([...disk.keys()]).toEqual([finalPath]);
    expect(disk.get(finalPath)).toEqual(newBytes);
  });

  it('cleans up an aborted post-rename file by ownerToken even when a replacement transfer is in flight and later fails', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const disk = new Set<string>();
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      disk.delete(from);
      disk.add(to);
      native.renamed = true;
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      disk.delete(path);
      native.deleted.push(path);
    });

    const first = await downloadEpub(
      'https://books.example.com/download',
      'secret',
      'committed-owner-race',
    );
    expect(disk.has('books/committed-owner-race.epub')).toBe(true);

    let rejectSecondTransfer: ((reason: unknown) => void) | undefined;
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSecondTransfer = reject;
        }) as never,
    );
    const second = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'committed-owner-race',
    );
    await vi.waitFor(() => expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2));

    // While the replacement transfer is in flight (not yet committed), rolling back first.ownerToken
    // must still delete first's committed file so a failing replacement leaves zero orphans.
    await deleteDownloadedEpub('books/committed-owner-race.epub', first.ownerToken);
    expect(disk.has('books/committed-owner-race.epub')).toBe(false);

    rejectSecondTransfer?.({ code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 404 } });
    await expect(second).rejects.toMatchObject({ status: 404 });
    expect(disk.has('books/committed-owner-race.epub')).toBe(false);
  });

  it('defers partial file deletion until repaired-archive writeFile settles on abort', async () => {
    vi.stubGlobal(
      'DOMParser',
      class {
        parseFromString() {
          return {
            querySelector: () => null,
            documentElement: {
              localName: 'package',
              namespaceURI: 'http://www.idpf.org/2007/opf',
              children: [
                { localName: 'metadata', children: [] },
                {
                  localName: 'manifest',
                  children: [
                    {
                      localName: 'item',
                      getAttribute: (attr: string) =>
                        attr === 'id' ? 'chapter' : attr === 'href' ? 'chapter.xhtml' : null,
                    },
                  ],
                },
                {
                  localName: 'spine',
                  children: [
                    {
                      localName: 'itemref',
                      getAttribute: (attr: string) => (attr === 'idref' ? 'chapter' : null),
                    },
                  ],
                },
              ],
            },
          };
        }
      },
    );
    try {
      const write16 = (bytes: Uint8Array, offset: number, value: number) => {
        bytes[offset] = value & 0xff;
        bytes[offset + 1] = (value >>> 8) & 0xff;
      };
      const write32 = (bytes: Uint8Array, offset: number, value: number) => {
        write16(bytes, offset, value);
        write16(bytes, offset + 2, value / 0x10000);
      };
      const entries = [
        { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
        {
          name: 'OEBPS/content.opf',
          data: new TextEncoder().encode(
            '<package xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest>' +
              '<item id="chapter" href="chapter.xhtml"/></manifest>' +
              '<spine><itemref idref="chapter"/></spine></package>',
          ),
        },
        { name: 'OEBPS/chapter.xhtml', data: new TextEncoder().encode('<html/>') },
      ].map((entry) => ({ name: new TextEncoder().encode(entry.name), data: entry.data }));
      const localSize = entries.reduce(
        (sum, entry) => sum + 30 + entry.name.length + entry.data.length,
        0,
      );
      const centralSize = entries.reduce((sum, entry) => sum + 46 + entry.name.length, 0);
      const repairable = new Uint8Array(localSize + centralSize + 22);
      let offset = 0;
      const localOffsets: number[] = [];
      for (const entry of entries) {
        localOffsets.push(offset);
        write32(repairable, offset, 0x04034b50);
        write16(repairable, offset + 4, 20);
        write16(repairable, offset + 26, entry.name.length);
        offset += 30;
        repairable.set(entry.name, offset);
        offset += entry.name.length;
        repairable.set(entry.data, offset);
        offset += entry.data.length;
      }
      const centralOffset = offset;
      entries.forEach((entry, index) => {
        write32(repairable, offset, 0x02014b50);
        write16(repairable, offset + 4, 20);
        write16(repairable, offset + 6, 20);
        write16(repairable, offset + 28, entry.name.length);
        write32(repairable, offset + 20, entry.data.length);
        write32(repairable, offset + 24, entry.data.length);
        write32(repairable, offset + 42, localOffsets[index]!);
        offset += 46;
        repairable.set(entry.name, offset);
        offset += entry.name.length;
      });
      write32(repairable, offset, 0x06054b50);
      write16(repairable, offset + 8, entries.length);
      write16(repairable, offset + 10, entries.length);
      write32(repairable, offset + 12, centralSize);
      write32(repairable, offset + 16, centralOffset);
      native.body = repairable;

      let resolveWrite: (() => void) | undefined;
      let writtenPath = '';
      vi.mocked(Filesystem.writeFile).mockImplementationOnce(
        ({ path }) =>
          new Promise((resolve) => {
            writtenPath = path;
            resolveWrite = () => resolve({ uri: `file://${path}` });
          }),
      );

      const controller = new AbortController();
      const pending = downloadEpub(
        'https://books.example.com/download',
        'secret',
        'repaired-abort-book',
        undefined,
        undefined,
        { signal: controller.signal },
      );
      await vi.waitFor(() => expect(Filesystem.writeFile).toHaveBeenCalledTimes(1));

      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(native.deleted).not.toContain(writtenPath);

      resolveWrite?.();
      await vi.waitFor(() => expect(native.deleted).toContain(writtenPath));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips the retry delay and exits immediately when cancelled during backoff', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({ code: 'OS-PLUG-FLTR-0008' });

    const pending = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'server-book',
      undefined,
      undefined,
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1));
    controller.abort();

    // Rejects without advancing the 750 ms retry timer and without making a second attempt.
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.runAllTimersAsync();
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect(native.renamed).toBe(false);
  });

  it('does not inspect or delete a path outside the private books directory', async () => {
    await expect(verifyDownloadedEpub('../outside.epub')).resolves.toBeNull();
    expect(Filesystem.stat).not.toHaveBeenCalled();
    expect(Filesystem.deleteFile).not.toHaveBeenCalled();
  });

  it.each(['stat', 'readFile', 'getUri'] as const)(
    'preserves the EPUB when %s fails and allows a later retry',
    async (operation) => {
      native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      vi.mocked(Filesystem[operation]).mockRejectedValueOnce(new Error('Temporary storage error'));

      await expect(verifyDownloadedEpub('books/book.epub')).rejects.toThrow(
        'Temporary storage error',
      );
      expect(native.deleted).toEqual([]);
      await expect(verifyDownloadedEpub('books/book.epub')).resolves.toMatchObject({
        relativePath: 'books/book.epub',
      });
    },
  );

  it('preserves a downloaded EPUB when the filesystem returns a short read', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    vi.mocked(Filesystem.readFile).mockResolvedValueOnce({ data: '' });

    await expect(verifyDownloadedEpub('books/book.epub')).rejects.toThrow('read was incomplete');
    expect(native.deleted).toEqual([]);
  });

  it('distinguishes a missing file from a transient filesystem error', async () => {
    vi.mocked(Filesystem.stat).mockRejectedValueOnce({ code: 'OS-PLUG-FILE-0008' });
    await expect(verifyDownloadedEpub('books/book.epub')).resolves.toBeNull();
    expect(native.deleted).toEqual([]);
  });

  it('clears a file whose contents fail EPUB validation', async () => {
    await expect(verifyDownloadedEpub('books/book.epub')).resolves.toBeNull();
    expect(native.deleted).toEqual(['books/book.epub']);
  });

  it('disables automatic redirects, follows up to five same-origin 3xx hops, and tracks active hop progress', async () => {
    let progressHandler:
      | ((event: {
          type: 'download' | 'upload';
          url: string;
          bytes: number;
          contentLength: number;
          lengthComputable: boolean;
        }) => void)
      | undefined;
    const removeListener = vi.fn(async () => {});
    vi.mocked(FileTransfer.addListener).mockImplementationOnce(async (_event, callback) => {
      progressHandler = callback;
      return { remove: removeListener };
    });

    const hops = [
      '/kavita/download/step-1',
      '/kavita/download/step-2',
      'https://books.example.com/kavita/download/step-3',
      '/kavita/download/step-4',
      '/kavita/download/final?chapterId=42',
    ];
    for (const location of hops) {
      vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 302, headers: { Location: location } },
      });
    }
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ url }) => {
      progressHandler?.({
        type: 'download',
        url: 'https://books.example.com/api/Download/chapter?chapterId=42',
        bytes: 10,
        contentLength: 100,
        lengthComputable: true,
      });
      progressHandler?.({
        type: 'download',
        url,
        bytes: 64,
        contentLength: 100,
        lengthComputable: true,
      });
      native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      return {};
    });

    const progressUpdates: number[] = [];
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=42',
        'secret',
        'server-book',
        (percent) => progressUpdates.push(percent),
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/server-book.epub' });

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(6);
    for (const [options] of vi.mocked(FileTransfer.downloadFile).mock.calls) {
      expect(options).toMatchObject({
        disableRedirects: true,
        headers: { 'x-api-key': 'secret' },
      });
    }
    expect(vi.mocked(FileTransfer.downloadFile).mock.calls[5]?.[0].url).toBe(
      'https://books.example.com/kavita/download/final?chapterId=42',
    );
    expect(progressUpdates).toEqual([64]);
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it('rejects more than five same-origin redirect hops during EPUB download', async () => {
    for (let step = 1; step <= 6; step += 1) {
      vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 302, headers: { location: `/download/step-${step}` } },
      });
    }

    await expect(
      downloadEpub(
        'https://books.example.com/download',
        'secret',
        'server-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toThrow('redirected too many times');

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(6);
    expect(native.renamed).toBe(false);
    expect(native.deleted).toEqual([
      expect.stringMatching(/^books\/server-book\.[a-z0-9-]+\.epub\.partial$/),
    ]);
  });

  it.each([
    {
      label: 'redirect loop',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      redirects: ['/download/hop', '/download'],
      expectedMessage: 'redirected in a loop',
    },
    {
      label: 'cross-origin redirect',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      redirects: ['https://attacker.example/download'],
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'HTTPS-to-HTTP downgrade',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      redirects: ['http://books.example.com/download'],
      expectedMessage: 'redirected from HTTPS to insecure HTTP',
    },
    {
      label: 'embedded credentials in redirect',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      redirects: ['https://reader:secret@books.example.com/download'],
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'sensitive query parameter in redirect',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      redirects: ['/download?apiKey=leaked'],
      expectedMessage: 'redirected to a different server',
    },
  ])(
    'rejects $label in EPUB transfer before sending credentials to the unsafe target',
    async ({ initialUrl, serverOrigin, redirects, expectedMessage }) => {
      for (const location of redirects) {
        vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
          code: 'OS-PLUG-FLTR-0010',
          data: { httpStatus: 307, headers: { Location: location } },
        });
      }

      await expect(
        downloadEpub(initialUrl, 'secret', 'server-book', undefined, serverOrigin),
      ).rejects.toThrow(expectedMessage);

      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(redirects.length);
      for (const [options] of vi.mocked(FileTransfer.downloadFile).mock.calls) {
        expect(options.disableRedirects).toBe(true);
        expect(new URL(options.url).origin).toBe(serverOrigin);
      }
      expect(native.renamed).toBe(false);
      expect(native.deleted).toEqual([
        expect.stringMatching(/^books\/server-book\.[a-z0-9-]+\.epub\.partial$/),
      ]);
    },
  );

  it('rejects an EPUB transfer when the initial URL does not match the configured server origin', async () => {
    await expect(
      downloadEpub(
        'https://other.example.com/download',
        'secret',
        'server-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toThrow('redirected to a different server');

    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('propagates native storage errors when deleting a downloaded EPUB', async () => {
    vi.mocked(Filesystem.deleteFile).mockRejectedValueOnce(new Error('Storage write-protected'));

    await expect(deleteDownloadedEpub('books/book.epub')).rejects.toThrow(
      'Storage write-protected',
    );

    expect(Filesystem.deleteFile).toHaveBeenCalledExactlyOnceWith({
      path: 'books/book.epub',
      directory: 'DATA',
    });
  });
});

describe('native cover cache', () => {
  it('serves a cached cover without checking or creating its parent directories', async () => {
    await expect(cacheCover('https://books.example.com/cover', 'secret', 7)).resolves.toBe(
      'web://file://covers/default/7.img',
    );

    expect(Filesystem.stat).toHaveBeenCalledExactlyOnceWith({
      path: 'covers/default/7.img',
      directory: 'DATA',
    });
    expect(Filesystem.mkdir).not.toHaveBeenCalled();
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('skips lazy allowDownload predicates when serving a cached cover', async () => {
    const allowDownload = vi.fn(async () => false);

    await expect(
      cacheCover(
        'https://books.example.com/cover',
        'secret',
        7,
        undefined,
        'server-1',
        allowDownload,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/7.img');

    expect(Filesystem.stat).toHaveBeenCalledExactlyOnceWith({
      path: 'covers/server-1/7.img',
      directory: 'DATA',
    });
    expect(allowDownload).not.toHaveBeenCalled();
    expect(Filesystem.mkdir).not.toHaveBeenCalled();
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it.each(['missing', 'empty'] as const)(
    'evaluates lazy allowDownload on %s cover misses and downloads when online',
    async (missKind) => {
      let downloaded = false;
      const callOrder: string[] = [];
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        callOrder.push(`stat:${path}`);
        if (path === 'covers/server-1') throw new Error('missing directory');
        if (path === 'covers/server-1/7.img' && !downloaded) {
          if (missKind === 'missing') throw new Error('uncached');
          return {
            type: 'file',
            size: 0,
            name: path,
            mtime: 0,
            uri: `file://${path}`,
          };
        }
        return {
          type: 'file',
          size: 68,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      const allowDownload = vi.fn(async () => {
        callOrder.push('allowDownload');
        return true;
      });
      vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async () => {
        callOrder.push('downloadFile');
        downloaded = true;
        return {};
      });

      await expect(
        cacheCover(
          'https://books.example.com/cover',
          'secret',
          7,
          undefined,
          'server-1',
          allowDownload,
          'https://books.example.com',
        ),
      ).resolves.toBe('web://file://covers/server-1/7.img');

      expect(allowDownload).toHaveBeenCalledOnce();
      expect(FileTransfer.downloadFile).toHaveBeenCalledOnce();
      expect(native.renamed).toBe(true);
      expect(callOrder.slice(0, 2)).toEqual(['stat:covers/server-1/7.img', 'allowDownload']);
      expect(callOrder).toContain('downloadFile');
    },
  );

  it.each([
    { label: 'lazy predicate returning false', createAllow: () => vi.fn(async () => false) },
    { label: 'boolean false', createAllow: () => false },
  ])(
    'rejects uncached covers when offline ($label) without starting transfers',
    async ({ createAllow }) => {
      vi.mocked(Filesystem.stat).mockRejectedValueOnce(new Error('uncached'));
      const allowDownload = createAllow();

      await expect(
        cacheCover(
          'https://books.example.com/cover',
          'secret',
          7,
          undefined,
          'server-1',
          allowDownload,
          'https://books.example.com',
        ),
      ).rejects.toThrow('Offline');

      if (typeof allowDownload === 'function') {
        expect(allowDownload).toHaveBeenCalledOnce();
      }
      expect(Filesystem.mkdir).not.toHaveBeenCalled();
      expect(Filesystem.deleteFile).not.toHaveBeenCalled();
      expect(Filesystem.getUri).not.toHaveBeenCalled();
      expect(Filesystem.rename).not.toHaveBeenCalled();
      expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'aborts without partial writes when cancelled while awaiting allowDownload (resolving %s)',
    async (resolvedOnline) => {
      vi.mocked(Filesystem.stat).mockRejectedValueOnce(new Error('uncached'));
      const controller = new AbortController();
      let resolveAllow!: (value: boolean) => void;
      let predicateStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        predicateStarted = resolve;
      });
      const allowDownload = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveAllow = resolve;
            predicateStarted();
          }),
      );

      const pending = cacheCover(
        'https://books.example.com/cover',
        'secret',
        7,
        controller.signal,
        'server-1',
        allowDownload,
        'https://books.example.com',
      );
      await started;
      controller.abort();
      resolveAllow(resolvedOnline);

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(allowDownload).toHaveBeenCalledOnce();
      expect(Filesystem.mkdir).not.toHaveBeenCalled();
      expect(Filesystem.deleteFile).not.toHaveBeenCalled();
      expect(Filesystem.getUri).not.toHaveBeenCalled();
      expect(Filesystem.rename).not.toHaveBeenCalled();
      expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    },
  );

  it('skips allowDownload when cancelled while Filesystem.stat is pending on a miss', async () => {
    const controller = new AbortController();
    vi.mocked(Filesystem.stat).mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('uncached');
    });
    const allowDownload = vi.fn(async () => true);

    await expect(
      cacheCover(
        'https://books.example.com/cover',
        'secret',
        7,
        controller.signal,
        'server-1',
        allowDownload,
        'https://books.example.com',
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(allowDownload).not.toHaveBeenCalled();
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('follows validated same-origin 3xx cover redirects with disableRedirects enabled', async () => {
    let downloaded = false;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') throw new Error('missing directory');
      if (path === 'covers/server-1/7.img' && !downloaded) throw new Error('uncached');
      return {
        type: 'file',
        size: 68,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(FileTransfer.downloadFile)
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: {
          httpStatus: 302,
          headers: { Location: '/kavita/api/Image/series-cover?seriesId=7' },
        },
      })
      .mockImplementationOnce(async () => {
        downloaded = true;
        return {};
      });

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=7',
        'secret',
        7,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/7.img');

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);
    expect(vi.mocked(FileTransfer.downloadFile).mock.calls[0]?.[0]).toMatchObject({
      url: 'https://books.example.com/api/Image/series-cover?seriesId=7',
      disableRedirects: true,
      headers: { 'x-api-key': 'secret' },
    });
    expect(vi.mocked(FileTransfer.downloadFile).mock.calls[1]?.[0]).toMatchObject({
      url: 'https://books.example.com/kavita/api/Image/series-cover?seriesId=7',
      disableRedirects: true,
      headers: { 'x-api-key': 'secret' },
    });
    expect(native.renamed).toBe(true);
  });

  it.each([
    {
      label: 'loop',
      redirects: ['/cover/next', '/cover'],
      expectedMessage: 'redirected in a loop',
    },
    {
      label: 'cross-origin',
      redirects: ['https://cdn.other.example/cover.png'],
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'HTTPS downgrade',
      redirects: ['http://books.example.com/cover'],
      expectedMessage: 'redirected from HTTPS to insecure HTTP',
    },
  ])(
    'rejects $label cover redirects without leaking x-api-key and cleans up partial cover files',
    async ({ redirects, expectedMessage }) => {
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
          throw new Error('missing');
        }
        return {
          type: 'file',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      for (const location of redirects) {
        vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
          code: 'OS-PLUG-FLTR-0010',
          data: { httpStatus: 302, headers: { location } },
        });
      }

      await expect(
        cacheCover(
          'https://books.example.com/cover',
          'secret',
          7,
          undefined,
          'server-1',
          true,
          'https://books.example.com',
        ),
      ).rejects.toThrow(expectedMessage);

      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(redirects.length);
      for (const [options] of vi.mocked(FileTransfer.downloadFile).mock.calls) {
        expect(options.disableRedirects).toBe(true);
        expect(new URL(options.url).origin).toBe('https://books.example.com');
      }
      expect(native.renamed).toBe(false);
      expect(native.deleted).toContain('covers/server-1/7.img.partial');
    },
  );

  it('deletes the partial file without renaming when Kavita returns an empty cover', async () => {
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
        throw new Error('missing');
      }
      return {
        type: 'file',
        size: 0,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });

    await expect(
      cacheCover(
        'https://books.example.com/cover',
        'secret',
        7,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).rejects.toThrow('Kavita returned an empty cover.');

    expect(FileTransfer.downloadFile).toHaveBeenCalledOnce();
    expect(native.renamed).toBe(false);
    expect(native.deleted).toEqual([
      'covers/server-1/7.img.partial',
      'covers/server-1/7.img.partial',
    ]);
  });

  it('resolves the final cover URI via getUri after staging a cache miss', async () => {
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
        throw new Error('missing');
      }
      return {
        type: 'file',
        size: 128,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.getUri).mockImplementation(async ({ path }) => ({
      uri: `native-data://${path}`,
    }));

    await expect(
      cacheCover(
        'https://books.example.com/cover',
        'secret',
        7,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://native-data://covers/server-1/7.img');

    expect(Filesystem.getUri).toHaveBeenNthCalledWith(1, {
      path: 'covers/server-1/7.img.partial',
      directory: 'DATA',
    });
    expect(Filesystem.getUri).toHaveBeenNthCalledWith(2, {
      path: 'covers/server-1/7.img',
      directory: 'DATA',
    });
    expect(Filesystem.rename).toHaveBeenCalledExactlyOnceWith({
      from: 'covers/server-1/7.img.partial',
      to: 'covers/server-1/7.img',
      directory: 'DATA',
    });
  });

  it('resolves locally cached covers in under 10 ms while six remote FileTransfer downloads remain active', async () => {
    const releases: Array<() => void> = [];
    const cachedPaths = new Set(
      Array.from({ length: 6 }, (_, index) => `covers/server-1/${5_000 + index}.img`),
    );

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (cachedPaths.has(path) || path.endsWith('.partial')) {
        return {
          type: 'file',
          size: 128,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      if (path === 'covers/server-1') {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      throw new Error('uncached');
    });

    vi.mocked(FileTransfer.downloadFile).mockImplementation(
      async () =>
        await new Promise((resolve) => {
          releases.push(() => resolve({} as never));
        }),
    );

    const offscreen = Array.from({ length: 6 }, (_, index) =>
      cacheCover(
        `https://books.example.com/api/Image/series-cover?seriesId=${index + 1}`,
        'placeholder',
        index + 1,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    );
    await vi.waitFor(() => {
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(6);
    });

    const start = performance.now();
    const cachedResults = await Promise.all(
      Array.from({ length: 6 }, (_, index) => {
        const seriesId = 5_000 + index;
        return cacheCover(
          `https://books.example.com/api/Image/series-cover?seriesId=${seriesId}`,
          'placeholder',
          seriesId,
          undefined,
          'server-1',
          false,
          'https://books.example.com',
        );
      }),
    );
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(10);
    expect(cachedResults).toEqual(
      Array.from({ length: 6 }, (_, index) => `web://file://covers/server-1/${5_000 + index}.img`),
    );
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(6);

    releases.forEach((release) => release());
    await Promise.all(offscreen);
  });

  it('caps concurrent native FileTransfer cover downloads at six and settles active writes before clearCoverCache', async () => {
    const releases: Array<() => void> = [];
    let activeTransfers = 0;
    let maximumActiveTransfers = 0;

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      if (path.endsWith('.partial')) {
        return {
          type: 'file',
          size: 256,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      throw new Error('uncached');
    });

    vi.mocked(FileTransfer.downloadFile).mockImplementation(async () => {
      activeTransfers += 1;
      maximumActiveTransfers = Math.max(maximumActiveTransfers, activeTransfers);
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      activeTransfers -= 1;
      return {} as never;
    });

    const requests = Array.from({ length: 10 }, (_, index) =>
      cacheCover(
        `https://books.example.com/api/Image/series-cover?seriesId=${index + 1}`,
        'placeholder',
        index + 1,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    );

    await vi.waitFor(() => {
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(6);
    });
    expect(activeTransfers).toBe(6);
    expect(maximumActiveTransfers).toBe(6);

    releases.shift()?.();
    releases.shift()?.();
    await expect(Promise.all([requests[0], requests[1]])).resolves.toEqual([
      'web://file://covers/server-1/1.img',
      'web://file://covers/server-1/2.img',
    ]);
    await vi.waitFor(() => {
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(8);
    });
    expect(maximumActiveTransfers).toBe(6);

    let cleared = false;
    const clearing = clearCoverCache().then(() => {
      cleared = true;
    });
    await expect(requests[8]).rejects.toMatchObject({ name: 'AbortError' });
    await expect(requests[9]).rejects.toMatchObject({ name: 'AbortError' });
    expect(Filesystem.rmdir).not.toHaveBeenCalled();
    expect(cleared).toBe(false);

    while (releases.length > 0) releases.shift()?.();
    await clearing;
    expect(cleared).toBe(true);
    expect(maximumActiveTransfers).toBe(6);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(8);
    expect(Filesystem.rmdir).toHaveBeenCalledExactlyOnceWith({
      path: 'covers',
      directory: 'DATA',
      recursive: true,
    });
    await Promise.allSettled(requests);
  });

  it('shares an in-flight native cover transfer across offscreen abort and re-entry without colliding .partial writes', async () => {
    let releaseTransfer: (() => void) | undefined;

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      if (path.endsWith('.partial')) {
        return {
          type: 'file',
          size: 128,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      throw new Error('uncached');
    });

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseTransfer = resolve;
      });
      return {} as never;
    });

    const firstController = new AbortController();
    const first = cacheCover(
      'https://books.example.com/api/Image/series-cover?seriesId=42',
      'placeholder',
      42,
      firstController.signal,
      'server-1',
      true,
      'https://books.example.com',
    );
    await vi.waitFor(() => {
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
    });

    firstController.abort();

    const secondController = new AbortController();
    const second = cacheCover(
      'https://books.example.com/api/Image/series-cover?seriesId=42',
      'placeholder',
      42,
      secondController.signal,
      'server-1',
      true,
      'https://books.example.com',
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect(native.deleted).toEqual(['covers/server-1/42.img.partial']);

    releaseTransfer?.();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toBe('web://file://covers/server-1/42.img');
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect(Filesystem.rename).toHaveBeenCalledExactlyOnceWith({
      from: 'covers/server-1/42.img.partial',
      to: 'covers/server-1/42.img',
      directory: 'DATA',
    });
  });

  it('coordinates per-book versioned cover keys, HTTP 404 candidate fallback, online exact probes, offline fallback, and superseded cleanup', async () => {
    const makeSyntheticSlotKey = (seriesId: number, rev: number): string =>
      `s${seriesId}-v1-c1.cvs--v${rev}`;
    const refreshedCoverKey = makeSyntheticSlotKey(1, 2);
    const candidateUrls = [
      'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=v2',
      'https://books.example.com/api/Image/volume-cover?volumeId=1&rev=v2',
    ];
    expect(resolveCoverCacheKey(refreshedCoverKey)).toEqual({
      fileName: 's1-v1-c1--v2.img',
      slotPrefix: 's1-v1-c1',
      seriesId: 1,
    });

    const storedFiles = new Map<string, { size: number; mtime: number }>([
      ['covers/server-1/s1-v1-c1--v1.img', { size: 120, mtime: 10 }],
    ]);

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      const entry = storedFiles.get(path);
      if (!entry) throw new Error('missing');
      return {
        type: 'file',
        size: entry.size,
        name: path.split('/').at(-1) ?? path,
        mtime: entry.mtime,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => ({
      files: [...storedFiles.entries()]
        .filter(([filePath]) => filePath.startsWith(`${path}/`))
        .map(([filePath, meta]) => ({
          name: filePath.slice(path.length + 1),
          type: 'file' as const,
          size: meta.size,
          mtime: meta.mtime,
          uri: `file://${filePath}`,
        })),
    }));
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      native.renamed = true;
      const existing = storedFiles.get(from) ?? { size: 256, mtime: 20 };
      storedFiles.delete(from);
      storedFiles.set(to, existing);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      storedFiles.delete(path);
    });

    // Online exact-match probe (offlineFallback: false) misses --v2 so updated covers refresh
    await expect(
      cacheCover(
        candidateUrls,
        'placeholder',
        refreshedCoverKey,
        undefined,
        'server-1',
        false,
        'https://books.example.com',
        { offlineFallback: false },
      ),
    ).rejects.toThrow('Offline');

    // Genuine offline lookup serves superseded --v1 cover without network calls
    await expect(
      cacheCover(
        candidateUrls,
        'placeholder',
        refreshedCoverKey,
        undefined,
        'server-1',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/s1-v1-c1--v1.img');
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();

    // Online refresh retries HTTP 404 from chapter-cover to volume-cover and deletes --v1.img
    vi.mocked(FileTransfer.downloadFile)
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 404 },
      })
      .mockImplementationOnce(async () => {
        storedFiles.set('covers/server-1/s1-v1-c1--v2.img.partial', {
          size: 320,
          mtime: 20,
        });
        return {} as never;
      });

    await expect(
      cacheCover(
        candidateUrls,
        'placeholder',
        refreshedCoverKey,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/s1-v1-c1--v2.img');

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);
    expect(storedFiles.has('covers/server-1/s1-v1-c1--v1.img')).toBe(false);
    expect(storedFiles.has('covers/server-1/s1-v1-c1--v2.img')).toBe(true);
  });

  it.each([
    { completionOrder: 'older-first', useLiveResolver: false },
    { completionOrder: 'newer-first', useLiveResolver: false },
    { completionOrder: 'older-first', useLiveResolver: true },
    { completionOrder: 'newer-first', useLiveResolver: true },
  ] as const)(
    'serializes slot publication and cleanup so newer revision wins ($completionOrder, resolver=$useLiveResolver)',
    async ({ completionOrder, useLiveResolver }) => {
      const namespace = `slot-${completionOrder}-${useLiveResolver ? 'live' : 'seq'}`;
      const directory = `covers/${namespace}`;
      const makeSlotKey = (chapterId: number, rev: number): string =>
        `s2-v1-c${chapterId}.cvs--v${rev}`;
      const olderKey = makeSlotKey(1, 1);
      const newerKey = makeSlotKey(1, 2);
      const storedFiles = new Map<string, { size: number; mtime: number }>([
        [`${directory}/s2-v1-c1--v0.img`, { size: 100, mtime: 5 }],
        [`${directory}/s2-v1-c2--v1.img`, { size: 110, mtime: 8 }],
      ]);

      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === directory) {
          return {
            type: 'directory',
            size: 0,
            name: path,
            mtime: 0,
            uri: `file://${path}`,
          };
        }
        const entry = storedFiles.get(path);
        if (!entry) throw new Error('missing');
        return {
          type: 'file',
          size: entry.size,
          name: path.split('/').at(-1) ?? path,
          mtime: entry.mtime,
          uri: `file://${path}`,
        };
      });
      vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => ({
        files: [...storedFiles.entries()]
          .filter(([filePath]) => filePath.startsWith(`${path}/`))
          .map(([filePath, meta]) => ({
            name: filePath.slice(path.length + 1),
            type: 'file' as const,
            size: meta.size,
            mtime: meta.mtime,
            uri: `file://${filePath}`,
          })),
      }));
      vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
        const existing = storedFiles.get(from) ?? { size: 256, mtime: 20 };
        storedFiles.delete(from);
        storedFiles.set(to, existing);
      });
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        native.deleted.push(path);
        storedFiles.delete(path);
      });

      const transferGates = new Map<string, () => void>();
      vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ url, path }) => {
        await new Promise<void>((resolve) => {
          transferGates.set(url, resolve);
        });
        const localPath = path.replace(/^file:\/\//, '');
        storedFiles.set(localPath, {
          size: url.endsWith('v2') ? 320 : 240,
          mtime: url.endsWith('v2') ? 30 : 20,
        });
        return {} as never;
      });

      const olderUrl = 'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=v1';
      const newerUrl = 'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=v2';
      let currentCatalogKey = olderKey;
      const liveResolver = useLiveResolver ? () => currentCatalogKey : undefined;

      const olderPromise = cacheCover(
        olderUrl,
        'placeholder',
        olderKey,
        undefined,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        liveResolver,
      );
      await vi.waitFor(() => {
        expect(transferGates.has(olderUrl)).toBe(true);
      });

      currentCatalogKey = newerKey;
      const newerPromise = cacheCover(
        newerUrl,
        'placeholder',
        newerKey,
        undefined,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        liveResolver,
      );

      await vi.waitFor(() => {
        expect(transferGates.size).toBe(2);
      });

      if (completionOrder === 'older-first') {
        transferGates.get(olderUrl)?.();
        await expect(olderPromise).resolves.toBe(`web://file://${directory}/s2-v1-c1--v1.img`);
        transferGates.get(newerUrl)?.();
        await expect(newerPromise).resolves.toBe(`web://file://${directory}/s2-v1-c1--v2.img`);
      } else {
        // Newer transfer finishes and leaves coverTransfers before older transfer completes
        transferGates.get(newerUrl)?.();
        await expect(newerPromise).resolves.toBe(`web://file://${directory}/s2-v1-c1--v2.img`);
        expect(storedFiles.has(`${directory}/s2-v1-c1--v2.img`)).toBe(true);
        transferGates.get(olderUrl)?.();
        await expect(olderPromise).resolves.toBe(`web://file://${directory}/s2-v1-c1--v2.img`);
      }

      expect([...storedFiles.keys()].sort()).toEqual([
        `${directory}/s2-v1-c1--v2.img`,
        `${directory}/s2-v1-c2--v1.img`,
      ]);
    },
  );

  it('protects an existing cached revision when catalog switches during held directory listing cleanup', async () => {
    const namespace = 'slot-readdir-race';
    const directory = `covers/${namespace}`;
    const makeSlotKey = (rev: number): string => `s3-v1-c1.cvs--v${rev}`;
    const existingRevKey = makeSlotKey(1);
    const transientRevKey = makeSlotKey(2);
    const storedFiles = new Map<string, { size: number; mtime: number }>([
      [`${directory}/s3-v1-c1--v0.img`, { size: 90, mtime: 5 }],
      [`${directory}/s3-v1-c1--v1.img`, { size: 150, mtime: 10 }],
    ]);

    let markReaddirStarted!: () => void;
    let releaseReaddir!: () => void;
    const readdirStarted = new Promise<void>((resolve) => {
      markReaddirStarted = resolve;
    });
    let holdFirstReaddir = true;

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === directory) {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      const entry = storedFiles.get(path);
      if (!entry) throw new Error('missing');
      return {
        type: 'file',
        size: entry.size,
        name: path.split('/').at(-1) ?? path,
        mtime: entry.mtime,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => {
      const snapshot = [...storedFiles.entries()]
        .filter(([filePath]) => filePath.startsWith(`${path}/`))
        .map(([filePath, meta]) => ({
          name: filePath.slice(path.length + 1),
          type: 'file' as const,
          size: meta.size,
          mtime: meta.mtime,
          uri: `file://${filePath}`,
        }));
      if (holdFirstReaddir) {
        holdFirstReaddir = false;
        markReaddirStarted();
        await new Promise<void>((resolve) => {
          releaseReaddir = resolve;
        });
      }
      return { files: snapshot };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const existing = storedFiles.get(from) ?? { size: 256, mtime: 20 };
      storedFiles.delete(from);
      storedFiles.set(to, existing);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      storedFiles.delete(path);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      storedFiles.set(path.replace(/^file:\/\//, ''), { size: 200, mtime: 20 });
      return {} as never;
    });

    let currentCatalogKey = transientRevKey;
    const transientDownload = cacheCover(
      'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=v2',
      'placeholder',
      transientRevKey,
      undefined,
      namespace,
      true,
      'https://books.example.com',
      undefined,
      () => currentCatalogKey,
    );

    await readdirStarted;

    // Switch catalog back to existing cached revision v1 while v2 cleanup is awaiting readdir
    currentCatalogKey = existingRevKey;
    let cacheHitSettled = false;
    const concurrentCacheHit = cacheCover(
      'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=v1',
      'placeholder',
      existingRevKey,
      undefined,
      namespace,
      true,
      'https://books.example.com',
      undefined,
      () => currentCatalogKey,
    ).then((url) => {
      cacheHitSettled = true;
      return url;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cacheHitSettled).toBe(false);

    releaseReaddir();
    await expect(transientDownload).resolves.toBe(`web://file://${directory}/s3-v1-c1--v1.img`);
    await expect(concurrentCacheHit).resolves.toBe(`web://file://${directory}/s3-v1-c1--v1.img`);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect([...storedFiles.keys()]).toEqual([`${directory}/s3-v1-c1--v1.img`]);
  });

  it('skips beforeTransfer on local cache hits and throws transportDenied EpubTransferError when beforeTransfer denies remote cover transfers', async () => {
    const beforeTransfer = vi.fn(async () => false);
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1/10.img') {
        return {
          type: 'file',
          size: 64,
          name: '10.img',
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      if (path === 'covers/server-1') {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      throw new Error('uncached');
    });

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=10',
        'placeholder',
        10,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        beforeTransfer,
      ),
    ).resolves.toBe('web://file://covers/server-1/10.img');
    expect(beforeTransfer).not.toHaveBeenCalled();

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=11',
        'placeholder',
        11,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        beforeTransfer,
      ),
    ).rejects.toMatchObject({
      connectionFailed: true,
      transportDenied: true,
    });
    expect(beforeTransfer).toHaveBeenCalledTimes(1);
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=12',
        'placeholder',
        12,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        { offlineFallback: false, beforeTransfer },
      ),
    ).rejects.toMatchObject({
      connectionFailed: true,
      transportDenied: true,
    });
    expect(beforeTransfer).toHaveBeenCalledTimes(2);
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });
});

describe('local EPUB directory listing and bulk cleanup', () => {
  it('derives sanitized book download paths matching downloadEpub naming', () => {
    expect(bookDownloadPath('server-1:2:42')).toBe('books/server-1-2-42.epub');
    expect(bookDownloadPath('../escape')).toBeNull();
    expect(bookDownloadPath('nested/book')).toBeNull();
  });

  it('lists completed .epub files in Directory.Data/books while skipping partial and non-epub entries', async () => {
    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        {
          name: 'server-1-2-42.epub',
          type: 'file',
          size: 524_288,
          mtime: 0,
          uri: 'file://books/server-1-2-42.epub',
        },
        {
          name: 'server-1-2-43.epub.partial',
          type: 'file',
          size: 12_000,
          mtime: 0,
          uri: 'file://books/server-1-2-43.epub.partial',
        },
        {
          name: 'notes.txt',
          type: 'file',
          size: 128,
          mtime: 0,
          uri: 'file://books/notes.txt',
        },
        {
          name: 'nested.epub',
          type: 'directory',
          size: 0,
          mtime: 0,
          uri: 'file://books/nested.epub',
        },
      ],
    });

    await expect(listDownloadedEpubs()).resolves.toEqual([
      { relativePath: 'books/server-1-2-42.epub', size: 524_288 },
    ]);
    expect(Filesystem.readdir).toHaveBeenCalledExactlyOnceWith({
      path: 'books',
      directory: 'DATA',
    });
  });

  it('returns an empty list when Directory.Data/books is missing and rethrows storage errors', async () => {
    vi.mocked(Filesystem.readdir).mockRejectedValueOnce({ code: 'OS-PLUG-FILE-0008' });
    await expect(listDownloadedEpubs()).resolves.toEqual([]);

    vi.mocked(Filesystem.readdir).mockRejectedValueOnce(new Error('I/O failure'));
    await expect(listDownloadedEpubs()).rejects.toThrow('I/O failure');
  });

  it('removes Directory.Data/books recursively, ignores OS-PLUG-FILE-0008, and rethrows storage errors', async () => {
    await expect(clearDownloadedBooks()).resolves.toBeUndefined();
    expect(Filesystem.rmdir).toHaveBeenCalledExactlyOnceWith({
      path: 'books',
      directory: 'DATA',
      recursive: true,
    });

    vi.mocked(Filesystem.rmdir).mockRejectedValueOnce({ code: 'OS-PLUG-FILE-0008' });
    await expect(clearDownloadedBooks()).resolves.toBeUndefined();

    vi.mocked(Filesystem.rmdir).mockRejectedValueOnce(new Error('Permission denied'));
    await expect(clearDownloadedBooks()).rejects.toThrow('Permission denied');
  });

  it('scopes clearDownloadedBooks(serverId) and clearCoverCache(serverId) to exact server namespaces without deleting sibling or prefix-similar namespaces', async () => {
    expect(isServerBookFileName('server-1-2-42.epub', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.epub.partial', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.m4abc-1.epub.partial', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.7.backup.epub.partial', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-next-2-42.epub', 'server-1')).toBe(false);
    expect(isServerBookDownloadPath('books/server-1-2-42.epub', 'server-1')).toBe(true);
    expect(isServerBookDownloadPath('books/server-1-next-2-42.epub', 'server-1')).toBe(false);

    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        {
          name: 'server-1-2-42.epub',
          type: 'file',
          size: 2048,
          mtime: 0,
          uri: 'file://books/server-1-2-42.epub',
        },
        {
          name: 'server-1-2-43.epub.partial',
          type: 'file',
          size: 512,
          mtime: 0,
          uri: 'file://books/server-1-2-43.epub.partial',
        },
        {
          name: 'server-1-next-2-42.epub',
          type: 'file',
          size: 4096,
          mtime: 0,
          uri: 'file://books/server-1-next-2-42.epub',
        },
        {
          name: 'server_rotated-1-10.epub',
          type: 'file',
          size: 4096,
          mtime: 0,
          uri: 'file://books/server_rotated-1-10.epub',
        },
      ],
    });

    await clearDownloadedBooks({
      serverId: 'server-1',
      trackedPaths: [
        'books/server-1-9-99.epub',
        'books/custom-legacy-book.epub',
        'books/server-1-next-2-42.epub',
        'books/server_rotated-1-10.epub',
        '../outside.epub',
      ],
    });

    expect(Filesystem.rmdir).not.toHaveBeenCalled();
    expect(native.deleted.sort()).toEqual([
      'books/server-1-2-42.epub',
      'books/server-1-2-43.epub.partial',
      'books/server-1-9-99.epub',
    ]);

    await clearCoverCache('server-1');
    expect(Filesystem.rmdir).toHaveBeenCalledExactlyOnceWith({
      path: 'covers/server-1',
      directory: 'DATA',
      recursive: true,
    });

    vi.mocked(Filesystem.rmdir).mockRejectedValueOnce(new Error('EACCES: cover dir busy'));
    await expect(clearCoverCache('server-1')).rejects.toThrow('EACCES: cover dir busy');
  });
});
