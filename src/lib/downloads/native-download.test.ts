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
  cleanupInterruptedEpubDownloads,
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
  startEpubDownload,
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
        expect(native.deleted).toEqual(['books/server-book.epub.partial']);
        native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
        return {};
      });

    const result = expect(
      downloadEpub('https://private.example/download', 'secret', 'server-book'),
    ).resolves.toMatchObject({ relativePath: 'books/server-book.epub' });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);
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
    expect(native.deleted).toContain('books/server-book.epub.partial');
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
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
    expect(native.deleted).toContain('books/server-book.epub.partial');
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
      expect(native.deleted).toContain('books/server-book.epub.partial');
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

  it('passes 12,000 ms connect and 15,000 ms read timeouts and fails stalled transfers well under 120,750 ms', async () => {
    vi.useFakeTimers();
    vi.mocked(FileTransfer.downloadFile).mockImplementation(() => new Promise(() => {}));

    const startedAt = Date.now();
    let settledAtMs = -1;
    const promise = downloadEpub(
      'https://books.example.com/download',
      'secret',
      'stalled-book',
    ).catch((error: unknown) => {
      settledAtMs = Date.now() - startedAt;
      throw error;
    });
    const assertion = expect(promise).rejects.toMatchObject({
      status: undefined,
      connectionFailed: true,
    });

    // Attempt 1 watchdog (12,000 + 15,000 = 27,000 ms) + 750 ms retry + Attempt 2 (27,000 ms) = 54,750 ms
    await vi.advanceTimersByTimeAsync(27_000);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(FileTransfer.downloadFile).mock.calls[0]?.[0]).toMatchObject({
      connectTimeout: EPUB_CONNECT_TIMEOUT_MS,
      readTimeout: EPUB_READ_TIMEOUT_MS,
    });

    await vi.advanceTimersByTimeAsync(750);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(27_000);
    await assertion;

    expect(settledAtMs).toBe(54_750);
    expect(settledAtMs).toBeLessThan(120_750);
    expect(native.renamed).toBe(false);
  });

  it('aborts immediately during an active transfer and during the 750 ms retry wait', async () => {
    vi.useFakeTimers();
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(() => new Promise(() => {}));

    const activeSession = startEpubDownload(
      'https://books.example.com/download',
      'secret',
      'abort-active',
    );
    await vi.advanceTimersByTimeAsync(10);
    activeSession.abort();
    await expect(activeSession.result).rejects.toMatchObject({ name: 'AbortError' });

    // Now fail attempt 1 with HTTP 503 so it enters the 750 ms retry wait, then abort immediately
    vi.mocked(FileTransfer.downloadFile)
      .mockReset()
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 503 },
      });
    const retryWaitSession = startEpubDownload(
      'https://books.example.com/download',
      'secret',
      'abort-retry-wait',
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);

    retryWaitSession.abort();
    await expect(retryWaitSession.result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('rejects before starting FileTransfer when navigator.onLine is false', async () => {
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });
    try {
      await expect(
        downloadEpub('https://books.example.com/download', 'secret', 'offline-book'),
      ).rejects.toThrow(/offline/i);
      expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    } finally {
      if (previousNavigator) {
        Object.defineProperty(globalThis, 'navigator', previousNavigator);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });

  it('isolates per-run partial files so cancelling run 1 and starting run 2 never collides on late settlement, and sweeps orphans', async () => {
    let resolveRun1!: () => void;
    vi.mocked(FileTransfer.downloadFile)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun1 = () => resolve({} as never);
          }),
      )
      .mockImplementationOnce(async () => {
        native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
        return {} as never;
      });

    vi.mocked(Filesystem.readdir).mockImplementation(async () => ({
      files: [
        { name: 'orphan.epub.partial', type: 'file', size: 0, mtime: 0, uri: 'file://orphan' },
        { name: 'stale.run0.epub.partial', type: 'file', size: 0, mtime: 0, uri: 'file://stale' },
        { name: 'saved.epub', type: 'file', size: 100, mtime: 0, uri: 'file://saved' },
      ],
    }));

    const session1 = startEpubDownload('https://books.example.com/download', 'secret', 'book-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    session1.abort();
    await expect(session1.result).rejects.toMatchObject({ name: 'AbortError' });

    const session2 = startEpubDownload('https://books.example.com/download', 'secret', 'book-1');
    expect(session2.temporaryPath).not.toBe(session1.temporaryPath);
    await expect(session2.result).resolves.toMatchObject({ relativePath: 'books/book-1.epub' });

    // Late settlement of session1 cleans up session1's isolated partial file without touching session2's final EPUB
    resolveRun1();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(native.deleted).toContain(session1.temporaryPath);
    expect(native.deleted).toContain('books/orphan.epub.partial');
    expect(native.deleted).toContain('books/stale.run0.epub.partial');
    expect(native.deleted).not.toContain('books/saved.epub');
    expect(native.deleted).not.toContain('books/book-1.epub');

    native.deleted = [];
    await cleanupInterruptedEpubDownloads();
    expect(native.deleted).toEqual(['books/orphan.epub.partial', 'books/stale.run0.epub.partial']);
  });

  it.each([
    { mode: 'direct', lateOutcome: 'resolve' },
    { mode: 'session', lateOutcome: 'reject' },
  ] as const)(
    'isolates per-attempt partial paths when a timed-out attempt writes late ($mode / $lateOutcome) without corrupting, deleting, or orphaning files',
    async ({ mode, lateOutcome }) => {
      vi.useFakeTimers();
      const validEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
      const filesByPath = new Map<string, Uint8Array>();
      const bookId = `timeout-race-${mode}-${lateOutcome}`;
      const finalPath = `books/${bookId}.epub`;
      const toDataPath = (uri: string): string =>
        uri.startsWith('file://') ? uri.slice('file://'.length) : uri;

      vi.mocked(Filesystem.readdir).mockImplementation(async ({ path: dir }) => {
        const prefix = `${dir}/`;
        const files = Array.from(filesByPath.entries())
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
          .map(([key, bytes]) => ({
            name: key.slice(prefix.length),
            type: 'file' as const,
            size: bytes.byteLength,
            mtime: 0,
            uri: `file://${key}`,
          }));
        return { files };
      });

      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'books') {
          return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
        }
        const bytes = filesByPath.get(path);
        if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
        return {
          type: 'file',
          size: bytes.byteLength,
          name: path.split('/').at(-1) ?? path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      vi.mocked(Filesystem.readFile).mockImplementation(
        async ({ path, offset = 0, length = -1 }) => {
          const bytes = filesByPath.get(path);
          if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
          return {
            data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
          };
        },
      );
      vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
        const bytes = filesByPath.get(from);
        if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
        filesByPath.set(to, bytes);
        filesByPath.delete(from);
        native.renamed = true;
      });
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        native.deleted.push(path);
        filesByPath.delete(path);
      });

      let attempt0Path = '';
      let attempt1Path = '';
      let writeLateFromAttempt0!: (payload: string) => void;
      let settleAttempt0!: () => void;

      vi.mocked(FileTransfer.downloadFile)
        .mockImplementationOnce(({ path }) => {
          attempt0Path = toDataPath(path);
          filesByPath.set(
            attempt0Path,
            new TextEncoder().encode('attempt-0-stalled-partial-bytes'),
          );
          writeLateFromAttempt0 = (payload: string) => {
            filesByPath.set(attempt0Path, new TextEncoder().encode(payload));
          };
          return new Promise((resolve, reject) => {
            settleAttempt0 = () => {
              if (lateOutcome === 'resolve') {
                resolve({} as never);
              } else {
                reject({ code: 'OS-PLUG-FLTR-0008' });
              }
            };
          });
        })
        .mockImplementationOnce(async ({ path }) => {
          attempt1Path = toDataPath(path);
          expect(attempt1Path).not.toBe(attempt0Path);
          expect(filesByPath.has(attempt0Path)).toBe(true);
          expect(native.deleted).not.toContain(attempt0Path);

          filesByPath.set(attempt1Path, validEpub.slice());
          // Attempt 0 writes late garbage while Attempt 1 is completing and validating.
          writeLateFromAttempt0('<html>late timed-out overwrite during retry</html>');
          return {} as never;
        });

      const pendingResult =
        mode === 'session'
          ? startEpubDownload('https://books.example.com/download', 'secret', bookId).result
          : downloadEpub('https://books.example.com/download', 'secret', bookId);

      // Advance past Attempt 0 watchdog (12,000 + 15,000 = 27,000 ms) and 750 ms retry delay.
      await vi.advanceTimersByTimeAsync(27_000);
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(750);
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);

      const downloaded = await pendingResult;
      expect(downloaded).toMatchObject({
        relativePath: finalPath,
        size: validEpub.byteLength,
      });
      expect(filesByPath.get(finalPath)).toEqual(validEpub);
      expect(filesByPath.has(attempt1Path)).toBe(false);

      // Attempt 0 writes another late chunk after the retry already succeeded, then settles.
      writeLateFromAttempt0('<html>late timed-out write after retry completed</html>');
      expect(filesByPath.has(attempt0Path)).toBe(true);
      settleAttempt0();
      await vi.advanceTimersByTimeAsync(0);

      expect(filesByPath.has(finalPath)).toBe(true);
      expect(filesByPath.get(finalPath)).toEqual(validEpub);
      expect(native.deleted).toContain(attempt0Path);
      expect(native.deleted).not.toContain(finalPath);
      expect(Array.from(filesByPath.keys())).toEqual([finalPath]);

      await expect(verifyDownloadedEpub(finalPath)).resolves.toMatchObject({
        relativePath: finalPath,
        size: validEpub.byteLength,
      });
    },
  );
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
    expect(isServerBookFileName('server-1-2-42.attempt-1-2.epub.partial', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.backup-1.epub.partial', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.attempt-1-2.epub', 'server-1')).toBe(false);
    expect(isServerBookFileName('server-1-next-2-42.epub', 'server-1')).toBe(false);
    expect(isServerBookFileName('server-1-next-2-42.attempt-1-2.epub.partial', 'server-1')).toBe(
      false,
    );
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

