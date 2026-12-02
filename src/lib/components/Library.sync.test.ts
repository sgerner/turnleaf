// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import type * as CapacitorCoreModule from '@capacitor/core';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import {
  getBooks,
  getPendingSync,
  getSyncStatus,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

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

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = vi.fn(async () => {});
      displayServerLocation = vi.fn(async () => {});
      displayServerPercentage = vi.fn(async () => {});
      resize = vi.fn();
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      destroy = vi.fn();
    },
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
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
          bookScrollId: null,
        });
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

  it('replays deferred sync attempts after resolvingOpenProgress or dismissing a conflict dialog', async () => {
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

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    verifyDownloadedEpubMock.mockImplementationOnce(() => verifyGate.promise);

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    for (const listener of appStateListeners) listener({ isActive: false });
    expect(progressSaveCount).toBe(0);

    verifyGate.resolve({ relativePath: 'books/book-1.epub', webViewUrl: 'blob:book-1' });
    await waitForCondition(() => Boolean(target.textContent?.includes('Continue from Kavita')));
    expect(progressSaveCount).toBe(0);

    const cancelButton = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    expect(cancelButton).toBeDefined();
    cancelButton!.click();
    flushSync();

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(progressSaveCount).toBe(1);
  });

  it('replaces a stalled pre-disconnect upload on reconnect without recording a failure and aborts on unmount', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/6)', '//body/p[6]', 0.45, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.3, 1);

    const progressSignals: Array<AbortSignal | undefined> = [];
    const firstUploadStarted = deferred<void>();
    const releaseFirstUploadAfterReconnect = deferred<Response>();
    const unmountUploadStarted = deferred<void>();
    let uploadAttempt = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadAttempt += 1;
        progressSignals.push(init?.signal ?? undefined);
        if (uploadAttempt === 1) {
          // Simulate a held request that only settles after disconnect + reconnect.
          firstUploadStarted.resolve();
          return releaseFirstUploadAfterReconnect.promise;
        }
        if (uploadAttempt <= 3) {
          return new Response(null, { status: 204 });
        }
        unmountUploadStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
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

    const { instance } = await mountLibrary();
    await firstUploadStarted.promise;

    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);

    // Reconnect before the held upload settles: schedules one retry behind its settlement.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(progressSignals[0]?.aborted).toBe(true);
    expect(uploadAttempt).toBe(1);

    // Let the aborted pre-disconnect request finally reject after reconnect; queued retry flushes both books.
    releaseFirstUploadAfterReconnect.reject(new DOMException('Aborted', 'AbortError'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(uploadAttempt).toBe(3);

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.6, 1);
    for (const listener of appStateListeners) listener({ isActive: false });
    await unmountUploadStarted.promise;

    const index = mountedInstances.indexOf(instance);
    if (index >= 0) mountedInstances.splice(index, 1);
    await unmount(instance);

    expect(progressSignals[3]?.aborted).toBe(true);
    await expect(getSyncStatus(server.id)).resolves.toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });
  });

  it('refreshes syncStatus immediately when local progress is saved offline', async () => {
    networkConnected = false;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}));

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-actions]')));

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    flushSync();

    const markReadButton = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Mark as read',
    );
    expect(markReadButton).toBeDefined();
    markReadButton!.click();

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('1 reading progress update waiting to sync.')),
    );
  });

  it('routes manual Reader sync through generation-bound syncWork across disconnect/reconnect and preserves upload failure errors', async () => {
    const progressSignals: Array<AbortSignal | undefined> = [];
    const stalledManualUploadStarted = deferred<void>();
    const releaseStalledManualUpload = deferred<Response>();
    let uploadAttempt = 0;
    let failUploads = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        uploadAttempt += 1;
        progressSignals.push(init?.signal ?? undefined);
        if (failUploads) {
          return jsonResponse({}, 500);
        }
        if (uploadAttempt === 1) {
          stalledManualUploadStarted.resolve();
          return releaseStalledManualUpload.promise;
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
          bookScrollId: null,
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

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label="Show reading controls"]')),
    );
    flushSync();

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.25, 1);

    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();

    const syncButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Sync latest reading position"]',
    );
    expect(syncButton).not.toBeNull();
    syncButton!.click();

    await stalledManualUploadStarted.promise;

    // Brief disconnect preserves in-flight upload until reconnect replaces it.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);

    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(progressSignals[0]?.aborted).toBe(true);

    releaseStalledManualUpload.reject(new DOMException('Aborted', 'AbortError'));
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes('Reading progress is saved here and still waiting to upload.'),
      ),
    );
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(uploadAttempt).toBe(2);

    // Subsequent manual Reader sync once online succeeds cleanly.
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();
    await waitForCondition(() => Boolean(target.textContent?.includes('Reading progress synced.')));

    // Server error during manual Reader sync still reports progressWaitingToUpload.
    failUploads = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.5, 1);
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();

    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes('Reading progress is saved here and still waiting to upload.'),
      ),
    );
  });
});
