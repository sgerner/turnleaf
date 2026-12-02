// @vitest-environment jsdom

import { flushSync, mount, onDestroy, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CapacitorHttp } from '@capacitor/core';
import { Network, type ConnectionStatus } from '@capacitor/network';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import {
  getPreferences,
  getReadingState,
  markSyncFailure,
  saveRemoteProgress,
  type BookRecord,
  type PendingSyncItem,
  type StoredReadingState,
} from '../database/database';
import { cacheCover, downloadEpub } from '../downloads/native-download';
import type { ReaderLocation } from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import Library from './Library.svelte';

const runtime = vi.hoisted(() => ({
  native: true,
  connected: true,
  networkListeners: new Set<(status: { connected: boolean; connectionType: string }) => void>(),
  appStateListeners: new Set<(state: { isActive: boolean }) => void>(),
  savedBooks: [] as BookRecord[],
  readingState: null as StoredReadingState | null,
  readingStates: new Map<string, StoredReadingState>(),
  syncQueue: new Map<string, PendingSyncItem & { serverId: string; lastError: string | null }>(),
  reconcileCalls: 0,
  openedReaderProps: null as Record<string, unknown> | null,
  overlayStates: [] as boolean[],
  readerOpenStates: [] as boolean[],
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => runtime.native,
    getPlatform: () => (runtime.native ? 'android' : 'web'),
    convertFileSrc: (value: string) => value,
  },
  CapacitorHttp: { request: vi.fn() },
  registerPlugin: () => ({}),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: runtime.connected,
      connectionType: runtime.connected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        _event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        runtime.networkListeners.add(listener);
        return { remove: async () => void runtime.networkListeners.delete(listener) };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (payload: never) => void) => {
      if (event === 'appStateChange') {
        const typed = listener as unknown as (state: { isActive: boolean }) => void;
        runtime.appStateListeners.add(typed);
        return { remove: async () => void runtime.appStateListeners.delete(typed) };
      }
      return { remove: async () => {} };
    }),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../database/database', () => ({
  getBookById: vi.fn(async (id: string) => {
    const match = runtime.savedBooks.find((item) => item.id === id);
    return match ? { ...match } : null;
  }),
  getBooks: vi.fn(async () => [...runtime.savedBooks]),
  getReadingState: vi.fn(async () => (runtime.readingState ? { ...runtime.readingState } : null)),
  getPreferences: vi.fn(async () => new Map<string, string>()),
  getPendingSync: vi.fn(async (serverId: string) =>
    [...runtime.syncQueue.values()]
      .filter((item) => item.serverId === serverId)
      .map(({ bookId, payload, revision, updatedAt }) => ({
        bookId,
        payload,
        revision,
        updatedAt,
      })),
  ),
  confirmSync: vi.fn(
    async (bookId: string, syncedAt: string, revision: number, updatedAt: string) => {
      const current = runtime.syncQueue.get(bookId);
      if (current && current.revision === revision && current.updatedAt === updatedAt) {
        runtime.syncQueue.delete(bookId);
        const stateForBook =
          runtime.readingStates.get(bookId) ??
          (bookId === savedBook.id ? runtime.readingState : null);
        if (stateForBook) {
          const syncedState = {
            ...stateForBook,
            pendingSync: false,
            syncedLocalUpdatedAt: updatedAt,
            serverUpdatedAt: syncedAt,
          };
          if (runtime.readingStates.has(bookId)) {
            runtime.readingStates.set(bookId, syncedState);
          }
          if (bookId === savedBook.id) {
            runtime.readingState = syncedState;
          }
        }
      }
    },
  ),
  markSyncFailure: vi.fn(
    async (bookId: string, error: string, revision: number, updatedAt: string) => {
      const current = runtime.syncQueue.get(bookId);
      if (current && current.revision === revision && current.updatedAt === updatedAt) {
        current.lastError = error;
      }
    },
  ),
  getSyncStatus: vi.fn(async () => {
    const items = [...runtime.syncQueue.values()];
    const failed = items.filter((item) => item.lastError !== null);
    return {
      pendingCount: items.length,
      failedCount: failed.length,
      lastError: failed.at(-1)?.lastError ?? null,
      lastUpdatedAt: items.at(-1)?.updatedAt ?? null,
    };
  }),
  acceptRemoteProgress: vi.fn(async () => true),
  isBookDownloadOutdated: vi.fn(() => false),
  markDownloaded: vi.fn(async () => {}),
  markBookCompleted: vi.fn(async () => {}),
  removeDownload: vi.fn(async () => {}),
  removeServer: vi.fn(async () => {}),
  reconcileBooks: vi.fn(async (_serverId: string, mapped: BookRecord[]) => {
    runtime.reconcileCalls += 1;
    const byId = new Map(runtime.savedBooks.map((item) => [item.id, item]));
    runtime.savedBooks = mapped.map((item) => {
      const existing = byId.get(item.id);
      return existing
        ? {
            ...item,
            downloadPath: existing.downloadPath,
            downloadStatus: existing.downloadStatus,
            fileSize: existing.fileSize,
            lastReadAt: item.lastReadAt ?? existing.lastReadAt,
          }
        : item;
    });
  }),
  saveLocalProgress: vi.fn(
    async (book: BookRecord, cfi: string, xpath: string | null, percentage: number) => {
      const now = new Date().toISOString();
      const existing =
        runtime.readingStates.get(book.id) ??
        (book.id === savedBook.id ? runtime.readingState : null);
      const nextRevision = (existing?.syncRevision ?? 0) + 1;
      const nextState: StoredReadingState = {
        cfi,
        xpath,
        percentage,
        localUpdatedAt: now,
        syncedLocalUpdatedAt: existing?.syncedLocalUpdatedAt ?? null,
        serverUpdatedAt: existing?.serverUpdatedAt ?? null,
        pendingSync: true,
        syncRevision: nextRevision,
      };
      runtime.readingStates.set(book.id, nextState);
      if (book.id === savedBook.id) {
        runtime.readingState = nextState;
      }
      runtime.syncQueue.set(book.id, {
        bookId: book.id,
        serverId: book.serverId,
        payload: JSON.stringify({
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          pageNum: Math.round(percentage * book.pages),
          bookScrollId: xpath,
        }),
        revision: nextRevision,
        updatedAt: now,
        lastError: null,
      });
    },
  ),
  saveRemoteProgress: vi.fn(async () => true),
  saveServer: vi.fn(async () => {}),
  setPreference: vi.fn(async () => {}),
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    constructor(
      readonly status?: number,
      readonly connectionFailed = false,
      readonly transportDenied = false,
    ) {
      super('The EPUB transfer failed.');
    }
  },
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(
    async (
      _urls: string | readonly string[],
      _apiKey: string,
      _coverKey: string,
      _signal?: AbortSignal,
      _namespace?: string,
      allowDownload?: boolean | (() => boolean | Promise<boolean>),
    ) => {
      if (allowDownload === false) {
        throw new Error('Offline');
      }
      return 'file:///cover.img';
    },
  ),
  clearCoverCache: vi.fn(async () => {}),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: vi.fn(async () => {}),
  downloadEpub: vi.fn(async () => ({
    relativePath: 'books/primary-1-20.epub',
    nativeUri: 'file:///books/primary-1-20.epub',
    webViewUrl: 'file:///books/primary-1-20.epub',
    size: 2048,
  })),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (relativePath: string) => ({
    relativePath,
    nativeUri: `file:///${relativePath}`,
    webViewUrl: `file:///${relativePath}`,
    size: 1024,
  })),
}));

