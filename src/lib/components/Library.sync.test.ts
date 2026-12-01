// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { flushSync, mount, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import type * as ThemesModule from '../themes/themes';
import {
  getBooks,
  getPendingSync,
  reconcileBooks,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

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
      isNativePlatform: vi.fn(() => false),
    },
    CapacitorHttp: {
      request: vi.fn(),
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

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    readonly transportDenied: boolean;
    constructor(message: string, transportDenied = false) {
      super(message);
      this.name = 'EpubTransferError';
      this.transportDenied = transportDenied;
    }
  },
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: vi.fn(async () => {}),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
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
    open = vi.fn(async () => {});
    tableOfContents = () => [];
    getVisiblePassages = () => [];
    clearTextSelection = vi.fn();
    updateHighlights = vi.fn();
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
  networkConnected = true;
  networkListeners.clear();
  appStateListeners.clear();
  verifyDownloadedEpubMock.mockClear();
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
  await reconcileBooks(server.id, [seededBook]);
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
});
