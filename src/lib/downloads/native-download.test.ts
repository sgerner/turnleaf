// @vitest-environment node

import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PNG_COVER = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  ),
);

const native = vi.hoisted(() => ({
  body: new Uint8Array(),
  deleted: [] as string[],
  renamed: false,
  connected: true,
  platform: 'ios' as 'ios' | 'android',
  httpRequest: vi.fn(),
  privateDownloadFile: vi.fn(),
  privateCancelTransfer: vi.fn(),
  privateAddListener: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => native.platform,
    convertFileSrc: (value: string) => `web://${value}`,
  },
  CapacitorHttp: {
    request: native.httpRequest,
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: native.connected,
      connectionType: native.connected ? 'wifi' : 'none',
    })),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: native.privateDownloadFile,
    cancelTransfer: native.privateCancelTransfer,
    addListener: native.privateAddListener,
    exportMarkdown: vi.fn(),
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
import { Network } from '@capacitor/network';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { isKavitaNetworkFailure } from '../kavita/reachability';
import { KavitaError } from '../kavita/redirects';
import { beginEpubDownloadSession } from './download-session';
import { EpubValidationError } from './epub-validation';
import {
  bookDownloadPath,
  cacheCover,
  clearCoverCache,
  clearDownloadedBooks,
  deleteDownloadedEpubs,
  deleteDownloadedEpub,
  downloadEpub,
  EpubTransferError,
  hasRasterCoverSignature,
  hasZipArchiveSignature,
  isNativeTransferNetworkFailure,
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
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  native.body = new TextEncoder().encode(`<html>${'server error '.repeat(20)}</html>`);
  native.deleted = [];
  native.renamed = false;
  native.connected = true;
  native.platform = 'ios';
  native.httpRequest.mockReset().mockRejectedValue(new Error('Network unreachable'));
  native.privateDownloadFile.mockReset().mockResolvedValue({});
  native.privateCancelTransfer.mockReset().mockResolvedValue(undefined);
  native.privateAddListener.mockReset().mockResolvedValue({ remove: vi.fn(async () => {}) });
  vi.mocked(Network.getStatus)
    .mockReset()
    .mockImplementation(async () => ({
      connected: native.connected,
      connectionType: native.connected ? 'wifi' : 'none',
    }));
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

function makeDeflatedArchive(
  entries: Array<{ name: string; data: Uint8Array }>,
): Uint8Array<ArrayBuffer> {
  const write16 = (bytes: Uint8Array, offset: number, value: number) => {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
  };
  const write32 = (bytes: Uint8Array, offset: number, value: number) => {
    write16(bytes, offset, value);
    write16(bytes, offset + 2, value >>> 16);
  };
  const items = entries.map((entry) => ({
    name: new TextEncoder().encode(entry.name),
    compressed: new Uint8Array(deflateRawSync(entry.data)),
    uncompressedSize: entry.data.length,
    crc: crc32(entry.data),
  }));
  const localSize = items.reduce(
    (sum, item) => sum + 30 + item.name.length + item.compressed.length,
    0,
  );
  const centralSize = items.reduce((sum, item) => sum + 46 + item.name.length, 0);
  const out = new Uint8Array(localSize + centralSize + 22);
  let offset = 0;
  const localOffsets: number[] = [];
  for (const item of items) {
    localOffsets.push(offset);
    write32(out, offset, 0x04034b50);
    write16(out, offset + 4, 20);
    write16(out, offset + 6, 0x800);
    write16(out, offset + 8, 8);
    write32(out, offset + 14, item.crc);
    write32(out, offset + 18, item.compressed.length);
    write32(out, offset + 22, item.uncompressedSize);
    write16(out, offset + 26, item.name.length);
    offset += 30;
    out.set(item.name, offset);
    offset += item.name.length;
    out.set(item.compressed, offset);
    offset += item.compressed.length;
  }
  const centralOffset = offset;
  items.forEach((item, index) => {
    write32(out, offset, 0x02014b50);
    write16(out, offset + 4, 20);
    write16(out, offset + 6, 20);
    write16(out, offset + 8, 0x800);
    write16(out, offset + 10, 8);
    write32(out, offset + 16, item.crc);
    write32(out, offset + 20, item.compressed.length);
    write32(out, offset + 24, item.uncompressedSize);
    write16(out, offset + 28, item.name.length);
    write32(out, offset + 42, localOffsets[index]!);
    offset += 46;
    out.set(item.name, offset);
    offset += item.name.length;
  });
  write32(out, offset, 0x06054b50);
  write16(out, offset + 8, items.length);
  write16(out, offset + 10, items.length);
  write32(out, offset + 12, centralSize);
  write32(out, offset + 16, centralOffset);
  return out;
}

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
    for (const [request] of vi.mocked(FileTransfer.downloadFile).mock.calls) {
      expect(request).toMatchObject({ connectTimeout: 10_000, readTimeout: 10_000 });
    }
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

  it('uses a fresh partial path for a retry and cancels during the retry delay', async () => {
    vi.useFakeTimers();
    vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 503 },
    });
    const session = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/download',
      apiKey: 'secret',
      bookId: 'retry-cancel-book',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(FileTransfer.downloadFile).toHaveBeenCalledOnce();
    const firstPath = vi.mocked(FileTransfer.downloadFile).mock.calls[0]?.[0].path;
    expect(firstPath).toContain(`${session.runId}.epub.partial`);

    session.abort();
    await expect(session.result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(FileTransfer.downloadFile).toHaveBeenCalledOnce();
    expect(session.committed).toBe(false);
  });

  it('keeps a cancelled transfer isolated from a new session when the native request settles late', async () => {
    let resolveFirstTransfer!: () => void;
    let firstTransferStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstTransferStarted = resolve;
    });
    vi.mocked(FileTransfer.downloadFile)
      .mockImplementationOnce(() => {
        firstTransferStarted();
        return new Promise((resolve) => {
          resolveFirstTransfer = () => resolve({} as never);
        });
      })
      .mockImplementationOnce(async () => {
        native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
        return {} as never;
      });

    const first = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/download',
      apiKey: 'secret',
      bookId: 'same-book',
    });
    await started;
    first.abort();
    await expect(first.result).rejects.toMatchObject({ name: 'AbortError' });

    const second = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/download',
      apiKey: 'secret',
      bookId: 'same-book',
    });
    expect(second.temporaryPath).not.toBe(first.temporaryPath);
    await expect(second.result).resolves.toMatchObject({
      relativePath: 'books/same-book.epub',
    });

    resolveFirstTransfer();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(native.deleted).toContain(first.temporaryPath);
    expect(native.deleted).not.toContain('books/same-book.epub');
  });

  it('completes publication if cancellation arrives after the final rename starts', async () => {
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    let beginRename!: () => void;
    let finishRename!: () => void;
    const renameStarted = new Promise<void>((resolve) => {
      beginRename = resolve;
    });
    vi.mocked(Filesystem.rename).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRename = resolve;
          beginRename();
        }),
    );

    const session = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/download',
      apiKey: 'secret',
      bookId: 'publish-race-book',
    });
    await renameStarted;
    expect(session.committed).toBe(true);

    session.abort();
    expect(session.signal.aborted).toBe(false);
    finishRename();
    await expect(session.result).resolves.toMatchObject({
      relativePath: 'books/publish-race-book.epub',
    });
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

  it('unwraps a multi-file chapter CBZ archive, saves only the matched EPUB, and passes verification', async () => {
    const primaryEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const comment = new TextEncoder().encode('secondary-edition');
    const secondaryEpub = new Uint8Array(primaryEpub.length + comment.length);
    secondaryEpub.set(primaryEpub);
    secondaryEpub[primaryEpub.length - 2] = comment.length;
    secondaryEpub[primaryEpub.length - 1] = 0;
    secondaryEpub.set(comment, primaryEpub.length);

    const outerCbz = makeDeflatedArchive([
      { name: 'edition-1/edition-1.epub', data: primaryEpub },
      { name: 'edition-2/edition-2.epub', data: secondaryEpub },
      { name: 'scan/supplement.pdf', data: new TextEncoder().encode('%PDF-1.7 test') },
    ]);
    native.body = outerCbz;
    vi.mocked(Filesystem.writeFile).mockImplementationOnce(async ({ data }) => {
      native.body = new Uint8Array(Buffer.from(data as string, 'base64'));
      return { uri: 'file://prepared.epub' };
    });

    const downloaded = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=1406',
      'secret',
      'primary-82-1406.file-2115',
      undefined,
      'https://books.example.com',
      undefined,
      undefined,
      {
        archiveTarget: {
          fileName: 'edition-2.epub',
          expectedByteSize: secondaryEpub.length,
          epubIndex: 1,
        },
      },
    );

    expect(downloaded).toMatchObject({
      relativePath: 'books/primary-82-1406.file-2115.epub',
      size: secondaryEpub.length,
    });
    expect(native.renamed).toBe(true);
    expect(native.body).toEqual(secondaryEpub);
    await expect(verifyDownloadedEpub(downloaded.relativePath)).resolves.toMatchObject({
      relativePath: 'books/primary-82-1406.file-2115.epub',
      size: secondaryEpub.length,
    });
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
  beforeEach(() => {
    native.body = PNG_COVER;
  });

  it('recognizes a normal PNG cover signature', () => {
    expect(hasRasterCoverSignature(PNG_COVER.subarray(0, 16))).toBe(true);
  });

  it('serves a cached cover after validating its raster header without creating parent directories', async () => {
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

describe('Android private transfer boundary and manifest permissions', () => {
  beforeEach(() => {
    native.platform = 'android';
  });

  it('routes Android EPUB downloads, retries, same-origin redirects, and progress through AppPrivateTransfer without FileTransfer', async () => {
    vi.useFakeTimers();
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
    native.privateAddListener.mockImplementationOnce(async (_event, callback) => {
      progressHandler = callback;
      return { remove: removeListener };
    });

    native.privateDownloadFile
      .mockRejectedValueOnce({ code: 'OS-PLUG-FLTR-0008' })
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 302, headers: { Location: '/kavita/download/final?chapterId=9' } },
      })
      .mockImplementationOnce(async ({ url }) => {
        progressHandler?.({
          type: 'download',
          url,
          bytes: 75,
          contentLength: 100,
          lengthComputable: true,
        });
        native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
        return { path: 'file://books/android-book.epub.partial' };
      });

    const progressUpdates: number[] = [];
    const pending = expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=9',
        'secret',
        'android-book',
        (percent) => progressUpdates.push(percent),
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/android-book.epub' });
    await Promise.all([pending, vi.runAllTimersAsync()]);

    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(FileTransfer.addListener).not.toHaveBeenCalled();
    expect(native.privateDownloadFile).toHaveBeenCalledTimes(3);
    const firstAttemptPath = native.privateDownloadFile.mock.calls[0]?.[0].path;
    const retryPath = native.privateDownloadFile.mock.calls[1]?.[0].path;
    expect(retryPath).not.toBe(firstAttemptPath);
    expect(native.privateDownloadFile.mock.calls[2]?.[0].path).toBe(retryPath);
    expect(native.privateDownloadFile.mock.calls[2]?.[0]).toMatchObject({
      url: 'https://books.example.com/kavita/download/final?chapterId=9',
      headers: { 'x-api-key': 'secret' },
      disableRedirects: true,
      connectTimeout: 10_000,
      readTimeout: 10_000,
      progress: true,
      serverOrigin: 'https://books.example.com',
    });
    expect(progressUpdates).toEqual([75]);
    expect(removeListener).toHaveBeenCalledOnce();
    expect(native.renamed).toBe(true);
  });

  it('rejects unsafe Android redirects before sending x-api-key and routes Android cover caching through AppPrivateTransfer', async () => {
    native.privateDownloadFile.mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 307, headers: { Location: 'http://books.example.com/download' } },
    });

    await expect(
      downloadEpub(
        'https://books.example.com/download',
        'secret',
        'android-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toThrow('redirected from HTTPS to insecure HTTP');
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.deleted).toContain('books/android-book.epub.partial');

    let coverSaved = false;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-android') throw new Error('missing dir');
      if (path === 'covers/server-android/12.img' && !coverSaved) throw new Error('uncached');
      return {
        type: 'file',
        size: 128,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    native.body = PNG_COVER;
    native.privateDownloadFile.mockImplementationOnce(async () => {
      coverSaved = true;
      return { path: 'file://covers/server-android/12.img.partial' };
    });

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=12',
        'secret',
        12,
        undefined,
        'server-android',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/server-android/12.img');

    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(native.privateDownloadFile).toHaveBeenLastCalledWith({
      url: 'https://books.example.com/api/Image/series-cover?seriesId=12',
      path: 'file://covers/server-android/12.img.partial',
      headers: { 'x-api-key': 'secret' },
      disableRedirects: true,
      connectTimeout: 5_000,
      readTimeout: 5_000,
      serverOrigin: 'https://books.example.com',
    });
  });

  it('keeps AndroidManifest.xml Internet-only and registers permissionless AppPrivateTransferPlugin', () => {
    const manifest = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');
    const declaredPermissions = Array.from(
      manifest.matchAll(/<uses-permission(?:-sdk-23)?\b[^>]*\bandroid:name="([^"]+)"/g),
      (match) => match[1],
    );
    expect(declaredPermissions).toEqual(['android.permission.INTERNET']);
    expect(manifest).not.toMatch(/EXTERNAL_STORAGE/);

    const pluginSource = readFileSync(
      'android/app/src/main/java/app/turnleaf/reader/AppPrivateTransferPlugin.java',
      'utf8',
    );
    expect(pluginSource).toContain('@CapacitorPlugin(name = "AppPrivateTransfer")');
    expect(pluginSource).not.toContain('@Permission');
    expect(pluginSource).toContain('Intent.ACTION_CREATE_DOCUMENT');

    const mainActivity = readFileSync(
      'android/app/src/main/java/app/turnleaf/reader/MainActivity.java',
      'utf8',
    );
    expect(mainActivity).toContain('registerPlugin(AppPrivateTransferPlugin.class);');
  });

  it('blocks Android EPUB and cover dispatches when disconnected before dispatch or between redirect hops while allowing unvalidated LAN Wi-Fi', async () => {
    // 0. Unvalidated LAN Wi-Fi (connected=false, connectionType='wifi') remains an active transport
    vi.mocked(Network.getStatus).mockResolvedValueOnce({
      connected: false,
      connectionType: 'wifi',
    });
    vi.mocked(Network.getStatus).mockResolvedValueOnce({
      connected: false,
      connectionType: 'wifi',
    });
    native.privateDownloadFile.mockImplementationOnce(async () => {
      native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      return { path: 'file://books/lan-book.epub.partial' };
    });
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=9',
        'secret',
        'lan-book',
        undefined,
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/lan-book.epub' });
    native.privateDownloadFile.mockClear();
    vi.mocked(Filesystem.getUri).mockClear();
    native.renamed = false;

    // 1. Offline via Network.getStatus() before EPUB dispatch
    native.connected = false;
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=9',
        'secret',
        'offline-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));
    expect(native.privateDownloadFile).not.toHaveBeenCalled();
    expect(Filesystem.getUri).not.toHaveBeenCalled();
    expect(native.renamed).toBe(false);

    // 2. WebView navigator.onLine=false despite stale connected plugin status
    native.connected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=9',
        'secret',
        'offline-webview-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));
    expect(native.privateDownloadFile).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    // 3. Disconnect after allowDownload/staging right before cover dispatch
    vi.mocked(Filesystem.stat).mockRejectedValue(new Error('uncached'));
    const allowDownload = vi.fn(async () => true);
    vi.mocked(Filesystem.getUri).mockImplementationOnce(async ({ path }) => {
      native.connected = false;
      return { uri: `file://${path}` };
    });

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=15',
        'secret',
        15,
        undefined,
        'server-android',
        allowDownload,
        'https://books.example.com',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));
    expect(allowDownload).toHaveBeenCalledOnce();
    expect(native.privateDownloadFile).not.toHaveBeenCalled();
    expect(native.deleted).toContain('covers/server-android/15.img.partial');

    // 4. Disconnect between a validated 302 redirect hop and the next hop
    native.connected = true;
    native.deleted = [];
    native.privateDownloadFile.mockImplementationOnce(async () => {
      native.connected = false;
      throw {
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 302, headers: { Location: '/api/Download/chapter?step=2' } },
      };
    });

    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=9',
        'secret',
        'redirect-drop-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));
    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.deleted).toContain('books/redirect-drop-book.epub.partial');
    expect(native.renamed).toBe(false);
  });

  it('aborts EPUB retry when connectivity drops immediately after failure or during retry backoff', async () => {
    vi.useFakeTimers();

    // Case 1: Disconnect immediately after HTTP 503 failure before retry is scheduled
    native.privateDownloadFile.mockImplementationOnce(async () => {
      native.connected = false;
      throw {
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 503 },
      };
    });

    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=11',
        'secret',
        'retry-offline-immediate',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));
    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).not.toContain(
      'detail=download-retry',
    );

    // Case 2: Disconnect during the 750ms retry backoff before attempt 2 dispatches
    clearDiagnostics();
    native.privateDownloadFile.mockClear();
    native.connected = true;
    native.privateDownloadFile.mockRejectedValueOnce({ code: 'OS-PLUG-FLTR-0008' });

    const pending = expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=12',
        'secret',
        'retry-offline-backoff',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));

    await vi.advanceTimersByTimeAsync(200);
    native.connected = false;
    await Promise.all([pending, vi.runAllTimersAsync()]);

    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.deleted).toContain('books/retry-offline-backoff.epub.partial');
    expect(native.renamed).toBe(false);
  });

  it('propagates AbortSignal cancellation before dispatch, during retry backoff, and into AppPrivateTransfer.cancelTransfer', async () => {
    // 1. Cancelled while Network.getStatus() is pending before dispatch
    const preDispatchController = new AbortController();
    vi.mocked(Network.getStatus).mockImplementationOnce(async () => {
      preDispatchController.abort();
      return { connected: true, connectionType: 'wifi' };
    });

    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=20',
        'secret',
        'cancel-pre-dispatch',
        undefined,
        'https://books.example.com',
        undefined,
        preDispatchController.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.privateDownloadFile).not.toHaveBeenCalled();

    // 2. Cancelled in-flight on Android forwards cancelTransfer(transferId) and cleans up partial
    const inFlightController = new AbortController();
    let capturedTransferId: string | undefined;
    let releaseTransfer!: () => void;
    let startedTransfer!: () => void;
    const transferStarted = new Promise<void>((resolve) => {
      startedTransfer = resolve;
    });
    native.privateDownloadFile.mockImplementationOnce(
      ({ transferId }: { transferId?: string }) =>
        new Promise((_resolve, reject) => {
          capturedTransferId = transferId;
          startedTransfer();
          releaseTransfer = () =>
            reject({ code: 'OS-PLUG-FLTR-0011', message: 'The file transfer was cancelled.' });
        }),
    );
    native.privateCancelTransfer.mockImplementationOnce(async () => {
      releaseTransfer();
    });

    const inFlightPromise = downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=21',
      'secret',
      'cancel-in-flight',
      undefined,
      'https://books.example.com',
      undefined,
      inFlightController.signal,
    );
    await transferStarted;
    expect(capturedTransferId).toMatch(/^transfer-\d+$/);
    inFlightController.abort();

    await expect(inFlightPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.privateCancelTransfer).toHaveBeenCalledExactlyOnceWith({
      transferId: capturedTransferId,
    });
    expect(native.deleted).toContain('books/cancel-in-flight.epub.partial');
    expect(native.renamed).toBe(false);

    // 3. Cancelled during the 750ms retry backoff wakes immediately without dispatching retry
    vi.useFakeTimers();
    native.privateDownloadFile.mockClear();
    const backoffController = new AbortController();
    native.privateDownloadFile.mockRejectedValueOnce({ code: 'OS-PLUG-FLTR-0008' });

    const backoffPromise = downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=22',
      'secret',
      'cancel-backoff',
      undefined,
      'https://books.example.com',
      undefined,
      backoffController.signal,
    );
    await vi.advanceTimersByTimeAsync(100);
    backoffController.abort();

    await expect(backoffPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.deleted).toContain('books/cancel-backoff.epub.partial');
    expect(native.renamed).toBe(false);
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

  it('deletes only finalized EPUBs under books and reports unsafe paths and I/O failures', async () => {
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      if (path === 'books/root.epub') throw new Error('Permission denied');
      if (path === 'books/missing.epub') {
        throw Object.assign(new Error('Missing'), { code: 'OS-PLUG-FILE-0008' });
      }
    });

    const result = await deleteDownloadedEpubs([
      'books/missing.epub',
      'books/nested/inside.epub',
      'books/root.epub',
      'books/../outside.epub',
      'books/pending.epub.partial',
    ]);

    expect(native.deleted.sort()).toEqual(
      ['books/missing.epub', 'books/root.epub', 'books/nested/inside.epub'].sort(),
    );
    expect(result.removedPaths.sort()).toEqual(
      ['books/missing.epub', 'books/nested/inside.epub'].sort(),
    );
    expect(result.failedPaths.sort()).toEqual(
      ['books/../outside.epub', 'books/pending.epub.partial', 'books/root.epub'].sort(),
    );
    expect(Filesystem.rmdir).not.toHaveBeenCalled();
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

  it('checks beforeTransfer before every redirect hop and fails with transportDenied without retrying', async () => {
    vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: {
        httpStatus: 302,
        headers: { Location: 'https://kavita.example/api/Download/chapter?chapterId=2' },
      },
    });
    const beforeTransfer = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const downloadPromise = downloadEpub(
      'https://kavita.example/api/Download/chapter?chapterId=1',
      'secret',
      'server-book',
      undefined,
      'https://kavita.example',
      beforeTransfer,
    );
    await expect(downloadPromise).rejects.toBeInstanceOf(EpubTransferError);
    await expect(downloadPromise).rejects.toMatchObject({
      status: undefined,
      connectionFailed: true,
      transportDenied: true,
    });
    expect(beforeTransfer).toHaveBeenCalledTimes(2);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('scopes clearDownloadedBooks(serverId) and clearCoverCache(serverId) to exact server namespaces without deleting sibling or prefix-similar namespaces', async () => {
    expect(isServerBookFileName('server-1-2-42.epub', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.file-7.epub', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.file-7.epub', 'server')).toBe(false);
    expect(isServerBookFileName('server-1-2-42.file-7.run-1.epub.partial', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.epub.partial', 'server-1')).toBe(true);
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

const REALISTIC_OS_PLUG_FLTR_0011_NETWORK_FAILURES: Array<{
  label: string;
  platform: 'ios' | 'android';
  payload: Record<string, unknown>;
}> = [
  {
    label: 'iOS NSURLErrorNotConnectedToInternet (-1009)',
    platform: 'ios',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error.',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error.',
        exception: 'The Internet connection appears to be offline.',
      },
    },
  },
  {
    label: 'iOS NSURLErrorTimedOut (-1001)',
    platform: 'ios',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error.',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error.',
        exception: 'The request timed out.',
      },
    },
  },
  {
    label: 'iOS NSURLErrorNetworkConnectionLost (-1005)',
    platform: 'ios',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error.',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error.',
        exception: 'The network connection was lost.',
      },
    },
  },
  {
    label: 'iOS NSURLErrorCannotFindHost (-1003)',
    platform: 'ios',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error.',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error.',
        exception: 'A server with the specified hostname could not be found.',
      },
    },
  },
  {
    label: 'iOS NSURLErrorCannotConnectToHost (-1004)',
    platform: 'ios',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error.',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error.',
        exception: 'Could not connect to the server.',
      },
    },
  },
  {
    label: 'Android SocketException (Software caused connection abort)',
    platform: 'android',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error - Software caused connection abort',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error - Software caused connection abort',
        source: 'https://private.example/api/Download/chapter?chapterId=9',
        target: 'file://books/private-book.epub.partial',
        exception: 'java.net.SocketException: Software caused connection abort',
      },
    },
  },
  {
    label: 'Android SocketException (Connection reset)',
    platform: 'android',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error - Connection reset',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error - Connection reset',
        exception: 'java.net.SocketException: Connection reset',
      },
    },
  },
  {
    label: 'Android EOFException (unexpected end of stream)',
    platform: 'android',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error - \\n not found: limit=0 content=…',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error - \\n not found: limit=0 content=…',
        exception: 'java.io.EOFException: \\n not found: limit=0 content=…',
      },
    },
  },
  {
    label: 'Android SSLException (Connection reset by peer)',
    platform: 'android',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message:
        'The operation failed with an error - Read error: ssl=0x0: I/O error during system call, Connection reset by peer',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message:
          'The operation failed with an error - Read error: ssl=0x0: I/O error during system call, Connection reset by peer',
        exception:
          'javax.net.ssl.SSLException: Read error: ssl=0x0: I/O error during system call, Connection reset by peer',
      },
    },
  },
  {
    label: 'Android ProtocolException (unexpected end of stream)',
    platform: 'android',
    payload: {
      code: 'OS-PLUG-FLTR-0011',
      message: 'The operation failed with an error - unexpected end of stream',
      data: {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error - unexpected end of stream',
        exception: 'java.net.ProtocolException: unexpected end of stream',
      },
    },
  },
];

