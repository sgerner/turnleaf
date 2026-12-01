// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as ThemesModule from '../themes/themes';
import type * as DatabaseModule from '../database/database';
import {
  reconcileBooks,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
let networkConnected = true;
let isNativePlatform = false;
let inDatabaseCall = false;

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => isNativePlatform && !inDatabaseCall,
    getPlatform: () => (isNativePlatform ? 'android' : 'web'),
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  const wrap = <Args extends unknown[], Return>(
    fn: (...args: Args) => Promise<Return>,
  ): ((...args: Args) => Promise<Return>) => {
    return async (...args: Args) => {
      inDatabaseCall = true;
      try {
        return await fn(...args);
      } finally {
        inDatabaseCall = false;
      }
    };
  };
  return {
    ...actual,
    openDatabase: wrap(actual.openDatabase),
    getServer: wrap(actual.getServer),
    saveServer: wrap(actual.saveServer),
    removeServer: wrap(actual.removeServer),
    getBooks: wrap(actual.getBooks),
    getBookById: wrap(actual.getBookById),
    reconcileBooks: wrap(actual.reconcileBooks),
    getPreferences: wrap(actual.getPreferences),
    setPreference: wrap(actual.setPreference),
    setPreferences: wrap(actual.setPreferences),
    getSyncStatus: wrap(actual.getSyncStatus),
    getPendingSync: wrap(actual.getPendingSync),
  };
});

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
    addListener: vi.fn(async () => ({
      remove: async () => {},
    })),
    exitApp: vi.fn(async () => {}),
  },
}));

const cacheCoverMock = vi.fn<
  (
    url: string,
    apiKey: string,
    seriesId: number,
    signal?: AbortSignal,
    serverId?: string,
    allowNetwork?: boolean | (() => boolean | Promise<boolean>),
    serverOrigin?: string,
    beforeTransfer?: (signal?: AbortSignal) => Promise<boolean> | boolean,
  ) => Promise<string>
>(async (_url, _apiKey, seriesId) => `native-cover:${seriesId}`);
const clearCoverCacheMock = vi.fn(async () => {});

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    readonly status: number | undefined;
    readonly connectionFailed: boolean;
    readonly transportDenied: boolean;
    constructor(status?: number, connectionFailed = false, transportDenied = false) {
      super('The EPUB transfer failed.');
      this.status = status;
      this.connectionFailed = connectionFailed;
      this.transportDenied = transportDenied;
    }
  },
  CoverTransferError: class CoverTransferError extends Error {
    readonly status: number | undefined;
    readonly connectionFailed: boolean;
    readonly transportDenied: boolean;
    constructor(status?: number, connectionFailed = false, transportDenied = false) {
      super(status !== undefined ? `Kavita returned HTTP ${status}.` : 'Cover transfer failed.');
      this.name = 'CoverTransferError';
      this.status = status;
      this.connectionFailed = connectionFailed;
      this.transportDenied = transportDenied;
    }
  },
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: (
    url: string,
    apiKey: string,
    seriesId: number,
    signal?: AbortSignal,
    serverId?: string,
    allowNetwork?: boolean | (() => boolean | Promise<boolean>),
    serverOrigin?: string,
    beforeTransfer?: (signal?: AbortSignal) => Promise<boolean> | boolean,
  ) =>
    cacheCoverMock(
      url,
      apiKey,
      seriesId,
      signal,
      serverId,
      allowNetwork,
      serverOrigin,
      beforeTransfer,
    ),
  clearCoverCache: () => clearCoverCacheMock(),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: vi.fn(async () => {}),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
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
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

function makeBook(seriesId: number, overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id: `${server.id}:${seriesId}:${seriesId * 10}`,
    serverId: server.id,
    libraryId: 1,
    seriesId,
    volumeId: seriesId,
    chapterId: seriesId * 10,
    title: `Book ${String(seriesId).padStart(4, '0')}`,
    author: 'Author',
    series: `Series ${seriesId}`,
    descriptionHtml: null,
    format: 'epub',
    pages: 100,
    pagesRead: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 1024,
    ...overrides,
  };
}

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

function seriesItem(id: number, hasCoverImage?: boolean) {
  return {
    id,
    libraryId: 1,
    name: `Book ${String(id).padStart(4, '0')}`,
    format: 3,
    pages: 100,
    pagesRead: 0,
    ...(typeof hasCoverImage === 'boolean' ? { hasCoverImage } : {}),
  };
}

