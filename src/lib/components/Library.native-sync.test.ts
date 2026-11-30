// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpOptions, HttpResponse } from '@capacitor/core';
import type * as DatabaseModule from '../database/database';
import type { BookRecord, PendingSyncItem, ServerConfig } from '../database/database';
import type * as ThemesModule from '../themes/themes';

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
let networkConnected = true;
let webViewOnline = true;

const mocks = vi.hoisted(() => ({
  capacitorHttpRequest: vi.fn<(options: HttpOptions) => Promise<HttpResponse>>(),
  books: [] as BookRecord[],
  pendingQueue: [] as PendingSyncItem[],
  getPreferences: vi.fn<typeof DatabaseModule.getPreferences>(
    async () => new Map<string, string>(),
  ),
  getBooks: vi.fn<typeof DatabaseModule.getBooks>(async () => [] as BookRecord[]),
  getSyncStatus: vi.fn<typeof DatabaseModule.getSyncStatus>(async () => ({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  })),
  getPendingSync: vi.fn<typeof DatabaseModule.getPendingSync>(async () => [] as PendingSyncItem[]),
  confirmSync: vi.fn<typeof DatabaseModule.confirmSync>(async () => undefined),
  markSyncFailure: vi.fn<typeof DatabaseModule.markSyncFailure>(async () => undefined),
  reconcileBooks: vi.fn<typeof DatabaseModule.reconcileBooks>(async () => new Map()),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
  },
  CapacitorHttp: {
    get: vi.fn(),
    request: (options: HttpOptions) => mocks.capacitorHttpRequest(options),
  },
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
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'capacitor://cover'),
  clearCoverCache: vi.fn(async () => undefined),
  clearDownloadedBooks: vi.fn(async () => undefined),
  cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
  deleteDownloadedEpub: vi.fn(async () => undefined),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: mocks.getPreferences,
    getBooks: mocks.getBooks,
    getSyncStatus: mocks.getSyncStatus,
    getPendingSync: mocks.getPendingSync,
    confirmSync: mocks.confirmSync,
    markSyncFailure: mocks.markSyncFailure,
    reconcileBooks: mocks.reconcileBooks,
  };
});

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

const seededBook: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'Turnleaf CI EPUB',
  author: 'Ursula K. Le Guin',
  series: null,
  descriptionHtml: null,
  format: 'epub',
  pages: 2,
  pagesRead: 1,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: '2026-09-01T01:00:00.000Z',
  downloadPath: 'books/book-1.epub',
  downloadStatus: 'available',
  fileSize: 2048,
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

function seriesListItem(pagesRead = 1) {
  return {
    id: 1,
    libraryId: 1,
    name: seededBook.title,
    format: 3,
    pages: 2,
    pagesRead,
  };
}

