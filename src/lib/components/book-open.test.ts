// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as ThemesModule from '../themes/themes';
import {
  getBooks,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
  type StoredReadingState,
} from '../database/database';
import type { DownloadedBookFile } from '../downloads/native-download';
import type { KavitaProgress } from '../kavita/types';
import { prepareBookOpen, type OpenProgressCheckResult } from './book-open';

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
const appStateListeners = new Set<(state: { isActive: boolean }) => void>();
let networkConnected = true;

const {
  downloadEpubMock,
  verifyDownloadedEpubMock,
  deleteDownloadedEpubMock,
  markDownloadedOverride,
  openedBookUrls,
  openSessionMock,
  destroySessionMock,
} = vi.hoisted(() => ({
  downloadEpubMock:
    vi.fn<
      (
        downloadUrl: string,
        apiKey: string,
        bookId: string,
        onProgress?: (percent: number) => void,
        serverOrigin?: string,
      ) => Promise<DownloadedBookFile>
    >(),
  verifyDownloadedEpubMock: vi.fn<(path: string) => Promise<DownloadedBookFile | null>>(),
  deleteDownloadedEpubMock: vi.fn<(path: string) => Promise<void>>(),
  markDownloadedOverride: {
    fn: null as
      | ((
          bookId: string,
          path: string,
          size: number,
          baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
        ) => Promise<void>)
      | null,
  },
  openedBookUrls: [] as string[],
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: networkConnected,
      connectionType: networkConnected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (event === 'networkStatusChange') networkListeners.add(listener);
        return {
          remove: async () => {
            networkListeners.delete(listener);
          },
        };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') appStateListeners.add(listener);
      return {
        remove: async () => {
          appStateListeners.delete(listener);
        },
      };
    }),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    markDownloaded: async (
      bookId: string,
      path: string,
      size: number,
      baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
    ) => {
      if (markDownloadedOverride.fn) {
        return markDownloadedOverride.fn(bookId, path, size, baseline);
      }
      return actual.markDownloaded(bookId, path, size, baseline);
    },
  };
});

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    constructor(
      readonly status: number | undefined,
      readonly connectionFailed: boolean,
    ) {
      super('The EPUB transfer failed.');
    }
  },
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: (path: string) => deleteDownloadedEpubMock(path),
  downloadEpub: (
    downloadUrl: string,
    apiKey: string,
    bookId: string,
    onProgress?: (percent: number) => void,
    serverOrigin?: string,
  ) => downloadEpubMock(downloadUrl, apiKey, bookId, onProgress, serverOrigin),
  verifyDownloadedEpub: (path: string) => verifyDownloadedEpubMock(path),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../reader/session', () => ({
  resolveReaderKeyboardAction: vi.fn(() => null),
  ReaderSession: class MockReaderSession {
    constructor(bookUrl: string) {
      openedBookUrls.push(bookUrl);
    }

    open = openSessionMock;
    tableOfContents = () => [];
    getVisiblePassages = () => [];
    clearTextSelection = vi.fn();
    updateHighlights = vi.fn();
    destroy = destroySessionMock;
  },
}));

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

const undownloadedBook: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'The Left Hand of Darkness',
  author: 'Ursula K. Le Guin',
  series: 'Hainish Cycle',
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

const downloadedFileFixture: DownloadedBookFile = {
  relativePath: 'books/server-1-1-10.epub',
  nativeUri: 'file:///data/user/0/app.turnleaf.reader/files/books/server-1-1-10.epub',
  webViewUrl: 'https://localhost/_capacitor_file_/books/server-1-1-10.epub',
  size: 4096,
};

const localStateFixture: StoredReadingState = {
  cfi: 'epubcfi(/6/4!/4/2)',
  xpath: '//body/p[2]',
  percentage: 0.25,
  localUpdatedAt: '2026-09-02T00:00:00.000Z',
  syncedLocalUpdatedAt: '2026-09-02T00:00:00.000Z',
  serverUpdatedAt: '2026-09-02T00:00:00.000Z',
  pendingSync: false,
  syncRevision: 1,
};

