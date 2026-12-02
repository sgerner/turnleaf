// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor, CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import type * as CapacitorCoreModule from '@capacitor/core';
import { Network } from '@capacitor/network';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ThemesModule from '../themes/themes';
import type { ReaderLocation } from '../reader/session';
import { createLibraryFingerprint, serializeServerIdentityBinding } from '../kavita/connection';
import {
  getBooks,
  getPendingSync,
  getReadingState,
  getServer,
  markDownloaded,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { saveApiKey } from '../native/credentials';

let saveLocalProgressInterceptor:
  | ((
      original: typeof DatabaseModule.saveLocalProgress,
      ...args: Parameters<typeof DatabaseModule.saveLocalProgress>
    ) => Promise<void>)
  | null = null;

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
      isNativePlatform: vi.fn(() => nativeRuntime.enabled && !nativeRuntime.inDatabase),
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
  const wrappedSaveLocalProgress = wrap(actual.saveLocalProgress);
  wrapped.saveLocalProgress = (...args: Parameters<typeof DatabaseModule.saveLocalProgress>) =>
    saveLocalProgressInterceptor
      ? saveLocalProgressInterceptor(wrappedSaveLocalProgress, ...args)
      : wrappedSaveLocalProgress(...args);
  wrapped.getSyncStatus = async (serverId: string) => {
    await nativeRuntime.getSyncStatusGate?.();
    return (wrapped.getSyncStatusBase as typeof actual.getSyncStatus)(serverId);
  };
  wrapped.getSyncStatusBase = wrap(actual.getSyncStatus);
  return wrapped;
});

let useMockReader = false;
let latestMockReaderProps: {
  initialCfi: string | null;
  onBack: () => void;
  onRelocated: (location: ReaderLocation) => void;
  onRetryDownload?: (() => Promise<void>) | undefined;
} | null = null;

