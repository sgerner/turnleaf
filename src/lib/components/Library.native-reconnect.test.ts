// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CoreModule from '@capacitor/core';
import type { ConnectionStatus } from '@capacitor/network';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as DatabaseModule from '../database/database';
import type { BookRecord, PendingSyncItem, ServerConfig, SyncStatus } from '../database/database';

const state = vi.hoisted(() => {
  const networkListeners = new Set<
    (status: { connected: boolean; connectionType: string }) => void
  >();
  const appStateListeners = new Set<(payload: { isActive: boolean }) => void>();
  let connected = false;
  let connectionType = 'none';
  let onLine = false;
  let pendingItems: PendingSyncItem[] = [];
  const uploadedPayloads: unknown[] = [];
  let seriesRequests = 0;
  let totalHttpRequests = 0;
  let storedState = {
    cfi: 'epubcfi(/6/4!/4/2)',
    xpath: '//body/DocFragment[2]/body/h1' as string | null,
    percentage: 0.5,
    localUpdatedAt: '2026-09-02T00:00:00.000Z',
    syncedLocalUpdatedAt: null as string | null,
    serverUpdatedAt: null as string | null,
  };
  const openedInitialLocations: Array<{
    cfi: string | null;
    xpath: string | null;
    percentage: number | null;
  }> = [];
  let latestSession: {
    emitLocation:
      | ((next: SessionModule.ReaderLocation, origin: 'restore' | 'navigation' | 'link') => void)
      | null;
    pendingFlushLocation: SessionModule.ReaderLocation | null;
  } | null = null;

  return {
    networkListeners,
    appStateListeners,
    get connected() {
      return connected;
    },
    set connected(value: boolean) {
      connected = value;
      connectionType = value ? 'wifi' : 'none';
    },
    get connectionType() {
      return connectionType;
    },
    set connectionType(value: string) {
      connectionType = value;
    },
    get onLine() {
      return onLine;
    },
    set onLine(value: boolean) {
      onLine = value;
    },
    get pendingItems() {
      return pendingItems;
    },
    set pendingItems(value: PendingSyncItem[]) {
      pendingItems = value;
    },
    uploadedPayloads,
    get seriesRequests() {
      return seriesRequests;
    },
    incrementSeriesRequests() {
      seriesRequests += 1;
    },
    get totalHttpRequests() {
      return totalHttpRequests;
    },
    incrementHttpRequests() {
      totalHttpRequests += 1;
    },
    get storedState() {
      return storedState;
    },
    set storedState(value: typeof storedState) {
      storedState = value;
    },
    openedInitialLocations,
    get latestSession() {
      return latestSession;
    },
    set latestSession(value: typeof latestSession) {
      latestSession = value;
    },
    reset() {
      networkListeners.clear();
      appStateListeners.clear();
      connected = false;
      connectionType = 'none';
      onLine = false;
      pendingItems = [];
      uploadedPayloads.length = 0;
      seriesRequests = 0;
      totalHttpRequests = 0;
      storedState = {
        cfi: 'epubcfi(/6/4!/4/2)',
        xpath: '//body/DocFragment[2]/body/h1',
        percentage: 0.5,
        localUpdatedAt: '2026-09-02T00:00:00.000Z',
        syncedLocalUpdatedAt: null,
        serverUpdatedAt: null,
      };
      openedInitialLocations.length = 0;
      latestSession = null;
    },
  };
});

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => true,
    },
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      request: vi.fn(async (options: { url: string; method?: string; data?: unknown }) => {
        state.incrementHttpRequests();
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          state.uploadedPayloads.push(options.data);
          return { status: 200, headers: {}, data: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/v2') {
          state.incrementSeriesRequests();
          return { status: 200, headers: {}, data: [], url: options.url };
        }
        return { status: 200, headers: {}, data: {}, url: options.url };
      }),
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: state.connected,
      connectionType: state.connectionType,
    })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (event === 'networkStatusChange') state.networkListeners.add(listener);
        return {
          remove: async () => {
            state.networkListeners.delete(listener);
          },
        };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(
      async (event: string, listener: (payload: { isActive: boolean }) => void) => {
        if (event === 'appStateChange') state.appStateListeners.add(listener);
        return {
          remove: async () => {
            state.appStateListeners.delete(listener);
          },
        };
      },
    ),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheBookCover: vi.fn(async () => 'file:///cover.img'),
    cacheCover: vi.fn(async () => 'file:///cover.img'),
    clearCoverCache: vi.fn(async () => undefined),
    clearDownloadedBooks: vi.fn(async () => undefined),
    cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
    cleanupPendingNamespaceFiles: vi.fn(async () => []),
    deleteDownloadedEpub: vi.fn(async () => undefined),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(async (path: string) => ({
      relativePath: path,
      webViewUrl: `capacitor://localhost/${path}`,
    })),
  };
});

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

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      emitLocation:
        | ((next: SessionModule.ReaderLocation, origin: 'restore' | 'navigation' | 'link') => void)
        | null = null;
      pendingFlushLocation: SessionModule.ReaderLocation | null = null;

      constructor() {
        state.latestSession = this;
      }

      open = vi.fn(
        async (
          _viewport: HTMLElement,
          initialCfi: string | null,
          initialXPath: string | null,
          initialPercentage: number | null,
          _appearance: unknown,
          onLocation: (
            next: SessionModule.ReaderLocation,
            origin: 'restore' | 'navigation' | 'link',
          ) => void,
        ) => {
          this.emitLocation = onLocation;
          state.openedInitialLocations.push({
            cfi: initialCfi,
            xpath: initialXPath,
            percentage: initialPercentage,
          });
        },
      );
      next = vi.fn(async () => true);
      prev = vi.fn(async () => undefined);
      previous = vi.fn(async () => undefined);
      readingDirection = vi.fn(() => 'ltr' as const);
      goTo = vi.fn(async () => undefined);
      applyAppearance = vi.fn();
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      flushPendingNavigation = vi.fn(() => {
        if (this.pendingFlushLocation && this.emitLocation) {
          const pending = this.pendingFlushLocation;
          this.pendingFlushLocation = null;
          this.emitLocation(pending, 'navigation');
        }
      });
      destroy = vi.fn(() => {
        this.flushPendingNavigation();
      });
    },
  };
});