function seriesDetail(id: number) {
  return {
    volumes: [
      {
        id,
        chapters: [
          {
            id: id * 10,
            volumeId: id,
            title: `Book ${String(id).padStart(4, '0')}`,
            titleName: `Book ${String(id).padStart(4, '0')}`,
            pages: 100,
            pagesRead: 0,
            format: 3,
            files: [{ id: id * 10, format: 3, extension: '.epub', bytes: 1024 }],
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

async function mountLibrary(onServerDeleted = vi.fn()) {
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
      onServerDeleted,
      onChangeServerAddress: vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance, onServerDeleted };
}

beforeEach(async () => {
  networkConnected = true;
  isNativePlatform = false;
  networkListeners.clear();
  cacheCoverMock
    .mockReset()
    .mockImplementation(async (_url, _key, seriesId) => `native-cover:${seriesId}`);
  clearCoverCacheMock.mockClear();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => 'blob:cover'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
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
});

describe('Library cover presence persistence and HTTP 404 negative caching', () => {
  it('skips cover requests on cold start for persisted coverless series including continueBook, then loads when Kavita adds a cover', async () => {
    await reconcileBooks(server.id, [
      makeBook(1, {
        hasCoverImage: false,
        pagesRead: 40,
        lastReadAt: '2026-09-02T00:00:00.000Z',
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
      }),
      makeBook(2, { hasCoverImage: false }),
      makeBook(3, { hasCoverImage: true }),
      makeBook(4),
    ]);

    let failCatalogOnce = true;
    let series1HasCover = false;
    const coverRequests: number[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        if (failCatalogOnce) {
          failCatalogOnce = false;
          return new Response(null, { status: 503 });
        }
        return jsonResponse([
          seriesItem(1, series1HasCover),
          seriesItem(2, false),
          seriesItem(3, true),
          seriesItem(4),
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetail(seriesId));
      }
      if (url.pathname === '/api/Image/series-cover') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        coverRequests.push(seriesId);
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => coverRequests.includes(3) && coverRequests.includes(4));
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Verify continueBook banner rendered for series 1 from persisted storage without triggering any cover request for series 1 or 2.
    expect(target.textContent).toContain('Continue reading');
    expect(coverRequests.sort((a, b) => a - b)).toEqual([3, 4]);

    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('button[aria-label="Refresh library"]')?.hasAttribute('disabled'),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(coverRequests.filter((id) => id === 1 || id === 2)).toEqual([]);

    // When a subsequent refresh reports hasCoverImage: true for series 1, its cover loads immediately.
    series1HasCover = true;
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
    flushSync();

    await waitForCondition(() => coverRequests.includes(1));
    expect(coverRequests).not.toContain(2);
  });

  it('caches HTTP 404 misses across virtualized scroll passes without wasting native bridge calls', async () => {
    isNativePlatform = true;
    const totalBooks = 120;
    const seeded = Array.from({ length: totalBooks }, (_, index) => {
      const seriesId = index + 1;
      const hasCoverImage = seriesId % 3 === 0 ? false : undefined;
      return makeBook(seriesId, {
        ...(hasCoverImage === false ? { hasCoverImage: false } : {}),
      });
    });
    await reconcileBooks(server.id, seeded);

    // Return 503 on catalog refresh so cold-start persisted books remain unmodified while initialRefreshPending clears.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return new Response(null, { status: 503 });
      }
      return jsonResponse({});
    });

    const bridgeCalls = new Map<number, number>();
    cacheCoverMock.mockImplementation(
      async (_url, _key, seriesId, signal, _serverId, allowNetwork, _origin, beforeTransfer) => {
        const canDownload =
          typeof allowNetwork === 'function' ? await allowNetwork() : (allowNetwork ?? true);
        if (!canDownload) throw new Error('Offline');
        if (beforeTransfer && !(await beforeTransfer(signal))) {
          const { CoverTransferError } = await import('../downloads/native-download');
          throw new CoverTransferError(undefined, true, true);
        }
        bridgeCalls.set(seriesId, (bridgeCalls.get(seriesId) ?? 0) + 1);
        if (seriesId % 5 === 0) {
          const { CoverTransferError } = await import('../downloads/native-download');
          throw new CoverTransferError(404);
        }
        return `native-cover:${seriesId}`;
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => bridgeCalls.size > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Scroll down and back up across the virtualized library grid.
    for (const scrollY of [900, 1800, 2700, 0, 900, 1800]) {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: scrollY });
      window.dispatchEvent(new Event('scroll'));
      flushSync();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(target.querySelector('#library-results')).toBeTruthy();

    // Series with persisted hasCoverImage === false never invoke cacheCover.
    for (const [seriesId, count] of bridgeCalls) {
      expect(seriesId % 3).not.toBe(0);
      if (seriesId % 5 === 0) {
        // Legacy unknown series that returned HTTP 404 are negative-cached after 1 attempt: 0 repeated 404s.
        expect(count).toBe(1);
      }
    }
    expect([...bridgeCalls.keys()].some((id) => id % 5 === 0)).toBe(true);
  });

  it('keeps offline and HTTP 503 cover misses uncached for reconnect retries, and clears 404 cache on refresh, clearCache, and deleteServer', async () => {
    await reconcileBooks(server.id, [
      makeBook(10), // returns 404 initially, then 200 after refresh/clearCache
      makeBook(20), // returns 503 initially, then 200 on reconnect
      makeBook(30), // fails offline initially, then 200 on reconnect
    ]);

    let catalogAttempt = 0;
    let allow404SeriesToLoad = false;
    let transientHealthy = false;
    const firstTwoCoversSettled = deferred<void>();
    const coverCalls = new Map<number, number>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        catalogAttempt += 1;
        if (catalogAttempt === 2) {
          // On reconnect, return 503 so cover retries run before any successful catalog refresh clears missing covers.
          return new Response(null, { status: 503 });
        }
        return jsonResponse([seriesItem(10), seriesItem(20), seriesItem(30)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse(seriesDetail(seriesId));
      }
      if (url.pathname === '/api/Image/series-cover') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        coverCalls.set(seriesId, (coverCalls.get(seriesId) ?? 0) + 1);
        if (seriesId === 10 && !allow404SeriesToLoad) {
          if (coverCalls.get(20) === 1) firstTwoCoversSettled.resolve();
          return new Response(null, { status: 404 });
        }
        if (seriesId === 20 && !transientHealthy) {
          if (coverCalls.get(10) === 1) firstTwoCoversSettled.resolve();
          return new Response(null, { status: 503 });
        }
        if (seriesId === 30 && !transientHealthy) {
          await firstTwoCoversSettled.promise;
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new TypeError('Failed to fetch');
        }
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target, onServerDeleted } = await mountLibrary();
    await waitForCondition(
      () => coverCalls.get(10) === 1 && coverCalls.get(20) === 1 && coverCalls.get(30) === 1,
    );

    // Simulate offline -> online reconnect.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await new Promise((resolve) => setTimeout(resolve, 15));

    transientHealthy = true;
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    // Series 20 (HTTP 503) and 30 (network error) retry on reconnect, while series 10 (HTTP 404) stays negative-cached!
    await waitForCondition(() => coverCalls.get(20) === 2 && coverCalls.get(30) === 2);
    expect(coverCalls.get(10)).toBe(1);

    // Manual catalog refresh succeeds and clears the 404 negative cache so series 10 retries.
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
    flushSync();
    await waitForCondition(() => (coverCalls.get(10) ?? 0) >= 2);
    const countAfterRefresh404 = coverCalls.get(10)!;

    allow404SeriesToLoad = true;
    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
    flushSync();

    const clearCacheButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.includes('Clear cover cache'),
    );
    expect(clearCacheButton).toBeTruthy();
    clearCacheButton?.click();
    flushSync();

    await waitForCondition(() => (coverCalls.get(10) ?? 0) > countAfterRefresh404);
    expect(clearCoverCacheMock).toHaveBeenCalledOnce();

    // Deleting server also runs clearCovers() / clearMissing() cleanly without errors.
    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
    flushSync();
    const deleteServerButton = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent?.trim() === 'Delete server');
    deleteServerButton?.click();
    flushSync();
    const confirmDeleteButton = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent?.trim() === 'Delete now');
    confirmDeleteButton?.click();
    await waitForCondition(() => onServerDeleted.mock.calls.length === 1);
  });
});
