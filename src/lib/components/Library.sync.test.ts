// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import type * as CapacitorCoreModule from '@capacitor/core';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ThemesModule from '../themes/themes';
import {
  getBooks,
  getPendingSync,
  getSeriesSyncState,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';

const nativeRuntime = vi.hoisted(() => ({
  enabled: false,
  inDatabase: false,
  getSyncStatusGate: null as (() => Promise<void>) | null,
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => nativeRuntime.enabled && !nativeRuntime.inDatabase,
      getPlatform: () => (nativeRuntime.enabled ? 'android' : 'web'),
    },
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      get: vi.fn(),
      request: vi.fn(),
    },
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  const wrap = <Args extends unknown[], Result>(
    fn: (...args: Args) => Result,
  ): ((...args: Args) => Result) => {
    return (...args: Args): Result => {
      const previous = nativeRuntime.inDatabase;
      nativeRuntime.inDatabase = true;
      try {
        return fn(...args);
      } finally {
        nativeRuntime.inDatabase = previous;
      }
    };
  };
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(actual)) {
    wrapped[key] =
      typeof value === 'function' ? wrap(value as (...args: unknown[]) => unknown) : value;
  }
  wrapped.getSyncStatus = async (serverId: string) => {
    await nativeRuntime.getSyncStatusGate?.();
    return (wrapped.getSyncStatusBase as typeof actual.getSyncStatus)(serverId);
  };
  wrapped.getSyncStatusBase = wrap(actual.getSyncStatus);
  return wrapped;
});

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
const appStateListeners = new Set<(state: { isActive: boolean }) => void>();
let networkConnected = true;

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

