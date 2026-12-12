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
    appendFile: vi.fn(),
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
import { ServerUrlError } from '../kavita/url';
import { beginEpubDownloadSession } from './download-session';
import {
  CoverTransferError,
  bookDownloadPath,
  cacheCover,
  clearCoverCache,
  clearDownloadedBooks,
  createTokenizedBookFileId,
  deleteDownloadedEpubs,
  deleteDownloadedEpub,
  downloadEpub,
  EpubTransferError,
  getCoverCacheStorageBytes,
  hasRasterCoverSignature,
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
  native.privateDownloadFile.mockReset().mockImplementation((options) => {
    // Existing iOS transfer tests exercise the FileTransfer-shaped fake through the new native boundary.
    if (native.platform === 'ios') {
      return vi.mocked(FileTransfer.downloadFile)(options as never);
    }
    return Promise.resolve({});
  });
  native.privateCancelTransfer.mockReset().mockResolvedValue(undefined);
  native.privateAddListener.mockReset().mockImplementation((event, listener) => {
    if (native.platform === 'ios') {
      return vi.mocked(FileTransfer.addListener)(event as never, listener as never);
    }
    return Promise.resolve({ remove: vi.fn(async () => {}) });
  });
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
  vi.mocked(Filesystem.appendFile).mockReset().mockResolvedValue(undefined);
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
      expect(request).toMatchObject({ connectTimeout: 10_000, readTimeout: 60_000 });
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

  it.each([
    {
      label: 'HTTP 404',
      rawError: {
        code: 'OS-PLUG-FLTR-0010',
        message: 'HTTP error for Secret Book Title at https://private.example/cover',
        data: {
          httpStatus: 404,
          body: 'Secret Book Title Missing Cover',
          source: 'https://private.example/api/Image/series-cover?seriesId=7',
        },
      },
      expectedStatus: 404,
      expectedConnectionFailed: false,
    },
    {
      label: 'HTTP 503',
      rawError: {
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 503, body: 'Private Upstream Error' },
      },
      expectedStatus: 503,
      expectedConnectionFailed: false,
    },
    {
      label: 'offline connection failure',
      rawError: {
        code: 'OS-PLUG-FLTR-0008',
        message: 'Unable to connect to https://private.example',
      },
      expectedStatus: undefined,
      expectedConnectionFailed: true,
    },
  ])(
    'exposes CoverTransferError metadata for $label without leaking secrets or leaving partial files',
    async ({ rawError, expectedStatus, expectedConnectionFailed }) => {
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
          throw new Error('uncached');
        }
        return {
          type: 'file',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce(rawError);

      let caught: unknown;
      try {
        await cacheCover(
          'https://private.example/api/Image/series-cover?seriesId=7',
          'super-secret-api-key',
          7,
          undefined,
          'server-1',
          true,
          'https://private.example',
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(CoverTransferError);
      const transferError = caught as CoverTransferError;
      expect(transferError.status).toBe(expectedStatus);
      expect(transferError.connectionFailed).toBe(expectedConnectionFailed);
      expect(transferError.message).not.toMatch(
        /Secret Book Title|private\.example|super-secret|Upstream/i,
      );
      expect(native.renamed).toBe(false);
      expect(native.deleted).toContain('covers/server-1/7.img.partial');

      const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
      expect(log).not.toMatch(/Secret Book Title|private\.example|super-secret|Upstream/i);
    },
  );

  it('throws CoverTransferError with transportDenied when beforeTransfer denies the hop and cleans up partial files', async () => {
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
        throw new Error('uncached');
      }
      return {
        type: 'file',
        size: 0,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    const beforeTransfer = vi.fn(async () => false);

    let caught: unknown;
    try {
      await cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=7',
        'secret',
        7,
        undefined,
        'server-1',
        true,
        'https://books.example.com',
        beforeTransfer,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CoverTransferError);
    expect(caught).toMatchObject({
      status: undefined,
      connectionFailed: true,
      transportDenied: true,
    });
    expect(beforeTransfer).toHaveBeenCalledOnce();
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('covers/server-1/7.img.partial');
  });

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

  it('skips resolveCurrentCoverKey callbacks for unrelated cached files during superseded cover cleanup', async () => {
    const namespace = 'slot-unrelated-filter';
    const directory = `covers/${namespace}`;
    const storedFiles = new Map<
      string,
      { size: number; mtime: number; type?: 'file' | 'directory' }
    >([
      [`${directory}/s4-v1-c1--v0.img`, { size: 90, mtime: 4 }],
      [`${directory}/s4-v1-c1--v1.img`, { size: 120, mtime: 8 }],
      [`${directory}/s4-v1-c1--v0.img.partial.1`, { size: 64, mtime: 9 }],
      [`${directory}/nested`, { size: 0, mtime: 1, type: 'directory' }],
    ]);
    for (let index = 100; index < 300; index += 1) {
      storedFiles.set(`${directory}/s${index}-v1-c${index}--v1.img`, { size: 100, mtime: 10 });
    }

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
        type: entry.type ?? 'file',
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
          type: meta.type ?? ('file' as const),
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
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      storedFiles.set(path.replace(/^file:\/\//, ''), { size: 220, mtime: 20 });
      return {} as never;
    });

    const activeBySlot = new Map<string, string>([
      ['s4-v1-c1', 's4-v1-c1.cvs--v2'],
      ['s5-v1-c1', 's5-v1-c1.cvs--v1'],
    ]);
    const resolveCurrentCoverKey = vi.fn(
      (slotPrefix: string) => activeBySlot.get(slotPrefix) ?? null,
    );

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=v2',
        'placeholder',
        's4-v1-c1.cvs--v2',
        undefined,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        resolveCurrentCoverKey,
      ),
    ).resolves.toBe(`web://file://${directory}/s4-v1-c1--v2.img`);

    // 1 claimCoverSlotRevision + 1 pre-publish sync + 2 superseded candidates (v0, v1) + 1 post-cleanup sync = 5
    expect(resolveCurrentCoverKey).toHaveBeenCalledTimes(5);
    expect(storedFiles.has(`${directory}/s4-v1-c1--v0.img`)).toBe(false);
    expect(storedFiles.has(`${directory}/s4-v1-c1--v1.img`)).toBe(false);
    expect(storedFiles.has(`${directory}/s4-v1-c1--v0.img.partial.1`)).toBe(true);
    expect(storedFiles.has(`${directory}/s4-v1-c1--v2.img`)).toBe(true);
    expect(storedFiles.has(`${directory}/s100-v1-c100--v1.img`)).toBe(true);
    expect(storedFiles.has(`${directory}/s299-v1-c299--v1.img`)).toBe(true);

    resolveCurrentCoverKey.mockClear();
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=5&rev=v1',
        'placeholder',
        's5-v1-c1.cvs--v1',
        undefined,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        resolveCurrentCoverKey,
      ),
    ).resolves.toBe(`web://file://${directory}/s5-v1-c1--v1.img`);

    // 0 superseded candidates for s5-v1-c1 across 200+ cached files -> 0 cleanup callbacks (only claim + pre/post sync = 3), and 1 total readdir across both publishes
    expect(resolveCurrentCoverKey).toHaveBeenCalledTimes(3);
    expect(Filesystem.readdir).toHaveBeenCalledTimes(1);
    await clearCoverCache(namespace);
  });

  it('rechecks live slot authority per matching candidate across held readdir in serialized cache-hit cleanup while ignoring unrelated files', async () => {
    const namespace = 'slot-cache-hit-readdir-race';
    const directory = `covers/${namespace}`;
    const storedFiles = new Map<string, { size: number; mtime: number }>([
      [`${directory}/s6-v1-c1--v0.img`, { size: 90, mtime: 5 }],
      [`${directory}/s6-v1-c1--v1.img`, { size: 140, mtime: 10 }],
      [`${directory}/s6-v1-c1--v2.img`, { size: 180, mtime: 15 }],
    ]);
    for (let index = 100; index < 250; index += 1) {
      storedFiles.set(`${directory}/s${index}-v1-c${index}--v1.img`, { size: 100, mtime: 10 });
    }

    let markReaddirStarted!: () => void;
    let releaseReaddir!: () => void;
    const readdirStarted = new Promise<void>((resolve) => {
      markReaddirStarted = resolve;
    });
    let holdReaddir = false;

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
      if (holdReaddir) {
        holdReaddir = false;
        markReaddirStarted();
        await new Promise<void>((resolve) => {
          releaseReaddir = resolve;
        });
      }
      return { files: snapshot };
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      storedFiles.delete(path);
    });

    let currentCatalogKey = 's6-v1-c1.cvs--v1';
    const resolveCurrentCoverKey = vi.fn(() => currentCatalogKey);

    // Prime publishedFileName = s6-v1-c1--v1.img via local cache hit
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=6&rev=v1',
        'placeholder',
        's6-v1-c1.cvs--v1',
        undefined,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        resolveCurrentCoverKey,
      ),
    ).resolves.toBe(`web://file://${directory}/s6-v1-c1--v1.img`);

    resolveCurrentCoverKey.mockClear();
    currentCatalogKey = 's6-v1-c1.cvs--v2';
    holdReaddir = true;

    const v2CacheHit = cacheCover(
      'https://books.example.com/api/Image/chapter-cover?chapterId=6&rev=v2',
      'placeholder',
      's6-v1-c1.cvs--v2',
      undefined,
      namespace,
      true,
      'https://books.example.com',
      undefined,
      resolveCurrentCoverKey,
    );

    await readdirStarted;
    // Switch catalog back to v1 while verifySerializedSlotCacheHit cleanup awaits readdir
    currentCatalogKey = 's6-v1-c1.cvs--v1';
    releaseReaddir();

    await expect(v2CacheHit).resolves.toBe(`web://file://${directory}/s6-v1-c1--v2.img`);
    // 1 claimCoverSlotRevision + 1 initial sync in verifySerializedSlotCacheHit + 2 matching candidates (v0, v1) = 4
    expect(resolveCurrentCoverKey).toHaveBeenCalledTimes(4);
    expect(storedFiles.has(`${directory}/s6-v1-c1--v0.img`)).toBe(false);
    expect(storedFiles.has(`${directory}/s6-v1-c1--v1.img`)).toBe(true);
    expect(storedFiles.has(`${directory}/s6-v1-c1--v2.img`)).toBe(true);
    expect(storedFiles.has(`${directory}/s100-v1-c100--v1.img`)).toBe(true);
    expect(storedFiles.has(`${directory}/s249-v1-c249--v1.img`)).toBe(true);
    await clearCoverCache(namespace);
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

  it('memoizes verified raster headers by path, size, and mtime, deletes corrupt cold files, and resets on clearCoverCache', async () => {
    let mtime = 100;
    let bodyBytes: Uint8Array = PNG_COVER;
    let fileExists = true;

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/hdr-memo/1.img' && fileExists) {
        return {
          type: 'file',
          size: bodyBytes.length,
          name: '1.img',
          mtime,
          uri: `file://${path}`,
        };
      }
      if (path === 'covers/hdr-memo-sibling/2.img') {
        return {
          type: 'file',
          size: PNG_COVER.length,
          name: '2.img',
          mtime: 50,
          uri: `file://${path}`,
        };
      }
      throw new Error('missing');
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const source = path === 'covers/hdr-memo-sibling/2.img' ? PNG_COVER : bodyBytes;
      return {
        data: encoded(source.slice(offset, length > 0 ? offset + length : undefined)),
      };
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      if (path === 'covers/hdr-memo/1.img') fileExists = false;
    });

    // Cold read validates the 16-byte raster header once.
    await expect(
      cacheCover(
        'https://books.example.com/cover/1',
        'secret',
        1,
        undefined,
        'hdr-memo',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/hdr-memo/1.img');
    await expect(
      cacheCover(
        'https://books.example.com/cover/2',
        'secret',
        2,
        undefined,
        'hdr-memo-sibling',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/hdr-memo-sibling/2.img');
    expect(Filesystem.readFile).toHaveBeenCalledTimes(2);

    // Warm hits with identical (path, size, mtime) skip Filesystem.readFile.
    for (let repeat = 0; repeat < 5; repeat += 1) {
      await expect(
        cacheCover(
          'https://books.example.com/cover/1',
          'secret',
          1,
          undefined,
          'hdr-memo',
          false,
          'https://books.example.com',
        ),
      ).resolves.toBe('web://file://covers/hdr-memo/1.img');
    }
    expect(Filesystem.readFile).toHaveBeenCalledTimes(2);

    // Scoped clearCoverCache('hdr-memo') resets verified headers for hdr-memo without touching sibling namespace.
    await clearCoverCache('hdr-memo');
    await expect(
      cacheCover(
        'https://books.example.com/cover/2',
        'secret',
        2,
        undefined,
        'hdr-memo-sibling',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/hdr-memo-sibling/2.img');
    expect(Filesystem.readFile).toHaveBeenCalledTimes(2);

    await expect(
      cacheCover(
        'https://books.example.com/cover/1',
        'secret',
        1,
        undefined,
        'hdr-memo',
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe('web://file://covers/hdr-memo/1.img');
    expect(Filesystem.readFile).toHaveBeenCalledTimes(3);

    // Changing mtime + corrupting header triggers re-verification and deletes the corrupt file.
    mtime = 200;
    bodyBytes = new TextEncoder().encode('<html>not an image at all</html>');
    await expect(
      cacheCover(
        'https://books.example.com/cover/1',
        'secret',
        1,
        undefined,
        'hdr-memo',
        false,
        'https://books.example.com',
      ),
    ).rejects.toThrow('Offline');
    expect(Filesystem.readFile).toHaveBeenCalledTimes(4);
    expect(native.deleted).toContain('covers/hdr-memo/1.img');
  });

  it('populates a lazy single-flight directory index across 10,000 files for offline fallbacks and slot-scoped cleanup', async () => {
    const namespace = 'ten-k-index';
    const directory = `covers/${namespace}`;
    const storedFiles = new Map<string, { size: number; mtime: number }>();
    for (let index = 1; index <= 10_000; index += 1) {
      storedFiles.set(`${directory}/s${index}-v1-c${index}--v1.img`, {
        size: PNG_COVER.length,
        mtime: 10,
      });
    }
    storedFiles.set(`${directory}/77777.img`, {
      size: PNG_COVER.length,
      mtime: 15,
    });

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
      if (!entry) throw Object.assign(new Error('missing'), { code: 'OS-PLUG-FILE-0008' });
      return {
        type: 'file',
        size: entry.size,
        name: path.split('/').at(-1) ?? path,
        mtime: entry.mtime,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async ({ path }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        files: [...storedFiles.entries()]
          .filter(([filePath]) => filePath.startsWith(`${path}/`))
          .map(([filePath, meta]) => ({
            name: filePath.slice(path.length + 1),
            type: 'file' as const,
            size: meta.size,
            mtime: meta.mtime,
            uri: `file://${filePath}`,
          })),
      };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const existing = storedFiles.get(from) ?? { size: PNG_COVER.length, mtime: 30 };
      storedFiles.delete(from);
      storedFiles.set(to, existing);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      storedFiles.delete(path);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      storedFiles.set(path.replace(/^file:\/\//, ''), { size: PNG_COVER.length, mtime: 30 });
      return {} as never;
    });

    // Fire 12 concurrent offline lookups: slot fallback, legacy series fallback, and 10 complete misses.
    const offlineLookups = await Promise.allSettled([
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=5000',
        'secret',
        's5000-v1-c5000.cvs--v2',
        undefined,
        namespace,
        false,
        'https://books.example.com',
      ),
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=77777',
        'secret',
        's77777-v1-c77777.cvs--v1',
        undefined,
        namespace,
        false,
        'https://books.example.com',
      ),
      ...Array.from({ length: 10 }, (_, idx) => {
        const id = 20_001 + idx;
        return cacheCover(
          `https://books.example.com/api/Image/chapter-cover?chapterId=${id}`,
          'secret',
          `s${id}-v1-c${id}.cvs--v1`,
          undefined,
          namespace,
          false,
          'https://books.example.com',
        );
      }),
    ]);

    expect(offlineLookups[0]).toEqual({
      status: 'fulfilled',
      value: `web://file://${directory}/s5000-v1-c5000--v1.img`,
    });
    expect(offlineLookups[1]).toEqual({
      status: 'fulfilled',
      value: `web://file://${directory}/77777.img`,
    });
    for (const miss of offlineLookups.slice(2)) {
      expect(miss.status).toBe('rejected');
    }
    // Single-flight directory read populated the index once across all 12 concurrent offline misses.
    expect(Filesystem.readdir).toHaveBeenCalledTimes(1);
    expect(Filesystem.readFile).toHaveBeenCalledTimes(2);

    // Repeating offline fallback hits reuses both the directory index and memoized headers.
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=5000',
        'secret',
        's5000-v1-c5000.cvs--v2',
        undefined,
        namespace,
        false,
        'https://books.example.com',
      ),
    ).resolves.toBe(`web://file://${directory}/s5000-v1-c5000--v1.img`);
    expect(Filesystem.readdir).toHaveBeenCalledTimes(1);
    expect(Filesystem.readFile).toHaveBeenCalledTimes(2);

    // Single-cover online refresh across 10,000 indexed files inspects only s42-v1-c42 without re-listing.
    const resolverCalls: string[] = [];
    const resolveCurrentCoverKey = (slotPrefix: string): string => {
      resolverCalls.push(slotPrefix);
      return `${slotPrefix}.cvs--v2`;
    };
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=42&rev=v2',
        'secret',
        's42-v1-c42.cvs--v2',
        undefined,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        resolveCurrentCoverKey,
      ),
    ).resolves.toBe(`web://file://${directory}/s42-v1-c42--v2.img`);

    expect(Filesystem.readdir).toHaveBeenCalledTimes(1);
    expect(storedFiles.has(`${directory}/s42-v1-c42--v1.img`)).toBe(false);
    expect(storedFiles.has(`${directory}/s42-v1-c42--v2.img`)).toBe(true);
    expect(new Set(resolverCalls)).toEqual(new Set(['s42-v1-c42']));
    // Claim + lock authority + 1 superseded candidate + post-cleanup authority = 4 targeted lookups, zero 10k scan.
    expect(resolverCalls.length).toBeLessThanOrEqual(4);

    // Missing cover directory (OS-PLUG-FILE-0008) also caches an empty index so offline misses do not re-run readdir.
    vi.mocked(Filesystem.readdir).mockRejectedValue({ code: 'OS-PLUG-FILE-0008' });
    for (let idx = 0; idx < 5; idx += 1) {
      await expect(
        cacheCover(
          `https://books.example.com/api/Image/chapter-cover?chapterId=${idx + 1}`,
          'secret',
          `s${idx + 1}-v1-c${idx + 1}.cvs--v1`,
          undefined,
          'empty-missing-dir',
          false,
          'https://books.example.com',
        ),
      ).rejects.toThrow('Offline');
    }
    expect(Filesystem.readdir).toHaveBeenCalledTimes(2);

    await clearCoverCache(namespace);
    await clearCoverCache('empty-missing-dir');
  });

  it('reuses verified miss state when an online load follows a local cache miss for the same revision and invalidates on revision change', async () => {
    const namespace = 'verified-miss-reuse';
    const directory = `covers/${namespace}`;
    const storedFiles = new Map<string, { size: number; mtime: number }>();
    const statPaths: string[] = [];

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      statPaths.push(path);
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
      if (!entry) throw new Error('uncached');
      return {
        type: 'file',
        size: entry.size,
        name: path.split('/').at(-1) ?? path,
        mtime: entry.mtime,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const existing = storedFiles.get(from) ?? { size: PNG_COVER.length, mtime: 20 };
      storedFiles.delete(from);
      storedFiles.set(to, existing);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      storedFiles.set(path.replace(/^file:\/\//, ''), { size: PNG_COVER.length, mtime: 20 });
      return {} as never;
    });

    const sameRevController = new AbortController();
    let activeKey = 's9-v1-c1.cvs--r1';
    const resolver = () => activeKey;

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=r1',
        'secret',
        activeKey,
        sameRevController.signal,
        namespace,
        false,
        'https://books.example.com',
        { offlineFallback: false },
        resolver,
      ),
    ).rejects.toThrow('Offline');
    expect(statPaths).toEqual([`${directory}/s9-v1-c1--r1.img`]);

    statPaths.length = 0;
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=r1',
        'secret',
        activeKey,
        sameRevController.signal,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        resolver,
      ),
    ).resolves.toBe(`web://file://${directory}/s9-v1-c1--r1.img`);
    // Skips the duplicate stat on s9-v1-c1--r1.img before starting FileTransfer.
    expect(statPaths).toEqual([directory, `${directory}/s9-v1-c1--r1.img.partial`]);

    // When catalog revision changes before the online call, the stale verified miss is invalidated.
    const changedRevController = new AbortController();
    activeKey = 's9-v1-c1.cvs--r2';
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=r2',
        'secret',
        's9-v1-c1.cvs--r2',
        changedRevController.signal,
        namespace,
        false,
        'https://books.example.com',
        { offlineFallback: false },
        resolver,
      ),
    ).rejects.toThrow('Offline');

    activeKey = 's9-v1-c1.cvs--r3';
    storedFiles.set(`${directory}/s9-v1-c1--r3.img`, { size: PNG_COVER.length, mtime: 25 });
    statPaths.length = 0;

    await expect(
      cacheCover(
        'https://books.example.com/api/Image/chapter-cover?chapterId=1&rev=r2',
        'secret',
        's9-v1-c1.cvs--r2',
        changedRevController.signal,
        namespace,
        true,
        'https://books.example.com',
        undefined,
        resolver,
      ),
    ).resolves.toBe(`web://file://${directory}/s9-v1-c1--r3.img`);
    expect(statPaths).toContain(`${directory}/s9-v1-c1--r3.img`);

    await clearCoverCache(namespace);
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
      readTimeout: 60_000,
      maxDownloadBytes: 2 * 1024 * 1024 * 1024,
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

  it('strips # fragments while preserving underscore hosts and bracketed redirect bytes, and marks OS-PLUG-FLTR-0005 as invalidUrl without retries', async () => {
    vi.useFakeTimers();
    native.privateDownloadFile
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: {
          httpStatus: 302,
          headers: {
            Location: '/cdn/Book%20[Vol.1].epub?edition={abc-123}&filter=a|b^c#chapter-1',
          },
        },
      })
      .mockImplementationOnce(async () => {
        native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
        return { path: 'file://books/lan-redirect-book.epub.partial' };
      });

    await expect(
      downloadEpub(
        'http://kavita_server:5000/api/Download/chapter?chapterId=9#section-top',
        'secret',
        'lan-redirect-book',
        undefined,
        'http://kavita_server:5000',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/lan-redirect-book.epub' });

    expect(native.privateDownloadFile).toHaveBeenCalledTimes(2);
    expect(native.privateDownloadFile.mock.calls[0]?.[0]).toMatchObject({
      url: 'http://kavita_server:5000/api/Download/chapter?chapterId=9',
      serverOrigin: 'http://kavita_server:5000',
      disableRedirects: true,
    });
    expect(native.privateDownloadFile.mock.calls[1]?.[0]).toMatchObject({
      url: 'http://kavita_server:5000/cdn/Book%20[Vol.1].epub?edition={abc-123}&filter=a|b^c',
      serverOrigin: 'http://kavita_server:5000',
      disableRedirects: true,
    });

    // Invalid URLs before dispatch throw ServerUrlError
    await expect(
      downloadEpub(
        'not-a-valid-url',
        'secret',
        'bad-url-book',
        undefined,
        'https://books.example.com',
      ),
    ).rejects.toBeInstanceOf(ServerUrlError);
    await expect(
      cacheCover(
        'ftp://books.example.com/cover.png',
        'secret',
        99,
        undefined,
        'server-android',
        true,
        'https://books.example.com',
      ),
    ).rejects.toBeInstanceOf(ServerUrlError);

    // OS-PLUG-FLTR-0005 sets invalidUrl=true without retrying on both EPUB and cover transfers
    native.privateDownloadFile.mockClear();
    native.deleted = [];
    clearDiagnostics();
    native.privateDownloadFile.mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0005',
      message: 'Invalid download URL.',
    });

    const epubInvalid = expect(
      downloadEpub(
        'http://my_nas.local:5000/api/Download/chapter?chapterId=9',
        'secret',
        'invalid-url-book',
        undefined,
        'http://my_nas.local:5000',
      ),
    ).rejects.toEqual(new EpubTransferError(undefined, false, false, true));
    await Promise.all([epubInvalid, vi.runAllTimersAsync()]);

    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.deleted).toContain('books/invalid-url-book.epub.partial');
    expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).not.toContain(
      'detail=download-retry',
    );

    vi.mocked(Filesystem.stat).mockRejectedValue(new Error('uncached'));
    native.privateDownloadFile.mockClear();
    native.deleted = [];
    native.privateDownloadFile.mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0005',
      message: 'Invalid download URL.',
    });

    await expect(
      cacheCover(
        [
          'http://kavita.5g:5000/api/Image/chapter-cover?chapterId=7#cover',
          'http://kavita.5g:5000/api/Image/series-cover?seriesId=7',
        ],
        'secret',
        7,
        undefined,
        'server-android',
        true,
        'http://kavita.5g:5000',
      ),
    ).rejects.toEqual(new CoverTransferError(undefined, false, false, true));

    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.privateDownloadFile).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://kavita.5g:5000/api/Image/chapter-cover?chapterId=7',
        serverOrigin: 'http://kavita.5g:5000',
        disableRedirects: true,
      }),
    );
    expect(native.deleted).toContain('covers/server-android/7.img.partial');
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
    ).rejects.toEqual(new CoverTransferError(undefined, true, true));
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

