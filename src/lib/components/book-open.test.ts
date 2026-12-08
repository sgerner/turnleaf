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
import type { DownloadedBookFile, EpubDownloadOptions } from '../downloads/native-download';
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
  getBookByIdOverride,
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
        beforeTransfer?: (signal?: AbortSignal) => Promise<boolean> | boolean,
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
          baseline?: DatabaseModule.MarkDownloadedBaseline,
        ) => Promise<void>)
      | null,
  },
  getBookByIdOverride: {
    fn: null as
      | ((bookId: string, options?: { includeDescription?: boolean }) => Promise<BookRecord | null>)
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
      baseline?: DatabaseModule.MarkDownloadedBaseline,
    ) => {
      if (markDownloadedOverride.fn) {
        return markDownloadedOverride.fn(bookId, path, size, baseline);
      }
      return actual.markDownloaded(bookId, path, size, baseline);
    },
    getBookById: async (bookId: string, options?: { includeDescription?: boolean }) => {
      if (getBookByIdOverride.fn) {
        return getBookByIdOverride.fn(bookId, options);
      }
      return actual.getBookById(bookId, options);
    },
  };
});

let commitDownloadBeforeMockResult = false;
let capturedDownloadOptions: EpubDownloadOptions | undefined;

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    constructor(
      readonly status: number | undefined,
      readonly connectionFailed: boolean,
      readonly transportDenied = false,
      readonly invalidUrl = false,
    ) {
      super('The EPUB transfer failed.');
    }
  },
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  getCoverCacheStorageBytes: vi.fn(async () => 0),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: (path: string) => deleteDownloadedEpubMock(path),
  downloadEpub: (
    downloadUrl: string,
    apiKey: string,
    bookId: string,
    onProgress?: (percent: number) => void,
    serverOrigin?: string,
    beforeTransfer?: (signal?: AbortSignal) => Promise<boolean> | boolean,
    _signal?: AbortSignal,
    options?: EpubDownloadOptions,
  ) => {
    capturedDownloadOptions = options;
    if (commitDownloadBeforeMockResult) {
      commitDownloadBeforeMockResult = false;
      options?.onIrreversibleCommit?.();
    }
    return downloadEpubMock(downloadUrl, apiKey, bookId, onProgress, serverOrigin, beforeTransfer);
  },
  listDownloadedEpubs: vi.fn(async () => null),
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
      onServerChange: vi.fn(),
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
  getBookByIdOverride.fn = null;
  capturedDownloadOptions = undefined;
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

  it('arms localVerified only after verifyDownloadedEpub confirms a local file and keeps download probes untimed', async () => {
    const refreshedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };

    // 1) Initial download (!book.downloadPath): localVerified is omitted.
    let initialLocalVerified: Promise<boolean> | undefined = Promise.resolve(true);
    const firstResult = await prepareBookOpen(undownloadedBook, {
      downloadBook: async () => ({ book: refreshedBook, file: downloadedFileFixture }),
      verifyDownloadedEpub: vi.fn(),
      checkOpenProgress: async (_book, _force, _probe, localVerified) => {
        initialLocalVerified = localVerified;
        return { ok: true, local: localStateFixture, remote: remoteProgressFixture };
      },
      clearMissingDownload: vi.fn(),
    });
    expect(initialLocalVerified).toBeUndefined();
    expect(firstResult.status).toBe('ready');

    // 2) Existing downloadPath that verifies: localVerified stays pending until verification resolves, then resolves true.
    const verifyGate = deferred<DownloadedBookFile | null>();
    const progressGate = deferred<OpenProgressCheckResult>();
    let verifiedPromise: Promise<boolean> | undefined;
    let verifiedResolved: boolean | null = null;

    const verifiedOpening = prepareBookOpen(refreshedBook, {
      downloadBook: vi.fn(),
      verifyDownloadedEpub: () => verifyGate.promise,
      checkOpenProgress: (_book, _force, _probe, localVerified) => {
        verifiedPromise = localVerified;
        void localVerified?.then((value) => {
          verifiedResolved = value;
        });
        return progressGate.promise;
      },
      clearMissingDownload: vi.fn(),
    });

    await waitForCondition(() => Boolean(verifiedPromise));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(verifiedResolved).toBeNull();

    verifyGate.resolve(downloadedFileFixture);
    await waitForCondition(() => verifiedResolved === true);
    progressGate.resolve({ ok: true, local: localStateFixture, remote: null });
    await expect(verifiedOpening).resolves.toMatchObject({ status: 'ready' });

    // 3) Existing downloadPath whose file is missing (same id & chapterId): localVerified resolves false and reuses the probe.
    const clearedSameBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    let missingResolved: boolean | null = null;
    let missingCalls = 0;

    const missingResult = await prepareBookOpen(refreshedBook, {
      downloadBook: async () => ({ book: refreshedBook, file: downloadedFileFixture }),
      verifyDownloadedEpub: async () => null,
      checkOpenProgress: async (_book, _force, _probe, localVerified) => {
        missingCalls += 1;
        missingResolved = localVerified ? await localVerified : null;
        return { ok: true, local: null, remote: remoteProgressFixture };
      },
      clearMissingDownload: async () => clearedSameBook,
    });
    expect(missingCalls).toBe(1);
    expect(missingResolved).toBe(false);
    expect(missingResult.status).toBe('ready');
  });

  it('aborts the initial probe and re-probes with a linked AbortController when clearMissingDownload remaps chapterId or id', async () => {
    const staleDownloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/stale-chapter-10.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    const remappedBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:20',
      chapterId: 20,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const remappedDownloadedFile: DownloadedBookFile = {
      relativePath: 'books/server-1-1-20.epub',
      nativeUri: 'file:///data/user/0/app.turnleaf.reader/files/books/server-1-1-20.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/server-1-1-20.epub',
      size: 4096,
    };
    const redownloadedRemappedBook: BookRecord = {
      ...remappedBook,
      downloadPath: remappedDownloadedFile.relativePath,
      downloadStatus: 'available',
      fileSize: remappedDownloadedFile.size,
    };
    const remappedRemoteProgress: KavitaProgress = {
      ...remoteProgressFixture,
      chapterId: 20,
      pageNum: 65,
      bookScrollId: '//body/p[65]',
    };

    const events: string[] = [];
    const probes: AbortController[] = [];
    const localVerifiedArgs: Array<Promise<boolean> | undefined> = [];
    const initialAbortSettled = deferred<void>();
    const retryProgressGate = deferred<OpenProgressCheckResult>();
    const retryDownloadGate = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();

    const opening = prepareBookOpen(staleDownloadedBook, {
      preferFurthest: true,
      downloadBook: async (target) => {
        events.push(`download:${target.id}:${target.chapterId}`);
        return retryDownloadGate.promise;
      },
      verifyDownloadedEpub: async () => {
        events.push('verify-null');
        return null;
      },
      checkOpenProgress: (target, force, probe, localVerified) => {
        events.push(`progress:${target.id}:${target.chapterId}:${String(force)}`);
        if (probe) probes.push(probe);
        localVerifiedArgs.push(localVerified);
        if (target.chapterId === 10) {
          return new Promise<OpenProgressCheckResult>((resolve) => {
            probe?.signal.addEventListener(
              'abort',
              () => {
                events.push('abort-initial-probe');
                void initialAbortSettled.promise.then(() => {
                  events.push('settled-initial-probe');
                  resolve({ ok: true, local: null, remote: null });
                });
              },
              { once: true },
            );
          });
        }
        return retryProgressGate.promise;
      },
      clearMissingDownload: async () => {
        events.push('clear-missing');
        return remappedBook;
      },
    });

    await waitForCondition(() => events.includes('abort-initial-probe'));
    expect(probes[0]?.signal.aborted).toBe(true);
    await expect(localVerifiedArgs[0]).resolves.toBe(false);
    // Replacement probe and download must wait until the aborted initial probe settles.
    expect(probes).toHaveLength(1);

    initialAbortSettled.resolve();
    await waitForCondition(() => probes.length === 2);
    expect(probes[1]).not.toBe(probes[0]);
    expect(probes[1]?.signal.aborted).toBe(false);
    expect(localVerifiedArgs[1]).toBeUndefined();
    expect(events).toEqual([
      'progress:server-1:1:10:10:true',
      'verify-null',
      'clear-missing',
      'abort-initial-probe',
      'settled-initial-probe',
      'progress:server-1:1:20:20:true',
      'download:server-1:1:20:20',
    ]);

    retryProgressGate.resolve({
      ok: true,
      local: localStateFixture,
      remote: remappedRemoteProgress,
    });
    retryDownloadGate.resolve({
      book: redownloadedRemappedBook,
      file: remappedDownloadedFile,
    });

    await expect(opening).resolves.toEqual({
      status: 'ready',
      book: redownloadedRemappedBook,
      file: remappedDownloadedFile,
      local: localStateFixture,
      remote: remappedRemoteProgress,
    });

    // Cancellation on the replacement probe aborts the replacement AbortController synchronously.
    const cancelController = new AbortController();
    const cancelRetryProbes: AbortController[] = [];
    const cancelRetryDownloadGate = deferred<{
      book: BookRecord;
      file: DownloadedBookFile;
    } | null>();
    const cancelRetryProgressGate = deferred<OpenProgressCheckResult>();

    const cancelledRemapOpening = prepareBookOpen(staleDownloadedBook, {
      signal: cancelController.signal,
      downloadBook: () => cancelRetryDownloadGate.promise,
      verifyDownloadedEpub: async () => null,
      checkOpenProgress: (target, _force, probe) => {
        if (probe) cancelRetryProbes.push(probe);
        if (target.chapterId === 10) {
          return Promise.resolve({ ok: true, local: null, remote: null });
        }
        return cancelRetryProgressGate.promise;
      },
      clearMissingDownload: async () => remappedBook,
    });

    await waitForCondition(() => cancelRetryProbes.length === 2);
    expect(cancelRetryProbes[0]?.signal.aborted).toBe(true);
    expect(cancelRetryProbes[1]?.signal.aborted).toBe(false);

    cancelController.abort();
    expect(cancelRetryProbes[1]?.signal.aborted).toBe(true);
    cancelRetryProgressGate.resolve({ ok: true, local: null, remote: null });
    cancelRetryDownloadGate.resolve({
      book: redownloadedRemappedBook,
      file: remappedDownloadedFile,
    });
    await expect(cancelledRemapOpening).resolves.toEqual({ status: 'cancelled' });

    // Download failure on the replacement download aborts the replacement probe and awaits settlement.
    const failedRetryProbes: AbortController[] = [];
    let failedRetrySettled = false;
    const failedRemapResult = await prepareBookOpen(staleDownloadedBook, {
      downloadBook: async () => null,
      verifyDownloadedEpub: async () => null,
      checkOpenProgress: (target, _force, probe) => {
        if (probe) failedRetryProbes.push(probe);
        if (target.chapterId === 10) {
          return Promise.resolve({ ok: true, local: null, remote: null });
        }
        return new Promise<OpenProgressCheckResult>((resolve) => {
          probe?.signal.addEventListener(
            'abort',
            () => {
              failedRetrySettled = true;
              resolve({ ok: true, local: null, remote: null });
            },
            { once: true },
          );
        });
      },
      clearMissingDownload: async () => remappedBook,
    });
    expect(failedRetryProbes[1]?.signal.aborted).toBe(true);
    expect(failedRetrySettled).toBe(true);
    expect(failedRemapResult).toEqual({ status: 'download-failed' });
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

  it('retains verified-file reuse and missing-download single retry when checkOpenProgress settles before native download', async () => {
    const refreshedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };

    // 1) First-open: progress resolves first, delayed download resolves second.
    const firstOpenDownloadGate = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const firstOpenProgressGate = deferred<OpenProgressCheckResult>();
    const firstOpenVerifySpy = vi.fn();

    const firstOpening = prepareBookOpen(undownloadedBook, {
      downloadBook: () => firstOpenDownloadGate.promise,
      verifyDownloadedEpub: firstOpenVerifySpy,
      checkOpenProgress: () => firstOpenProgressGate.promise,
      clearMissingDownload: vi.fn(),
    });

    firstOpenProgressGate.resolve({
      ok: true,
      local: localStateFixture,
      remote: remoteProgressFixture,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    firstOpenDownloadGate.resolve({ book: refreshedBook, file: downloadedFileFixture });

    await expect(firstOpening).resolves.toEqual({
      status: 'ready',
      book: refreshedBook,
      file: downloadedFileFixture,
      local: localStateFixture,
      remote: remoteProgressFixture,
    });
    expect(firstOpenVerifySpy).not.toHaveBeenCalled();

    // 2) Missing-download retry: retry download resolves before progress (opposite order from the earlier retry test).
    const staleBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/stale.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    const clearedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const retryDownloadGate = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const retryProgressGate = deferred<OpenProgressCheckResult>();
    const retryVerifySpy = vi.fn(async () => null);
    const retryDownloadSpy = vi.fn(() => retryDownloadGate.promise);

    const retryOpening = prepareBookOpen(staleBook, {
      downloadBook: retryDownloadSpy,
      verifyDownloadedEpub: retryVerifySpy,
      checkOpenProgress: () => retryProgressGate.promise,
      clearMissingDownload: async () => clearedBook,
    });

    await waitForCondition(() => retryDownloadSpy.mock.calls.length === 1);
    retryDownloadGate.resolve({ book: refreshedBook, file: downloadedFileFixture });
    await new Promise((resolve) => setTimeout(resolve, 5));
    retryProgressGate.resolve({ ok: true, local: localStateFixture, remote: null });

    await expect(retryOpening).resolves.toEqual({
      status: 'ready',
      book: refreshedBook,
      file: downloadedFileFixture,
      local: localStateFixture,
      remote: null,
    });
    expect(retryVerifySpy).toHaveBeenCalledTimes(1);
  });

  it('aborts the probe immediately on cancel or destroy and returns cancelled across both completion orders', async () => {
    const refreshedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };

    // Order A1: Progress resolves first with remote progress while native download is still pending,
    // then cancel fires before delayed download resolves with a validated file.
    const cancelControllerA1 = new AbortController();
    const downloadGateA1 = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const progressGateA1 = deferred<OpenProgressCheckResult>();
    let probeA1: AbortController | undefined;

    const openingA1 = prepareBookOpen(undownloadedBook, {
      signal: cancelControllerA1.signal,
      downloadBook: () => downloadGateA1.promise,
      verifyDownloadedEpub: vi.fn(),
      checkOpenProgress: (_book, _force, probe) => {
        probeA1 = probe;
        return progressGateA1.promise;
      },
      clearMissingDownload: vi.fn(),
    });

    await waitForCondition(() => Boolean(probeA1));
    progressGateA1.resolve({ ok: true, local: localStateFixture, remote: remoteProgressFixture });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(probeA1?.signal.aborted).toBe(false);

    cancelControllerA1.abort();
    expect(probeA1?.signal.aborted).toBe(true);
    downloadGateA1.resolve({ book: refreshedBook, file: downloadedFileFixture });
    await expect(openingA1).resolves.toEqual({ status: 'cancelled' });

    // Order A2: Cancel happens while both native download and progress probe are still pending -> probe aborts synchronously.
    const cancelControllerA = new AbortController();
    const downloadGateA = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const progressGateA = deferred<OpenProgressCheckResult>();
    let probeA: AbortController | undefined;

    const openingA = prepareBookOpen(undownloadedBook, {
      signal: cancelControllerA.signal,
      downloadBook: () => downloadGateA.promise,
      verifyDownloadedEpub: vi.fn(),
      checkOpenProgress: (_book, _force, probe) => {
        probeA = probe;
        return progressGateA.promise;
      },
      clearMissingDownload: vi.fn(),
    });

    await waitForCondition(() => Boolean(probeA));
    expect(probeA?.signal.aborted).toBe(false);

    // Abort signal while downloadGateA is still unresolved: probe must abort synchronously.
    cancelControllerA.abort();
    expect(probeA?.signal.aborted).toBe(true);

    progressGateA.resolve({ ok: true, local: localStateFixture, remote: remoteProgressFixture });
    downloadGateA.resolve({ book: refreshedBook, file: downloadedFileFixture });
    await expect(openingA).resolves.toEqual({ status: 'cancelled' });

    // Order B: Download finishes first while active, then destroy/cancel happens while checkOpenProgress is still pending.
    let destroyedB = false;
    const cancelControllerB = new AbortController();
    const downloadGateB = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const progressGateB = deferred<OpenProgressCheckResult>();
    let probeB: AbortController | undefined;

    const openingB = prepareBookOpen(undownloadedBook, {
      signal: cancelControllerB.signal,
      downloadBook: () => downloadGateB.promise,
      verifyDownloadedEpub: vi.fn(),
      checkOpenProgress: (_book, _force, probe) => {
        probeB = probe;
        return progressGateB.promise;
      },
      clearMissingDownload: vi.fn(),
      isDestroyed: () => destroyedB,
    });

    await waitForCondition(() => Boolean(probeB));
    downloadGateB.resolve({ book: refreshedBook, file: downloadedFileFixture });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(probeB?.signal.aborted).toBe(false);

    // Destroy while progressGateB is still unresolved -> probe aborts immediately and delayed progress cannot produce 'ready'.
    destroyedB = true;
    cancelControllerB.abort();
    expect(probeB?.signal.aborted).toBe(true);

    progressGateB.resolve({ ok: true, local: localStateFixture, remote: remoteProgressFixture });
    await expect(openingB).resolves.toEqual({ status: 'cancelled' });

    // Order C: Downloaded book verify finishes first, then destroy happens before progress resolves.
    let destroyedC = false;
    const verifyGateC = deferred<DownloadedBookFile | null>();
    const progressGateC = deferred<OpenProgressCheckResult>();
    let probeC: AbortController | undefined;

    const openingC = prepareBookOpen(refreshedBook, {
      downloadBook: vi.fn(),
      verifyDownloadedEpub: () => verifyGateC.promise,
      checkOpenProgress: (_book, _force, probe) => {
        probeC = probe;
        return progressGateC.promise;
      },
      clearMissingDownload: vi.fn(),
      isDestroyed: () => destroyedC,
    });

    await waitForCondition(() => Boolean(probeC));
    verifyGateC.resolve(downloadedFileFixture);
    await new Promise((resolve) => setTimeout(resolve, 5));
    destroyedC = true;
    progressGateC.resolve({ ok: true, local: localStateFixture, remote: null });

    await expect(openingC).resolves.toEqual({ status: 'cancelled' });
    expect(probeC?.signal.aborted).toBe(true);

    // Order D1 & D2: Missing-download retry cancelled/destroyed across both completion orders.
    const staleBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/missing-retry-cancel.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    const clearedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    // D1: Progress settles BEFORE cancel while retry downloadBook is still pending.
    const cancelD1 = new AbortController();
    const retryDownloadGateD1 = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const retryProgressGateD1 = deferred<OpenProgressCheckResult>();
    const retryDownloadSpyD1 = vi.fn(() => retryDownloadGateD1.promise);
    let probeD1: AbortController | undefined;

    const openingD1 = prepareBookOpen(staleBook, {
      signal: cancelD1.signal,
      downloadBook: retryDownloadSpyD1,
      verifyDownloadedEpub: async () => null,
      checkOpenProgress: (_book, _force, probe) => {
        probeD1 = probe;
        return retryProgressGateD1.promise;
      },
      clearMissingDownload: async () => clearedBook,
    });

    await waitForCondition(() => retryDownloadSpyD1.mock.calls.length === 1);
    retryProgressGateD1.resolve({
      ok: true,
      local: localStateFixture,
      remote: remoteProgressFixture,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    cancelD1.abort();
    expect(probeD1?.signal.aborted).toBe(true);
    retryDownloadGateD1.resolve({ book: refreshedBook, file: downloadedFileFixture });
    await expect(openingD1).resolves.toEqual({ status: 'cancelled' });

    // D2: Retry downloadBook settles BEFORE cancel while checkOpenProgress is still pending.
    const cancelD2 = new AbortController();
    const retryDownloadGateD2 = deferred<{ book: BookRecord; file: DownloadedBookFile } | null>();
    const retryProgressGateD2 = deferred<OpenProgressCheckResult>();
    const retryDownloadSpyD2 = vi.fn(() => retryDownloadGateD2.promise);
    let probeD2: AbortController | undefined;

    const openingD2 = prepareBookOpen(staleBook, {
      signal: cancelD2.signal,
      downloadBook: retryDownloadSpyD2,
      verifyDownloadedEpub: async () => null,
      checkOpenProgress: (_book, _force, probe) => {
        probeD2 = probe;
        return retryProgressGateD2.promise;
      },
      clearMissingDownload: async () => clearedBook,
    });

    await waitForCondition(() => retryDownloadSpyD2.mock.calls.length === 1);
    retryDownloadGateD2.resolve({ book: refreshedBook, file: downloadedFileFixture });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(probeD2?.signal.aborted).toBe(false);
    cancelD2.abort();
    expect(probeD2?.signal.aborted).toBe(true);
    retryProgressGateD2.resolve({
      ok: true,
      local: localStateFixture,
      remote: remoteProgressFixture,
    });
    await expect(openingD2).resolves.toEqual({ status: 'cancelled' });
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook), seriesListItem(secondBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? secondBook : undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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

  it('keeps get-progress and cover loads alive past 1,500 ms during downloads, shows conflict prompts instead of uploading stale local progress, and preserves the 1,500 ms escape for verified files', async () => {
    vi.spyOn(Element.prototype, 'animate').mockImplementation(() => {
      const animation = {
        cancel: () => undefined,
        finish: () => undefined,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        finished: Promise.resolve(),
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    });
    const coverResponse = () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'image/png' }),
        blob: async () =>
          new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
            type: 'image/png',
          }),
      }) as unknown as Response;
    const verifiedBookFile: DownloadedBookFile = {
      relativePath: 'books/server-1-2-11.epub',
      nativeUri: 'file:///data/user/0/app.turnleaf.reader/files/books/server-1-2-11.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/server-1-2-11.epub',
      size: 2048,
    };
    const verifiedBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:11',
      seriesId: 2,
      chapterId: 11,
      title: 'The Dispossessed',
      downloadPath: verifiedBookFile.relativePath,
      downloadStatus: 'available',
      fileSize: verifiedBookFile.size,
    };
    await reconcileBooks(server.id, [undownloadedBook, verifiedBook]);

    const downloadStarted = deferred<void>();
    const downloadGate = deferred<DownloadedBookFile>();
    const getProgressStarted = deferred<void>();
    const getProgressGate = deferred<Response>();
    const coverStarted = deferred<void>();
    const coverGate = deferred<Response>();
    const progressSignals: AbortSignal[] = [];
    const coverSignals: AbortSignal[] = [];
    let progressUploads = 0;

    downloadEpubMock.mockImplementationOnce(async () => {
      downloadStarted.resolve();
      return downloadGate.promise;
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals.push(init.signal);
        getProgressStarted.resolve();
        return getProgressGate.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook), seriesListItem(verifiedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? verifiedBook : undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        if (init?.signal) coverSignals.push(init.signal);
        coverStarted.resolve();
        return coverGate.promise;
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);
    await coverStarted.promise;
    expect(coverSignals.length).toBeGreaterThan(0);
    expect(coverSignals.every((sig) => !sig.aborted)).toBe(true);

    // Save pending local progress on undownloadedBook that conflicts with Kavita's remote progress.
    await saveLocalProgress(undownloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    vi.useFakeTimers();
    const openUndownloaded = [
      ...target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ].find((btn) => btn.getAttribute('aria-label')?.includes(undownloadedBook.title))!;
    openUndownloaded.click();
    flushSync();

    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([downloadStarted.promise, getProgressStarted.promise]);
    expect(progressSignals[0]?.aborted).toBe(false);

    // Advance 2,000 ms (> 1,500 ms offline escape, < 12,000 ms KavitaClient timeout):
    // Neither get-progress nor active cover loads are aborted during the EPUB transfer.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(progressSignals[0]?.aborted).toBe(false);
    expect(coverSignals.every((sig) => !sig.aborted)).toBe(true);

    // Deliver remote progress after 2,000 ms and complete the EPUB download.
    vi.useRealTimers();
    getProgressGate.resolve(jsonResponse(remoteProgressFixture));
    downloadGate.resolve(downloadedFileFixture);
    coverGate.resolve(coverResponse());

    // Conflict prompt opens instead of opening at stale local CFI or flushing queued progress.
    await waitForCondition(() => Boolean(target.querySelector('#sync-conflict-title')));
    expect(target.textContent).toContain('Continue from Kavita');
    expect(openedBookUrls).toEqual([]);
    expect(progressUploads).toBe(0);

    // Dismiss the conflict dialog so we can verify verified-file 1,500 ms escape.
    const conflictDialog = target.querySelector('#sync-conflict-title')!.parentElement!;
    const cancelConflictButton = [
      ...conflictDialog.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.getAttribute('aria-label') === 'Close')!;
    cancelConflictButton.click();
    flushSync();
    await waitForCondition(() => target.querySelector('#sync-conflict-title') === null);

    // Verified local file still arms the 1,500 ms offline escape ONLY after verifyDownloadedEpub resolves.
    const verifyGate = deferred<DownloadedBookFile | null>();
    const verifiedProgressStarted = deferred<void>();
    const verifiedProgressSignals: AbortSignal[] = [];
    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);
    fetchSpy.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) verifiedProgressSignals.push(init.signal);
        verifiedProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return coverResponse();
      }
      return jsonResponse({});
    });

    vi.useFakeTimers();
    const openVerified = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find(
      (btn) => btn.getAttribute('aria-label')?.includes(verifiedBook.title),
    )!;
    openVerified.click();
    flushSync();

    await vi.advanceTimersByTimeAsync(0);
    await verifiedProgressStarted.promise;

    // While verifyDownloadedEpub is still pending, 2,000 ms does NOT abort get-progress.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(verifiedProgressSignals[0]?.aborted).toBe(false);

    // Once verifyDownloadedEpub confirms the local file, the 1,500 ms escape timer arms and opens offline.
    verifyGate.resolve(verifiedBookFile);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(verifiedProgressSignals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(verifiedProgressSignals[0]?.aborted).toBe(true);
    vi.useRealTimers();

    await waitForCondition(() => openedBookUrls.length === 1);
    expect(openedBookUrls).toEqual([verifiedBookFile.webViewUrl]);
  });

  it('keeps cover loads running when get-progress fails during an active download and re-probes remapped chapters after missing-download recovery', async () => {
    vi.spyOn(Element.prototype, 'animate').mockImplementation(() => {
      const animation = {
        cancel: () => undefined,
        finish: () => undefined,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        finished: Promise.resolve(),
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    });
    const coverResponse = () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'image/png' }),
        blob: async () =>
          new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
            type: 'image/png',
          }),
      }) as unknown as Response;
    const staleDownloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/stale-chapter-10.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    const remappedBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:20',
      chapterId: 20,
    };
    const secondUndownloadedBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:11',
      seriesId: 2,
      chapterId: 11,
      title: 'The Dispossessed',
    };
    const remappedDownloadedFile: DownloadedBookFile = {
      relativePath: 'books/server-1-1-20.epub',
      nativeUri: 'file:///data/user/0/app.turnleaf.reader/files/books/server-1-1-20.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/server-1-1-20.epub',
      size: 4096,
    };
    const secondDownloadedFile: DownloadedBookFile = {
      relativePath: 'books/server-1-2-11.epub',
      nativeUri: 'file:///data/user/0/app.turnleaf.reader/files/books/server-1-2-11.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/server-1-2-11.epub',
      size: 2048,
    };
    await reconcileBooks(server.id, [staleDownloadedBook, secondUndownloadedBook]);

    let catalogUsesRemappedChapter = false;
    const verifyGate = deferred<DownloadedBookFile | null>();
    const downloadStarted = deferred<string>();
    const downloadGate = deferred<DownloadedBookFile>();
    const secondDownloadStarted = deferred<void>();
    const secondDownloadGate = deferred<DownloadedBookFile>();
    const chapter10ProgressStarted = deferred<void>();
    const chapter20ProgressStarted = deferred<void>();
    const chapter20ProgressGate = deferred<Response>();
    const chapter20CoverStarted = deferred<void>();
    const chapter20CoverGate = deferred<Response>();
    const chapter11CoverGate = deferred<Response>();
    const signalsByChapter = new Map<number, AbortSignal[]>();
    const coverSignalsByChapter = new Map<number, AbortSignal>();
    let failChapter20WithNetworkOnce = false;
    let progressUploads = 0;

    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);
    downloadEpubMock
      .mockImplementationOnce(async (downloadUrl) => {
        downloadStarted.resolve(downloadUrl);
        return downloadGate.promise;
      })
      .mockImplementationOnce(async () => {
        secondDownloadStarted.resolve();
        return secondDownloadGate.promise;
      });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        const chapterId = Number(url.searchParams.get('chapterId'));
        const list = signalsByChapter.get(chapterId) ?? [];
        if (init?.signal) list.push(init.signal);
        signalsByChapter.set(chapterId, list);
        if (chapterId === 10) {
          chapter10ProgressStarted.resolve();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        if (chapterId === 11) {
          throw new TypeError('Failed to fetch');
        }
        chapter20ProgressStarted.resolve();
        if (failChapter20WithNetworkOnce) {
          failChapter20WithNetworkOnce = false;
          throw new TypeError('Failed to fetch');
        }
        return chapter20ProgressGate.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          seriesListItem(catalogUsesRemappedChapter ? remappedBook : staleDownloadedBook),
          seriesListItem(secondUndownloadedBook),
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 2) {
          return jsonResponse(seriesDetailPayload(secondUndownloadedBook));
        }
        return jsonResponse(
          seriesDetailPayload(catalogUsesRemappedChapter ? remappedBook : staleDownloadedBook),
        );
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        const chapterId = Number(url.searchParams.get('chapterId'));
        if (init?.signal) coverSignalsByChapter.set(chapterId, init.signal);
        if (chapterId === 20) {
          chapter20CoverStarted.resolve();
          return chapter20CoverGate.promise;
        }
        if (chapterId === 11) {
          return chapter11CoverGate.promise;
        }
        return coverResponse();
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);

    // Queue pending local progress on chapter 10 before opening.
    await saveLocalProgress(staleDownloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    // 1) Click open on staleDownloadedBook -> starts verifyDownloadedEpub and initial get-progress(chapterId=10).
    const openFirst = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find(
      (btn) => btn.getAttribute('aria-label')?.includes(staleDownloadedBook.title),
    )!;
    openFirst.click();
    await chapter10ProgressStarted.promise;
    expect(signalsByChapter.get(10)?.[0]?.aborted).toBe(false);

    // 2) While verifyDownloadedEpub is in flight, refresh catalog to remap server-1:1:10 -> server-1:1:20.
    catalogUsesRemappedChapter = true;
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
    await waitForCondition(async () =>
      (await getBooks(server.id)).some((item) => item.id === remappedBook.id),
    );
    await chapter20CoverStarted.promise;
    expect(coverSignalsByChapter.get(20)?.aborted).toBe(false);
    expect(coverSignalsByChapter.get(11)?.aborted).toBe(false);

    // 3) Resolve missing local file -> aborts stale chapterId=10 probe, downloads chapterId=20,
    // and re-probes chapterId=20 (retrying once on transient network error without cancelling cover loads).
    failChapter20WithNetworkOnce = true;
    verifyGate.resolve(null);

    const downloadedUrl = await downloadStarted.promise;
    expect(downloadedUrl).toContain('chapterId=20');
    await chapter20ProgressStarted.promise;
    await waitForCondition(() => (signalsByChapter.get(20)?.length ?? 0) === 2);

    expect(signalsByChapter.get(10)?.[0]?.aborted).toBe(true);
    expect(signalsByChapter.get(20)?.[1]?.aborted).toBe(false);
    expect(coverSignalsByChapter.get(20)?.aborted).toBe(false);
    expect(coverSignalsByChapter.get(11)?.aborted).toBe(false);

    // Resolve remapped chapterId=20 remote progress and download -> conflict modal uses transferred local + remapped remote.
    chapter20ProgressGate.resolve(
      jsonResponse({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 20,
        pageNum: 60,
        bookScrollId: '//body/p[60]',
        lastModifiedUtc: '2026-09-03T00:00:00.000Z',
      }),
    );
    downloadGate.resolve(remappedDownloadedFile);
    chapter20CoverGate.resolve(coverResponse());

    await waitForCondition(() => Boolean(target.querySelector('#sync-conflict-title')));
    expect(target.textContent).toContain('60% (Section 61 of 100)');
    expect(openedBookUrls).toEqual([]);
    expect(progressUploads).toBe(0);

    // Dismiss conflict modal, then open secondUndownloadedBook where BOTH get-progress attempts fail
    // with network errors while downloadActive is true -> chapter 11 cover load still stays uncancelled.
    const conflictDialog2 = target.querySelector('#sync-conflict-title')!.parentElement!;
    const cancelConflictButton = [
      ...conflictDialog2.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.getAttribute('aria-label') === 'Close')!;
    cancelConflictButton.click();
    flushSync();
    await waitForCondition(() => target.querySelector('#sync-conflict-title') === null);

    const openSecond = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find(
      (btn) => btn.getAttribute('aria-label')?.includes(secondUndownloadedBook.title),
    )!;
    openSecond.click();
    await secondDownloadStarted.promise;
    await waitForCondition(() => (signalsByChapter.get(11)?.length ?? 0) === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(coverSignalsByChapter.get(11)?.aborted).toBe(false);

    secondDownloadGate.resolve(secondDownloadedFile);
    chapter11CoverGate.resolve(coverResponse());
    await waitForCondition(() => openedBookUrls.length === 1);
    expect(openedBookUrls).toEqual([secondDownloadedFile.webViewUrl]);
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook), seriesListItem(secondBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? secondBook : undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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

    // 2) Now that downloadPath is null, the open button is disabled for the removed-from-server book.
    const removedOpenButton = target.querySelector<HTMLButtonElement>('[data-book-open]')!;
    expect(removedOpenButton.disabled).toBe(true);
    removedOpenButton.click();
    flushSync();
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(verifyDownloadedEpubMock).toHaveBeenCalledTimes(1);
    expect(target.textContent).toContain(
      `${undownloadedBook.title} is no longer available on Kavita, so its EPUB cannot be downloaded.`,
    );
  });

  it('does not leave a probe running or update reader/book state when unmounted before delayed download or progress completes (both completion orders)', async () => {
    await reconcileBooks(server.id, [undownloadedBook]);

    // Order 1A: Both downloadEpub and get-progress are pending when unmounted -> probe aborts synchronously,
    // and delayed native progress + download completion cannot open Reader or leave unrecorded files.
    const downloadStarted1A = deferred<void>();
    const downloadGate1A = deferred<DownloadedBookFile>();
    const progressStarted1A = deferred<void>();
    const progressResponseGate1A = deferred<Response>();
    const progressSignals1A: AbortSignal[] = [];

    commitDownloadBeforeMockResult = true;
    downloadEpubMock.mockImplementationOnce(async () => {
      downloadStarted1A.resolve();
      return downloadGate1A.promise;
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals1A.push(init.signal);
        progressStarted1A.resolve();
        return progressResponseGate1A.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target: target1A, instance: instance1A } = await mountLibrary();
    await waitForCondition(() => Boolean(target1A.querySelector('[data-book-open]')));

    target1A.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await Promise.all([downloadStarted1A.promise, progressStarted1A.promise]);
    expect(progressSignals1A[0]?.aborted).toBe(false);

    // Destroy component while both native downloadEpub and get-progress are pending -> probe aborts immediately.
    await unmount(instance1A);
    mountedInstances.pop();
    expect(progressSignals1A[0]?.aborted).toBe(true);

    // Delayed native get-progress + downloadEpub completions after destroy must clean up and never mutate state.
    progressResponseGate1A.resolve(jsonResponse(remoteProgressFixture));
    downloadGate1A.resolve(downloadedFileFixture);
    await waitForCondition(() => deleteDownloadedEpubMock.mock.calls.length === 1);
    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith(downloadedFileFixture.relativePath);
    expect(openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.downloadPath).toBeNull();
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(0);

    // Order 1B (Progress settles BEFORE unmount, delayed downloadEpub settles AFTER unmount):
    deleteDownloadedEpubMock.mockClear();
    const downloadStarted1B = deferred<void>();
    const downloadGate1B = deferred<DownloadedBookFile>();
    const progressStarted1B = deferred<void>();
    const progressResponseGate1B = deferred<Response>();

    commitDownloadBeforeMockResult = true;
    downloadEpubMock.mockImplementationOnce(async () => {
      downloadStarted1B.resolve();
      return downloadGate1B.promise;
    });
    fetchSpy.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        progressStarted1B.resolve();
        return progressResponseGate1B.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target: target1B, instance: instance1B } = await mountLibrary();
    await waitForCondition(() => Boolean(target1B.querySelector('[data-book-open]')));

    target1B.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await Promise.all([downloadStarted1B.promise, progressStarted1B.promise]);

    // Settle get-progress first while active, before downloadEpub finishes.
    progressResponseGate1B.resolve(jsonResponse(remoteProgressFixture));
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Unmount while downloadEpub is still pending, then settle delayed downloadEpub.
    await unmount(instance1B);
    mountedInstances.pop();
    downloadGate1B.resolve(downloadedFileFixture);
    await waitForCondition(() => deleteDownloadedEpubMock.mock.calls.length === 1);
    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith(downloadedFileFixture.relativePath);
    expect(openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.downloadPath).toBeNull();
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(0);

    // Order 2 (Download settles BEFORE unmount, delayed get-progress settles AFTER unmount):
    deleteDownloadedEpubMock.mockClear();
    const downloadGate2 = deferred<DownloadedBookFile>();
    const progressStarted2 = deferred<void>();
    const progressResponseGate2 = deferred<Response>();
    const progressSignals2: AbortSignal[] = [];

    downloadEpubMock.mockImplementationOnce(async () => downloadGate2.promise);
    fetchSpy.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals2.push(init.signal);
        progressStarted2.resolve();
        return progressResponseGate2.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(undownloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(undownloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target: target2, instance: instance2 } = await mountLibrary();
    await waitForCondition(() => Boolean(target2.querySelector('[data-book-open]')));

    target2.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await progressStarted2.promise;

    // Complete download first so Library enters post-download open progress banner.
    downloadGate2.resolve(downloadedFileFixture);
    await waitForCondition(() =>
      Boolean(target2.textContent?.includes('Opening downloaded book…')),
    );
    expect(progressSignals2[0]?.aborted).toBe(false);

    // Unmount while get-progress is still pending -> probe aborts immediately.
    await unmount(instance2);
    mountedInstances.pop();
    expect(progressSignals2[0]?.aborted).toBe(true);

    // Delayed get-progress response after destroy cannot open Reader or mutate state.
    progressResponseGate2.resolve(jsonResponse(remoteProgressFixture));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(0);
  });

  it('cancels an in-flight open immediately when Remove download is triggered across both verify/progress completion orders', async () => {
    const downloadedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };
    await reconcileBooks(server.id, [downloadedBook]);

    // Order 1: verifyDownloadedEpub resolves first, get-progress is still pending when Remove download cancels open.
    const verifyGate1 = deferred<DownloadedBookFile | null>();
    const progressStarted1 = deferred<void>();
    const progressGate1 = deferred<Response>();
    const progressSignals: AbortSignal[] = [];

    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate1.promise);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals.push(init.signal);
        progressStarted1.resolve();
        return progressGate1.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await progressStarted1.promise;
    verifyGate1.resolve(downloadedFileFixture);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(progressSignals[0]?.aborted).toBe(false);
    expect(target.textContent).toContain('Opening downloaded book…');

    // Trigger Remove download from action menu while get-progress is still pending.
    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const removeButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Remove download'),
    );
    expect(removeButton).toBeDefined();
    removeButton!.click();

    await waitForCondition(async () => (await getBooks(server.id))[0]?.downloadPath === null);
    expect(progressSignals[0]?.aborted).toBe(true);
    expect(target.textContent).not.toContain('Opening downloaded book…');

    // Delayed progress response after cancel must not open Reader or update book progress.
    progressGate1.resolve(jsonResponse(remoteProgressFixture));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(0);

    // Order 2: get-progress resolves first with remote progress while verifyDownloadedEpub is still pending,
    // then Remove download cancels open before delayed verifyDownloadedEpub settles.
    const DatabaseActual = await vi.importActual<typeof DatabaseModule>('../database/database');
    await DatabaseActual.markDownloaded(
      downloadedBook.id,
      downloadedFileFixture.relativePath,
      downloadedFileFixture.size,
    );
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label*="downloaded for offline reading"]')),
    );

    const verifyStarted2 = deferred<void>();
    const verifyGate2 = deferred<DownloadedBookFile | null>();
    const progressStarted2 = deferred<void>();
    const progressGate2 = deferred<Response>();
    verifyDownloadedEpubMock.mockImplementationOnce(async () => {
      verifyStarted2.resolve();
      return verifyGate2.promise;
    });
    fetchSpy.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals.push(init.signal);
        progressStarted2.resolve();
        return progressGate2.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    downloadEpubMock.mockClear();
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await Promise.all([verifyStarted2.promise, progressStarted2.promise]);

    // Settle get-progress FIRST while verifyDownloadedEpub is still pending.
    progressGate2.resolve(jsonResponse(remoteProgressFixture));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(target.textContent).toContain('Opening downloaded book…');

    // Cancel via Remove download while verifyDownloadedEpub is still pending -> banner hides immediately.
    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const removeButton2 = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Remove download'),
    );
    expect(removeButton2).toBeDefined();
    removeButton2!.click();

    await waitForCondition(async () => (await getBooks(server.id))[0]?.downloadPath === null);
    expect(target.textContent).not.toContain('Opening downloaded book…');

    // Delayed verifyDownloadedEpub resolving with file after removal must NOT open Reader or update progress.
    verifyGate2.resolve(downloadedFileFixture);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(0);

    // Order 2B: Both verifyDownloadedEpub and get-progress pending at Remove download -> probe aborts immediately,
    // and delayed verifyDownloadedEpub resolving null must NOT trigger missing-download re-download.
    await DatabaseActual.markDownloaded(
      downloadedBook.id,
      downloadedFileFixture.relativePath,
      downloadedFileFixture.size,
    );
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label*="downloaded for offline reading"]')),
    );

    const verifyStarted3 = deferred<void>();
    const verifyGate3 = deferred<DownloadedBookFile | null>();
    const progressStarted3 = deferred<void>();
    const progressGate3 = deferred<Response>();
    verifyDownloadedEpubMock.mockImplementationOnce(async () => {
      verifyStarted3.resolve();
      return verifyGate3.promise;
    });
    fetchSpy.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals.push(init.signal);
        progressStarted3.resolve();
        return progressGate3.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(downloadedBook));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await Promise.all([verifyStarted3.promise, progressStarted3.promise]);
    expect(progressSignals[2]?.aborted).toBe(false);

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const removeButton3 = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Remove download'),
    );
    expect(removeButton3).toBeDefined();
    removeButton3!.click();

    await waitForCondition(async () => (await getBooks(server.id))[0]?.downloadPath === null);
    expect(progressSignals[2]?.aborted).toBe(true);
    expect(target.textContent).not.toContain('Opening downloaded book…');

    progressGate3.resolve(jsonResponse(remoteProgressFixture));
    verifyGate3.resolve(null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(openedBookUrls).toEqual([]);
    expect((await getBooks(server.id))[0]?.pagesRead).toBe(0);
  });

  it('isolates a subsequent book open when a cancelled open settles delayed native verifyDownloadedEpub later', async () => {
    const bookA: BookRecord = {
      ...undownloadedBook,
      downloadPath: downloadedFileFixture.relativePath,
      downloadStatus: 'available',
      fileSize: downloadedFileFixture.size,
    };
    const bookBFile: DownloadedBookFile = {
      relativePath: 'books/server-1-2-11.epub',
      nativeUri: 'file:///data/user/0/app.turnleaf.reader/files/books/server-1-2-11.epub',
      webViewUrl: 'https://localhost/_capacitor_file_/books/server-1-2-11.epub',
      size: 2048,
    };
    const bookB: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:11',
      seriesId: 2,
      chapterId: 11,
      title: 'The Dispossessed',
      downloadPath: bookBFile.relativePath,
      downloadStatus: 'available',
      fileSize: bookBFile.size,
    };
    await reconcileBooks(server.id, [bookA, bookB]);

    const verifyStartedA = deferred<void>();
    const verifyGateA = deferred<DownloadedBookFile | null>();
    const verifyGateB = deferred<DownloadedBookFile | null>();
    const progressStartedA = deferred<void>();
    const progressGateA = deferred<Response>();
    const progressStartedB = deferred<void>();
    const progressGateB = deferred<Response>();
    const signalsA: AbortSignal[] = [];
    const signalsB: AbortSignal[] = [];

    verifyDownloadedEpubMock.mockImplementation((path: string) => {
      if (path === bookA.downloadPath) {
        verifyStartedA.resolve();
        return verifyGateA.promise;
      }
      return verifyGateB.promise;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        const chapterId = Number(url.searchParams.get('chapterId'));
        if (chapterId === bookA.chapterId) {
          if (init?.signal) signalsA.push(init.signal);
          progressStartedA.resolve();
          return progressGateA.promise;
        }
        if (init?.signal) signalsB.push(init.signal);
        progressStartedB.resolve();
        return progressGateB.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(bookA), seriesListItem(bookB)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? bookB : bookA));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);

    // 1) Start opening bookA -> both verifyA and get-progress(A) are pending.
    const openA = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find((btn) =>
      btn.getAttribute('aria-label')?.includes(bookA.title),
    )!;
    openA.click();
    await Promise.all([verifyStartedA.promise, progressStartedA.promise]);
    expect(target.textContent).toContain('Opening downloaded book…');

    // 2) Cancel bookA via Remove download while verifyA is still unresolved.
    const actionsA = [...target.querySelectorAll<HTMLButtonElement>('[data-book-actions]')].find(
      (btn) => btn.getAttribute('aria-label')?.includes(bookA.title),
    )!;
    actionsA.click();
    flushSync();
    const removeButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Remove download'),
    )!;
    removeButton.click();
    await waitForCondition(async () => {
      const savedA = (await getBooks(server.id)).find((item) => item.id === bookA.id);
      return savedA?.downloadPath === null;
    });
    expect(signalsA[0]?.aborted).toBe(true);
    expect(target.textContent).not.toContain('Opening downloaded book…');

    // 3) Immediately start opening bookB BEFORE verifyGateA settles.
    const openB = [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find((btn) =>
      btn.getAttribute('aria-label')?.includes(bookB.title),
    )!;
    openB.click();
    await progressStartedB.promise;
    expect(target.textContent).toContain('Opening downloaded book…');
    expect(signalsB[0]?.aborted).toBe(false);

    // 4) Settle delayed verifyA and progressA -> must NOT clobber bookB's banner/probe or open bookA.
    progressGateA.resolve(jsonResponse(remoteProgressFixture));
    verifyGateA.resolve(downloadedFileFixture);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(target.textContent).toContain('Opening downloaded book…');
    expect(signalsB[0]?.aborted).toBe(false);
    expect(openedBookUrls).toEqual([]);

    // 5) Complete bookB -> opens bookB cleanly.
    verifyGateB.resolve(bookBFile);
    progressGateB.resolve(
      jsonResponse({
        libraryId: 1,
        seriesId: 2,
        volumeId: 1,
        chapterId: 11,
        pageNum: 0,
      }),
    );
    await waitForCondition(() => openedBookUrls.length === 1);
    expect(openedBookUrls).toEqual([bookBFile.webViewUrl]);
  });

  it('tracks lineage book-ID remaps after first-open download completes and preserves unconfirmed files on destroy during markDownloaded', async () => {
    await reconcileBooks(server.id, [undownloadedBook]);

    const remappedBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:99:10',
      seriesId: 99,
    };
    let catalogUsesRemappedSeries = false;
    const progressStarted = deferred<void>();
    const progressGate = deferred<Response>();
    const progressSignals: AbortSignal[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) progressSignals.push(init.signal);
        progressStarted.resolve();
        return progressGate.promise;
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          seriesListItem(catalogUsesRemappedSeries ? remappedBook : undownloadedBook),
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(
          seriesDetailPayload(catalogUsesRemappedSeries ? remappedBook : undownloadedBook),
        );
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target, instance } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Start first-open: downloadEpub completes first, get-progress remains pending.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await progressStarted.promise;
    await waitForCondition(() => Boolean(target.textContent?.includes('Opening downloaded book…')));

    // Trigger a catalog refresh that remaps server-1:1:10 -> server-1:99:10 while get-progress is still pending.
    catalogUsesRemappedSeries = true;
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
    await waitForCondition(async () => (await getBooks(server.id))[0]?.id === remappedBook.id);

    // Removing download on the remapped card must cancel the active open via updated openingBookId.
    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const removeButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Remove download'),
    )!;
    removeButton.click();
    await waitForCondition(async () => (await getBooks(server.id))[0]?.downloadPath === null);
    expect(progressSignals[0]?.aborted).toBe(true);
    expect(target.textContent).not.toContain('Opening downloaded book…');

    progressGate.resolve(jsonResponse(remoteProgressFixture));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(openedBookUrls).toEqual([]);
    await unmount(instance);
    mountedInstances.pop();

    // Unconfirmed DB state during destroy in markDownloaded error path must NOT delete downloaded file on disk.
    deleteDownloadedEpubMock.mockClear();
    const markStarted = deferred<void>();
    const markGate = deferred<void>();
    markDownloadedOverride.fn = async () => {
      markStarted.resolve();
      await markGate.promise;
      throw new Error('SQLite interrupted');
    };
    getBookByIdOverride.fn = async () => {
      throw new Error('SQLite lookup unavailable');
    };

    const { target: targetDestroy, instance: instanceDestroy } = await mountLibrary();
    await waitForCondition(() => Boolean(targetDestroy.querySelector('[data-book-open]')));

    targetDestroy.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await markStarted.promise;

    await unmount(instanceDestroy);
    mountedInstances.pop();
    markGate.reject(new Error('SQLite interrupted'));
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(deleteDownloadedEpubMock).not.toHaveBeenCalled();
    expect(openedBookUrls).toEqual([]);
  });

  it('records verified transfer bytes and spineCount on fresh download over stale catalog metadata and shows no false Update available badge after refresh', async () => {
    const DatabaseActual = await vi.importActual<typeof DatabaseModule>('../database/database');
    await DatabaseActual.setPreferences(new Map([['syncFurthest', 'true']]));
    const staleCatalogBook: BookRecord = {
      ...undownloadedBook,
      pages: 10,
      fileSize: 150_000,
      remoteFileSize: 150_000,
    };
    const refreshedCatalogBook: BookRecord = {
      ...undownloadedBook,
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
    };
    await reconcileBooks(server.id, [staleCatalogBook]);

    downloadEpubMock.mockResolvedValueOnce({
      relativePath: 'books/server-1-1-10.epub',
      nativeUri: 'file:///books/server-1-1-10.epub',
      webViewUrl: 'blob:fresh-25-chapter-epub',
      size: 220_000,
      transferredSize: 220_000,
      spineCount: 25,
    });

    const requestedPaths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      requestedPaths.push(url.pathname);
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({ chapterId: 10, pageNum: 0, bookScrollId: null });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(refreshedCatalogBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: refreshedCatalogBook.volumeId,
              chapters: [
                {
                  id: refreshedCatalogBook.chapterId,
                  volumeId: refreshedCatalogBook.volumeId,
                  title: refreshedCatalogBook.title,
                  titleName: refreshedCatalogBook.title,
                  pages: refreshedCatalogBook.pages,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 220_000 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/chapter-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Trigger "Download for offline" from book actions without opening Reader
    requestedPaths.length = 0;
    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const downloadAction = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Download for offline'),
    )!;
    downloadAction.click();
    await waitForCondition(
      async () => (await getBooks(server.id))[0]?.downloadStatus === 'available',
    );

    // Constraint 3: zero extra Kavita HTTP requests during downloadBookFileCore
    expect(requestedPaths).toEqual([]);
    expect((await getBooks(server.id))[0]).toMatchObject({
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
      downloadedBytes: 220_000,
      downloadedPages: 25,
      downloadOutdated: false,
    });

    // Refresh catalog: keeps downloadOutdated = false, preserves fileSize = 220_000, no Update available badge
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => requestedPaths.includes('/api/Series/series-detail'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    flushSync();
    expect(target.textContent).not.toContain('Update available');

    const [afterRefresh] = await getBooks(server.id);
    expect(afterRefresh).toMatchObject({
      pages: 25,
      fileSize: 220_000,
      downloadedBytes: 220_000,
      downloadedPages: 25,
      downloadOutdated: false,
    });

    // Reading at spine index 9 records 1x progress (pageNum = 9), not 2.5x
    await saveLocalProgress(
      afterRefresh!,
      'epubcfi(/6/20!/4/2/1:0)',
      '//body/DocFragment[10]/body/p[1]',
      0.4,
      9,
    );
    const pending = await DatabaseActual.getPendingSync(server.id);
    expect(JSON.parse(pending[0]!.payload)).toMatchObject({
      chapterId: 10,
      pageNum: 9,
      bookScrollId: '//body/p[1]',
    });
  });

  it('preserves local CFI at 80% on an outdated 10-chapter copy against remote 40%/48% and strips xpath when adopting remote 22/25', async () => {
    const DatabaseActual = await vi.importActual<typeof DatabaseModule>('../database/database');
    await DatabaseActual.setPreferences(new Map([['syncFurthest', 'true']]));

    const outdatedBook: BookRecord = {
      ...undownloadedBook,
      downloadPath: 'books/server-1-1-10.epub',
      downloadStatus: 'available',
      pages: 25,
      pagesRead: 20,
      fileSize: 150_000,
      remoteFileSize: 220_000,
      downloadedBytes: 150_000,
      downloadedPages: 10,
      downloadOutdated: true,
    };
    await reconcileBooks(server.id, [outdatedBook]);
    // Seed synced local state at DocFragment[8] (80%) with CFI intact
    await saveLocalProgress(
      outdatedBook,
      'epubcfi(/6/16!/4/2/1:0)',
      '//body/DocFragment[8]/body/p[1]',
      0.8,
      7,
    );
    const pending = await DatabaseActual.getPendingSync(server.id);
    await DatabaseActual.confirmSync(
      outdatedBook.id,
      '2026-09-08T00:00:00.000Z',
      pending[0]!.revision,
      pending[0]!.updatedAt,
    );

    verifyDownloadedEpubMock.mockResolvedValue({
      relativePath: outdatedBook.downloadPath!,
      nativeUri: `file:///${outdatedBook.downloadPath}`,
      webViewUrl: 'blob:outdated-10-chapter-epub',
      size: 150_000,
      spineCount: 10,
    });

    let remoteProgressResponse: KavitaProgress = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 12,
      bookScrollId: '//body/DocFragment[12]/body/p[1]',
      lastModifiedUtc: '2026-09-09T00:00:00.000Z',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse(remoteProgressResponse);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(outdatedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(outdatedBook));
      }
      return jsonResponse({});
    });

    const { target, instance } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Case 1: Remote DocFragment[12] (48% of 25) loses to local DocFragment[8] (80% of 10), keeping CFI intact
    openSessionMock.mockClear();
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    expect(openSessionMock.mock.calls[0]?.slice(1, 4)).toEqual([
      'epubcfi(/6/16!/4/2/1:0)',
      '//body/DocFragment[8]/body/p[1]',
      0.8,
    ]);
    expect((await DatabaseActual.getReadingState(outdatedBook.id))?.cfi).toBe(
      'epubcfi(/6/16!/4/2/1:0)',
    );
    await unmount(instance);
    mountedInstances.pop();

    // Case 2: Remote pageNum = 22 of 25 (88% > 80%) wins, clears CFI and omits incompatible xpath so ReaderSession uses displayPercentage(0.88)
    remoteProgressResponse = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 22,
      bookScrollId: '//body/DocFragment[22]/body/p[1]',
      lastModifiedUtc: '2026-09-10T00:00:00.000Z',
    };
    openSessionMock.mockClear();
    const { target: target2 } = await mountLibrary();
    await waitForCondition(() => Boolean(target2.querySelector('[data-book-open]')));
    target2.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    expect(openSessionMock.mock.calls[0]?.slice(1, 4)).toEqual([null, null, 0.88]);
    expect(await DatabaseActual.getReadingState(outdatedBook.id)).toMatchObject({
      cfi: '',
      xpath: null,
      percentage: 0.88,
    });
  });

  it('saves unambiguous sibling EPUBs during downloadBookFileCore so prepareBookOpen opens them offline with zero extra HTTP requests, and cleans up siblings on cancellation', async () => {
    const vol1: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:500:701',
      chapterId: 500,
      fileId: 701,
      fileName: 'Volume-01.epub',
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: false,
      title: 'Omnibus Vol. 1',
      fileSize: 12_000,
      remoteFileSize: 12_000,
    };
    const vol2: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:500:702',
      chapterId: 500,
      fileId: 702,
      fileName: 'Volume-02.epub',
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
      title: 'Omnibus Vol. 2',
      fileSize: 14_000,
      remoteFileSize: 14_000,
    };
    const ambigA: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:500:703',
      chapterId: 500,
      fileId: 703,
      fileName: 'Bonus.epub',
      chapterEpubIndex: 2,
      multiFileChapter: true,
      syncProgress: false,
      title: 'Omnibus Bonus A',
      fileSize: 8_000,
      remoteFileSize: 8_000,
    };
    const ambigB: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:500:704',
      chapterId: 500,
      fileId: 704,
      fileName: 'Bonus.epub',
      chapterEpubIndex: 3,
      multiFileChapter: true,
      syncProgress: false,
      title: 'Omnibus Bonus B',
      fileSize: 8_000,
      remoteFileSize: 8_000,
    };
    await reconcileBooks(server.id, [vol1, vol2, ambigA, ambigB]);

    let httpRequestCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      httpRequestCount += 1;
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(vol1)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: vol1.volumeId,
              chapters: [
                {
                  id: 500,
                  volumeId: vol1.volumeId,
                  title: 'Omnibus',
                  titleName: 'Omnibus',
                  pages: 20,
                  pagesRead: 0,
                  format: 3,
                  files: [
                    { id: 701, filePath: '/library/Volume-01.epub', format: 3, bytes: 12_000 },
                    { id: 702, filePath: '/library/Volume-02.epub', format: 3, bytes: 14_000 },
                    { id: 703, filePath: '/library/disc1/Bonus.epub', format: 3, bytes: 8_000 },
                    { id: 704, filePath: '/library/disc2/Bonus.epub', format: 3, bytes: 8_000 },
                  ],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({});
    });

    downloadEpubMock.mockImplementationOnce(async (_url, _key, primaryFileId) => {
      const siblingTarget = capturedDownloadOptions?.siblingTargets?.[0];
      expect(capturedDownloadOptions?.siblingTargets).toHaveLength(1);
      expect(siblingTarget?.key).toBe(vol2.id);
      expect(siblingTarget?.bookId).toMatch(/^server-1-1-500\.file-702\.dl-[a-z0-9-]+$/i);
      const primaryPath = `books/${primaryFileId}.epub`;
      const siblingPath = `books/${siblingTarget!.bookId}.epub`;
      return {
        relativePath: primaryPath,
        nativeUri: `file:///${primaryPath}`,
        webViewUrl: `https://localhost/_capacitor_file_/${primaryPath}`,
        size: 12_000,
        transferredSize: 12_000,
        spineCount: 10,
        siblings: [
          {
            key: vol2.id,
            relativePath: siblingPath,
            nativeUri: `file:///${siblingPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${siblingPath}`,
            size: 14_000,
            transferredSize: 14_000,
            spineCount: 12,
          },
        ],
      };
    });

    const { target, instance } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 4);

    // 1. Open Vol. 1 online -> downloads once, extracts and persists unambiguous sibling Vol. 2, skips ambiguous Bonus A/B
    const findOpenButton = (title: string) =>
      [...target.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find((btn) =>
        btn.getAttribute('aria-label')?.includes(title),
      );
    findOpenButton(vol1.title)!.click();
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    expect(downloadEpubMock).toHaveBeenCalledTimes(1);

    const storedAfterDownload = await getBooks(server.id);
    const savedVol1 = storedAfterDownload.find((b) => b.id === vol1.id);
    const savedVol2 = storedAfterDownload.find((b) => b.id === vol2.id);
    const savedAmbigA = storedAfterDownload.find((b) => b.id === ambigA.id);
    const savedAmbigB = storedAfterDownload.find((b) => b.id === ambigB.id);
    expect(savedVol1?.downloadPath).toMatch(
      /^books\/server-1-1-500\.file-701\.dl-[a-z0-9-]+\.epub$/i,
    );
    expect(savedVol2?.downloadPath).toMatch(
      /^books\/server-1-1-500\.file-702\.dl-[a-z0-9-]+\.epub$/i,
    );
    expect(savedVol2?.downloadStatus).toBe('available');
    expect(savedVol2?.downloadOutdated).toBe(false);
    expect(savedVol2?.downloadedPages).toBe(12);
    expect(savedAmbigA?.downloadPath).toBeNull();
    expect(savedAmbigB?.downloadPath).toBeNull();

    // Unmount and remount completely offline to verify persisted sibling opens offline with zero network calls
    await unmount(instance);
    mountedInstances.pop();

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    downloadEpubMock.mockClear();
    verifyDownloadedEpubMock.mockClear();
    openSessionMock.mockClear();
    httpRequestCount = 0;

    const { target: offlineTarget, instance: offlineInstance } = await mountLibrary();
    await waitForCondition(() => offlineTarget.querySelectorAll('[data-book-open]').length === 4);
    const findOfflineOpenButton = (title: string) =>
      [...offlineTarget.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find((btn) =>
        btn.getAttribute('aria-label')?.includes(title),
      );

    // 2. Open sibling Vol. 2 while offline -> prepareBookOpen verifies saved file locally with ZERO HTTP requests or transfers
    findOfflineOpenButton(vol2.title)!.click();
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    expect(downloadEpubMock).not.toHaveBeenCalled();
    expect(httpRequestCount).toBe(0);
    expect(verifyDownloadedEpubMock).toHaveBeenCalledWith(savedVol2!.downloadPath);

    await unmount(offlineInstance);
    mountedInstances.pop();

    // 3. Unmounting / cancelling mid-persistence deletes both primary and sibling files so zero orphans remain
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    const cancelVol1: BookRecord = {
      ...vol1,
      id: 'server-1:1:600:801',
      chapterId: 600,
      fileId: 801,
      title: 'Cancel Chapter Vol. 1',
      downloadPath: null,
      downloadStatus: 'none',
    };
    const cancelVol2: BookRecord = {
      ...vol2,
      id: 'server-1:1:600:802',
      chapterId: 600,
      fileId: 802,
      title: 'Cancel Chapter Vol. 2',
      downloadPath: null,
      downloadStatus: 'none',
    };
    await reconcileBooks(server.id, [cancelVol1, cancelVol2]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(cancelVol1)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: cancelVol1.volumeId,
              chapters: [
                {
                  id: 600,
                  volumeId: cancelVol1.volumeId,
                  title: 'Cancel Chapter',
                  titleName: 'Cancel Chapter',
                  pages: 20,
                  pagesRead: 0,
                  format: 3,
                  files: [
                    { id: 801, filePath: '/library/Volume-01.epub', format: 3, bytes: 12_000 },
                    { id: 802, filePath: '/library/Volume-02.epub', format: 3, bytes: 14_000 },
                  ],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({});
    });
    deleteDownloadedEpubMock.mockClear();

    let cancelledPrimaryPath = '';
    let cancelledSiblingPath = '';
    commitDownloadBeforeMockResult = true;
    downloadEpubMock.mockImplementationOnce(async (_url, _key, primaryFileId) => {
      const sib = capturedDownloadOptions?.siblingTargets?.[0];
      cancelledPrimaryPath = `books/${primaryFileId}.epub`;
      cancelledSiblingPath = `books/${sib!.bookId}.epub`;
      return {
        relativePath: cancelledPrimaryPath,
        nativeUri: `file:///${cancelledPrimaryPath}`,
        webViewUrl: `https://localhost/_capacitor_file_/${cancelledPrimaryPath}`,
        size: 12_000,
        transferredSize: 12_000,
        siblings: [
          {
            key: cancelVol2.id,
            relativePath: cancelledSiblingPath,
            nativeUri: `file:///${cancelledSiblingPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${cancelledSiblingPath}`,
            size: 14_000,
            transferredSize: 14_000,
          },
        ],
      };
    });

    const { target: targetCancel, instance: instanceCancel } = await mountLibrary();
    await waitForCondition(() =>
      [...targetCancel.querySelectorAll<HTMLButtonElement>('[data-book-open]')].some((btn) =>
        btn.getAttribute('aria-label')?.includes(cancelVol1.title),
      ),
    );

    const DatabaseActual = await vi.importActual<typeof DatabaseModule>('../database/database');
    markDownloadedOverride.fn = async (bookId, path, size, baseline) => {
      await DatabaseActual.markDownloaded(bookId, path, size, baseline);
      if (bookId === cancelVol1.id) {
        await unmount(instanceCancel);
        mountedInstances.pop();
      }
    };

    const openCancelBtn = [
      ...targetCancel.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ].find((btn) => btn.getAttribute('aria-label')?.includes(cancelVol1.title));
    openCancelBtn!.click();

    await waitForCondition(
      () =>
        deleteDownloadedEpubMock.mock.calls.some(([p]) => p === cancelledPrimaryPath) &&
        deleteDownloadedEpubMock.mock.calls.some(([p]) => p === cancelledSiblingPath),
    );
    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith(cancelledPrimaryPath);
    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith(cancelledSiblingPath);
  });

  it('defers deleting an outdated sibling cached EPUB until batch commit and restores the cached copy on cancellation or later failure', async () => {
    const oldCachedSiblingPath = 'books/server-1-1-700.file-902.dl-oldcached.epub';
    const vol1: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:700:901',
      chapterId: 700,
      fileId: 901,
      fileName: 'Volume-01.epub',
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: false,
      title: 'Cached Rollback Vol. 1',
      pages: 10,
      fileSize: 12_000,
      remoteFileSize: 12_000,
    };
    const vol2CachedOutdated: BookRecord = {
      ...vol1,
      id: 'server-1:1:700:902',
      fileId: 902,
      fileName: 'Volume-02.epub',
      chapterEpubIndex: 1,
      title: 'Cached Rollback Vol. 2',
      pages: 12,
      fileSize: 10_000,
      remoteFileSize: 14_000,
      downloadedBytes: 10_000,
      downloadedPages: 9,
      downloadOutdated: true,
      downloadPath: oldCachedSiblingPath,
      downloadStatus: 'available',
      hasLocalData: true,
    };
    const vol3Undownloaded: BookRecord = {
      ...vol1,
      id: 'server-1:1:700:903',
      fileId: 903,
      fileName: 'Volume-03.epub',
      chapterEpubIndex: 2,
      title: 'Cached Rollback Vol. 3',
      pages: 15,
      fileSize: 16_000,
      remoteFileSize: 16_000,
    };
    await reconcileBooks(server.id, [vol1, vol2CachedOutdated]);
    // Re-apply outdated cached download metadata on vol2 after initial catalog insert
    const DatabaseActual = await vi.importActual<typeof DatabaseModule>('../database/database');
    await DatabaseActual.markDownloaded(vol2CachedOutdated.id, oldCachedSiblingPath, 10_000, {
      downloadedBytes: 10_000,
      downloadedPages: 9,
    });
    await reconcileBooks(server.id, [
      vol1,
      { ...vol2CachedOutdated, fileSize: 14_000, remoteFileSize: 14_000, pages: 12 },
      vol3Undownloaded,
    ]);

    const preCheck = (await getBooks(server.id)).find((b) => b.id === vol2CachedOutdated.id);
    expect(preCheck).toMatchObject({
      downloadPath: oldCachedSiblingPath,
      downloadStatus: 'available',
      fileSize: 10_000,
      remoteFileSize: 14_000,
      downloadedBytes: 10_000,
      downloadedPages: 9,
      pages: 12,
      downloadOutdated: true,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(vol1)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: vol1.volumeId,
              chapters: [
                {
                  id: 700,
                  volumeId: vol1.volumeId,
                  title: 'Cached Rollback',
                  titleName: 'Cached Rollback',
                  pages: 37,
                  pagesRead: 0,
                  format: 3,
                  files: [
                    { id: 901, filePath: '/library/Volume-01.epub', format: 3, bytes: 12_000 },
                    { id: 902, filePath: '/library/Volume-02.epub', format: 3, bytes: 14_000 },
                    { id: 903, filePath: '/library/Volume-03.epub', format: 3, bytes: 16_000 },
                  ],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({});
    });

    // 1. Cancellation AFTER outdated Vol. 2 has already called markDownloaded with its replacement file
    //    (right before Vol. 3 is persisted): oldCachedSiblingPath is NEVER deleted and Vol. 2 rolls back
    //    to oldCachedSiblingPath in storage.
    deleteDownloadedEpubMock.mockClear();
    let attempt1PrimaryPath = '';
    let attempt1Vol2NewPath = '';
    let attempt1Vol3NewPath = '';
    commitDownloadBeforeMockResult = true;
    downloadEpubMock.mockImplementationOnce(async (_url, _key, primaryFileId) => {
      const sibVol2 = capturedDownloadOptions?.siblingTargets?.find(
        (t) => t.key === vol2CachedOutdated.id,
      );
      const sibVol3 = capturedDownloadOptions?.siblingTargets?.find(
        (t) => t.key === vol3Undownloaded.id,
      );
      expect(sibVol2).toBeDefined();
      expect(sibVol3).toBeDefined();
      attempt1PrimaryPath = `books/${primaryFileId}.epub`;
      attempt1Vol2NewPath = `books/${sibVol2!.bookId}.epub`;
      attempt1Vol3NewPath = `books/${sibVol3!.bookId}.epub`;
      return {
        relativePath: attempt1PrimaryPath,
        nativeUri: `file:///${attempt1PrimaryPath}`,
        webViewUrl: `https://localhost/_capacitor_file_/${attempt1PrimaryPath}`,
        size: 12_000,
        transferredSize: 12_000,
        spineCount: 10,
        siblings: [
          {
            key: vol2CachedOutdated.id,
            relativePath: attempt1Vol2NewPath,
            nativeUri: `file:///${attempt1Vol2NewPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${attempt1Vol2NewPath}`,
            size: 14_000,
            transferredSize: 14_000,
            spineCount: 12,
          },
          {
            key: vol3Undownloaded.id,
            relativePath: attempt1Vol3NewPath,
            nativeUri: `file:///${attempt1Vol3NewPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${attempt1Vol3NewPath}`,
            size: 16_000,
            transferredSize: 16_000,
            spineCount: 15,
          },
        ],
      };
    });

    const { target: target1, instance: instance1 } = await mountLibrary();
    await waitForCondition(() => target1.querySelectorAll('[data-book-open]').length === 3);

    let sawVol2ReplacementBeforeCancel = false;
    markDownloadedOverride.fn = async (bookId, path, size, baseline) => {
      await DatabaseActual.markDownloaded(bookId, path, size, baseline);
      if (bookId === vol2CachedOutdated.id && path === attempt1Vol2NewPath) {
        sawVol2ReplacementBeforeCancel = true;
        // Old cached file must NOT have been deleted when Vol. 2's markDownloaded completed!
        expect(deleteDownloadedEpubMock).not.toHaveBeenCalledWith(oldCachedSiblingPath);
        await unmount(instance1);
        mountedInstances.pop();
      }
    };

    const clickOpenByTitle = (root: HTMLElement, title: string) => {
      const btn = [...root.querySelectorAll<HTMLButtonElement>('[data-book-open]')].find((el) =>
        el.getAttribute('aria-label')?.includes(title),
      );
      btn!.click();
    };
    clickOpenByTitle(target1, vol1.title);

    await waitForCondition(
      () =>
        sawVol2ReplacementBeforeCancel &&
        deleteDownloadedEpubMock.mock.calls.some(([p]) => p === attempt1PrimaryPath) &&
        deleteDownloadedEpubMock.mock.calls.some(([p]) => p === attempt1Vol2NewPath) &&
        deleteDownloadedEpubMock.mock.calls.some(([p]) => p === attempt1Vol3NewPath),
    );
    markDownloadedOverride.fn = null;

    expect(deleteDownloadedEpubMock).not.toHaveBeenCalledWith(oldCachedSiblingPath);
    const afterCancelBooks = await getBooks(server.id);
    expect(afterCancelBooks.find((b) => b.id === vol1.id)?.downloadPath).toBeNull();
    expect(afterCancelBooks.find((b) => b.id === vol3Undownloaded.id)?.downloadPath).toBeNull();
    expect(afterCancelBooks.find((b) => b.id === vol2CachedOutdated.id)).toMatchObject({
      downloadPath: oldCachedSiblingPath,
      downloadStatus: 'available',
      fileSize: 10_000,
      remoteFileSize: 14_000,
      downloadedBytes: 10_000,
      downloadedPages: 9,
      pages: 12,
      downloadOutdated: true,
    });

    // 2. Storage failure when updating Vol. 2 (including partial write before throw):
    //    Vol. 2's replacement file is cleaned up while oldCachedSiblingPath stays intact and active.
    deleteDownloadedEpubMock.mockClear();
    let attempt2PrimaryPath = '';
    let attempt2Vol2NewPath = '';
    let attempt2Vol3NewPath = '';
    downloadEpubMock.mockImplementationOnce(async (_url, _key, primaryFileId) => {
      const sibVol2 = capturedDownloadOptions?.siblingTargets?.find(
        (t) => t.key === vol2CachedOutdated.id,
      );
      const sibVol3 = capturedDownloadOptions?.siblingTargets?.find(
        (t) => t.key === vol3Undownloaded.id,
      );
      attempt2PrimaryPath = `books/${primaryFileId}.epub`;
      attempt2Vol2NewPath = `books/${sibVol2!.bookId}.epub`;
      attempt2Vol3NewPath = `books/${sibVol3!.bookId}.epub`;
      return {
        relativePath: attempt2PrimaryPath,
        nativeUri: `file:///${attempt2PrimaryPath}`,
        webViewUrl: `https://localhost/_capacitor_file_/${attempt2PrimaryPath}`,
        size: 12_000,
        transferredSize: 12_000,
        spineCount: 10,
        siblings: [
          {
            key: vol2CachedOutdated.id,
            relativePath: attempt2Vol2NewPath,
            nativeUri: `file:///${attempt2Vol2NewPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${attempt2Vol2NewPath}`,
            size: 14_000,
            transferredSize: 14_000,
            spineCount: 12,
          },
          {
            key: vol3Undownloaded.id,
            relativePath: attempt2Vol3NewPath,
            nativeUri: `file:///${attempt2Vol3NewPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${attempt2Vol3NewPath}`,
            size: 16_000,
            transferredSize: 16_000,
            spineCount: 15,
          },
        ],
      };
    });

    markDownloadedOverride.fn = async (bookId, path, size, baseline) => {
      if (bookId === vol2CachedOutdated.id && path === attempt2Vol2NewPath) {
        // Simulate partial write followed by failure before returning
        await DatabaseActual.markDownloaded(bookId, path, size, baseline);
        throw new Error('SQLITE_FULL');
      }
      return DatabaseActual.markDownloaded(bookId, path, size, baseline);
    };

    const { target: target2, instance: instance2 } = await mountLibrary();
    await waitForCondition(() => target2.querySelectorAll('[data-book-open]').length === 3);
    openSessionMock.mockClear();
    clickOpenByTitle(target2, vol1.title);
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    markDownloadedOverride.fn = null;

    expect(deleteDownloadedEpubMock).toHaveBeenCalledWith(attempt2Vol2NewPath);
    expect(deleteDownloadedEpubMock).not.toHaveBeenCalledWith(oldCachedSiblingPath);
    const afterSiblingFailBooks = await getBooks(server.id);
    expect(afterSiblingFailBooks.find((b) => b.id === vol1.id)?.downloadPath).toBe(
      attempt2PrimaryPath,
    );
    expect(afterSiblingFailBooks.find((b) => b.id === vol3Undownloaded.id)?.downloadPath).toBe(
      attempt2Vol3NewPath,
    );
    expect(afterSiblingFailBooks.find((b) => b.id === vol2CachedOutdated.id)).toMatchObject({
      downloadPath: oldCachedSiblingPath,
      downloadStatus: 'available',
      fileSize: 10_000,
      remoteFileSize: 14_000,
      downloadedBytes: 10_000,
      downloadedPages: 9,
      downloadOutdated: true,
    });

    await unmount(instance2);
    mountedInstances.pop();

    // 3. Successful batch publication: oldCachedSiblingPath is deleted ONLY after the batch commits.
    await DatabaseActual.removeDownload(vol1.id);
    deleteDownloadedEpubMock.mockClear();
    const events: string[] = [];
    let attempt3PrimaryPath = '';
    let attempt3Vol2NewPath = '';
    downloadEpubMock.mockImplementationOnce(async (_url, _key, primaryFileId) => {
      const sibVol2 = capturedDownloadOptions?.siblingTargets?.find(
        (t) => t.key === vol2CachedOutdated.id,
      );
      expect(sibVol2).toBeDefined();
      attempt3PrimaryPath = `books/${primaryFileId}.epub`;
      attempt3Vol2NewPath = `books/${sibVol2!.bookId}.epub`;
      return {
        relativePath: attempt3PrimaryPath,
        nativeUri: `file:///${attempt3PrimaryPath}`,
        webViewUrl: `https://localhost/_capacitor_file_/${attempt3PrimaryPath}`,
        size: 12_000,
        transferredSize: 12_000,
        spineCount: 10,
        siblings: [
          {
            key: vol2CachedOutdated.id,
            relativePath: attempt3Vol2NewPath,
            nativeUri: `file:///${attempt3Vol2NewPath}`,
            webViewUrl: `https://localhost/_capacitor_file_/${attempt3Vol2NewPath}`,
            size: 14_000,
            transferredSize: 14_000,
            spineCount: 12,
          },
        ],
      };
    });

    markDownloadedOverride.fn = async (bookId, path, size, baseline) => {
      events.push(`mark:${bookId}:${path}`);
      return DatabaseActual.markDownloaded(bookId, path, size, baseline);
    };
    deleteDownloadedEpubMock.mockImplementation(async (path) => {
      events.push(`delete:${path}`);
    });

    const { target: target3 } = await mountLibrary();
    await waitForCondition(() => target3.querySelectorAll('[data-book-open]').length === 3);
    openSessionMock.mockClear();
    clickOpenByTitle(target3, vol1.title);
    await waitForCondition(() => openSessionMock.mock.calls.length === 1);
    markDownloadedOverride.fn = null;
    deleteDownloadedEpubMock.mockReset();

    const markVol2Idx = events.indexOf(`mark:${vol2CachedOutdated.id}:${attempt3Vol2NewPath}`);
    const deleteOldIdx = events.indexOf(`delete:${oldCachedSiblingPath}`);
    expect(markVol2Idx).toBeGreaterThan(0);
    expect(deleteOldIdx).toBeGreaterThan(markVol2Idx);

    const committedBooks = await getBooks(server.id);
    expect(committedBooks.find((b) => b.id === vol2CachedOutdated.id)).toMatchObject({
      downloadPath: attempt3Vol2NewPath,
      downloadStatus: 'available',
      fileSize: 14_000,
      remoteFileSize: 14_000,
      downloadedBytes: 14_000,
      downloadedPages: 12,
      downloadOutdated: false,
    });
  });

  it('pins sticky Open offline outside libraryChrome during concurrent downloads, marks opening card busy, and marks Kavita unreachable on unrelated probe timeout', async () => {
    const downloadingBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:10',
      seriesId: 1,
      chapterId: 10,
      title: 'Background Download Book',
      downloadPath: null,
      downloadStatus: 'none',
    };
    const downloadedBookA: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:20',
      seriesId: 2,
      chapterId: 20,
      title: 'Downloaded Book Alpha',
      downloadPath: 'books/server-1-2-20.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    const downloadedBookB: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:3:30',
      seriesId: 3,
      chapterId: 30,
      title: 'Downloaded Book Beta',
      downloadPath: 'books/server-1-3-30.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    await reconcileBooks(server.id, [downloadingBook, downloadedBookA, downloadedBookB]);

    const downloadStarted = deferred<void>();
    const downloadGate = deferred<DownloadedBookFile>();
    downloadEpubMock.mockImplementationOnce(async () => {
      downloadStarted.resolve();
      return downloadGate.promise;
    });
    verifyDownloadedEpubMock.mockImplementation(async (path) => ({
      relativePath: path,
      nativeUri: `file:///${path}`,
      webViewUrl: `blob:${path}`,
      size: 2048,
    }));

    const progressSignals: Array<{ chapterId: string | null; signal?: AbortSignal | undefined }> =
      [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/Reader/get-progress') {
        progressSignals.push({
          chapterId: url.searchParams.get('chapterId'),
          signal: init?.signal ?? undefined,
        });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          seriesListItem(downloadingBook),
          seriesListItem(downloadedBookA),
          seriesListItem(downloadedBookB),
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        const book =
          seriesId === 2 ? downloadedBookA : seriesId === 3 ? downloadedBookB : downloadingBook;
        return jsonResponse(seriesDetailPayload(book));
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 3);

    // Start a background download via the Book Actions menu on downloadingBook.
    const downloadCard = target.querySelector<HTMLElement>(
      `article[data-book-id="${downloadingBook.id}"]`,
    )!;
    downloadCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();
    const downloadMenuButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Download for offline'),
    );
    expect(downloadMenuButton).toBeDefined();
    downloadMenuButton!.click();
    flushSync();
    await downloadStarted.promise;

    const main = target.querySelector<HTMLElement>('main')!;
    const libraryChrome = main.firstElementChild as HTMLElement;
    const stickyContainer = main.querySelector<HTMLElement>('[data-sticky-banners]')!;
    expect(stickyContainer).not.toBeNull();
    expect(libraryChrome.contains(stickyContainer)).toBe(false);
    expect(stickyContainer.className).toContain('sticky');
    expect(stickyContainer.className).toContain('top-0');
    expect(stickyContainer.className).toContain('z-20');
    expect(stickyContainer.querySelector('[data-banner="active-download"]')).not.toBeNull();
    expect(stickyContainer.querySelector('[data-banner="opening-book"]')).toBeNull();

    // Tap downloadedBookA while downloadingBook is actively downloading ->
    // sticky Open offline banner appears alongside active-download, and card A is aria-busy with [data-opening-indicator].
    const cardA = target.querySelector<HTMLElement>(
      `article[data-book-id="${downloadedBookA.id}"]`,
    )!;
    cardA.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(() =>
      Boolean(
        [...stickyContainer.querySelectorAll<HTMLButtonElement>('button')].find(
          (btn) => btn.textContent?.trim() === 'Open offline',
        ),
      ),
    );
    expect(stickyContainer.querySelector('[data-banner="opening-book"]')).not.toBeNull();
    expect(cardA.getAttribute('aria-busy')).toBe('true');
    expect(cardA.querySelector('[data-opening-indicator]')).not.toBeNull();
    expect(stickyContainer.querySelector('[data-banner="active-download"]')).not.toBeNull();
    const openOfflineBtn = [...stickyContainer.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Open offline',
    );
    expect(openOfflineBtn).toBeDefined();

    // Tapping downloadedBookB while downloadedBookA is stalled cancels A's probe without aborting downloadingBook's download.
    const cardB = target.querySelector<HTMLElement>(
      `article[data-book-id="${downloadedBookB.id}"]`,
    )!;
    cardB.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(() => progressSignals.length >= 2);
    expect(progressSignals[0]?.chapterId).toBe('20');
    expect(progressSignals[0]?.signal?.aborted).toBe(true);
    expect(progressSignals[1]?.chapterId).toBe('30');
    expect(cardA.getAttribute('aria-busy')).toBeNull();
    expect(cardA.querySelector('[data-opening-indicator]')).toBeNull();
    expect(cardB.getAttribute('aria-busy')).toBe('true');
    expect(cardB.querySelector('[data-opening-indicator]')).not.toBeNull();
    expect(stickyContainer.querySelector('[data-banner="active-download"]')).not.toBeNull();

    // Clicking Open offline opens downloadedBookB immediately.
    const openOfflineBtnB = [...stickyContainer.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Open offline',
    )!;
    openOfflineBtnB.click();
    await waitForCondition(() => openedBookUrls.includes(`blob:${downloadedBookB.downloadPath}`));

    // Finish background download so cleanup settles cleanly.
    downloadGate.resolve(downloadedFileFixture);
  });

  it('marks Kavita unreachable when a downloaded book probe times out while another book is downloading', async () => {
    const downloadingBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:1:10',
      seriesId: 1,
      chapterId: 10,
      title: 'Background Download Book',
      downloadPath: null,
      downloadStatus: 'none',
    };
    const downloadedBook: BookRecord = {
      ...undownloadedBook,
      id: 'server-1:2:20',
      seriesId: 2,
      chapterId: 20,
      title: 'Downloaded Timeout Book',
      downloadPath: 'books/server-1-2-20.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    await reconcileBooks(server.id, [downloadingBook, downloadedBook]);

    const downloadStarted = deferred<void>();
    const downloadGate = deferred<DownloadedBookFile>();
    downloadEpubMock.mockImplementationOnce(async () => {
      downloadStarted.resolve();
      return downloadGate.promise;
    });
    verifyDownloadedEpubMock.mockResolvedValue({
      relativePath: downloadedBook.downloadPath!,
      nativeUri: `file:///${downloadedBook.downloadPath}`,
      webViewUrl: `blob:${downloadedBook.downloadPath}`,
      size: 2048,
    });

    let progressFetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/Reader/get-progress') {
        progressFetchCount += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(downloadingBook), seriesListItem(downloadedBook)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetailPayload(seriesId === 2 ? downloadedBook : downloadingBook));
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);

    // Start background download on downloadingBook.
    target
      .querySelector<HTMLElement>(
        `article[data-book-id="${downloadingBook.id}"] [data-book-actions]`,
      )!
      .click();
    flushSync();
    const downloadMenuButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Download for offline'),
    )!;
    downloadMenuButton.click();
    flushSync();
    await downloadStarted.promise;

    // Open downloadedBook while downloadingBook is downloading; advance past 1,500ms timeout.
    vi.useFakeTimers();
    target
      .querySelector<HTMLButtonElement>(
        `article[data-book-id="${downloadedBook.id}"] [data-book-open]`,
      )!
      .click();
    flushSync();

    await vi.advanceTimersByTimeAsync(1_600);
    vi.useRealTimers();

    await waitForCondition(() => openedBookUrls.includes(`blob:${downloadedBook.downloadPath}`));
    expect(progressFetchCount).toBe(1);

    // Close Reader and reopen downloadedBook: Kavita was marked unreachable, so no second stalled probe is sent.
    await waitForCondition(() =>
      Boolean(
        target.querySelector<HTMLButtonElement>(
          'button[aria-label="Back to library"], button[aria-label="Show reading controls"]',
        ),
      ),
    );
    const showControlsButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Show reading controls"]',
    );
    if (showControlsButton) {
      showControlsButton.click();
      flushSync();
    }
    await waitForCondition(() =>
      Boolean(target.querySelector<HTMLButtonElement>('button[aria-label="Back to library"]')),
    );
    const backButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to library"]',
    );
    expect(backButton).toBeDefined();
    backButton!.click();
    flushSync();
    await waitForCondition(() => target.querySelectorAll('[data-book-open]').length === 2);

    target
      .querySelector<HTMLButtonElement>(
        `article[data-book-id="${downloadedBook.id}"] [data-book-open]`,
      )!
      .click();
    flushSync();
    await waitForCondition(() => openedBookUrls.length === 2);
    expect(progressFetchCount).toBe(1);

    downloadGate.resolve(downloadedFileFixture);
  });
});