const seededBook: BookRecord = {
  id: 'server-1:1:1',
  serverId: 'server-1',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 1,
  title: 'Turnleaf CI EPUB',
  author: 'Author',
  series: null,
  descriptionHtml: null,
  format: 'epub',
  pages: 10,
  pagesRead: 2,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: '2026-09-02T00:00:00.000Z',
  downloadPath: 'books/book-1.epub',
  downloadStatus: 'available',
  fileSize: 2048,
};

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getBooks: vi.fn(async () => [{ ...seededBook }]),
    getBookById: vi.fn(async () => ({ ...seededBook })),
    getBookDescription: vi.fn(async () => null),
    getPreferences: vi.fn(async () => new Map<string, string>()),
    setPreference: vi.fn(async () => undefined),
    setPreferences: vi.fn(async () => undefined),
    getReadingState: vi.fn(async () => ({
      ...state.storedState,
      pendingSync: state.pendingItems.length > 0,
    })),
    getPendingSync: vi.fn(async () => [...state.pendingItems]),
    confirmSync: vi.fn(async (bookId: string) => {
      state.pendingItems = state.pendingItems.filter((item) => item.bookId !== bookId);
    }),
    recordSyncFailure: vi.fn(async () => undefined),
    getSyncStatus: vi.fn(async (): Promise<SyncStatus> => ({
      pendingCount: state.pendingItems.length,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    })),
    reconcileBooks: vi.fn(async () => undefined),
    isBookDownloadOutdated: vi.fn(() => false),
    saveLocalProgress: vi.fn(
      async (_book: BookRecord, cfi: string, xpath: string | null, percentage: number) => {
        const localUpdatedAt = new Date().toISOString();
        state.storedState = {
          cfi,
          xpath,
          percentage,
          localUpdatedAt,
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
        };
        state.pendingItems = [
          {
            bookId: _book.id,
            payload: JSON.stringify({
              libraryId: _book.libraryId,
              seriesId: _book.seriesId,
              volumeId: _book.volumeId,
              chapterId: _book.chapterId,
              pageNum: Math.max(0, Math.round(percentage * _book.pages)),
              bookScrollId: xpath,
            }),
            revision: (state.pendingItems[0]?.revision ?? 0) + 1,
            updatedAt: localUpdatedAt,
          },
        ];
      },
    ),
    saveRemoteProgress: vi.fn(async () => true),
    acceptRemoteProgress: vi.fn(async () => true),
    markBookCompleted: vi.fn(async () => undefined),
    markDownloaded: vi.fn(async () => undefined),
    removeDownload: vi.fn(async () => undefined),
    removeServer: vi.fn(async () => undefined),
    saveServer: vi.fn(async () => undefined),
  };
});

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'http://127.0.0.1:5000',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(check()).toBe(true);
}

