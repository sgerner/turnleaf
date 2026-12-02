// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import { CapacitorHttp } from '@capacitor/core';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';

const capacitorRuntime = vi.hoisted(() => ({
  native: false,
  status: { connected: true, connectionType: 'wifi' },
}));

const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();
const appStateListeners = new Set<(state: { isActive: boolean }) => void>();

const {
  verifyDownloadedEpubMock,
  downloadEpubMock,
  cacheCoverMock,
  saveApiKeyMock,
  openReaderSessionMock,
} = vi.hoisted(() => ({
  verifyDownloadedEpubMock: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
  downloadEpubMock: vi.fn<typeof NativeDownloadModule.downloadEpub>(async () => ({
    relativePath: 'books/book-1.epub',
    nativeUri: 'file:///books/book-1.epub',
    webViewUrl: 'blob:books/book-1.epub',
    size: 2048,
  })),
  cacheCoverMock: vi.fn<typeof NativeDownloadModule.cacheCover>(async () => 'native-cover://1'),
  saveApiKeyMock: vi.fn(async () => {}),
  openReaderSessionMock: vi.fn(async (...args: unknown[]) => {
    const initialCfi = (args[1] as string | null) ?? 'epubcfi(/6/4!/4/2)';
    const initialXPath = (args[2] as string | null) ?? '//body/p[2]';
    const initialPercentage = (args[3] as number | null) ?? 0.25;
    const onLocation = args[5] as
      | ((
          location: {
            cfi: string;
            xpath: string | null;
            href: string;
            percentage: number;
            spineIndex: number;
            pageIndex: number;
            pageCount: number;
          },
          origin: 'initial',
        ) => void)
      | undefined;
    onLocation?.(
      {
        cfi: initialCfi,
        xpath: initialXPath,
        href: 'chapter-1.xhtml',
        percentage: initialPercentage,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 10,
      },
      'initial',
    );
  }),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => capacitorRuntime.native,
      getPlatform: () => (capacitorRuntime.native ? 'android' : 'web'),
      convertFileSrc: (value: string) => value,
    },
    CapacitorHttp: {
      get: vi.fn(),
      request: vi.fn(),
    },
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(actual)) {
    if (typeof value === 'function') {
      wrapped[key] = (...args: unknown[]) => {
        const previous = capacitorRuntime.native;
        capacitorRuntime.native = false;
        try {
          return (value as (...fnArgs: unknown[]) => unknown)(...args);
        } finally {
          capacitorRuntime.native = previous;
        }
      };
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ ...capacitorRuntime.status })),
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

vi.mock('@capacitor/status-bar', () => ({
  Animation: { None: 'NONE' },
  StatusBar: {
    hide: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
  },
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    EpubTransferError: class EpubTransferError extends Error {
      constructor(
        readonly status: number | undefined,
        readonly connectionFailed: boolean,
        readonly transportDenied = false,
      ) {
        super('The EPUB transfer failed.');
      }
    },
    bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    cacheCover: (...args: Parameters<typeof NativeDownloadModule.cacheCover>) =>
      cacheCoverMock(...args),
    clearCoverCache: vi.fn(async () => {}),
    clearDownloadedBooks: vi.fn(async () => {}),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    downloadEpub: (...args: Parameters<typeof NativeDownloadModule.downloadEpub>) =>
      downloadEpubMock(...args),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: (path: string) => verifyDownloadedEpubMock(path),
  };
});

vi.mock('../native/credentials', () => ({
  saveApiKey: saveApiKeyMock,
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
      open = openReaderSessionMock;
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      displayXPath = vi.fn(async () => true);
      displayPercentage = vi.fn(async () => {});
      displayCfi = vi.fn(async () => {});
      destroy = vi.fn();
    },
  };
});