describe('serialized EPUB publication, held rename rollback, and irreversible commit boundary', () => {
  function createStatefulBooksFilesystem() {
    const filesByPath = new Map<string, Uint8Array>();
    const toDataPath = (uri: string): string =>
      uri.startsWith('file://') ? uri.slice('file://'.length) : uri;

    vi.mocked(Filesystem.readdir).mockImplementation(async ({ path: dir }) => {
      const prefix = `${dir}/`;
      const files = [...filesByPath.entries()]
        .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(([key, bytes]) => ({
          name: key.slice(prefix.length),
          type: 'file' as const,
          size: bytes.byteLength,
          mtime: 0,
          uri: `file://${key}`,
        }));
      if (files.length === 0) throw { code: 'OS-PLUG-FILE-0008' };
      return { files };
    });

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'books') {
        const hasBooks = [...filesByPath.keys()].some((key) => key.startsWith('books/'));
        if (!hasBooks) throw { code: 'OS-PLUG-FILE-0008' };
        return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
      }
      const bytes = filesByPath.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        type: 'file',
        size: bytes.byteLength,
        name: path.split('/').at(-1) ?? path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });

    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = filesByPath.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
      };
    });

    const applyRename = ({ from, to }: { from: string; to: string }) => {
      const bytes = filesByPath.get(from);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      filesByPath.set(to, bytes);
      filesByPath.delete(from);
      native.renamed = true;
    };

    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      applyRename(args);
    });

    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      if (!filesByPath.has(path)) throw { code: 'OS-PLUG-FILE-0008' };
      native.deleted.push(path);
      filesByPath.delete(path);
    });

    vi.mocked(Filesystem.rmdir).mockImplementation(async ({ path }) => {
      const prefix = `${path}/`;
      let removed = false;
      for (const key of [...filesByPath.keys()]) {
        if (key === path || key.startsWith(prefix)) {
          filesByPath.delete(key);
          removed = true;
        }
      }
      if (!removed) throw { code: 'OS-PLUG-FILE-0008' };
    });

    return { filesByPath, toDataPath, applyRename };
  }

  function makeDistinctValidEpub(
    baseEpub: Uint8Array,
    extraTrailingCommentByte: number,
  ): Uint8Array {
    // Append a 1-byte ZIP archive comment by incrementing the EOCD comment length at the tail
    // only if EOCD comment length is 0; otherwise return a copy of baseEpub.
    const eocdOffset = baseEpub.byteLength - 22;
    if (
      eocdOffset >= 0 &&
      baseEpub[eocdOffset] === 0x50 &&
      baseEpub[eocdOffset + 1] === 0x4b &&
      baseEpub[eocdOffset + 2] === 0x05 &&
      baseEpub[eocdOffset + 3] === 0x06 &&
      baseEpub[eocdOffset + 20] === 0 &&
      baseEpub[eocdOffset + 21] === 0
    ) {
      const copy = new Uint8Array(baseEpub.byteLength + 1);
      copy.set(baseEpub, 0);
      copy[eocdOffset + 20] = 1;
      copy[eocdOffset + 21] = 0;
      copy[baseEpub.byteLength] = extraTrailingCommentByte & 0xff;
      return copy;
    }
    return baseEpub.slice();
  }

  it('rolls back a held rename on cancel (unlinking fresh downloads, restoring prior offline copies, and honoring irreversible post-rename commits)', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const priorOfflineCopy = makeDistinctValidEpub(baseEpub, 0x41);
    const updatedCopy = makeDistinctValidEpub(baseEpub, 0x42);
    expect(priorOfflineCopy.byteLength).toBe(baseEpub.byteLength + 1);
    expect(priorOfflineCopy).not.toEqual(updatedCopy);

    const { filesByPath, toDataPath, applyRename } = createStatefulBooksFilesystem();

    // 1. Fresh download cancelled while Filesystem.rename(winningPath -> finalPath) is held.
    let releaseFreshRename!: () => void;
    let freshRenameEntered!: () => void;
    const freshRenameStarted = new Promise<void>((resolve) => {
      freshRenameEntered = resolve;
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      filesByPath.set(toDataPath(path), updatedCopy.slice());
      return {} as never;
    });
    vi.mocked(Filesystem.rename).mockImplementationOnce(async (args) => {
      freshRenameEntered();
      await new Promise<void>((resolve) => {
        releaseFreshRename = resolve;
      });
      applyRename(args);
    });

    const freshCommitSpy = vi.fn();
    const freshSession = startEpubDownload(
      'https://books.example.com/download',
      'secret',
      'held-fresh',
      { onIrreversibleCommit: freshCommitSpy },
    );
    await freshRenameStarted;
    expect(freshSession.committed).toBe(false);

    freshSession.abort();
    releaseFreshRename();

    await expect(freshSession.result).rejects.toMatchObject({ name: 'AbortError' });
    expect(freshSession.committed).toBe(false);
    expect(freshCommitSpy).not.toHaveBeenCalled();
    expect([...filesByPath.keys()]).toEqual([]);

    // 2. Existing offline copy cancelled while Filesystem.rename(winningPath -> finalPath) is held:
    //    restores priorOfflineCopy inside the path lock before concurrent verifyDownloadedEpub runs.
    const existingBookId = 'held-existing';
    const existingFinalPath = `books/${existingBookId}.epub`;
    filesByPath.set(existingFinalPath, priorOfflineCopy.slice());

    let releaseUpdateRename!: () => void;
    let updateRenameEntered!: () => void;
    const updateRenameStarted = new Promise<void>((resolve) => {
      updateRenameEntered = resolve;
    });

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      filesByPath.set(toDataPath(path), updatedCopy.slice());
      return {} as never;
    });
    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      if (args.to === existingFinalPath && args.from === updateSession.temporaryPath) {
        updateRenameEntered();
        await new Promise<void>((resolve) => {
          releaseUpdateRename = resolve;
        });
      }
      applyRename(args);
    });

    const updateCommitSpy = vi.fn();
    const updateSession = startEpubDownload(
      'https://books.example.com/download',
      'secret',
      existingBookId,
      { onIrreversibleCommit: updateCommitSpy },
    );
    await updateRenameStarted;
    expect(updateSession.committed).toBe(false);

    // Cancel while rename is held AND concurrently verify the offline copy (serialized behind rollback).
    updateSession.abort();
    const concurrentVerify = verifyDownloadedEpub(existingFinalPath);
    const concurrentListing = listDownloadedEpubs();

    releaseUpdateRename();

    await expect(updateSession.result).rejects.toMatchObject({ name: 'AbortError' });
    expect(updateSession.committed).toBe(false);
    expect(updateCommitSpy).not.toHaveBeenCalled();
    await expect(concurrentVerify).resolves.toMatchObject({
      relativePath: existingFinalPath,
      size: priorOfflineCopy.byteLength,
    });
    await expect(concurrentListing).resolves.toEqual([
      { relativePath: existingFinalPath, size: priorOfflineCopy.byteLength },
    ]);
    expect(filesByPath.get(existingFinalPath)).toEqual(priorOfflineCopy);
    expect([...filesByPath.keys()]).toEqual([existingFinalPath]);

    // 3. Once rename settles without prior cancellation, publication crosses the irreversible commit point
    //    even if abort() is invoked inside onIrreversibleCommit or while post-commit backup deletion is pending.
    const defaultDeleteFile = vi.mocked(Filesystem.deleteFile).getMockImplementation()!;
    let releaseBackupDelete!: () => void;
    let backupDeleteEntered!: () => void;
    const backupDeleteStarted = new Promise<void>((resolve) => {
      backupDeleteEntered = resolve;
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async (args) => {
      if (args.path.includes('-backup-')) {
        backupDeleteEntered();
        await new Promise<void>((resolve) => {
          releaseBackupDelete = resolve;
        });
      }
      return defaultDeleteFile(args);
    });
    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      applyRename(args);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      filesByPath.set(toDataPath(path), updatedCopy.slice());
      return {} as never;
    });

    let abortCalledInsideCommit = false;
    const committedController = new AbortController();
    const committedSession = startEpubDownload(
      'https://books.example.com/download',
      'test-api-key',
      existingBookId,
      {
        signal: committedController.signal,
        onIrreversibleCommit: () => {
          expect(committedSession.committed).toBe(true);
          committedSession.abort();
          abortCalledInsideCommit = true;
        },
      },
    );

    await backupDeleteStarted;
    // Aborting both the session and parent signal while backup deletion is pending post-commit must be a no-op.
    committedSession.abort();
    committedController.abort();
    releaseBackupDelete();

    await expect(committedSession.result).resolves.toMatchObject({
      relativePath: existingFinalPath,
      size: updatedCopy.byteLength,
    });
    expect(abortCalledInsideCommit).toBe(true);
    expect(committedSession.committed).toBe(true);
    expect(committedSession.signal.aborted).toBe(false);
    expect(filesByPath.get(existingFinalPath)).toEqual(updatedCopy);
    expect([...filesByPath.keys()]).toEqual([existingFinalPath]);
    vi.mocked(Filesystem.deleteFile).mockImplementation(defaultDeleteFile);
  });

  it('serializes a replacement download behind a held rename rollback (both explicit cancel and un-aborted superseding downloadEpub)', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const firstBytes = makeDistinctValidEpub(baseEpub, 0x51);
    const secondBytes = makeDistinctValidEpub(baseEpub, 0x52);
    const thirdBytes = makeDistinctValidEpub(baseEpub, 0x53);

    const { filesByPath, toDataPath, applyRename } = createStatefulBooksFilesystem();
    const bookId = 'held-replacement';
    const finalPath = `books/${bookId}.epub`;

    // Case A: Session 1 cancelled while rename is held, Session 2 started immediately before Session 1's rename settles.
    let releaseRename1!: () => void;
    let rename1Entered!: () => void;
    const rename1Started = new Promise<void>((resolve) => {
      rename1Entered = resolve;
    });

    vi.mocked(FileTransfer.downloadFile)
      .mockImplementationOnce(async ({ path }) => {
        filesByPath.set(toDataPath(path), firstBytes.slice());
        return {} as never;
      })
      .mockImplementationOnce(async ({ path }) => {
        filesByPath.set(toDataPath(path), secondBytes.slice());
        return {} as never;
      });

    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      if (args.from === session1.temporaryPath && args.to === finalPath) {
        rename1Entered();
        await new Promise<void>((resolve) => {
          releaseRename1 = resolve;
        });
      }
      applyRename(args);
    });

    const session1 = startEpubDownload('https://books.example.com/download', 'secret', bookId);
    await rename1Started;

    session1.abort();
    const session2 = startEpubDownload('https://books.example.com/download', 'secret', bookId);
    // Give session2 time to finish FileTransfer + validation and queue behind session1's path lock.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session2.committed).toBe(false);

    releaseRename1();

    await expect(session1.result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(session2.result).resolves.toMatchObject({
      relativePath: finalPath,
      size: secondBytes.byteLength,
    });
    expect(session1.committed).toBe(false);
    expect(session2.committed).toBe(true);
    expect(filesByPath.get(finalPath)).toEqual(secondBytes);
    expect([...filesByPath.keys()]).toEqual([finalPath]);

    // Case B: Direct downloadEpub #3 started while downloadEpub #2b's rename is held without an AbortSignal:
    // latestDownloadIntentByPath supersedes #2b, rolls back to secondBytes, and publishes thirdBytes.
    let releaseSupersedeRename!: () => void;
    let supersedeRenameEntered!: () => void;
    const supersedeRenameStarted = new Promise<void>((resolve) => {
      supersedeRenameEntered = resolve;
    });
    let firstAttemptPartial = '';

    vi.mocked(FileTransfer.downloadFile)
      .mockImplementationOnce(async ({ path }) => {
        firstAttemptPartial = toDataPath(path);
        filesByPath.set(firstAttemptPartial, firstBytes.slice());
        return {} as never;
      })
      .mockImplementationOnce(async ({ path }) => {
        filesByPath.set(toDataPath(path), thirdBytes.slice());
        return {} as never;
      });

    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      if (args.from === firstAttemptPartial && args.to === finalPath) {
        supersedeRenameEntered();
        await new Promise<void>((resolve) => {
          releaseSupersedeRename = resolve;
        });
      }
      applyRename(args);
    });

    const supersededPromise = downloadEpub(
      'https://books.example.com/download',
      'secret',
      bookId,
      undefined,
      'https://books.example.com',
      { runId: 'superseded-run' },
    );
    await supersedeRenameStarted;

    const replacementPromise = downloadEpub(
      'https://books.example.com/download',
      'secret',
      bookId,
      undefined,
      'https://books.example.com',
      { runId: 'replacement-run' },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    releaseSupersedeRename();

    await expect(supersededPromise).rejects.toMatchObject({ name: 'AbortError' });
    await expect(replacementPromise).resolves.toMatchObject({
      relativePath: finalPath,
      size: thirdBytes.byteLength,
    });
    expect(filesByPath.get(finalPath)).toEqual(thirdBytes);
    expect([...filesByPath.keys()]).toEqual([finalPath]);
  });

  it('serializes held rename rollback with deleteDownloadedEpub and clearDownloadedBooks (server deletion) so no files resurrect', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const existingBytes = makeDistinctValidEpub(baseEpub, 0x61);
    const incomingBytes = makeDistinctValidEpub(baseEpub, 0x62);

    const { filesByPath, toDataPath, applyRename } = createStatefulBooksFilesystem();
    const bookId = 'held-cleanup';
    const finalPath = `books/${bookId}.epub`;

    // 1. Held rename (updating an existing offline copy) vs per-book deleteDownloadedEpub:
    //    neither incomingBytes nor backed-up existingBytes may survive deletion.
    filesByPath.set(finalPath, existingBytes.slice());
    let releasePerBookRename!: () => void;
    let perBookRenameEntered!: () => void;
    const perBookRenameStarted = new Promise<void>((resolve) => {
      perBookRenameEntered = resolve;
    });

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      filesByPath.set(toDataPath(path), incomingBytes.slice());
      return {} as never;
    });
    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      if (args.from === perBookSession.temporaryPath && args.to === finalPath) {
        perBookRenameEntered();
        await new Promise<void>((resolve) => {
          releasePerBookRename = resolve;
        });
      }
      applyRename(args);
    });

    const perBookSession = startEpubDownload(
      'https://books.example.com/download',
      'secret',
      bookId,
    );
    await perBookRenameStarted;

    let deleteSettled = false;
    const deletePromise = deleteDownloadedEpub(finalPath).then(() => {
      deleteSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // deleteDownloadedEpub must wait for the held rename + rollback inside withBookPathLock.
    expect(deleteSettled).toBe(false);

    releasePerBookRename();

    await expect(perBookSession.result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(deletePromise).resolves.toBeUndefined();
    expect(deleteSettled).toBe(true);
    expect([...filesByPath.keys()]).toEqual([]);

    // 2. Held rename vs clearDownloadedBooks() (server deletion):
    //    rmdir('books') must wait until held rename settles and rolls back, leaving zero files in books/.
    filesByPath.set(finalPath, existingBytes.slice());
    filesByPath.set('books/other-saved.epub', existingBytes.slice());

    let releaseServerRename!: () => void;
    let serverRenameEntered!: () => void;
    const serverRenameStarted = new Promise<void>((resolve) => {
      serverRenameEntered = resolve;
    });
    vi.mocked(Filesystem.rmdir).mockClear();

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      filesByPath.set(toDataPath(path), incomingBytes.slice());
      return {} as never;
    });
    vi.mocked(Filesystem.rename).mockImplementation(async (args) => {
      if (args.from === serverSession.temporaryPath && args.to === finalPath) {
        serverRenameEntered();
        await new Promise<void>((resolve) => {
          releaseServerRename = resolve;
        });
      }
      applyRename(args);
    });

    const serverSession = startEpubDownload('https://books.example.com/download', 'secret', bookId);
    await serverRenameStarted;

    serverSession.abort();
    let clearSettled = false;
    const clearPromise = clearDownloadedBooks().then(() => {
      clearSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(clearSettled).toBe(false);
    expect(Filesystem.rmdir).not.toHaveBeenCalled();

    releaseServerRename();

    await expect(serverSession.result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(clearPromise).resolves.toBeUndefined();
    expect(clearSettled).toBe(true);
    expect(Filesystem.rmdir).toHaveBeenCalledExactlyOnceWith({
      path: 'books',
      directory: 'DATA',
      recursive: true,
    });
    expect([...filesByPath.keys()]).toEqual([]);
  });

  it('aborts while FileTransfer.addListener is pending and removes the late listener handle on resolution', async () => {
    const removeHandle = vi.fn(async () => {});
    let resolveListener!: (handle: { remove: () => Promise<void> }) => void;
    vi.mocked(FileTransfer.addListener).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListener = resolve;
        }),
    );

    const session = startEpubDownload(
      'https://books.example.com/download',
      'secret',
      'pending-listener',
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    session.abort();

    await expect(session.result).rejects.toMatchObject({ name: 'AbortError' });
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();

    resolveListener({ remove: removeHandle });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removeHandle).toHaveBeenCalledOnce();
  });
});
