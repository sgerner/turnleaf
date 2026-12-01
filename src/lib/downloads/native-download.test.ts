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
    rmdir: vi.fn(),
    rename: vi.fn(),
    deleteFile: vi.fn(),
  },
}));

import { FileTransfer } from '@capacitor/file-transfer';
import { Filesystem } from '@capacitor/filesystem';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { KavitaClient } from '../kavita/client';
import { issue51VolumeDetail } from '../kavita/fixtures/issue-51-volume-detail';
import { bookCoverKey, mapSeriesToBooks } from '../kavita/mapper';
import type { KavitaSeries } from '../kavita/types';
import {
  bookDownloadPath,
  cacheCover,
  clearDownloadedBooks,
  deleteDownloadedEpub,
  downloadEpub,
  listDownloadedEpubs,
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

  it('caches distinct versioned .img files per book for multi-volume series and falls back on 404', async () => {
    const storedFiles = new Map<string, number>();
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
      const size = storedFiles.get(path);
      if (size === undefined) throw new Error('missing');
      return {
        type: 'file',
        size,
        name: path,
        mtime: 1,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      native.renamed = true;
      const bytes = storedFiles.get(from) ?? 0;
      storedFiles.delete(from);
      storedFiles.set(to, bytes);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ url, path }) => {
      if (url.includes('/api/Image/chapter-cover')) {
        throw { code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 404 } };
      }
      storedFiles.set(path.replace(/^file:\/\//, ''), 128);
      return {};
    });

    const series: KavitaSeries = {
      id: 82,
      name: 'The Seven Great Monarchies Of The Ancient Eastern World',
      libraryId: 1,
      format: 3,
      pages: 44,
      pagesRead: 0,
      created: '2026-09-05',
      latestReadDate: '0001-01-01T00:00:00',
      coverImage: 'series.webp',
    };
    const client = new KavitaClient('https://books.example.com', 'secret');
    const books = mapSeriesToBooks('server-1', series, issue51VolumeDetail);
    const urls = await Promise.all(
      books.map((book) => {
        const key = bookCoverKey(book)!;
        return cacheCover(
          client.coverUrls(key),
          'secret',
          key,
          undefined,
          'server-1',
          true,
          'https://books.example.com',
        );
      }),
    );

    expect(new Set(urls).size).toBe(4);
    expect([...storedFiles.keys()].sort()).toEqual([
      expect.stringMatching(/^covers\/server-1\/s82-v188-c1406--[a-z0-9]+\.img$/),
      expect.stringMatching(/^covers\/server-1\/s82-v189-c1407--[a-z0-9]+\.img$/),
      expect.stringMatching(/^covers\/server-1\/s82-v190-c1408--[a-z0-9]+\.img$/),
      expect.stringMatching(/^covers\/server-1\/s82-v191-c1409--[a-z0-9]+\.img$/),
    ]);
    const requestedUrls = vi.mocked(FileTransfer.downloadFile).mock.calls.map(([arg]) => arg.url);
    expect(requestedUrls.filter((url) => url.includes('/api/Image/chapter-cover'))).toHaveLength(4);
    expect(requestedUrls.filter((url) => url.includes('/api/Image/volume-cover'))).toHaveLength(4);
    expect(requestedUrls.filter((url) => url.includes('/api/Image/series-cover'))).toHaveLength(0);
  });

  it('stops native cover fallback immediately on HTTP 401 without trying volume or series URLs', async () => {
    vi.mocked(Filesystem.stat).mockRejectedValue(new Error('missing'));
    vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 401 },
    });
    const client = new KavitaClient('https://books.example.com', 'bad-key');
    const key = 's82-v188-c1406.cvs--rev1';

    await expect(
      cacheCover(
        client.coverUrls(key),
        'bad-key',
        key,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).rejects.toMatchObject({ data: { httpStatus: 401 } });
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('deletes superseded versioned .img files after atomic rename while keeping sibling book covers', async () => {
    const filesOnDisk = new Map<string, { size: number; mtime: number }>([
      ['covers/server-1/s82-v188-c1406--oldrev.img', { size: 90, mtime: 10 }],
      ['covers/server-1/s82-v188-c1406.img', { size: 80, mtime: 5 }],
      ['covers/server-1/s82-v189-c1407--sibling.img', { size: 95, mtime: 10 }],
    ]);
    const events: string[] = [];

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') {
        return { type: 'directory', size: 0, name: path, mtime: 0, uri: `file://${path}` };
      }
      const entry = filesOnDisk.get(path);
      if (!entry) throw new Error('missing');
      return {
        type: 'file',
        size: entry.size,
        name: path.split('/').pop() ?? path,
        mtime: entry.mtime,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => ({
      files: [...filesOnDisk.entries()]
        .filter(([fullPath]) => fullPath.startsWith(`${path}/`))
        .map(([fullPath, entry]) => ({
          type: 'file' as const,
          name: fullPath.slice(path.length + 1),
          size: entry.size,
          mtime: entry.mtime,
          uri: `file://${fullPath}`,
        })),
    }));
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      filesOnDisk.set(path.replace(/^file:\/\//, ''), { size: 140, mtime: 20 });
      return {};
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      native.renamed = true;
      events.push(`rename:${from}->${to}`);
      const entry = filesOnDisk.get(from);
      filesOnDisk.delete(from);
      if (entry) filesOnDisk.set(to, entry);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      if (!path.endsWith('.partial')) events.push(`delete:${path}`);
      filesOnDisk.delete(path);
    });

    const client = new KavitaClient('https://books.example.com', 'secret');
    const updatedKey = 's82-v188-c1406.cvs--newrev';
    await expect(
      cacheCover(
        client.coverUrls(updatedKey),
        'secret',
        updatedKey,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/s82-v188-c1406--newrev.img');

    expect(events).toEqual([
      'rename:covers/server-1/s82-v188-c1406--newrev.img.partial->covers/server-1/s82-v188-c1406--newrev.img',
      'delete:covers/server-1/s82-v188-c1406--oldrev.img',
      'delete:covers/server-1/s82-v188-c1406.img',
    ]);
    expect([...filesOnDisk.keys()].sort()).toEqual([
      'covers/server-1/s82-v188-c1406--newrev.img',
      'covers/server-1/s82-v189-c1407--sibling.img',
    ]);
  });

  it.each([
    { completionOrder: 'new-first', useLiveResolver: false },
    { completionOrder: 'old-first', useLiveResolver: false },
    { completionOrder: 'new-first', useLiveResolver: true },
    { completionOrder: 'old-first', useLiveResolver: true },
  ] as const)(
    'retains the current cover revision when overlapping slot downloads complete ($completionOrder, resolver=$useLiveResolver)',
    async ({ completionOrder, useLiveResolver }) => {
      const filesOnDisk = new Map<string, { size: number; mtime: number }>([
        ['covers/server-1/s82-v188-c1406--seed.img', { size: 70, mtime: 1 }],
        ['covers/server-1/s82-v189-c1407--sibling.img', { size: 95, mtime: 5 }],
      ]);
      const transferGates = new Map<
        string,
        { started: Promise<void>; release: () => void; markStarted: () => void }
      >();
      const makeGate = (key: string) => {
        let markStarted!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        const wait = new Promise<void>((resolve) => {
          release = resolve;
        });
        const gate = { started, release, markStarted, wait };
        transferGates.set(key, gate);
        return gate;
      };
      const oldGate = makeGate('oldrev');
      const newGate = makeGate('newrev');

      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'covers/server-1') {
          return { type: 'directory', size: 0, name: path, mtime: 0, uri: `file://${path}` };
        }
        const entry = filesOnDisk.get(path);
        if (!entry) throw new Error('missing');
        return {
          type: 'file',
          size: entry.size,
          name: path.split('/').pop() ?? path,
          mtime: entry.mtime,
          uri: `file://${path}`,
        };
      });
      vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => ({
        files: [...filesOnDisk.entries()]
          .filter(([fullPath]) => fullPath.startsWith(`${path}/`))
          .map(([fullPath, entry]) => ({
            type: 'file' as const,
            name: fullPath.slice(path.length + 1),
            size: entry.size,
            mtime: entry.mtime,
            uri: `file://${fullPath}`,
          })),
      }));
      vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
        native.renamed = true;
        const entry = filesOnDisk.get(from);
        filesOnDisk.delete(from);
        if (entry) filesOnDisk.set(to, entry);
      });
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        native.deleted.push(path);
        filesOnDisk.delete(path);
      });
      vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ url, path }) => {
        const targetPath = path.replace(/^file:\/\//, '');
        if (url.includes('rev=oldrev')) {
          oldGate.markStarted();
          await oldGate.wait;
          filesOnDisk.set(targetPath, { size: 120, mtime: 10 });
          return {};
        }
        if (url.includes('rev=newrev')) {
          newGate.markStarted();
          await newGate.wait;
          filesOnDisk.set(targetPath, { size: 160, mtime: 20 });
          return {};
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const client = new KavitaClient('https://books.example.com', 'secret');
      const oldKey = 's82-v188-c1406.cvs--oldrev';
      const newKey = 's82-v188-c1406.cvs--newrev';
      let currentKey = oldKey;

      const resolveKey = useLiveResolver ? () => currentKey : undefined;

      const oldDownload = cacheCover(
        client.coverUrls(oldKey),
        'secret',
        oldKey,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        undefined,
        resolveKey,
      );
      await oldGate.started;

      currentKey = newKey;
      const newDownload = cacheCover(
        client.coverUrls(newKey),
        'secret',
        newKey,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        undefined,
        resolveKey,
      );
      await newGate.started;

      if (completionOrder === 'new-first') {
        newGate.release();
        await expect(newDownload).resolves.toBe(
          'web://file://covers/server-1/s82-v188-c1406--newrev.img',
        );
        expect(filesOnDisk.has('covers/server-1/s82-v188-c1406--newrev.img')).toBe(true);

        oldGate.release();
        await expect(oldDownload).resolves.toBe(
          'web://file://covers/server-1/s82-v188-c1406--newrev.img',
        );
      } else {
        oldGate.release();
        await expect(oldDownload).resolves.toBe(
          'web://file://covers/server-1/s82-v188-c1406--oldrev.img',
        );
        expect(filesOnDisk.has('covers/server-1/s82-v188-c1406--oldrev.img')).toBe(true);

        newGate.release();
        await expect(newDownload).resolves.toBe(
          'web://file://covers/server-1/s82-v188-c1406--newrev.img',
        );
      }

      expect([...filesOnDisk.keys()].sort()).toEqual([
        'covers/server-1/s82-v188-c1406--newrev.img',
        'covers/server-1/s82-v189-c1407--sibling.img',
      ]);
    },
  );

  it.each([false, true] as const)(
    'rechecks file existence and authoritative revision inside the serialized commit when a cache hit races with held directory listing (resolver=%s)',
    async (useLiveResolver) => {
      const revAPath = 'covers/server-1/s82-v188-c1406--reva.img';
      const revBPath = 'covers/server-1/s82-v188-c1406--revb.img';
      const siblingPath = 'covers/server-1/s82-v189-c1407--sibling.img';
      const filesOnDisk = new Map<string, { size: number; mtime: number }>([
        [revAPath, { size: 110, mtime: 10 }],
        [siblingPath, { size: 95, mtime: 5 }],
      ]);

      let listingStarted!: () => void;
      let releaseListing!: () => void;
      const listingEntered = new Promise<void>((resolve) => {
        listingStarted = resolve;
      });
      const listingGate = new Promise<void>((resolve) => {
        releaseListing = resolve;
      });
      let holdNextListing = true;

      const statCalls: string[] = [];
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        statCalls.push(path);
        if (path === 'covers/server-1') {
          return { type: 'directory', size: 0, name: path, mtime: 0, uri: `file://${path}` };
        }
        const entry = filesOnDisk.get(path);
        if (!entry) throw new Error('missing');
        return {
          type: 'file',
          size: entry.size,
          name: path.split('/').pop() ?? path,
          mtime: entry.mtime,
          uri: `file://${path}`,
        };
      });
      vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => {
        if (holdNextListing) {
          holdNextListing = false;
          listingStarted();
          await listingGate;
        }
        return {
          files: [...filesOnDisk.entries()]
            .filter(([fullPath]) => fullPath.startsWith(`${path}/`))
            .map(([fullPath, entry]) => ({
              type: 'file' as const,
              name: fullPath.slice(path.length + 1),
              size: entry.size,
              mtime: entry.mtime,
              uri: `file://${fullPath}`,
            })),
        };
      });
      vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
        native.renamed = true;
        const entry = filesOnDisk.get(from);
        filesOnDisk.delete(from);
        if (entry) filesOnDisk.set(to, entry);
      });
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        native.deleted.push(path);
        filesOnDisk.delete(path);
      });
      vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
        filesOnDisk.set(path.replace(/^file:\/\//, ''), { size: 150, mtime: 20 });
        return {};
      });

      const client = new KavitaClient('https://books.example.com', 'secret');
      const revAKey = 's82-v188-c1406.cvs--reva';
      const revBKey = 's82-v188-c1406.cvs--revb';
      let currentKey = revBKey;
      const resolveKey = useLiveResolver ? () => currentKey : undefined;

      const revBDownload = cacheCover(
        client.coverUrls(revBKey),
        'secret',
        revBKey,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        undefined,
        resolveKey,
      );
      await listingEntered;

      // Catalog reverts to existing revA while revB's cleanup is waiting on Filesystem.readdir.
      currentKey = revAKey;
      const revACacheHit = cacheCover(
        client.coverUrls(revAKey),
        'secret',
        revAKey,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        undefined,
        resolveKey,
      );

      // Wait until the cache hit confirms revA via its initial stat before releasing readdir.
      await vi.waitFor(() => {
        expect(statCalls.filter((item) => item === revAPath).length).toBeGreaterThanOrEqual(1);
      });

      releaseListing();
      await expect(revBDownload).resolves.toBe(`web://file://${revBPath}`);
      await expect(revACacheHit).resolves.toBe(`web://file://${revAPath}`);

      // Serialized commit rechecked revA's existence, kept revA on disk, removed revB, and avoided re-downloading revA.
      expect(statCalls.filter((item) => item === revAPath).length).toBeGreaterThanOrEqual(2);
      expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
      expect([...filesOnDisk.keys()].sort()).toEqual([revAPath, siblingPath]);
    },
  );

  it('re-downloads or falls back cleanly when an in-flight cleanup delete removes a cached revision after initial stat', async () => {
    const revAPath = 'covers/server-1/s82-v188-c1406--reva.img';
    const revBPath = 'covers/server-1/s82-v188-c1406--revb.img';
    const filesOnDisk = new Map<string, { size: number; mtime: number }>([
      [revAPath, { size: 110, mtime: 10 }],
    ]);

    let deleteStarted!: () => void;
    let releaseDelete!: () => void;
    const deleteEntered = new Promise<void>((resolve) => {
      deleteStarted = resolve;
    });
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let holdRevADelete = true;
    const statCalls: string[] = [];

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      statCalls.push(path);
      if (path === 'covers/server-1') {
        return { type: 'directory', size: 0, name: path, mtime: 0, uri: `file://${path}` };
      }
      const entry = filesOnDisk.get(path);
      if (!entry) throw new Error('missing');
      return {
        type: 'file',
        size: entry.size,
        name: path.split('/').pop() ?? path,
        mtime: entry.mtime,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => ({
      files: [...filesOnDisk.entries()]
        .filter(([fullPath]) => fullPath.startsWith(`${path}/`))
        .map(([fullPath, entry]) => ({
          type: 'file' as const,
          name: fullPath.slice(path.length + 1),
          size: entry.size,
          mtime: entry.mtime,
          uri: `file://${fullPath}`,
        })),
    }));
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      native.renamed = true;
      const entry = filesOnDisk.get(from);
      filesOnDisk.delete(from);
      if (entry) filesOnDisk.set(to, entry);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      if (path === revAPath && holdRevADelete) {
        holdRevADelete = false;
        deleteStarted();
        await deleteGate;
      }
      filesOnDisk.delete(path);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      filesOnDisk.set(path.replace(/^file:\/\//, ''), { size: 150, mtime: 30 });
      return {};
    });

    const client = new KavitaClient('https://books.example.com', 'secret');
    const revAKey = 's82-v188-c1406.cvs--reva';
    const revBKey = 's82-v188-c1406.cvs--revb';
    let currentKey = revBKey;

    const revBDownload = cacheCover(
      client.coverUrls(revBKey),
      'secret',
      revBKey,
      undefined,
      'server-1',
      true,
      'https://books.example.com',
      undefined,
      () => currentKey,
    );
    await deleteEntered;

    // Catalog switches back to revA after deleteFile(revA) started, while revA is still visible to initial stat.
    currentKey = revAKey;
    const revARequest = cacheCover(
      client.coverUrls(revAKey),
      'secret',
      revAKey,
      undefined,
      'server-1',
      true,
      'https://books.example.com',
      undefined,
      () => currentKey,
    );
    await vi.waitFor(() => {
      expect(statCalls.filter((item) => item === revAPath).length).toBeGreaterThanOrEqual(1);
    });

    releaseDelete();
    await expect(revBDownload).resolves.toBe(`web://file://${revBPath}`);
    await expect(revARequest).resolves.toBe(`web://file://${revAPath}`);

    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(2);
    expect([...filesOnDisk.keys()]).toEqual([revAPath]);
  });

  it('serves an existing prior versioned or legacy {seriesId}.img file offline with zero network requests', async () => {
    const client = new KavitaClient('https://books.example.com', 'secret');
    const refreshedKey = 's82-v188-c1406.cvs--rev2';

    vi.mocked(Filesystem.stat).mockRejectedValue(new Error('uncached'));
    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        {
          type: 'file',
          name: 's82-v188-c1406--rev1.img',
          size: 112,
          mtime: 50,
          uri: 'file://covers/server-1/s82-v188-c1406--rev1.img',
        },
      ],
    });

    await expect(
      cacheCover(
        client.coverUrls(refreshedKey),
        'secret',
        refreshedKey,
        undefined,
        'server-1',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/s82-v188-c1406--rev1.img');

    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({ files: [] });
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1/82.img') {
        return {
          type: 'file',
          size: 96,
          name: '82.img',
          mtime: 10,
          uri: 'file://covers/server-1/82.img',
        };
      }
      throw new Error('uncached');
    });

    await expect(
      cacheCover(
        client.coverUrls(refreshedKey),
        'secret',
        refreshedKey,
        undefined,
        'server-1',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-1/82.img');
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
});