vi.mock('../themes/themes', async (importOriginal) => ({
  ...(await importOriginal<typeof ThemesModule>()),
  loadTheme: vi.fn(async () => true),
  skeletonThemes: ['vintage'],
}));

vi.mock('./Reader.svelte', () => ({
  default: (_anchor: unknown, props: Record<string, unknown>) => {
    runtime.openedReaderProps = props;
    const onMountChange = props.onMountChange as ((open: boolean) => void) | undefined;
    onMountChange?.(true);
    onDestroy(() => onMountChange?.(false));
    return {};
  },
}));

const savedBook: BookRecord = {
  id: 'primary:1:10',
  serverId: 'primary',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'Saved Offline Book',
  author: 'Ada Lovelace',
  series: 'Saved Series',
  descriptionHtml: null,
  format: 'epub',
  pages: 100,
  pagesRead: 25,
  createdAt: '2026-01-01T00:00:00Z',
  lastReadAt: '2026-01-01T00:00:00Z',
  downloadPath: 'books/primary-10.epub',
  downloadStatus: 'available',
  fileSize: 1024,
  remoteAvailable: true,
};

let mounted: Record<string, unknown> | null = null;
let container: HTMLDivElement;

function emitNetwork(connected: boolean): void {
  for (const listener of runtime.networkListeners) {
    listener({ connected, connectionType: connected ? 'wifi' : 'none' });
  }
}

function emitAppState(isActive: boolean): void {
  for (const listener of runtime.appStateListeners) {
    listener({ isActive });
  }
}

function mockSavedCatalogResponse(url: string) {
  if (url.includes('/api/Series/v2')) {
    return {
      status: 200,
      headers: {},
      data: JSON.stringify([
        {
          id: 1,
          libraryId: 1,
          format: 3,
          name: 'Saved Series',
          pages: 100,
          pagesRead: 25,
          latestReadDate: '2026-01-01T00:00:00Z',
        },
      ]),
      url: '',
    };
  }
  if (url.includes('/api/Series/series-detail')) {
    return {
      status: 200,
      headers: {},
      data: JSON.stringify({
        chapters: [
          {
            id: 10,
            volumeId: 1,
            format: 3,
            pages: 100,
            pagesRead: 25,
            titleName: 'Saved Offline Book',
            files: [{ id: 1, format: 3, pages: 100 }],
          },
        ],
        specials: [],
        volumes: [],
        storylineChapters: [],
      }),
      url: '',
    };
  }
  return null;
}

function mountLibrary(): void {
  mounted = mount(Library, {
    target: container,
    props: {
      server: {
        id: 'primary',
        displayName: 'Primary',
        baseUrl: 'https://books.example.com/kavita',
        credentialRef: 'cred-1',
        kavitaVersion: '0.8.4',
        lastConnectedAt: '2026-01-01T00:00:00Z',
      },
      apiKey: 'secret',
      theme: 'vintage',
      mode: 'light',
      onThemeChange: () => {},
      onModeChange: () => {},
      onApiKeyChange: () => {},
      onServerChange: () => {},
      onServerDeleted: () => {},
      onOverlayActiveChange: (active: boolean) => void runtime.overlayStates.push(active),
      onReaderOpenChange: (open: boolean) => void runtime.readerOpenStates.push(open),
    },
  });
}

beforeEach(() => {
  clearDiagnostics();
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  Element.prototype.animate ??= () =>
    ({
      cancel: () => {},
      finish: () => {},
      onfinish: null,
      finished: Promise.resolve(),
    }) as unknown as Animation;
  runtime.native = true;
  runtime.connected = true;
  runtime.networkListeners.clear();
  runtime.appStateListeners.clear();
  runtime.savedBooks = [{ ...savedBook }];
  runtime.readingState = {
    cfi: 'epubcfi(/6/4!/4/2:0)',
    xpath: '/body/p[2]',
    percentage: 0.25,
    localUpdatedAt: '2026-01-01T00:00:00Z',
    syncedLocalUpdatedAt: '2026-01-01T00:00:00Z',
    serverUpdatedAt: '2026-01-01T00:00:00Z',
    pendingSync: false,
    syncRevision: 1,
  };
  runtime.readingStates.clear();
  runtime.syncQueue.clear();
  runtime.reconcileCalls = 0;
  runtime.openedReaderProps = null;
  runtime.overlayStates = [];
  runtime.readerOpenStates = [];
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(Network.getStatus).mockImplementation(async () => ({
    connected: runtime.connected,
    connectionType: runtime.connected ? 'wifi' : 'none',
  }));
  vi.mocked(getPreferences).mockImplementation(async () => new Map<string, string>());
  vi.mocked(getReadingState).mockImplementation(async (bookId: string) => {
    const mapped = runtime.readingStates.get(bookId);
    if (mapped) return { ...mapped };
    return bookId === savedBook.id && runtime.readingState ? { ...runtime.readingState } : null;
  });
  vi.mocked(saveRemoteProgress).mockClear();
  vi.mocked(cacheCover).mockClear();
  vi.mocked(downloadEpub).mockClear();
  vi.mocked(markSyncFailure).mockClear();
  container = document.createElement('div');
  container.className = 'app-stage';
  Object.defineProperty(container, 'clientWidth', { value: 900, configurable: true });
  Object.defineProperty(container, 'clientHeight', { value: 800, configurable: true });
  document.body.appendChild(container);
});