const remoteProgressFixture: KavitaProgress = {
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  pageNum: 40,
  bookScrollId: '//body/p[40]',
  lastModifiedUtc: '2026-09-03T00:00:00.000Z',
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seriesListItem(book: BookRecord = undownloadedBook, pagesRead = 0) {
  return {
    id: book.seriesId,
    libraryId: book.libraryId,
    name: book.title,
    format: 3,
    pages: book.pages,
    pagesRead,
  };
}

function seriesDetailPayload(book: BookRecord = undownloadedBook, pagesRead = 0) {
  return {
    volumes: [
      {
        id: book.volumeId,
        chapters: [
          {
            id: book.chapterId,
            volumeId: book.volumeId,
            title: book.title,
            titleName: book.title,
            pages: book.pages,
            pagesRead,
            format: 3,
            files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
          },
        ],
      },
    ],
  };
}

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await check()).toBe(true);
}

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];

async function mountLibrary() {
  const Library = (await import('./Library.svelte')).default;
  const target = document.createElement('div');
  target.className = 'app-stage';
  document.body.appendChild(target);
  containers.push(target);
  const instance = mount(Library, {
    target,
    props: {
      server,
      apiKey: 'initial-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: vi.fn(),
      onServerDeleted: vi.fn(),
      onChangeServerAddress: vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance };
}

beforeEach(async () => {
  networkConnected = true;
  networkListeners.clear();
  appStateListeners.clear();
  openedBookUrls.length = 0;
  markDownloadedOverride.fn = null;
  downloadEpubMock.mockReset();
  downloadEpubMock.mockResolvedValue(downloadedFileFixture);
  verifyDownloadedEpubMock.mockReset();
  verifyDownloadedEpubMock.mockImplementation(async (path: string) => ({
    ...downloadedFileFixture,
    relativePath: path,
    webViewUrl: `https://localhost/_capacitor_file_/${path}`,
  }));
  deleteDownloadedEpubMock.mockReset();
  deleteDownloadedEpubMock.mockResolvedValue(undefined);
  openSessionMock.mockReset();
  openSessionMock.mockResolvedValue(undefined);
  destroySessionMock.mockReset();

  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  if (!Element.prototype.animate) {
    Element.prototype.animate = () =>
      ({
        cancel: () => {},
        finish: () => {},
        onfinish: null,
        finished: Promise.resolve(),
      }) as unknown as Animation;
  }
  await saveServer(server);
});

afterEach(async () => {
  for (const instance of mountedInstances.splice(0)) {
    await unmount(instance);
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('prepareBookOpen', () => {
  it('runs download and checkOpenProgress concurrently on first open without calling verifyDownloadedEpub', async () => {
    const events: string[] = [];
    const downloadGate = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const progressGate = deferred<OpenProgressCheckResult>();
    const verifySpy = vi.fn();
    const clearSpy = vi.fn();
    let capturedProbe: AbortController | undefined;

    const refreshedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };

    const opening = prepareBookOpen(undownloadedBook, {
      preferFurthest: true,
      downloadBook: async (book) => {
        events.push(`download:${book.id}`);
        return downloadGate.promise;
      },
      verifyDownloadedEpub: verifySpy,
      checkOpenProgress: async (book, force, probe) => {
        events.push(`progress:${book.id}:${String(force)}`);
        capturedProbe = probe;
        return progressGate.promise;
      },
      clearMissingDownload: clearSpy,
    });

    // Both operations start immediately before either promise resolves.
    expect(events).toEqual([
      `progress:${undownloadedBook.id}:true`,
      `download:${undownloadedBook.id}`,
    ]);
    expect(capturedProbe).toBeInstanceOf(AbortController);
    expect(capturedProbe?.signal.aborted).toBe(false);

    downloadGate.resolve({ book: refreshedBook, file: downloadedFileFixture });
    progressGate.resolve({ ok: true, local: localStateFixture, remote: remoteProgressFixture });

    const result = await opening;
    expect(verifySpy).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(capturedProbe?.signal.aborted).toBe(false);
    expect(result).toEqual({
      status: 'ready',
      book: refreshedBook,
      file: downloadedFileFixture,
      local: localStateFixture,
      remote: remoteProgressFixture,
    });
  });

  it('runs verifyDownloadedEpub concurrently with checkOpenProgress when downloadPath exists', async () => {
    const downloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };
    const events: string[] = [];
    const verifyGate = deferred<DownloadedBookFile | null>();
    const progressGate = deferred<OpenProgressCheckResult>();
    const downloadSpy = vi.fn();

    const opening = prepareBookOpen(downloadedBook, {
      downloadBook: downloadSpy,
      verifyDownloadedEpub: async (path) => {
        events.push(`verify:${path}`);
        return verifyGate.promise;
      },
      checkOpenProgress: async (book) => {
        events.push(`progress:${book.id}`);
        return progressGate.promise;
      },
      clearMissingDownload: vi.fn(),
    });

    expect(events).toEqual([
      `progress:${downloadedBook.id}`,
      `verify:${downloadedFileFixture.relativePath}`,
    ]);

    verifyGate.resolve(downloadedFileFixture);
    progressGate.resolve({ ok: true, local: localStateFixture, remote: null });

    const result = await opening;
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'ready',
      book: downloadedBook,
      file: downloadedFileFixture,
      local: localStateFixture,
      remote: null,
    });
  });

  it('clears a missing download and re-downloads once without duplicate validation or a second probe', async () => {
    const staleDownloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/missing.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    const clearedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const redownloadedBook: BookRecord = {
      ...clearedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };

    const verifySpy = vi.fn(async () => null);
    const clearSpy = vi.fn(async () => clearedBook);
    const downloadGate = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const progressGate = deferred<OpenProgressCheckResult>();
    const downloadSpy = vi.fn(() => downloadGate.promise);
    const progressSpy = vi.fn(() => progressGate.promise);

    const opening = prepareBookOpen(staleDownloadedBook, {
      downloadBook: downloadSpy,
      verifyDownloadedEpub: verifySpy,
      checkOpenProgress: progressSpy,
      clearMissingDownload: clearSpy,
    });

    await waitForCondition(() => downloadSpy.mock.calls.length === 1);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(verifySpy).toHaveBeenCalledWith('books/missing.epub');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledWith(clearedBook);
    expect(progressSpy).toHaveBeenCalledTimes(1);

    progressGate.resolve({ ok: true, local: null, remote: remoteProgressFixture });
    downloadGate.resolve({ book: redownloadedBook, file: downloadedFileFixture });

    const result = await opening;
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: 'ready',
      book: redownloadedBook,
      file: downloadedFileFixture,
      local: null,
      remote: remoteProgressFixture,
    });
  });

  it('aborts the scoped progress probe immediately when download fails', async () => {
    const downloadGate = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    let capturedProbe: AbortController | undefined;
    let probeAborted = false;

    const opening = prepareBookOpen(undownloadedBook, {
      downloadBook: () => downloadGate.promise,
      verifyDownloadedEpub: vi.fn(),
      checkOpenProgress: (_book, _force, probe) => {
        capturedProbe = probe;
        return new Promise<OpenProgressCheckResult>((resolve) => {
          probe?.signal.addEventListener(
            'abort',
            () => {
              probeAborted = true;
              resolve({ ok: true, local: null, remote: null });
            },
            { once: true },
          );
        });
      },
      clearMissingDownload: vi.fn(),
    });

    expect(capturedProbe?.signal.aborted).toBe(false);
    downloadGate.resolve(null);

    const result = await opening;
    expect(probeAborted).toBe(true);
    expect(capturedProbe?.signal.aborted).toBe(true);
    expect(result).toEqual({ status: 'download-failed' });
  });

  it('aborts the scoped progress probe when verifyDownloadedEpub rejects', async () => {
    const downloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };
    let capturedProbe: AbortController | undefined;

    const result = await prepareBookOpen(downloadedBook, {
      downloadBook: vi.fn(),
      verifyDownloadedEpub: async () => {
        throw new Error('Filesystem read error');
      },
      checkOpenProgress: (_book, _force, probe) => {
        capturedProbe = probe;
        return new Promise<OpenProgressCheckResult>((resolve) => {
          probe?.signal.addEventListener(
            'abort',
            () => resolve({ ok: true, local: null, remote: null }),
            { once: true },
          );
        });
      },
      clearMissingDownload: vi.fn(),
    });

    expect(capturedProbe?.signal.aborted).toBe(true);
    expect(result).toEqual({ status: 'read-failed' });
  });

  it('cancels without calling downloadBook when remoteAvailable is false initially or after clearing a missing download', async () => {
    const downloadSpy = vi.fn();
    const progressSpy = vi.fn();

    const initialRemoved = await prepareBookOpen(
      { ...undownloadedBook, remoteAvailable: false, hasLocalData: true },
      {
        downloadBook: downloadSpy,
        verifyDownloadedEpub: vi.fn(),
        checkOpenProgress: progressSpy,
        clearMissingDownload: vi.fn(),
      },
    );
    expect(initialRemoved).toEqual({ status: 'cancelled' });
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(progressSpy).not.toHaveBeenCalled();

    let capturedProbe: AbortController | undefined;
    const retainedAfterMissing = await prepareBookOpen(
      {
        ...undownloadedBook,
        downloadPath: 'books/missing-removed.epub',
        downloadStatus: 'available',
        remoteAvailable: false,
        hasLocalData: true,
      },
      {
        downloadBook: downloadSpy,
        verifyDownloadedEpub: async () => null,
        checkOpenProgress: async (_book, _force, probe) => {
          capturedProbe = probe;
          return { ok: true, local: localStateFixture, remote: null };
        },
        clearMissingDownload: async (book) => ({
          ...book,
          downloadPath: null,
          downloadStatus: 'none',
          remoteAvailable: false,
          hasLocalData: true,
        }),
      },
    );
    expect(retainedAfterMissing).toEqual({ status: 'cancelled' });
    expect(capturedProbe?.signal.aborted).toBe(true);
    expect(downloadSpy).not.toHaveBeenCalled();
  });
});

