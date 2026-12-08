// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { CapacitorHttp } from '@capacitor/core';
import type * as ThemesModule from '../themes/themes';
import type * as DatabaseModule from '../database/database';
import type * as MapperModule from '../kavita/mapper';
import type * as NativeDownloadModule from '../downloads/native-download';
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
let inDatabaseCallDepth = 0;
let indexCoverKeysBySlotCalls = 0;

vi.mock('../kavita/mapper', async (importOriginal) => {
  const actual = await importOriginal<typeof MapperModule>();
  return {
    ...actual,
    indexCoverKeysBySlot: (
      ...args: Parameters<typeof actual.indexCoverKeysBySlot>
    ): ReturnType<typeof actual.indexCoverKeysBySlot> => {
      indexCoverKeysBySlotCalls += 1;
      return actual.indexCoverKeysBySlot(...args);
    },
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => isNativePlatform && inDatabaseCallDepth === 0,
    getPlatform: () => (isNativePlatform ? 'android' : 'web'),
    convertFileSrc: (value: string) => value,
  },
  CapacitorHttp: {
    get: vi.fn(),
    request: vi.fn(async () => ({
      status: 503,
      headers: {},
      url: '',
      data: '',
    })),
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  const wrap = <T extends (...args: never[]) => unknown>(fn: T): T =>
    ((...args: Parameters<T>) => {
      inDatabaseCallDepth += 1;
      try {
        return fn(...args);
      } finally {
        inDatabaseCallDepth -= 1;
      }
    }) as T;
  const mocked: Record<string, unknown> = { ...actual };
  for (const [key, value] of Object.entries(actual)) {
    if (typeof value === 'function' && !/^[A-Z]/.test(key)) {
      mocked[key] = wrap(value as (...args: never[]) => unknown);
    }
  }
  return mocked;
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

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    stat: vi.fn(),
    mkdir: vi.fn(async () => {}),
    getUri: vi.fn(async ({ path }: { path: string }) => ({ uri: `file://${path}` })),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    readdir: vi.fn(async () => ({ files: [] })),
    rename: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
    rmdir: vi.fn(async () => {}),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: vi.fn(async () => ({})),
    cancelTransfer: vi.fn(async () => {}),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exportMarkdown: vi.fn(),
  },
}));

const cacheCoverMock = vi.fn<
  (
    urls: string | readonly string[],
    apiKey: string,
    coverKey: string,
    signal?: AbortSignal,
    serverId?: string,
    allowNetwork?: boolean | (() => boolean | Promise<boolean>),
    serverOrigin?: string,
    options?: {
      offlineFallback?: boolean;
      beforeTransfer?: (signal?: AbortSignal) => Promise<boolean> | boolean;
    },
    resolveCurrentCoverKey?: (slotPrefix: string) => string | null,
  ) => Promise<string>
>(
  async (_urls, _apiKey, coverKey) =>
    `web://covers/server/${coverKey.replace(/\.[a-z]+(--[a-z0-9]+)?$/, '$1.img')}`,
);
const clearCoverCacheMock = vi.fn(async () => {});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    cacheCover: (
      urls: string | readonly string[],
      apiKey: string,
      coverKey: string,
      signal?: AbortSignal,
      serverId?: string,
      allowNetwork?: boolean | (() => boolean | Promise<boolean>),
      serverOrigin?: string,
      options?: {
        offlineFallback?: boolean;
        beforeTransfer?: (signal?: AbortSignal) => Promise<boolean> | boolean;
      },
      resolveCurrentCoverKey?: (slotPrefix: string) => string | null,
    ) =>
      cacheCoverMock(
        urls,
        apiKey,
        coverKey,
        signal,
        serverId,
        allowNetwork,
        serverOrigin,
        options,
        resolveCurrentCoverKey,
      ),
    clearCoverCache: () => clearCoverCacheMock(),
    clearDownloadedBooks: vi.fn(async () => {}),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    getCoverCacheStorageBytes: vi.fn(async () => 0),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    })),
  };
});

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