afterEach(() => {
  vi.useRealTimers();
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  container.remove();
});

it('settles stalled native refresh on disconnect, ignores stale reconnect events, and preserves origin checks', async () => {
  let rejectOrphanedDetail!: (reason?: unknown) => void;
  let refreshPhase: 'stalled' | 'recovered' = 'stalled';
  vi.mocked(CapacitorHttp.request).mockImplementation((options) => {
    if (options.url.includes('/api/Series/v2')) {
      return Promise.resolve({
        status: 200,
        headers: {},
        data: JSON.stringify([
          { id: 1, libraryId: 1, format: 3, name: 'Saved Series', pages: 100 },
        ]),
        url: '',
      });
    }
    if (refreshPhase === 'stalled') {
      return new Promise((_, reject) => {
        rejectOrphanedDetail = reject;
      });
    }
    return Promise.resolve({
      status: 200,
      headers: {},
      data: JSON.stringify({
        chapters: [
          {
            id: 20,
            volumeId: 1,
            format: 3,
            pages: 120,
            pagesRead: 0,
            titleName: 'Remote Ready Book',
            files: [{ id: 1, format: 3, pages: 120 }],
          },
        ],
        specials: [],
        volumes: [],
        storylineChapters: [],
      }),
      url: '',
    });
  });

  mountLibrary();
  await vi.waitFor(() => expect(CapacitorHttp.request).toHaveBeenCalledTimes(2));

  const refreshBtn = container.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
  expect(refreshBtn?.disabled).toBe(true);

  runtime.connected = false;
  emitNetwork(false);
  await vi.waitFor(() => expect(container.textContent).toContain('No network connection.'));
  expect(refreshBtn?.disabled).toBe(true);
  expect(runtime.reconcileCalls).toBe(0);
  expect(container.textContent).toContain('Saved Offline Book');

  const callsWhileOffline = vi.mocked(CapacitorHttp.request).mock.calls.length;
  emitNetwork(true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(CapacitorHttp.request).toHaveBeenCalledTimes(callsWhileOffline);
  expect(container.textContent).toContain('No network connection.');

  rejectOrphanedDetail(new Error('SocketTimeoutException'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).not.toContain(
    'network-error',
  );

  refreshPhase = 'recovered';
  runtime.connected = true;
  emitNetwork(true);
  await vi.waitFor(() => expect(runtime.reconcileCalls).toBe(1));
  await vi.waitFor(() => expect(refreshBtn?.disabled).toBe(false));
  flushSync();

  await vi.waitFor(() =>
    expect(cacheCover).toHaveBeenCalledWith(
      [
        'https://books.example.com/kavita/api/Image/chapter-cover?chapterId=20',
        'https://books.example.com/kavita/api/Image/volume-cover?volumeId=1',
        'https://books.example.com/kavita/api/Image/series-cover?seriesId=1',
      ],
      'secret',
      's1-v1-c20.cvs',
      expect.any(AbortSignal),
      'primary',
      expect.any(Function),
      'https://books.example.com',
      expect.objectContaining({
        offlineFallback: expect.any(Boolean),
        beforeTransfer: expect.any(Function),
      }),
      expect.any(Function),
    ),
  );
  const remoteCoverCall = vi
    .mocked(cacheCover)
    .mock.calls.filter((call) => typeof call[5] === 'function')
    .at(-1);
  const allowDownload = remoteCoverCall?.[5];
  await expect(typeof allowDownload === 'function' ? allowDownload() : allowDownload).resolves.toBe(
    true,
  );

  container.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')?.click();
  flushSync();
  expect(runtime.overlayStates.at(-1)).toBe(true);
  container.querySelector<HTMLButtonElement>('[aria-label="Close"]')?.click();
  flushSync();

  await new Promise((resolve) => setTimeout(resolve, 20));
  flushSync();
  container.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
  await vi.waitFor(() =>
    expect(downloadEpub).toHaveBeenCalledWith(
      'https://books.example.com/kavita/api/Download/chapter?chapterId=20',
      'secret',
      'primary-1-20',
      expect.any(Function),
      'https://books.example.com',
      expect.any(Function),
    ),
  );
});

it('stops native progress flush between requests on disconnect and waits for held saveProgress before retrying on reconnect', async () => {
  runtime.connected = false;
  for (const [bookId, chapterId, pageNum, updatedAt] of [
    [savedBook.id, 10, 25, '2026-01-01T00:00:00Z'],
    ['primary:1:11', 11, 40, '2026-01-01T00:00:01Z'],
  ] as const) {
    runtime.syncQueue.set(bookId, {
      bookId,
      serverId: 'primary',
      payload: JSON.stringify({ libraryId: 1, seriesId: 1, volumeId: 1, chapterId, pageNum }),
      revision: 1,
      updatedAt,
      lastError: null,
    });
  }

  let releaseHeldSave!: () => void;
  const savedChapterIds: number[] = [];
  vi.mocked(CapacitorHttp.request).mockImplementation((options) => {
    if (options.url.includes('/api/Reader/progress')) {
      const data = options.data as { chapterId: number };
      savedChapterIds.push(data.chapterId);
      if (savedChapterIds.length === 1) {
        return new Promise((resolve) => {
          releaseHeldSave = () => resolve({ status: 204, headers: {}, data: '', url: '' });
        });
      }
      return Promise.resolve({ status: 204, headers: {}, data: '', url: '' });
    }
    return Promise.resolve({ status: 200, headers: {}, data: '[]', url: '' });
  });

  mountLibrary();
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  runtime.connected = true;
  emitNetwork(true);
  await vi.waitFor(() => expect(savedChapterIds).toEqual([10]));

  runtime.connected = false;
  emitNetwork(false);
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(savedChapterIds).toEqual([10]);
  expect(markSyncFailure).not.toHaveBeenCalled();

  runtime.connected = true;
  emitNetwork(true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(savedChapterIds).toEqual([10]);

  releaseHeldSave();
  await vi.waitFor(() => expect(savedChapterIds).toEqual([10, 11]));
  expect(runtime.syncQueue.size).toBe(0);
  expect(markSyncFailure).not.toHaveBeenCalled();
});

it('settles checkOpenProgress on 1,500ms timeout without aborting held saveProgress', async () => {
  runtime.readingState = { ...runtime.readingState!, pendingSync: true };
  runtime.syncQueue.set(savedBook.id, {
    bookId: savedBook.id,
    serverId: 'primary',
    payload: JSON.stringify({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 25,
      bookScrollId: '/body/p[2]',
    }),
    revision: 1,
    updatedAt: '2026-01-01T00:00:00Z',
    lastError: null,
  });

  const events: string[] = [];
  let releaseFirstSave!: () => void;
  vi.mocked(CapacitorHttp.request).mockImplementation((options) => {
    if (options.url.includes('/api/Series/v2')) {
      return Promise.resolve({
        status: 200,
        headers: {},
        data: JSON.stringify([
          {
            id: 1,
            libraryId: 1,
            format: 3,
            name: 'Saved Series',
            pages: 100,
            pagesRead: 25,
            latestReadDate: '2026-01-01T00:00:00Z',
          },
        ]),
        url: '',
      });
    }
    if (options.url.includes('/api/Series/series-detail')) {
      return Promise.resolve({
        status: 200,
        headers: {},
        data: JSON.stringify({
          chapters: [
            {
              id: 10,
              volumeId: 1,
              format: 3,
              pages: 100,
              pagesRead: 25,
              titleName: 'Saved Offline Book',
              files: [{ id: 1, format: 3, pages: 100 }],
            },
          ],
          specials: [],
          volumes: [],
          storylineChapters: [],
        }),
        url: '',
      });
    }
    if (options.url.includes('/api/Reader/progress')) {
      const data = options.data as { pageNum: number };
      events.push(`save:${data.pageNum}:start`);
      if (events.length === 1) {
        return new Promise((resolve) => {
          releaseFirstSave = () => {
            events.push(`save:${data.pageNum}:settled`);
            resolve({ status: 204, headers: {}, data: '', url: '' });
          };
        });
      }
      events.push(`save:${data.pageNum}:settled`);
      return Promise.resolve({ status: 204, headers: {}, data: '', url: '' });
    }
    return new Promise(() => {});
  });

  mountLibrary();
  await vi.waitFor(() => expect(events).toEqual(['save:25:start']));
  flushSync();

  vi.useFakeTimers();
  const continueButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
    btn.textContent?.includes('Continue reading'),
  );
  expect(continueButton).toBeDefined();
  continueButton?.click();
  await vi.advanceTimersByTimeAsync(0);
  flushSync();

  expect(
    [...container.querySelectorAll('button')].some(
      (btn) => btn.textContent?.trim() === 'Open offline',
    ),
  ).toBe(true);
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(runtime.openedReaderProps).not.toBeNull());
  expect(runtime.readerOpenStates).toContain(true);

  const onRelocated = runtime.openedReaderProps?.onRelocated as (loc: ReaderLocation) => void;
  onRelocated({
    cfi: 'epubcfi(/6/4!/4/8:0)',
    xpath: '/body/p[8]',
    percentage: 0.6,
    href: 'chapter.xhtml',
    spineIndex: 0,
    pageIndex: 5,
    pageCount: 10,
  });
  await vi.advanceTimersByTimeAsync(2_600);
  expect(events).toEqual(['save:25:start']);

  releaseFirstSave();
  await vi.waitFor(() =>
    expect(events).toEqual([
      'save:25:start',
      'save:25:settled',
      'save:60:start',
      'save:60:settled',
    ]),
  );
});

it('unblocks runProgressSync from a deferred Network.getStatus probe on disconnect so reconnect flushes immediately', async () => {
  const uploadedChapters: number[] = [];
  vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
    const catalog = mockSavedCatalogResponse(options.url);
    if (catalog) return catalog;
    if (options.url.includes('/api/Reader/progress')) {
      const data = options.data as { chapterId: number };
      uploadedChapters.push(data.chapterId);
      return { status: 204, headers: {}, data: '', url: '' };
    }
    return { status: 204, headers: {}, data: '', url: '' };
  });

  mountLibrary();
  await vi.waitFor(() => {
    expect(runtime.appStateListeners.size).toBe(1);
    expect(container.querySelector<HTMLButtonElement>('[data-book-open]')).not.toBeNull();
  });

  for (const [bookId, chapterId, pageNum, updatedAt] of [
    [savedBook.id, 10, 30, '2026-01-01T00:00:00Z'],
    ['primary:1:11', 11, 55, '2026-01-01T00:00:01Z'],
  ] as const) {
    runtime.syncQueue.set(bookId, {
      bookId,
      serverId: 'primary',
      payload: JSON.stringify({ libraryId: 1, seriesId: 1, volumeId: 1, chapterId, pageNum }),
      revision: 1,
      updatedAt,
      lastError: null,
    });
  }

  let resolveStuckProbe!: (status: ConnectionStatus) => void;
  let stuckProbeStarted = false;
  vi.mocked(Network.getStatus).mockImplementationOnce(() => {
    stuckProbeStarted = true;
    return new Promise((resolve) => {
      resolveStuckProbe = resolve;
    });
  });

  emitAppState(false);
  await vi.waitFor(() => expect(stuckProbeStarted).toBe(true));
  expect(uploadedChapters).toEqual([]);

  // Disconnect while runProgressSync's Network.getStatus() gate is still unresolved.
  runtime.connected = false;
  emitNetwork(false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(uploadedChapters).toEqual([]);

  // Reconnect BEFORE resolving the stuck probe: reconnect must not wait behind the aborted probe.
  const refreshBtn = container.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
  const statusRegion = () => container.querySelector('[role="status"]')?.textContent ?? '';
  runtime.connected = true;
  emitNetwork(true);
  await vi.waitFor(() => expect(uploadedChapters).toEqual([10, 11]));
  await vi.waitFor(() => expect(refreshBtn?.disabled).toBe(false));
  expect(runtime.syncQueue.size).toBe(0);
  expect(statusRegion()).not.toContain('No network connection.');

  // Resolving the stale probe later with 'none' must not flip the library offline.
  resolveStuckProbe({ connected: false, connectionType: 'none' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  flushSync();
  expect(refreshBtn?.disabled).toBe(false);
  expect(statusRegion()).not.toContain('No network connection.');
});

it('stops pending progress writes on component unmount during a held gate or between redirect hops', async () => {
  let progressRequestCount = 0;
  let releaseRedirectHop!: () => void;
  let redirectHopStarted = false;
  vi.mocked(CapacitorHttp.request).mockImplementation((options) => {
    const catalog = mockSavedCatalogResponse(options.url);
    if (catalog) return Promise.resolve(catalog);
    if (options.url.includes('/api/Reader/progress')) {
      progressRequestCount += 1;
      if (progressRequestCount === 1) {
        redirectHopStarted = true;
        return new Promise((resolve) => {
          releaseRedirectHop = () =>
            resolve({
              status: 307,
              headers: { Location: '/kavita-v2/api/Reader/progress' },
              data: '',
              url: '',
            });
        });
      }
      return Promise.resolve({ status: 204, headers: {}, data: '', url: '' });
    }
    return Promise.resolve({ status: 204, headers: {}, data: '', url: '' });
  });

  // Case 1: unmount during a held Network.getStatus() gate before hop 1 dispatches.
  mountLibrary();
  await vi.waitFor(() => expect(runtime.appStateListeners.size).toBe(1));

  runtime.syncQueue.set(savedBook.id, {
    bookId: savedBook.id,
    serverId: 'primary',
    payload: JSON.stringify({ libraryId: 1, seriesId: 1, volumeId: 1, chapterId: 10, pageNum: 45 }),
    revision: 1,
    updatedAt: '2026-01-01T00:00:00Z',
    lastError: null,
  });

  let releaseHeldGate!: (status: ConnectionStatus) => void;
  let heldGateStarted = false;
  vi.mocked(Network.getStatus).mockImplementationOnce(() => {
    heldGateStarted = true;
    return new Promise((resolve) => {
      releaseHeldGate = resolve;
    });
  });

  emitAppState(false);
  await vi.waitFor(() => expect(heldGateStarted).toBe(true));
  unmount(mounted!);
  mounted = null;
  releaseHeldGate({ connected: true, connectionType: 'wifi' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(progressRequestCount).toBe(0);
  expect(runtime.syncQueue.get(savedBook.id)).toMatchObject({ lastError: null });
  expect(markSyncFailure).not.toHaveBeenCalled();

  // Case 2: unmount between a 307 redirect hop and the destination write hop.
  mountLibrary();
  await vi.waitFor(() => expect(redirectHopStarted).toBe(true));
  expect(progressRequestCount).toBe(1);

  // Unmount does not advance disconnectRevision, yet must still abort hop 2 after the 307 settles.
  unmount(mounted!);
  mounted = null;
  releaseRedirectHop();
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(progressRequestCount).toBe(1);
  expect(runtime.syncQueue.get(savedBook.id)).toMatchObject({ lastError: null });
  expect(markSyncFailure).not.toHaveBeenCalled();
});

it('cancels all active reader sync probes across close, reopen, and unmount without stale reachability updates', async () => {
  vi.mocked(getPreferences).mockImplementation(async () => new Map([['syncFurthest', 'true']]));

  let getProgressCalls = 0;
  let reopenShouldFail = false;
  const pendingProgressProbes: Array<{
    resolve: (data: string) => void;
    reject: (reason?: unknown) => void;
  }> = [];

  vi.mocked(CapacitorHttp.request).mockImplementation((options) => {
    const catalog = mockSavedCatalogResponse(options.url);
    if (catalog) return Promise.resolve(catalog);
    if (options.url.includes('/api/Reader/get-progress')) {
      getProgressCalls += 1;
      if (getProgressCalls === 1) {
        return Promise.resolve({
          status: 200,
          headers: {},
          data: JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: 25,
            bookScrollId: '/body/p[2]',
          }),
          url: '',
        });
      }
      if (reopenShouldFail) {
        return Promise.reject(new Error('EHOSTUNREACH'));
      }
      return new Promise((resolve, reject) => {
        pendingProgressProbes.push({
          resolve: (data) => resolve({ status: 200, headers: {}, data, url: '' }),
          reject,
        });
      });
    }
    return Promise.resolve({ status: 204, headers: {}, data: '', url: '' });
  });

  mountLibrary();
  await vi.waitFor(() =>
    expect(container.querySelector<HTMLButtonElement>('[data-book-open]')).not.toBeNull(),
  );
  container.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
  await vi.waitFor(() => expect(runtime.openedReaderProps).not.toBeNull());

  // Hold Network.getStatus for Probe 0, getReadingState for Probe 1, then start Probe 2 which reaches getProgress.
  let releaseDelayedStatus!: (status: ConnectionStatus) => void;
  vi.mocked(Network.getStatus).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseDelayedStatus = resolve;
      }),
  );
  let releaseDelayedReadingState!: (state: StoredReadingState | null) => void;
  vi.mocked(getReadingState).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseDelayedReadingState = resolve;
      }),
  );

  const onSyncLatest = runtime.openedReaderProps?.onSyncLatest as (manual: boolean) => Promise<{
    xpath: string | null;
    percentage: number | null;
    accept?: () => Promise<void>;
  } | null>;
  const probeStalledInNetworkGate = onSyncLatest(false);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const probeStalledBeforeGetProgress = onSyncLatest(false);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const probeStalledInGetProgress = onSyncLatest(true);
  await vi.waitFor(() => expect(pendingProgressProbes).toHaveLength(1));

  // Close the reader while all three probes are unresolved or orphaned.
  const onBack = runtime.openedReaderProps?.onBack as () => void;
  runtime.openedReaderProps = null;
  onBack();
  flushSync();

  // Delayed resolution of Probe 0's Network.getStatus and Probe 1's getReadingState after close
  // must NOT dispatch another getProgress or mutate reachability, and Probe 2 must settle as null.
  releaseDelayedStatus({ connected: false, connectionType: 'none' });
  releaseDelayedReadingState(runtime.readingState);
  pendingProgressProbes[0]?.reject(new Error('SocketTimeoutException'));
  await expect(probeStalledInNetworkGate).resolves.toBeNull();
  await expect(probeStalledBeforeGetProgress).resolves.toBeNull();
  await expect(probeStalledInGetProgress).resolves.toBeNull();
  expect(getProgressCalls).toBe(2);

  // Reopen the reader: stale Probe 2 did not mark Kavita unreachable, so the auto-open check runs.
  // Fail that reopen check so Kavita becomes unreachable, then verify a closed session's late 200
  // cannot clear kavitaUnreachable for the next session.
  pendingProgressProbes.length = 0;
  reopenShouldFail = true;
  await vi.waitFor(() =>
    expect(container.querySelector<HTMLButtonElement>('[data-book-open]')).not.toBeNull(),
  );
  container.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
  await vi.waitFor(() => expect(runtime.openedReaderProps).not.toBeNull(), { timeout: 3000 });
  reopenShouldFail = false;
  const callsAfterFailedReopen = getProgressCalls;
  expect(callsAfterFailedReopen).toBeGreaterThan(2);

  // Automatic sync check must now short-circuit while Kavita is unreachable.
  const secondSessionProps = runtime.openedReaderProps as Record<string, unknown> | null;
  const secondSyncLatest = secondSessionProps?.onSyncLatest as typeof onSyncLatest;
  await expect(secondSyncLatest(false)).resolves.toBeNull();
  expect(getProgressCalls).toBe(callsAfterFailedReopen);

  // Start a manual recovery probe in session 2, close session 2, then resolve the stale probe with 200:
  // it must NOT clear kavitaUnreachable.
  const manualProbeClosedEarly = secondSyncLatest(true);
  await vi.waitFor(() => expect(pendingProgressProbes).toHaveLength(1));
  const secondBack = secondSessionProps?.onBack as () => void;
  runtime.openedReaderProps = null;
  secondBack();
  flushSync();
  pendingProgressProbes[0]?.resolve(
    JSON.stringify({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 70,
      bookScrollId: '/body/p[7]',
    }),
  );
  await expect(manualProbeClosedEarly).resolves.toBeNull();

  // Reopen session 3: kavitaUnreachable is STILL true, so auto-open check does not hit getProgress!
  pendingProgressProbes.length = 0;
  await vi.waitFor(() =>
    expect(container.querySelector<HTMLButtonElement>('[data-book-open]')).not.toBeNull(),
  );
  container.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
  await vi.waitFor(() => expect(runtime.openedReaderProps).not.toBeNull());
  expect(getProgressCalls).toBe(callsAfterFailedReopen + 1);

  // Resolve a manual probe in session 3 to obtain accept(), start another probe, then unmount:
  // both the in-flight probe and the orphaned accept() must reject/ignore without saving remote progress.
  const thirdSessionProps = runtime.openedReaderProps as Record<string, unknown> | null;
  const thirdSyncLatest = thirdSessionProps?.onSyncLatest as typeof onSyncLatest;
  const readyProbe = thirdSyncLatest(true);
  await vi.waitFor(() => expect(pendingProgressProbes).toHaveLength(1));
  pendingProgressProbes[0]?.resolve(
    JSON.stringify({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 80,
      bookScrollId: '/body/p[8]',
    }),
  );
  const syncedResult = await readyProbe;
  expect(syncedResult?.percentage).toBeCloseTo(0.8);

  const probeBeforeUnmount = thirdSyncLatest(true);
  await vi.waitFor(() => expect(pendingProgressProbes).toHaveLength(2));

  unmount(mounted!);
  mounted = null;
  pendingProgressProbes[1]?.resolve(
    JSON.stringify({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 90,
      bookScrollId: '/body/p[9]',
    }),
  );
  await expect(probeBeforeUnmount).resolves.toBeNull();
  await expect(syncedResult?.accept?.()).rejects.toThrow();
  expect(saveRemoteProgress).not.toHaveBeenCalled();
});

