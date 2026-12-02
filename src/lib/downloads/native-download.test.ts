// @vitest-environment node

import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  body: new Uint8Array() as Uint8Array<ArrayBufferLike>,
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
    appendFile: vi.fn(),
    readdir: vi.fn(),
    rename: vi.fn(),
    deleteFile: vi.fn(),
    rmdir: vi.fn(),
  },
}));

import { FileTransfer } from '@capacitor/file-transfer';
import { Filesystem } from '@capacitor/filesystem';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { EpubValidationError } from './epub-validation';
import {
  bookDownloadPath,
  cacheBookCover,
  cacheCover,
  clearCoverCache,
  clearDownloadedBooks,
  deleteDownloadedEpub,
  downloadEpub,
  isServerBookDownloadPath,
  isServerBookFileName,
  listDownloadedEpubs,
  resolveCoverCacheKey,
  verifyDownloadedEpub,
} from './native-download';

function encoded(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decoded(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function makeDeflatedArchive(
  entries: Array<{ name: string; data: Uint8Array; crc?: number }>,
): Uint8Array {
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
    crc: entry.crc ?? crc32(entry.data),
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
      native.body = typeof data === 'string' ? decoded(data) : new Uint8Array();
      return { uri: 'file://books/written' };
    });
  vi.mocked(Filesystem.appendFile)
    .mockReset()
    .mockImplementation(async ({ data }) => {
      const appended = typeof data === 'string' ? decoded(data) : new Uint8Array();
      const combined = new Uint8Array(native.body.length + appended.length);
      combined.set(native.body, 0);
      combined.set(appended, native.body.length);
      native.body = combined;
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

    const downloaded = await downloadEpub(
      'https://books.example.com/api/Download/chapter?chapterId=1406',
      'secret',
      'primary-82-1406-2115',
      undefined,
      'https://books.example.com',
      {
        fileName: 'edition-2.epub',
        expectedByteSize: secondaryEpub.length,
        epubIndex: 1,
      },
    );

    expect(downloaded).toMatchObject({
      relativePath: 'books/primary-82-1406-2115.epub',
      size: secondaryEpub.length,
    });
    expect(native.renamed).toBe(true);
    expect(native.body).toEqual(secondaryEpub);
    await expect(verifyDownloadedEpub(downloaded.relativePath)).resolves.toMatchObject({
      relativePath: 'books/primary-82-1406-2115.epub',
      size: secondaryEpub.length,
    });
  });

  it('deletes the temporary partial file and raises EpubValidationError when an outer archive lacks a matching EPUB', async () => {
    native.body = makeDeflatedArchive([
      { name: 'scan/supplement.pdf', data: new TextEncoder().encode('%PDF-1.7 only') },
    ]);

    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=1406',
        'secret',
        'primary-82-1406',
        undefined,
        'https://books.example.com',
        { fileName: 'missing.epub', epubIndex: 0 },
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);

    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/primary-82-1406.epub.partial');
  });

  it('rejects outer archives with a declared zero CRC or ambiguous multi-EPUB metadata and cleans up partial files', async () => {
    const baseEpub = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    const appendTag = (tag: string) => {
      const comment = new TextEncoder().encode(tag);
      const copy = new Uint8Array(baseEpub.length + comment.length);
      copy.set(baseEpub);
      copy[baseEpub.length - 2] = comment.length;
      copy[baseEpub.length - 1] = 0;
      copy.set(comment, baseEpub.length);
      return copy;
    };
    const epubOne = appendTag('ed-1');
    const epubTwo = appendTag('ed-2');

    native.body = makeDeflatedArchive([
      { name: 'edition-1/edition-1.epub', data: epubOne, crc: 0 },
    ]);
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=1406',
        'secret',
        'primary-82-1406-2114',
        undefined,
        'https://books.example.com',
        { fileName: 'edition-1.epub', expectedByteSize: epubOne.length, multiEpub: true },
      ),
    ).rejects.toThrow('The extracted EPUB failed integrity verification.');
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/primary-82-1406-2114.epub.partial');

    native.deleted = [];
    native.body = makeDeflatedArchive([
      { name: 'b/edition.epub', data: epubTwo },
      { name: 'a/edition.epub', data: epubOne },
    ]);
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=1406',
        'secret',
        'primary-82-1406-2114',
        undefined,
        'https://books.example.com',
        {
          fileName: null,
          expectedByteSize: epubOne.length,
          epubIndex: 0,
          multiEpub: true,
        },
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/primary-82-1406-2114.epub.partial');

    const epubLonger = appendTag('ed-2-longer-payload');
    native.deleted = [];
    native.body = makeDeflatedArchive([{ name: 'b/book.epub', data: epubLonger }]);
    await expect(
      downloadEpub(
        'https://books.example.com/api/Download/chapter?chapterId=1406',
        'secret',
        'primary-82-1406-2114',
        undefined,
        'https://books.example.com',
        {
          fileName: 'Book.epub',
          expectedByteSize: epubOne.length,
          epubIndex: 0,
          multiEpub: true,
        },
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/primary-82-1406-2114.epub.partial');

    for (const [bookKey, epubIndex] of [
      ['primary-82-1406-2114', 0],
      ['primary-82-1406-2115', 1],
    ] as const) {
      native.deleted = [];
      native.body = epubOne;
      await expect(
        downloadEpub(
          'https://books.example.com/api/Download/chapter?chapterId=1406',
          'secret',
          bookKey,
          undefined,
          'https://books.example.com',
          {
            fileName: 'Book.epub',
            expectedByteSize: epubOne.length,
            epubIndex,
            multiEpub: true,
          },
        ),
      ).rejects.toBeInstanceOf(EpubValidationError);
      expect(native.renamed).toBe(false);
      expect(native.deleted).toContain(`books/${bookKey}.epub.partial`);
    }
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

  it('caches distinct chapter covers and falls back to series covers on 404 or offline cache hit', async () => {
    const existing = new Set<string>(['covers/default/4.img']);
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (!existing.has(path)) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        type: 'file',
        size: 128,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(FileTransfer.downloadFile)
      .mockImplementationOnce(async ({ path }) => {
        existing.add(path.replace(/^file:\/\//, ''));
        return {};
      })
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 404 },
      })
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: { httpStatus: 401 },
      })
      .mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: {
          httpStatus: 302,
          headers: { Location: 'https://attacker.example/cover.png' },
        },
      });

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=41',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=4',
        apiKey: 'secret',
        chapterId: 41,
        seriesId: 4,
        serverOrigin: 'https://books.example.com',
      }),
    ).resolves.toBe('web://file://covers/default/chapter-41.img');

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=42',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=4',
        apiKey: 'secret',
        chapterId: 42,
        seriesId: 4,
        serverOrigin: 'https://books.example.com',
      }),
    ).resolves.toBe('web://file://covers/default/4.img');

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=43',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=4',
        apiKey: 'secret',
        chapterId: 43,
        seriesId: 4,
        cacheNamespace: 'default',
        allowDownload: false,
        serverOrigin: 'https://books.example.com',
      }),
    ).resolves.toBe('web://file://covers/default/4.img');

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=44',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=4',
        apiKey: 'secret',
        chapterId: 44,
        seriesId: 4,
        serverOrigin: 'https://books.example.com',
      }),
    ).rejects.toMatchObject({ data: { httpStatus: 401 } });

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=45',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=4',
        apiKey: 'secret',
        chapterId: 45,
        seriesId: 4,
        serverOrigin: 'https://books.example.com',
      }),
    ).rejects.toThrow('redirected to a different server');
    expect(FileTransfer.downloadFile).toHaveBeenCalledTimes(4);
  });

  it('re-checks connectivity before starting chapter or fallback series cover transfers', async () => {
    vi.mocked(Filesystem.stat).mockRejectedValue({ code: 'OS-PLUG-FILE-0008' });
    let connected = true;
    vi.mocked(Filesystem.getUri).mockImplementationOnce(async ({ path }) => {
      connected = false;
      return { uri: `file://${path}` };
    });

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=51',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=5',
        apiKey: 'secret',
        chapterId: 51,
        seriesId: 5,
        serverOrigin: 'https://books.example.com',
        canDownload: () => connected,
      }),
    ).rejects.toThrow('Offline');
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();

    connected = true;
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async () => {
      connected = false;
      throw { code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 404 } };
    });

    await expect(
      cacheBookCover({
        chapterCoverUrl: 'https://books.example.com/api/Image/chapter-cover?chapterId=52',
        seriesCoverUrl: 'https://books.example.com/api/Image/series-cover?seriesId=5',
        apiKey: 'secret',
        chapterId: 52,
        seriesId: 5,
        serverOrigin: 'https://books.example.com',
        canDownload: () => connected,
      }),
    ).rejects.toThrow('Offline');
    expect(FileTransfer.downloadFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: 'https://books.example.com/api/Image/chapter-cover?chapterId=52',
      }),
    );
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

  it('aborts before FileTransfer.downloadFile when cancelled during partial cover staging', async () => {
    const controller = new AbortController();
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
    vi.mocked(Filesystem.getUri).mockImplementationOnce(async ({ path }) => {
      controller.abort();
      return { uri: `file://${path}` };
    });

    await expect(
      cacheCover(
        'https://books.example.com/cover',
        'secret',
        7,
        controller.signal,
        'server-1',
        true,
        'https://books.example.com',
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(Filesystem.rename).not.toHaveBeenCalled();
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