describe('Library native reconnect and Reader close/reopen serialization', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    state.reset();
    state.pendingItems = [
      {
        bookId: seededBook.id,
        payload: JSON.stringify({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 1,
          pageNum: 1,
          bookScrollId: '//body/DocFragment[2]/body/h1',
        }),
        revision: 1,
        updatedAt: '2026-09-02T00:00:00.000Z',
      },
    ];
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => state.onLine,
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
    target = document.createElement('div');
    target.className = 'app-stage';
    document.body.appendChild(target);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  it('waits for WebView navigator.onLine to catch up after native reconnect while Reader is open and uploads queued progress', async () => {
    const Library = (await import('./Library.svelte')).default;
    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Open downloaded book while offline (mirrors android-reading-journey after restart)
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(
        target.querySelector(
          '[aria-label="Show reading controls"], [aria-label="Back to library"]',
        ),
      ),
    );

    // Native Network plugin reports connected=true BEFORE WebView navigator.onLine flips to true
    state.connected = true;
    state.onLine = false;
    for (const listener of state.networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await new Promise((resolve) => setTimeout(resolve, 180));

    // Must not fail or drop the queued upload while WebView still reports navigator.onLine === false
    expect(state.uploadedPayloads).toHaveLength(0);
    expect(state.pendingItems).toHaveLength(1);
    expect(state.seriesRequests).toBe(0);

    // WebView updates navigator.onLine = true and dispatches 'online' while Reader remains open
    state.onLine = true;
    window.dispatchEvent(new Event('online'));

    await waitForCondition(() => state.uploadedPayloads.length === 1);
    expect(state.uploadedPayloads[0]).toMatchObject({
      chapterId: 1,
      bookScrollId: '//body/DocFragment[2]/body/h1',
    });
    expect(state.pendingItems).toHaveLength(0);
    await waitForCondition(() => state.seriesRequests >= 1);
    expect(state.seriesRequests).toBe(1);
  });

  it('flushes pending navigation and awaits deferred native saveLocalProgress on close before reopening is possible', async () => {
    const database = await import('../database/database');
    const Library = (await import('./Library.svelte')).default;

    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1. Open book initially at 50% (epubcfi(/6/4!/4/2))
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => state.openedInitialLocations.length === 1);
    expect(state.openedInitialLocations[0]?.cfi).toBe('epubcfi(/6/4!/4/2)');

    // Reveal Reader controls so Back to library is clickable
    const revealButton = target.querySelector<HTMLButtonElement>(
      '[aria-label="Show reading controls"]',
    );
    revealButton?.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[aria-label="Back to library"]')));

    // 2. Stage a pending navigation that flushes on close with a deferred native SQLite write
    state.latestSession!.pendingFlushLocation = {
      cfi: 'epubcfi(/6/8!/4/2)',
      xpath: '//body/DocFragment[4]/body/p[1]',
      percentage: 0.8,
      spineIndex: 3,
      href: 'chapter-4.xhtml',
      pageIndex: 3,
      pageCount: 5,
    };

    const deferredFlushWrite = createDeferred<void>();
    const flushWriteStarted = createDeferred<void>();
    vi.mocked(database.saveLocalProgress).mockImplementationOnce(
      async (_book, cfi, xpath, percentage) => {
        flushWriteStarted.resolve();
        await deferredFlushWrite.promise;
        state.storedState = {
          cfi,
          xpath,
          percentage,
          localUpdatedAt: '2026-09-02T00:05:00.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
        };
      },
    );

    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    flushSync();
    await flushWriteStarted.promise;

    // While the deferred native write is still in flight, close has NOT completed and reopening is impossible
    expect(target.querySelector('[data-book-open]')).toBeNull();

    // Resolve the deferred write and immediately reopen as soon as the Library card mounts
    deferredFlushWrite.resolve();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(() => state.openedInitialLocations.length === 2);
    expect(state.openedInitialLocations[1]).toEqual({
      cfi: 'epubcfi(/6/8!/4/2)',
      xpath: '//body/DocFragment[4]/body/p[1]',
      percentage: 0.8,
    });

    // 3. Also verify an already-in-flight deferred relocation started before clicking Back
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[aria-label="Back to library"]')));

    const deferredInFlightWrite = createDeferred<void>();
    const inFlightWriteStarted = createDeferred<void>();
    vi.mocked(database.saveLocalProgress).mockImplementationOnce(
      async (_book, cfi, xpath, percentage) => {
        inFlightWriteStarted.resolve();
        await deferredInFlightWrite.promise;
        state.storedState = {
          cfi,
          xpath,
          percentage,
          localUpdatedAt: '2026-09-02T00:06:00.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
        };
      },
    );

    state.latestSession!.emitLocation!(
      {
        cfi: 'epubcfi(/6/10!/4/2)',
        xpath: '//body/DocFragment[5]/body/p[1]',
        percentage: 0.9,
        spineIndex: 4,
        href: 'chapter-5.xhtml',
        pageIndex: 4,
        pageCount: 5,
      },
      'navigation',
    );
    await inFlightWriteStarted.promise;

    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    flushSync();
    expect(target.querySelector('[data-book-open]')).toBeNull();

    deferredInFlightWrite.resolve();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(() => state.openedInitialLocations.length === 3);
    expect(state.openedInitialLocations[2]).toEqual({
      cfi: 'epubcfi(/6/10!/4/2)',
      xpath: '//body/DocFragment[5]/body/p[1]',
      percentage: 0.9,
    });
  });

  it('preserves native settling guard across timer, app-background flush, and window-online events until accepted confirmation', async () => {
    vi.useFakeTimers();
    const { Network } = await import('@capacitor/network');
    const Library = (await import('./Library.svelte')).default;

    // Boot online cleanly and drain initial sync/refresh
    state.connected = true;
    state.connectionType = 'wifi';
    state.onLine = true;
    state.pendingItems = [];

    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(state.seriesRequests).toBe(1);

    // Queue unsynced local progress before radio teardown begins
    state.pendingItems = [
      {
        bookId: seededBook.id,
        payload: JSON.stringify({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 1,
          pageNum: 4,
          bookScrollId: '//body/DocFragment[4]/body/p[1]',
        }),
        revision: 2,
        updatedAt: '2026-09-02T00:10:00.000Z',
      },
    ];
    const baselineRequests = state.totalHttpRequests;

    // Radio teardown starts: plugin emits potential loss / disconnect while Network.getStatus()
    // transiently still reports an active cellular transport during the 300ms settling window.
    state.connected = true;
    state.connectionType = 'cellular';
    for (const listener of state.networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();

    // 100ms into settling: fire app-background flush, window 'online', and a trailing cellular event
    await vi.advanceTimersByTimeAsync(100);
    for (const listener of state.appStateListeners) {
      listener({ isActive: false });
    }
    window.dispatchEvent(new Event('online'));
    for (const listener of state.networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await vi.advanceTimersByTimeAsync(150);

    // Still inside the 300ms settling window (250ms elapsed): zero HTTP requests and still offline
    expect(state.totalHttpRequests).toBe(baselineRequests);
    expect(state.uploadedPayloads).toHaveLength(0);
    expect(state.pendingItems).toHaveLength(1);

    // Hold the 300ms recheck's Network.getStatus() call mid-flight and fire app-background + window 'online'
    // to prove the settling guard is preserved all the way through accepted confirmation.
    const heldConfirmation = createDeferred<ConnectionStatus>();
    const confirmationStarted = createDeferred<void>();
    vi.mocked(Network.getStatus).mockImplementationOnce(async () => {
      confirmationStarted.resolve();
      return heldConfirmation.promise;
    });

    await vi.advanceTimersByTimeAsync(60);
    await confirmationStarted.promise;

    for (const listener of state.appStateListeners) {
      listener({ isActive: false });
    }
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(20);

    expect(state.totalHttpRequests).toBe(baselineRequests);
    expect(state.uploadedPayloads).toHaveLength(0);

    // Radio teardown completes as disconnected: confirmation resolves with 'none' -> zero requests
    state.connected = false;
    state.connectionType = 'none';
    state.onLine = false;
    heldConfirmation.resolve({ connected: false, connectionType: 'none' });
    await vi.advanceTimersByTimeAsync(50);

    expect(state.totalHttpRequests).toBe(baselineRequests);
    expect(state.uploadedPayloads).toHaveLength(0);
    expect(state.pendingItems).toHaveLength(1);

    // Stable reconnection: queued sync and catalog refresh now resume cleanly
    state.connected = true;
    state.connectionType = 'wifi';
    state.onLine = true;
    for (const listener of state.networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await vi.advanceTimersByTimeAsync(350);

    expect(state.uploadedPayloads).toHaveLength(1);
    expect(state.uploadedPayloads[0]).toMatchObject({
      chapterId: 1,
      pageNum: 4,
    });
    expect(state.pendingItems).toHaveLength(0);
  });

  it('retains a rejected final saveLocalProgress on Reader close, refuses stale progress while SQLite still fails, and recovers on reopen and reconnect', async () => {
    const database = await import('../database/database');
    const Library = (await import('./Library.svelte')).default;

    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1. Open book at initial 50% (epubcfi(/6/4!/4/2))
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => state.openedInitialLocations.length === 1);
    expect(state.openedInitialLocations[0]?.cfi).toBe('epubcfi(/6/4!/4/2)');

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[aria-label="Back to library"]')));

    // 2. Stage a final pending relocation on close whose SQLite write rejects (e.g. SQLITE_BUSY)
    state.latestSession!.pendingFlushLocation = {
      cfi: 'epubcfi(/6/12!/4/2)',
      xpath: '//body/DocFragment[6]/body/p[1]',
      percentage: 0.85,
      spineIndex: 5,
      href: 'chapter-6.xhtml',
      pageIndex: 4,
      pageCount: 5,
    };

    vi.mocked(database.saveLocalProgress)
      .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
      .mockRejectedValueOnce(new Error('SQLITE_IOERR: disk I/O error'));

    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Stored SQLite state still holds the old 50% location because the close write rejected
    expect(state.storedState.cfi).toBe('epubcfi(/6/4!/4/2)');

    // 3. Immediate reopen while SQLite still rejects must fail open rather than loading stale 50%
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'Turnleaf could not load the saved reading position. Try opening the book again.',
        ),
      ),
    );
    expect(state.openedInitialLocations).toHaveLength(1);
    expect(target.querySelector('[aria-label="Back to library"]')).toBeNull();

    // 4. SQLite recovers: next reopen retries the retained 85% relocation, persists it, and opens at 85%
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => state.openedInitialLocations.length === 2);
    expect(state.storedState.cfi).toBe('epubcfi(/6/12!/4/2)');
    expect(state.openedInitialLocations[1]).toEqual({
      cfi: 'epubcfi(/6/12!/4/2)',
      xpath: '//body/DocFragment[6]/body/p[1]',
      percentage: 0.85,
    });

    // 5. Also verify single-transient close rejection recovers transparently on immediate reopen + reconnect
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[aria-label="Back to library"]')));

    state.latestSession!.pendingFlushLocation = {
      cfi: 'epubcfi(/6/14!/4/4)',
      xpath: '//body/DocFragment[7]/body/p[2]',
      percentage: 0.9,
      spineIndex: 6,
      href: 'chapter-7.xhtml',
      pageIndex: 4,
      pageCount: 5,
    };
    vi.mocked(database.saveLocalProgress).mockRejectedValueOnce(
      new Error('SQLITE_BUSY: transient lock on close'),
    );

    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(state.storedState.cfi).toBe('epubcfi(/6/12!/4/2)');

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => state.openedInitialLocations.length === 3);
    expect(state.openedInitialLocations[2]).toEqual({
      cfi: 'epubcfi(/6/14!/4/4)',
      xpath: '//body/DocFragment[7]/body/p[2]',
      percentage: 0.9,
    });

    // Reconnect while Reader is open and confirm the recovered 90% location uploads to Kavita
    state.connected = true;
    state.onLine = true;
    for (const listener of state.networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    await waitForCondition(() => state.uploadedPayloads.length >= 1);
    expect(state.uploadedPayloads.at(-1)).toMatchObject({
      chapterId: 1,
      pageNum: 9,
      bookScrollId: '//body/DocFragment[7]/body/p[2]',
    });
  });
});