describe('iOS bounded EPUB transfer', () => {
  it('uses the bounded private transfer plugin and checks each response chunk before writing it', async () => {
    let progressHandler:
      | ((event: {
          type: 'download' | 'upload';
          url: string;
          bytes: number;
          contentLength: number;
          lengthComputable: boolean;
        }) => void)
      | undefined;
    native.privateAddListener.mockImplementationOnce(async (_event, callback) => {
      progressHandler = callback;
      return { remove: vi.fn(async () => {}) };
    });
    native.privateDownloadFile.mockImplementationOnce(async ({ url }) => {
      native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      progressHandler?.({
        type: 'download',
        url,
        bytes: 75,
        contentLength: 100,
        lengthComputable: true,
      });
      return {};
    });

    const progressUpdates: number[] = [];
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=9',
        'secret',
        'ios-bounded-book',
        (percent) => progressUpdates.push(percent),
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/ios-bounded-book.epub' });

    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(native.privateDownloadFile).toHaveBeenCalledOnce();
    expect(native.privateDownloadFile.mock.calls[0]?.[0]).toMatchObject({
      headers: { 'x-api-key': 'secret' },
      disableRedirects: true,
      maxDownloadBytes: 2 * 1024 * 1024 * 1024,
      serverOrigin: 'https://books.example.com',
    });
    expect(progressUpdates).toEqual([75]);

    const pluginSource = readFileSync('ios/App/App/AppPrivateTransferPlugin.swift', 'utf8');
    const sizeGuard = pluginSource.indexOf('chunkLength <= maxBytes - bytesWritten');
    const writeCall = pluginSource.indexOf('try file?.write(contentsOf: data)');
    expect(pluginSource).toContain('URLSessionDataDelegate');
    expect(pluginSource).toContain('O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW');
    expect(pluginSource).toContain('if createdTarget {');
    expect(pluginSource).toContain('documentRoot.resolvingSymlinksInPath()');
    expect(pluginSource).toContain(
      'standardizedTarget.resolvingSymlinksInPath().standardizedFileURL',
    );
    expect(sizeGuard).toBeGreaterThanOrEqual(0);
    expect(writeCall).toBeGreaterThan(sizeGuard);
    const bridgeSource = readFileSync('ios/App/App/TurnleafBridgeViewController.swift', 'utf8');
    expect(bridgeSource).toContain('registerPluginInstance(AppPrivateTransferPlugin())');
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

  it('returns verified OPF spineCount from downloadEpub and verifyDownloadedEpub', async () => {
    const sampleEpub = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async () => {
      native.body = sampleEpub;
      return {} as never;
    });

    const downloaded = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=42',
      'secret',
      'spine-check',
      undefined,
      'https://books.example.com',
    );
    expect(downloaded).toMatchObject({
      relativePath: 'books/spine-check.epub',
      size: sampleEpub.byteLength,
      transferredSize: sampleEpub.byteLength,
      spineCount: 2,
      linearSpineCount: 2,
    });

    native.body = sampleEpub;
    const verified = await verifyDownloadedEpub('books/spine-check.epub');
    expect(verified).toMatchObject({
      relativePath: 'books/spine-check.epub',
      size: sampleEpub.byteLength,
      spineCount: 2,
      linearSpineCount: 2,
    });
  });

  it('generates tokenized EPUB paths, enforces claimedPaths in bookDownloadPath, and isolates server prefixes for .dl-<token> files', async () => {
    const tokenized = createTokenizedBookFileId('server-1:2:42');
    expect(tokenized).toMatch(/^server-1-2-42\.dl-[a-z0-9-]+$/i);
    expect(createTokenizedBookFileId('server-1:2:42:7', 'tok99')).toBe(
      'server-1-2-42.file-7.dl-tok99',
    );
    // Calling createTokenizedBookFileId on an already-tokenized fileId is idempotent.
    expect(createTokenizedBookFileId(tokenized, 'other')).toBe(tokenized);

    expect(bookDownloadPath('primary:1:10')).toBe('books/primary-1-10.epub');
    expect(bookDownloadPath('primary:1:10', new Set(['books/primary-1-10.epub']))).toBeNull();
    expect(bookDownloadPath('primary:1:10', new Set(['books/primary-1-99.epub']))).toBe(
      'books/primary-1-10.epub',
    );

    // Strict server-prefix isolation across server, server-1, and server-1-next for tokenized files
    expect(isServerBookFileName('server-1-10.dl-abc123.epub', 'server')).toBe(true);
    expect(isServerBookFileName('server-1-10.dl-abc123.epub', 'server-1')).toBe(false);
    expect(isServerBookFileName('server-1-2-42.dl-abc123.epub', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.dl-abc123.epub', 'server')).toBe(false);
    expect(isServerBookFileName('server-1-2-42.file-7.dl-abc123.epub', 'server-1')).toBe(true);
    expect(isServerBookFileName('server-1-2-42.file-7.dl-abc123.epub', 'server')).toBe(false);
    expect(isServerBookFileName('server-1-2-42.dl-abc123.run-9.epub.partial', 'server-1')).toBe(
      true,
    );
    expect(isServerBookFileName('server-1-2-42.dl-abc123.run-9.epub.partial', 'server')).toBe(
      false,
    );
    expect(isServerBookFileName('server-1-next-2-42.dl-abc123.epub', 'server-1')).toBe(false);
    expect(isServerBookDownloadPath('books/server-1-2-42.dl-abc123.epub', 'server-1')).toBe(true);
    expect(isServerBookDownloadPath('books/server-1-next-2-42.dl-abc123.epub', 'server-1')).toBe(
      false,
    );

    native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');

    const downloaded = await downloadEpub(
      'https://kavita.example/api/Download/chapter?chapterId=10',
      'secret',
      'primary-1-10',
      undefined,
      'https://kavita.example',
      async () => true,
      undefined,
      { tokenizePath: true },
    );
    expect(downloaded.relativePath).toMatch(/^books\/primary-1-10\.dl-[a-z0-9-]+\.epub$/i);

    const session = beginEpubDownloadSession({
      downloadUrl: 'https://kavita.example/api/Download/chapter?chapterId=10',
      apiKey: 'secret',
      bookId: createTokenizedBookFileId('primary:1:10'),
      serverOrigin: 'https://kavita.example',
      beforeTransfer: async () => true,
    });
    const sessionFile = await session.result;
    expect(session.targetPath).toMatch(/^books\/primary-1-10\.dl-[a-z0-9-]+\.epub$/i);
    expect(sessionFile.relativePath).toBe(session.targetPath);
    expect(sessionFile.relativePath).not.toBe(downloaded.relativePath);
  });

  it('classifies OS-PLUG-FLTR-0012, iOS NSFileWriteOutOfSpaceError, ENOSPC/EDQUOT, and QuotaExceededError as non-retryable storageFull without retrying', async () => {
    const cases: Array<{ label: string; error: unknown }> = [
      {
        label: 'Android OS-PLUG-FLTR-0012',
        error: { code: 'OS-PLUG-FLTR-0012', message: 'Insufficient storage space on device.' },
      },
      {
        label: 'iOS NSFileWriteOutOfSpaceError wrapped in OS-PLUG-FLTR-0011',
        error: {
          code: 'OS-PLUG-FLTR-0011',
          message: 'Error Domain=NSCocoaErrorDomain Code=640 NSFileWriteOutOfSpaceError',
        },
      },
      {
        label: 'POSIX ENOSPC',
        error: Object.assign(new Error('write ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        }),
      },
      {
        label: 'POSIX EDQUOT',
        error: Object.assign(new Error('EDQUOT: disk quota exceeded'), {
          code: 'EDQUOT',
        }),
      },
      {
        label: 'QuotaExceededError DOMException',
        error: new DOMException('Quota exceeded', 'QuotaExceededError'),
      },
    ];

    for (const testCase of cases) {
      vi.mocked(FileTransfer.downloadFile).mockClear();
      vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce(testCase.error);

      let caught: unknown = null;
      try {
        await downloadEpub(
          'https://books.example.com/api/Download/chapter?chapterId=99',
          'secret',
          'storage-full-book',
          undefined,
          'https://books.example.com',
        );
      } catch (error) {
        caught = error;
      }

      expect(caught, testCase.label).toBeInstanceOf(EpubTransferError);
      const transferError = caught as EpubTransferError;
      expect(transferError.storageFull, testCase.label).toBe(true);
      expect(transferError.connectionFailed, testCase.label).toBe(false);
      expect(transferError.status, testCase.label).toBeUndefined();
      expect(FileTransfer.downloadFile, testCase.label).toHaveBeenCalledTimes(1);
    }

    // Cover downloads also map storage-full failures to CoverTransferError with storageFull=true and connectionFailed=false.
    vi.mocked(FileTransfer.downloadFile).mockClear();
    vi.mocked(FileTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0012',
      message: 'Insufficient storage space on device.',
    });
    let coverCaught: unknown = null;
    try {
      await cacheCover(
        ['https://books.example.com/api/Image/series-cover?seriesId=5'],
        'secret',
        'series:5',
        undefined,
        'primary',
        true,
        'https://books.example.com',
      );
    } catch (error) {
      coverCaught = error;
    }
    expect(coverCaught).toBeInstanceOf(CoverTransferError);
    expect((coverCaught as CoverTransferError).storageFull).toBe(true);
    expect((coverCaught as CoverTransferError).connectionFailed).toBe(false);
  });

  it('maps post-download renameDataPath out-of-space failures to non-retryable EpubTransferError with storageFull', async () => {
    const sampleEpub = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async () => {
      native.body = sampleEpub;
      return {} as never;
    });
    vi.mocked(Filesystem.rename).mockRejectedValueOnce(
      Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
    );

    let caught: unknown = null;
    try {
      await downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=101',
        'secret',
        'rename-enospc',
        undefined,
        'https://books.example.com',
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EpubTransferError);
    const transferError = caught as EpubTransferError;
    expect(transferError.storageFull).toBe(true);
    expect(transferError.connectionFailed).toBe(false);
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('exports cover cache byte totals from coverDirectoryIndexes lazily and resets to 0 after clearCoverCache', async () => {
    await clearCoverCache('cover-bytes-ns');
    vi.mocked(Filesystem.readdir).mockClear();

    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        { name: 'series-1.img', type: 'file', size: 120_000, mtime: 1000, uri: 'file:///1' },
        { name: 'series-2.img', type: 'file', size: 280_000, mtime: 2000, uri: 'file:///2' },
        { name: 'series-3.img.partial', type: 'file', size: 99_000, mtime: 3000, uri: 'file:///3' },
      ],
    } as never);

    // First call lazily indexes covers/cover-bytes-ns via readdir.
    const firstTotal = await getCoverCacheStorageBytes('cover-bytes-ns');
    expect(firstTotal).toBe(400_000);
    expect(Filesystem.readdir).toHaveBeenCalledTimes(1);

    // Second call serves from coverDirectoryIndexes without touching Filesystem.readdir again.
    const cachedTotal = await getCoverCacheStorageBytes('cover-bytes-ns');
    expect(cachedTotal).toBe(400_000);
    expect(Filesystem.readdir).toHaveBeenCalledTimes(1);

    // Clearing cover cache invalidates the index; subsequent lookup sees empty/missing dir -> 0.
    await clearCoverCache('cover-bytes-ns');
    vi.mocked(Filesystem.readdir).mockRejectedValueOnce({ code: 'OS-PLUG-FILE-0008' });
    const afterClear = await getCoverCacheStorageBytes('cover-bytes-ns');
    expect(afterClear).toBe(0);
  });

  it('completes chapter downloads when Kavita pre-header synchronous zipping takes 45 seconds', async () => {
    vi.useFakeTimers();
    native.platform = 'android';
    const sampleEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const outerCbz = makeDeflatedArchive([{ name: 'chapter/Vol-1.epub', data: sampleEpub }]);

    native.privateDownloadFile.mockImplementationOnce(
      ({ connectTimeout, readTimeout, maxDownloadBytes }) => {
        expect(connectTimeout).toBe(10_000);
        expect(readTimeout).toBe(60_000);
        expect(maxDownloadBytes).toBe(2 * 1024 * 1024 * 1024);
        return new Promise((resolve) => {
          setTimeout(() => {
            native.body = outerCbz;
            resolve({ path: 'file://books/zipping-book.epub.partial' });
          }, 45_000);
        });
      },
    );
    vi.mocked(Filesystem.writeFile).mockImplementationOnce(async ({ data }) => {
      native.body = new Uint8Array(Buffer.from(data as string, 'base64'));
      return { uri: 'file://prepared.epub' };
    });

    const pending = downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=88',
      'secret',
      'primary-8-88.file-101',
      undefined,
      'https://books.example.com',
      undefined,
      undefined,
      {
        tokenizePath: true,
        archiveTarget: { fileName: 'Vol-1.epub', expectedByteSize: sampleEpub.length },
      },
    );

    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(result.relativePath).toMatch(/^books\/primary-8-88\.file-101\.dl-[a-z0-9-]+\.epub$/i);
    expect(result.size).toBe(sampleEpub.length);
  });

  it('streams >3 MiB inner EPUBs in 3 MiB chunks, saves unambiguous siblings before deleting the outer CBZ, and cleans up staged siblings on abort', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const buildValidEpubWithComment = (commentBytes: Uint8Array): Uint8Array => {
      // ZIP comment max length is 65535; to make a >3.2 MiB valid EPUB, add a stored padding entry before central directory or use <64KB comment.
      const out = new Uint8Array(baseEpub.length + commentBytes.length);
      out.set(baseEpub);
      out[baseEpub.length - 2] = commentBytes.length & 0xff;
      out[baseEpub.length - 1] = (commentBytes.length >>> 8) & 0xff;
      out.set(commentBytes, baseEpub.length);
      return out;
    };
    const buildLargeValidEpub = (extraPayloadBytes: number): Uint8Array => {
      // Append an extra stored entry into baseEpub right before its central directory so total EPUB > 3 MiB
      const view = new DataView(baseEpub.buffer, baseEpub.byteOffset, baseEpub.byteLength);
      const eocdOffset = baseEpub.length - 22;
      const entryCount = view.getUint16(eocdOffset + 10, true);
      const cdSize = view.getUint32(eocdOffset + 12, true);
      const cdOffset = view.getUint32(eocdOffset + 16, true);
      const extraName = new TextEncoder().encode('OEBPS/assets/illustration.bin');
      const extraData = new Uint8Array(extraPayloadBytes);
      for (let i = 0; i < extraData.length; i += 4093) {
        extraData[i] = (i * 17 + 3) & 0xff;
      }
      const extraCrc = crc32(extraData);
      const localRecordLen = 30 + extraName.length + extraData.length;
      const cdRecordLen = 46 + extraName.length;
      const out = new Uint8Array(cdOffset + localRecordLen + cdSize + cdRecordLen + 22);
      const outView = new DataView(out.buffer);
      out.set(baseEpub.subarray(0, cdOffset), 0);

      let pos = cdOffset;
      outView.setUint32(pos, 0x04034b50, true);
      outView.setUint16(pos + 4, 20, true);
      outView.setUint16(pos + 6, 0x800, true);
      outView.setUint16(pos + 8, 0, true);
      outView.setUint32(pos + 14, extraCrc, true);
      outView.setUint32(pos + 18, extraData.length, true);
      outView.setUint32(pos + 22, extraData.length, true);
      outView.setUint16(pos + 26, extraName.length, true);
      out.set(extraName, pos + 30);
      out.set(extraData, pos + 30 + extraName.length);
      pos += localRecordLen;

      out.set(baseEpub.subarray(cdOffset, cdOffset + cdSize), pos);
      pos += cdSize;

      outView.setUint32(pos, 0x02014b50, true);
      outView.setUint16(pos + 4, 20, true);
      outView.setUint16(pos + 6, 20, true);
      outView.setUint16(pos + 8, 0x800, true);
      outView.setUint16(pos + 10, 0, true);
      outView.setUint32(pos + 16, extraCrc, true);
      outView.setUint32(pos + 20, extraData.length, true);
      outView.setUint32(pos + 24, extraData.length, true);
      outView.setUint16(pos + 28, extraName.length, true);
      outView.setUint32(pos + 42, cdOffset, true);
      out.set(extraName, pos + 46);
      pos += cdRecordLen;

      outView.setUint32(pos, 0x06054b50, true);
      outView.setUint16(pos + 8, entryCount + 1, true);
      outView.setUint16(pos + 10, entryCount + 1, true);
      outView.setUint32(pos + 12, cdSize + cdRecordLen, true);
      outView.setUint32(pos + 16, cdOffset + localRecordLen, true);
      return out;
    };

    const largePrimaryEpub = buildLargeValidEpub(3 * 1024 * 1024 + 256 * 1024);
    const siblingVol2Epub = buildValidEpubWithComment(new TextEncoder().encode('sibling-volume-2'));
    const corruptNotEpub = new TextEncoder().encode('not-a-valid-epub-container-payload-at-all');

    const outerCbz = makeDeflatedArchive([
      { name: 'vol1/Volume-01.epub', data: largePrimaryEpub },
      { name: 'vol2/Volume-02.epub', data: siblingVol2Epub },
      { name: 'corrupt/Broken.epub', data: corruptNotEpub },
      { name: 'dup1/Ambiguous.epub', data: siblingVol2Epub },
      { name: 'dup2/Ambiguous.epub', data: siblingVol2Epub },
    ]);

    // Virtual multi-file disk map to verify exact staging, chunked writes, rename order, and outer CBZ deletion
    const disk = new Map<string, Uint8Array>();
    const events: string[] = [];
    vi.mocked(Filesystem.getUri).mockImplementation(async ({ path }) => ({
      uri: `file://${path}`,
    }));
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'books') {
        return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
      }
      const bytes = disk.get(path);
      if (!bytes) {
        const err = Object.assign(new Error(`Missing ${path}`), { code: 'OS-PLUG-FILE-0008' });
        throw err;
      }
      return { type: 'file', size: bytes.byteLength, name: path, mtime: 0, uri: `file://${path}` };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = disk.get(path);
      if (!bytes) throw new Error(`Missing ${path}`);
      const slice = bytes.subarray(offset, length > 0 ? offset + length : undefined);
      return { data: Buffer.from(slice).toString('base64') };
    });
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ path, data }) => {
      const chunk = new Uint8Array(Buffer.from(data as string, 'base64'));
      disk.set(path, chunk);
      events.push(`write:${path}:${chunk.byteLength}`);
      return { uri: `file://${path}` };
    });
    vi.mocked(Filesystem.appendFile).mockImplementation(async ({ path, data }) => {
      const existing = disk.get(path) ?? new Uint8Array(0);
      const chunk = new Uint8Array(Buffer.from(data as string, 'base64'));
      const merged = new Uint8Array(existing.byteLength + chunk.byteLength);
      merged.set(existing, 0);
      merged.set(chunk, existing.byteLength);
      disk.set(path, merged);
      events.push(`append:${path}:${chunk.byteLength}`);
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const bytes = disk.get(from);
      if (!bytes) throw new Error(`Missing rename source ${from}`);
      // Outer CBZ must still exist when primary and siblings are extracted and renamed!
      events.push(`rename:${from}->${to}`);
      disk.set(to, bytes);
      disk.delete(from);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      disk.delete(path);
      events.push(`delete:${path}`);
    });

    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      const rel = path.replace(/^file:\/\//, '');
      disk.set(rel, outerCbz);
      return {} as never;
    });

    const primaryTokenId = createTokenizedBookFileId('primary:10:500:1001');
    const siblingVol2TokenId = createTokenizedBookFileId('primary:10:500:1002');
    const siblingBrokenTokenId = createTokenizedBookFileId('primary:10:500:1003');
    const siblingAmbigTokenId = createTokenizedBookFileId('primary:10:500:1004');

    const session = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/api/Download/chapter?chapterId=500',
      apiKey: 'secret',
      bookId: primaryTokenId,
      serverOrigin: 'https://books.example.com',
      archiveTarget: {
        fileName: 'Volume-01.epub',
        expectedByteSize: largePrimaryEpub.byteLength,
        multiEpub: true,
      },
      siblingTargets: [
        {
          key: 'primary:10:500:1002',
          bookId: siblingVol2TokenId,
          archiveTarget: {
            fileName: 'Volume-02.epub',
            expectedByteSize: siblingVol2Epub.byteLength,
            multiEpub: true,
          },
        },
        {
          key: 'primary:10:500:1003',
          bookId: siblingBrokenTokenId,
          archiveTarget: {
            fileName: 'Broken.epub',
            expectedByteSize: corruptNotEpub.byteLength,
            multiEpub: true,
          },
        },
        {
          key: 'primary:10:500:1004',
          bookId: siblingAmbigTokenId,
          archiveTarget: {
            fileName: 'Ambiguous.epub',
            ambiguous: true,
            multiEpub: true,
          },
        },
      ],
    });

    const downloaded = await session.result;
    expect(downloaded.relativePath).toBe(`books/${primaryTokenId}.epub`);
    expect(downloaded.size).toBe(largePrimaryEpub.byteLength);
    expect(downloaded.siblings).toHaveLength(1);
    expect(downloaded.siblings?.[0]).toMatchObject({
      key: 'primary:10:500:1002',
      relativePath: `books/${siblingVol2TokenId}.epub`,
      size: siblingVol2Epub.byteLength,
      transferredSize: siblingVol2Epub.byteLength,
      spineCount: 2,
    });

    // Primary >3 MiB EPUB streamed as a 3 MiB writeFile chunk followed by an appendFile tail chunk
    expect(Filesystem.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: expect.stringContaining(`${primaryTokenId}.`),
      }),
    );
    expect(Filesystem.appendFile).toHaveBeenCalledOnce();

    // Only the two valid final .epub files remain on disk; outer CBZ and broken/ambiguous partials are gone
    expect([...disk.keys()].sort()).toEqual(
      [`books/${primaryTokenId}.epub`, `books/${siblingVol2TokenId}.epub`].sort(),
    );
    expect(disk.get(`books/${primaryTokenId}.epub`)).toEqual(largePrimaryEpub);
    expect(disk.get(`books/${siblingVol2TokenId}.epub`)).toEqual(siblingVol2Epub);

    // Outer CBZ was deleted AFTER both primary and sibling renames completed
    const outerDeleteIndex = events.findIndex((e) => e === `delete:${session.temporaryPath}`);
    const siblingRenameIndex = events.findIndex((e) =>
      e.endsWith(`->books/${siblingVol2TokenId}.epub`),
    );
    expect(siblingRenameIndex).toBeGreaterThan(0);
    expect(outerDeleteIndex).toBeGreaterThan(siblingRenameIndex);

    // Mid-extraction cancellation deletes outer CBZ and all staged primary/sibling partials
    disk.clear();
    const cancelPrimaryId = createTokenizedBookFileId('primary:10:501:2001');
    const cancelSiblingId = createTokenizedBookFileId('primary:10:501:2002');
    let abortDuringSiblingWrite: (() => void) | null = null;
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      disk.set(path.replace(/^file:\/\//, ''), outerCbz);
      return {} as never;
    });
    const origWriteImpl = vi.mocked(Filesystem.writeFile).getMockImplementation()!;
    vi.mocked(Filesystem.writeFile).mockImplementation(async (req) => {
      const res = await origWriteImpl(req);
      if (req.path.includes(cancelSiblingId)) {
        abortDuringSiblingWrite?.();
      }
      return res;
    });

    const cancelSession = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/api/Download/chapter?chapterId=501',
      apiKey: 'secret',
      bookId: cancelPrimaryId,
      serverOrigin: 'https://books.example.com',
      archiveTarget: {
        fileName: 'Volume-01.epub',
        expectedByteSize: largePrimaryEpub.byteLength,
        multiEpub: true,
      },
      siblingTargets: [
        {
          key: 'primary:10:501:2002',
          bookId: cancelSiblingId,
          archiveTarget: {
            fileName: 'Volume-02.epub',
            expectedByteSize: siblingVol2Epub.byteLength,
            multiEpub: true,
          },
        },
      ],
    });
    abortDuringSiblingWrite = () => cancelSession.abort();

    await expect(cancelSession.result).rejects.toMatchObject({ name: 'AbortError' });
    // Wait a tick for async onFailure partial cleanup to settle
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect([...disk.keys()]).toEqual([]);
  });

  it('wraps ENOSPC from chunked extraction writeFile and appendFile in EpubTransferError with storageFull=true and cleans up partials', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const buildLargeValidEpub = (extraPayloadBytes: number): Uint8Array => {
      const view = new DataView(baseEpub.buffer, baseEpub.byteOffset, baseEpub.byteLength);
      const eocdOffset = baseEpub.length - 22;
      const entryCount = view.getUint16(eocdOffset + 10, true);
      const cdSize = view.getUint32(eocdOffset + 12, true);
      const cdOffset = view.getUint32(eocdOffset + 16, true);
      const extraName = new TextEncoder().encode('OEBPS/assets/padding.bin');
      const extraData = new Uint8Array(extraPayloadBytes);
      const extraCrc = crc32(extraData);
      const localRecordLen = 30 + extraName.length + extraData.length;
      const cdRecordLen = 46 + extraName.length;
      const out = new Uint8Array(cdOffset + localRecordLen + cdSize + cdRecordLen + 22);
      const outView = new DataView(out.buffer);
      out.set(baseEpub.subarray(0, cdOffset), 0);

      let pos = cdOffset;
      outView.setUint32(pos, 0x04034b50, true);
      outView.setUint16(pos + 4, 20, true);
      outView.setUint16(pos + 6, 0x800, true);
      outView.setUint16(pos + 8, 0, true);
      outView.setUint32(pos + 14, extraCrc, true);
      outView.setUint32(pos + 18, extraData.length, true);
      outView.setUint32(pos + 22, extraData.length, true);
      outView.setUint16(pos + 26, extraName.length, true);
      out.set(extraName, pos + 30);
      out.set(extraData, pos + 30 + extraName.length);
      pos += localRecordLen;

      out.set(baseEpub.subarray(cdOffset, cdOffset + cdSize), pos);
      pos += cdSize;

      outView.setUint32(pos, 0x02014b50, true);
      outView.setUint16(pos + 4, 20, true);
      outView.setUint16(pos + 6, 20, true);
      outView.setUint16(pos + 8, 0x800, true);
      outView.setUint16(pos + 10, 0, true);
      outView.setUint32(pos + 16, extraCrc, true);
      outView.setUint32(pos + 20, extraData.length, true);
      outView.setUint32(pos + 24, extraData.length, true);
      outView.setUint16(pos + 28, extraName.length, true);
      outView.setUint32(pos + 42, cdOffset, true);
      out.set(extraName, pos + 46);
      pos += cdRecordLen;

      outView.setUint32(pos, 0x06054b50, true);
      outView.setUint16(pos + 8, entryCount + 1, true);
      outView.setUint16(pos + 10, entryCount + 1, true);
      outView.setUint32(pos + 12, cdSize + cdRecordLen, true);
      outView.setUint32(pos + 16, cdOffset + localRecordLen, true);
      return out;
    };

    const largePrimaryEpub = buildLargeValidEpub(3 * 1024 * 1024 + 128 * 1024);
    const outerCbz = makeDeflatedArchive([{ name: 'Volume-01.epub', data: largePrimaryEpub }]);
    const disk = new Map<string, Uint8Array>();

    const setupVirtualDisk = () => {
      disk.clear();
      vi.mocked(Filesystem.getUri).mockImplementation(async ({ path }) => ({
        uri: `file://${path}`,
      }));
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'books') {
          return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
        }
        const bytes = disk.get(path);
        if (!bytes) {
          throw Object.assign(new Error(`Missing ${path}`), { code: 'OS-PLUG-FILE-0008' });
        }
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
          if (!bytes) throw new Error(`Missing ${path}`);
          const slice = bytes.subarray(offset, length > 0 ? offset + length : undefined);
          return { data: Buffer.from(slice).toString('base64') };
        },
      );
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        disk.delete(path);
      });
      vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
        disk.set(path.replace(/^file:\/\//, ''), outerCbz);
        return {} as never;
      });
    };

    // Case 1: writeFile throws ENOSPC on the primary EPUB first chunk
    setupVirtualDisk();
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ path }) => {
      disk.set(path, new Uint8Array(0));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    const writeError = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=510',
      'secret',
      createTokenizedBookFileId('primary:10:510:1001'),
      undefined,
      'https://books.example.com',
      undefined,
      undefined,
      {
        archiveTarget: {
          fileName: 'Volume-01.epub',
          expectedByteSize: largePrimaryEpub.byteLength,
          multiEpub: true,
        },
      },
    ).catch((error: unknown) => error);

    expect(writeError).toBeInstanceOf(EpubTransferError);
    expect((writeError as EpubTransferError).storageFull).toBe(true);
    expect([...disk.keys()]).toEqual([]);

    // Case 2: appendFile throws ENOSPC on the primary EPUB second chunk
    setupVirtualDisk();
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ path, data }) => {
      disk.set(path, new Uint8Array(Buffer.from(data as string, 'base64')));
      return { uri: `file://${path}` };
    });
    vi.mocked(Filesystem.appendFile).mockImplementation(async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    const appendError = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=511',
      'secret',
      createTokenizedBookFileId('primary:10:511:1001'),
      undefined,
      'https://books.example.com',
      undefined,
      undefined,
      {
        archiveTarget: {
          fileName: 'Volume-01.epub',
          expectedByteSize: largePrimaryEpub.byteLength,
          multiEpub: true,
        },
      },
    ).catch((error: unknown) => error);

    expect(appendError).toBeInstanceOf(EpubTransferError);
    expect((appendError as EpubTransferError).storageFull).toBe(true);
    expect([...disk.keys()]).toEqual([]);
  });

  it('isolates optional sibling ENOSPC during verify, stops remaining siblings, records diagnostic, and publishes primary', async () => {
    clearDiagnostics();
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const buildVariant = (tag: string): Uint8Array => {
      const comment = new TextEncoder().encode(tag);
      const out = new Uint8Array(baseEpub.length + comment.length);
      out.set(baseEpub);
      out[baseEpub.length - 2] = comment.length & 0xff;
      out[baseEpub.length - 1] = (comment.length >>> 8) & 0xff;
      out.set(comment, baseEpub.length);
      return out;
    };

    const primaryEpub = buildVariant('primary-enospc-test');
    const sibling1Epub = buildVariant('sibling-1-enospc-test');
    const sibling2Epub = buildVariant('sibling-2-enospc-test');
    const outerCbz = makeDeflatedArchive([
      { name: 'Volume-01.epub', data: primaryEpub },
      { name: 'Volume-02.epub', data: sibling1Epub },
      { name: 'Volume-03.epub', data: sibling2Epub },
    ]);

    const disk = new Map<string, Uint8Array>();
    const attemptedPaths: string[] = [];
    const primaryId = createTokenizedBookFileId('primary:10:520:1001');
    const sibling1Id = createTokenizedBookFileId('primary:10:520:1002');
    const sibling2Id = createTokenizedBookFileId('primary:10:520:1003');

    vi.mocked(Filesystem.getUri).mockImplementation(async ({ path }) => ({
      uri: `file://${path}`,
    }));
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'books') {
        return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
      }
      const bytes = disk.get(path);
      if (!bytes) {
        throw Object.assign(new Error(`Missing ${path}`), { code: 'OS-PLUG-FILE-0008' });
      }
      return { type: 'file', size: bytes.byteLength, name: path, mtime: 0, uri: `file://${path}` };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = disk.get(path);
      if (!bytes) throw new Error(`Missing ${path}`);
      const slice = bytes.subarray(offset, length > 0 ? offset + length : undefined);
      return { data: Buffer.from(slice).toString('base64') };
    });
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ path, data }) => {
      if (path === 'diagnostics.json') return { uri: `file://${path}` };
      attemptedPaths.push(path);
      if (path.includes(sibling1Id)) {
        disk.set(path, new Uint8Array(0));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      disk.set(path, new Uint8Array(Buffer.from(data as string, 'base64')));
      return { uri: `file://${path}` };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const bytes = disk.get(from);
      if (!bytes) throw new Error(`Missing rename source ${from}`);
      disk.set(to, bytes);
      disk.delete(from);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      disk.delete(path);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      disk.set(path.replace(/^file:\/\//, ''), outerCbz);
      return {} as never;
    });

    const downloaded = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=520',
      'secret',
      primaryId,
      undefined,
      'https://books.example.com',
      undefined,
      undefined,
      {
        archiveTarget: {
          fileName: 'Volume-01.epub',
          expectedByteSize: primaryEpub.byteLength,
          multiEpub: true,
        },
        siblingTargets: [
          {
            key: 'primary:10:520:1002',
            bookId: sibling1Id,
            archiveTarget: {
              fileName: 'Volume-02.epub',
              expectedByteSize: sibling1Epub.byteLength,
              multiEpub: true,
            },
          },
          {
            key: 'primary:10:520:1003',
            bookId: sibling2Id,
            archiveTarget: {
              fileName: 'Volume-03.epub',
              expectedByteSize: sibling2Epub.byteLength,
              multiEpub: true,
            },
          },
        ],
      },
    );

    expect(downloaded.relativePath).toBe(`books/${primaryId}.epub`);
    expect(downloaded.siblings).toBeUndefined();
    expect([...disk.keys()]).toEqual([`books/${primaryId}.epub`]);
    expect(disk.get(`books/${primaryId}.epub`)).toEqual(primaryEpub);
    // Sibling 2 was never attempted after sibling 1 hit ENOSPC
    expect(attemptedPaths.some((p) => p.includes(sibling1Id))).toBe(true);
    expect(attemptedPaths.some((p) => p.includes(sibling2Id))).toBe(false);
    expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
      'detail=download-sibling-storage-full',
    );
  });

  it('isolates non-storage optional sibling write failures during verify and continues publishing remaining siblings', async () => {
    clearDiagnostics();
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const buildVariant = (tag: string): Uint8Array => {
      const comment = new TextEncoder().encode(tag);
      const out = new Uint8Array(baseEpub.length + comment.length);
      out.set(baseEpub);
      out[baseEpub.length - 2] = comment.length & 0xff;
      out[baseEpub.length - 1] = (comment.length >>> 8) & 0xff;
      out.set(comment, baseEpub.length);
      return out;
    };

    const primaryEpub = buildVariant('primary-io-test');
    const sibling1Epub = buildVariant('sibling-1-io-fail');
    const sibling2Epub = buildVariant('sibling-2-io-ok');
    const outerCbz = makeDeflatedArchive([
      { name: 'Volume-01.epub', data: primaryEpub },
      { name: 'Volume-02.epub', data: sibling1Epub },
      { name: 'Volume-03.epub', data: sibling2Epub },
    ]);

    const disk = new Map<string, Uint8Array>();
    const primaryId = createTokenizedBookFileId('primary:10:521:1001');
    const sibling1Id = createTokenizedBookFileId('primary:10:521:1002');
    const sibling2Id = createTokenizedBookFileId('primary:10:521:1003');

    vi.mocked(Filesystem.getUri).mockImplementation(async ({ path }) => ({
      uri: `file://${path}`,
    }));
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'books') {
        return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
      }
      const bytes = disk.get(path);
      if (!bytes) {
        throw Object.assign(new Error(`Missing ${path}`), { code: 'OS-PLUG-FILE-0008' });
      }
      return { type: 'file', size: bytes.byteLength, name: path, mtime: 0, uri: `file://${path}` };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = disk.get(path);
      if (!bytes) throw new Error(`Missing ${path}`);
      const slice = bytes.subarray(offset, length > 0 ? offset + length : undefined);
      return { data: Buffer.from(slice).toString('base64') };
    });
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ path, data }) => {
      if (path === 'diagnostics.json') return { uri: `file://${path}` };
      if (path.includes(sibling1Id)) {
        disk.set(path, new Uint8Array(0));
        throw Object.assign(new Error('EIO: temporary write error'), { code: 'EIO' });
      }
      disk.set(path, new Uint8Array(Buffer.from(data as string, 'base64')));
      return { uri: `file://${path}` };
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const bytes = disk.get(from);
      if (!bytes) throw new Error(`Missing rename source ${from}`);
      disk.set(to, bytes);
      disk.delete(from);
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      disk.delete(path);
    });
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      disk.set(path.replace(/^file:\/\//, ''), outerCbz);
      return {} as never;
    });

    const downloaded = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=521',
      'secret',
      primaryId,
      undefined,
      'https://books.example.com',
      undefined,
      undefined,
      {
        archiveTarget: {
          fileName: 'Volume-01.epub',
          expectedByteSize: primaryEpub.byteLength,
          multiEpub: true,
        },
        siblingTargets: [
          {
            key: 'primary:10:521:1002',
            bookId: sibling1Id,
            archiveTarget: {
              fileName: 'Volume-02.epub',
              expectedByteSize: sibling1Epub.byteLength,
              multiEpub: true,
            },
          },
          {
            key: 'primary:10:521:1003',
            bookId: sibling2Id,
            archiveTarget: {
              fileName: 'Volume-03.epub',
              expectedByteSize: sibling2Epub.byteLength,
              multiEpub: true,
            },
          },
        ],
      },
    );

    expect(downloaded.relativePath).toBe(`books/${primaryId}.epub`);
    expect(downloaded.siblings).toHaveLength(1);
    expect(downloaded.siblings?.[0]).toMatchObject({
      key: 'primary:10:521:1003',
      relativePath: `books/${sibling2Id}.epub`,
    });
    expect([...disk.keys()].sort()).toEqual(
      [`books/${primaryId}.epub`, `books/${sibling2Id}.epub`].sort(),
    );
    expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
      'detail=download-sibling-skipped',
    );
  });

  it('isolates optional sibling rename failures during publish while preserving primary and already-published siblings', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const buildVariant = (tag: string): Uint8Array => {
      const comment = new TextEncoder().encode(tag);
      const out = new Uint8Array(baseEpub.length + comment.length);
      out.set(baseEpub);
      out[baseEpub.length - 2] = comment.length & 0xff;
      out[baseEpub.length - 1] = (comment.length >>> 8) & 0xff;
      out.set(comment, baseEpub.length);
      return out;
    };

    const primaryEpub = buildVariant('primary-publish-test');
    const sibling1Epub = buildVariant('sibling-1-publish-ok');
    const sibling2Epub = buildVariant('sibling-2-publish-fail');
    const sibling3Epub = buildVariant('sibling-3-publish-tail');
    const outerCbz = makeDeflatedArchive([
      { name: 'Volume-01.epub', data: primaryEpub },
      { name: 'Volume-02.epub', data: sibling1Epub },
      { name: 'Volume-03.epub', data: sibling2Epub },
      { name: 'Volume-04.epub', data: sibling3Epub },
    ]);

    const runPublishScenario = async (sibling2Error: Error, chapterId: number) => {
      clearDiagnostics();
      const disk = new Map<string, Uint8Array>();
      const renameTargets: string[] = [];
      const primaryId = createTokenizedBookFileId(`primary:10:${chapterId}:1001`);
      const sibling1Id = createTokenizedBookFileId(`primary:10:${chapterId}:1002`);
      const sibling2Id = createTokenizedBookFileId(`primary:10:${chapterId}:1003`);
      const sibling3Id = createTokenizedBookFileId(`primary:10:${chapterId}:1004`);

      vi.mocked(Filesystem.getUri).mockImplementation(async ({ path }) => ({
        uri: `file://${path}`,
      }));
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        if (path === 'books') {
          return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
        }
        const bytes = disk.get(path);
        if (!bytes) {
          throw Object.assign(new Error(`Missing ${path}`), { code: 'OS-PLUG-FILE-0008' });
        }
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
          if (!bytes) throw new Error(`Missing ${path}`);
          const slice = bytes.subarray(offset, length > 0 ? offset + length : undefined);
          return { data: Buffer.from(slice).toString('base64') };
        },
      );
      vi.mocked(Filesystem.writeFile).mockImplementation(async ({ path, data }) => {
        if (path === 'diagnostics.json') return { uri: `file://${path}` };
        disk.set(path, new Uint8Array(Buffer.from(data as string, 'base64')));
        return { uri: `file://${path}` };
      });
      vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
        renameTargets.push(to);
        if (to.includes(sibling2Id)) {
          throw sibling2Error;
        }
        const bytes = disk.get(from);
        if (!bytes) throw new Error(`Missing rename source ${from}`);
        disk.set(to, bytes);
        disk.delete(from);
      });
      vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
        disk.delete(path);
      });
      vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
        disk.set(path.replace(/^file:\/\//, ''), outerCbz);
        return {} as never;
      });

      const downloaded = await downloadEpub(
        `https://books.example.com/api/Download/chapter?chapterId=${chapterId}`,
        'secret',
        primaryId,
        undefined,
        'https://books.example.com',
        undefined,
        undefined,
        {
          archiveTarget: {
            fileName: 'Volume-01.epub',
            expectedByteSize: primaryEpub.byteLength,
            multiEpub: true,
          },
          siblingTargets: [
            {
              key: `primary:10:${chapterId}:1002`,
              bookId: sibling1Id,
              archiveTarget: {
                fileName: 'Volume-02.epub',
                expectedByteSize: sibling1Epub.byteLength,
                multiEpub: true,
              },
            },
            {
              key: `primary:10:${chapterId}:1003`,
              bookId: sibling2Id,
              archiveTarget: {
                fileName: 'Volume-03.epub',
                expectedByteSize: sibling2Epub.byteLength,
                multiEpub: true,
              },
            },
            {
              key: `primary:10:${chapterId}:1004`,
              bookId: sibling3Id,
              archiveTarget: {
                fileName: 'Volume-04.epub',
                expectedByteSize: sibling3Epub.byteLength,
                multiEpub: true,
              },
            },
          ],
        },
      );

      return { downloaded, disk, renameTargets, primaryId, sibling1Id, sibling2Id, sibling3Id };
    };

    // Case 1: Generic rename failure on sibling 2 preserves primary + sibling 1 and still publishes sibling 3
    const ioCase = await runPublishScenario(
      Object.assign(new Error('EACCES: rename failed'), { code: 'EACCES' }),
      522,
    );
    expect(ioCase.downloaded.relativePath).toBe(`books/${ioCase.primaryId}.epub`);
    expect(ioCase.downloaded.siblings?.map((s) => s.relativePath)).toEqual([
      `books/${ioCase.sibling1Id}.epub`,
      `books/${ioCase.sibling3Id}.epub`,
    ]);
    expect([...ioCase.disk.keys()].sort()).toEqual(
      [
        `books/${ioCase.primaryId}.epub`,
        `books/${ioCase.sibling1Id}.epub`,
        `books/${ioCase.sibling3Id}.epub`,
      ].sort(),
    );
    expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
      'detail=download-sibling-skipped',
    );

    // Case 2: ENOSPC rename failure on sibling 2 preserves primary + sibling 1, stops sibling 3 rename, and cleans up partials
    const enospcCase = await runPublishScenario(
      Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
      523,
    );
    expect(enospcCase.downloaded.relativePath).toBe(`books/${enospcCase.primaryId}.epub`);
    expect(enospcCase.downloaded.siblings?.map((s) => s.relativePath)).toEqual([
      `books/${enospcCase.sibling1Id}.epub`,
    ]);
    expect([...enospcCase.disk.keys()].sort()).toEqual(
      [`books/${enospcCase.primaryId}.epub`, `books/${enospcCase.sibling1Id}.epub`].sort(),
    );
    expect(enospcCase.renameTargets.some((t) => t.includes(enospcCase.sibling3Id))).toBe(false);
    expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
      'detail=download-sibling-storage-full',
    );
  });
});