function createCatalog(count: number): BookRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const id = index + 1;
    const padded = String(id).padStart(5, '0');
    return {
      id: `${server.id}:1:${id}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: id,
      volumeId: id,
      chapterId: id,
      title: `Book ${padded}`,
      author: 'Author',
      series: `Series ${padded}`,
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
  });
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

function seriesIdFromCoverUrl(url: URL): number {
  const seriesId = url.searchParams.get('seriesId');
  if (seriesId !== null) return Number(seriesId);
  const volumeId = url.searchParams.get('volumeId');
  if (volumeId !== null) return Number(volumeId);
  const chapterId = url.searchParams.get('chapterId');
  if (chapterId !== null) return Number(chapterId) / 10;
  return NaN;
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
const originalFetch = globalThis.fetch;

async function mountLibrary(onServerDeleted = vi.fn(), sizedStage = false) {
  const Library = (await import('./Library.svelte')).default;
  const target = document.createElement('div');
  target.className = 'app-stage';
  if (sizedStage) {
    Object.defineProperty(target, 'clientWidth', { configurable: true, value: 420 });
    Object.defineProperty(target, 'clientHeight', { configurable: true, value: 400 });
  }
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
      onServerChange: vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance, onServerDeleted };
}

beforeEach(async () => {
  const { resetNativeNetworkTracker } = await import('../native/network');
  resetNativeNetworkTracker();
  networkConnected = true;
  isNativePlatform = false;
  indexCoverKeysBySlotCalls = 0;
  networkListeners.clear();
  vi.mocked(CapacitorHttp.request).mockImplementation(async () => ({
    status: 503,
    headers: {},
    url: '',
    data: '',
  }));
  const { resolveCoverCacheKey } = await import('../downloads/native-download');
  cacheCoverMock
    .mockReset()
    .mockImplementation(
      async (_urls, _key, coverKey) =>
        `web://covers/server/${resolveCoverCacheKey(coverKey).fileName}`,
    );
  clearCoverCacheMock.mockReset().mockResolvedValue(undefined);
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
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        media: '',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }
  if (!Element.prototype.animate) {
    Element.prototype.animate = vi.fn(() => {
      const animation = {
        currentTime: 0,
        effect: null,
        playState: 'finished' as AnimationPlayState,
        onfinish: null as ((this: Animation, ev: AnimationPlaybackEvent) => unknown) | null,
        finished: Promise.resolve(),
        cancel: () => {
          animation.playState = 'idle';
        },
        finish: () => undefined,
      };
      queueMicrotask(() => {
        animation.onfinish?.call(
          animation as unknown as Animation,
          new Event('finish') as AnimationPlaybackEvent,
        );
      });
      return animation as unknown as Animation;
    });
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
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (
        url.pathname === '/api/Image/chapter-cover' ||
        url.pathname === '/api/Image/volume-cover'
      ) {
        const seriesId = seriesIdFromCoverUrl(url);
        if (seriesId === 1 || seriesId === 2) {
          coverRequests.push(seriesId);
        }
        return new Response(null, { status: 404 });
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
    expect([...new Set(coverRequests)].sort((a, b) => a - b)).toEqual([3, 4]);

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
    const { CoverTransferError, resolveCoverCacheKey } =
      await import('../downloads/native-download');
    const totalBooks = 120;
    const seeded = Array.from({ length: totalBooks }, (_, index) => {
      const seriesId = index + 1;
      const hasCoverImage = seriesId % 3 === 0 ? false : undefined;
      return makeBook(seriesId, {
        ...(hasCoverImage === false ? { hasCoverImage: false } : {}),
      });
    });
    await reconcileBooks(server.id, seeded);

    const bridgeCalls = new Map<number, number>();
    cacheCoverMock.mockImplementation(
      async (_urls, _key, coverKey, signal, _serverId, allowNetwork, _origin, options) => {
        const canDownload =
          typeof allowNetwork === 'function' ? await allowNetwork() : (allowNetwork ?? true);
        if (!canDownload) throw new Error('Offline');
        if (options?.beforeTransfer && !(await options.beforeTransfer(signal))) {
          throw new CoverTransferError(undefined, true, true);
        }
        const seriesId = Number(/^s(\d+)/.exec(coverKey)?.[1]);
        bridgeCalls.set(seriesId, (bridgeCalls.get(seriesId) ?? 0) + 1);
        if (seriesId % 5 === 0) {
          throw new CoverTransferError(404);
        }
        return `web://covers/server/${resolveCoverCacheKey(coverKey).fileName}`;
      },
    );

    const { target } = await mountLibrary(vi.fn(), true);
    await waitForCondition(() => bridgeCalls.size > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Scroll down and back up across the virtualized library grid.
    for (const scrollY of [900, 1800, 2700, 0, 900, 1800]) {
      target.scrollTop = scrollY;
      target.dispatchEvent(new Event('scroll'));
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (
        url.pathname === '/api/Image/chapter-cover' ||
        url.pathname === '/api/Image/volume-cover'
      ) {
        return new Response(null, { status: 404 });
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

describe('Library scroll cover loading and cache clearing', () => {
  it('displays locally cached native covers immediately while six remote transfers remain active and settles before clearing cache', async () => {
    isNativePlatform = true;
    networkConnected = true;
    await reconcileBooks(server.id, createCatalog(500));

    const remoteReleases: Array<() => void> = [];
    const cachedSeries = new Set([491, 492, 493, 494, 495, 496, 497, 498, 499, 500]);

    cacheCoverMock.mockImplementation(
      async (
        _urls: string | readonly string[],
        _apiKey: string,
        coverKey: string,
        _signal?: AbortSignal,
        _namespace?: string,
        allowDownload?: boolean | (() => boolean | Promise<boolean>),
      ) => {
        const seriesId = Number(/^s(\d+)/.exec(coverKey)?.[1]);
        const fileName = coverKey.replace(/\.[a-z]+$/, '.img');
        if (cachedSeries.has(seriesId)) {
          return `web://covers/server/${fileName}`;
        }
        const canDownload =
          typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
        if (canDownload === false) {
          throw new Error('Offline');
        }
        await new Promise<void>((resolve) => {
          remoteReleases.push(resolve);
        });
        return `web://covers/server/${fileName}`;
      },
    );

    const { target: stage } = await mountLibrary(vi.fn(), true);
    await vi.waitFor(() => {
      expect(stage.textContent).not.toContain('Opening your saved library...');
    });
    flushSync();

    await vi.waitFor(() => {
      expect(remoteReleases.length).toBe(6);
    });

    const searchInput = stage.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = '0049';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await vi.waitFor(() => {
      const renderedCovers = [...stage.querySelectorAll('img')].map((img) =>
        img.getAttribute('src'),
      );
      expect(renderedCovers).toContain('web://covers/server/s491-v491-c491.img');
      expect(renderedCovers).toContain('web://covers/server/s492-v492-c492.img');
    });
    expect(remoteReleases.length).toBe(6);

    const settingsButton = stage.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    );
    expect(settingsButton).not.toBeNull();
    flushSync(() => {
      settingsButton!.click();
    });

    const clearCacheButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Clear cover cache'),
    );
    expect(clearCacheButton).toBeDefined();
    flushSync(() => {
      clearCacheButton!.click();
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(clearCoverCacheMock).not.toHaveBeenCalled();

    while (remoteReleases.length > 0) remoteReleases.shift()?.();
    await vi.waitFor(() => {
      expect(clearCoverCacheMock).toHaveBeenCalledTimes(1);
    });
  });

  it('aborts active offscreen browser cover fetches on window change and revokes object URLs past 48 offscreen covers', async () => {
    isNativePlatform = false;
    networkConnected = true;
    await reconcileBooks(server.id, createCatalog(120));

    let blobCounter = 0;
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => `blob:cover-${++blobCounter}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const coverFetchSignals = new Map<string, AbortSignal>();
    let holdCovers = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes('/api/Image/')) {
          if (url.includes('/api/Library/libraries')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => [{ id: 1, name: 'Books', type: 2 }],
            } as unknown as Response);
          }
          if (url.includes('/api/Series/v2')) {
            return Promise.resolve({
              ok: false,
              status: 503,
              headers: { get: () => null },
            } as unknown as Response);
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [],
          } as unknown as Response);
        }
        const coverUrl = new URL(url);
        const coverId =
          coverUrl.searchParams.get('chapterId') ??
          coverUrl.searchParams.get('volumeId') ??
          coverUrl.searchParams.get('seriesId') ??
          '';
        if (init?.signal) coverFetchSignals.set(coverId, init.signal);
        if (holdCovers) {
          return new Promise<Response>(() => {});
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          blob: async () => new Blob(['img']),
        } as unknown as Response);
      }) as typeof fetch),
    );

    const { target: stage } = await mountLibrary(vi.fn(), true);
    await vi.waitFor(() => {
      expect(stage.textContent).not.toContain('Opening your saved library...');
    });
    flushSync();

    await vi.waitFor(() => {
      expect(coverFetchSignals.size).toBe(6);
    });
    const initialIds = [...coverFetchSignals.keys()];

    holdCovers = false;
    const searchInput = stage.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    searchInput!.value = 'Book 0011';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    for (const id of initialIds) {
      expect(coverFetchSignals.get(id)?.aborted).toBe(true);
    }

    await vi.waitFor(() => {
      expect(stage.querySelectorAll('img').length).toBeGreaterThan(0);
    });

    for (let group = 1; group <= 9; group += 1) {
      const prefix = String(group).padStart(4, '0');
      searchInput!.value = `Book ${prefix}`;
      flushSync(() => {
        searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(URL.createObjectURL).toHaveBeenCalled();
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    searchInput!.value = 'Book 00120';
    flushSync(() => {
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(blobCounter).toBeGreaterThan(50);
    expect(revokedUrls.length).toBeGreaterThan(0);
    // Lazy $derived.by never builds coverKeysBySlot on Web when currentCoverKeyForSlot is unused
    expect(indexCoverKeysBySlotCalls).toBe(0);
  });

  it('calls cacheCover once per offline card and runs at most one Filesystem.readdir across scrolled uncached viewports before retrying on reconnect', async () => {
    isNativePlatform = true;
    networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    const { Filesystem } = await import('@capacitor/filesystem');
    const { AppPrivateTransfer } = await import('../native/private-transfer');
    const actualNativeDownload = await vi.importActual<typeof NativeDownloadModule>(
      '../downloads/native-download',
    );

    const pngHeaderBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const pngBytes = Uint8Array.from(atob(pngHeaderBase64), (ch) => ch.charCodeAt(0));
    const directory = `covers/${server.id}`;
    const storedFiles = new Map<string, { size: number; mtime: number }>([
      [`${directory}/s1-v1-c1--old.img`, { size: pngBytes.length, mtime: 10 }],
      [`${directory}/2.img`, { size: pngBytes.length, mtime: 12 }],
    ]);

    vi.mocked(Filesystem.stat)
      .mockReset()
      .mockImplementation(async ({ path }) => {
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
    vi.mocked(Filesystem.readFile)
      .mockReset()
      .mockImplementation(async ({ offset = 0, length }: { offset?: number; length?: number }) => {
        const slice =
          typeof length === 'number'
            ? pngBytes.subarray(offset, offset + length)
            : pngBytes.subarray(offset);
        return { data: btoa(String.fromCharCode(...slice)) };
      });
    vi.mocked(Filesystem.readdir)
      .mockReset()
      .mockImplementation(async ({ path }) => ({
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
    vi.mocked(Filesystem.rename)
      .mockReset()
      .mockImplementation(async ({ from, to }) => {
        const existing = storedFiles.get(from) ?? { size: pngBytes.length, mtime: 20 };
        storedFiles.delete(from);
        storedFiles.set(to, existing);
      });
    vi.mocked(Filesystem.deleteFile)
      .mockReset()
      .mockImplementation(async ({ path }) => {
        storedFiles.delete(path);
      });
    vi.mocked(AppPrivateTransfer.downloadFile)
      .mockReset()
      .mockImplementation(async ({ path }) => {
        storedFiles.set(path.replace(/^file:\/\//, ''), { size: pngBytes.length, mtime: 20 });
        return { path };
      });

    const catalog = createCatalog(180).map((book, idx) => ({
      ...book,
      coverKey: `s${idx + 1}-v${idx + 1}-c${idx + 1}.cvs--r2`,
    }));
    await reconcileBooks(server.id, catalog);

    const callsPerCoverKey = new Map<string, number>();
    cacheCoverMock.mockImplementation(async (...args) => {
      const coverKey = args[2];
      callsPerCoverKey.set(coverKey, (callsPerCoverKey.get(coverKey) ?? 0) + 1);
      return actualNativeDownload.cacheCover(...args);
    });
    clearCoverCacheMock.mockImplementation(() => actualNativeDownload.clearCoverCache());

    try {
      const { target } = await mountLibrary(vi.fn(), true);
      await waitForCondition(() => {
        const srcs = [...target.querySelectorAll('img')].map((img) => img.getAttribute('src'));
        return (
          srcs.includes(`file://${directory}/s1-v1-c1--old.img`) &&
          srcs.includes(`file://${directory}/2.img`)
        );
      });

      for (const scrollY of [3000, 6000, 9000, 12000, 15000]) {
        target.scrollTop = scrollY;
        target.dispatchEvent(new Event('scroll'));
        flushSync();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(callsPerCoverKey.size).toBeGreaterThan(30);
      for (const [, count] of callsPerCoverKey) {
        expect(count).toBe(1);
      }
      expect(Filesystem.readdir).toHaveBeenCalledTimes(1);

      // Reconnecting online retries previously offline-uncached covers because they were excluded from the 404 negative cache.
      target.scrollTop = 0;
      target.dispatchEvent(new Event('scroll'));
      flushSync();
      await new Promise((resolve) => setTimeout(resolve, 25));
      networkConnected = true;
      Object.defineProperty(window.navigator, 'onLine', {
        configurable: true,
        value: true,
      });
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      window.dispatchEvent(new Event('online'));

      await waitForCondition(() => {
        const srcs = [...target.querySelectorAll('img')].map((img) => img.getAttribute('src'));
        return srcs.includes(`file://${directory}/s3-v3-c3--r2.img`);
      });
    } finally {
      Object.defineProperty(window.navigator, 'onLine', {
        configurable: true,
        value: true,
      });
      await actualNativeDownload.clearCoverCache();
    }
  });

  it('indexes cover slots once per catalog snapshot across scroll passes and observes catalog switches during held cleanup callbacks', async () => {
    isNativePlatform = true;
    networkConnected = true;

    const seeded = createCatalog(120).map((book, index) => {
      const id = index + 1;
      if (id === 1) {
        return {
          ...book,
          coverKey: 's1-v1-c1.cvs--v1',
        };
      }
      if (id === 2) {
        return {
          ...book,
          hasCoverImage: false,
          coverKey: 's2-v2-c2.cvs--hidden',
        };
      }
      return {
        ...book,
        coverKey: `s${id}-v${id}-c${id}.cvs--v1`,
      };
    });
    // Retained offline duplicate sharing s1-v1-c1 must not override the live primary slot key
    seeded.push({
      ...seeded[0]!,
      id: `${server.id}:1:1:retained`,
      fileId: 9999,
      coverKey: 's1-v1-c1.cvs--retained-v0',
      remoteAvailable: false,
      downloadPath: 'books/retained-1.epub',
      downloadStatus: 'available',
    });
    await reconcileBooks(server.id, seeded);

    let failInitialCatalog = true;
    let series1LastModified = '2026-09-10T00:00:00Z';
    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      const okJson = (body: unknown) => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        url: options.url,
        data: JSON.stringify(body),
      });
      if (url.pathname === '/api/Library/libraries') {
        return okJson([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        if (failInitialCatalog) {
          failInitialCatalog = false;
          return { status: 503, headers: {}, url: options.url, data: '' };
        }
        return okJson([
          {
            ...seriesItem(1, true),
            coverImage: 'series-1-v2.webp',
            lastModifiedUtc: series1LastModified,
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return okJson({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 1,
                  volumeId: 1,
                  title: 'Book 00001',
                  titleName: 'Book 00001',
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  lastModifiedUtc: series1LastModified,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 1024 }],
                },
              ],
            },
          ],
        });
      }
      return okJson([]);
    });

    const readCachedResolvers: Array<(slotPrefix: string) => string | null> = [];
    const loadResolvers: Array<(slotPrefix: string) => string | null> = [];
    const s1CleanupGate = deferred<void>();
    const s1EnteredCleanup = deferred<void>();
    let holdS1LoadCleanup = true;
    let resolverLookupCount = 0;

    cacheCoverMock.mockImplementation(
      async (
        _urls,
        _apiKey,
        coverKey,
        _signal,
        _serverId,
        allowNetwork,
        _serverOrigin,
        _options,
        resolveCurrentCoverKey,
      ) => {
        const slotPrefix = coverKey.split('.')[0]!;
        if (resolveCurrentCoverKey) {
          if (allowNetwork === false) {
            readCachedResolvers.push(resolveCurrentCoverKey);
          } else {
            loadResolvers.push(resolveCurrentCoverKey);
          }
          resolverLookupCount += 1;
          resolveCurrentCoverKey(slotPrefix);
        }
        if (allowNetwork === false) {
          if (slotPrefix === 's1-v1-c1') return null as unknown as string;
          return `web://covers/server/${slotPrefix}.img`;
        }
        const canDownload =
          typeof allowNetwork === 'function' ? await allowNetwork() : Boolean(allowNetwork);
        if (!canDownload) throw new Error('Offline');
        if (slotPrefix === 's1-v1-c1' && holdS1LoadCleanup) {
          holdS1LoadCleanup = false;
          s1EnteredCleanup.resolve();
          await s1CleanupGate.promise;
          const postReaddirKey = resolveCurrentCoverKey?.('s1-v1-c1') ?? coverKey;
          return `web://covers/server/${postReaddirKey}.img`;
        }
        return `web://covers/server/${coverKey}.img`;
      },
    );

    const { target } = await mountLibrary(vi.fn(), true);
    await s1EnteredCleanup.promise;

    // Both readCached and load pass currentCoverKeyForSlot
    expect(readCachedResolvers.length).toBeGreaterThan(0);
    expect(loadResolvers.length).toBeGreaterThan(0);
    const sampleResolver = loadResolvers[0]!;
    expect(sampleResolver('s1-v1-c1')).toBe('s1-v1-c1.cvs--v1');
    expect(sampleResolver('s2-v2-c2')).toBeNull();
    expect(sampleResolver('s999-v999-c999')).toBeNull();

    // Visit >50 distinct books across windows and revisit an evicted window so >48 offscreen covers evict and re-run readCached
    const searchInput = target.querySelector<HTMLInputElement>('#library-search');
    expect(searchInput).not.toBeNull();
    for (const query of [
      'Book 0003',
      'Book 0004',
      'Book 0005',
      'Book 0006',
      'Book 0007',
      'Book 0008',
      'Book 0009',
      'Book 0010',
      'Book 0003',
      '',
    ]) {
      searchInput!.value = query;
      flushSync(() => {
        searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    expect(resolverLookupCount).toBeGreaterThan(50);
    // Despite 50+ slot lookups across readCached and load (including post-eviction revisits), indexCoverKeysBySlot built the map only once!
    expect(indexCoverKeysBySlotCalls).toBe(1);

    // Refresh catalog while s1 cover cleanup is held; resolver must observe the new cover revision immediately
    series1LastModified = '2026-09-15T12:00:00Z';
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('button[aria-label="Refresh library"]')?.hasAttribute('disabled'),
    );

    const refreshedS1Key = sampleResolver('s1-v1-c1');
    expect(refreshedS1Key).toMatch(/^s1-v1-c1\.cvs--[a-z0-9]+$/);
    expect(refreshedS1Key).not.toBe('s1-v1-c1.cvs--v1');
    expect(indexCoverKeysBySlotCalls).toBe(2);

    s1CleanupGate.resolve();
  });
});