it('blocks offline browser GET and POST requests across catalog stages and drains queued progress on reconnect', async () => {
  runtime.native = false;
  const authUrlsWhileOffline: string[] = [];
  const uploadedPages: number[] = [];

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (!navigator.onLine && headers['x-api-key']) {
      authUrlsWhileOffline.push(url);
    }
    if (url.includes('/api/Series/v2')) {
      if (uploadedPages.length === 0) {
        // Flip offline right after page 1 before /api/Series/series-detail can run.
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        window.dispatchEvent(new Event('offline'));
      }
      return {
        ok: true,
        status: 200,
        type: 'basic',
        headers: { get: () => null },
        json: async () => [
          {
            id: 1,
            libraryId: 1,
            format: 3,
            name: 'Saved Series',
            pages: 100,
            pagesRead: uploadedPages.at(-1) ?? 25,
            latestReadDate: '2026-01-01T00:00:00Z',
          },
        ],
      } as unknown as Response;
    }
    if (url.includes('/api/Series/series-detail')) {
      return {
        ok: true,
        status: 200,
        type: 'basic',
        headers: { get: () => null },
        json: async () => ({
          chapters: [
            {
              id: 10,
              volumeId: 1,
              format: 3,
              pages: 100,
              pagesRead: uploadedPages.at(-1) ?? 25,
              titleName: 'Saved Offline Book',
              files: [{ id: 1, format: 3, pages: 100 }],
            },
          ],
          specials: [],
          volumes: [],
          storylineChapters: [],
        }),
      } as unknown as Response;
    }
    if (url.includes('/api/Reader/progress')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { pageNum: number };
      uploadedPages.push(body.pageNum);
      return {
        ok: true,
        status: 204,
        type: 'basic',
        headers: { get: () => null },
      } as unknown as Response;
    }
    if (url.includes('/api/Reader/get-progress')) {
      return {
        ok: true,
        status: 200,
        type: 'basic',
        headers: { get: () => null },
        json: async () => ({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: uploadedPages.at(-1) ?? 25,
          bookScrollId: '/body/p[6]',
        }),
      } as unknown as Response;
    }
    return {
      ok: true,
      status: 200,
      type: 'basic',
      headers: { get: () => null },
      blob: async () => new Blob(['cover']),
      json: async () => [],
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

  mountLibrary();
  await vi.waitFor(() => expect(container.textContent).toContain('No network connection.'));
  expect(authUrlsWhileOffline).toEqual([]);
  expect(
    fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/Series/series-detail')),
  ).toHaveLength(0);

  // Open the downloaded book offline, advance local progress, close, reconnect, and reopen at latest progress.
  container.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
  await vi.waitFor(() => expect(runtime.openedReaderProps).not.toBeNull());
  expect(authUrlsWhileOffline).toEqual([]);

  vi.useFakeTimers();
  const onRelocated = runtime.openedReaderProps?.onRelocated as (loc: ReaderLocation) => void;
  onRelocated({
    cfi: 'epubcfi(/6/4!/4/6:0)',
    xpath: '/body/p[6]',
    percentage: 0.6,
    href: 'chapter.xhtml',
    spineIndex: 0,
    pageIndex: 5,
    pageCount: 10,
  });
  await vi.advanceTimersByTimeAsync(2_600);
  expect(authUrlsWhileOffline).toEqual([]);
  expect(uploadedPages).toEqual([]);
  vi.useRealTimers();

  const onBack = runtime.openedReaderProps?.onBack as () => void;
  runtime.openedReaderProps = null;
  onBack();
  flushSync();

  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  emitNetwork(true);
  await vi.waitFor(() => expect(uploadedPages).toEqual([60]));
  expect(runtime.syncQueue.size).toBe(0);
  expect(authUrlsWhileOffline).toEqual([]);

  await vi.waitFor(() =>
    expect(container.querySelector<HTMLButtonElement>('[data-book-open]')).not.toBeNull(),
  );
  container.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
  await vi.waitFor(() =>
    expect(runtime.openedReaderProps).toMatchObject({
      initialCfi: 'epubcfi(/6/4!/4/6:0)',
      initialPercentage: 0.6,
    }),
  );
});

it('completes native Android offline reading journey with zero offline authenticated requests, ordered reconnect flush, and latest progress after reopen', async () => {
  const secondBook: BookRecord = {
    ...savedBook,
    id: 'primary:2:11',
    seriesId: 2,
    volumeId: 2,
    chapterId: 11,
    title: 'Second Offline Book',
    series: 'Second Series',
    pagesRead: 10,
    downloadPath: 'books/primary-11.epub',
  };
  runtime.savedBooks = [{ ...savedBook }, { ...secondBook }];
  runtime.readingStates.set(savedBook.id, { ...runtime.readingState! });
  runtime.readingStates.set(secondBook.id, {
    cfi: 'epubcfi(/6/4!/4/1:0)',
    xpath: '/body/p[1]',
    percentage: 0.1,
    localUpdatedAt: '2026-01-01T00:00:00Z',
    syncedLocalUpdatedAt: '2026-01-01T00:00:00Z',
    serverUpdatedAt: '2026-01-01T00:00:00Z',
    pendingSync: false,
    syncRevision: 1,
  });

  let currentStatus: ConnectionStatus = { connected: false, connectionType: 'none' };
  vi.mocked(Network.getStatus).mockImplementation(async () => currentStatus);

  const offlineAuthenticatedRequests: string[] = [];
  const uploadedByChapter = new Map<number, { pageNum: number; bookScrollId?: string | null }>();
  const uploadedSequence: Array<{ chapterId: number; pageNum: number }> = [];

  vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
    const headers = (options.headers ?? {}) as Record<string, string>;
    if (currentStatus.connectionType === 'none' && headers['x-api-key']) {
      offlineAuthenticatedRequests.push(options.url);
    }
    if (options.url.includes('/api/Series/v2')) {
      return {
        status: 200,
        headers: {},
        data: JSON.stringify([
          {
            id: 1,
            libraryId: 1,
            format: 3,
            name: 'Saved Series',
            pages: 100,
            pagesRead: uploadedByChapter.get(10)?.pageNum ?? 25,
            latestReadDate: '2026-01-01T00:00:00Z',
          },
          {
            id: 2,
            libraryId: 1,
            format: 3,
            name: 'Second Series',
            pages: 100,
            pagesRead: uploadedByChapter.get(11)?.pageNum ?? 10,
            latestReadDate: '2026-01-01T00:00:00Z',
          },
        ]),
        url: '',
      };
    }
    if (options.url.includes('/api/Series/series-detail?seriesId=1')) {
      return {
        status: 200,
        headers: {},
        data: JSON.stringify({
          chapters: [
            {
              id: 10,
              volumeId: 1,
              format: 3,
              pages: 100,
              pagesRead: uploadedByChapter.get(10)?.pageNum ?? 25,
              titleName: 'Saved Offline Book',
              files: [{ id: 1, format: 3, pages: 100 }],
            },
          ],
          specials: [],
          volumes: [],
          storylineChapters: [],
        }),
        url: '',
      };
    }
    if (options.url.includes('/api/Series/series-detail?seriesId=2')) {
      return {
        status: 200,
        headers: {},
        data: JSON.stringify({
          chapters: [
            {
              id: 11,
              volumeId: 2,
              format: 3,
              pages: 100,
              pagesRead: uploadedByChapter.get(11)?.pageNum ?? 10,
              titleName: 'Second Offline Book',
              files: [{ id: 2, format: 3, pages: 100 }],
            },
          ],
          specials: [],
          volumes: [],
          storylineChapters: [],
        }),
        url: '',
      };
    }
    if (options.url.includes('/api/Reader/progress')) {
      const body = options.data as {
        chapterId: number;
        pageNum: number;
        bookScrollId?: string | null;
      };
      uploadedByChapter.set(body.chapterId, {
        pageNum: body.pageNum,
        bookScrollId: body.bookScrollId ?? null,
      });
      uploadedSequence.push({ chapterId: body.chapterId, pageNum: body.pageNum });
      return { status: 204, headers: {}, data: '', url: '' };
    }
    if (options.url.includes('/api/Reader/get-progress?chapterId=10')) {
      const latest = uploadedByChapter.get(10);
      return {
        status: 200,
        headers: {},
        data: JSON.stringify({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: latest?.pageNum ?? 25,
          bookScrollId: latest?.bookScrollId ?? '/body/p[2]',
        }),
        url: '',
      };
    }
    if (options.url.includes('/api/Reader/get-progress?chapterId=11')) {
      const latest = uploadedByChapter.get(11);
      return {
        status: 200,
        headers: {},
        data: JSON.stringify({
          libraryId: 1,
          seriesId: 2,
          volumeId: 2,
          chapterId: 11,
          pageNum: latest?.pageNum ?? 10,
          bookScrollId: latest?.bookScrollId ?? '/body/p[1]',
        }),
        url: '',
      };
    }
    return { status: 204, headers: {}, data: '', url: '' };
  });

  const currentReaderProps = (): Record<string, unknown> | null => runtime.openedReaderProps;

  // Launch offline on Android: zero authenticated requests.
  mountLibrary();
  await vi.waitFor(() =>
    expect(
      container.querySelector<HTMLButtonElement>('[data-book-id="primary:1:10"] [data-book-open]'),
    ).not.toBeNull(),
  );
  expect(offlineAuthenticatedRequests).toEqual([]);
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  // Open Book 1 offline and advance twice (35% -> 65%).
  container
    .querySelector<HTMLButtonElement>('[data-book-id="primary:1:10"] [data-book-open]')
    ?.click();
  await vi.waitFor(() => expect(currentReaderProps()).not.toBeNull());
  vi.useFakeTimers();
  let onRelocated = currentReaderProps()?.onRelocated as (loc: ReaderLocation) => void;
  onRelocated({
    cfi: 'epubcfi(/6/4!/4/3:0)',
    xpath: '/body/p[3]',
    percentage: 0.35,
    href: 'chapter.xhtml',
    spineIndex: 0,
    pageIndex: 3,
    pageCount: 10,
  });
  await vi.advanceTimersByTimeAsync(2_600);
  onRelocated({
    cfi: 'epubcfi(/6/4!/4/7:0)',
    xpath: '/body/p[7]',
    percentage: 0.65,
    href: 'chapter.xhtml',
    spineIndex: 0,
    pageIndex: 6,
    pageCount: 10,
  });
  await vi.advanceTimersByTimeAsync(2_600);
  vi.useRealTimers();

  let onBack = currentReaderProps()?.onBack as () => void;
  runtime.openedReaderProps = null;
  onBack();
  flushSync();

  // Open Book 2 offline and advance to 40%.
  await vi.waitFor(() =>
    expect(
      container.querySelector<HTMLButtonElement>('[data-book-id="primary:2:11"] [data-book-open]'),
    ).not.toBeNull(),
  );
  container
    .querySelector<HTMLButtonElement>('[data-book-id="primary:2:11"] [data-book-open]')
    ?.click();
  await vi.waitFor(() => expect(currentReaderProps()).not.toBeNull());
  vi.useFakeTimers();
  onRelocated = currentReaderProps()?.onRelocated as (loc: ReaderLocation) => void;
  onRelocated({
    cfi: 'epubcfi(/6/4!/4/4:0)',
    xpath: '/body/p[4]',
    percentage: 0.4,
    href: 'chapter.xhtml',
    spineIndex: 0,
    pageIndex: 4,
    pageCount: 10,
  });
  await vi.advanceTimersByTimeAsync(2_600);
  vi.useRealTimers();

  onBack = currentReaderProps()?.onBack as () => void;
  runtime.openedReaderProps = null;
  onBack();
  flushSync();

  // Cold restart while still offline: zero authenticated requests and latest offline progress restored.
  unmount(mounted!);
  mounted = null;
  mountLibrary();
  await vi.waitFor(() =>
    expect(
      container.querySelector<HTMLButtonElement>('[data-book-id="primary:1:10"] [data-book-open]'),
    ).not.toBeNull(),
  );
  expect(offlineAuthenticatedRequests).toEqual([]);
  expect(CapacitorHttp.request).not.toHaveBeenCalled();

  container
    .querySelector<HTMLButtonElement>('[data-book-id="primary:1:10"] [data-book-open]')
    ?.click();
  await vi.waitFor(() =>
    expect(currentReaderProps()).toMatchObject({
      initialCfi: 'epubcfi(/6/4!/4/7:0)',
      initialPercentage: 0.65,
    }),
  );
  onBack = currentReaderProps()?.onBack as () => void;
  runtime.openedReaderProps = null;
  onBack();
  flushSync();
  expect(offlineAuthenticatedRequests).toEqual([]);

  // Reconnect on unvalidated LAN Wi-Fi: flushes queued progress in exact order and preserves latest progress on reopen.
  currentStatus = { connected: false, connectionType: 'wifi' };
  for (const listener of runtime.networkListeners) {
    listener(currentStatus);
  }
  await vi.waitFor(() =>
    expect(uploadedSequence).toEqual([
      { chapterId: 10, pageNum: 65 },
      { chapterId: 11, pageNum: 40 },
    ]),
  );
  expect(runtime.syncQueue.size).toBe(0);
  expect(offlineAuthenticatedRequests).toEqual([]);

  for (const [bookId, expectedCfi, expectedPercentage] of [
    ['primary:1:10', 'epubcfi(/6/4!/4/7:0)', 0.65],
    ['primary:2:11', 'epubcfi(/6/4!/4/4:0)', 0.4],
  ] as const) {
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLButtonElement>(`[data-book-id="${bookId}"] [data-book-open]`),
      ).not.toBeNull(),
    );
    container
      .querySelector<HTMLButtonElement>(`[data-book-id="${bookId}"] [data-book-open]`)
      ?.click();
    await vi.waitFor(() =>
      expect(currentReaderProps()).toMatchObject({
        initialCfi: expectedCfi,
        initialPercentage: expectedPercentage,
      }),
    );
    onBack = currentReaderProps()?.onBack as () => void;
    runtime.openedReaderProps = null;
    onBack();
    flushSync();
  }
  expect(offlineAuthenticatedRequests).toEqual([]);
});