const verifyDownloadedEpubMock = vi.fn(async (path: string) => ({
  relativePath: path,
  webViewUrl: `blob:${path}`,
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(async () => 'cover'),
    clearCoverCache: vi.fn(async () => {}),
    clearDownloadedBooks: vi.fn(async () => {}),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: (path: string) => verifyDownloadedEpubMock(path),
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
  title: 'The Left Hand of Darkness',
  author: 'Ursula K. Le Guin',
  series: 'Hainish Cycle',
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: null,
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seriesListItem(pagesRead = 0) {
  return {
    id: 1,
    libraryId: 1,
    name: seededBook.title,
    format: 3,
    pages: 100,
    pagesRead,
  };
}

function seriesDetailPayload(pagesRead = 0) {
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
            pages: 100,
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
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await check()).toBe(true);
}

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];

async function mountLibrary(
  options: {
    apiKey?: string;
    onApiKeyChange?: (next: string) => void;
  } = {},
) {
  const Library = (await import('./Library.svelte')).default;
  const target = document.createElement('div');
  target.className = 'app-stage';
  document.body.appendChild(target);
  containers.push(target);
  const instance = mount(Library, {
    target,
    props: {
      server,
      apiKey: options.apiKey ?? 'initial-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: options.onApiKeyChange ?? vi.fn(),
      onServerDeleted: vi.fn(),
      onChangeServerAddress: vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance };
}

beforeEach(async () => {
  nativeRuntime.enabled = false;
  nativeRuntime.getSyncStatusGate = null;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(CapacitorHttp.get).mockReset();
  networkConnected = true;
  networkListeners.clear();
  appStateListeners.clear();
  verifyDownloadedEpubMock.mockClear();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  if (!Element.prototype.animate) {
    Element.prototype.animate = () => {
      const animation = {
        cancel: () => undefined,
        finish: () => undefined,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        finished: Promise.resolve(),
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    };
  }
  await saveServer(server);
  await reconcileBooks(server.id, [seededBook]);
});

afterEach(async () => {
  for (const instance of mountedInstances.splice(0)) {
    await unmount(instance);
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  clearDiagnostics();
  nativeRuntime.getSyncStatusGate = null;
  nativeRuntime.enabled = false;
  nativeRuntime.inDatabase = false;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Library concurrent progress uploads and catalog refreshes', () => {
  it('does not start another refresh for a connected event while already online', async () => {
    let seriesRequests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        seriesRequests += 1;
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Android can report a new connected network during a Wi-Fi-to-cellular handoff.
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(seriesRequests).toBe(1);
  });

  it('starts saveProgress on online mount without awaiting catalog pagination and retains local progress', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[4]', 0.4);

    const requestOrder: string[] = [];
    const releaseDetail = deferred<void>();
    const progressUploaded = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress' || url.pathname.startsWith('/api/Series/')) {
        requestOrder.push(url.pathname);
      }
      if (url.pathname === '/api/Reader/progress') {
        progressUploaded.resolve();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        await releaseDetail.promise;
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    await mountLibrary();
    await progressUploaded.promise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(requestOrder[0]).toBe('/api/Reader/progress');
    expect(await getPendingSync(server.id)).toEqual([]);

    releaseDetail.resolve();
    await waitForCondition(() => requestOrder.includes('/api/Series/series-detail'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const booksAfterReconcile = await getBooks(server.id);
    expect(booksAfterReconcile[0]?.pagesRead).toBe(40);
  });

  it('uploads queued progress during a brief reconnect window and cancels only catalog refresh on disconnect', async () => {
    networkConnected = false;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.55, 2);

    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/2)', '//body/p[2]', 0.3, 1);

    const catalogSignals: AbortSignal[] = [];
    const progressSignals: Array<AbortSignal | undefined> = [];
    const secondUploadGate = deferred<void>();
    const secondUploadStarted = deferred<void>();
    let uploadCalls = 0;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadCalls += 1;
        progressSignals.push(init?.signal ?? undefined);
        if (uploadCalls === 2) {
          secondUploadStarted.resolve();
          await secondUploadGate.promise;
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        if (init?.signal) catalogSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchSpy).not.toHaveBeenCalled();

    // Brief reconnection window begins
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }

    await secondUploadStarted.promise;
    await waitForCondition(() => catalogSignals.length === 1);
    expect(uploadCalls).toBe(2);

    // Network drops mid-refresh (within 2-second window): catalog refresh aborts, in-flight upload does not
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    expect(catalogSignals[0]?.aborted).toBe(true);
    expect(progressSignals[1]?.aborted).toBe(false);

    secondUploadGate.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
  });

  it('awaits active syncWork in updateApiKey before switching keys, then runs syncProgress and refresh concurrently while preserving notice', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/6)', '//body/p[6]', 0.6, 1);

    const oldUploadStarted = deferred<void>();
    const finishOldUpload = deferred<Response>();
    const stalledNewKeyCatalogDetail = deferred<void>();
    const newKeyUploadCompleted = deferred<void>();
    const observedCalls: Array<{ path: string; apiKey: string | null }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const key = headers.get('x-api-key');
      observedCalls.push({ path: url.pathname, apiKey: key });

      if (url.pathname === '/api/Reader/progress') {
        if (key === 'expired-key') {
          oldUploadStarted.resolve();
          return finishOldUpload.promise;
        }
        if (key === 'valid-replacement-key') {
          newKeyUploadCompleted.resolve();
          return new Response(null, { status: 204 });
        }
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Health') {
        return jsonResponse({ version: '0.8.4' });
      }
      if (url.pathname === '/api/Series/v2') {
        if (key === 'expired-key') {
          return jsonResponse([], 401);
        }
        return jsonResponse([seriesListItem(60)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        await stalledNewKeyCatalogDetail.promise;
        return jsonResponse(seriesDetailPayload(60));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const onApiKeyChange = vi.fn();
    const { target } = await mountLibrary({
      apiKey: 'expired-key',
      onApiKeyChange,
    });

    await oldUploadStarted.promise;

    // Open settings and submit replacement key while old upload is still in flight
    const settingsButton = target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]');
    expect(settingsButton).not.toBeNull();
    settingsButton!.click();
    flushSync();

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'valid-replacement-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = keyInput!.closest('form');
    expect(form).not.toBeNull();
    form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      observedCalls.some(
        (call) => call.path === '/api/Library/libraries' && call.apiKey === 'valid-replacement-key',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Neither new-key upload nor new-key catalog refresh may start before old syncWork settles
    expect(onApiKeyChange).not.toHaveBeenCalled();
    expect(
      observedCalls.some(
        (call) => call.path === '/api/Reader/progress' && call.apiKey === 'valid-replacement-key',
      ),
    ).toBe(false);

    // Finish old upload with 401 auth rejection
    finishOldUpload.resolve(jsonResponse({}, 401));

    // New key takes effect and uploads progress immediately while catalog detail is still stalled
    await newKeyUploadCompleted.promise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(onApiKeyChange).toHaveBeenCalledWith('valid-replacement-key');
    expect(target.textContent).toContain('API key updated.');

    stalledNewKeyCatalogDetail.resolve();
    await waitForCondition(() =>
      observedCalls.some(
        (call) =>
          call.path === '/api/Series/series-detail' && call.apiKey === 'valid-replacement-key',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Catalog refresh preserved the newer 'API key updated.' status notice
    expect(target.textContent).toContain('API key updated.');
  });

  it('preserves authentication failure notices from runProgressSync when refreshCatalog runs concurrently or after abort', async () => {
    networkConnected = false;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    let seriesAttempt = 0;
    const releaseAbortedCleanup = deferred<void>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        return jsonResponse({}, 401);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesAttempt += 1;
        if (seriesAttempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                void releaseAbortedCleanup.promise.then(() =>
                  reject(new DOMException('Aborted', 'AbortError')),
                );
              },
              { once: true },
            );
          });
        }
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ apiKey: 'revoked-key' });
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Connect, then disconnect while first catalog refresh is still unwinding
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await waitForCondition(() => seriesAttempt === 1);

    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    // Reconnect immediately: syncProgress fails with 401 before the second refreshCatalog begins
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'Kavita rejected the saved auth key. Update it in Settings to sync reading progress.',
        ),
      ),
    );

    // Let the aborted refresh finish unwinding so the queued second refreshCatalog starts and completes
    releaseAbortedCleanup.resolve();
    await waitForCondition(() => seriesAttempt === 2);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(target.textContent).toContain(
      'Kavita rejected the saved auth key. Update it in Settings to sync reading progress.',
    );
  });

  it('pauses automatic progress uploads while opening a book or resolving a reading conflict', async () => {
    let progressSaveCount = 0;
    const verifyGate = deferred<{ relativePath: string; webViewUrl: string }>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        progressSaveCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 75,
          bookScrollId: '//body/p[75]',
          lastModifiedUtc: '2026-09-08T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Queue a new local relocation while online right before opening the book
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);

    // Start opening the book while online (resolvingOpenProgress = true while verifyGate is pending)
    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    flushSync();

    // Trigger background & reconnect events while resolvingOpenProgress is active
    for (const listener of appStateListeners) listener({ isActive: false });
    for (const listener of networkListeners) listener({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressSaveCount).toBe(0);

    // Complete verification -> conflict modal opens because pending local (//body/p[2]) and remote (//body/p[75]) diverged
    verifyGate.resolve({ relativePath: 'books/book-1.epub', webViewUrl: 'blob:book-1' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Continue from Kavita')));

    // Trigger background & reconnect events while conflict modal is open
    for (const listener of appStateListeners) listener({ isActive: false });
    for (const listener of networkListeners) listener({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressSaveCount).toBe(0);
  });

  it('hides No EPUB books found while cold sync is active and renders progressive batches before later batches finish', async () => {
    window.localStorage.clear();
    await saveServer(server);

    const releaseSeriesList = deferred<void>();
    const releaseSecondBatch = deferred<void>();
    const totalSeries = 12; // Batch 1: series 1..8, Batch 2: series 9..12

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        await releaseSeriesList.promise;
        return jsonResponse(
          Array.from({ length: totalSeries }, (_, idx) => ({
            id: idx + 1,
            libraryId: 1,
            name: `Progressive Book ${String(idx + 1).padStart(2, '0')}`,
            format: 3,
            pages: 100,
            pagesRead: 0,
            created: '2026-09-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
            lastChapterAddedUtc: '2026-09-01T00:00:00Z',
          })),
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId > 8) {
          await releaseSecondBatch.promise;
        }
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Progressive Book ${String(seriesId).padStart(2, '0')}`,
                  titleName: `Progressive Book ${String(seriesId).padStart(2, '0')}`,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 1024 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();

    // Once local savedBooks ([]) finish loading, active sync indicator shows instead of "No EPUB books found."
    await waitForCondition(() => Boolean(target.textContent?.includes('Refreshing library')));
    expect(target.textContent).not.toContain('No EPUB books found.');

    // Release /api/Series/v2 so Batch 1 (series 1..8) resolves while Batch 2 (series 9..12) stalls
    releaseSeriesList.resolve();
    await waitForCondition(() => Boolean(target.textContent?.includes('Progressive Book 01')));

    expect(target.textContent).toContain('8 of 8 books');
    expect(target.textContent).not.toContain('12 of 12 books');
    expect((await getBooks(server.id)).length).toBe(8);

    // Release Batch 2 and verify all 12 books and fingerprints complete
    releaseSecondBatch.resolve();
    await waitForCondition(() => Boolean(target.textContent?.includes('12 of 12 books')));
    expect((await getBooks(server.id)).length).toBe(12);
    expect((await getSeriesSyncState(server.id)).fingerprints.size).toBe(12);
  });

  it('shows No EPUB books found once refresh finishes on an empty remote catalog', async () => {
    window.localStorage.clear();
    await saveServer(server);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([]);
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.textContent?.includes('No EPUB books found.')));
  });

  it('calls getSeriesDetail zero times on an unchanged repeat launch across a multi-page 5,000-series catalog', async () => {
    const catalogSize = 5_000;
    const pageSize = 500;
    const remoteCatalog = Array.from({ length: catalogSize }, (_, idx) => ({
      id: idx + 1,
      libraryId: 1,
      name: `Series ${idx + 1}`,
      format: 3,
      pages: 200,
      pagesRead: 0,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-01-10T00:00:00Z',
    }));

    await reconcileBooks(
      server.id,
      remoteCatalog.map((item) => ({
        ...seededBook,
        id: `${server.id}:${item.id}:${item.id * 10}`,
        seriesId: item.id,
        volumeId: item.id,
        chapterId: item.id * 10,
        title: item.name,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 1024,
      })),
      {
        preserveMissing: false,
        seriesFingerprints: remoteCatalog.map((item) => ({
          seriesId: item.id,
          libraryId: item.libraryId,
          name: item.name,
          format: item.format,
          pages: item.pages,
          pagesRead: item.pagesRead,
          created: item.created,
          latestReadDate: item.latestReadDate,
          lastChapterAddedUtc: item.lastChapterAddedUtc,
        })),
      },
    );

    let seriesPageCalls = 0;
    let detailCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        seriesPageCalls += 1;
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        const start = (pageNumber - 1) * pageSize;
        return jsonResponse(remoteCatalog.slice(start, start + pageSize));
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailCalls += 1;
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    // 5,000 series requires 10 full pages of 500 + 1 final empty page = 11 /api/Series/v2 requests
    await waitForCondition(() => seriesPageCalls === 11);
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    expect(detailCalls).toBe(0);
  });

  it('fetches series details only for series that changed pages, pagesRead, latestReadDate, or lastChapterAddedUtc', async () => {
    const initialSeries = [1, 2, 3, 4, 5].map((id) => ({
      id,
      libraryId: 1,
      name: `Delta Series ${id}`,
      format: 3,
      pages: 100,
      pagesRead: 10,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '2026-02-01T00:00:00Z',
      lastChapterAddedUtc: '2026-01-15T00:00:00Z',
    }));

    let currentRemoteSeries = initialSeries.map((item) => ({ ...item }));
    const fetchedSeriesIds: number[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse(currentRemoteSeries);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        fetchedSeriesIds.push(seriesId);
        const seriesMeta = currentRemoteSeries.find((s) => s.id === seriesId)!;
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `${seriesMeta.name} (${seriesMeta.pages}p)`,
                  titleName: `${seriesMeta.name} (${seriesMeta.pages}p)`,
                  pages: seriesMeta.pages,
                  pagesRead: seriesMeta.pagesRead,
                  lastReadingProgressUtc: seriesMeta.latestReadDate,
                  format: 3,
                  files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 1024 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => fetchedSeriesIds.length === 5);
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    // Unchanged manual refresh calls getSeriesDetail zero times
    fetchedSeriesIds.length = 0;
    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchedSeriesIds).toEqual([]);

    // Mutate pages (series 2), pagesRead (series 3), latestReadDate (series 4), and lastChapterAddedUtc (series 5); keep series 1 unchanged
    currentRemoteSeries = [
      { ...initialSeries[0]! },
      { ...initialSeries[1]!, pages: 140 },
      { ...initialSeries[2]!, pagesRead: 25 },
      { ...initialSeries[3]!, latestReadDate: '2026-03-10T00:00:00Z' },
      { ...initialSeries[4]!, lastChapterAddedUtc: '2026-03-12T00:00:00Z' },
    ];

    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => fetchedSeriesIds.length === 4);
    await waitForCondition(() => Boolean(target.textContent?.includes('Delta Series 2 (140p)')));

    expect(fetchedSeriesIds.sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
    const updatedBooks = await getBooks(server.id);
    expect(updatedBooks.find((b) => b.seriesId === 2)?.pages).toBe(140);
    expect(updatedBooks.find((b) => b.seriesId === 3)?.pagesRead).toBe(25);
  });

  it('isolates HTTP 404 on a missing series while updating healthy series, retaining downloaded books, and redacting diagnostics', async () => {
    window.localStorage.clear();
    await saveServer(server);
    const s1Downloaded: BookRecord = {
      ...seededBook,
      id: 'server-1:1:10',
      seriesId: 1,
      title: 'Secret Downloaded Title',
      downloadPath: 'books/secret-1.epub',
      downloadStatus: 'available',
    };
    const s1Unretained: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      seriesId: 1,
      chapterId: 11,
      title: 'Secret Unretained Title',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    await reconcileBooks(server.id, [s1Downloaded, s1Unretained]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Secret Missing Series',
            format: 3,
            pages: 100,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
          },
          {
            id: 2,
            libraryId: 1,
            name: 'Healthy Series Two',
            format: 3,
            pages: 150,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 1) {
          return jsonResponse({ message: 'Series Secret Missing Series not found' }, 404);
        }
        return jsonResponse({
          volumes: [
            {
              id: 2,
              chapters: [
                {
                  id: 20,
                  volumeId: 2,
                  title: 'Healthy Series Two',
                  titleName: 'Healthy Series Two',
                  pages: 150,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 20, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ apiKey: 'secret-api-key-777' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Healthy Series Two')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const saved = await getBooks(server.id);
    expect(saved.find((b) => b.id === s1Unretained.id)).toBeUndefined();
    expect(saved.find((b) => b.id === s1Downloaded.id)).toMatchObject({
      remoteAvailable: false,
      downloadPath: 'books/secret-1.epub',
    });
    expect(saved.find((b) => b.seriesId === 2)).toMatchObject({
      title: 'Healthy Series Two',
      remoteAvailable: true,
    });

    const diag = exportDiagnostics({ appVersion: '0.4.0', platform: 'web' });
    expect(diag).toContain('request endpoint=/api/Series/series-detail status=404');
    expect(diag).not.toContain('kavita.example');
    expect(diag).not.toContain('secret-api-key-777');
    expect(diag).not.toContain('Secret Missing Series');
    expect(diag).not.toContain('Secret Downloaded Title');
  });

  it('preserves existing local books and skips global deletion when one series fails with 503 or invalid-response', async () => {
    const vanishedUnretained: BookRecord = {
      ...seededBook,
      id: 'server-1:99:990',
      seriesId: 99,
      chapterId: 990,
      title: 'Vanished Series Kept Because Sweep Incomplete',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const brokenSeriesBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:10',
      seriesId: 1,
      title: 'Preserved Local Entry For Broken Series',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    await reconcileBooks(server.id, [brokenSeriesBook, vanishedUnretained]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Broken 503 Series',
            format: 3,
            pages: 100,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
          },
          {
            id: 2,
            libraryId: 1,
            name: 'Malformed Detail Series',
            format: 3,
            pages: 100,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
          },
          {
            id: 3,
            libraryId: 1,
            name: 'Healthy Updated Series',
            format: 3,
            pages: 180,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 1) {
          return jsonResponse({ message: 'Gateway timeout' }, 503);
        }
        if (seriesId === 2) {
          return jsonResponse({ volumes: 'not-an-array' }, 200);
        }
        return jsonResponse({
          volumes: [
            {
              id: 3,
              chapters: [
                {
                  id: 30,
                  volumeId: 3,
                  title: 'Healthy Updated Series',
                  titleName: 'Healthy Updated Series',
                  pages: 180,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 30, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ apiKey: 'secret-token-503' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Healthy Updated Series')));
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'Kavita returned some incomplete details. Available books were updated and previously saved entries were kept.',
        ),
      ),
    );

    const saved = await getBooks(server.id);
    expect(saved.map((b) => b.title)).toEqual(
      expect.arrayContaining([
        'Preserved Local Entry For Broken Series',
        'Vanished Series Kept Because Sweep Incomplete',
        'Healthy Updated Series',
      ]),
    );

    const diag = exportDiagnostics({ appVersion: '0.4.0', platform: 'web' });
    expect(diag).toContain('request endpoint=/api/Series/series-detail status=503');
    expect(diag).toContain('response endpoint=/api/Series/series-detail');
    expect(diag).not.toContain('kavita.example');
    expect(diag).not.toContain('secret-token-503');
    expect(diag).not.toContain('Broken 503 Series');
  });

  it('aborts refreshCatalog immediately on HTTP 401/403 or mid-run disconnect without deleting saved or progressive books', async () => {
    window.localStorage.clear();
    await saveServer(server);
    const preExistingUnretained: BookRecord = {
      ...seededBook,
      id: 'server-1:90:900',
      seriesId: 90,
      chapterId: 900,
      title: 'Saved Unretained Book Kept On Auth Or Abort',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    await reconcileBooks(server.id, [preExistingUnretained]);

    let failSecondBatchWith403 = true;
    const totalSeries = 10; // Batch 1: 1..8, Batch 2: 9..10

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse(
          Array.from({ length: totalSeries }, (_, idx) => ({
            id: idx + 1,
            libraryId: 1,
            name: `Batch Book ${idx + 1}`,
            format: 3,
            pages: 100,
            pagesRead: 0,
            created: '2026-01-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
          })),
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 9 && failSecondBatchWith403) {
          return jsonResponse({}, 403);
        }
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Batch Book ${seriesId}`,
                  titleName: `Batch Book ${seriesId}`,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 1024 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ apiKey: 'expiring-token' });
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita rejected the saved auth key.')),
    );

    // Batch 1 (8 books) AND pre-existing unretained book (series 90) remain intact!
    const booksAfter403 = await getBooks(server.id);
    expect(booksAfter403.some((b) => b.id === preExistingUnretained.id)).toBe(true);
    expect(booksAfter403.filter((b) => b.seriesId >= 1 && b.seriesId <= 8)).toHaveLength(8);
    expect(booksAfter403.some((b) => b.seriesId === 9 || b.seriesId === 10)).toBe(false);

    // When auth is fixed and refresh completes cleanly, Batch 1 is skipped via saved fingerprints,
    // Batch 2 (9..10) finishes, and missing series 90 is cleaned up!
    failSecondBatchWith403 = false;
    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => Boolean(target.textContent?.includes('Batch Book 10')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const booksAfterRecovery = await getBooks(server.id);
    expect(booksAfterRecovery).toHaveLength(10);
    expect(booksAfterRecovery.some((b) => b.id === preExistingUnretained.id)).toBe(false);
  });

  it('skips unchanged series details during delta refresh while remapping rescanned series lineage and retrying pending progress upload', async () => {
    window.localStorage.clear();
    await saveServer(server);

    const unchangedSeries = {
      id: 1,
      libraryId: 1,
      name: 'Unchanged Saga',
      format: 3,
      pages: 300,
      pagesRead: 0,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-01-05T00:00:00Z',
    };
    const unchangedBook: BookRecord = {
      ...seededBook,
      id: `${server.id}:1:10`,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      title: 'Unchanged Saga',
      pages: 300,
      pagesRead: 0,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 100_000,
      remoteFileSize: 100_000,
    };
    const oldRescannedBook: BookRecord = {
      ...seededBook,
      id: `${server.id}:42:100`,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'Hyperion',
      author: 'Dan Simmons',
      pages: 480,
      pagesRead: 120,
      downloadPath: 'epubs/hyperion-v1.epub',
      downloadStatus: 'available',
      fileSize: 200_000,
      remoteFileSize: 200_000,
      downloadedBytes: 200_000,
      downloadedPages: 480,
      chapterKey: 'isbn:9780553283686',
    };

    await reconcileBooks(server.id, [unchangedBook, oldRescannedBook], {
      preserveMissing: false,
      seriesFingerprints: [
        {
          seriesId: 1,
          libraryId: 1,
          name: 'Unchanged Saga',
          format: 3,
          pages: 300,
          pagesRead: 0,
          created: '2026-01-01T00:00:00Z',
          latestReadDate: '0001-01-01T00:00:00',
          lastChapterAddedUtc: '2026-01-05T00:00:00Z',
        },
        {
          seriesId: 42,
          libraryId: 1,
          name: 'Hyperion',
          format: 3,
          pages: 480,
          pagesRead: 120,
          created: '2026-01-01T00:00:00Z',
          latestReadDate: '2026-01-02T00:00:00Z',
          lastChapterAddedUtc: '2026-01-05T00:00:00Z',
        },
      ],
    });
    await saveLocalProgress(oldRescannedBook, 'epubcfi(/6/6)', '/body/p[1]', 0.25);

    const fetchedDetailSeriesIds: number[] = [];
    const uploadedProgressPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        uploadedProgressPayloads.push(body);
        if (body.chapterId === 100) {
          // Stale chapter ID before refresh returns 500/404 on Kavita
          return jsonResponse({ message: 'Chapter not found' }, 500);
        }
        return jsonResponse({});
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          unchangedSeries,
          {
            id: 43,
            libraryId: 1,
            name: 'Hyperion',
            format: 3,
            pages: 510,
            pagesRead: 0,
            created: '2026-03-01T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
            lastChapterAddedUtc: '2026-03-01T00:00:00Z',
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        fetchedDetailSeriesIds.push(seriesId);
        return jsonResponse({
          volumes: [
            {
              id: 430,
              chapters: [
                {
                  id: 102,
                  volumeId: 430,
                  title: 'Hyperion',
                  titleName: 'Hyperion',
                  pages: 510,
                  pagesRead: 0,
                  isbn: '978-0-553-28368-6',
                  writers: [{ name: 'Dan Simmons' }],
                  format: 3,
                  files: [{ id: 102, format: 3, extension: '.epub', bytes: 240_000 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    await mountLibrary();
    await waitForCondition(() =>
      uploadedProgressPayloads.some((payload) => payload.chapterId === 102),
    );

    // Unchanged series 1 was skipped via delta fingerprint; only series 43 was fetched
    expect(fetchedDetailSeriesIds).toEqual([43]);
    // Post-refresh retry uploaded remapped progress to series 43 / chapter 102
    expect(uploadedProgressPayloads.at(-1)).toMatchObject({
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      pageNum: 120,
    });
    const finalBooks = await getBooks(server.id);
    expect(finalBooks.map((b) => b.id).sort()).toEqual([
      `${server.id}:1:10`,
      `${server.id}:43:102`,
    ]);
    expect(finalBooks.find((b) => b.id === `${server.id}:43:102`)).toMatchObject({
      downloadPath: 'epubs/hyperion-v1.epub',
      downloadOutdated: true,
      pagesRead: 120,
    });
  });

  it('normalizes zoneless conflict timestamps and hides sentinel dates in the conflict dialog', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      let remoteTimestamp = '2026-09-08T14:30:00.1234567';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Reader/get-progress') {
          return jsonResponse({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: 62,
            bookScrollId: '//body/p[62]',
            lastModifiedUtc: remoteTimestamp,
          });
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([seriesListItem(0)]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload(0));
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
        return jsonResponse({});
      });

      const firstMount = await mountLibrary();
      await waitForCondition(() => Boolean(firstMount.target.querySelector('[data-book-open]')));
      await new Promise((resolve) => setTimeout(resolve, 20));

      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
      firstMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();

      await waitForCondition(() =>
        Boolean(firstMount.target.textContent?.includes('Continue from Kavita')),
      );
      const expectedFormatted = new Date('2026-09-08T14:30:00.123Z').toLocaleString();
      const dialog = firstMount.target.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain(`Page 62 of 100 · ${expectedFormatted}`);

      const continueKavitaButton = [...dialog!.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Continue from Kavita'),
      )!;
      continueKavitaButton.click();
      flushSync();
      await waitForCondition(
        async () =>
          (await getBooks(server.id)).find((b) => b.id === seededBook.id)?.lastReadAt ===
          '2026-09-08T14:30:00.123Z',
      );

      await unmount(firstMount.instance);
      mountedInstances.pop();
      firstMount.target.remove();
      containers.pop();

      // Reopen with a 0001-01-01 sentinel timestamp: separator and date must be hidden.
      remoteTimestamp = '0001-01-01T00:00:00';
      const secondMount = await mountLibrary();
      await waitForCondition(() => Boolean(secondMount.target.querySelector('[data-book-open]')));
      await new Promise((resolve) => setTimeout(resolve, 20));

      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.3, 1);
      secondMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();

      await waitForCondition(() =>
        Boolean(secondMount.target.textContent?.includes('Continue from Kavita')),
      );
      const sentinelDialog = secondMount.target.querySelector('[role="dialog"]');
      const kavitaTerm = [...sentinelDialog!.querySelectorAll('dt')].find(
        (dt) => dt.textContent?.trim() === 'Kavita',
      );
      const kavitaDetail = kavitaTerm?.nextElementSibling?.textContent?.trim();
      expect(kavitaDetail).toBe('Page 62 of 100');
      expect(kavitaDetail).not.toContain('·');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('waits for WebView online state when native Network reconnects before navigator.onLine flips', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/DocFragment[2]/p[1]', 0.5, 1);

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    const nativePaths: string[] = [];
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        nativePaths.push(url.pathname);
        if (url.pathname === '/api/Reader/progress') {
          return { data: {}, status: 204, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/v2') {
          return { data: [seriesListItem(50)], status: 200, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { data: seriesDetailPayload(50), status: 200, headers: {}, url: options.url };
        }
        return { data: {}, status: 200, headers: {}, url: options.url };
      },
    );

    await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nativePaths).toEqual([]);

    // Native Network plugin reports connected before Chromium flips navigator.onLine to true
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nativePaths).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);

    // Chromium updates navigator.onLine and dispatches window 'online'
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => nativePaths.includes('/api/Series/v2'));
    expect(nativePaths).toContain('/api/Reader/progress');
  });

  it('recovers from transient native disconnect events when the recheck sees Network.getStatus still active', async () => {
    nativeRuntime.enabled = true;

    let seriesRequests = 0;
    const seriesGate = deferred<HttpResponse>();
    const seriesStarted = deferred<void>();
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Series/v2') {
          seriesRequests += 1;
          if (seriesRequests === 1) {
            seriesStarted.resolve();
            return seriesGate.promise;
          }
          return { data: [seriesListItem(0)], status: 200, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { data: seriesDetailPayload(0), status: 200, headers: {}, url: options.url };
        }
        return { data: {}, status: 200, headers: {}, url: options.url };
      },
    );

    const { target } = await mountLibrary();
    await seriesStarted.promise;

    // Lingering cellular onLost fires connectionType: 'none' while Wi-Fi remains active in getStatus():
    // Library fail-closes immediately and recovers via the scheduled native connectivity recheck.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    seriesGate.resolve({
      data: [seriesListItem(0)],
      status: 200,
      headers: {},
      url: `${server.baseUrl}/api/Series/v2`,
    });

    await waitForCondition(
      () =>
        seriesRequests >= 2 &&
        !target.textContent?.includes('No network connection. Showing your saved library.'),
    );

    // Real disconnect where getStatus() also reports connectionType: 'none' stays offline past recheck
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('No network connection. Showing your saved library.')),
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(target.textContent).toContain('No network connection. Showing your saved library.');
  });

  it('retries syncProgress when a reconnect arrives while an earlier syncWork is unwinding getSyncStatus', async () => {
    let allowUpload = false;
    let uploaded = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        if (!allowUpload) {
          throw new TypeError('Failed to fetch');
        }
        uploaded = true;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(45)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(45));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.45, 1);

    // Hold getSyncStatus inside runProgressSync's finally block after an upload attempt drops offline
    const unwindStarted = deferred<void>();
    const releaseUnwind = deferred<void>();
    nativeRuntime.getSyncStatusGate = async () => {
      unwindStarted.resolve();
      await releaseUnwind.promise;
    };

    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await unwindStarted.promise;

    // Network drops and reconnects while the failed syncWork is still unwinding getSyncStatus
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    nativeRuntime.getSyncStatusGate = null;
    allowUpload = true;
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(uploaded).toBe(false);

    // Release the unwinding syncWork; queued reconnect retry immediately flushes progress
    releaseUnwind.resolve();
    await waitForCondition(() => uploaded);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
  });

  it('fences /api/Reader/progress and /api/Series/v2 during native cellular-then-wifi teardown and offline backgrounding before restart', async () => {
    nativeRuntime.enabled = true;
    const nativePaths: string[] = [];

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        nativePaths.push(url.pathname);
        if (url.pathname === '/api/Series/v2') {
          return { data: [seriesListItem(0)], status: 200, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { data: seriesDetailPayload(0), status: 200, headers: {}, url: options.url };
        }
        if (url.pathname === '/api/Reader/progress') {
          return { data: {}, status: 204, headers: {}, url: options.url };
        }
        return { data: {}, status: 200, headers: {}, url: options.url };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => nativePaths.includes('/api/Series/series-detail'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Queue pending progress right before Android disables cellular then Wi-Fi
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.65, 1);
    nativePaths.length = 0;

    // 1. svc data disable fires potential loss while Wi-Fi is still momentarily reported by getStatus()
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'cellular' });
    }
    // Backgrounding during delayed-disconnect confirmation must defer rather than send /api/Reader/progress
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nativePaths).toEqual([]);

    // 2. svc wifi disable completes radio teardown before the 300ms recheck settles
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('No network connection. Showing your saved library.')),
    );
    await new Promise((resolve) => setTimeout(resolve, 360));

    // Zero authenticated Kavita requests were sent during radio teardown or while offline
    expect(nativePaths).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);
  });
});
