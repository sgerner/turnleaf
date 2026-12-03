// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import type * as CapacitorCoreModule from '@capacitor/core';
import { Network } from '@capacitor/network';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import type { ReaderLocation } from '../reader/session';
import { createLibraryFingerprint, serializeServerIdentityBinding } from '../kavita/connection';
import {
  getBooks,
  getPendingSync,
  getReadingState,
  markDownloaded,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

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

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
const appStateListeners = new Set<(state: { isActive: boolean }) => void>();
let networkConnected = true;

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

let latestMockReaderProps: {
  initialCfi: string | null;
  onBack: () => void;
  onRelocated: (location: ReaderLocation) => void;
  onRetryDownload?: (() => Promise<void>) | undefined;
} | null = null;

let useMockReader = false;

vi.mock('./Reader.svelte', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  return {
    default: function ConditionalMockReader(
      anchor: Comment,
      props: {
        initialCfi: string | null;
        onBack: () => void;
        onRelocated: (location: ReaderLocation) => void;
        onRetryDownload?: (() => Promise<void>) | undefined;
      },
    ) {
      if (!useMockReader && !saveLocalProgressInterceptor) {
        return actual.default(anchor, props);
      }
      const capturedProps = {
        initialCfi: props.initialCfi,
        onBack: props.onBack,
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

const cacheCoverMock = vi.fn(async () => 'cover');
const clearCoverCacheMock = vi.fn(async () => {});
const clearDownloadedBooksMock = vi.fn(async () => {});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: (...args: unknown[]) => cacheCoverMock(...(args as [])),
    clearCoverCache: (...args: unknown[]) => clearCoverCacheMock(...(args as [])),
    clearDownloadedBooks: (...args: unknown[]) => clearDownloadedBooksMock(...(args as [])),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: (path: string) => verifyDownloadedEpubMock(path),
  };
});

let latestReaderRelocate:
  | ((location: SessionModule.ReaderLocation, origin: SessionModule.ReaderLocationOrigin) => void)
  | null = null;
let latestOpenedSessionArgs: [string | null, string | null, number | null] | null = null;

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = vi.fn(
        async (
          _container: HTMLElement,
          initialCfi: string | null,
          initialXPath: string | null,
          initialPercentage: number | null,
          _appearance: unknown,
          onRelocated: (
            location: SessionModule.ReaderLocation,
            origin: SessionModule.ReaderLocationOrigin,
          ) => void,
        ) => {
          latestOpenedSessionArgs = [initialCfi, initialXPath, initialPercentage];
          latestReaderRelocate = onRelocated;
        },
      );
      displayServerLocation = vi.fn(async () => true);
      displayServerPercentage = vi.fn(async () => true);
      resize = vi.fn();
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      destroy = vi.fn();
    },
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
  vi.mocked(CapacitorHttp.get).mockReset();
  networkConnected = true;
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  saveLocalProgressInterceptor = null;
  useMockReader = false;
  latestMockReaderProps = null;
  latestReaderRelocate = null;
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(Network.getStatus).mockImplementation(async () => ({
    connected: networkConnected,
    connectionType: networkConnected ? 'wifi' : 'none',
  }));
  cacheCoverMock.mockReset();
  cacheCoverMock.mockImplementation(async (...args: unknown[]) => {
    const allowDownload = args[5] as undefined | boolean | (() => boolean | Promise<boolean>);
    const allowed = typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
    if (allowed === false) throw new Error('Offline');
    return 'cover';
  });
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

  it('stops native queued progress and catalog follow-up requests when transport disconnects between requests', async () => {
    nativeRuntime.enabled = true;
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.45, 1);

    const offlineRequests: string[] = [];
    let progressUploads = 0;
    let seriesPages = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      if (!networkConnected) {
        offlineRequests.push(url.pathname);
        return { status: 503, headers: {}, data: '{}', url: options.url };
      }
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        if (seriesPages >= 1) networkConnected = false;
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      if (url.pathname === '/api/Series/v2') {
        seriesPages += 1;
        // Disconnect once both initial concurrent requests have dispatched, before any
        // networkStatusChange event arrives, so both the second queued progress item and
        // /api/Series/series-detail must be blocked by beforeNativeRequest.
        if (progressUploads >= 1) networkConnected = false;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(0)]),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(0)),
          url: options.url,
        };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => progressUploads === 1 && seriesPages === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(progressUploads).toBe(1);
    expect(seriesPages).toBe(1);
    expect(offlineRequests).toEqual([]);
    expect((await getPendingSync(server.id)).map((item) => item.bookId)).toEqual([secondBook.id]);
    expect(target.textContent).toContain('No network connection. Showing your saved library.');
  });

  it('ignores stale native reconnect callbacks and retries remaining queued progress after an in-flight upload settles', async () => {
    nativeRuntime.enabled = true;
    networkConnected = false;
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'The Dispossessed',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.45, 1);

    const requestedPaths: string[] = [];
    const firstUploadStarted = deferred<void>();
    const releaseFirstUpload = deferred<void>();
    let progressUploads = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      requestedPaths.push(url.pathname);
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        if (progressUploads === 1) {
          firstUploadStarted.resolve();
          await releaseFirstUpload.promise;
        }
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      if (url.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(0)]),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(0)),
          url: options.url,
        };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestedPaths).toEqual([]);

    // Emit a stale cellular reconnect callback while Network.getStatus() already reports offline.
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requestedPaths).toEqual([]);
    expect(target.textContent).toContain('No network connection. Showing your saved library.');

    // Reconnect for real, hold the first progress upload in flight, then disconnect and reconnect
    // before that held response settles; the flush stops after item 1 and retries item 2 once settled.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await firstUploadStarted.promise;

    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    releaseFirstUpload.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(progressUploads).toBe(2);
  });

  it('cancels a manual reader flush across disconnect and starts a fresh reconnect flush without joining the pre-disconnect run', async () => {
    nativeRuntime.enabled = true;
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:11',
      seriesId: 2,
      chapterId: 11,
      title: 'The Dispossessed',
      downloadPath: 'books/book-2.epub',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    const firstManualUploadStarted = deferred<void>();
    const releaseFirstManualUpload = deferred<void>();
    let progressUploads = 0;
    let getProgressCallsAfterManualSync = 0;
    let manualSyncClicked = false;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      if (url.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([
            seriesListItem(0),
            { ...seriesListItem(0), id: 2, name: secondBook.title },
          ]),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        const chapterId = seriesId === 2 ? secondBook.chapterId : seededBook.chapterId;
        const bookTitle = seriesId === 2 ? secondBook.title : seededBook.title;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({
            volumes: [
              {
                id: 1,
                chapters: [
                  {
                    id: chapterId,
                    volumeId: 1,
                    title: bookTitle,
                    titleName: bookTitle,
                    pages: 100,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
          }),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Reader/get-progress') {
        if (manualSyncClicked) getProgressCallsAfterManualSync += 1;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: seededBook.chapterId,
            pageNum: 0,
            bookScrollId: null,
          }),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        if (progressUploads === 1) {
          firstManualUploadStarted.resolve();
          await releaseFirstManualUpload.promise;
        }
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    openButton!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.querySelector('[aria-label="Show reading controls"]')),
    );

    // Queue two progress items while inside the reader, then click manual reader sync.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/4)', '//body/p[4]', 0.45, 1);

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!.click();
    flushSync();
    const syncButton = target.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    );
    expect(syncButton).not.toBeNull();
    await waitForCondition(() => !syncButton!.disabled);
    manualSyncClicked = true;
    syncButton!.click();
    flushSync();

    await firstManualUploadStarted.promise;

    // Disconnect and reconnect on unvalidated LAN Wi-Fi before item 1 resolves.
    networkConnected = false;
    vi.mocked(Network.getStatus).mockImplementation(async () => ({
      connected: false,
      connectionType: networkConnected ? 'wifi' : 'none',
    }));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'wifi' });
    }

    // Reconnect must wait for item 1 to settle rather than dispatching item 2 concurrently.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(progressUploads).toBe(1);

    releaseFirstManualUpload.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(progressUploads).toBe(2);
    // Cancelled pre-disconnect manual reader sync did not continue into getProgress.
    expect(getProgressCallsAfterManualSync).toBe(0);
  });

  it.each(['request-first', 'listener-first'] as const)(
    'triggers reconnect sync and refresh once when overlapping native probes resolve (%s)',
    async (resolutionOrder) => {
      nativeRuntime.enabled = true;
      let liveStatus: { connected: boolean; connectionType: 'cellular' | 'wifi' | 'none' } = {
        connected: true,
        connectionType: 'cellular',
      };
      vi.mocked(Network.getStatus).mockImplementation(async () => liveStatus);

      let seriesCalls = 0;
      let progressUploads = 0;
      let cellularUnreachable = true;

      vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
        const url = new URL(options.url);
        if (cellularUnreachable) {
          throw new Error('Cellular cannot reach LAN Kavita');
        }
        if (url.pathname === '/api/Reader/progress') {
          progressUploads += 1;
          return { status: 204, headers: {}, data: '', url: options.url };
        }
        if (url.pathname === '/api/Series/v2') {
          seriesCalls += 1;
          return {
            status: 200,
            headers: {},
            data: JSON.stringify([seriesListItem(25)]),
            url: options.url,
          };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return {
            status: 200,
            headers: {},
            data: JSON.stringify(seriesDetailPayload(25)),
            url: options.url,
          };
        }
        return { status: 200, headers: {}, data: '{}', url: options.url };
      });

      const { target } = await mountLibrary();
      await waitForCondition(() =>
        Boolean(target.textContent?.includes('Kavita could not be reached')),
      );

      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

      // Handover from unreachable cellular to unvalidated LAN Wi-Fi with two overlapping probes:
      // Probe 1 from an explicit Refresh click and Probe 2 from networkStatusChange.
      cellularUnreachable = false;
      liveStatus = { connected: false, connectionType: 'wifi' };
      const probe1 = deferred<typeof liveStatus>();
      const probe2 = deferred<typeof liveStatus>();
      let overlappingCall = 0;
      vi.mocked(Network.getStatus).mockImplementation(async () => {
        overlappingCall += 1;
        if (overlappingCall === 1) return probe1.promise;
        if (overlappingCall === 2) return probe2.promise;
        return liveStatus;
      });

      const refreshButton = target.querySelector<HTMLButtonElement>(
        '[aria-label="Refresh library"]',
      );
      expect(refreshButton).not.toBeNull();
      refreshButton!.click();
      flushSync();

      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'wifi' });
      }
      await waitForCondition(() => overlappingCall >= 2);

      if (resolutionOrder === 'request-first') {
        probe1.resolve({ connected: false, connectionType: 'wifi' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        probe2.resolve({ connected: false, connectionType: 'wifi' });
      } else {
        probe2.resolve({ connected: false, connectionType: 'wifi' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        probe1.resolve({ connected: false, connectionType: 'wifi' });
      }

      await waitForCondition(
        async () => seriesCalls === 1 && (await getPendingSync(server.id)).length === 0,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(progressUploads).toBe(1);
      expect(seriesCalls).toBe(1);
    },
  );

  it('rejects a stale pre-disconnect native probe that resolves after a later disconnect and reconnect', async () => {
    nativeRuntime.enabled = true;
    let liveStatus: { connected: boolean; connectionType: 'wifi' | 'none' } = {
      connected: true,
      connectionType: 'wifi',
    };
    vi.mocked(Network.getStatus).mockImplementation(async () => liveStatus);

    let seriesCalls = 0;
    let progressUploads = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      if (url.pathname === '/api/Series/v2') {
        seriesCalls += 1;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(0)]),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(0)),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => seriesCalls === 1);

    // Start a pre-disconnect Network.getStatus() probe via Refresh and hold it in flight.
    const stalePreDisconnectProbe = deferred<typeof liveStatus>();
    let capturedStaleProbe = false;
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      if (!capturedStaleProbe) {
        capturedStaleProbe = true;
        return stalePreDisconnectProbe.promise;
      }
      return liveStatus;
    });

    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    flushSync();
    await waitForCondition(() => capturedStaleProbe);

    // Disconnect and then reconnect on unvalidated LAN Wi-Fi before the stale probe resolves.
    liveStatus = { connected: false, connectionType: 'none' };
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    liveStatus = { connected: false, connectionType: 'wifi' };
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'wifi' });
    }
    await waitForCondition(() => seriesCalls === 2);

    // Now resolve the stale pre-disconnect probe with disconnected status: it must be rejected
    // and must NOT flip the reconnected library back offline or suppress background uploads.
    stalePreDisconnectProbe.resolve({ connected: false, connectionType: 'none' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const liveStatusText = () =>
      target.querySelector('p.sr-only[role="status"]')?.textContent ?? '';
    await waitForCondition(() => !liveStatusText().includes('No network connection.'));
    expect(liveStatusText()).not.toContain('No network connection.');
    expect(seriesCalls).toBe(2);

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(progressUploads).toBe(1);
  });

  it('keeps Kavita marked unreachable across empty and transport-denied flushes until actual Kavita I/O succeeds', async () => {
    nativeRuntime.enabled = true;
    const liveStatus: { connected: boolean; connectionType: 'wifi' | 'none' } = {
      connected: false,
      connectionType: 'wifi',
    };
    vi.mocked(Network.getStatus).mockImplementation(async () => liveStatus);

    const failSeries = true;
    let failGetProgress = true;
    let getProgressHold: ReturnType<typeof deferred<void>> | null = null;
    let getProgressCalls = 0;
    let progressUploads = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      if (url.pathname === '/api/Series/v2') {
        if (failSeries) throw new Error('Kavita unreachable on LAN');
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(0)]),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(0)),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
        if (getProgressHold) await getProgressHold.promise;
        if (failGetProgress) throw new Error('Still unreachable');
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: seededBook.chapterId,
            pageNum: 0,
            bookScrollId: null,
          }),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Reader/progress') {
        progressUploads += 1;
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita could not be reached')),
    );
    cacheCoverMock.mockClear();

    // 1. Background appStateChange sync with an empty queue stays suppressed while unreachable.
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cacheCoverMock).not.toHaveBeenCalled();

    // Open the downloaded book: checkOpenProgress skips get-progress because kavitaUnreachable is true.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.querySelector('[aria-label="Show reading controls"]')),
    );
    expect(getProgressCalls).toBe(0);

    // 2. Manual reader sync with an EMPTY queue runs flushProgress (0 uploads) and then enters getProgress.
    // Hold getProgress before it resolves to verify the empty flush itself did NOT clear kavitaUnreachable.
    getProgressHold = deferred<void>();
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!.click();
    flushSync();
    const readerSyncButton = target.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    );
    expect(readerSyncButton).not.toBeNull();
    await waitForCondition(() => !readerSyncButton!.disabled);
    readerSyncButton!.click();
    flushSync();
    await waitForCondition(() => getProgressCalls === 1);

    // While getProgress is still pending, an empty flush must NOT have re-enabled background sync.
    expect(latestReaderRelocate).not.toBeNull();
    latestReaderRelocate!(
      {
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'chapter-1.xhtml',
        xpath: '//body/p[2]',
        percentage: 0.25,
        spineIndex: 1,
        pageIndex: 24,
        pageCount: 100,
      },
      'navigation',
    );
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 1);
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressUploads).toBe(0);

    // Let getProgress fail across its network retry so kavitaUnreachable remains true, then return to library.
    const heldAttempt = getProgressHold;
    getProgressHold = null;
    heldAttempt.resolve();
    await waitForCondition(() => getProgressCalls >= 2);
    await new Promise((resolve) => setTimeout(resolve, 25));

    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    flushSync();
    const liveStatusText = () =>
      target.querySelector('p.sr-only[role="status"]')?.textContent ?? '';
    await waitForCondition(() =>
      Boolean(
        target.querySelector('[data-book-open]') &&
        Array.from(target.querySelectorAll('button')).some((btn) =>
          btn.textContent?.includes('Retry sync'),
        ),
      ),
    );
    expect(liveStatusText()).toContain('Kavita could not be reached');

    // 3. Transport-denied manual flush (beforeNativeRequest denied right before saveProgress)
    // uploads 0 items and must NOT record Kavita reachability or re-enable background sync.
    await new Promise((resolve) => setTimeout(resolve, 20));
    cacheCoverMock.mockClear();
    let statusCallsDuringDeniedFlush = 0;
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      statusCallsDuringDeniedFlush += 1;
      if (statusCallsDuringDeniedFlush === 2) {
        throw new Error('Transient native status IPC failure before upload');
      }
      return liveStatus;
    });
    const retrySyncButton = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Retry sync'),
    );
    expect(retrySyncButton).toBeDefined();
    retrySyncButton!.click();
    flushSync();
    await waitForCondition(() => statusCallsDuringDeniedFlush >= 2 && !retrySyncButton!.disabled);
    expect(liveStatusText()).toContain('Kavita could not be reached');
    expect(progressUploads).toBe(0);
    expect(cacheCoverMock).not.toHaveBeenCalled();

    // Background appStateChange sync must STILL remain suppressed because kavitaUnreachable stayed true.
    vi.mocked(Network.getStatus).mockImplementation(async () => liveStatus);
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(progressUploads).toBe(0);
    expect(cacheCoverMock).not.toHaveBeenCalled();

    // 4. Actual manual upload (uploadedCount === 1) clears kavitaUnreachable and reloads covers.
    failGetProgress = false;
    const syncNowAfterRestore = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Retry sync'),
    );
    expect(syncNowAfterRestore).toBeDefined();
    await waitForCondition(() => !syncNowAfterRestore!.disabled);
    syncNowAfterRestore!.click();
    flushSync();

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(progressUploads).toBe(1);
    await waitForCondition(() => cacheCoverMock.mock.calls.length > 0);
    expect(liveStatusText()).not.toContain('Kavita could not be reached');
  });

  it('blocks browser authenticated fetches when connectivity drops between catalog, redirect, and manual reader stages', async () => {
    nativeRuntime.enabled = false;
    networkConnected = true;

    const downloadedBook: BookRecord = {
      ...seededBook,
      downloadPath: 'books/server-1-1-10.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    await reconcileBooks(server.id, [downloadedBook]);

    const offlineAuthenticatedRequests: string[] = [];
    let disconnectAfterFirstSeriesList = true;
    let allowSeriesRedirect = false;
    let disconnectDuringManualReaderSync = false;

    const goBrowserOffline = () => {
      networkConnected = false;
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new Event('offline'));
    };
    const goBrowserOnline = () => {
      networkConnected = true;
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if ((!networkConnected || !window.navigator.onLine) && headers.has('x-api-key')) {
        offlineAuthenticatedRequests.push(`${url.pathname}${url.search}`);
      }
      if (url.pathname === '/api/Series/v2' && !url.pathname.endsWith('/')) {
        if (allowSeriesRedirect) {
          goBrowserOffline();
          return new Response(null, {
            status: 307,
            headers: { Location: '/api/Series/v2/?PageNumber=1&PageSize=500' },
          });
        }
        if (disconnectAfterFirstSeriesList) {
          // Stage 1: disconnect right as Series/v2 finishes so getSeriesDetail batch must not dispatch.
          disconnectAfterFirstSeriesList = false;
          goBrowserOffline();
        }
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 45,
          bookScrollId: '//body/p[45]',
          lastModifiedUtc: '2026-09-09T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/Reader/progress') {
        if (disconnectDuringManualReaderSync) {
          goBrowserOffline();
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => fetchSpy.mock.calls.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // getSeriesDetail must NOT have been dispatched after Series/v2 dropped connectivity.
    expect(
      fetchSpy.mock.calls.some(([input]) => String(input).includes('/api/Series/series-detail')),
    ).toBe(false);

    // Stage 2: Reconnect with a 307 redirect on Series/v2 that drops offline mid-redirect.
    allowSeriesRedirect = true;
    goBrowserOnline();
    await waitForCondition(
      () =>
        fetchSpy.mock.calls.filter(([input]) => String(input).includes('/api/Series/v2')).length >=
        2,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/api/Series/v2/?'))).toBe(
      false,
    );
    allowSeriesRedirect = false;

    // Stage 3: Open downloaded book, go online, queue progress, and drop offline right after saveProgress
    // so manual Reader sync's follow-up getProgress after getReadingState never dispatches offline.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => target.querySelector('.reader-shell') !== null);

    goBrowserOnline();
    await waitForCondition(() =>
      fetchSpy.mock.calls.some(([input]) => String(input).includes('/api/Series/series-detail')),
    );

    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/12)', '//body/p[12]', 0.3, 1);
    latestReaderRelocate?.(
      {
        cfi: 'epubcfi(/6/4!/4/12)',
        href: 'chapter-1.xhtml',
        xpath: '//body/p[12]',
        percentage: 0.3,
        spineIndex: 0,
        pageIndex: 29,
        pageCount: 100,
      },
      'restore',
    );
    flushSync();
    const revealControls = target.querySelector<HTMLButtonElement>(
      '.reader-top-reveal[aria-label="Show reading controls"]',
    );
    revealControls?.click();
    flushSync();
    const syncButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Sync latest reading position"]',
    );
    expect(syncButton).not.toBeNull();
    await waitForCondition(() => !syncButton!.disabled);
    disconnectDuringManualReaderSync = true;
    fetchSpy.mockClear();
    syncButton!.click();
    flushSync();

    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes('Kavita is unavailable. Your reading position is saved here.'),
      ),
    );
    expect(
      fetchSpy.mock.calls.some(([input]) => String(input).includes('/api/Reader/get-progress')),
    ).toBe(false);
    expect(offlineAuthenticatedRequests).toEqual([]);
  });

  it('cancels a deferred pre-dispatch Network.getStatus() probe on disconnect or unmount so reconnect drains in order and restores latest progress on reopen', async () => {
    nativeRuntime.enabled = true;
    networkConnected = true;

    const firstBook: BookRecord = {
      ...seededBook,
      downloadPath: 'books/server-1-1-10.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:20',
      seriesId: 2,
      volumeId: 2,
      chapterId: 20,
      title: 'Binti',
      series: 'Binti',
      downloadPath: 'books/server-1-2-20.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    await reconcileBooks(server.id, [firstBook, secondBook]);

    let seriesDetailCalls = 0;
    const uploadedPayloads: Array<{ chapterId: number; pageNum: number; bookScrollId: string }> =
      [];
    const offlineNativeRequests: string[] = [];

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const url = new URL(options.url);
      if (!networkConnected) {
        offlineNativeRequests.push(url.pathname);
      }
      if (url.pathname === '/api/Reader/progress') {
        const data =
          typeof options.data === 'string'
            ? (JSON.parse(options.data) as {
                chapterId: number;
                pageNum: number;
                bookScrollId: string;
              })
            : (options.data as { chapterId: number; pageNum: number; bookScrollId: string });
        uploadedPayloads.push(data);
        return { status: 200, headers: {}, data: '', url: options.url };
      }
      if (url.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([
            seriesListItem(0),
            { ...seriesListItem(0), id: 2, name: secondBook.title },
          ]),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Series/series-detail') {
        seriesDetailCalls += 1;
        const seriesId = Number(url.searchParams.get('seriesId') ?? '1');
        const chapterId = seriesId === 2 ? secondBook.chapterId : firstBook.chapterId;
        const bookTitle = seriesId === 2 ? secondBook.title : firstBook.title;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({
            volumes: [
              {
                id: seriesId,
                chapters: [
                  {
                    id: chapterId,
                    volumeId: seriesId,
                    title: bookTitle,
                    titleName: bookTitle,
                    pages: 100,
                    pagesRead: seriesId === 1 ? 65 : 70,
                    format: 3,
                    files: [{ id: seriesId * 100, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
          }),
          url: options.url,
        };
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: 65,
            bookScrollId: '//body/p[65]',
            lastModifiedUtc: '2026-09-10T00:00:05.000Z',
          }),
          url: options.url,
        };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target, instance } = await mountLibrary();
    await waitForCondition(() => seriesDetailCalls >= 2);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Queue progress across both books (with distinct timestamps so queue order is deterministic)
    // and start background sync while holding the pre-dispatch baseFlushClient Network.getStatus() probe.
    await saveLocalProgress(firstBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveLocalProgress(secondBook, 'epubcfi(/6/4!/4/20)', '//body/p[20]', 0.7);
    await new Promise((resolve) => setTimeout(resolve, 5));

    const hungUploadProbe = deferred<{
      connected: boolean;
      connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
    }>();
    const hungProbeEntered = deferred<void>();
    let syncProbeCalls = 0;
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      syncProbeCalls += 1;
      // Call 1: runProgressSync initial networkAvailable; Call 2: baseFlushClient pre-dispatch probe!
      if (syncProbeCalls === 2) {
        hungProbeEntered.resolve();
        return await hungUploadProbe.promise;
      }
      return {
        connected: networkConnected,
        connectionType: networkConnected ? ('wifi' as const) : ('none' as const),
      };
    });

    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await hungProbeEntered.promise;
    expect(uploadedPayloads).toEqual([]);

    // Update book-1 locally to a newer position (65%) before disconnect, then disconnect while
    // Call 2 (hungUploadProbe) is still unresolved!
    await saveLocalProgress(firstBook, 'epubcfi(/6/4!/4/65)', '//body/p[65]', 0.65);
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    // Reconnect on unvalidated LAN Wi-Fi while hungUploadProbe is STILL unresolved:
    // reconnect must NOT block behind hungUploadProbe, must record zero sync failures, and must
    // drain [secondBook (00:02), firstBook latest 65% (00:03)] in exact updatedAt queue order!
    networkConnected = true;
    vi.mocked(Network.getStatus).mockImplementation(async () => ({
      connected: false,
      connectionType: 'wifi',
    }));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'wifi' });
    }

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(uploadedPayloads).toEqual([
      expect.objectContaining({ chapterId: 20, pageNum: 70, bookScrollId: '//body/p[20]' }),
      expect.objectContaining({ chapterId: 10, pageNum: 65, bookScrollId: '//body/p[65]' }),
    ]);

    // Resolve the obsolete pre-disconnect probe late with offline status: it must be ignored completely.
    hungUploadProbe.resolve({ connected: false, connectionType: 'none' });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Reopen firstBook and verify Reader opens at the latest 65% CFI/XPath progress.
    latestOpenedSessionArgs = null;
    const firstOpenButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ).find((btn) => btn.getAttribute('aria-label')?.includes(firstBook.title));
    expect(firstOpenButton).toBeDefined();
    firstOpenButton!.click();
    await waitForCondition(() => latestOpenedSessionArgs !== null);
    expect(latestOpenedSessionArgs).toEqual(['epubcfi(/6/4!/4/65)', '//body/p[65]', 0.65]);
    await waitForCondition(() => target.querySelector('.reader-shell') !== null);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Queue another save and unmount while a deferred probe is pending: zero requests after unmount.
    const unmountProbeEntered = deferred<void>();
    const neverUnmountProbe = deferred<{
      connected: boolean;
      connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
    }>();
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      unmountProbeEntered.resolve();
      return await neverUnmountProbe.promise;
    });
    await saveLocalProgress(firstBook, 'epubcfi(/6/4!/4/80)', '//body/p[80]', 0.8);
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await unmountProbeEntered.promise;
    uploadedPayloads.length = 0;

    const index = mountedInstances.indexOf(instance);
    if (index !== -1) mountedInstances.splice(index, 1);
    await unmount(instance);
    neverUnmountProbe.resolve({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(uploadedPayloads).toEqual([]);
    expect(offlineNativeRequests).toEqual([]);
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
});