describe('OS-PLUG-FLTR-0011 normalization, header validation, and Android status probing', () => {
  it.each(REALISTIC_OS_PLUG_FLTR_0011_NETWORK_FAILURES)(
    'retries downloadEpub once after 750ms and marks connectionFailed=true for $label',
    async ({ platform, payload }) => {
      vi.useFakeTimers();
      native.platform = platform;
      const transferSpy =
        platform === 'android' ? native.privateDownloadFile : vi.mocked(FileTransfer.downloadFile);
      transferSpy.mockRejectedValue(payload as never);

      expect(isNativeTransferNetworkFailure(payload)).toBe(true);
      expect(isKavitaNetworkFailure(payload)).toBe(true);

      const pending = downloadEpub(
        'https://private.example/api/Download/chapter?chapterId=9',
        'example-key',
        'private-book',
        undefined,
        'https://private.example',
      );
      const rejection = pending.then(
        () => null,
        (error: unknown) => error,
      );

      await vi.advanceTimersByTimeAsync(749);
      expect(transferSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await vi.runAllTimersAsync();

      const error = await rejection;
      expect(error).toBeInstanceOf(EpubTransferError);
      expect(error).toMatchObject({
        status: undefined,
        connectionFailed: true,
        transportDenied: false,
      });
      expect(isKavitaNetworkFailure(error)).toBe(true);
      expect(transferSpy).toHaveBeenCalledTimes(2);
      expect(native.deleted).toHaveLength(2);
      expect(native.renamed).toBe(false);

      const log = exportDiagnostics({ appVersion: 'test', platform });
      expect(log).toContain('endpoint=/api/Download/chapter');
      expect(log).toContain('detail=download-retry');
      expect(log).not.toMatch(/private\.example|example-key|private-book/);

      // Interrupted cover transfers with the same OS-PLUG-FLTR-0011 payload also report network failure
      vi.useRealTimers();
      vi.mocked(Filesystem.stat).mockRejectedValue(new Error('uncached'));
      let coverFailure: unknown;
      try {
        await cacheCover(
          'https://private.example/api/Image/series-cover?seriesId=44',
          'example-key',
          44,
          undefined,
          `ns-${platform}`,
          true,
          'https://private.example',
        );
      } catch (coverError) {
        coverFailure = coverError;
      }
      expect(isKavitaNetworkFailure(coverFailure)).toBe(true);
      expect(native.renamed).toBe(false);
    },
  );

  it('validates ZIP local file headers and excludes non-network OS-PLUG-FLTR-0011 messages', () => {
    expect(hasZipArchiveSignature(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14]))).toBe(true);
    expect(hasZipArchiveSignature(new Uint8Array([0x50, 0x4b, 0x05, 0x06]))).toBe(false);
    expect(hasZipArchiveSignature(new TextEncoder().encode('<html>redirect</html>'))).toBe(false);
    expect(hasZipArchiveSignature(new Uint8Array([0x50, 0x4b, 0x03]))).toBe(false);

    for (const nonNetwork of [
      { code: 'OS-PLUG-FLTR-0011', message: 'The file transfer was cancelled.' },
      { code: 'OS-PLUG-FLTR-0011', message: 'Downloaded file exceeds maximum allowed size.' },
      { code: 'OS-PLUG-FLTR-0011', message: 'Cannot create directory.' },
      { code: 'OS-PLUG-FLTR-0011', message: 'Could not resolve app-private storage.' },
      {
        code: 'OS-PLUG-FLTR-0011',
        message:
          'Kavita redirected to a different server. Update the saved address to its final address.',
      },
      {
        code: 'OS-PLUG-FLTR-0011',
        message: 'The operation failed with an error.',
        data: { code: 'OS-PLUG-FLTR-0011', httpStatus: 500 },
      },
      { code: 'OS-PLUG-FLTR-0007', message: 'File does not exist.' },
    ]) {
      expect(isNativeTransferNetworkFailure(nonNetwork)).toBe(false);
      expect(isKavitaNetworkFailure(nonNetwork)).toBe(false);
    }
  });

  it('skips CapacitorHttp probes on valid 200 Android EPUB and cover transfers', async () => {
    native.platform = 'android';
    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    native.privateDownloadFile.mockResolvedValueOnce({
      path: 'file://books/valid-android.epub.partial',
    });

    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=1',
        'example-key',
        'valid-android',
        undefined,
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/valid-android.epub' });
    expect(native.httpRequest).not.toHaveBeenCalled();

    let coverSaved = false;
    native.body = PNG_COVER;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/valid-ns') throw new Error('missing dir');
      if (path === 'covers/valid-ns/21.img' && !coverSaved) throw new Error('uncached');
      return {
        type: 'file',
        size: PNG_COVER.length,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    native.privateDownloadFile.mockImplementationOnce(async () => {
      coverSaved = true;
      return { path: 'file://covers/valid-ns/21.img.partial' };
    });

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=21',
        'example-key',
        21,
        undefined,
        'valid-ns',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/valid-ns/21.img');
    expect(native.httpRequest).not.toHaveBeenCalled();
  });

  it('probes Android 302 HTML redirect bodies with CapacitorHttp, validates same-origin Location, and downloads EPUB and cover assets without saving HTML', async () => {
    native.platform = 'android';
    const epubArchive = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const redirectHtml = new TextEncoder().encode('<html><body>302 Found</body></html>');

    native.privateDownloadFile
      .mockImplementationOnce(async () => {
        native.body = redirectHtml;
        return { path: 'file://books/redirect-epub.epub.partial' };
      })
      .mockImplementationOnce(async () => {
        expect(native.deleted).toContain('books/redirect-epub.epub.partial');
        native.body = epubArchive;
        return { path: 'file://books/redirect-epub.epub.partial' };
      });
    native.httpRequest.mockResolvedValueOnce({
      status: 302,
      headers: { Location: '/kavita/api/Download/chapter?chapterId=77' },
      url: 'https://books.example.com/api/Download/chapter?chapterId=77',
      data: '',
    });

    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=77',
        'example-key',
        'redirect-epub',
        undefined,
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/redirect-epub.epub' });

    expect(native.httpRequest).toHaveBeenCalledExactlyOnceWith({
      url: 'https://books.example.com/api/Download/chapter?chapterId=77',
      method: 'GET',
      headers: { 'x-api-key': 'example-key' },
      disableRedirects: true,
      connectTimeout: 10_000,
      readTimeout: 10_000,
    });
    expect(native.privateDownloadFile).toHaveBeenCalledTimes(2);
    expect(native.privateDownloadFile.mock.calls[1]?.[0]).toMatchObject({
      url: 'https://books.example.com/kavita/api/Download/chapter?chapterId=77',
      headers: { 'x-api-key': 'example-key' },
      disableRedirects: true,
    });

    // Cover caching on Android: staged HTML redirect body -> deleted -> probed -> redirected PNG saved
    native.deleted = [];
    native.renamed = false;
    native.httpRequest.mockClear();
    native.privateDownloadFile.mockClear();

    let coverSaved = false;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/redirect-ns') throw new Error('missing dir');
      if (path === 'covers/redirect-ns/88.img' && !coverSaved) throw new Error('uncached');
      return {
        type: 'file',
        size: native.body.length,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    native.privateDownloadFile
      .mockImplementationOnce(async () => {
        native.body = redirectHtml;
        return { path: 'file://covers/redirect-ns/88.img.partial' };
      })
      .mockImplementationOnce(async () => {
        expect(native.deleted).toContain('covers/redirect-ns/88.img.partial');
        native.body = PNG_COVER;
        coverSaved = true;
        return { path: 'file://covers/redirect-ns/88.img.partial' };
      });
    native.httpRequest.mockResolvedValueOnce({
      status: 302,
      headers: { location: '/kavita/api/Image/series-cover?seriesId=88' },
      url: 'https://books.example.com/api/Image/series-cover?seriesId=88',
      data: '',
    });

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=88',
        'example-key',
        88,
        undefined,
        'redirect-ns',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/redirect-ns/88.img');

    expect(native.httpRequest).toHaveBeenCalledExactlyOnceWith({
      url: 'https://books.example.com/api/Image/series-cover?seriesId=88',
      method: 'GET',
      headers: { 'x-api-key': 'example-key' },
      disableRedirects: true,
      connectTimeout: 5_000,
      readTimeout: 5_000,
    });
    expect(native.privateDownloadFile).toHaveBeenCalledTimes(2);
    expect(native.privateDownloadFile.mock.calls[1]?.[0]).toMatchObject({
      url: 'https://books.example.com/kavita/api/Image/series-cover?seriesId=88',
      headers: { 'x-api-key': 'example-key' },
      disableRedirects: true,
    });
    expect(native.renamed).toBe(true);
    expect(native.body).toBe(PNG_COVER);
  });

  it.each([
    {
      label: 'cross-origin 302',
      location: 'https://cdn.attacker.example/asset',
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'HTTPS-to-HTTP 302 downgrade',
      location: 'http://books.example.com/asset',
      expectedMessage: 'redirected from HTTPS to insecure HTTP',
    },
  ])(
    'rejects Android $label reported by CapacitorHttp probe with KavitaError without sending x-api-key to the redirected origin',
    async ({ location, expectedMessage }) => {
      native.platform = 'android';
      native.body = new TextEncoder().encode('<html>Found</html>');

      native.privateDownloadFile.mockResolvedValueOnce({
        path: 'file://books/unsafe-redirect.epub.partial',
      });
      native.httpRequest.mockResolvedValueOnce({
        status: 302,
        headers: { Location: location },
        url: 'https://books.example.com/api/Download/chapter?chapterId=5',
        data: '',
      });

      const epubAttempt = downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=5',
        'example-key',
        'unsafe-redirect',
        undefined,
        'https://books.example.com',
      );
      await expect(epubAttempt).rejects.toBeInstanceOf(KavitaError);
      await expect(epubAttempt).rejects.toThrow(expectedMessage);

      expect(native.privateDownloadFile).toHaveBeenCalledOnce();
      expect(native.httpRequest).toHaveBeenCalledOnce();
      expect(new URL(native.privateDownloadFile.mock.calls[0]?.[0].url).origin).toBe(
        'https://books.example.com',
      );
      expect(new URL(native.httpRequest.mock.calls[0]?.[0].url).origin).toBe(
        'https://books.example.com',
      );
      expect(native.renamed).toBe(false);
      expect(native.deleted).toContain('books/unsafe-redirect.epub.partial');

      // Also verify cover caching blocks unsafe redirect and never persists HTML as .img
      native.deleted = [];
      native.privateDownloadFile.mockClear();
      native.httpRequest.mockClear();
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'covers/unsafe-ns' || path === 'covers/unsafe-ns/5.img') {
          throw new Error('uncached');
        }
        return {
          type: 'file',
          size: native.body.length,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      native.privateDownloadFile.mockResolvedValueOnce({
        path: 'file://covers/unsafe-ns/5.img.partial',
      });
      native.httpRequest.mockResolvedValueOnce({
        status: 302,
        headers: { Location: location },
        url: 'https://books.example.com/api/Image/series-cover?seriesId=5',
        data: '',
      });

      const coverAttempt = cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=5',
        'example-key',
        5,
        undefined,
        'unsafe-ns',
        true,
        'https://books.example.com',
      );
      await expect(coverAttempt).rejects.toBeInstanceOf(KavitaError);
      await expect(coverAttempt).rejects.toThrow(expectedMessage);
      expect(native.privateDownloadFile).toHaveBeenCalledOnce();
      expect(native.httpRequest).toHaveBeenCalledOnce();
      expect(native.renamed).toBe(false);
      expect(native.deleted).toContain('covers/unsafe-ns/5.img.partial');
    },
  );

  it.each([
    { status: 401, attempts: 1 },
    { status: 403, attempts: 1 },
    { status: 404, attempts: 1 },
    { status: 503, attempts: 2 },
  ])(
    'recovers empty-body Android HTTP $status via CapacitorHttp probe for downloadEpub ($attempts attempt(s))',
    async ({ status, attempts }) => {
      vi.useFakeTimers();
      native.platform = 'android';
      native.privateDownloadFile.mockRejectedValue({
        code: 'OS-PLUG-FLTR-0007',
        message: 'File does not exist.',
        data: { code: 'OS-PLUG-FLTR-0007', message: 'File does not exist.' },
      });
      native.httpRequest.mockResolvedValue({
        status,
        headers: {},
        url: 'https://books.example.com/api/Download/chapter?chapterId=31',
        data: '',
      });

      const pending = expect(
        downloadEpub(
          'https://books.example.com/api/Download/chapter?chapterId=31',
          'example-key',
          `status-${status}`,
          undefined,
          'https://books.example.com',
        ),
      ).rejects.toEqual(new EpubTransferError(status, false, false));

      await Promise.all([pending, vi.runAllTimersAsync()]);

      expect(native.privateDownloadFile).toHaveBeenCalledTimes(attempts);
      expect(native.httpRequest).toHaveBeenCalledTimes(attempts);
      expect(native.deleted).toHaveLength(attempts);
      expect(native.renamed).toBe(false);
      if (status === 503) {
        const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
        expect(log).toContain('status=503');
        expect(log).toContain('detail=download-retry');
      }
    },
  );

  it('recovers empty-body Android 404 for cacheCover fallback and preserves 401, 403, and 503 statuses without saving HTML covers', async () => {
    native.platform = 'android';
    let fallbackSaved = false;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/probe-ns') throw new Error('missing dir');
      if (path.endsWith('.img') && !fallbackSaved) throw new Error('uncached');
      return {
        type: 'file',
        size: native.body.length,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });

    // Candidate 1 fails with empty-body 404 (OS-PLUG-FLTR-0007 -> probed 404), Candidate 2 succeeds with PNG
    native.privateDownloadFile
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0007',
        message: 'File does not exist.',
        data: { code: 'OS-PLUG-FLTR-0007', message: 'File does not exist.' },
      })
      .mockImplementationOnce(async () => {
        native.body = PNG_COVER;
        fallbackSaved = true;
        return { path: 'file://covers/probe-ns/s1-v2-c3.img.partial' };
      });
    native.httpRequest.mockResolvedValueOnce({
      status: 404,
      headers: {},
      url: 'https://books.example.com/api/Image/chapter-cover?chapterId=3',
      data: '',
    });

    await expect(
      cacheCover(
        [
          'https://books.example.com/api/Image/chapter-cover?chapterId=3',
          'https://books.example.com/api/Image/series-cover?seriesId=1',
        ],
        'example-key',
        's1-v2-c3.epub',
        undefined,
        'probe-ns',
        true,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/probe-ns/s1-v2-c3.img');
    expect(native.privateDownloadFile).toHaveBeenCalledTimes(2);
    expect(native.httpRequest).toHaveBeenCalledOnce();

    // Empty-body 401, 403, and 503 preserve KavitaError status and kind without marking network failure
    fallbackSaved = false;
    for (const [status, expectedKind] of [
      [401, 'authentication'],
      [403, 'authentication'],
      [503, 'server'],
    ] as const) {
      native.privateDownloadFile.mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0007',
        message: 'File does not exist.',
      });
      native.httpRequest.mockResolvedValueOnce({
        status,
        headers: {},
        url: `https://books.example.com/api/Image/series-cover?seriesId=${status}`,
        data: '',
      });
      let caught: unknown;
      try {
        await cacheCover(
          `https://books.example.com/api/Image/series-cover?seriesId=${status}`,
          'example-key',
          status,
          undefined,
          'probe-ns',
          true,
          'https://books.example.com',
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(KavitaError);
      expect(caught).toMatchObject({ status, kind: expectedKind });
      expect(isKavitaNetworkFailure(caught)).toBe(false);
    }

    // Genuine 200 HTML response never persists as .img or .epub
    native.renamed = false;
    native.deleted = [];
    native.body = new TextEncoder().encode('<!doctype html><html>Sign in</html>');
    native.privateDownloadFile.mockResolvedValueOnce({
      path: 'file://covers/probe-ns/999.img.partial',
    });
    native.httpRequest.mockResolvedValueOnce({
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      url: 'https://books.example.com/api/Image/series-cover?seriesId=999',
      data: '<!doctype html><html>Sign in</html>',
    });
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=999',
        'example-key',
        999,
        undefined,
        'probe-ns',
        true,
        'https://books.example.com',
      ),
    ).rejects.toThrow('Kavita did not return a supported cover image.');
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('covers/probe-ns/999.img.partial');

    native.privateDownloadFile.mockResolvedValueOnce({
      path: 'file://books/html-200.epub.partial',
    });
    native.httpRequest.mockResolvedValueOnce({
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      url: 'https://books.example.com/api/Download/chapter?chapterId=999',
      data: '<!doctype html><html>Sign in</html>',
    });
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=999',
        'example-key',
        'html-200',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/html-200.epub.partial');
  });
});