vi.mock('./Reader.svelte', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  return {
    default: function ReaderOrMock(
      anchor: Comment,
      props: {
        initialCfi: string | null;
        onBack: () => void;
        onRelocated: (location: ReaderLocation) => void;
        onRetryDownload?: (() => Promise<void>) | undefined;
      },
    ) {
      if (!useMockReader) {
        return actual.default(anchor, props);
      }
      const capturedProps = {
        initialCfi: props.initialCfi,
        onBack: () => props.onBack(),
        onRelocated: props.onRelocated,
        onRetryDownload: props.onRetryDownload,
      };
      latestMockReaderProps = capturedProps;
      const marker = document.createElement('div');
      marker.dataset.mockReader = 'true';
      anchor.before(marker);
      return {
        $destroy() {
          marker.remove();
          if (latestMockReaderProps === capturedProps) latestMockReaderProps = null;
        },
      };
    },
  };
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

const clearCoverCacheMock = vi.fn(async () => {});
const clearDownloadedBooksMock = vi.fn(async () => {});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(async () => 'cover'),
    clearCoverCache: (...args: unknown[]) => clearCoverCacheMock(...(args as [])),
    clearDownloadedBooks: (...args: unknown[]) => clearDownloadedBooksMock(...(args as [])),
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

vi.mock('../reader/session', () => ({
  resolveReaderKeyboardAction: vi.fn(() => null),
  ReaderSession: class MockReaderSession {
    open = vi.fn(async () => {});
    tableOfContents = () => [];
    getVisiblePassages = () => [];
    clearTextSelection = vi.fn();
    applyAppearance = vi.fn();
    updateHighlights = vi.fn();
    setSearchHighlight = vi.fn();
    displayServerLocation = vi.fn(async () => true);
    displayServerPercentage = vi.fn(async () => {});
    destroy = vi.fn();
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
    onServerChange?: (server: ServerConfig, apiKey: string) => void;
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
      onServerChange: options.onServerChange ?? vi.fn(),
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
  saveLocalProgressInterceptor = null;
  useMockReader = false;
  latestMockReaderProps = null;
  networkListeners.clear();
  appStateListeners.clear();
  verifyDownloadedEpubMock.mockClear();
  clearCoverCacheMock.mockClear();
  clearDownloadedBooksMock.mockClear();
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
  const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
  await saveServer(server, {
    serverIdentityBinding: serializeServerIdentityBinding({
      serverId: server.id,
      accountKey: '1:reader',
      libraryFingerprint: createLibraryFingerprint(initialLibraries),
      libraries: initialLibraries,
      verifiedAt: '2026-09-01T00:00:00.000Z',
    }),
    pendingIdentityGate: null,
  });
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
      if (url.pathname === '/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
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

    // New key activates and persists a fail-closed identity gate until catalog + account verify
    await waitForCondition(() => onApiKeyChange.mock.calls.length === 1);
    expect(onApiKeyChange).toHaveBeenCalledWith('valid-replacement-key');
    expect(target.textContent).toContain('API key updated.');
    expect(
      observedCalls.some(
        (call) => call.path === '/api/Reader/progress' && call.apiKey === 'valid-replacement-key',
      ),
    ).toBe(false);

    // Once catalog detail resolves and proves continuity, queued progress flushes with the new key
    stalledNewKeyCatalogDetail.resolve();
    await newKeyUploadCompleted.promise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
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

  it('keeps the latest reading progress when retrying a reader download', async () => {
    useMockReader = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') return new Response(null, { status: 204 });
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
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') return jsonResponse(seriesDetailPayload(0));
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => latestMockReaderProps !== null);

    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/12)',
      xpath: '//body/DocFragment[2]/body/p[12]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.65,
      spineIndex: 64,
      pageIndex: 2,
      pageCount: 5,
    });
    await waitForCondition(async () => (await getBooks(server.id))[0]?.pagesRead === 65);
    expect(latestMockReaderProps?.onRetryDownload).toBeDefined();

    await latestMockReaderProps!.onRetryDownload!();

    await expect(getBooks(server.id)).resolves.toMatchObject([
      expect.objectContaining({ id: seededBook.id, pagesRead: 65 }),
    ]);
  });

  it('recomputes visible catalog progress from reader updates after close', async () => {
    useMockReader = true;
    networkConnected = false;
    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => latestMockReaderProps !== null);

    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/10)',
      xpath: '//body/p[10]',
      href: 'ch1.xhtml',
      percentage: 0.45,
      spineIndex: 44,
      pageIndex: 1,
      pageCount: 4,
    });
    await waitForCondition(async () => (await getBooks(server.id))[0]?.pagesRead === 45);
    latestMockReaderProps!.onBack();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    expect(target.textContent).toContain('Continue reading');
    expect(target.textContent).toContain('45%');
    expect(
      target.querySelector('article [role="progressbar"]')?.getAttribute('aria-valuenow'),
    ).toBe('45');
  });

  it('persists the final queued reader location through close and reopen, then ignores a stale reader after a connection switch', async () => {
    useMockReader = true;
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    const firstWriteStarted = deferred<void>();
    const releaseFirstWrite = deferred<void>();
    const persistedCfis: string[] = [];
    saveLocalProgressInterceptor = async (original, book, cfi, xpath, percentage, spineIndex) => {
      persistedCfis.push(cfi);
      if (persistedCfis.length === 1) {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
      await original(book, cfi, xpath, percentage, spineIndex);
    };

    const onServerChange = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://replacement.example') {
        if (url.pathname === '/api/Reader/progress') return new Response(null, { status: 204 });
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') return jsonResponse({ version: '0.8.8' });
        if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem()]);
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload());
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      return jsonResponse({}, 401);
    });

    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(latestMockReaderProps));
    const firstReaderProps = latestMockReaderProps!;
    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/4[ch2-p1]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[1]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.5,
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 7,
    });
    await firstWriteStarted.promise;
    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/10[ch2-p4]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[4]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.5714,
      spineIndex: 1,
      pageIndex: 1,
      pageCount: 7,
    });
    latestMockReaderProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/18[ch2-p8]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[8]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.6428,
      spineIndex: 1,
      pageIndex: 2,
      pageCount: 7,
    });

    latestMockReaderProps!.onBack();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(target.querySelector('[data-mock-reader="true"]')).not.toBeNull();
    releaseFirstWrite.resolve();
    await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);

    const finalCfi = 'epubcfi(/6/4!/4/18[ch2-p8]/1:0)';
    expect(persistedCfis).toEqual(['epubcfi(/6/4!/4/4[ch2-p1]/1:0)', finalCfi]);
    await expect(getReadingState(seededBook.id)).resolves.toMatchObject({
      cfi: finalCfi,
      xpath: '//body/DocFragment[2]/body/p[8]',
      percentage: 0.6428,
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(
      () =>
        Boolean(target.querySelector('[data-mock-reader="true"]')) &&
        latestMockReaderProps !== firstReaderProps,
    );
    expect(latestMockReaderProps?.initialCfi).toBe(finalCfi);
    const staleReaderProps = latestMockReaderProps!;
    staleReaderProps.onBack();
    await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    for (const listener of networkListeners) listener({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 20));

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const changeServerButton = Array.from(target.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Change server address',
    );
    expect(changeServerButton).toBeDefined();
    changeServerButton!.click();
    flushSync();
    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    urlInput.value = 'https://replacement.example';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'replacement-server-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, rotatedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.baseUrl).toBe('https://replacement.example');
    expect(rotatedKey).toBe('replacement-server-key');
    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);

    staleReaderProps.onRelocated({
      cfi: 'epubcfi(/6/4!/4/22[stale-after-rotation]/1:0)',
      xpath: '//body/DocFragment[2]/body/p[11]',
      href: 'OEBPS/text/chapter2.xhtml',
      percentage: 0.8,
      spineIndex: 1,
      pageIndex: 3,
      pageCount: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(persistedCfis).not.toContain('epubcfi(/6/4!/4/22[stale-after-rotation]/1:0)');
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
  });

  it('rotates server identity and isolates queued progress when switching to a different server origin', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const replacementProgressCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://replacement.example') {
        if (url.pathname === '/api/Reader/progress') {
          replacementProgressCalls.push(`${url.origin}${url.pathname}`);
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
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
      }
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
      }
      // Old server rejects requests immediately without 5xx backoff, keeping queued progress pending
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    );
    expect(changeBtn).toBeDefined();
    changeBtn!.click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    urlInput.value = 'https://replacement.example';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'replacement-server-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, rotatedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.baseUrl).toBe('https://replacement.example');
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedKey).toBe('replacement-server-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Old-server queued progress and reading state must never be applied to the replacement server
    expect(replacementProgressCalls).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotatedServer.id)).resolves.toEqual([]);
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
    const replacementBooks = await getBooks(rotatedServer.id);
    expect(replacementBooks[0]?.pagesRead).toBe(0);
  });

  it('verifies catalog identity before reusing queued progress on same-origin subpath updates and rotates when catalog differs', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.7, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const detailGate = deferred<void>();
    const progressPaths: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (
        url.pathname === '/kavita/api/Reader/progress' ||
        url.pathname === '/other/api/Reader/progress'
      ) {
        progressPaths.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
      }
      if (url.pathname.endsWith('/api/Account/refresh-account')) {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/kavita/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/kavita/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/kavita/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/kavita/api/Series/series-detail') {
        await detailGate.promise;
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/other/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/other/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/other/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Unrelated Replacement Book',
            format: 3,
            pages: 320,
            pagesRead: 0,
          },
        ]);
      }
      if (url.pathname === '/other/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: 'Unrelated Replacement Book',
                  titleName: 'Unrelated Replacement Book',
                  pages: 320,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      // Root subpath rejects requests immediately without 5xx backoff
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    // 1. Same-origin subpath migration to the SAME Kavita catalog:
    // queued progress must wait until catalog identity is verified, then upload cleanly
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    let urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/kavita';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    // While series-detail is still in flight, queued progress has NOT been sent yet
    expect(progressPaths).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);

    detailGate.resolve();
    await waitForCondition(() => progressPaths.includes('/kavita/api/Reader/progress'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    // 2. Queue new local progress, then change subpath on the same origin to a DIFFERENT Kavita instance:
    // catalog mismatch rotates server identity and never uploads old-server progress
    const migratedBook = (await getBooks(server.id))[0]!;
    await saveLocalProgress(migratedBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.85, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);
    progressPaths.length = 0;

    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/other';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      onServerChange.mock.calls.some(([cfg]) => (cfg as ServerConfig).id !== server.id),
    );
    const rotated = onServerChange.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(rotated.baseUrl).toBe('https://kavita.example/other');
    expect(rotated.id).not.toBe(server.id);

    await waitForCondition(async () => (await getBooks(rotated.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(progressPaths).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotated.id)).resolves.toEqual([]);
    const otherBooks = await getBooks(rotated.id);
    expect(otherBooks[0]?.title).toBe('Unrelated Replacement Book');
    expect(otherBooks[0]?.pagesRead).toBe(0);
    await expect(getReadingState(`${rotated.id}:1:10`)).resolves.toBeNull();
  });

  it('rotates server namespace and isolates queued progress on same-address key replacement when catalog matches but account identity differs', async () => {
    const accountScopedBook = { ...seededBook, downloadPath: 'books/server-1-1-10.epub' };
    await markDownloaded(
      accountScopedBook.id,
      accountScopedBook.downloadPath!,
      accountScopedBook.fileSize ?? 2048,
    );
    await saveLocalProgress(accountScopedBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const bobProgressCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const key = new Headers(init?.headers).get('x-api-key');
      if (url.pathname === '/api/Reader/progress') {
        if (key === 'bob-replacement-key') {
          bobProgressCalls.push(url.pathname);
          return new Response(null, { status: 204 });
        }
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (key === 'bob-replacement-key') {
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
        }
        if (url.pathname === '/api/Account/refresh-account') {
          return jsonResponse({ id: 2, username: 'bob' });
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
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'bob-replacement-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, nextKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedServer.baseUrl).toBe(server.baseUrl);
    expect(nextKey).toBe('bob-replacement-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Even though Bob's account sees the exact same catalog at the exact same address,
    // Alice's queued progress, reading state, and downloads were isolated and cleaned up.
    expect(bobProgressCalls).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotatedServer.id)).resolves.toEqual([]);
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
    expect((await getBooks(rotatedServer.id))[0]?.pagesRead).toBe(0);
    expect(clearCoverCacheMock).toHaveBeenCalledWith(server.id);
    expect(clearDownloadedBooksMock).toHaveBeenCalledWith({
      serverId: server.id,
      trackedPaths: ['books/server-1-1-10.epub'],
    });
  });

  it('rejects partially overlapping catalogs during pending gate resolution and rotates namespace without leaking queued progress', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:20',
      seriesId: 2,
      volumeId: 2,
      chapterId: 20,
      title: 'The Dispossessed',
      downloadPath: null,
      downloadStatus: 'none',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.55, 1);

    let initialAttempted = false;
    const progressUploads: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (url.pathname === '/overlap/api/Reader/progress') {
        progressUploads.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/overlap/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/overlap/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/overlap/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/overlap/api/Series/v2') {
        // Only seededBook is present; secondBook is missing (partial overlap with another Kavita server)
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/overlap/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/overlap';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      onServerChange.mock.calls.some(([cfg]) => (cfg as ServerConfig).id !== server.id),
    );
    const rotated = onServerChange.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(rotated.id).not.toBe(server.id);

    await waitForCondition(async () => (await getBooks(rotated.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(progressUploads).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotated.id)).resolves.toEqual([]);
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

  it('blocks follow-up native catalog and progress dispatches after disconnect and chains retry once confirmed reconnect settles', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.5, 2);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.3, 1);

    const nativePlatformSpy = vi
      .spyOn(Capacitor, 'isNativePlatform')
      .mockImplementation(() => !new Error().stack?.includes('database.ts'));
    const catalogStarted = deferred<void>();
    const progressStarted = deferred<void>();
    const releaseHeldCatalog = deferred<{
      status: number;
      headers: Record<string, string>;
      url: string;
      data: unknown;
    }>();
    const releaseHeldProgress = deferred<void>();
    const nativePaths: string[] = [];
    let holdInitialWave = true;

    const nativeRequestSpy = vi
      .spyOn(CapacitorHttp, 'request')
      .mockImplementation(async (options) => {
        const pathname = new URL(options.url).pathname;
        nativePaths.push(pathname);
        if (pathname === '/api/Series/v2') {
          if (holdInitialWave) {
            catalogStarted.resolve();
            return releaseHeldCatalog.promise;
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [seriesListItem(50)],
          };
        }
        if (pathname === '/api/Series/series-detail') {
          const base = seriesDetailPayload(50);
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  ...base.volumes[0]!,
                  chapters: [
                    ...base.volumes[0]!.chapters,
                    {
                      ...base.volumes[0]!.chapters[0]!,
                      id: 11,
                      title: secondBook.title,
                      titleName: secondBook.title,
                    },
                  ],
                },
              ],
            },
          };
        }
        if (pathname === '/api/Reader/progress') {
          if (holdInitialWave) {
            holdInitialWave = false;
            progressStarted.resolve();
            await releaseHeldProgress.promise;
            throw new Error('Socket closed on radio teardown');
          }
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      });

    try {
      const { target } = await mountLibrary();
      await Promise.all([catalogStarted.promise, progressStarted.promise]);

      // Disconnect while native /api/Series/v2 and first /api/Reader/progress are in flight
      networkConnected = false;
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }

      // Release held /api/Series/v2 response while offline: must NOT dispatch /api/Series/series-detail
      releaseHeldCatalog.resolve({
        status: 200,
        headers: {},
        url: `${server.baseUrl}/api/Series/v2`,
        data: [seriesListItem(50)],
      });
      // Spurious native reconnect event while Network.getStatus() is still offline must be ignored
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'cellular' });
      }
      for (const listener of appStateListeners) {
        listener({ isActive: false });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(nativePaths).toEqual(['/api/Series/v2', '/api/Reader/progress']);
      expect(target.textContent).toContain('No network connection. Showing your saved library.');

      // Confirmed reconnect arrives BEFORE the old held native progress request finishes unwinding
      networkConnected = true;
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Now let the pre-disconnect socket reject: neither item is marked failed, and the queued
      // post-reconnect sync automatically chains to upload both preserved items cleanly
      releaseHeldProgress.resolve();

      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      await waitForCondition(() => nativePaths.includes('/api/Series/series-detail'));
      expect(target.textContent).not.toContain('failed and remain queued');
      expect(nativePaths.filter((path) => path === '/api/Reader/progress')).toHaveLength(3);
    } finally {
      nativeRequestSpy.mockRestore();
      nativePlatformSpy.mockRestore();
    }
  });

  it('aborts in-flight open-progress and reader sync probes on disconnect without offline retries', async () => {
    const getProgressSignals: AbortSignal[] = [];
    const offlineRequests: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (!networkConnected) {
        offlineRequests.push(url.pathname);
      }
      if (url.pathname === '/api/Reader/get-progress') {
        if (init?.signal) getProgressSignals.push(init.signal);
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

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Start opening the downloaded book while online; openProgressProbe holds /api/Reader/get-progress
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => getProgressSignals.length === 1);

    // Disconnect mid-probe: openProgressProbe aborts without retrying and opens offline
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(getProgressSignals[0]?.aborted).toBe(true);

    await waitForCondition(() => Boolean(target.querySelector('.reader-top-reveal')));
    expect(getProgressSignals).toHaveLength(1);
    expect(offlineRequests).toEqual([]);

    // Reconnect while Reader is open, reveal toolbar, and trigger manual reader sync
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.querySelector('[aria-label="Sync latest reading position"]')),
    );

    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    flushSync();
    await waitForCondition(() => getProgressSignals.length === 2);

    // Disconnect while reader sync /api/Reader/get-progress is in flight: readerSyncController aborts cleanly
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    expect(getProgressSignals[1]?.aborted).toBe(true);
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes('Kavita is unavailable. Your reading position is saved here.'),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(getProgressSignals).toHaveLength(2);
    expect(offlineRequests).toEqual([]);
  });

  it('joins tracked generation-bound progress uploads from manual reader sync across disconnect, reconnect, and reader close', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    const nativePlatformSpy = vi
      .spyOn(Capacitor, 'isNativePlatform')
      .mockImplementation(() => !new Error().stack?.includes('database.ts'));
    const heldProgressStarted = deferred<void>();
    const releaseHeldProgress = deferred<void>();
    const closeFlushStarted = deferred<void>();
    const releaseCloseFlush = deferred<void>();
    const offlineRequests: string[] = [];
    let phase: 'mount' | 'disconnect-race' | 'close-reader' = 'mount';

    const nativeRequestSpy = vi
      .spyOn(CapacitorHttp, 'request')
      .mockImplementation(async (options) => {
        const pathname = new URL(options.url).pathname;
        if (!networkConnected) {
          offlineRequests.push(pathname);
        }
        if (pathname === '/api/Series/v2') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [seriesListItem(0)],
          };
        }
        if (pathname === '/api/Series/series-detail') {
          const base = seriesDetailPayload(0);
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  ...base.volumes[0]!,
                  chapters: [
                    ...base.volumes[0]!.chapters,
                    {
                      ...base.volumes[0]!.chapters[0]!,
                      id: 11,
                      title: secondBook.title,
                      titleName: secondBook.title,
                    },
                  ],
                },
              ],
            },
          };
        }
        if (pathname === '/api/Reader/progress') {
          if (phase === 'disconnect-race') {
            phase = 'mount';
            heldProgressStarted.resolve();
            await releaseHeldProgress.promise;
            throw new Error('Socket closed on disconnect');
          }
          if (phase === 'close-reader') {
            phase = 'mount';
            closeFlushStarted.resolve();
            await releaseCloseFlush.promise;
          }
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (pathname === '/api/Reader/get-progress') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 50,
              bookScrollId: '//body/p[10]',
              lastModifiedUtc: '2026-09-08T00:00:00.000Z',
            },
          };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      });

    try {
      const { target } = await mountLibrary();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('.reader-top-reveal')));

      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.5, 2);
      await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.3, 1);

      phase = 'disconnect-race';
      target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      flushSync();
      await waitForCondition(() =>
        Boolean(target.querySelector('[aria-label="Sync latest reading position"]')),
      );
      target
        .querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!
        .click();
      flushSync();

      await heldProgressStarted.promise;

      // Disconnect and reconnect while manual reader sync's first progress upload is still held on
      // the native bridge: reconnect schedules a deferred retry without sending offline requests,
      // and once the held bridge call unwinds, the queued retry uploads both items cleanly.
      networkConnected = false;
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }

      networkConnected = true;
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await new Promise((resolve) => setTimeout(resolve, 15));

      releaseHeldProgress.resolve();
      await waitForCondition(() =>
        Boolean(
          target.textContent?.includes(
            'Reading progress is saved here and still waiting to upload.',
          ),
        ),
      );
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      expect(offlineRequests).toEqual([]);

      // Closing Reader while online must NOT abort an in-flight server-wide flush started by manual sync
      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/12)', '//body/p[12]', 0.6, 2);
      await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/6)', '//body/p[6]', 0.4, 1);
      phase = 'close-reader';

      if (!target.querySelector('[aria-label="Sync latest reading position"]')) {
        target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
        flushSync();
      }
      await waitForCondition(() =>
        Boolean(target.querySelector('[aria-label="Sync latest reading position"]')),
      );
      target
        .querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!
        .click();
      flushSync();
      await closeFlushStarted.promise;

      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
      flushSync();
      releaseCloseFlush.resolve();

      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      expect(offlineRequests).toEqual([]);
    } finally {
      nativeRequestSpy.mockRestore();
      nativePlatformSpy.mockRestore();
    }
  });

  it('prevents older confirmation probes, aborted caller probes, and stale redirect-hop snapshots from mutating reachability or authorizing requests', async () => {
    const nativePlatformSpy = vi
      .spyOn(Capacitor, 'isNativePlatform')
      .mockImplementation(() => !new Error().stack?.includes('database.ts'));
    const dispatchedUrls: string[] = [];
    const statusQueue: Array<
      () => Promise<{ connected: boolean; connectionType: 'wifi' | 'cellular' | 'none' }>
    > = [];

    const getStatusSpy = vi.spyOn(Network, 'getStatus').mockImplementation(async () => {
      const next = statusQueue.shift();
      if (next) return next();
      return {
        connected: networkConnected,
        connectionType: networkConnected ? 'wifi' : 'none',
      };
    });

    const nativeRequestSpy = vi
      .spyOn(CapacitorHttp, 'request')
      .mockImplementation(async (options) => {
        dispatchedUrls.push(options.url);
        const url = new URL(options.url);
        if (url.pathname === '/api/Series/v2') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [seriesListItem(0)],
          };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: seriesDetailPayload(0),
          };
        }
        if (url.pathname === '/api/Reader/get-progress' && !url.searchParams.has('redirected')) {
          return {
            status: 302,
            headers: { location: '/api/Reader/get-progress?chapterId=10&redirected=1' },
            url: options.url,
            data: '',
          };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      });

    try {
      const { target } = await mountLibrary();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
      dispatchedUrls.length = 0;

      // 1) Older confirmation probe must not overwrite newer cached native status:
      // Queue deferred confirmation probe #1 (stale validated wifi), emit connected event,
      // then run a newer refresh probe #2 returning unvalidated wifi ({ connected: false, connectionType: 'wifi' })
      // that fails with network error to set kavitaUnreachable = true.
      const staleConfirmation = deferred<{
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none';
      }>();
      statusQueue.push(() => staleConfirmation.promise);
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }

      statusQueue.push(async () => ({ connected: false, connectionType: 'wifi' }));
      statusQueue.push(async () => ({ connected: false, connectionType: 'wifi' }));
      nativeRequestSpy.mockImplementationOnce(async (options) => {
        dispatchedUrls.push(options.url);
        throw new Error('LAN server unreachable');
      });

      target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
      flushSync();
      await waitForCondition(() => dispatchedUrls.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Resolve older confirmation with validated wifi: must NOT overwrite lastKnownNativeStatus
      // or clear kavitaUnreachable when WebView connectivity events replay lastKnownNativeStatus.
      staleConfirmation.resolve({ connected: true, connectionType: 'wifi' });
      await new Promise((resolve) => setTimeout(resolve, 15));
      dispatchedUrls.length = 0;
      window.dispatchEvent(new Event('online'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(dispatchedUrls).toEqual([]);

      // 2) Aborted caller's deferred probe on a 302 redirect hop and pre-disconnect/superseded
      // status snapshot must neither mutate reachability nor authorize redirect hop dispatch:
      target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
      flushSync();
      await waitForCondition(() => dispatchedUrls.length >= 2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      dispatchedUrls.length = 0;

      const redirectHopGateEntered = deferred<void>();
      const redirectHopProbe = deferred<{
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none';
      }>();
      // Open-progress initial networkAvailable + Hop 1 ensureClientTransport succeed,
      // Hop 1 returns 302, then Hop 2 ensureClientTransport enters deferred redirectHopProbe.
      statusQueue.push(
        async () => ({ connected: true, connectionType: 'wifi' }),
        async () => ({ connected: true, connectionType: 'wifi' }),
        () => {
          redirectHopGateEntered.resolve();
          return redirectHopProbe.promise;
        },
      );

      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await redirectHopGateEntered.promise;
      expect(dispatchedUrls).toEqual([`${server.baseUrl}/api/Reader/get-progress?chapterId=10`]);

      // Disconnect while Hop 2's status probe is deferred (aborts openProgressProbe and increments disconnectRevision)
      networkConnected = false;
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }
      await waitForCondition(() => Boolean(target.querySelector('.reader-top-reveal')));

      // Resolve Hop 2's pre-disconnect/aborted probe with a stale online snapshot while still offline:
      // must NOT clear offline state, must NOT start reconnect refreshes, and must NOT dispatch Hop 2.
      redirectHopProbe.resolve({ connected: true, connectionType: 'wifi' });
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(dispatchedUrls).toEqual([`${server.baseUrl}/api/Reader/get-progress?chapterId=10`]);

      // Close Reader back to Library and verify reachability remained offline
      target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('[aria-label="Back to library"]')));
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
      expect(target.textContent).toContain('No network connection. Showing your saved library.');

      // 3) Stale pre-event snapshot when networkStatusChange fires mid-probe must re-probe and block dispatch:
      dispatchedUrls.length = 0;
      networkConnected = true;
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await waitForCondition(
        () =>
          dispatchedUrls.some((url) => url.includes('/api/Series/series-detail')) &&
          !target
            .querySelector('p.sr-only[role="status"]')
            ?.textContent?.includes('No network connection. Showing your saved library.'),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      dispatchedUrls.length = 0;

      const preEventProbeEntered = deferred<void>();
      const preEventProbe = deferred<{
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none';
      }>();
      const confirmLossProbe = deferred<{
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none';
      }>();
      statusQueue.push(
        // refreshCatalog initial networkAvailable
        async () => ({ connected: true, connectionType: 'wifi' }),
        // getBookSeries beforeNativeRequest captures stale online snapshot before untyped loss event
        () => {
          preEventProbeEntered.resolve();
          return preEventProbe.promise;
        },
        // confirmNativeNetworkStatus started by untyped loss event (held so stale probe resolves first)
        () => confirmLossProbe.promise,
        // re-probe inside networkAvailable after detecting networkStatusRevision changed
        async () => ({ connected: false, connectionType: 'none' }),
      );

      target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
      flushSync();
      await preEventProbeEntered.promise;

      // Untyped connectivity change increments networkStatusRevision while confirmLossProbe is still pending
      networkConnected = false;
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'wifi' });
      }

      // Resolve stale pre-event probe with online wifi FIRST: must discard stale snapshot, re-probe none, and block request
      preEventProbe.resolve({ connected: true, connectionType: 'wifi' });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(dispatchedUrls).toEqual([]);

      confirmLossProbe.resolve({ connected: false, connectionType: 'none' });
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(dispatchedUrls).toEqual([]);
    } finally {
      getStatusSpy.mockRestore();
      nativeRequestSpy.mockRestore();
      nativePlatformSpy.mockRestore();
    }
  });

  it('prevents closed/reopened or disconnected reader sessions from starting fallback shared uploads or committing detached confirmations across upload waits', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    const nativePlatformSpy = vi
      .spyOn(Capacitor, 'isNativePlatform')
      .mockImplementation(() => !new Error().stack?.includes('database.ts'));
    const statusQueue: Array<
      () => Promise<{ connected: boolean; connectionType: 'wifi' | 'cellular' | 'none' }>
    > = [];
    const getStatusSpy = vi.spyOn(Network, 'getStatus').mockImplementation(async () => {
      const next = statusQueue.shift();
      if (next) return next();
      return {
        connected: networkConnected,
        connectionType: networkConnected ? 'wifi' : 'none',
      };
    });

    let progressUploadCalls = 0;
    let holdUpload = false;
    let uploadStarted = deferred<void>();
    let releaseUpload = deferred<void>();
    let failNextRefresh = false;

    const nativeRequestSpy = vi
      .spyOn(CapacitorHttp, 'request')
      .mockImplementation(async (options) => {
        const pathname = new URL(options.url).pathname;
        if (pathname === '/api/Series/v2') {
          if (failNextRefresh) {
            failNextRefresh = false;
            throw new Error('Temporary Kavita outage');
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [seriesListItem(0)],
          };
        }
        if (pathname === '/api/Series/series-detail') {
          const base = seriesDetailPayload(0);
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  ...base.volumes[0]!,
                  chapters: [
                    ...base.volumes[0]!.chapters,
                    {
                      ...base.volumes[0]!.chapters[0]!,
                      id: 11,
                      title: secondBook.title,
                      titleName: secondBook.title,
                    },
                  ],
                },
              ],
            },
          };
        }
        if (pathname === '/api/Reader/progress') {
          progressUploadCalls += 1;
          if (holdUpload) {
            uploadStarted.resolve();
            await releaseUpload.promise;
          }
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (pathname === '/api/Reader/get-progress') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 75,
              bookScrollId: '//body/p[75]',
              lastModifiedUtc: '2026-09-09T00:00:00.000Z',
            },
          };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      });

    try {
      const { target } = await mountLibrary();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

      // Open seededBook in Session 1
      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('.reader-top-reveal')));

      // Part A: Queue progress on secondBook, hold automatic background sync's Network.getStatus(),
      // mark Kavita unreachable so the automatic sync resolves 'unavailable', join from manual
      // reader sync, then close + reopen seededBook BEFORE automatic sync settles.
      await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.3, 1);
      const autoSyncProbeEntered = deferred<void>();
      const autoSyncProbe = deferred<{
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none';
      }>();
      statusQueue.push(() => {
        autoSyncProbeEntered.resolve();
        return autoSyncProbe.promise;
      });

      // Trigger automatic non-manual sync via app backgrounding
      for (const listener of appStateListeners) {
        listener({ isActive: false });
      }
      await autoSyncProbeEntered.promise;

      // Mark Kavita unreachable via a failed refresh while auto-sync probe is still pending
      failNextRefresh = true;
      // Trigger manual reader sync: joins inFlightAttempt at runSharedProgressSync (1450-1459)
      target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      flushSync();
      await waitForCondition(() =>
        Boolean(target.querySelector('[aria-label="Sync latest reading position"]')),
      );
      target
        .querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!
        .click();
      flushSync();

      // Close Session 1 and reopen seededBook in Session 2 while autoSyncProbe is still pending
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

      failNextRefresh = true;
      target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
      flushSync();
      await new Promise((resolve) => setTimeout(resolve, 15));

      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('.reader-top-reveal')));

      progressUploadCalls = 0;
      // Resolve autoSyncProbe while kavitaUnreachable is true -> auto-sync returns 'unavailable'.
      // Closed Session 1's manual sync MUST NOT start a fallback shared upload!
      autoSyncProbe.resolve({ connected: false, connectionType: 'wifi' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(progressUploadCalls).toBe(0);
      expect((await getPendingSync(server.id)).length).toBe(1);

      // Flush secondBook cleanly so seededBook can prompt with remote confirmation (pageNum: 75)
      target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      flushSync();
      await waitForCondition(() =>
        Boolean(target.querySelector('[aria-label="Sync latest reading position"]')),
      );
      target
        .querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!
        .click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('#reader-sync-confirm-title')));
      expect((await getPendingSync(server.id)).length).toBe(0);

      // Part B1: Start a held upload on secondBook so syncWork is active, confirm Session 2's
      // remote position (accept() waits on syncWork), then close Session 2 and reopen Session 3
      // BEFORE syncWork finishes -> detached confirmation MUST NOT commit!
      await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/8)', '//body/p[8]', 0.45, 2);
      holdUpload = true;
      uploadStarted = deferred<void>();
      releaseUpload = deferred<void>();
      for (const listener of appStateListeners) {
        listener({ isActive: false });
      }
      await uploadStarted.promise;

      const confirmMoveButtons = [
        ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
      ];
      const acceptButton =
        confirmMoveButtons.find((btn) => btn.textContent?.includes('Use Kavita')) ??
        confirmMoveButtons[confirmMoveButtons.length - 1]!;
      acceptButton.click();
      flushSync();

      // Close Session 2 and reopen Session 3 while syncWork is still held
      if (!target.querySelector('[aria-label="Back to library"]')) {
        target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
        flushSync();
      }
      await waitForCondition(() => Boolean(target.querySelector('[aria-label="Back to library"]')));
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('.reader-top-reveal')));

      holdUpload = false;
      releaseUpload.resolve();
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(await getReadingState(seededBook.id)).toBeNull();
      expect((await getBooks(server.id)).find((b) => b.id === seededBook.id)?.pagesRead).toBe(0);

      // Part B2: Obtain remote confirmation in Session 3, hold syncWork on secondBook, click accept(),
      // then disconnect while accept() is waiting on syncWork -> must reject without committing!
      target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      flushSync();
      await waitForCondition(() =>
        Boolean(target.querySelector('[aria-label="Sync latest reading position"]')),
      );
      target
        .querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!
        .click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('#reader-sync-confirm-title')));

      await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/12)', '//body/p[12]', 0.6, 3);
      holdUpload = true;
      uploadStarted = deferred<void>();
      releaseUpload = deferred<void>();
      for (const listener of appStateListeners) {
        listener({ isActive: false });
      }
      await uploadStarted.promise;

      const session3Buttons = [
        ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
      ];
      const session3Accept =
        session3Buttons.find((btn) => btn.textContent?.includes('Use Kavita')) ??
        session3Buttons[session3Buttons.length - 1]!;
      session3Accept.click();
      flushSync();

      // Disconnect while accept() is waiting on syncWork
      networkConnected = false;
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }
      await waitForCondition(() =>
        Boolean(
          target.textContent?.includes(
            'Kavita is unavailable. Your reading position is saved here.',
          ),
        ),
      );

      holdUpload = false;
      releaseUpload.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(await getReadingState(seededBook.id)).toBeNull();
      expect((await getBooks(server.id)).find((b) => b.id === seededBook.id)?.pagesRead).toBe(0);
    } finally {
      getStatusSpy.mockRestore();
      nativeRequestSpy.mockRestore();
      nativePlatformSpy.mockRestore();
    }
  });

  it('preserves API-key operation ownership across overlapping initial probes, testConnection errors, upload waits, and storage writes', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.5, 2);

    const nativePlatformSpy = vi
      .spyOn(Capacitor, 'isNativePlatform')
      .mockImplementation(() => !new Error().stack?.includes('database.ts'));
    const statusQueue: Array<
      () => Promise<{ connected: boolean; connectionType: 'wifi' | 'cellular' | 'none' }>
    > = [];
    const getStatusSpy = vi.spyOn(Network, 'getStatus').mockImplementation(async () => {
      const next = statusQueue.shift();
      if (next) return next();
      return {
        connected: networkConnected,
        connectionType: networkConnected ? 'wifi' : 'none',
      };
    });

    const savedCredentialHistory: string[] = [];
    let latestStoredSecret = 'initial-key';
    const holdKey4Save = deferred<void>();
    const key4SaveEntered = deferred<void>();
    vi.mocked(saveApiKey).mockImplementation(async (_ref, key) => {
      savedCredentialHistory.push(key);
      if (key === 'write-race-key-4') {
        key4SaveEntered.resolve();
        await holdKey4Save.promise;
      }
      latestStoredSecret = key;
    });

    const initialUploadStarted = deferred<void>();
    const releaseInitialUpload = deferred<void>();
    const key2TestEntered = deferred<void>();
    const releaseKey2Test = deferred<void>();
    const staleSuccessKeyEntered = deferred<void>();
    const releaseStaleSuccessKey = deferred<void>();
    const key3TestDone = deferred<void>();
    const versionByKey: Record<string, string> = {
      'stale-probe-key-1': '0.8.1',
      'stale-error-key-2': '0.8.2',
      'stale-success-key-2b': '0.7.9',
      'upload-wait-key-3': '0.8.3',
      'write-race-key-4': '0.8.4',
      'final-winner-key-5': '0.8.5',
    };
    const testedKeys: string[] = [];
    let holdFirstUpload = true;

    const nativeRequestSpy = vi
      .spyOn(CapacitorHttp, 'request')
      .mockImplementation(async (options) => {
        const pathname = new URL(options.url).pathname;
        const apiKey = options.headers?.['x-api-key'] ?? '';
        if (pathname === '/api/Reader/progress') {
          if (holdFirstUpload) {
            holdFirstUpload = false;
            initialUploadStarted.resolve();
            await releaseInitialUpload.promise;
          }
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (pathname === '/api/Library/libraries') {
          testedKeys.push(apiKey);
          if (apiKey === 'stale-error-key-2') {
            key2TestEntered.resolve();
            await releaseKey2Test.promise;
            return { status: 401, headers: {}, url: options.url, data: '' };
          }
          if (apiKey === 'stale-success-key-2b') {
            staleSuccessKeyEntered.resolve();
            await releaseStaleSuccessKey.promise;
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (pathname === '/api/Health') {
          if (apiKey === 'upload-wait-key-3') {
            queueMicrotask(() => key3TestDone.resolve());
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: { version: versionByKey[apiKey] ?? '0.8.0' },
          };
        }
        if (pathname === '/api/Series/v2') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [seriesListItem(50)],
          };
        }
        if (pathname === '/api/Series/series-detail') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: seriesDetailPayload(50),
          };
        }
        if (pathname === '/api/Account/refresh-account') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: { id: 1, username: 'reader' },
          };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      });

    const onApiKeyChange = vi.fn();
    try {
      const { target } = await mountLibrary({
        apiKey: 'initial-key',
        onApiKeyChange,
      });
      await initialUploadStarted.promise;
      await waitForCondition(() => Boolean(target.querySelector('[aria-label="Open settings"]')));

      target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
      flushSync();

      const submitReplacement = (value: string) => {
        const input = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
        input
          .closest('form')!
          .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
        flushSync();
      };

      // 1) Key 1 stalls in initial networkAvailable probe; Key 2 supersedes and aborts Key 1's probe
      const key1InitialProbeEntered = deferred<void>();
      const key1InitialProbe = deferred<{
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none';
      }>();
      statusQueue.push(() => {
        key1InitialProbeEntered.resolve();
        return key1InitialProbe.promise;
      });

      submitReplacement('stale-probe-key-1');
      await key1InitialProbeEntered.promise;

      submitReplacement('stale-error-key-2');
      key1InitialProbe.resolve({ connected: true, connectionType: 'wifi' });
      await key2TestEntered.promise;
      expect(testedKeys).toEqual(['stale-error-key-2']);

      // 2) Key 2 stalls in testConnection (will return 401); Key 2b stalls in testConnection (will return 200 after winner commits); Key 3 supersedes both and reaches syncWork wait
      submitReplacement('stale-success-key-2b');
      await staleSuccessKeyEntered.promise;
      submitReplacement('upload-wait-key-3');
      await key3TestDone.promise;
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Release Key 2's 401 rejection: must NOT set settingsError or overwrite replacingApiKey
      releaseKey2Test.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(target.querySelector('#settings-key-error')?.textContent?.trim()).toBe('');
      expect(savedCredentialHistory).toEqual([]);
      expect(onApiKeyChange).not.toHaveBeenCalled();

      // 3) Key 3 is waiting on syncWork; Key 4 supersedes Key 3, then syncWork finishes so Key 4 enters saveApiKey
      submitReplacement('write-race-key-4');
      releaseInitialUpload.resolve();
      await key4SaveEntered.promise;

      // Key 3 never wrote credentials or server state after losing ownership during upload wait
      expect(savedCredentialHistory).toEqual(['write-race-key-4']);

      // 4) Key 5 supersedes Key 4 while Key 4's saveApiKey is mid-flight
      submitReplacement('final-winner-key-5');
      holdKey4Save.resolve();

      await waitForCondition(() => onApiKeyChange.mock.calls.length > 0);
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

      // 5) Release delayed stale 200 success from Key 2b AFTER Key 5 committed: must NOT overwrite Key 5 or server 0.8.5
      releaseStaleSuccessKey.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(onApiKeyChange).toHaveBeenCalledTimes(1);
      expect(onApiKeyChange).toHaveBeenCalledWith('final-winner-key-5');
      expect(latestStoredSecret).toBe('final-winner-key-5');
      expect((await getServer())?.kavitaVersion).toBe('0.8.5');
      expect(target.textContent).toContain('API key updated.');
    } finally {
      getStatusSpy.mockRestore();
      nativeRequestSpy.mockRestore();
      nativePlatformSpy.mockRestore();
    }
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

  it('rotates server identity and isolates queued progress when switching to a different server origin', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const replacementProgressCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://replacement.example') {
        if (url.pathname === '/api/Reader/progress') {
          replacementProgressCalls.push(`${url.origin}${url.pathname}`);
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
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
      }
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
      }
      // Old server rejects requests immediately without 5xx backoff, keeping queued progress pending
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    );
    expect(changeBtn).toBeDefined();
    changeBtn!.click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    urlInput.value = 'https://replacement.example';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'replacement-server-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, rotatedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.baseUrl).toBe('https://replacement.example');
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedKey).toBe('replacement-server-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Old-server queued progress and reading state must never be applied to the replacement server
    expect(replacementProgressCalls).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotatedServer.id)).resolves.toEqual([]);
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
    const replacementBooks = await getBooks(rotatedServer.id);
    expect(replacementBooks[0]?.pagesRead).toBe(0);
  });

  it('verifies catalog identity before reusing queued progress on same-origin subpath updates and rotates when catalog differs', async () => {
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.7, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const detailGate = deferred<void>();
    const progressPaths: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (
        url.pathname === '/kavita/api/Reader/progress' ||
        url.pathname === '/other/api/Reader/progress'
      ) {
        progressPaths.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
      }
      if (url.pathname.endsWith('/api/Account/refresh-account')) {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/kavita/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/kavita/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/kavita/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/kavita/api/Series/series-detail') {
        await detailGate.promise;
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/other/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/other/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/other/api/Series/v2') {
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Unrelated Replacement Book',
            format: 3,
            pages: 320,
            pagesRead: 0,
          },
        ]);
      }
      if (url.pathname === '/other/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: 'Unrelated Replacement Book',
                  titleName: 'Unrelated Replacement Book',
                  pages: 320,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      // Root subpath rejects requests immediately without 5xx backoff
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    // 1. Same-origin subpath migration to the SAME Kavita catalog:
    // queued progress must wait until catalog identity is verified, then upload cleanly
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    let urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/kavita';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    // While series-detail is still in flight, queued progress has NOT been sent yet
    expect(progressPaths).toEqual([]);
    expect((await getPendingSync(server.id)).length).toBe(1);

    detailGate.resolve();
    await waitForCondition(() => progressPaths.includes('/kavita/api/Reader/progress'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    // 2. Queue new local progress, then change subpath on the same origin to a DIFFERENT Kavita instance:
    // catalog mismatch rotates server identity and never uploads old-server progress
    const migratedBook = (await getBooks(server.id))[0]!;
    await saveLocalProgress(migratedBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.85, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);
    progressPaths.length = 0;

    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/other';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      onServerChange.mock.calls.some(([cfg]) => (cfg as ServerConfig).id !== server.id),
    );
    const rotated = onServerChange.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(rotated.baseUrl).toBe('https://kavita.example/other');
    expect(rotated.id).not.toBe(server.id);

    await waitForCondition(async () => (await getBooks(rotated.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(progressPaths).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotated.id)).resolves.toEqual([]);
    const otherBooks = await getBooks(rotated.id);
    expect(otherBooks[0]?.title).toBe('Unrelated Replacement Book');
    expect(otherBooks[0]?.pagesRead).toBe(0);
    await expect(getReadingState(`${rotated.id}:1:10`)).resolves.toBeNull();
  });

  it('rotates server namespace and isolates queued progress on same-address key replacement when catalog matches but account identity differs', async () => {
    const accountScopedBook = { ...seededBook, downloadPath: 'books/server-1-1-10.epub' };
    await markDownloaded(
      accountScopedBook.id,
      accountScopedBook.downloadPath!,
      accountScopedBook.fileSize ?? 2048,
    );
    await saveLocalProgress(accountScopedBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    let initialAttempted = false;
    const bobProgressCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const key = new Headers(init?.headers).get('x-api-key');
      if (url.pathname === '/api/Reader/progress') {
        if (key === 'bob-replacement-key') {
          bobProgressCalls.push(url.pathname);
          return new Response(null, { status: 204 });
        }
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (key === 'bob-replacement-key') {
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
        }
        if (url.pathname === '/api/Account/refresh-account') {
          return jsonResponse({ id: 2, username: 'bob' });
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
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'bob-replacement-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, nextKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedServer.baseUrl).toBe(server.baseUrl);
    expect(nextKey).toBe('bob-replacement-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Even though Bob's account sees the exact same catalog at the exact same address,
    // Alice's queued progress, reading state, and downloads were isolated and cleaned up.
    expect(bobProgressCalls).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotatedServer.id)).resolves.toEqual([]);
    await expect(getReadingState(`${rotatedServer.id}:1:10`)).resolves.toBeNull();
    expect((await getBooks(rotatedServer.id))[0]?.pagesRead).toBe(0);
    expect(clearCoverCacheMock).toHaveBeenCalledWith(server.id);
    expect(clearDownloadedBooksMock).toHaveBeenCalledWith({
      serverId: server.id,
      trackedPaths: ['books/server-1-1-10.epub'],
    });
  });

  it('rejects partially overlapping catalogs during pending gate resolution and rotates namespace without leaking queued progress', async () => {
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:20',
      seriesId: 2,
      volumeId: 2,
      chapterId: 20,
      title: 'The Dispossessed',
      downloadPath: null,
      downloadStatus: 'none',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.55, 1);

    let initialAttempted = false;
    const progressUploads: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (url.pathname === '/overlap/api/Reader/progress') {
        progressUploads.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/overlap/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/overlap/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/overlap/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/overlap/api/Series/v2') {
        // Only seededBook is present; secondBook is missing (partial overlap with another Kavita server)
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/overlap/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await waitForCondition(() => initialAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    urlInput.value = 'https://kavita.example/overlap';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() =>
      onServerChange.mock.calls.some(([cfg]) => (cfg as ServerConfig).id !== server.id),
    );
    const rotated = onServerChange.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(rotated.id).not.toBe(server.id);

    await waitForCondition(async () => (await getBooks(rotated.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(progressUploads).toEqual([]);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);
    await expect(getPendingSync(rotated.id)).resolves.toEqual([]);
  });
});