import {
  getPendingSync,
  reconcileBooks,
  resetLocalDatabase,
  saveLocalProgress,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { createLibraryFingerprint, serializeServerIdentityBinding } from '../kavita/connection';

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
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

const downloadedBook: BookRecord = {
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

const remoteOnlyBook: BookRecord = {
  ...downloadedBook,
  id: 'server-1:2:20',
  seriesId: 2,
  volumeId: 2,
  chapterId: 20,
  title: 'The Lathe of Heaven',
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seriesListItem(id = 1, title = downloadedBook.title, pagesRead = 0) {
  return {
    id,
    libraryId: 1,
    name: title,
    format: 3,
    pages: 100,
    pagesRead,
  };
}

function seriesDetailPayload(chapterId = 10, title = downloadedBook.title, pagesRead = 0) {
  return {
    volumes: [
      {
        id: 1,
        chapters: [
          {
            id: chapterId,
            volumeId: 1,
            title,
            titleName: title,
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

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 2_500) {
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
      onServerChange: vi.fn(),
      onServerDeleted: vi.fn(),
    },
  });
  mountedInstances.push(instance);
  return { target, instance };
}

beforeEach(async () => {
  capacitorRuntime.native = false;
  capacitorRuntime.status = { connected: true, connectionType: 'wifi' };
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  const createObjectUrlMock = vi.fn(() => 'blob:cover-url');
  const revokeObjectUrlMock = vi.fn();
  for (const urlCtor of [globalThis.URL, window.URL]) {
    Object.defineProperty(urlCtor, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(urlCtor, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlMock,
    });
  }
  networkListeners.clear();
  appStateListeners.clear();
  verifyDownloadedEpubMock.mockReset();
  verifyDownloadedEpubMock.mockImplementation(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  }));
  downloadEpubMock.mockReset();
  downloadEpubMock.mockImplementation(async () => ({
    relativePath: 'books/book-1.epub',
    nativeUri: 'file:///books/book-1.epub',
    webViewUrl: 'blob:books/book-1.epub',
    size: 2048,
  }));
  cacheCoverMock.mockReset();
  cacheCoverMock.mockImplementation(async () => 'native-cover://1');
  saveApiKeyMock.mockClear();
  openReaderSessionMock.mockReset();
  openReaderSessionMock.mockImplementation(async (...args: unknown[]) => {
    const initialCfi = (args[1] as string | null) ?? 'epubcfi(/6/4!/4/2)';
    const initialXPath = (args[2] as string | null) ?? '//body/p[2]';
    const initialPercentage = (args[3] as number | null) ?? 0.25;
    const onLocation = args[5] as
      | ((
          location: {
            cfi: string;
            xpath: string | null;
            href: string;
            percentage: number;
            spineIndex: number;
            pageIndex: number;
            pageCount: number;
          },
          origin: 'initial',
        ) => void)
      | undefined;
    onLocation?.(
      {
        cfi: initialCfi,
        xpath: initialXPath,
        href: 'chapter-1.xhtml',
        percentage: initialPercentage,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 10,
      },
      'initial',
    );
  });
  vi.mocked(CapacitorHttp.request).mockReset();

  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  Element.prototype.animate = (() => {
    const anim = {
      playState: 'running',
      onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
      cancel() {
        anim.playState = 'idle';
      },
      finish() {
        anim.playState = 'finished';
      },
      finished: Promise.resolve(),
    };
    queueMicrotask(() => {
      if (anim.playState !== 'idle') {
        anim.playState = 'finished';
        anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      }
    });
    return anim as unknown as Animation;
  }) as typeof Element.prototype.animate;

  await resetLocalDatabase();
  const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
  await saveServer(server, {
    serverIdentityBinding: serializeServerIdentityBinding({
      serverId: server.id,
      accountKey: 'id:1',
      libraryFingerprint: createLibraryFingerprint(initialLibraries),
      libraries: initialLibraries,
      verifiedAt: '2026-09-01T00:00:00.000Z',
    }),
  });
  await setPreference('libraryHideCompleted', 'false');
  await reconcileBooks(server.id, [downloadedBook]);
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

describe('Library and Reader transport and server reachability coordination', () => {
  it('succeeds in updateApiKey on native unvalidated Wi-Fi while keeping auth banners sticky until key replacement', async () => {
    capacitorRuntime.native = true;
    capacitorRuntime.status = { connected: false, connectionType: 'wifi' };
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.2, 1);

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      const key = options.headers?.['x-api-key'];
      if (options.url.includes('/api/Series/v2')) {
        if (key !== 'rotated-lan-key') {
          return { status: 401, headers: {}, data: '{}', url: options.url };
        }
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(1, downloadedBook.title, 20)]),
          url: options.url,
        };
      }
      if (options.url.includes('/api/Series/series-detail')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(10, downloadedBook.title, 20)),
          url: options.url,
        };
      }
      if (options.url.includes('/api/Reader/progress')) {
        if (key !== 'rotated-lan-key') {
          return { status: 401, headers: {}, data: '{}', url: options.url };
        }
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      if (options.url.endsWith('/api/Library/libraries')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([{ id: 1, name: 'Books', type: 2 }]),
          url: options.url,
        };
      }
      if (options.url.endsWith('/api/Account/refresh-account')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({ id: 1, username: 'reader' }),
          url: options.url,
        };
      }
      return {
        status: 200,
        headers: {},
        data: JSON.stringify({ version: '0.8.8' }),
        url: options.url,
      };
    });

    const onApiKeyChange = vi.fn();
    const { target } = await mountLibrary({ apiKey: 'stale-key', onApiKeyChange });

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita rejected this auth key')),
    );

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();

    const keyInput = document.querySelector<HTMLInputElement>('#replacement-api-key')!;
    expect(keyInput).not.toBeNull();
    keyInput.value = 'rotated-lan-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onApiKeyChange.mock.calls.length === 1);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(saveApiKeyMock).toHaveBeenCalledWith(
      expect.stringMatching(/^server_.*_api_key_/),
      'rotated-lan-key',
    );
    expect(onApiKeyChange).toHaveBeenCalledWith('rotated-lan-key');
    await waitForCondition(() => !target.textContent?.includes('Kavita rejected this auth key'));
    expect(target.textContent).toContain('API key updated.');
  });

  it('clears stale network banners and reloads covers after server recovery across sync, download, reader Sync, and key update', async () => {
    await reconcileBooks(server.id, [downloadedBook, remoteOnlyBook]);
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    let serverHealthy = false;
    let coverCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (!serverHealthy) {
        throw new TypeError('NetworkError when attempting to fetch resource.');
      }
      if (url.pathname === '/api/Reader/progress') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        coverCalls += 1;
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 25,
          bookScrollId: '//body/p[2]',
          lastModifiedUtc: '2026-09-08T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          seriesListItem(1, downloadedBook.title, 25),
          seriesListItem(2, remoteOnlyBook.title, 0),
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const id = Number(url.searchParams.get('seriesId'));
        return jsonResponse(
          id === 2
            ? seriesDetailPayload(20, remoteOnlyBook.title, 0)
            : seriesDetailPayload(10, downloadedBook.title, 25),
        );
      }
      return jsonResponse({});
    });

    // 1. runProgressSync via Retry sync clears stale network banner and reloads covers
    const { target, instance } = await mountLibrary();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Showing your saved library.')),
    );
    expect(target.querySelectorAll('img[src="blob:cover-url"]').length).toBe(0);

    serverHealthy = true;
    const retrySyncBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Retry sync'),
    );
    expect(retrySyncBtn).not.toBeUndefined();
    expect(retrySyncBtn!.disabled).toBe(false);
    retrySyncBtn!.click();

    await waitForCondition(() => !target.textContent?.includes('Showing your saved library.'));
    await waitForCondition(
      () => coverCalls > 0 && target.querySelectorAll('img[src="blob:cover-url"]').length > 0,
    );
    await unmount(instance);
    mountedInstances.pop();

    // 2. download clears stale network banner and reloads covers
    serverHealthy = false;
    coverCalls = 0;
    const secondMount = await mountLibrary();
    await waitForCondition(() =>
      Boolean(secondMount.target.textContent?.includes('Showing your saved library.')),
    );

    serverHealthy = true;
    const remoteBookActions = secondMount.target.querySelector<HTMLButtonElement>(
      '[data-book-actions][aria-label*="The Lathe of Heaven"]',
    );
    expect(remoteBookActions).not.toBeNull();
    remoteBookActions!.click();
    flushSync();

    const downloadBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Download for offline'),
    );
    expect(downloadBtn).not.toBeUndefined();
    expect(downloadBtn!.disabled).toBe(false);
    downloadBtn!.click();

    await waitForCondition(
      () => !secondMount.target.textContent?.includes('Showing your saved library.'),
    );
    await waitForCondition(
      () =>
        coverCalls > 0 &&
        secondMount.target.querySelectorAll('img[src="blob:cover-url"]').length > 0,
    );
    await unmount(secondMount.instance);
    mountedInstances.pop();

    // 3. syncLatestForReader (Reader toolbar Sync) clears stale network banner and reloads covers
    serverHealthy = false;
    coverCalls = 0;
    const thirdMount = await mountLibrary();
    await waitForCondition(() =>
      Boolean(thirdMount.target.textContent?.includes('Showing your saved library.')),
    );

    // Open downloaded book while server is down, then recover server and tap Sync inside Reader
    const openCallsBeforeReader = openReaderSessionMock.mock.calls.length;
    thirdMount.target
      .querySelector<HTMLButtonElement>(
        '[data-book-open][aria-label*="The Left Hand of Darkness"]',
      )!
      .click();
    await waitForCondition(
      () =>
        Boolean(thirdMount.target.querySelector('.reader-shell')) &&
        openReaderSessionMock.mock.calls.length > openCallsBeforeReader,
    );

    serverHealthy = true;
    thirdMount.target
      .querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    const readerSyncBtn = thirdMount.target.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    );
    expect(readerSyncBtn).not.toBeNull();
    readerSyncBtn!.click();
    await waitForCondition(() =>
      Boolean(thirdMount.target.textContent?.includes('Reading progress synced.')),
    );

    thirdMount.target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(
      () =>
        Boolean(thirdMount.target.querySelector('#library-results')) &&
        !thirdMount.target.textContent?.includes('Showing your saved library.'),
    );
    await waitForCondition(
      () =>
        coverCalls > 0 &&
        thirdMount.target.querySelectorAll('img[src="blob:cover-url"]').length > 0,
    );
    await unmount(thirdMount.instance);
    mountedInstances.pop();

    // 4. updateApiKey clears stale network banner and reloads covers
    serverHealthy = false;
    coverCalls = 0;
    const fourthMount = await mountLibrary();
    await waitForCondition(() =>
      Boolean(fourthMount.target.textContent?.includes('Showing your saved library.')),
    );

    serverHealthy = true;
    fourthMount.target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const keyInput = document.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'fresh-recovered-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(
      () => !fourthMount.target.textContent?.includes('Showing your saved library.'),
    );
    await waitForCondition(
      () =>
        coverCalls > 0 &&
        fourthMount.target.querySelectorAll('img[src="blob:cover-url"]').length > 0,
    );
  });

  it('probes client.getProgress on book open after HTTP 503 server recovery and opens conflict dialog when positions diverge', async () => {
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    let serverHealthy = false;
    let getProgressCalls = 0;
    let saveProgressCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (!serverHealthy) {
        return jsonResponse({}, 503);
      }
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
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
      if (url.pathname === '/api/Reader/progress') {
        saveProgressCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Showing your saved library.')),
    );

    // Server recovers from HTTP 503 on the same network without any networkStatusChange event
    serverHealthy = true;
    saveProgressCalls = 0;
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();

    await waitForCondition(() => Boolean(target.textContent?.includes('Continue from Kavita')));
    expect(getProgressCalls).toBe(1);
    expect(saveProgressCalls).toBe(0);
    await waitForCondition(() => !target.textContent?.includes('Showing your saved library.'));
  });

  it('opens the local book and withholds pendingAutoSync uploads when getProgress fails, times out, or aborts via Open offline', async () => {
    await setPreference('syncFurthest', 'true');
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.4, 1);

    let probeMode: 'fail' | 'hang' = 'fail';
    let rejectUploadsForSetup = true;
    let saveProgressCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(1, downloadedBook.title, 0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(10, downloadedBook.title, 0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      if (url.pathname === '/api/Reader/progress') {
        saveProgressCalls += 1;
        // Reject initial mount syncAndRefresh uploads so pendingSync remains queued for open()
        if (rejectUploadsForSetup) {
          return jsonResponse({}, 503);
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        if (probeMode === 'fail') {
          return jsonResponse({}, 503);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await waitForCondition(() => saveProgressCalls === 2);
    await new Promise((resolve) => setTimeout(resolve, 25));
    rejectUploadsForSetup = false;
    saveProgressCalls = 0;

    // Subcase 1: getProgress fails -> opens local book, withholds pendingAutoSync upload
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(saveProgressCalls).toBe(0);

    // Return to library
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Subcase 2: getProgress hangs -> user clicks Open offline -> opens local book, withholds upload
    probeMode = 'hang';
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => {
      const openOfflineBtn = [...target.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('Open offline'),
      );
      return Boolean(openOfflineBtn);
    });
    const openOfflineBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Open offline'),
    )!;
    openOfflineBtn.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(saveProgressCalls).toBe(0);

    // Return to library for Subcase 3: 1,500ms timeout
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    vi.useFakeTimers();
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await vi.advanceTimersByTimeAsync(1_550);
    vi.useRealTimers();

    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    expect(saveProgressCalls).toBe(0);
  });

  it('flushes queued progress when switching between active transports without an intermediate offline event', async () => {
    let uploadMode: 'ok' | 'server-error' | 'network-error' = 'ok';
    let seriesCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (uploadMode === 'network-error') {
        throw new TypeError('Blocked Wi-Fi');
      }
      if (url.pathname === '/api/Series/v2') {
        seriesCalls += 1;
        return jsonResponse([seriesListItem(1, downloadedBook.title, 0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(10, downloadedBook.title, 0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      if (url.pathname === '/api/Reader/progress') {
        if (uploadMode === 'server-error') {
          return jsonResponse({}, 503);
        }
        return new Response(null, { status: 204 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(seriesCalls).toBe(1);

    // 1. Server 503 leaves progress queued while Kavita remains reachable: switching Wi-Fi -> cellular
    // flushes queued progress without an extra catalog refresh.
    uploadMode = 'server-error';
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/6)', '//body/p[6]', 0.6, 1);
    for (const listener of appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await getPendingSync(server.id)).length).toBe(1);

    uploadMode = 'ok';
    capacitorRuntime.status = { connected: true, connectionType: 'cellular' };
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(seriesCalls).toBe(1);

    // 2. Network failure marks Kavita unreachable: switching cellular -> Wi-Fi flushes queued progress
    // and refreshes the catalog once.
    uploadMode = 'network-error';
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.8, 1);
    for (const listener of appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await getPendingSync(server.id)).length).toBe(1);

    uploadMode = 'ok';
    capacitorRuntime.status = { connected: true, connectionType: 'wifi' };
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    await waitForCondition(
      async () => (await getPendingSync(server.id)).length === 0 && seriesCalls === 2,
    );
    expect(seriesCalls).toBe(2);
  });

  it('keeps connectivity unconfirmed during the 300ms native recheck after Android onLost and reaches Kavita once stable cellular status is confirmed', async () => {
    capacitorRuntime.native = true;
    capacitorRuntime.status = { connected: true, connectionType: 'cellular' };

    let seriesCalls = 0;
    let progressSaves = 0;
    let progressReads = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      if (options.url.includes('/api/Series/v2')) {
        seriesCalls += 1;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(1, downloadedBook.title, 0)]),
          url: options.url,
        };
      }
      if (options.url.includes('/api/Series/series-detail')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(10, downloadedBook.title, 0)),
          url: options.url,
        };
      }
      if (options.url.includes('/api/Reader/progress')) {
        progressSaves += 1;
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      if (options.url.includes('/api/Reader/get-progress')) {
        progressReads += 1;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: 10,
            bookScrollId: '//body/p[10]',
            lastModifiedUtc: '2026-09-08T00:00:00.000Z',
          }),
          url: options.url,
        };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => seriesCalls === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Emit hardcoded Android NetworkPlugin.java onLost callback followed by an active native event
    // during the 300ms delay: handoff stays blocked with zero requests until stable confirmation.
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.35, 1);
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    for (const listener of appStateListeners) listener({ isActive: false });
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seriesCalls).toBe(1);
    expect(progressSaves).toBe(0);

    // Once the 300ms delayed native check confirms cellular is stably active, queued progress
    // and catalog refresh resume automatically and manual refresh remains available.
    await waitForCondition(() => seriesCalls === 2 && progressSaves === 1);
    expect(await getPendingSync(server.id)).toEqual([]);

    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => seriesCalls === 3);

    // Reader startup failure Retry download + Reader toolbar Sync also wait for stable recheck
    // confirmation and reach Kavita afterward.
    openReaderSessionMock.mockRejectedValueOnce(new Error('corrupt epub'));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => {
      const retryBtn = [...target.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('Retry download'),
      );
      return Boolean(retryBtn);
    });
    const retryReaderBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Retry download'),
    )!;
    expect(retryReaderBtn.disabled).toBe(false);
    const openCallsBeforeRetry = openReaderSessionMock.mock.calls.length;
    retryReaderBtn.click();
    await waitForCondition(
      () =>
        downloadEpubMock.mock.calls.length === 1 &&
        openReaderSessionMock.mock.calls.length > openCallsBeforeRetry,
    );

    // Emit another bogus onLost while inside Reader: immediate Sync is blocked while unconfirmed,
    // then succeeds once the 300ms delayed native check confirms cellular.
    const seriesBeforeReaderDisconnect = seriesCalls;
    const readerReadsBeforeDisconnect = progressReads;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(progressReads).toBe(readerReadsBeforeDisconnect);

    await waitForCondition(() => seriesCalls > seriesBeforeReaderDisconnect);
    const readerReadsBeforeSync = progressReads;
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await waitForCondition(() => progressReads > readerReadsBeforeSync);
  });

  it('sends zero Kavita requests across startup, cover, background, and book-open flows when all radios are off', async () => {
    capacitorRuntime.native = true;
    capacitorRuntime.status = { connected: false, connectionType: 'none' };
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.2, 1);

    let networkCoverAttempts = 0;
    cacheCoverMock.mockImplementation(
      async (
        _url: string | readonly string[],
        _key: string,
        _seriesId: number | string,
        _signal?: AbortSignal,
        _serverId?: string,
        allowDownload: boolean | (() => boolean | Promise<boolean>) = true,
      ) => {
        const allowed = typeof allowDownload === 'function' ? await allowDownload() : allowDownload;
        if (allowed) networkCoverAttempts += 1;
        throw new Error('Cover not cached offline');
      },
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Background sync while radios are off
    for (const listener of appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Opening downloaded book while radios are off
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(CapacitorHttp.request).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(networkCoverAttempts).toBe(0);
    expect((await getPendingSync(server.id)).length).toBe(1);
  });

  it('waits for both catalog refresh and progress upload to settle before arming bounded reconnect retry probes', async () => {
    capacitorRuntime.native = true;
    capacitorRuntime.status = { connected: false, connectionType: 'none' };
    await saveLocalProgress(downloadedBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.3, 1);

    const originalSetTimeout = window.setTimeout.bind(window);
    const originalClearTimeout = window.clearTimeout.bind(window);
    const scheduledDelays: number[] = [];
    const settlingCallbacks: Array<() => void> = [];
    const retryCallbacks: Array<() => void> = [];
    let nextTimerId = 80_000;
    const activeTimers = new Set<number>();

    vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (typeof handler === 'function' && (timeout === 300 || timeout === 500)) {
        const timerId = ++nextTimerId;
        activeTimers.add(timerId);
        scheduledDelays.push(timeout);
        const run = () => {
          if (!activeTimers.has(timerId)) return;
          activeTimers.delete(timerId);
          handler(...args);
        };
        if (timeout === 300) settlingCallbacks.push(run);
        else retryCallbacks.push(run);
        return timerId as unknown as ReturnType<typeof setTimeout>;
      }
      return originalSetTimeout(handler, timeout, ...args);
    }) as typeof window.setTimeout);
    vi.spyOn(window, 'clearTimeout').mockImplementation(((id?: number) => {
      if (id !== undefined && activeTimers.delete(id)) return;
      originalClearTimeout(id);
    }) as typeof window.clearTimeout);

    let wave: 'failing-reconnect' | 'recovering-retry' = 'failing-reconnect';
    let releaseSlowFailingUpload!: () => void;
    const slowFailingUploadHeld = new Promise<void>((resolve) => {
      releaseSlowFailingUpload = resolve;
    });
    let markUploadEntered!: () => void;
    const uploadEntered = new Promise<void>((resolve) => {
      markUploadEntered = resolve;
    });

    let retrySeriesCalls = 0;
    let retryProgressCalls = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      if (wave === 'failing-reconnect') {
        if (options.url.includes('/api/Series/v2')) {
          throw new Error('ECONNRESET');
        }
        if (options.url.includes('/api/Reader/progress')) {
          markUploadEntered();
          await slowFailingUploadHeld;
          throw new Error('ECONNRESET');
        }
      }
      if (options.url.includes('/api/Series/v2')) {
        retrySeriesCalls += 1;
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([seriesListItem(1, downloadedBook.title, 30)]),
          url: options.url,
        };
      }
      if (options.url.includes('/api/Series/series-detail')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify(seriesDetailPayload(10, downloadedBook.title, 30)),
          url: options.url,
        };
      }
      if (options.url.includes('/api/Reader/progress')) {
        retryProgressCalls += 1;
        return { status: 204, headers: {}, data: '', url: options.url };
      }
      return { status: 200, headers: {}, data: '{}', url: options.url };
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.textContent?.includes('No network connection')));

    // Reconnect while /api/Series/v2 fails fast and /api/Reader/progress remains in flight:
    // the 500ms retry timer must NOT arm until /api/Reader/progress also settles.
    capacitorRuntime.status = { connected: false, connectionType: 'wifi' };
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'wifi' });
    }
    await uploadEntered;
    await new Promise((resolve) => originalSetTimeout(resolve, 40));

    expect(target.textContent).toContain('Kavita could not be reached');
    expect(retryCallbacks).toHaveLength(0);

    // Once the slow failing upload finishes settling, the 500ms bounded retry timer arms cleanly,
    // and firing it dispatches both /api/Reader/progress and /api/Series/v2.
    releaseSlowFailingUpload();
    await waitForCondition(() => retryCallbacks.length === 1);
    expect(scheduledDelays.filter((delay) => delay === 500)).toEqual([500]);

    wave = 'recovering-retry';
    retryCallbacks.shift()!();
    await waitForCondition(
      async () =>
        retryProgressCalls === 1 &&
        retrySeriesCalls === 1 &&
        (await getPendingSync(server.id)).length === 0 &&
        !target.textContent?.includes('Kavita could not be reached'),
    );
  });
});
