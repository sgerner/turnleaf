// @vitest-environment node

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PNG_COVER = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  ),
);
const REDIRECT_HTML_162 = new TextEncoder().encode(
  '<!doctype html>\n' +
    '<html><head><title>302 Found</title></head>' +
    '<body><center><h1>302 Found</h1></center>' +
    '<hr><center>kavita-reverse-proxy/1.0.0</center></body></html>\n',
);

const native = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios',
  body: new Uint8Array(),
  deleted: [] as string[],
  renamed: false,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => native.platform,
    convertFileSrc: (value: string) => `web://${value}`,
  },
  registerPlugin: vi.fn(() => ({
    downloadFile: vi.fn(),
    addListener: vi.fn(),
  })),
}));

vi.mock('@capacitor/file-transfer', () => ({
  FileTransfer: {
    downloadFile: vi.fn(),
    addListener: vi.fn(),
  },
}));

vi.mock('../native/turnleaf-transfer', () => ({
  TurnleafTransfer: {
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
import { KavitaError } from '../kavita/redirects';
import { TurnleafTransfer } from '../native/turnleaf-transfer';
import {
  bookDownloadPath,
  cacheCover,
  clearDownloadedBooks,
  deleteDownloadedEpub,
  downloadEpub,
  hasRasterCoverSignature,
  listDownloadedEpubs,
  verifyDownloadedEpub,
} from './native-download';

function encoded(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

beforeEach(() => {
  clearDiagnostics();
  native.platform = 'android';
  native.body = new TextEncoder().encode(`<html>${'server error '.repeat(20)}</html>`);
  native.deleted = [];
  native.renamed = false;
  vi.mocked(TurnleafTransfer.downloadFile)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(TurnleafTransfer.addListener)
    .mockReset()
    .mockResolvedValue({ remove: vi.fn(async () => {}) });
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
    vi.mocked(TurnleafTransfer.downloadFile)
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

    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(2);
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
    expect(native.renamed).toBe(true);
    const log = exportDiagnostics({ appVersion: 'test', platform: 'android' });
    expect(log).toContain('endpoint=/api/Download/chapter');
    expect(log).toContain('detail=download-retry');
    if (error.data) expect(log).toContain('status=503');
    expect(log).not.toMatch(/private|secret|server-book/);
  });

  it('keeps @capacitor/file-transfer on iOS while routing Android to TurnleafTransfer', async () => {
    native.platform = 'ios';
    const removeListener = vi.fn(async () => {});
    vi.mocked(FileTransfer.addListener).mockResolvedValueOnce({ remove: removeListener });
    vi.mocked(FileTransfer.downloadFile).mockImplementationOnce(async () => {
      native.body = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
      return {};
    });

    await expect(
      downloadEpub(
        'https://books.example.com/download',
        'secret',
        'ios-book',
        () => {},
        'https://books.example.com',
      ),
    ).resolves.toMatchObject({ relativePath: 'books/ios-book.epub' });

    expect(FileTransfer.downloadFile).toHaveBeenCalledOnce();
    expect(FileTransfer.addListener).toHaveBeenCalledOnce();
    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
    expect(TurnleafTransfer.addListener).not.toHaveBeenCalled();
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it.each([
    { status: 403, attempts: 1 },
    { status: 503, attempts: 2 },
  ])('stops after $attempts attempt(s) on HTTP $status', async ({ status, attempts }) => {
    vi.useFakeTimers();
    vi.mocked(TurnleafTransfer.downloadFile).mockRejectedValue({
      code: 'OS-PLUG-FLTR-0010',
      data: { httpStatus: status },
    });
    const result = expect(
      downloadEpub('https://books.example.com/download', 'secret', 'server-book'),
    ).rejects.toMatchObject({ status });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(attempts);
    expect(native.deleted).toHaveLength(attempts);
    expect(native.renamed).toBe(false);
  });

  it('removes an HTML/error body from the partial path before rename', async () => {
    await expect(
      downloadEpub('https://books.example.com/download', 'secret', 'server-book'),
    ).rejects.toThrow(/EPUB|ZIP|container/i);

    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/server-book.epub.partial');
    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(1);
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

  it('disables automatic redirects, follows up to five same-origin 3xx hops across 301/302/303/307/308, and tracks active hop progress', async () => {
    expect(REDIRECT_HTML_162.byteLength).toBe(162);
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
    vi.mocked(TurnleafTransfer.addListener).mockImplementationOnce(async (_event, callback) => {
      progressHandler = callback;
      return { remove: removeListener };
    });

    const hops: Array<{ status: number; location: string; body?: string }> = [
      { status: 301, location: '/kavita/download/step-1' },
      {
        status: 302,
        location: '/kavita/download/step-2',
        body: new TextDecoder().decode(REDIRECT_HTML_162),
      },
      { status: 303, location: 'https://books.example.com/kavita/download/step-3' },
      {
        status: 307,
        location: '/kavita/download/step-4',
        body: new TextDecoder().decode(REDIRECT_HTML_162),
      },
      { status: 308, location: '/kavita/download/final?chapterId=42' },
    ];
    for (const hop of hops) {
      vi.mocked(TurnleafTransfer.downloadFile).mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: {
          httpStatus: hop.status,
          headers: { Location: hop.location },
          ...(hop.body ? { body: hop.body } : {}),
        },
      });
    }
    vi.mocked(TurnleafTransfer.downloadFile).mockImplementationOnce(async ({ url }) => {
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

    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(6);
    for (const [options] of vi.mocked(TurnleafTransfer.downloadFile).mock.calls) {
      expect(options).toMatchObject({
        disableRedirects: true,
        headers: { 'x-api-key': 'secret' },
      });
    }
    expect(vi.mocked(TurnleafTransfer.downloadFile).mock.calls[5]?.[0].url).toBe(
      'https://books.example.com/kavita/download/final?chapterId=42',
    );
    expect(progressUpdates).toEqual([64]);
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it('rejects more than five same-origin redirect hops during EPUB download', async () => {
    for (let step = 1; step <= 6; step += 1) {
      vi.mocked(TurnleafTransfer.downloadFile).mockRejectedValueOnce({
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

    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(6);
    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('books/server-book.epub.partial');
  });

  it.each([
    {
      label: 'redirect loop',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 307,
      redirects: ['/download/hop', '/download'],
      expectedMessage: 'redirected in a loop',
    },
    {
      label: 'cross-origin redirect',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 302,
      redirects: ['https://attacker.example/download'],
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'HTTP-to-HTTPS upgrade redirect',
      initialUrl: 'http://books.example.com/download',
      serverOrigin: 'http://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 301,
      redirects: ['https://books.example.com/download'],
      expectedMessage: 'redirected from HTTP to HTTPS',
    },
    {
      label: 'HTTPS-to-HTTP downgrade',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 307,
      redirects: ['http://books.example.com/download'],
      expectedMessage: 'redirected from HTTPS to insecure HTTP',
    },
    {
      label: 'HTTP 304 Not Modified response',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0009',
      status: 304,
      redirects: [''],
      expectedMessage: 'redirect type Turnleaf cannot follow',
    },
    {
      label: 'embedded credentials in redirect',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 307,
      redirects: ['https://reader:secret@books.example.com/download'],
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'sensitive query parameter in redirect',
      initialUrl: 'https://books.example.com/download',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 307,
      redirects: ['/download?apiKey=leaked'],
      expectedMessage: 'redirected to a different server',
    },
  ])(
    'rejects $label in EPUB transfer with KavitaError before sending credentials to an unsafe target',
    async ({ initialUrl, serverOrigin, code, status, redirects, expectedMessage }) => {
      for (const location of redirects) {
        vi.mocked(TurnleafTransfer.downloadFile).mockRejectedValueOnce({
          code,
          data: {
            httpStatus: status,
            headers: location ? { Location: location } : {},
          },
        });
      }

      const rejection = downloadEpub(initialUrl, 'secret', 'server-book', undefined, serverOrigin);
      await expect(rejection).rejects.toBeInstanceOf(KavitaError);
      await expect(rejection).rejects.toMatchObject({
        kind: 'server',
        status,
        message: expect.stringContaining(expectedMessage),
      });

      expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(redirects.length);
      for (const [options] of vi.mocked(TurnleafTransfer.downloadFile).mock.calls) {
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

    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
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
  it('verifies raster image signatures for PNG, JPEG, WebP, GIF, AVIF, and HEIF while rejecting non-raster headers', () => {
    expect(hasRasterCoverSignature(PNG_COVER.subarray(0, 16))).toBe(true);
    expect(
      hasRasterCoverSignature(
        Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
      ),
    ).toBe(true);
    expect(hasRasterCoverSignature(new TextEncoder().encode('RIFF\x24\x00\x00\x00WEBPVP8 '))).toBe(
      true,
    );
    expect(hasRasterCoverSignature(new TextEncoder().encode('GIF87a\x01\x00\x01\x00'))).toBe(true);
    expect(hasRasterCoverSignature(new TextEncoder().encode('GIF89a\x01\x00\x01\x00'))).toBe(true);
    expect(
      hasRasterCoverSignature(
        Uint8Array.from([
          0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00,
          0x00,
        ]),
      ),
    ).toBe(true);
    expect(
      hasRasterCoverSignature(
        Uint8Array.from([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00,
          0x00,
        ]),
      ),
    ).toBe(true);
    expect(
      hasRasterCoverSignature(
        Uint8Array.from([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00,
          0x00,
        ]),
      ),
    ).toBe(true);

    // Reject HTML, SVG, JSON, EPUB/ZIP, and MP4 ftyp boxes
    expect(hasRasterCoverSignature(REDIRECT_HTML_162.subarray(0, 16))).toBe(false);
    expect(hasRasterCoverSignature(new TextEncoder().encode('<svg xmlns="http'))).toBe(false);
    expect(hasRasterCoverSignature(new TextEncoder().encode('{"error":"302"} '))).toBe(false);
    expect(
      hasRasterCoverSignature(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])),
    ).toBe(false);
    expect(
      hasRasterCoverSignature(
        Uint8Array.from([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00,
          0x00,
        ]),
      ),
    ).toBe(false);
  });

  it('serves a cached cover with a valid raster header without checking or creating parent directories', async () => {
    native.body = PNG_COVER;

    await expect(cacheCover('https://books.example.com/cover', 'secret', 7)).resolves.toBe(
      'web://file://covers/default/7.img',
    );

    expect(Filesystem.stat).toHaveBeenCalledExactlyOnceWith({
      path: 'covers/default/7.img',
      directory: 'DATA',
    });
    expect(Filesystem.readFile).toHaveBeenCalledExactlyOnceWith({
      path: 'covers/default/7.img',
      directory: 'DATA',
      offset: 0,
      length: 16,
    });
    expect(Filesystem.mkdir).not.toHaveBeenCalled();
    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('skips lazy allowDownload predicates when serving a cached cover', async () => {
    native.body = PNG_COVER;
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
    expect(Filesystem.readFile).toHaveBeenCalledExactlyOnceWith({
      path: 'covers/server-1/7.img',
      directory: 'DATA',
      offset: 0,
      length: 16,
    });
    expect(allowDownload).not.toHaveBeenCalled();
    expect(Filesystem.mkdir).not.toHaveBeenCalled();
    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it.each(['missing', 'empty', 'poisoned'] as const)(
    'evaluates lazy allowDownload on %s cover misses and downloads when online',
    async (missKind) => {
      let downloaded = false;
      const callOrder: string[] = [];
      native.body = missKind === 'poisoned' ? REDIRECT_HTML_162 : PNG_COVER;
      vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
        callOrder.push(`stat:${path}`);
        if (path === 'covers/server-1') throw new Error('missing directory');
        if (path === 'covers/server-1/7.img' && !downloaded) {
          if (missKind === 'missing') throw new Error('uncached');
          return {
            type: 'file',
            size: missKind === 'empty' ? 0 : REDIRECT_HTML_162.byteLength,
            name: path,
            mtime: 0,
            uri: `file://${path}`,
          };
        }
        return {
          type: 'file',
          size: PNG_COVER.byteLength,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      });
      const allowDownload = vi.fn(async () => {
        callOrder.push('allowDownload');
        return true;
      });
      vi.mocked(TurnleafTransfer.downloadFile).mockImplementationOnce(async () => {
        callOrder.push('downloadFile');
        native.body = PNG_COVER;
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
      expect(TurnleafTransfer.downloadFile).toHaveBeenCalledOnce();
      expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
      expect(native.renamed).toBe(true);
      expect(callOrder[0]).toBe('stat:covers/server-1/7.img');
      expect(callOrder.indexOf('allowDownload')).toBeGreaterThan(0);
      expect(callOrder.indexOf('allowDownload')).toBeLessThan(callOrder.indexOf('downloadFile'));
    },
  );

  it('preserves a cached cover when a transient header read fails and lazy allowDownload resolves false', async () => {
    const readFailure = new Error('transient storage read failure');
    vi.mocked(Filesystem.readFile).mockRejectedValueOnce(readFailure);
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
    ).rejects.toBe(readFailure);

    expect(allowDownload).toHaveBeenCalledOnce();
    expect(Filesystem.deleteFile).not.toHaveBeenCalled();
    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
  });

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
      expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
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
      expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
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
    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();
    expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
  });

  it('follows one to five validated same-origin 3xx cover redirects with 162-byte HTML bodies', async () => {
    native.body = PNG_COVER;
    let downloaded = false;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') throw new Error('missing directory');
      if (path === 'covers/server-1/7.img' && !downloaded) throw new Error('uncached');
      return {
        type: 'file',
        size: PNG_COVER.byteLength,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    const coverHops = [
      { status: 301, location: '/kavita/cover/step-1' },
      { status: 302, location: '/kavita/cover/step-2' },
      { status: 303, location: '/kavita/cover/step-3' },
      { status: 307, location: '/kavita/cover/step-4' },
      { status: 308, location: '/kavita/api/Image/series-cover?seriesId=7' },
    ];
    for (const hop of coverHops) {
      vi.mocked(TurnleafTransfer.downloadFile).mockRejectedValueOnce({
        code: 'OS-PLUG-FLTR-0010',
        data: {
          httpStatus: hop.status,
          headers: { Location: hop.location },
          body: new TextDecoder().decode(REDIRECT_HTML_162),
        },
      });
    }
    vi.mocked(TurnleafTransfer.downloadFile).mockImplementationOnce(async () => {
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

    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(6);
    expect(vi.mocked(TurnleafTransfer.downloadFile).mock.calls[0]?.[0]).toMatchObject({
      url: 'https://books.example.com/api/Image/series-cover?seriesId=7',
      disableRedirects: true,
      headers: { 'x-api-key': 'secret' },
    });
    expect(vi.mocked(TurnleafTransfer.downloadFile).mock.calls[5]?.[0]).toMatchObject({
      url: 'https://books.example.com/kavita/api/Image/series-cover?seriesId=7',
      disableRedirects: true,
      headers: { 'x-api-key': 'secret' },
    });
    expect(native.renamed).toBe(true);
  });

  it('rejects a 162-byte HTML redirect or proxy error body before saving a cover file', async () => {
    native.body = REDIRECT_HTML_162;
    expect(native.body.byteLength).toBe(162);
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
        throw new Error('uncached');
      }
      return {
        type: 'file',
        size: native.body.byteLength,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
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
    ).rejects.toThrow('supported cover image');

    expect(native.renamed).toBe(false);
    expect(native.deleted).toContain('covers/server-1/7.img.partial');
  });

  it('discards a previously poisoned 162-byte HTML .img file offline and replaces it when online', async () => {
    const files = new Map<string, Uint8Array>([['covers/server-1/7.img', REDIRECT_HTML_162]]);

    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1') {
        return { type: 'directory', size: 0, name: path, mtime: 0, uri: `file://${path}` };
      }
      const bytes = files.get(path);
      if (!bytes) throw Object.assign(new Error('missing'), { code: 'OS-PLUG-FILE-0008' });
      return {
        type: 'file',
        size: bytes.byteLength,
        name: path,
        mtime: 0,
        uri: `file://${path}`,
      };
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ path, offset = 0, length = -1 }) => {
      const bytes = files.get(path);
      if (!bytes) throw Object.assign(new Error('missing'), { code: 'OS-PLUG-FILE-0008' });
      return {
        data: encoded(bytes.slice(offset, length > 0 ? offset + length : undefined)),
      };
    });
    vi.mocked(Filesystem.deleteFile).mockImplementation(async ({ path }) => {
      native.deleted.push(path);
      files.delete(path);
    });
    vi.mocked(Filesystem.rename).mockImplementation(async ({ from, to }) => {
      const bytes = files.get(from);
      if (bytes) {
        files.set(to, bytes);
        files.delete(from);
      }
      native.renamed = true;
    });

    // Offline: removes poisoned HTML file and refuses to serve it
    await expect(
      cacheCover(
        'https://books.example.com/api/Image/series-cover?seriesId=7',
        'secret',
        7,
        undefined,
        'server-1',
        false,
        'https://books.example.com',
      ),
    ).rejects.toThrow('Offline');
    expect(native.deleted).toContain('covers/server-1/7.img');
    expect(TurnleafTransfer.downloadFile).not.toHaveBeenCalled();

    // Seed poisoned .img again and recover online with a real PNG
    files.set('covers/server-1/7.img', REDIRECT_HTML_162);
    native.deleted = [];
    vi.mocked(TurnleafTransfer.downloadFile).mockImplementationOnce(async () => {
      files.set('covers/server-1/7.img.partial', PNG_COVER);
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

    expect(native.deleted).toContain('covers/server-1/7.img');
    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledOnce();
    expect(native.renamed).toBe(true);
    expect(files.get('covers/server-1/7.img')).toEqual(PNG_COVER);
  });

  it.each([
    {
      label: 'loop',
      initialUrl: 'https://books.example.com/cover',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 302,
      redirects: ['/cover/next', '/cover'],
      expectedMessage: 'redirected in a loop',
    },
    {
      label: 'cross-origin',
      initialUrl: 'https://books.example.com/cover',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 302,
      redirects: ['https://cdn.other.example/cover.png'],
      expectedMessage: 'redirected to a different server',
    },
    {
      label: 'HTTP-to-HTTPS upgrade',
      initialUrl: 'http://books.example.com/cover',
      serverOrigin: 'http://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 301,
      redirects: ['https://books.example.com/cover'],
      expectedMessage: 'redirected from HTTP to HTTPS',
    },
    {
      label: 'HTTPS downgrade',
      initialUrl: 'https://books.example.com/cover',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0010',
      status: 302,
      redirects: ['http://books.example.com/cover'],
      expectedMessage: 'redirected from HTTPS to insecure HTTP',
    },
    {
      label: 'HTTP 304 Not Modified',
      initialUrl: 'https://books.example.com/cover',
      serverOrigin: 'https://books.example.com',
      code: 'OS-PLUG-FLTR-0009',
      status: 304,
      redirects: [''],
      expectedMessage: 'redirect type Turnleaf cannot follow',
    },
  ])(
    'rejects $label cover redirects without leaking x-api-key and cleans up partial cover files',
    async ({ initialUrl, serverOrigin, code, status, redirects, expectedMessage }) => {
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
        vi.mocked(TurnleafTransfer.downloadFile).mockRejectedValueOnce({
          code,
          data: {
            httpStatus: status,
            headers: location ? { location } : {},
            body: new TextDecoder().decode(REDIRECT_HTML_162),
          },
        });
      }

      const rejection = cacheCover(
        initialUrl,
        'secret',
        7,
        undefined,
        'server-1',
        true,
        serverOrigin,
      );
      await expect(rejection).rejects.toBeInstanceOf(KavitaError);
      await expect(rejection).rejects.toMatchObject({
        kind: 'server',
        status,
        message: expect.stringContaining(expectedMessage),
      });

      expect(TurnleafTransfer.downloadFile).toHaveBeenCalledTimes(redirects.length);
      for (const [options] of vi.mocked(TurnleafTransfer.downloadFile).mock.calls) {
        expect(options.disableRedirects).toBe(true);
        expect(new URL(options.url).origin).toBe(serverOrigin);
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

    expect(TurnleafTransfer.downloadFile).toHaveBeenCalledOnce();
    expect(native.renamed).toBe(false);
    expect(native.deleted).toEqual([
      'covers/server-1/7.img.partial',
      'covers/server-1/7.img.partial',
    ]);
  });

  it('resolves the final cover URI via getUri after staging a cache miss', async () => {
    native.body = PNG_COVER;
    vi.mocked(Filesystem.stat).mockImplementation(async ({ path }) => {
      if (path === 'covers/server-1' || path === 'covers/server-1/7.img') {
        throw new Error('missing');
      }
      return {
        type: 'file',
        size: PNG_COVER.byteLength,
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

  it('keeps a single permissionless Android streaming plugin alongside independent SAF note export', async () => {
    const { readFileSync, existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');

    const manifest = readFileSync(
      resolve(process.cwd(), 'android/app/src/main/AndroidManifest.xml'),
      'utf8',
    );
    expect(manifest).toContain('android.permission.INTERNET');
    expect(manifest).not.toContain('READ_EXTERNAL_STORAGE');
    expect(manifest).not.toContain('WRITE_EXTERNAL_STORAGE');
    expect(manifest).not.toContain('MANAGE_EXTERNAL_STORAGE');

    const mainActivity = readFileSync(
      resolve(process.cwd(), 'android/app/src/main/java/app/turnleaf/reader/MainActivity.java'),
      'utf8',
    );
    expect(mainActivity).toContain('registerPlugin(TurnleafTransferPlugin.class);');
    expect(mainActivity).toContain('registerPlugin(NoteExportPlugin.class);');
    expect(mainActivity).not.toContain('AppPrivateTransferPlugin');
    expect(
      existsSync(
        resolve(
          process.cwd(),
          'android/app/src/main/java/app/turnleaf/reader/AppPrivateTransferPlugin.java',
        ),
      ),
    ).toBe(false);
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