function seriesDetailPayload(pagesRead = 1) {
  return {
    volumes: [
      {
        id: 1,
        chapters: [
          {
            id: 10,
            volumeId: 1,
            title: seededBook.title,
            titleName: seededBook.title,
            pages: 2,
            pagesRead,
            format: 3,
            files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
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
    await new Promise((resolve) => setTimeout(resolve, 10));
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
      apiKey: 'turnleaf-ci-only',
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

beforeEach(() => {
  networkConnected = true;
  webViewOnline = true;
  networkListeners.clear();
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => webViewOnline,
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

  mocks.books = [{ ...seededBook }];
  mocks.pendingQueue = [
    {
      bookId: seededBook.id,
      payload: JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        pageNum: 1,
        bookScrollId: '//body/DocFragment[2]/body/h1[1]',
      }),
      revision: 1,
      updatedAt: '2026-09-01T01:00:00.000Z',
    },
  ];

  mocks.capacitorHttpRequest.mockReset();
  mocks.getPreferences.mockReset().mockResolvedValue(new Map());
  mocks.getBooks.mockReset().mockImplementation(async () => mocks.books.map((b) => ({ ...b })));
  mocks.getSyncStatus.mockReset().mockImplementation(async () => ({
    pendingCount: mocks.pendingQueue.length,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  }));
  mocks.getPendingSync.mockReset().mockImplementation(async () => [...mocks.pendingQueue]);
  mocks.confirmSync.mockReset().mockImplementation(async (bookId: string) => {
    mocks.pendingQueue = mocks.pendingQueue.filter((item) => item.bookId !== bookId);
  });
  mocks.markSyncFailure.mockReset().mockResolvedValue(undefined);
  mocks.reconcileBooks.mockReset().mockImplementation(async (_serverId: string, nextBooks) => {
    mocks.books = nextBooks.map((b) => ({ ...b }));
    return new Map();
  });
});

afterEach(async () => {
  for (const instance of mountedInstances.splice(0)) {
    await unmount(instance);
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.useRealTimers();
});

describe('Library native WebView connectivity synchronization', () => {
  it('waits for WebView navigator.onLine before uploading queued progress or refreshing on reconnect', async () => {
    networkConnected = false;
    webViewOnline = false;

    const requestedPaths: string[] = [];
    mocks.capacitorHttpRequest.mockImplementation(async (options) => {
      const path = new URL(options.url).pathname;
      requestedPaths.push(path);
      if (path === '/api/Reader/progress') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: {},
        };
      }
      if (path === '/api/Series/v2') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: [seriesListItem(1)],
        };
      }
      if (path === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: seriesDetailPayload(1),
        };
      }
      return { status: 200, headers: {}, url: options.url, data: {} };
    });

    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(requestedPaths).toEqual([]);

    // Android ConnectivityManager reports Wi-Fi and mobile data connected while WebView navigator.onLine is still false
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
      listener({ connected: true, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(requestedPaths).toEqual([]);
    expect(mocks.markSyncFailure).not.toHaveBeenCalled();
    expect(mocks.pendingQueue).toHaveLength(1);

    // WebView flips navigator.onLine to true and dispatches window 'online'
    webViewOnline = true;
    window.dispatchEvent(new Event('online'));
    flushSync();

    await waitForCondition(() => mocks.pendingQueue.length === 0);
    await waitForCondition(() => requestedPaths.includes('/api/Series/series-detail'));

    expect(requestedPaths.filter((p) => p === '/api/Reader/progress')).toHaveLength(1);
    expect(requestedPaths.filter((p) => p === '/api/Series/v2')).toHaveLength(1);
    expect(mocks.confirmSync).toHaveBeenCalledOnce();
    expect(mocks.markSyncFailure).not.toHaveBeenCalled();

    // Additional connected / online events while already online must not trigger duplicate refreshes
    window.dispatchEvent(new Event('online'));
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requestedPaths.filter((p) => p === '/api/Series/v2')).toHaveLength(1);
  });

  it('recovers native reconnect via fallback poll even if WebView updates navigator.onLine without an online event', async () => {
    networkConnected = false;
    webViewOnline = false;

    const requestedPaths: string[] = [];
    mocks.capacitorHttpRequest.mockImplementation(async (options) => {
      const path = new URL(options.url).pathname;
      requestedPaths.push(path);
      if (path === '/api/Series/v2') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: [seriesListItem(1)],
        };
      }
      if (path === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: seriesDetailPayload(1),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        url: options.url,
        data: {},
      };
    });

    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 25));

    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(requestedPaths).toEqual([]);

    // Silent navigator.onLine flip without window 'online' event
    webViewOnline = true;

    await waitForCondition(() => mocks.pendingQueue.length === 0, 1_500);
    await waitForCondition(() => requestedPaths.includes('/api/Series/series-detail'), 1_500);

    expect(requestedPaths.filter((p) => p === '/api/Reader/progress')).toHaveLength(1);
    expect(requestedPaths.filter((p) => p === '/api/Series/v2')).toHaveLength(1);
  });

  it('aborts in-flight native catalog refresh immediately when WebView transitions offline before plugin status updates', async () => {
    mocks.pendingQueue = [];
    const detailStarted = deferred<void>();
    const releaseDetail = deferred<void>();

    mocks.capacitorHttpRequest.mockImplementation(async (options) => {
      const path = new URL(options.url).pathname;
      if (path === '/api/Series/v2') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: [seriesListItem(1)],
        };
      }
      if (path === '/api/Series/series-detail') {
        detailStarted.resolve();
        await releaseDetail.promise;
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url: options.url,
          data: seriesDetailPayload(1),
        };
      }
      return { status: 200, headers: {}, url: options.url, data: {} };
    });

    const { target } = await mountLibrary();
    await detailStarted.promise;

    webViewOnline = false;
    window.dispatchEvent(new Event('offline'));
    flushSync();

    releaseDetail.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(mocks.reconcileBooks).not.toHaveBeenCalled();
    expect(target.textContent).toContain('No network connection. Showing your saved library.');
  });
});
