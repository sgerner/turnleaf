// @vitest-environment node

import { existsSync, readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_ANDROID_PERMISSIONS,
  assertMergedManifestPermissions,
  extractManifestPermissions,
  mergedManifestPath,
} from '../../../scripts/check-android-manifest.mjs';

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
  progressListener: null as ((event: PrivateTransferProgressStatus) => void) | null,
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

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: native.privateDownloadFile,
    cancelTransfer: native.privateCancelTransfer,
    addListener: native.privateAddListener,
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
    rename: vi.fn(),
    deleteFile: vi.fn(),
    readdir: vi.fn(),
    rmdir: vi.fn(),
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

import { Filesystem } from '@capacitor/filesystem';
import { Network } from '@capacitor/network';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { AppPrivateTransfer, type PrivateTransferProgressStatus } from '../native/private-transfer';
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
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: true });
  native.body = new TextEncoder().encode(`<html>${'server error '.repeat(20)}</html>`);
  native.deleted = [];
  native.renamed = false;
  native.connected = true;
  native.platform = 'ios';
  native.progressListener = null;
  vi.mocked(Network.getStatus)
    .mockReset()
    .mockImplementation(async () => ({
      connected: native.connected,
      connectionType: native.connected ? 'wifi' : 'none',
    }));
  native.privateDownloadFile.mockReset().mockResolvedValue({ path: 'file://downloaded' });
  native.privateCancelTransfer.mockReset().mockResolvedValue(undefined);
  native.privateAddListener.mockReset().mockImplementation(async (_event, listener) => {
    native.progressListener = listener;
    return { remove: vi.fn(async () => {}) };
  });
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
    { reject: { code: 'OS-PLUG-FLTR-0008' }, expectedStatus: undefined },
    {
      reject: { code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 503 } },
      expectedStatus: 503,
    },
  ])('retries a transient transfer failure and validates the replacement', async (scenario) => {
    vi.useFakeTimers();
    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce(scenario.reject);
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async () => {
      expect(native.deleted).toEqual(['books/server-book.epub.partial']);
      const epubBytes = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      native.body = epubBytes;
      return { path: 'file://books/server-book.epub.partial' };
    });

    const result = expect(
      downloadEpub('https://private.example/download', 'secret', 'server-book'),
    ).resolves.toMatchObject({ relativePath: 'books/server-book.epub' });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(2);
    for (const [request] of vi.mocked(AppPrivateTransfer.downloadFile).mock.calls) {
      expect(request).toMatchObject({ connectTimeout: 10_000, readTimeout: 10_000 });
    }
    expect(native.renamed).toBe(true);
    const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
    expect(log).toContain('endpoint=/api/Download/chapter');
    expect(log).toContain('detail=download-retry');
    if (scenario.expectedStatus) expect(log).toContain(`status=${scenario.expectedStatus}`);
    expect(log).not.toMatch(/private|secret|server-book/);
  });

  it.each([
    { status: 403, attempts: 1 },
    { status: 503, attempts: 2 },
  ])('stops after $attempts attempt(s) on HTTP $status', async ({ status, attempts }) => {
    vi.useFakeTimers();
    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValue({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: status },
    });
    const result = expect(
      downloadEpub('https://books.example.com/download', 'secret', 'server-book'),
    ).rejects.toMatchObject({ status });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(attempts);
    expect(native.deleted).toHaveLength(attempts);
    expect(native.renamed).toBe(false);
  });

  it('uses a fresh partial path for a retry and cancels during the retry delay', async () => {
    vi.useFakeTimers();
    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 503 },
    });
    const session = beginEpubDownloadSession({
      downloadUrl: 'https://books.example.com/download',
      apiKey: 'secret',
      bookId: 'retry-cancel-book',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledOnce();
    const firstPath = vi.mocked(AppPrivateTransfer.downloadFile).mock.calls[0]?.[0].path;
    expect(firstPath).toContain(`${session.runId}.epub.partial`);

    session.abort();
    await expect(session.result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledOnce();
    expect(session.committed).toBe(false);
  });

  it('keeps a cancelled transfer isolated from a new session when the native request settles late', async () => {
    let resolveFirstTransfer!: () => void;
    let firstTransferStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstTransferStarted = resolve;
    });
    vi.mocked(AppPrivateTransfer.downloadFile)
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
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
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

  it('follows up to five same-origin 3xx hops and tracks active hop progress by transferId', async () => {
    const removeListener = vi.fn(async () => {});
    vi.mocked(AppPrivateTransfer.addListener).mockImplementationOnce(async (_event, callback) => {
      native.progressListener = callback;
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
      vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 302, headers: { Location: location } },
      });
    }
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async ({ transferId }) => {
      const staleHopId = vi.mocked(AppPrivateTransfer.downloadFile).mock.calls[0]?.[0].transferId;
      native.progressListener?.({
        type: 'download',
        ...(staleHopId ? { transferId: staleHopId } : {}),
        bytes: 10,
        contentLength: 100,
        lengthComputable: true,
      });
      native.progressListener?.({
        type: 'download',
        ...(transferId ? { transferId } : {}),
        bytes: 64,
        contentLength: 100,
        lengthComputable: true,
      });
      const epubBytes = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      native.body = epubBytes;
      return { path: 'file://books/server-book.epub.partial' };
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

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(6);
    for (const [options] of vi.mocked(AppPrivateTransfer.downloadFile).mock.calls) {
      expect(options).toMatchObject({
        path: 'file://books/server-book.epub.partial',
        headers: { 'x-api-key': 'secret' },
        disableRedirects: true,
        serverOrigin: 'https://books.example.com',
      });
    }
    expect(vi.mocked(AppPrivateTransfer.downloadFile).mock.calls[5]?.[0].url).toBe(
      'https://books.example.com/kavita/download/final?chapterId=42',
    );
    expect(progressUpdates).toEqual([64]);
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it('rejects more than five same-origin redirect hops during EPUB download', async () => {
    for (let step = 1; step <= 6; step += 1) {
      vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 302, headers: { Location: `/download/step-${step}` } },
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

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(6);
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
      label: 'fragment-only redirect loop',
      initialUrl: 'https://books.example.com/download#start',
      serverOrigin: 'https://books.example.com',
      redirects: ['/download#again'],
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
        vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
          code: 'OS-PLUG-FLTR-0010',
          data: { httpStatus: 307, headers: { Location: location } },
        });
      }

      await expect(
        downloadEpub(initialUrl, 'secret', 'server-book', undefined, serverOrigin),
      ).rejects.toThrow(expectedMessage);

      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(redirects.length);
      for (const [options] of vi.mocked(AppPrivateTransfer.downloadFile).mock.calls) {
        expect(options.path).toBe('file://books/server-book.epub.partial');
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

    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('streams a missing cover into app-private storage and renames atomically', async () => {
    vi.mocked(Filesystem.stat)
      .mockRejectedValueOnce({ code: 'OS-PLUG-FILE-0008' })
      .mockRejectedValueOnce({ code: 'OS-PLUG-FILE-0008' })
      .mockResolvedValueOnce({
        type: 'file',
        size: 128,
        name: 'covers/server_1/7.img.partial',
        mtime: 0,
        uri: 'file://covers/server_1/7.img.partial',
      });

    await expect(
      cacheCover('https://books.example.com/cover', 'secret', 7, undefined, 'server:1'),
    ).resolves.toBe('web://file://covers/server_1/7.img');

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: 'https://books.example.com/cover',
        path: 'file://covers/server_1/7.img.partial',
        headers: { 'x-api-key': 'secret' },
        disableRedirects: true,
        serverOrigin: 'https://books.example.com',
        connectTimeout: 5_000,
        readTimeout: 5_000,
        transferId: expect.stringMatching(/^transfer-\d+$/),
      }),
    );
    expect(Filesystem.rename).toHaveBeenCalledExactlyOnceWith({
      from: 'covers/server_1/7.img.partial',
      to: 'covers/server_1/7.img',
      directory: 'DATA',
    });
  });

  it('aborts in-flight native cover streams on clearCoverCache and cleans up partial files on unshared AbortSignal', async () => {
    vi.mocked(Filesystem.stat).mockRejectedValue({ code: 'OS-PLUG-FILE-0008' });
    let capturedTransferId: string | undefined;
    let rejectDownload!: (reason: unknown) => void;
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(
      ({ transferId }) =>
        new Promise((_resolve, reject) => {
          capturedTransferId = transferId;
          rejectDownload = reject;
        }),
    );
    vi.mocked(AppPrivateTransfer.cancelTransfer).mockImplementationOnce(async () => {
      rejectDownload({ code: 'OS-PLUG-FLTR-0008' });
    });

    const inFlight = cacheCover('https://books.example.com/cover', 'secret', 7);
    await vi.waitFor(() => {
      expect(capturedTransferId).toBeDefined();
    });

    await clearCoverCache();
    await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' });

    expect(AppPrivateTransfer.cancelTransfer).toHaveBeenCalledExactlyOnceWith({
      transferId: capturedTransferId,
    });
    expect(native.deleted).toContain('covers/default/7.img.partial');

    native.deleted = [];
    const controller = new AbortController();
    let releaseAbortedSubscriber!: () => void;
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseAbortedSubscriber = () => resolve({ path: 'file://covers/default/8.img.partial' });
          controller.abort();
        }),
    );

    const unshared = cacheCover('https://books.example.com/cover', 'secret', 8, controller.signal);
    await vi.waitFor(() => {
      expect(releaseAbortedSubscriber).toBeDefined();
    });
    releaseAbortedSubscriber();

    await expect(unshared).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('covers/default/8.img.partial');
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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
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
      vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async () => {
        callOrder.push('downloadFile');
        downloaded = true;
        return { path: 'file://covers/server-1/7.img.partial' };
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
      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledOnce();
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
      expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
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
      expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('follows validated same-origin 3xx cover redirects into app-private storage', async () => {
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
    vi.mocked(AppPrivateTransfer.downloadFile)
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: {
          httpStatus: 302,
          headers: { Location: '/kavita/api/Image/series-cover?seriesId=7' },
        },
      })
      .mockImplementationOnce(async () => {
        downloaded = true;
        return { path: 'file://covers/server-1/7.img.partial' };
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

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(2);
    expect(vi.mocked(AppPrivateTransfer.downloadFile).mock.calls[0]?.[0]).toMatchObject({
      url: 'https://books.example.com/api/Image/series-cover?seriesId=7',
      path: 'file://covers/server-1/7.img.partial',
      headers: { 'x-api-key': 'secret' },
    });
    expect(vi.mocked(AppPrivateTransfer.downloadFile).mock.calls[1]?.[0]).toMatchObject({
      url: 'https://books.example.com/kavita/api/Image/series-cover?seriesId=7',
      path: 'file://covers/server-1/7.img.partial',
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
        vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
          code: 'OS-PLUG-FLTR-0010',
          data: { httpStatus: 302, headers: { Location: location } },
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

      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(redirects.length);
      for (const [options] of vi.mocked(AppPrivateTransfer.downloadFile).mock.calls) {
        expect(options.path).toBe('file://covers/server-1/7.img.partial');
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
      vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce(rawError);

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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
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

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledOnce();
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

    expect(Filesystem.getUri).toHaveBeenLastCalledWith({
      path: 'covers/server-1/7.img',
      directory: 'DATA',
    });
    expect(Filesystem.rename).toHaveBeenCalledExactlyOnceWith({
      from: 'covers/server-1/7.img.partial',
      to: 'covers/server-1/7.img',
      directory: 'DATA',
    });
  });

  it('blocks native EPUB and cover transfers when the transport or WebView is offline', async () => {
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'books' || path === 'covers/server-1' || path === 'covers/server-1/7.img') {
        throw new Error('missing');
      }
      return {
        type: 'file',
        size: native.body.length,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Network.getStatus).mockResolvedValueOnce({
      connected: false,
      connectionType: 'none',
    });
    await expect(
      downloadEpub('https://books.example.com/book.epub', 'secret', 'book-1', undefined),
    ).rejects.toEqual(new EpubTransferError(undefined, true, true));
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();

    const deniedBeforeTransfer = vi.fn(async () => false);
    await expect(
      downloadEpub(
        'https://books.example.com/book.epub',
        'secret',
        'book-1',
        undefined,
        'https://books.example.com',
        deniedBeforeTransfer,
      ),
    ).rejects.toMatchObject({
      connectionFailed: true,
      transportDenied: true,
    });
    expect(deniedBeforeTransfer).toHaveBeenCalledOnce();
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();

    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'wifi',
    });
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async () => {
      native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      return { path: 'file://books/lan-book.epub.partial' };
    });
    await expect(
      downloadEpub('https://books.example.com/book.epub', 'secret', 'lan-book'),
    ).resolves.toMatchObject({ relativePath: 'books/lan-book.epub' });
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
    vi.mocked(AppPrivateTransfer.downloadFile).mockClear();

    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: false });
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
    ).rejects.toEqual(new CoverTransferError(undefined, true, true));
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();

    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: true });
    vi.mocked(Network.getStatus)
      .mockResolvedValueOnce({ connected: true, connectionType: 'wifi' })
      .mockResolvedValueOnce({ connected: true, connectionType: 'wifi' })
      .mockResolvedValueOnce({ connected: false, connectionType: 'none' });
    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: 302, headers: { Location: 'https://books.example.com/cover-v2' } },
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
    ).rejects.toEqual(new CoverTransferError(undefined, true, true));
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('resolves locally cached covers in under 10 ms while six remote AppPrivateTransfer downloads remain active', async () => {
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

    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(
      async () =>
        await new Promise((resolve) => {
          releases.push(() => resolve({ path: 'file://covers/server-1/active.img.partial' }));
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
      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(6);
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
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(6);

    releases.forEach((release) => release());
    await Promise.all(offscreen);
  });

  it('caps concurrent native AppPrivateTransfer cover downloads at six and settles active writes before clearCoverCache', async () => {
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

    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async () => {
      activeTransfers += 1;
      maximumActiveTransfers = Math.max(maximumActiveTransfers, activeTransfers);
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      activeTransfers -= 1;
      return { path: 'file://covers/server-1/active.img.partial' };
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
      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(6);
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
      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(8);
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
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(8);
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

    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseTransfer = resolve;
      });
      return { path: 'file://covers/server-1/42.img.partial' };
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
      expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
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
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect(native.deleted).toEqual(['covers/server-1/42.img.partial']);

    releaseTransfer?.();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toBe('web://file://covers/server-1/42.img');
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();

    // Online refresh retries HTTP 404 from chapter-cover to volume-cover and deletes --v1.img
    vi.mocked(AppPrivateTransfer.downloadFile)
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 404 },
      })
      .mockImplementationOnce(async () => {
        storedFiles.set('covers/server-1/s1-v1-c1--v2.img.partial', {
          size: 320,
          mtime: 20,
        });
        return { path: 'file://covers/server-1/s1-v1-c1--v2.img.partial' };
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

    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(2);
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
      vi.mocked(AppPrivateTransfer.downloadFile).mockImplementation(async ({ url, path }) => {
        await new Promise<void>((resolve) => {
          transferGates.set(url, resolve);
        });
        const size = url.endsWith('v2') ? 320 : 240;
        const relativePath = path.startsWith('file://') ? path.slice('file://'.length) : path;
        storedFiles.set(relativePath, {
          size,
          mtime: url.endsWith('v2') ? 30 : 20,
        });
        return { path };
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
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async ({ path }) => {
      const relativePath = path.startsWith('file://') ? path.slice('file://'.length) : path;
      storedFiles.set(relativePath, { size: 200, mtime: 20 });
      return { path };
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
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
    expect([...storedFiles.keys()]).toEqual([`${directory}/s3-v1-c1--v1.img`]);
  });

  it('skips beforeTransfer on local cache hits and throws transportDenied CoverTransferError when beforeTransfer denies remote cover transfers', async () => {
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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();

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
    expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
  });
});

describe('Android manifest and storage permission bounds', () => {
  it('omits @capacitor/file-transfer and preserves SDK 24-36 and unexported cache FileProvider bounds', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(packageJson.dependencies).not.toHaveProperty('@capacitor/file-transfer');
    expect(packageJson.devDependencies).not.toHaveProperty('@capacitor/file-transfer');

    const variablesGradle = readFileSync('android/variables.gradle', 'utf8');
    expect(variablesGradle).toMatch(/\bminSdkVersion\s*=\s*24\b/);
    expect(variablesGradle).toMatch(/\btargetSdkVersion\s*=\s*36\b/);

    const filePathsXml = readFileSync('android/app/src/main/res/xml/file_paths.xml', 'utf8');
    expect(filePathsXml).toContain('<cache-path name="shared_cache" path="shared/" />');
    expect(filePathsXml).not.toMatch(
      /external-path|external-files-path|external-cache-path|root-path/,
    );

    const sourceManifest = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');
    expect(extractManifestPermissions(sourceManifest)).toEqual(['android.permission.INTERNET']);
    expect(sourceManifest).toContain('android:name="androidx.core.content.FileProvider"');
    expect(sourceManifest).toContain('android:exported="false"');
  });

  it('enforces that merged Android manifests declare only INTERNET and ACCESS_NETWORK_STATE', () => {
    const validMergedManifest = `<?xml version="1.0" encoding="utf-8"?>
      <manifest xmlns:android="http://schemas.android.com/apk/res/android"
          package="app.turnleaf.reader">
        <uses-permission android:name="android.permission.INTERNET" />
        <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
        <uses-permission android:name="app.turnleaf.reader.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION" />
      </manifest>`;
    expect(assertMergedManifestPermissions(validMergedManifest)).toEqual(
      ALLOWED_ANDROID_PERMISSIONS,
    );

    const legacyStorageManifest = `<?xml version="1.0" encoding="utf-8"?>
      <manifest xmlns:android="http://schemas.android.com/apk/res/android"
          package="app.turnleaf.reader">
        <uses-permission android:name="android.permission.INTERNET" />
        <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
        <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="29" />
      </manifest>`;
    expect(() => assertMergedManifestPermissions(legacyStorageManifest)).toThrow(
      /READ_EXTERNAL_STORAGE/,
    );

    const unexpectedPermissionManifest = `<?xml version="1.0" encoding="utf-8"?>
      <manifest xmlns:android="http://schemas.android.com/apk/res/android"
          package="app.turnleaf.reader">
        <uses-permission android:name="android.permission.INTERNET" />
        <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
        <uses-permission android:name="android.permission.USE_BIOMETRIC" />
      </manifest>`;
    expect(() => assertMergedManifestPermissions(unexpectedPermissionManifest)).toThrow(
      /USE_BIOMETRIC/,
    );

    for (const variant of ['debug', 'release'] as const) {
      const path = mergedManifestPath(variant);
      if (existsSync(path)) {
        expect(assertMergedManifestPermissions(readFileSync(path, 'utf8'), variant)).toEqual(
          ALLOWED_ANDROID_PERMISSIONS,
        );
      }
    }
  });
});

describe('Android private transfer boundary and manifest permissions', () => {
  beforeEach(() => {
    native.platform = 'android';
  });

  it('routes Android EPUB downloads, retries, same-origin redirects, and progress through AppPrivateTransfer without FileTransfer', async () => {
    vi.useFakeTimers();
    let progressHandler: ((event: PrivateTransferProgressStatus) => void) | undefined;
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
      transferId: expect.stringMatching(/^transfer-\d+$/),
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

    expect(native.privateDownloadFile).toHaveBeenLastCalledWith({
      url: 'https://books.example.com/api/Image/series-cover?seriesId=12',
      path: 'file://covers/server-android/12.img.partial',
      headers: { 'x-api-key': 'secret' },
      disableRedirects: true,
      connectTimeout: 5_000,
      readTimeout: 5_000,
      serverOrigin: 'https://books.example.com',
      transferId: expect.stringMatching(/^transfer-\d+$/),
    });
  });

  it('keeps AndroidManifest.xml Internet-only and registers permissionless AppPrivateTransferPlugin and NoteExportPlugin across Android and iOS', () => {
    const manifest = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');
    expect(extractManifestPermissions(manifest)).toEqual(['android.permission.INTERNET']);

    const pluginSource = readFileSync(
      'android/app/src/main/java/app/turnleaf/reader/AppPrivateTransferPlugin.java',
      'utf8',
    );
    expect(pluginSource).toContain('@CapacitorPlugin(name = "AppPrivateTransfer")');
    expect(pluginSource).not.toContain('@Permission');

    const noteExportSource = readFileSync(
      'android/app/src/main/java/app/turnleaf/reader/NoteExportPlugin.java',
      'utf8',
    );
    expect(noteExportSource).toContain('@CapacitorPlugin(name = "NoteExport")');
    expect(noteExportSource).not.toContain('@Permission');
    expect(noteExportSource).toContain('Intent.ACTION_CREATE_DOCUMENT');

    const mainActivity = readFileSync(
      'android/app/src/main/java/app/turnleaf/reader/MainActivity.java',
      'utf8',
    );
    expect(mainActivity).toContain('registerPlugin(AppPrivateTransferPlugin.class);');
    expect(mainActivity).toContain('registerPlugin(NoteExportPlugin.class);');

    const iosBridge = readFileSync('ios/App/App/TurnleafBridgeViewController.swift', 'utf8');
    expect(iosBridge).toContain('TurnleafAppPrivateTransferPlugin()');
    expect(iosBridge).toContain('TurnleafNoteExportPlugin()');

    const iosPackageSwift = readFileSync('ios/App/CapApp-SPM/Package.swift', 'utf8');
    expect(iosPackageSwift).not.toContain('capacitor-file-transfer');
    expect(iosPackageSwift).not.toContain('CapacitorFileTransfer');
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
    vi.mocked(AppPrivateTransfer.downloadFile).mockRejectedValueOnce({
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
    expect(AppPrivateTransfer.downloadFile).toHaveBeenCalledTimes(1);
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
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async () => {
      native.body = sampleEpub;
      return { path: 'file://downloaded' };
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
    });

    native.body = sampleEpub;
    const verified = await verifyDownloadedEpub('books/spine-check.epub');
    expect(verified).toMatchObject({
      relativePath: 'books/spine-check.epub',
      size: sampleEpub.byteLength,
      spineCount: 2,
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
});