describe('Library first-open download reuse, banner visibility, and probe lifecycle', () => {
  it('runs downloadEpub and get-progress concurrently, hides the open banner while downloading, blocks syncProgress, and opens without verifyDownloadedEpub', async () => {
    const secondBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:11',
      seriesId: 2,
      chapterId: 11,
      title: 'The Dispossessed',
      downloadPath: 'books/server-1-2-11.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    await reconcileBooks(server.id, [undownloadedBook, secondBook]);

    const downloadStarted = deferred<void>();
    const downloadGate = deferred<DownloadedBookFile>();
    const getProgressStarted = deferred<void>();
    const getProgressGate = deferred<Response>();
    let progressUploads = 0;

    downloadEpubMock.mockImplementationOnce(async () => {
      downloadStarted.resolve();
      return downloadGate.promise;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressStarted.resolve();
        init?.signal?.addEventListener(
          'abort',
          () => getProgressGate.reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
        return getProgressGate.promise;
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook), seriesListItem(secondBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? secondBook : undownloadedBook));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);

    // Queue pending progress right before clicking open on the undownloaded book.
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/2)', '//body/p[2]', 0.2, 1);

    const openButtons = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')];
    const firstBookButton = openButtons.find((btn) =>
      btn.getAttribute('aria-label')?.includes(undownloadedBook.title),
    );
    expect(firstBookButton).toBeDefined();
    firstBookButton!.click();
    flushSync();

    // Both native download and remote get-progress start concurrently.
    await Promise.all([downloadStarted.promise, getProgressStarted.promise]);

    // While downloadingBookId is set, the download banner shows and the open banner stays hidden.
    expect(target.textContent).toContain(`Downloading ${undownloadedBook.title}...`);
    expect(target.textContent).not.toContain('Opening downloaded book…');

    // Backgrounding while download + open are in flight must not upload queued progress.
    for (const listener of appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressUploads).toBe(0);

    // Finish the download while get-progress is still waiting -> open banner & Open offline appear.
    downloadGate.resolve(downloadedFileFixture);
    await waitForCondition(() => Boolean(target.textContent?.includes('Opening downloaded book…')));
    const openOfflineButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Open offline',
    );
    expect(openOfflineButton).toBeDefined();

    // Clicking Open offline aborts the probe and opens Reader with the reused webViewUrl.
    openOfflineButton!.click();
    await waitForCondition(() => openedBookUrls.length === 1);

    expect(verifyDownloadedEpubMock).not.toHaveBeenCalled();
    expect(openedBookUrls).toEqual([downloadedFileFixture.webViewUrl]);
  });

  it('preserves DownloadedBookFile in the getBooks recovery branch without calling verifyDownloadedEpub', async () => {
    await reconcileBooks(server.id, [undownloadedBook]);

    const DatabaseActual = await vi.importActual<typeof DatabaseModule>('../database/database');
    markDownloadedOverride.fn = async (bookId, path, size, baseline) => {
      await DatabaseActual.markDownloaded(bookId, path, size, baseline);
      throw new Error('Transient statement completion failure');
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => openedBookUrls.length === 1);

    expect(verifyDownloadedEpubMock).not.toHaveBeenCalled();
    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();
    expect(openedBookUrls).toEqual([downloadedFileFixture.webViewUrl]);
  });

  it('aborts the get-progress probe and preserves downloadFailureBook and diagnostics on download failure', async () => {
    await reconcileBooks(server.id, [undownloadedBook]);
    const { EpubTransferError } = await import('../downloads/native-download');

    const getProgressSignals: AbortSignal[] = [];
    const getProgressStarted = deferred<void>();
    const downloadGate = deferred<DownloadedBookFile>();

    downloadEpubMock.mockImplementationOnce(() => downloadGate.promise);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) getProgressSignals.push(init.signal);
        getProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await getProgressStarted.promise;
    expect(getProgressSignals[0]?.aborted).toBe(false);

    downloadGate.reject(new EpubTransferError(503, false));

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Open Settings to copy diagnostics.')),
    );
    expect(getProgressSignals[0]?.aborted).toBe(true);
    expect(target.textContent).toContain('Kavita returned HTTP 503 during the download.');
    expect(target.textContent).not.toContain('Opening downloaded book…');
    const retryButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Retry download',
    );
    expect(retryButton).toBeDefined();
    expect(retryButton?.disabled).toBe(false);
    expect(openedBookUrls).toEqual([]);
  });

  it('routes busy downloads directly to download(book) without starting a progress probe', async () => {
    const secondBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:11',
      seriesId: 2,
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [undownloadedBook, secondBook]);

    const firstDownloadStarted = deferred<void>();
    const firstDownloadGate = deferred<DownloadedBookFile>();
    let getProgressCalls = 0;

    downloadEpubMock.mockImplementationOnce(async () => {
      firstDownloadStarted.resolve();
      return firstDownloadGate.promise;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook), seriesListItem(secondBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? secondBook : undownloadedBook));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-actions]').length === 2);

    // Start a standalone offline download on the first book via the action menu.
    const actionButtons = [...target.querySelectorAll<HTMLButtonElement>('[data-book-actions]')];
    const firstActions = actionButtons.find((btn) =>
      btn.getAttribute('aria-label')?.includes(undownloadedBook.title),
    );
    firstActions!.click();
    flushSync();

    const offlineDownloadButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Download for offline'),
    );
    expect(offlineDownloadButton).toBeDefined();
    offlineDownloadButton!.click();
    await firstDownloadStarted.promise;

    // Click open on the second undownloaded book while the first download is active.
    const secondOpenButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ].find((btn) => btn.getAttribute('aria-label')?.includes(secondBook.title));
    expect(secondOpenButton).toBeDefined();
    secondOpenButton!.click();
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'A book is already downloading or being cleaned up. Try again when it finishes.',
        ),
      ),
    );
    expect(getProgressCalls).toBe(0);

    firstDownloadGate.resolve(downloadedFileFixture);
    await waitForCondition(async () => Boolean((await getBooks(server.id))[0]?.downloadPath));
  });

  it('re-downloads once without duplicate verifyDownloadedEpub when a saved file is missing', async () => {
    const downloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/stale-missing.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    await reconcileBooks(server.id, [downloadedBook]);

    verifyDownloadedEpubMock.mockResolvedValueOnce(null);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => openedBookUrls.length === 1);

    expect(verifyDownloadedEpubMock).toHaveBeenCalledTimes(1);
    expect(verifyDownloadedEpubMock).toHaveBeenCalledWith('books/stale-missing.epub');
    expect(downloadEpubMock).toHaveBeenCalledTimes(1);
    expect(openedBookUrls).toEqual([downloadedFileFixture.webViewUrl]);
    const saved = await getBooks(server.id);
    expect(saved[0]?.downloadPath).toBe(downloadedFileFixture.relativePath);
  });

  it('settles openProgressProbe cleanly when connectivity drops or the component unmounts', async () => {
    const downloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };
    await reconcileBooks(server.id, [downloadedBook]);

    const getProgressSignals: AbortSignal[] = [];
    const getProgressStarted = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) getProgressSignals.push(init.signal);
        getProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target, instance } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await getProgressStarted.promise;
    expect(getProgressSignals[0]?.aborted).toBe(false);

    // Connectivity drop aborts openProgressProbe and opens the downloaded book offline.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(getProgressSignals[0]?.aborted).toBe(true);
    await waitForCondition(() => openedBookUrls.length === 1);

    // Unmount cleanly without unhandled rejections.
    await unmount(instance);
    mountedInstances.length = 0;
  });

  it('retains local data and shows removedNotesRetained without downloading when a removed-from-server book has no local file', async () => {
    const retainedRemovedWithMissingFile: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/vanished-retained.epub',
      downloadStatus: 'available',
      fileSize: 2048,
      hasLocalData: true,
    };
    await reconcileBooks(server.id, [retainedRemovedWithMissingFile]);
    await saveLocalProgress(
      retainedRemovedWithMissingFile,
      'epubcfi(/6/4!/4/2)',
      '//body/p[2]',
      0.3,
      1,
    );
    // Reconcile an empty server snapshot so the book becomes remoteAvailable: false while retained locally.
    await reconcileBooks(server.id, []);

    verifyDownloadedEpubMock.mockResolvedValueOnce(null);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([]);
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1) Missing local file on a retained removed-from-server book clears downloadPath without downloading.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          `${undownloadedBook.title} is no longer available on Kavita, so its EPUB cannot be downloaded.`,
        ),
      ),
    );
    expect(verifyDownloadedEpubMock).toHaveBeenCalledTimes(1);
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(openedBookUrls).toEqual([]);
    expect(target.textContent).toContain('Unavailable on Kavita · Notes saved');

    // 2) Clicking open again now that downloadPath is null immediately shows removedNotesRetained.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(verifyDownloadedEpubMock).toHaveBeenCalledTimes(1);
    expect(target.textContent).toContain(
      `${undownloadedBook.title} is no longer available on Kavita, so its EPUB cannot be downloaded.`,
    );
  });
});
