// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core';
import type * as CapacitorCoreModule from '@capacitor/core';
import { Network } from '@capacitor/network';
import { flushSync, mount, onDestroy, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as ShelvesModule from '../database/shelves';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import type { ReaderLocation } from '../reader/session';
import type { ReaderSearchResult } from '../reader/search';
import {
  createLibraryFingerprint,
  parseServerIdentityBinding,
  PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
  serializeServerIdentityBinding,
  SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
} from '../kavita/connection';
import { createStartupNetworkHandoff } from '../kavita/reachability';
import {
  getBooks,
  getPendingSync,
  getPreferences,
  getReadingState,
  getSeriesSyncState,
  getSyncStatus,
  markBookCompleted,
  markDownloaded,
  markSyncConflictHold,
  removeDownload,
  reconcileBooks,
  saveLocalProgress,
  saveRemoteProgress,
  saveServer,
  setPreference,
  setPreferences,
  BROWSER_BOOKS_STORAGE_KEY,
  BROWSER_READING_STATE_STORAGE_KEY,
  type BookRecord,
  type SeriesFingerprint,
  type ServerConfig,
} from '../database/database';
import {
  saveCollectionShelves,
  saveReadingListShelves,
  saveServerLibraries,
  saveWantToReadShelf,
  writersOfBook,
} from '../database/shelves';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { cacheCover, downloadEpub, EpubTransferError } from '../downloads/native-download';
import {
  createIssue51MutatedDetail,
  issue51SeriesSummary,
} from '../kavita/fixtures/issue-51-catalog';
import { issue51VolumeDetail } from '../kavita/fixtures/issue-51-volume-detail';
import { mapSeriesToBooks } from '../kavita/mapper';
import { KavitaError } from '../kavita/redirects';
import type { KavitaSeries, KavitaSeriesDetail } from '../kavita/types';
import {
  NATIVE_NETWORK_SETTLE_DELAY_MS,
  getSettledNativeTransportGeneration,
  isNativeNetworkConnected,
  probeNativeNetworkStatus,
  resetNativeNetworkTracker,
} from '../native/network';

let saveLocalProgressInterceptor:
  | ((
      original: typeof DatabaseModule.saveLocalProgress,
      ...args: Parameters<typeof DatabaseModule.saveLocalProgress>
    ) => Promise<void>)
  | null = null;
let acknowledgeConflictBaselineInterceptor:
  | ((
      original: typeof DatabaseModule.acknowledgeConflictBaseline,
      ...args: Parameters<typeof DatabaseModule.acknowledgeConflictBaseline>
    ) => Promise<boolean>)
  | null = null;
const resolveDownloadedEpubChapterLabelMock = vi.fn<
  (file: unknown, spineIndex: number) => Promise<string | null>
>(async () => null);

const nativeRuntime = vi.hoisted(() => ({
  enabled: false,
  inDatabase: false,
  getSyncStatusGate: null as (() => Promise<void>) | null,
  acknowledgeConflictBaselineGate: null as (() => Promise<void>) | null,
  acceptRemoteProgressGate: null as (() => Promise<void>) | null,
  reconcileCalls: [] as Array<{ count: number; preserveMissing: boolean }>,
  getBooksCalls: 0,
  getServerShelvesCalls: 0,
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
  const wrappedSaveLocalProgress = wrap(actual.saveLocalProgress);
  wrapped.saveLocalProgress = (...args: Parameters<typeof DatabaseModule.saveLocalProgress>) =>
    saveLocalProgressInterceptor
      ? saveLocalProgressInterceptor(wrappedSaveLocalProgress, ...args)
      : wrappedSaveLocalProgress(...args);
  const wrappedAcknowledgeConflictBaseline = wrap(actual.acknowledgeConflictBaseline);
  wrapped.acknowledgeConflictBaseline = async (
    ...args: Parameters<typeof DatabaseModule.acknowledgeConflictBaseline>
  ) => {
    await nativeRuntime.acknowledgeConflictBaselineGate?.();
    return acknowledgeConflictBaselineInterceptor
      ? acknowledgeConflictBaselineInterceptor(wrappedAcknowledgeConflictBaseline, ...args)
      : wrappedAcknowledgeConflictBaseline(...args);
  };
  const wrappedReconcileBooks = wrap(actual.reconcileBooks);
  wrapped.reconcileBooks = (...args: Parameters<typeof DatabaseModule.reconcileBooks>) => {
    nativeRuntime.reconcileCalls.push({
      count: args[1].length,
      preserveMissing: args[2]?.preserveMissing === true,
    });
    return wrappedReconcileBooks(...args);
  };
  const wrappedGetBooks = wrap(actual.getBooks);
  wrapped.getBooks = (...args: Parameters<typeof DatabaseModule.getBooks>) => {
    nativeRuntime.getBooksCalls += 1;
    return wrappedGetBooks(...args);
  };
  wrapped.getSyncStatus = async (serverId: string) => {
    await nativeRuntime.getSyncStatusGate?.();
    return (wrapped.getSyncStatusBase as typeof actual.getSyncStatus)(serverId);
  };
  wrapped.getSyncStatusBase = wrap(actual.getSyncStatus);
  const wrappedAcceptRemoteProgress = wrap(actual.acceptRemoteProgress);
  wrapped.acceptRemoteProgress = async (
    ...args: Parameters<typeof actual.acceptRemoteProgress>
  ) => {
    await nativeRuntime.acceptRemoteProgressGate?.();
    return wrappedAcceptRemoteProgress(...args);
  };
  return wrapped;
});

vi.mock('../database/shelves', async (importOriginal) => {
  const actual = await importOriginal<typeof ShelvesModule>();
  return {
    ...actual,
    getServerShelves: (...args: Parameters<typeof ShelvesModule.getServerShelves>) => {
      nativeRuntime.getServerShelvesCalls += 1;
      return actual.getServerShelves(...args);
    },
  };
});

let useRealReader = false;
let latestMockReaderProps: {
  initialCfi: string | null;
  onBack: () => void;
  onRelocated: (location: ReaderLocation) => void;
  onRetryDownload?: (() => Promise<void>) | undefined;
} | null = null;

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

vi.mock('../downloads/epub-toc', () => ({
  resolveDownloadedEpubChapterLabel: (file: unknown, spineIndex: number) =>
    resolveDownloadedEpubChapterLabelMock(file, spineIndex),
}));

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

interface CapturedReaderProps {
  initialCfi?: string | null;
  onBack: () => void;
  onRelocated?: (location: {
    cfi: string;
    xpath: string | null;
    percentage: number;
    spineIndex: number;
  }) => void;
  onSyncLatest?: (manual: boolean) => Promise<{
    xpath: string | null;
    percentage: number | null;
    accept?: () => Promise<void>;
    stay?: () => Promise<void>;
    forceConfirm?: boolean;
  } | null>;
  initialRemoteAdoption?: {
    fallback: {
      cfi: string | null;
      xpath: string | null;
      percentage: number | null;
    };
    accept: (resolvedCfi?: string) => Promise<void>;
  } | null;
}

let latestReaderProps: CapturedReaderProps | null = null;

vi.mock('./Reader.svelte', async (importOriginal) => {
  const actual = await importOriginal<{
    default: (anchor: Comment, props: unknown) => unknown;
  }>();
  return {
    default: function MockReader(
      anchor: Comment,
      props: CapturedReaderProps & {
        initialCfi: string | null;
        onRelocated: (location: ReaderLocation) => void;
        onRetryDownload?: (() => Promise<void>) | undefined;
      },
    ) {
      if (useRealReader) {
        return actual.default(anchor, props);
      }
      const capturedMockProps = {
        initialCfi: props.initialCfi,
        onBack: props.onBack,
        onRelocated: (location: ReaderLocation) => props.onRelocated(location),
        onRetryDownload: props.onRetryDownload,
      };
      latestReaderProps = props;
      latestMockReaderProps = capturedMockProps;
      void props.initialRemoteAdoption?.accept();
      const marker = document.createElement('div');
      marker.dataset.mockReader = 'true';
      anchor.before(marker);
      onDestroy(() => {
        marker.remove();
        if (latestReaderProps === props) latestReaderProps = null;
        if (latestMockReaderProps === capturedMockProps) latestMockReaderProps = null;
      });
    },
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

let realReaderSessionHandlers: {
  onRelocated: Parameters<SessionModule.ReaderSession['open']>[5] | null;
  stepSearchOutcome: SessionModule.ReaderSearchStepOutcome | null;
  displayCfiLocation: ReaderLocation | null;
  searchResults: ReaderSearchResult[];
  locationsByCfi: Map<string, ReaderLocation>;
} = {
  onRelocated: null,
  stepSearchOutcome: null,
  displayCfiLocation: null,
  searchResults: [],
  locationsByCfi: new Map(),
};

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = vi.fn(async (...args: Parameters<SessionModule.ReaderSession['open']>) => {
        realReaderSessionHandlers.onRelocated = args[5];
        return false;
      });
      displayCfi = vi.fn(async (cfi: string, origin: 'jump' | 'return' | 'search' = 'jump') => {
        const landed =
          realReaderSessionHandlers.locationsByCfi.get(cfi) ??
          realReaderSessionHandlers.displayCfiLocation;
        if (landed) {
          realReaderSessionHandlers.onRelocated?.(landed, origin);
        }
        return true;
      });
      streamSearch = vi.fn(async () => {
        const results = [...realReaderSessionHandlers.searchResults];
        return {
          results,
          scannedChapters: 2,
          totalChapters: 2,
          truncated: false,
          limit: 1000,
          nextCursor: null,
        };
      });
      stepSearch = vi.fn(
        async () =>
          realReaderSessionHandlers.stepSearchOutcome ?? {
            match: null,
            wrapped: false,
            chapterMatchIndex: -1,
            chapterMatchCount: 0,
            scannedChapters: 0,
            totalChapters: 0,
          },
      );
      setSearchHighlight = vi.fn();
      flushPendingNavigation = vi.fn();
      displayServerLocation = vi.fn(async () => true);
      displayServerPercentage = vi.fn(async () => true);
      resize = vi.fn();
      tableOfContents = () => [
        { label: 'Chapter 1', href: 'ch1.xhtml', children: [] },
        { label: 'Chapter 2', href: 'ch2.xhtml', children: [] },
      ];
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
    server?: ServerConfig;
    apiKey?: string;
    onApiKeyChange?: (next: string) => void;
    onServerChange?: (server: ServerConfig, apiKey: string) => void;
    registerBackHandler?: (handler: () => boolean) => () => void;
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
      server: options.server ?? server,
      apiKey: options.apiKey ?? 'initial-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: vi.fn(),
      onModeChange: vi.fn(),
      onApiKeyChange: options.onApiKeyChange ?? vi.fn(),
      onServerDeleted: vi.fn(),
      onServerChange: options.onServerChange ?? vi.fn(),
      registerBackHandler: options.registerBackHandler,
    },
  });
  mountedInstances.push(instance);
  return { target, instance };
}

async function seedLegacySyncedProgress(
  pageNum: number,
  xpath: string,
  cfi: string,
): Promise<void> {
  await saveRemoteProgress(
    seededBook,
    {
      libraryId: seededBook.libraryId,
      seriesId: seededBook.seriesId,
      volumeId: seededBook.volumeId,
      chapterId: seededBook.chapterId,
      pageNum,
      bookScrollId: xpath,
      lastModifiedUtc: '2026-09-08T12:00:00Z',
    },
    null,
    cfi,
  );
  const browserState = JSON.parse(
    localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
  ) as {
    readingState: Record<string, Record<string, unknown>>;
  };
  delete browserState.readingState[seededBook.id]!.serverPageNum;
  delete browserState.readingState[seededBook.id]!.serverXpath;
  localStorage.setItem(BROWSER_READING_STATE_STORAGE_KEY, JSON.stringify(browserState));
}

function mockProgressApi(pageNum: number, xpath: string): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/Reader/progress') return new Response(null, { status: 204 });
    if (url.pathname === '/api/Reader/get-progress') {
      return jsonResponse({
        libraryId: seededBook.libraryId,
        seriesId: seededBook.seriesId,
        volumeId: seededBook.volumeId,
        chapterId: seededBook.chapterId,
        pageNum,
        bookScrollId: xpath,
        lastModifiedUtc: '2026-09-08T12:00:00Z',
      });
    }
    if (url.pathname === '/api/Library/libraries') {
      return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
    }
    if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(pageNum)]);
    if (url.pathname === '/api/Series/series-detail') {
      return jsonResponse(seriesDetailPayload(pageNum));
    }
    if (url.pathname.startsWith('/api/Image/')) {
      return new Response(new Blob(['cover']), { status: 200 });
    }
    return jsonResponse({});
  });
}

beforeEach(async () => {
  latestReaderProps = null;
  nativeRuntime.enabled = false;
  nativeRuntime.getSyncStatusGate = null;
  nativeRuntime.acknowledgeConflictBaselineGate = null;
  nativeRuntime.acceptRemoteProgressGate = null;
  networkConnected = true;
  useRealReader = false;
  realReaderSessionHandlers = {
    onRelocated: null,
    stepSearchOutcome: null,
    displayCfiLocation: null,
    searchResults: [],
    locationsByCfi: new Map(),
  };
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  resetNativeNetworkTracker();
  saveLocalProgressInterceptor = null;
  acknowledgeConflictBaselineInterceptor = null;
  resolveDownloadedEpubChapterLabelMock.mockReset();
  resolveDownloadedEpubChapterLabelMock.mockResolvedValue(null);
  latestMockReaderProps = null;
  networkListeners.clear();
  appStateListeners.clear();
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(CapacitorHttp.get).mockReset();
  vi.mocked(Network.getStatus).mockReset();
  vi.mocked(Network.getStatus).mockImplementation(async () => ({
    connected: networkConnected,
    connectionType: networkConnected ? 'wifi' : 'none',
  }));
  vi.mocked(Network.addListener).mockReset();
  vi.mocked(Network.addListener).mockImplementation(
    async (
      event: string,
      listener: (status: {
        connected: boolean;
        connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
      }) => void,
    ) => {
      if (event === 'networkStatusChange') {
        networkListeners.add(
          listener as (status: { connected: boolean; connectionType: string }) => void,
        );
      }
      return {
        remove: async () => {
          networkListeners.delete(
            listener as (status: { connected: boolean; connectionType: string }) => void,
          );
        },
      };
    },
  );
  verifyDownloadedEpubMock.mockClear();
  clearCoverCacheMock.mockClear();
  clearDownloadedBooksMock.mockClear();
  vi.mocked(downloadEpub).mockReset();
  vi.mocked(downloadEpub).mockImplementation(async () => ({
    relativePath: 'books/book-1.epub',
    nativeUri: 'file:///books/book-1.epub',
    webViewUrl: 'blob:books/book-1.epub',
    size: 1024,
  }));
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
  clearDiagnostics();
  nativeRuntime.getSyncStatusGate = null;
  nativeRuntime.acknowledgeConflictBaselineGate = null;
  nativeRuntime.acceptRemoteProgressGate = null;
  nativeRuntime.enabled = false;
  nativeRuntime.inDatabase = false;
  resetNativeNetworkTracker();
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Library concurrent progress uploads and catalog refreshes', () => {
  it('does not start another refresh for a connected event while already online', async () => {
    let seriesRequests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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

  it('awaits active syncWork in updateApiKey before switching keys, then reconciles the catalog before uploading while preserving notice', async () => {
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

    // The new key activates while queued progress waits for the catalog.
    await waitForCondition(() => onApiKeyChange.mock.calls.length === 1);
    expect(onApiKeyChange).toHaveBeenCalledWith('valid-replacement-key');
    expect(target.textContent).toContain('API key updated.');
    expect((await getPendingSync(server.id)).length).toBe(1);
    stalledNewKeyCatalogDetail.resolve();
    await newKeyUploadCompleted.promise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(
      observedCalls.some(
        (call) => call.path === '/api/Reader/progress' && call.apiKey === 'valid-replacement-key',
      ),
    ).toBe(true);

    // Ensure refresh preserves the newer API key status notice.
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(0)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/chapter-cover') {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
    let seriesListCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesListCalls += 1;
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

    // Automatic reconnect refresh on unchanged catalog calls getSeriesDetail zero times
    fetchedSeriesIds.length = 0;
    seriesListCalls = 0;
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    for (const listener of [...networkListeners]) {
      listener({ connected: false, connectionType: 'none' });
    }
    window.dispatchEvent(new Event('offline'));
    flushSync();

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    for (const listener of [...networkListeners]) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    flushSync();
    await waitForCondition(() => seriesListCalls >= 1);
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });
    expect(fetchedSeriesIds).toEqual([]);

    // Mutate pages (series 2), pagesRead (series 3), latestReadDate (series 4), and lastChapterAddedUtc (series 5); keep series 1 unchanged
    currentRemoteSeries = [
      { ...initialSeries[0]! },
      { ...initialSeries[1]!, pages: 140 },
      { ...initialSeries[2]!, pagesRead: 25 },
      { ...initialSeries[3]!, latestReadDate: '2026-03-10T00:00:00Z' },
      { ...initialSeries[4]!, lastChapterAddedUtc: '2026-03-12T00:00:00Z' },
    ];

    seriesListCalls = 0;
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    for (const listener of [...networkListeners]) {
      listener({ connected: false, connectionType: 'none' });
    }
    window.dispatchEvent(new Event('offline'));
    flushSync();

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    for (const listener of [...networkListeners]) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    flushSync();
    await waitForCondition(() => fetchedSeriesIds.length === 4);
    await waitForCondition(() => Boolean(target.textContent?.includes('Delta Series 2 (140p)')));

    expect(fetchedSeriesIds.sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
    const updatedBooks = await getBooks(server.id);
    expect(updatedBooks.find((b) => b.seriesId === 2)?.pages).toBe(140);
    expect(updatedBooks.find((b) => b.seriesId === 3)?.pagesRead).toBe(25);

    // Explicit manual "Refresh library" bypasses delta cache and revalidates all 5 series
    fetchedSeriesIds.length = 0;
    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => fetchedSeriesIds.length === 5);
    expect(fetchedSeriesIds.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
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
    await waitForCondition(() => Boolean(target.textContent?.includes('10 of 10 books')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const booksAfterRecovery = await getBooks(server.id);
    expect(booksAfterRecovery).toHaveLength(10);
    expect(booksAfterRecovery.some((b) => b.title === 'Batch Book 10')).toBe(true);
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
      pageNum: 128,
      bookScrollId: null,
    });
    const finalBooks = await getBooks(server.id);
    expect(finalBooks.map((b) => b.id).sort()).toEqual([
      `${server.id}:1:10`,
      `${server.id}:43:102`,
    ]);
    expect(finalBooks.find((b) => b.id === `${server.id}:43:102`)).toMatchObject({
      downloadPath: 'epubs/hyperion-v1.epub',
      downloadOutdated: true,
      pagesRead: 128,
    });
  });

  it('adopts a same-XPath Kavita page move for a legacy row without a stored baseline', async () => {
    const xpath = '//body/DocFragment[2]/body/section[1]';
    const cfi = 'epubcfi(/6/6!/4/2/4:0)';
    await seedLegacySyncedProgress(20, xpath, cfi);
    mockProgressApi(40, xpath);

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi,
      serverPageNum: null,
      serverXpath: null,
      pendingSync: false,
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(async () => {
      const state = await getReadingState(seededBook.id);
      return state?.serverPageNum === 40 && state.cfi === '';
    });
    await waitForCondition(() => latestMockReaderProps !== null);
    expect(latestMockReaderProps).not.toBeNull();
    expect(await getReadingState(seededBook.id)).toMatchObject({
      xpath,
      percentage: 0.4,
      serverPageNum: 40,
      serverXpath: xpath,
      pendingSync: false,
    });
  });

  it('bootstraps the verified legacy baseline and retains the exact local CFI', async () => {
    const xpath = '//body/DocFragment[2]/body/section[1]';
    const cfi = 'epubcfi(/6/6!/4/2/4:0)';
    await seedLegacySyncedProgress(20, xpath, cfi);
    mockProgressApi(20, xpath);

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(
      async () => (await getReadingState(seededBook.id))?.serverPageNum === 20,
    );
    await waitForCondition(() => latestMockReaderProps !== null);
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi,
      xpath,
      serverPageNum: 20,
      serverXpath: xpath,
      pendingSync: false,
    });
  });

  it('keeps the latest reading progress when retrying a reader download', async () => {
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') return jsonResponse(seriesDetailPayload(0));
      if (
        url.pathname === '/api/Image/chapter-cover' ||
        url.pathname === '/api/Image/volume-cover' ||
        url.pathname === '/api/Image/series-cover'
      ) {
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
    await waitForCondition(async () => (await getBooks(server.id))[0]?.pagesRead === 64);
    expect(latestMockReaderProps?.onRetryDownload).toBeDefined();

    await latestMockReaderProps!.onRetryDownload!();

    await expect(getBooks(server.id)).resolves.toMatchObject([
      expect.objectContaining({ id: seededBook.id, pagesRead: 64 }),
    ]);
  });

  it('recomputes visible catalog progress from reader updates after close', async () => {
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
    await waitForCondition(async () => (await getBooks(server.id))[0]?.pagesRead === 44);
    latestMockReaderProps!.onBack();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    expect(target.textContent).toContain('Continue reading');
    expect(target.textContent).toContain('45%');
    expect(
      target.querySelector('article [role="progressbar"]')?.getAttribute('aria-valuenow'),
    ).toBe('45');
  });

  it('uploads promptly after settling a move into another EPUB chapter', async () => {
    const uploads: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const { pageNum } = JSON.parse(String(init?.body)) as { pageNum: number };
        uploads.push(pageNum);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem()]);
      if (url.pathname === '/api/Series/series-detail') return jsonResponse(seriesDetailPayload());
      return jsonResponse({});
    });
    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(latestMockReaderProps));

    const firstLocation = {
      cfi: 'epubcfi(/6/4!/4/2)',
      xpath: '//body/DocFragment[2]/body/p[1]',
      href: 'chapter2.xhtml',
      percentage: 0.1,
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 4,
    };
    latestMockReaderProps!.onRelocated(firstLocation);
    await waitForCondition(
      async () => (await getReadingState(seededBook.id))?.cfi === firstLocation.cfi,
    );
    expect(uploads).toEqual([]);

    latestMockReaderProps!.onRelocated({
      ...firstLocation,
      cfi: 'epubcfi(/6/6!/4/2)',
      xpath: '//body/DocFragment[3]/body/p[1]',
      href: 'chapter3.xhtml',
      percentage: 0.15,
      spineIndex: 2,
    });
    await waitForCondition(() => uploads.length > 0);
    expect(uploads).toEqual([2]);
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

    await waitForCondition(() => Boolean(target.querySelector('[role="alertdialog"]')));
    const resetConfirmButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Reset local data');
    expect(resetConfirmButton).toBeDefined();
    resetConfirmButton!.click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((button) => button.textContent?.trim() === 'Reset local data')!
      .click();
    flushSync();

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, rotatedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.baseUrl).toBe('https://replacement.example');
    expect(rotatedServer.id).not.toBe(server.id);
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

    await waitForCondition(() => Boolean(target.querySelector('[role="alertdialog"]')));
    expect(onServerChange).not.toHaveBeenCalled();
    expect((await getPendingSync(server.id)).length).toBe(1);

    const resetBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Reset local data');
    expect(resetBtn).toBeDefined();
    resetBtn!.click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    flushSync();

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

  it('reconciles the catalog before uploading on verified same-origin subpath updates and confirms reset when account differs', async () => {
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
      if (url.pathname === '/kavita/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (url.pathname === '/other/api/Account/refresh-account') {
        return jsonResponse({ id: 2, username: 'other-user' });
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

    // 1. Same-origin subpath migration for the SAME verified Kavita account:
    // queued progress waits for series detail while preserving server.id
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
    expect((onServerChange.mock.calls[0]?.[0] as ServerConfig).id).toBe(server.id);
    expect(progressPaths).toEqual([]);
    detailGate.resolve();
    await waitForCondition(() => progressPaths.includes('/kavita/api/Reader/progress'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    await new Promise((resolve) => setTimeout(resolve, 25));

    // 2. Queue new local progress, then change subpath on the same origin to a DIFFERENT Kavita account:
    // confirmation dialog gates destructive reset and never uploads old-server progress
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

    await waitForCondition(() => Boolean(target.querySelector('[role="alertdialog"]')));
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Reset local library for this account?',
    );
    expect((await getPendingSync(server.id)).length).toBe(1);

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    flushSync();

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

    await waitForCondition(() => Boolean(target.querySelector('[role="alertdialog"]')));
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Reset local library for this account?',
    );
    expect(onServerChange).not.toHaveBeenCalled();
    expect(clearDownloadedBooksMock).not.toHaveBeenCalled();

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    flushSync();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    flushSync();

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [rotatedServer, nextKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.id).not.toBe(server.id);
    expect(rotatedServer.baseUrl).toBe(server.baseUrl);
    expect(nextKey).toBe('bob-replacement-key');

    await waitForCondition(async () => (await getBooks(rotatedServer.id)).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Even though Bob's account sees the exact same catalog at the exact same address,
    // Alice's queued progress, reading state, and downloads were isolated and cleaned up after confirmation.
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

  it('preserves the namespace and reconciles catalog edits before uploading when the bound account matches', async () => {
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
    const callOrder: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        initialAttempted = true;
        return jsonResponse({}, 401);
      }
      if (url.pathname === '/overlap/api/Reader/progress') {
        callOrder.push('progress');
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
        callOrder.push('series-v2');
        // secondBook was removed on Kavita while seededBook remains
        return jsonResponse([seriesListItem(55)]);
      }
      if (url.pathname === '/overlap/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(55));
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

    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [updatedServer] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(updatedServer.id).toBe(server.id);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => callOrder.includes('series-v2'));
    expect(callOrder.indexOf('progress')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('progress')).toBeGreaterThan(callOrder.indexOf('series-v2'));

    const remainingBooks = await getBooks(server.id);
    const preservedDownloaded = remainingBooks.find((item) => item.id === seededBook.id);
    expect(preservedDownloaded?.downloadPath).toBe('books/book-1.epub');
    expect(clearDownloadedBooksMock).not.toHaveBeenCalled();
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
        if (url.pathname === '/api/Library/libraries') {
          return {
            data: [{ id: 1, name: 'Books', type: 2 }],
            status: 200,
            headers: {},
            url: options.url,
          };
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
        if (url.pathname === '/api/Library/libraries') {
          return {
            data: [{ id: 1, name: 'Books', type: 2 }],
            status: 200,
            headers: {},
            url: options.url,
          };
        }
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
        if (url.pathname === '/api/Library/libraries') {
          return {
            data: [{ id: 1, name: 'Books', type: 2 }],
            status: 200,
            headers: {},
            url: options.url,
          };
        }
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

    // 1. svc data disable fires an untyped loss hint + cellular event while Wi-Fi is still momentarily reported by getStatus()
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: false } as unknown as { connected: boolean; connectionType: string });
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

  it('coalesces cold-start native connectivity checks into a single Network.getStatus seed', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.25, 1);

    const statusGate = deferred<{ connected: boolean; connectionType: 'wifi' }>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => statusGate.promise);

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(25)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(25) };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const mountPromise = mountLibrary();
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length === 1);
    const concurrentCheckA = isNativeNetworkConnected();
    const concurrentCheckB = isNativeNetworkConnected();

    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    statusGate.resolve({ connected: true, connectionType: 'wifi' });
    await expect(Promise.all([concurrentCheckA, concurrentCheckB])).resolves.toEqual([true, true]);

    const { target } = await mountPromise;
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    expect(Network.getStatus).toHaveBeenCalledTimes(1);
  });

  it('performs zero warm Network.getStatus calls across native detail batches, redirects, refreshes, and open probes', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.4, 1);

    const tenSeries = Array.from({ length: 10 }, (_, index) => ({
      id: index + 1,
      libraryId: 1,
      name: index === 0 ? seededBook.title : `Volume ${index + 1}`,
      format: 3,
      pages: 100,
      pagesRead: index === 0 ? 40 : 0,
    }));

    let seriesPageCalls = 0;
    let progressProbeCalls = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          seriesPageCalls += 1;
          return {
            status: 307,
            headers: { Location: `/api/Series/v2/?${url.searchParams.toString()}` },
            url: options.url,
            data: '',
          };
        }
        if (url.pathname === '/api/Series/v2/') {
          return { status: 200, headers: {}, url: options.url, data: tenSeries };
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          if (seriesId === 9) {
            return {
              status: 302,
              headers: { Location: `/api/Series/series-detail/?seriesId=${seriesId}` },
              url: options.url,
              data: '',
            };
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  id: seriesId,
                  chapters: [
                    {
                      id: seriesId === 1 ? 10 : 100 + seriesId,
                      volumeId: seriesId,
                      title: seriesId === 1 ? seededBook.title : `Volume ${seriesId}`,
                      titleName: seriesId === 1 ? seededBook.title : `Volume ${seriesId}`,
                      pages: 100,
                      pagesRead: seriesId === 1 ? 40 : 0,
                      format: 3,
                      files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (url.pathname === '/api/Series/series-detail/') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              volumes: [
                {
                  id: seriesId,
                  chapters: [
                    {
                      id: 100 + seriesId,
                      volumeId: seriesId,
                      title: `Volume ${seriesId}`,
                      titleName: `Volume ${seriesId}`,
                      pages: 100,
                      pagesRead: 0,
                      format: 3,
                      files: [{ id: seriesId, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          progressProbeCalls += 1;
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 40,
              bookScrollId: '//body/p[4]',
              lastModifiedUtc: '2026-09-08T00:00:00.000Z',
            },
          };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(async () => (await getBooks(server.id)).length === 10);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(seriesPageCalls).toBe(1);
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // Trigger a warm manual catalog refresh across both 8-item and 2-item batches plus redirects.
    const refreshButton = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
    expect(refreshButton).not.toBeNull();
    refreshButton!.click();
    flushSync();
    await waitForCondition(() => seriesPageCalls === 2);
    await waitForCondition(() => !refreshButton!.disabled);

    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // Open the downloaded book to run checkOpenProgress (networkAvailable + getProgress).
    const openGate = deferred<{ relativePath: string; webViewUrl: string }>();
    verifyDownloadedEpubMock.mockImplementationOnce(() => openGate.promise);
    const openButton = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${seededBook.id}"] [data-book-open]`,
    );
    expect(openButton).not.toBeNull();
    openButton!.click();
    flushSync();
    await waitForCondition(() => progressProbeCalls === 1);

    expect(Network.getStatus).toHaveBeenCalledTimes(1);
  });

  it('blocks native requests on networkStatusChange disconnects and guards pending cold seeds without warm getStatus calls', async () => {
    nativeRuntime.enabled = true;
    const statusGate = deferred<{ connected: boolean; connectionType: 'wifi' }>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => statusGate.promise);

    const stalledSeriesGate = deferred<void>();
    let nativeHttpCalls = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        nativeHttpCalls += 1;
        const url = new URL(options.url);
        if (url.pathname === '/api/Library/libraries') {
          await stalledSeriesGate.promise;
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          await stalledSeriesGate.promise;
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
        }
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const mountPromise = mountLibrary();
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length === 1);

    // Disconnect arrives while initial Network.getStatus seed is still pending: synchronously commits offline state.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    statusGate.resolve({ connected: true, connectionType: 'wifi' });

    const { target } = await mountPromise;
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('No network connection. Showing your saved library.')),
    );
    expect(nativeHttpCalls).toBe(0);
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // Reconnect via event confirms live connectivity once and starts catalog refresh with 0 warm getStatus calls.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await waitForCondition(() => nativeHttpCalls === 1);
    expect(Network.getStatus).toHaveBeenCalledTimes(2);

    // Disconnect again synchronously aborts refresh and blocks queued background syncs from touching CapacitorHttp.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/9)', '//body/p[9]', 0.6, 1);
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(nativeHttpCalls).toBe(1);
    expect(Network.getStatus).toHaveBeenCalledTimes(2);
    expect((await getPendingSync(server.id)).length).toBe(1);
  });

  it('supports unvalidated LAN Wi-Fi with zero warm getStatus calls, confirms untyped loss hints, and recovers after connectionType none via 300ms recheck', async () => {
    nativeRuntime.enabled = true;
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/3)', '//body/p[3]', 0.3, 1);

    // Android reports connected: false, connectionType: 'wifi' on LAN-only Wi-Fi without internet validation.
    vi.mocked(Network.getStatus).mockImplementation(async () => ({
      connected: false,
      connectionType: 'wifi',
    }));

    const holdDetail = deferred<void>();
    let detailCalls = 0;
    let progressUploads = 0;
    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Reader/progress') {
          progressUploads += 1;
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(30)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          detailCalls += 1;
          await holdDetail.promise;
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(30) };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => detailCalls === 1 && progressUploads === 1);
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    // 1) Untyped loss hint ({ connected: false }) confirms live LAN Wi-Fi immediately without aborting holdDetail.
    for (const listener of networkListeners) {
      listener({ connected: false } as unknown as { connected: boolean; connectionType: string });
    }
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length === 2);
    expect(target.textContent).not.toContain('No network connection.');

    holdDetail.resolve();
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 2) Spurious Android onLost(cellular) ({ connected: false, connectionType: 'none' }) gates offline immediately
    // and then recovers automatically via the 300ms settle recheck when LAN Wi-Fi remains active.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/5)', '//body/p[5]', 0.5, 1);
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();
    expect(target.textContent).toContain('No network connection. Showing your saved library.');

    await waitForCondition(() => progressUploads === 2);
    await waitForCondition(() => detailCalls === 2);
    await waitForCondition(
      () =>
        !target.querySelector('[role="status"]')?.textContent?.includes('No network connection.'),
    );
    expect(Network.getStatus).toHaveBeenCalledTimes(3);

    // 3) Window 'offline' racing an in-flight disconnect probe does not drop the 'none' snapshot,
    // and window 'online' probes live Network.getStatus before reconnecting on unvalidated LAN Wi-Fi.
    const disconnectProbe = deferred<{ connected: boolean; connectionType: 'none' }>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => disconnectProbe.promise);
    const pendingProbe = probeNativeNetworkStatus({ suspectDisconnect: true });

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    disconnectProbe.resolve({ connected: false, connectionType: 'none' });
    await expect(pendingProbe).resolves.toEqual({
      connected: false,
      connectionType: 'none',
      active: false,
    });

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/7)', '//body/p[7]', 0.7, 1);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
    await waitForCondition(() => progressUploads === 3);
    expect((await getPendingSync(server.id)).length).toBe(0);
  });

  it.each(['in-order', 'out-of-order'] as const)(
    'schedules one reconnect refresh across overlapping Wi-Fi-to-cellular handover probes (%s) and rejects pre-disconnect probes',
    async (resolutionOrder) => {
      nativeRuntime.enabled = true;
      vi.mocked(Network.getStatus).mockImplementation(async () => ({
        connected: false,
        connectionType: 'wifi',
      }));

      let failWire = true;
      let seriesCalls = 0;
      vi.mocked(CapacitorHttp.request).mockImplementation(
        async (options: HttpOptions): Promise<HttpResponse> => {
          const url = new URL(options.url);
          if (url.pathname === '/api/Library/libraries') {
            return {
              status: 200,
              headers: {},
              url: options.url,
              data: [{ id: 1, name: 'Books', type: 2 }],
            };
          }
          if (url.pathname === '/api/Series/v2') {
            seriesCalls += 1;
            if (failWire) throw new Error('Wi-Fi route unreachable');
            return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
          }
          if (url.pathname === '/api/Series/series-detail') {
            return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
          }
          return { status: 200, headers: {}, url: options.url, data: {} };
        },
      );

      const { target } = await mountLibrary();
      await waitForCondition(() => seriesCalls === 1);
      await waitForCondition(() =>
        Boolean(target.textContent?.includes('Kavita could not be reached.')),
      );

      // Kavita is now marked unreachable on dead/unvalidated Wi-Fi; trigger two overlapping handover events.
      failWire = false;
      const probeWifi = deferred<{ connected: boolean; connectionType: 'wifi' }>();
      const probeCellular = deferred<{ connected: boolean; connectionType: 'cellular' }>();
      vi.mocked(Network.getStatus)
        .mockImplementationOnce(() => probeWifi.promise)
        .mockImplementationOnce(() => probeCellular.promise);

      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'wifi' });
        listener({ connected: true, connectionType: 'cellular' });
      }

      if (resolutionOrder === 'in-order') {
        probeWifi.resolve({ connected: false, connectionType: 'wifi' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(seriesCalls).toBe(1);
        probeCellular.resolve({ connected: true, connectionType: 'cellular' });
      } else {
        probeCellular.resolve({ connected: true, connectionType: 'cellular' });
        await waitForCondition(() => seriesCalls === 2);
        probeWifi.resolve({ connected: false, connectionType: 'wifi' });
      }

      await waitForCondition(() => seriesCalls === 2);
      await waitForCondition(
        () =>
          !target
            .querySelector('[role="status"]')
            ?.textContent?.includes('Kavita could not be reached.'),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(seriesCalls).toBe(2);

      // Start a stale before-disconnect probe across a full disconnect + reconnect cycle and verify it is rejected afterward.
      const stalePreDisconnect = deferred<{ connected: boolean; connectionType: 'wifi' }>();
      vi.mocked(Network.getStatus)
        .mockImplementationOnce(() => stalePreDisconnect.promise)
        .mockResolvedValueOnce({ connected: true, connectionType: 'cellular' });

      const stalePromise = probeNativeNetworkStatus();
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }
      await waitForCondition(() =>
        Boolean(
          target
            .querySelector('[role="status"]')
            ?.textContent?.includes('No network connection. Showing your saved library.'),
        ),
      );
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'cellular' });
      }
      await waitForCondition(() => seriesCalls === 3);

      stalePreDisconnect.resolve({ connected: false, connectionType: 'wifi' });
      await expect(stalePromise).resolves.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seriesCalls).toBe(3);
    },
  );

  it('bounds manual reader sync to disconnect generation, skips markSyncFailure on stopped flushes, and preserves kavitaUnreachable on empty flushes', async () => {
    nativeRuntime.enabled = true;
    const secondBook: BookRecord = {
      ...seededBook,
      id: 'server-1:2:11',
      seriesId: 2,
      volumeId: 2,
      chapterId: 11,
      title: 'Worlds of Exile and Illusion',
      downloadPath: 'books/book-2.epub',
    };
    await reconcileBooks(server.id, [seededBook, secondBook]);

    let failSeries = false;
    let holdFirstUpload = false;
    const firstUploadStarted = deferred<void>();
    const releaseFirstUpload = deferred<void>();
    let uploadedChapterIds: number[] = [];

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          if (failSeries) throw new Error('Server unreachable');
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [
              seriesListItem(0),
              { id: 2, libraryId: 1, name: secondBook.title, format: 3, pages: 100, pagesRead: 0 },
            ],
          };
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          return {
            status: 200,
            headers: {},
            url: options.url,
            data:
              seriesId === 1
                ? seriesDetailPayload(0)
                : {
                    volumes: [
                      {
                        id: 2,
                        chapters: [
                          {
                            id: 11,
                            volumeId: 2,
                            title: secondBook.title,
                            titleName: secondBook.title,
                            pages: 100,
                            pagesRead: 0,
                            format: 3,
                            files: [{ id: 2, format: 3, extension: '.epub', bytes: 2048 }],
                          },
                        ],
                      },
                    ],
                  },
          };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '2026-09-01T00:00:00.000Z',
            },
          };
        }
        if (url.pathname === '/api/Reader/progress') {
          const bodyData = options.data as { chapterId?: number } | undefined;
          const chapterId = Number(bodyData?.chapterId ?? 0);
          if (holdFirstUpload) {
            holdFirstUpload = false;
            firstUploadStarted.resolve();
            await releaseFirstUpload.promise;
          }
          uploadedChapterIds.push(chapterId);
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1) Success-only reachability: fail a manual refresh so kavitaUnreachable = true, then trigger
    // an empty background sync (0 uploads) and verify the unreachable banner stays intact.
    failSeries = true;
    const refreshButton = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
    expect(refreshButton).not.toBeNull();
    refreshButton!.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita could not be reached.')),
    );
    for (const listener of appStateListeners) listener({ isActive: false });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(target.textContent).toContain('Kavita could not be reached.');

    // Recover reachability via open-book progress probe and mount Reader.
    failSeries = false;
    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    flushSync();
    await waitForCondition(() => latestReaderProps?.onSyncLatest !== undefined);
    expect(target.textContent).not.toContain('Kavita could not be reached.');

    // 2) Queue two local progress updates, start manual reader sync, hold item 1 across disconnect + reconnect.
    uploadedChapterIds = [];
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.4, 1);
    await saveLocalProgress(secondBook, 'epubcfi(/6/6!/4/6)', '//body/p[6]', 0.6, 1);
    holdFirstUpload = true;

    const manualSyncPromise = latestReaderProps!.onSyncLatest!(true);
    await firstUploadStarted.promise;

    // Disconnect while item 1 is mid-flight -> item 2 must NOT be marked failed.
    networkConnected = false;
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length >= 2);

    // Reconnect while item 1 is STILL settling -> cellular settles after 300ms and records pendingReconnectSync instead of riding generation 0.
    networkConnected = true;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await waitForCondition(() => getSettledNativeTransportGeneration() !== null, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 15));

    const pendingBeforeRelease = await getPendingSync(server.id);
    expect(pendingBeforeRelease).toHaveLength(2);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 2,
      failedCount: 0,
      lastError: null,
    });

    // Release item 1 -> manual sync from generation 0 rejects cleanly, and generation 1 flushes item 2!
    releaseFirstUpload.resolve();
    await expect(manualSyncPromise).rejects.toThrow(
      'Reading progress is saved here and still waiting to upload.',
    );
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
    });
    expect(uploadedChapterIds).toEqual([10, 11]);
  });

  it('requires one settled transport generation across window events, background sync, manual probes, and redirect hops during positive-then-disconnect blips', async () => {
    nativeRuntime.enabled = true;
    networkConnected = true;
    await reconcileBooks(server.id, [seededBook]);

    const seenPaths: string[] = [];
    let redirectNextUpload = true;

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        seenPaths.push(url.pathname);
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '2026-09-01T00:00:00.000Z',
            },
          };
        }
        if (url.pathname === '/api/Reader/progress') {
          if (redirectNextUpload) {
            redirectNextUpload = false;
            // Drop transport mid-redirect while Network.getStatus() is still transiently positive.
            for (const listener of networkListeners) {
              listener({ connected: false } as never);
            }
            return {
              status: 307,
              headers: { Location: '/api/Reader/progress?redirected=1' },
              url: options.url,
              data: '',
            };
          }
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]')!;
    openButton.click();
    flushSync();
    await waitForCondition(() => latestReaderProps?.onSyncLatest !== undefined);

    // 1) Start an upload on settled generation 1 whose 307 hop triggers an untyped disconnect hint
    // while Network.getStatus() still transiently reports connected Wi-Fi.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.25, 0);
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });
    seenPaths.length = 0;

    await expect(latestReaderProps!.onSyncLatest!(true)).rejects.toThrow(
      'Reading progress is saved here and still waiting to upload.',
    );
    // Hop 1 ran, hop 2 was blocked before sending an authenticated follow-up request, and attempt_count stayed 0.
    expect(seenPaths).toEqual(['/api/Reader/progress']);
    expect(await getPendingSync(server.id)).toHaveLength(1);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });

    // 2) Before the 300ms settle window finishes, fire transient positive reconnect signals across
    // networkStatusChange, window 'online', appStateChange background sync, and manual reader sync,
    // while Network.getStatus() STILL returns connected: true.
    seenPaths.length = 0;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    for (const listener of appStateListeners) {
      listener({ isActive: false });
    }
    await expect(probeNativeNetworkStatus()).resolves.toBeNull();
    await expect(latestReaderProps!.onSyncLatest!(true)).rejects.toThrow(
      'Kavita is unavailable. Your reading position is saved here.',
    );
    expect(seenPaths).toEqual([]);

    // Now the subsequent disconnect settles before the 300ms handoff window completes.
    networkConnected = false;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'none',
    });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await new Promise((resolve) => setTimeout(resolve, NATIVE_NETWORK_SETTLE_DELAY_MS + 40));
    expect(seenPaths).toEqual([]);
    expect(await getPendingSync(server.id)).toHaveLength(1);
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });

    // 3) Cellular handoff arriving while a disconnect check is still pending sends zero requests
    // before the 300ms settle check completes, then automatically uploads + refreshes once settled.
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    networkConnected = true;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seenPaths).toEqual([]);

    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0, 2_000);
    expect(seenPaths).toContain('/api/Reader/progress');
    expect(await getSyncStatus(server.id)).toMatchObject({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
    });
  });

  it('reconciles reachability transitions across active transport handoffs, sticky auth/invalid-response banners, server outage recovery, and open progress probe failures', async () => {
    nativeRuntime.enabled = true;
    networkConnected = true;
    await reconcileBooks(server.id, [seededBook]);
    await setPreference('syncFurthest', 'true');

    let seriesMode: 'ok' | 'auth' | 'invalid' | 'server' = 'ok';
    let getProgressMode: 'ok' | 'fail' = 'ok';
    const seenPaths: string[] = [];

    vi.mocked(CapacitorHttp.request).mockImplementation(
      async (options: HttpOptions): Promise<HttpResponse> => {
        const url = new URL(options.url);
        seenPaths.push(url.pathname);
        if (url.pathname === '/api/Library/libraries') {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.pathname === '/api/Series/v2') {
          if (seriesMode === 'auth') {
            return { status: 401, headers: {}, url: options.url, data: '' };
          }
          if (seriesMode === 'invalid') {
            return { status: 200, headers: {}, url: options.url, data: { unexpected: true } };
          }
          if (seriesMode === 'server') {
            return { status: 500, headers: {}, url: options.url, data: '' };
          }
          return { status: 200, headers: {}, url: options.url, data: [seriesListItem(0)] };
        }
        if (url.pathname === '/api/Series/series-detail') {
          return { status: 200, headers: {}, url: options.url, data: seriesDetailPayload(0) };
        }
        if (url.pathname === '/api/Reader/get-progress') {
          if (getProgressMode === 'fail') {
            return { status: 500, headers: {}, url: options.url, data: '' };
          }
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: {
              libraryId: 1,
              seriesId: 1,
              volumeId: 1,
              chapterId: 10,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '2026-09-01T00:00:00.000Z',
            },
          };
        }
        if (url.pathname === '/api/Reader/progress') {
          return { status: 204, headers: {}, url: options.url, data: '' };
        }
        return { status: 200, headers: {}, url: options.url, data: {} };
      },
    );

    vi.mocked(cacheCover).mockRejectedValue(new Error('cover unavailable'));
    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1) Active-to-active Wi-Fi -> cellular handoff flushes queued progress without starting a catalog refresh.
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.3, 0);
    seenPaths.length = 0;
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'cellular',
    });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0, 2_000);
    expect(seenPaths).toEqual(['/api/Reader/progress']);

    // 2) Sticky authentication banner survives a successful open getProgress probe (markKavitaReachable).
    const refreshButton = () =>
      target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!;
    seriesMode = 'auth';
    refreshButton().click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita rejected the saved auth key.')),
    );

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    latestReaderProps!.onBack();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(target.textContent).toContain('Kavita rejected the saved auth key.');

    // 3) Sticky invalid-response banner also survives markKavitaReachable on open.
    seriesMode = 'invalid';
    refreshButton().click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita returned an unexpected catalog response.')),
    );
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    latestReaderProps!.onBack();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(target.textContent).toContain('Kavita returned an unexpected catalog response.');

    // 4) Server 500 outage banner clears and reloads missing covers when Kavita I/O succeeds.
    vi.mocked(cacheCover).mockRejectedValue(new Error('cover unavailable'));
    seriesMode = 'server';
    refreshButton().click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Kavita returned HTTP 500 while refreshing.')),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    vi.mocked(cacheCover).mockImplementation(async () => 'cover');
    const coverCallsBeforeRecovery = vi.mocked(cacheCover).mock.calls.length;
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    latestReaderProps!.onBack();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(target.textContent).not.toContain('Kavita returned HTTP 500 while refreshing.');
    await waitForCondition(
      () => vi.mocked(cacheCover).mock.calls.length > coverCallsBeforeRecovery,
    );

    // 5) With syncFurthest enabled and local progress ahead of server, failing getProgress opens local
    // progress WITHOUT firing an unconfirmed pendingAutoSync upload.
    expect(await getPendingSync(server.id)).toHaveLength(0);
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/30)', '//body/p[30]', 0.75, 0);
    getProgressMode = 'fail';
    seenPaths.length = 0;

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(
      () => !target.querySelector('[data-book-open]') && latestReaderProps !== null,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(seenPaths.length).toBeGreaterThan(0);
    expect(seenPaths.every((path) => path === '/api/Reader/get-progress')).toBe(true);
    expect(await getPendingSync(server.id)).toHaveLength(1);
  });

  it('normalizes zoneless conflict timestamps and hides sentinel dates in the conflict dialog', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      let remotePageNum = 62;
      let remoteScrollId = '//body/p[62]';
      let remoteTimestamp = '2026-09-08T14:30:00.1234567';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Reader/get-progress') {
          return jsonResponse({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: remotePageNum,
            bookScrollId: remoteScrollId,
            lastModifiedUtc: remoteTimestamp,
          });
        }
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
      expect(dialog?.textContent).toContain(`62% (Section 63 of 100) · ${expectedFormatted}`);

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

      // Reopen with a diverged remote locator and 0001-01-01 sentinel timestamp: separator and date must be hidden.
      remotePageNum = 64;
      remoteScrollId = '//body/p[64]';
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
      expect(kavitaDetail).toBe('64% (Section 65 of 100)');
      expect(kavitaDetail).not.toContain('·');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('confirms a move from HTTP LAN to HTTPS Tailscale while preserving primary server id, downloaded EPUBs, notes, bookmarks, and queued progress', async () => {
    const primaryServer: ServerConfig = {
      id: 'primary',
      displayName: 'Home Kavita',
      baseUrl: 'http://192.168.1.50:5000',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    };
    const primaryBook: BookRecord = {
      ...seededBook,
      id: 'primary:1:10',
      serverId: 'primary',
      downloadPath: 'books/primary-1-10.epub',
      downloadStatus: 'available',
      fileSize: 2048,
    };
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(primaryServer, {
      replaceServerId: server.id,
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: 'primary',
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });
    await reconcileBooks('primary', [primaryBook]);
    await markDownloaded(primaryBook.id, primaryBook.downloadPath!, primaryBook.fileSize!);
    await saveLocalProgress(primaryBook, 'epubcfi(/6/4!/4/14)', '//body/p[14]', 0.72, 1);
    const savedAnnotations = JSON.stringify([
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/4!/4/14,/1:0,/1:12)',
        excerpt: 'Light is the left hand of darkness',
        note: 'Core Hainish theme',
        createdAt: '2026-09-02T00:00:00.000Z',
      },
    ]);
    const savedBookmarks = JSON.stringify([
      {
        id: 'bm-1',
        cfi: 'epubcfi(/6/4!/4/14)',
        href: 'ch1.xhtml',
        percentage: 0.72,
        label: 'Chapter 1',
        savedAt: '2026-09-02T00:00:00.000Z',
      },
    ]);
    await setPreference(`readerAnnotations:${primaryBook.id}`, savedAnnotations);
    await setPreference(`readerBookmarks:${primaryBook.id}`, savedBookmarks);
    expect((await getPendingSync('primary')).length).toBe(1);

    let lanAttempted = false;
    const tailscaleSequence: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const key = new Headers(init?.headers).get('x-api-key');
      if (url.origin === 'http://192.168.1.50:5000') {
        if (url.pathname === '/api/Reader/progress') lanAttempted = true;
        return jsonResponse({}, 401);
      }
      if (url.origin === 'https://books.tailnet.ts.net' && key === 'tailscale-alice-key') {
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse(libraries);
        }
        if (url.pathname === '/api/Health') {
          return jsonResponse({ version: '0.8.8' });
        }
        if (url.pathname === '/api/Account/refresh-account') {
          return jsonResponse({ id: 1, username: 'alice' });
        }
        if (url.pathname === '/api/Reader/progress') {
          tailscaleSequence.push('progress');
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Series/v2') {
          tailscaleSequence.push('series-v2');
          return jsonResponse([seriesListItem(72)]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload(72));
        }
        if (url.pathname.endsWith('/api/Image/series-cover')) {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      return jsonResponse({}, 401);
    });

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({
      server: primaryServer,
      apiKey: 'old-lan-key',
      onServerChange,
    });
    await waitForCondition(() => lanAttempted);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    urlInput.value = 'https://books.tailnet.ts.net';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'tailscale-alice-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    urlInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => Boolean(target.querySelector('[role="alertdialog"]')));
    expect(tailscaleSequence).not.toContain('progress');
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((button) => button.textContent?.trim() === 'Keep saved library')!
      .click();
    flushSync();
    await waitForCondition(() => onServerChange.mock.calls.length === 1);
    const [migratedServer, migratedKey] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(migratedServer.id).toBe('primary');
    expect(migratedServer.baseUrl).toBe('https://books.tailnet.ts.net');
    expect(migratedKey).toBe('tailscale-alice-key');
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();

    await waitForCondition(async () => (await getPendingSync('primary')).length === 0);
    await waitForCondition(() => tailscaleSequence.includes('series-v2'));
    expect(tailscaleSequence[0]).toBe('series-v2');
    expect(clearDownloadedBooksMock).not.toHaveBeenCalled();

    const booksAfter = await getBooks('primary');
    expect(booksAfter).toHaveLength(1);
    expect(booksAfter[0]?.downloadPath).toBe('books/primary-1-10.epub');
    const prefsAfter = await getPreferences([
      `readerAnnotations:${primaryBook.id}`,
      `readerBookmarks:${primaryBook.id}`,
      PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
    ]);
    expect(prefsAfter.get(`readerAnnotations:${primaryBook.id}`)).toBe(savedAnnotations);
    expect(prefsAfter.get(`readerBookmarks:${primaryBook.id}`)).toBe(savedBookmarks);
    expect(prefsAfter.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY)).toBeUndefined();
  });

  it('backfills missing v0.4.1 serverIdentityBinding on complete refresh and uploads pending progress after reconciling catalog edits on API key replacement', async () => {
    // Simulate an upgraded v0.4.1 workspace with serverIdentityBinding absent (empty string clears preference in browser harness)
    await saveServer(server, {
      serverIdentityBinding: null,
      pendingIdentityGate: null,
    });
    const addedBookSeries = {
      id: 2,
      libraryId: 1,
      name: 'The Word for World Is Forest',
      format: 3,
      pages: 190,
      pagesRead: 0,
    };
    const addedBookDetail = {
      volumes: [
        {
          id: 2,
          chapters: [
            {
              id: 20,
              volumeId: 2,
              title: 'The Word for World Is Forest',
              titleName: 'The Word for World Is Forest',
              pages: 190,
              pagesRead: 0,
              format: 3,
              files: [{ id: 2, format: 3, extension: '.epub', bytes: 3072 }],
            },
          ],
        },
      ],
    };

    const newKeyOrder: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const key = new Headers(init?.headers).get('x-api-key');
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Health') {
        return jsonResponse({ version: '0.8.8' });
      }
      if (url.pathname === '/api/Account/refresh-account') {
        return jsonResponse({ id: 1, username: 'reader' });
      }
      if (key === 'initial-key') {
        if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
        if (url.pathname === '/api/Series/series-detail')
          return jsonResponse(seriesDetailPayload(0));
        if (url.pathname.startsWith('/api/Image/')) {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      if (key === 'rotated-reader-key') {
        if (url.pathname === '/api/Reader/progress') {
          newKeyOrder.push('progress');
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Series/v2') {
          newKeyOrder.push('series-v2');
          return jsonResponse([seriesListItem(60), addedBookSeries]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          return jsonResponse(seriesId === 2 ? addedBookDetail : seriesDetailPayload(60));
        }
        if (url.pathname.startsWith('/api/Image/')) {
          return new Response(new Blob(['cover']), { status: 200 });
        }
      }
      return jsonResponse({}, 401);
    });

    const onApiKeyChange = vi.fn();
    const { target } = await mountLibrary({ onApiKeyChange });
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // Complete refresh on unbound v0.4.1 library automatically records serverIdentityBinding
    await waitForCondition(async () => {
      const prefs = await getPreferences([SERVER_IDENTITY_BINDING_PREFERENCE_KEY]);
      const binding = parseServerIdentityBinding(
        prefs.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
        server.id,
      );
      return binding?.accountKey === '1:reader';
    });

    // Queue offline progress while initial-key is revoked, then replace key after catalog additions
    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/12)', '//body/p[12]', 0.6, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'rotated-reader-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForCondition(() => onApiKeyChange.mock.calls.length === 1);
    await waitForCondition(async () => (await getBooks(server.id)).length === 2);
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

    expect(newKeyOrder[0]).toBe('series-v2');
    expect(newKeyOrder.indexOf('progress')).toBeGreaterThan(newKeyOrder.indexOf('series-v2'));
    const updatedBooks = await getBooks(server.id);
    expect(updatedBooks.find((b) => b.id === seededBook.id)?.downloadPath).toBe(
      'books/book-1.epub',
    );
    expect(clearDownloadedBooksMock).not.toHaveBeenCalled();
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
    const releaseUnmountRedirect = deferred<Response>();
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
        return releaseUnmountRedirect.promise;
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: Number(url.searchParams.get('chapterId') ?? 10),
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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

    // Reconnect before the held upload settles: cancels remaining queued items and schedules one retry behind settlement.
    networkConnected = true;
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    expect(progressSignals[0]?.aborted).toBe(false);
    expect(uploadAttempt).toBe(1);

    // Let the held pre-disconnect request fail after reconnect; queued retry reconciles the intent and flushes both books.
    releaseFirstUploadAfterReconnect.reject(new Error('socket closed'));
    await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
    expect(uploadAttempt).toBe(3);

    await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/10)', '//body/p[10]', 0.6, 1);
    for (const listener of appStateListeners) listener({ isActive: false });
    await unmountUploadStarted.promise;

    const index = mountedInstances.indexOf(instance);
    if (index >= 0) mountedInstances.splice(index, 1);
    await unmount(instance);

    // Unmount aborts the flush before following a redirect hop, without dispatching hop 2 or recording a failure.
    releaseUnmountRedirect.resolve(
      new Response(null, { status: 307, headers: { Location: '/api/Reader/progress' } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uploadAttempt).toBe(4);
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
    flushSync(() => {
      markReadButton!.click();
    });

    const confirmMarkReadButton = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).toBeDefined();
    confirmMarkReadButton!.click();

    await waitForCondition(() =>
      Boolean(target.textContent?.includes('1 reading progress update waiting to sync.')),
    );
  });

  it('routes manual Reader sync through generation-bound syncWork across disconnect/reconnect and preserves upload failure errors', async () => {
    useRealReader = true;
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
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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
    expect(progressSignals[0]?.aborted).toBe(false);
    expect(uploadAttempt).toBe(1);

    releaseStalledManualUpload.reject(new Error('socket closed'));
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

  it('aborts a reader progress probe on disconnect without starting another probe', async () => {
    useRealReader = true;
    const getProgressStarted = deferred<void>();
    let getProgressSignal: AbortSignal | undefined;
    let getProgressCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
        getProgressSignal = init?.signal ?? undefined;
        getProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          getProgressSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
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
    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();
    await getProgressStarted.promise;

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    expect(getProgressSignal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getProgressCalls).toBe(1);
  });

  it('aborts a reader progress probe when the Reader closes', async () => {
    useRealReader = true;
    const getProgressStarted = deferred<void>();
    let getProgressSignal: AbortSignal | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressSignal = init?.signal ?? undefined;
        getProgressStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          getProgressSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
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
    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();
    target
      .querySelector<HTMLButtonElement>('button[aria-label="Sync latest reading position"]')!
      .click();
    await getProgressStarted.promise;

    target.querySelector<HTMLButtonElement>('button[aria-label="Back to library"]')!.click();

    expect(getProgressSignal?.aborted).toBe(true);
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
  });

  it('aborts API-key verification probes on disconnect before changing credentials', async () => {
    const testStarted = deferred<void>();
    let testSignal: AbortSignal | undefined;
    const onApiKeyChange = vi.fn();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (
        url.pathname === '/api/Library/libraries' &&
        headers.get('x-api-key') === 'replacement-key'
      ) {
        testSignal = init?.signal ?? undefined;
        testStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          testSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Health') return jsonResponse({ version: '0.8.4' });
      if (url.pathname === '/api/Series/v2') return jsonResponse([seriesListItem(0)]);
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ onApiKeyChange });
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(networkListeners.size).toBeGreaterThan(0);
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    flushSync();
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'replacement-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput!
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await testStarted.promise;

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    expect(testSignal?.aborted).toBe(true);
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'No network connection. Connect to Kavita to update the API key.',
        ),
      ),
    );
    expect(onApiKeyChange).not.toHaveBeenCalled();
  });

  it('withholds authenticated Kavita requests when preloaded StartupNetworkHandoff observes a disconnect followed by a transient positive reconnect before settling offline', async () => {
    vi.useFakeTimers();
    try {
      nativeRuntime.enabled = true;
      networkConnected = true;
      await saveLocalProgress(seededBook, 'epubcfi(/6/4!/4/8)', '//body/p[8]', 0.65, 1);

      const requestedUrls: string[] = [];
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options: HttpOptions) => {
        requestedUrls.push(options.url);
        if (options.url.endsWith('/api/Reader/progress')) {
          return { status: 204, data: '', headers: {}, url: options.url } satisfies HttpResponse;
        }
        if (options.url.endsWith('/api/Library/libraries')) {
          return {
            status: 200,
            headers: {},
            url: options.url,
            data: [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (options.url.includes('/api/Series/v2')) {
          return {
            status: 200,
            data: [seriesListItem()],
            headers: {},
            url: options.url,
          } satisfies HttpResponse;
        }
        if (options.url.includes('/api/Series/series-detail')) {
          return {
            status: 200,
            data: seriesDetailPayload(),
            headers: {},
            url: options.url,
          } satisfies HttpResponse;
        }
        return { status: 200, data: {}, headers: {}, url: options.url } satisfies HttpResponse;
      });

      const handoff = createStartupNetworkHandoff();
      const initialStatus = await handoff.readInitialStatus();
      expect(initialStatus).toEqual({ connected: true, connectionType: 'wifi' });

      // Disconnect followed immediately by a transient positive reconnect during startup hydration
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      await vi.advanceTimersByTimeAsync(40);
      for (const listener of [...networkListeners]) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      const handoffStatus = await handoff.readInitialStatus();
      expect(handoffStatus).toEqual({ connected: true, connectionType: 'wifi' });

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
          initialBooks: [seededBook],
          initialPreferences: new Map(),
          initialNetworkStatus: handoffStatus,
          initialNetworkHandoff: handoff,
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });
      mountedInstances.push(instance);

      await vi.advanceTimersByTimeAsync(80);
      expect(requestedUrls).toEqual([]);
      expect(getSettledNativeTransportGeneration()).toBeNull();

      // Disconnect settles before the 300 ms transport handoff window completes
      networkConnected = false;
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      await vi.advanceTimersByTimeAsync(NATIVE_NETWORK_SETTLE_DELAY_MS + 50);
      expect(requestedUrls).toEqual([]);
      expect(await getPendingSync(server.id)).toHaveLength(1);
      expect(await getSyncStatus(server.id)).toMatchObject({
        pendingCount: 1,
        failedCount: 0,
        lastError: null,
      });

      // Reconnect arriving during a disconnect/handoff settle window waits the full 300 ms before flushing queued progress + catalog refresh
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      networkConnected = true;
      for (const listener of [...networkListeners]) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await vi.advanceTimersByTimeAsync(NATIVE_NETWORK_SETTLE_DELAY_MS - 20);
      expect(requestedUrls).toEqual([]);

      await vi.advanceTimersByTimeAsync(40);
      await vi.waitFor(() => {
        expect(requestedUrls.some((url) => url.endsWith('/api/Reader/progress'))).toBe(true);
        expect(requestedUrls.some((url) => url.includes('/api/Series/v2'))).toBe(true);
      });
      expect(getSettledNativeTransportGeneration()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rekeys multi-file EPUB chapters cleanly during progressive batch persistence without duplicate cards and skips unchanged series on repeat refresh', async () => {
    const batch2Gate = deferred<void>();
    const detailSeriesCalls: number[] = [];

    const seriesCatalog = Array.from({ length: 9 }, (_, idx) => {
      const seriesId = idx + 1;
      return {
        id: seriesId,
        libraryId: 1,
        name: seriesId === 1 ? seededBook.title : `Series ${seriesId}`,
        format: 3,
        pages: seriesId === 1 ? 9 : 100,
        pagesRead: seriesId === 1 ? 3 : 0,
        created: '2026-09-01T00:00:00.000Z',
        latestReadDate: '2026-09-02T00:00:00.000Z',
        lastChapterAddedUtc: '2026-09-01T00:00:00.000Z',
      };
    });

    let seriesListCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(
          url.searchParams.get('PageNumber') ?? url.searchParams.get('pageNumber') ?? '1',
        );
        if (pageNumber === 1) seriesListCalls += 1;
        return jsonResponse(pageNumber === 1 ? seriesCatalog : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        detailSeriesCalls.push(seriesId);
        if (seriesId === 9) {
          await batch2Gate.promise;
        }
        if (seriesId === 1) {
          return jsonResponse({
            volumes: [
              {
                id: 1,
                chapters: [
                  {
                    id: 10,
                    volumeId: 1,
                    title: seededBook.title,
                    titleName: seededBook.title,
                    pages: 9,
                    pagesRead: 3,
                    format: 3,
                    hasMultipleFiles: true,
                    files: [
                      {
                        id: 2114,
                        fileName: '/library/part-1.epub',
                        pages: 5,
                        bytes: 2048,
                        format: 3,
                        extension: '.epub',
                      },
                      {
                        id: 2115,
                        fileName: '/library/part-2.epub',
                        pages: 4,
                        bytes: 4096,
                        format: 3,
                        extension: '.epub',
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Series ${seriesId}`,
                  titleName: `Series ${seriesId}`,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId * 100, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();

    // Batch 1 (series 1..8) persists progressively while batch 2 (series 9) is held open:
    // legacy server-1:1:10 is rekeyed to server-1:1:10:2114 + sibling server-1:1:10:2115 with no stale duplicate card.
    await waitForCondition(async () => {
      const current = await getBooks(server.id);
      return (
        current.some((item) => item.id === 'server-1:1:10:2114') &&
        current.some((item) => item.id === 'server-1:1:10:2115')
      );
    });
    await waitForCondition(() => Boolean(target.textContent?.includes('9 of 9 books')));
    expect(target.querySelector('[data-book-open="server-1:1:10"]')).toBeNull();

    const midSweepIds = (await getBooks(server.id)).map((item) => item.id);
    expect(midSweepIds).toHaveLength(9);
    expect(midSweepIds).not.toContain('server-1:1:10');
    expect(midSweepIds).toEqual(
      expect.arrayContaining(['server-1:1:10:2114', 'server-1:1:10:2115']),
    );

    batch2Gate.resolve();
    await waitForCondition(() => Boolean(target.textContent?.includes('10 of 10 books')));

    const secondaryBook = (await getBooks(server.id)).find(
      (item) => item.id === 'server-1:1:10:2115',
    )!;
    expect(secondaryBook.syncProgress).toBe(false);
    await saveLocalProgress(secondaryBook, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.5, 1);
    await expect(getPendingSync(server.id)).resolves.toEqual([]);

    // Trigger automatic reconnect refresh with identical series summaries: zero getSeriesDetail calls, secondary progress preserved.
    detailSeriesCalls.length = 0;
    seriesListCalls = 0;
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    for (const listener of [...networkListeners]) {
      listener({ connected: false, connectionType: 'none' });
    }
    window.dispatchEvent(new Event('offline'));
    flushSync();

    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    for (const listener of [...networkListeners]) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    flushSync();
    await waitForCondition(() => seriesListCalls >= 1);
    await waitForCondition(
      () => !target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')?.disabled,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(detailSeriesCalls).toEqual([]);
    const afterDeltaBooks = await getBooks(server.id);
    expect(afterDeltaBooks.map((item) => item.id)).toHaveLength(10);
    expect(afterDeltaBooks.find((item) => item.id === 'server-1:1:10:2115')?.pagesRead).toBe(1);
  });

  it.each([false, true])(
    'flushes on reader close when online, sends zero requests when offline, and reopens single-device unsent pages without conflict prompts (autoSyncFurthest=%s)',
    async (autoSyncFurthest) => {
      await setPreference('autoSyncFurthest', String(autoSyncFurthest));
      let remoteProgress = {
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        pageNum: 0,
        bookScrollId: null as string | null,
        lastModifiedUtc: '2026-09-08T10:00:00Z',
      };
      let failProgressSaves = false;
      const requestedPaths: string[] = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        requestedPaths.push(url.pathname);
        if (url.pathname === '/api/Reader/get-progress') {
          return jsonResponse(remoteProgress);
        }
        if (url.pathname === '/api/Reader/progress') {
          if (failProgressSaves) {
            return new Response('Service Unavailable', { status: 503 });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            pageNum?: number;
            bookScrollId?: string | null;
          };
          remoteProgress = {
            ...remoteProgress,
            pageNum: body.pageNum ?? 0,
            bookScrollId: body.bookScrollId ?? null,
            lastModifiedUtc: '2026-09-08T10:05:00Z',
          };
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([seriesListItem(0)]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          return jsonResponse(seriesDetailPayload(remoteProgress.pageNum));
        }
        if (url.pathname === '/api/Image/series-cover') {
          return new Response(new Blob(['cover']), { status: 200 });
        }
        return jsonResponse({});
      });

      const { target } = await mountLibrary();
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
      await new Promise((resolve) => setTimeout(resolve, 20));

      // 1. Open book, relocate, and immediately close BEFORE the 2,500 ms debounce elapses:
      // closeReader clears syncTimer and flushes progress immediately while online.
      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('[data-mock-reader="true"]')));
      const firstReaderProps = latestMockReaderProps!;

      firstReaderProps.onRelocated({
        cfi: 'epubcfi(/6/4!/4/2)',
        xpath: '//body/DocFragment[2]/body/p[3]',
        percentage: 0.2,
        href: 'ch2.xhtml',
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 5,
        chapterLabel: 'Chapter 2: Morning',
      });
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 1);

      const postCountBeforeClose = requestedPaths.filter(
        (p) => p === '/api/Reader/progress',
      ).length;
      expect(postCountBeforeClose).toBe(0);

      firstReaderProps.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      expect(requestedPaths.filter((p) => p === '/api/Reader/progress').length).toBe(1);
      await expect(getReadingState(seededBook.id)).resolves.toMatchObject({
        chapterLabel: 'Chapter 2: Morning',
        serverPageNum: 1,
        serverXpath: '//body/p[3]',
        pendingSync: false,
      });

      // 2. Simulate an HTTP 503 upload failure during close, then reopen online:
      // baseline still matches Kavita, so Turnleaf opens locally with zero conflict dialog and flushes the queued upload.
      failProgressSaves = true;
      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(
        () =>
          Boolean(target.querySelector('[data-mock-reader="true"]')) &&
          latestMockReaderProps !== firstReaderProps,
      );
      expect(target.querySelector('#sync-conflict-title')).toBeNull();
      const secondReaderProps = latestMockReaderProps!;

      secondReaderProps.onRelocated({
        cfi: 'epubcfi(/6/6!/4/6)',
        xpath: '//body/DocFragment[3]/body/p[8]',
        percentage: 0.35,
        href: 'ch3.xhtml',
        spineIndex: 2,
        pageIndex: 1,
        pageCount: 5,
        chapterLabel: 'Chapter 3: Noon',
      });
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 1);

      secondReaderProps.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);
      await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
      await waitForCondition(async () => (await getSyncStatus(server.id)).failedCount === 1);

      // Recover server and reopen: baseline (pageNum: 1, xpath: //body/p[3]) matches Kavita,
      // so reopening chooses 'local' without #sync-conflict-title and flushes the pending 35% position.
      failProgressSaves = false;
      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      flushSync();
      await waitForCondition(
        () =>
          Boolean(target.querySelector('[data-mock-reader="true"]')) &&
          latestMockReaderProps !== secondReaderProps,
      );
      expect(target.querySelector('#sync-conflict-title')).toBeNull();
      const thirdReaderProps = latestMockReaderProps!;
      expect(thirdReaderProps.initialCfi).toBe('epubcfi(/6/6!/4/6)');
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);
      await expect(getReadingState(seededBook.id)).resolves.toMatchObject({
        chapterLabel: 'Chapter 3: Noon',
        serverPageNum: 2,
        serverXpath: '//body/p[8]',
        pendingSync: false,
      });

      // 3. Go offline while reading, relocate, and close reader: zero outbound network requests during offline close.
      networkConnected = false;
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      for (const listener of [...networkListeners]) {
        listener({ connected: false, connectionType: 'none' });
      }
      window.dispatchEvent(new Event('offline'));
      flushSync();

      requestedPaths.length = 0;
      thirdReaderProps.onRelocated({
        cfi: 'epubcfi(/6/8!/4/4)',
        xpath: '//body/DocFragment[4]/body/p[2]',
        percentage: 0.5,
        href: 'ch4.xhtml',
        spineIndex: 3,
        pageIndex: 2,
        pageCount: 5,
        chapterLabel: 'Chapter 4: Evening',
      });
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 1);

      thirdReaderProps.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(requestedPaths).toEqual([]);
    },
  );

  it('renders 0% with 1-based section instead of Page 0 of 20 and preserves unsent local pages on conflict cancel', async () => {
    const twentySectionBook: BookRecord = {
      ...seededBook,
      pages: 20,
      pagesRead: 4,
    };
    await reconcileBooks(server.id, [twentySectionBook]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: 1,
          chapterId: 10,
          pageNum: 0,
          bookScrollId: '//body/DocFragment[1]/body/p[2]',
          lastModifiedUtc: '2026-09-08T16:00:00Z',
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            ...seriesListItem(0),
            pages: 20,
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const detail = seriesDetailPayload(0);
        detail.volumes[0]!.chapters[0]!.pages = 20;
        return jsonResponse(detail);
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Confirm initial baseline at section 2, then advance locally to 45% in Chapter 9 while another device moved Kavita to pageNum = 0 with DocFragment[1]
    await saveLocalProgress(
      twentySectionBook,
      'epubcfi(/6/4!/4/2)',
      '//body/DocFragment[2]/body/p[3]',
      0.1,
      1,
      'Chapter 2: Baseline',
    );
    const { flushProgress } = await import('../sync/sync');
    await flushProgress({ saveProgress: vi.fn().mockResolvedValue(undefined) } as never, server.id);
    await saveLocalProgress(
      twentySectionBook,
      'epubcfi(/6/18!/4/6)',
      '//body/DocFragment[9]/body/p[4]',
      0.45,
      8,
      'Chapter 9: The Summit',
    );

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('#sync-conflict-title')));
    const dialog = target.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('45% (Chapter 9: The Summit)');
    expect(dialog.textContent).toContain('0% (Section 1 of 20)');
    expect(dialog.textContent).not.toContain('Page 0 of 20');

    // Cancel keeps unsent local pages intact in reading_state and sync_queue
    const cancelButton = [...dialog.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    )!;
    cancelButton.click();
    flushSync();

    await waitForCondition(() => target.querySelector('#sync-conflict-title') === null);
    await expect(getReadingState(twentySectionBook.id)).resolves.toMatchObject({
      cfi: 'epubcfi(/6/18!/4/6)',
      chapterLabel: 'Chapter 9: The Summit',
      pendingSync: true,
    });
    expect(await getPendingSync(server.id)).toHaveLength(1);
  });

  it('keeps the pre-search position through backgrounding while browsing search results and saves a result only after Stay on the Return / Stay chip', async () => {
    useRealReader = true;
    const progressEvents: string[] = [];
    let remoteProgress = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 1,
      bookScrollId: '//body/DocFragment[1]/body/p[1]',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        progressEvents.push(`upload:${body.bookScrollId}`);
        remoteProgress = {
          ...remoteProgress,
          pageNum: body.pageNum ?? remoteProgress.pageNum,
          bookScrollId: body.bookScrollId ?? remoteProgress.bookScrollId,
        };
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        progressEvents.push(`get:${remoteProgress.bookScrollId}`);
        return jsonResponse(remoteProgress);
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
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

    const firstHit: ReaderLocation = {
      cfi: 'epubcfi(/6/4!/4/4/1:0)',
      xpath: '//body/DocFragment[2]/body/p[2]',
      href: 'ch2.xhtml',
      percentage: 0.65,
      spineIndex: 1,
      pageIndex: 1,
      pageCount: 2,
    };
    const secondHit: ReaderLocation = {
      cfi: 'epubcfi(/6/4!/4/8/1:0)',
      xpath: '//body/DocFragment[2]/body/p[4]',
      href: 'ch2.xhtml',
      percentage: 0.85,
      spineIndex: 1,
      pageIndex: 1,
      pageCount: 2,
    };
    realReaderSessionHandlers.locationsByCfi = new Map([
      [firstHit.cfi, firstHit],
      [secondHit.cfi, secondHit],
    ]);
    realReaderSessionHandlers.searchResults = [firstHit, secondHit].map((hit, index) => ({
      cfi: hit.cfi,
      excerpt: `Searched passage ${index + 1}`,
      href: hit.href,
      spineIndex: hit.spineIndex,
      segments: [{ text: 'searched', match: true }],
    }));

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('button[aria-label="Show reading controls"]')),
    );
    flushSync();

    const startCfi = 'epubcfi(/6/2!/4/2/1:0)';
    realReaderSessionHandlers.onRelocated?.(
      {
        cfi: startCfi,
        xpath: '//body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.05,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 2,
      },
      'restore',
    );
    flushSync();
    const stateBeforeSearch = await getReadingState(seededBook.id);

    target.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    flushSync();

    const queryInput = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    queryInput.value = 'searched';
    queryInput.dispatchEvent(new Event('input', { bubbles: true }));
    queryInput
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitForCondition(() =>
      Boolean(target.querySelector('[aria-label="Search results"] button')),
    );
    target.querySelector<HTMLButtonElement>('[aria-label="Search results"] button')!.click();
    await waitForCondition(() => Boolean(target.querySelector('#reader-search-match-bar')));

    // Step to the second hit, then background the app while still browsing results.
    target
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Next search match"]',
      )!
      .click();
    await waitForCondition(() =>
      Boolean(target.querySelector('#reader-search-match-bar')?.textContent?.includes('2 of 2')),
    );
    progressEvents.length = 0;
    for (const listener of [...appStateListeners]) {
      listener({ isActive: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(progressEvents.filter((event) => event.startsWith('upload:'))).not.toContain(
      'upload://body/p[4]',
    );
    expect(progressEvents.filter((event) => event.startsWith('upload:'))).not.toContain(
      'upload://body/p[2]',
    );
    const stateWhileBrowsing = await getReadingState(seededBook.id);
    expect(stateWhileBrowsing?.cfi).toBe(stateBeforeSearch?.cfi);
    expect(stateWhileBrowsing?.cfi).not.toBe(secondHit.cfi);

    for (const listener of [...appStateListeners]) {
      listener({ isActive: true });
    }

    // Closing search shows the Return / Stay chip; Stay makes the shown result the position.
    target
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Close search match bar"]',
      )!
      .click();
    await waitForCondition(() =>
      Boolean(target.querySelector('[aria-label="Reading excursion controls"]')),
    );
    expect((await getReadingState(seededBook.id))?.cfi).not.toBe(secondHit.cfi);
    [
      ...target.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Reading excursion controls"] button',
      ),
    ]
      .find((button) => button.textContent?.trim() === 'Stay')!
      .click();
    await waitForCondition(() => !target.querySelector('#reader-search-match-bar'));
    await waitForCondition(
      async () => (await getReadingState(seededBook.id))?.cfi === secondHit.cfi,
    );
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi: secondHit.cfi,
      xpath: secondHit.xpath,
    });
  });

  it('preserves 80% progress on unread rescanned chapters with Auto-sync furthest on or off and queues a replacement chapter upload without a 0% conflict dialog', async () => {
    const savedCfi = 'epubcfi(/6/16!/4/4)';
    const savedXPath = '//body/DocFragment[8]/body/p[2]';
    const uploadedPayloads: Array<{ chapterId?: number; pageNum?: number; bookScrollId?: string }> =
      [];
    let catalogChapterId = 10;
    let catalogVolumeId = 1;
    let catalogLastChapterAdded = '2026-09-01T00:00:00Z';
    let remotePageNum = 0;
    let remoteScrollId: string | null = null;

    await saveRemoteProgress(
      seededBook,
      {
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        pageNum: 80,
        bookScrollId: savedXPath,
        lastModifiedUtc: '2026-09-08T10:00:00Z',
      },
      null,
      savedCfi,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        uploadedPayloads.push(body);
        remotePageNum = body.pageNum ?? remotePageNum;
        remoteScrollId = body.bookScrollId ?? remoteScrollId;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 1,
          volumeId: catalogVolumeId,
          chapterId: catalogChapterId,
          pageNum: remotePageNum,
          bookScrollId: remoteScrollId,
          lastModifiedUtc: '0001-01-01T00:00:00',
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            ...seriesListItem(0),
            lastChapterAdded: catalogLastChapterAdded,
            latestReadDate: '0001-01-01T00:00:00',
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const detail = seriesDetailPayload(0);
        return jsonResponse({
          ...detail,
          volumes: [
            {
              ...detail.volumes[0]!,
              id: catalogVolumeId,
              chapters: [
                {
                  ...detail.volumes[0]!.chapters[0]!,
                  id: catalogChapterId,
                  volumeId: catalogVolumeId,
                  lastReadingProgressUtc: '0001-01-01T00:00:00',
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

    // 1. Auto-sync furthest read OFF: opening when Kavita reports pagesRead = 0 preserves 80% and saved CFI
    await setPreference('syncFurthest', 'false');
    const firstMount = await mountLibrary();
    await waitForCondition(() => Boolean(firstMount.target.querySelector('[data-book-open]')));

    firstMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => latestMockReaderProps !== null);
    expect(firstMount.target.querySelector('#sync-conflict-title')).toBeNull();
    expect(latestMockReaderProps?.initialCfi).toBe(savedCfi);
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi: savedCfi,
      percentage: 0.8,
    });
    await unmount(firstMount.instance);
    mountedInstances.pop();
    firstMount.target.remove();
    containers.pop();

    // 2. Auto-sync furthest read ON: opening when Kavita reports pagesRead = 0 also preserves 80% and saved CFI
    await setPreference('syncFurthest', 'true');
    const secondMount = await mountLibrary();
    await waitForCondition(() => Boolean(secondMount.target.querySelector('[data-book-open]')));

    secondMount.target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();
    await waitForCondition(() => latestMockReaderProps !== null);
    expect(secondMount.target.querySelector('#sync-conflict-title')).toBeNull();
    expect(latestMockReaderProps?.initialCfi).toBe(savedCfi);
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi: savedCfi,
      percentage: 0.8,
    });
    await unmount(secondMount.instance);
    mountedInstances.pop();
    secondMount.target.remove();
    containers.pop();

    // 3. Reconciling onto an unread replacement chapterId queues a sync_queue upload and opens at 80% without a 0% conflict dialog
    catalogVolumeId = 2;
    catalogChapterId = 22;
    catalogLastChapterAdded = '2026-09-09T00:00:00Z';
    uploadedPayloads.length = 0;

    const thirdMount = await mountLibrary();
    const remappedBookId = `${server.id}:1:22`;
    await waitForCondition(() =>
      Boolean(
        thirdMount.target.querySelector(`[data-book-id="${remappedBookId}"] [data-book-open]`),
      ),
    );
    await waitForCondition(() =>
      uploadedPayloads.some((payload) => payload.chapterId === 22 && payload.pageNum === 80),
    );

    thirdMount.target
      .querySelector<HTMLButtonElement>(`[data-book-id="${remappedBookId}"] [data-book-open]`)!
      .click();
    flushSync();
    await waitForCondition(() => latestMockReaderProps !== null);
    expect(thirdMount.target.querySelector('#sync-conflict-title')).toBeNull();
    expect(latestMockReaderProps?.initialCfi).toBe(savedCfi);
    expect(await getReadingState(remappedBookId)).toMatchObject({
      cfi: savedCfi,
      percentage: 0.8,
      pendingSync: false,
      serverPageNum: 80,
    });
  });

  it('matches pageNum = 3, preserves cfi, and runs bootstrapReadingBaseline when opening a legacy row at 21% in DocFragment[3] on a 10-chapter EPUB', async () => {
    const tenChapterBook: BookRecord = {
      ...seededBook,
      pages: 10,
      downloadedPages: 10,
      pagesRead: 3,
    };
    await reconcileBooks(server.id, [tenChapterBook]);
    await setPreference('syncFurthest', 'true');
    {
      const initialBrowserState = JSON.parse(
        localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}',
      ) as { books: Array<Record<string, unknown>> };
      initialBrowserState.books[0]!.downloadedPages = 10;
      localStorage.setItem(BROWSER_BOOKS_STORAGE_KEY, JSON.stringify(initialBrowserState));
    }

    const legacyXPath = '//body/DocFragment[3]/body/p[1]';
    const legacyCfi = 'epubcfi(/6/6!/4/2/1:0)';
    await saveRemoteProgress(
      tenChapterBook,
      {
        libraryId: tenChapterBook.libraryId,
        seriesId: tenChapterBook.seriesId,
        volumeId: tenChapterBook.volumeId,
        chapterId: tenChapterBook.chapterId,
        pageNum: 3,
        bookScrollId: legacyXPath,
        lastModifiedUtc: '2026-09-08T12:00:00Z',
      },
      null,
      legacyCfi,
    );
    const browserState = JSON.parse(
      localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
    ) as {
      readingState: Record<string, Record<string, unknown>>;
    };
    browserState.readingState[tenChapterBook.id]!.percentage = 0.21;
    delete browserState.readingState[tenChapterBook.id]!.serverPageNum;
    delete browserState.readingState[tenChapterBook.id]!.serverXpath;
    localStorage.setItem(BROWSER_READING_STATE_STORAGE_KEY, JSON.stringify(browserState));

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/progress') return new Response(null, { status: 204 });
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: tenChapterBook.libraryId,
          seriesId: tenChapterBook.seriesId,
          volumeId: tenChapterBook.volumeId,
          chapterId: tenChapterBook.chapterId,
          pageNum: 3,
          bookScrollId: legacyXPath,
          lastModifiedUtc: '2026-09-08T12:00:00Z',
        });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([{ ...seriesListItem(3), pages: 10 }]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const detail = seriesDetailPayload(3);
        return jsonResponse({
          ...detail,
          volumes: [
            {
              ...detail.volumes[0]!,
              pages: 10,
              chapters: [
                {
                  ...detail.volumes[0]!.chapters[0]!,
                  pages: 10,
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));
    expect(await getReadingState(tenChapterBook.id)).toMatchObject({
      cfi: legacyCfi,
      percentage: 0.21,
      serverPageNum: null,
      serverXpath: null,
      pendingSync: false,
    });

    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    flushSync();

    await waitForCondition(
      async () => (await getReadingState(tenChapterBook.id))?.serverPageNum === 3,
    );
    await waitForCondition(() => latestMockReaderProps !== null);
    expect(latestMockReaderProps?.initialCfi).toBe(legacyCfi);
    expect(await getReadingState(tenChapterBook.id)).toMatchObject({
      cfi: legacyCfi,
      xpath: legacyXPath,
      percentage: 0.21,
      serverPageNum: 3,
      serverXpath: legacyXPath,
      pendingSync: false,
    });
  });

  it('preserves newer Kavita progress across startup intent recovery, prompts for conflict on open, and uploads after Continue from this device', async () => {
    const { recordUnconfirmedUpload } = await import('../sync/unconfirmed-uploads');

    const singleFileBook: BookRecord = { ...seededBook, fileId: 501 };
    await reconcileBooks(server.id, [singleFileBook]);
    await saveLocalProgress(singleFileBook, 'epubcfi(/6/2!/4/20)', '//body/p[20]', 0.2);

    const pendingBeforeBoot = (await getPendingSync(server.id))[0]!;
    await recordUnconfirmedUpload(server.id, singleFileBook.id, {
      status: 'intent',
      revision: pendingBeforeBoot.revision,
      updatedAt: pendingBeforeBoot.updatedAt,
      payload: pendingBeforeBoot.payload,
      intentRecordedAt: '2020-01-01T00:00:00.000Z',
    });

    let remoteProgress = {
      libraryId: seededBook.libraryId,
      seriesId: seededBook.seriesId,
      volumeId: seededBook.volumeId,
      chapterId: seededBook.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]' as string | null,
      lastModifiedUtc: '2026-09-07T10:05:00.000Z',
    };
    const saveCalls: Array<{ pageNum: number; bookScrollId: string | null }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse(remoteProgress);
      }
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          pageNum?: number;
          bookScrollId?: string | null;
        };
        const call = {
          pageNum: body.pageNum ?? 0,
          bookScrollId: body.bookScrollId ?? null,
        };
        saveCalls.push(call);
        remoteProgress = {
          ...remoteProgress,
          pageNum: call.pageNum,
          bookScrollId: call.bookScrollId,
          lastModifiedUtc: '2026-09-07T10:10:00.000Z',
        };
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([seriesListItem(remoteProgress.pageNum)]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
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
                  pagesRead: 0,
                  format: 3,
                  hasMultipleFiles: false,
                  files: [
                    {
                      id: 501,
                      fileName: '/library/part-1.epub',
                      format: 3,
                      extension: '.epub',
                      bytes: 2048,
                      pages: 100,
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const rekeyedBookId = 'server-1:1:10';
    const { target } = await mountLibrary();
    await waitForCondition(() =>
      Boolean(target.querySelector(`[data-book-id="${rekeyedBookId}"] [data-book-open]`)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Startup sync after server rotation preserved newer remote progress without sending POST.
    expect(saveCalls).toEqual([]);
    expect(remoteProgress.pageNum).toBe(80);
    expect(await getReadingState(rekeyedBookId)).toMatchObject({
      xpath: '//body/p[20]',
      pendingSync: true,
    });

    // Opening the rekeyed book surfaces the conflict dialog.
    target
      .querySelector<HTMLButtonElement>(`[data-book-id="${rekeyedBookId}"] [data-book-open]`)!
      .click();
    await waitForCondition(() => Boolean(target.querySelector('#sync-conflict-title')));
    flushSync();

    // Choosing Continue from this device updates the baseline first and uploads local progress on the next flush.
    const continueLocalBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Continue from this device',
    );
    expect(continueLocalBtn).toBeDefined();
    continueLocalBtn!.click();

    await waitForCondition(() => saveCalls.length === 1);
    expect(saveCalls).toEqual([{ pageNum: 20, bookScrollId: '//body/p[20]' }]);
    await waitForCondition(async () => {
      const state = await getReadingState(rekeyedBookId);
      return state?.pendingSync === false;
    });
    expect(await getReadingState(rekeyedBookId)).toMatchObject({
      serverPageNum: 20,
      serverXpath: '//body/p[20]',
      pendingSync: false,
    });
  });

  it.each([false, true])(
    'displays 52 percent single-spine progress with Hide done active, uploads { pageNum: 1, bookScrollId: "//body/..." }, and preserves local CFIs on online reopen for single-spine and Chapter 1 books (syncFurthest=%s)',
    async (syncFurthest) => {
      await setPreference('syncFurthest', String(syncFurthest));
      await setPreference('autoSyncFurthest', String(syncFurthest));

      const singleSpineBook: BookRecord = {
        ...seededBook,
        id: 'server-1:2:20',
        seriesId: 2,
        volumeId: 2,
        chapterId: 20,
        title: 'Single Spine Novella',
        series: 'Single Spine Novella',
        pages: 1,
        pagesRead: 0,
        fileSize: 1024,
        downloadPath: 'books/server-1-2-20.epub',
        downloadStatus: 'available',
      };
      const chapterOneBook: BookRecord = {
        ...seededBook,
        id: 'server-1:3:30',
        seriesId: 3,
        volumeId: 3,
        chapterId: 30,
        title: 'Ten Chapter Novel',
        series: 'Ten Chapter Novel',
        pages: 10,
        pagesRead: 0,
        downloadPath: 'books/server-1-3-30.epub',
        downloadStatus: 'available',
      };
      await reconcileBooks(server.id, [singleSpineBook, chapterOneBook]);

      let singleSpineRemote = {
        libraryId: 1,
        seriesId: 2,
        volumeId: 2,
        chapterId: 20,
        pageNum: 0,
        bookScrollId: null as string | null,
        lastModifiedUtc: '2026-09-09T10:00:00Z',
      };
      const uploadedBodies: Array<{
        chapterId: number;
        pageNum: number;
        bookScrollId: string | null;
      }> = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Reader/get-progress') {
          const chapterId = Number(url.searchParams.get('chapterId'));
          if (chapterId === 20) {
            return jsonResponse(singleSpineRemote);
          }
          // Kavita ReaderService.cs returns empty { pageNum: 0, bookScrollId: null } when userProgress is null
          return jsonResponse({
            libraryId: 1,
            seriesId: 3,
            volumeId: 3,
            chapterId: 30,
            pageNum: 0,
            bookScrollId: null,
          });
        }
        if (url.pathname === '/api/Reader/progress') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            chapterId: number;
            pageNum: number;
            bookScrollId: string | null;
          };
          uploadedBodies.push(body);
          if (body.chapterId === 20) {
            singleSpineRemote = {
              ...singleSpineRemote,
              pageNum: body.pageNum,
              bookScrollId: body.bookScrollId,
              lastModifiedUtc: '2026-09-09T10:05:00Z',
            };
          }
          // For chapterId === 30 with pageNum === 0, simulate Kavita ReaderService.cs no-op (HTTP 200 without persisting AppUserProgress)
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([
            {
              id: 2,
              name: 'Single Spine Novella',
              libraryId: 1,
              format: 3,
              pages: 1,
              pagesRead: singleSpineRemote.pageNum,
              created: '2026-09-01T00:00:00Z',
              latestReadDate: singleSpineRemote.lastModifiedUtc,
              coverImage: null,
            },
            {
              id: 3,
              name: 'Ten Chapter Novel',
              libraryId: 1,
              format: 3,
              pages: 10,
              pagesRead: 0,
              created: '2026-09-01T00:00:00Z',
              latestReadDate: '2026-09-01T00:00:00Z',
              coverImage: null,
            },
          ]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          if (seriesId === 2) {
            return jsonResponse({
              chapters: [],
              specials: [],
              storylineChapters: [],
              volumes: [
                {
                  id: 2,
                  chapters: [
                    {
                      id: 20,
                      volumeId: 2,
                      title: 'Single Spine Novella',
                      titleName: 'Single Spine Novella',
                      pages: 1,
                      pagesRead: singleSpineRemote.pageNum,
                      summary: '',
                      format: 3,
                      files: [{ id: 200, bytes: 1024, pages: 1, extension: '.epub', format: 3 }],
                    },
                  ],
                },
              ],
            });
          }
          return jsonResponse({
            chapters: [],
            specials: [],
            storylineChapters: [],
            volumes: [
              {
                id: 3,
                chapters: [
                  {
                    id: 30,
                    volumeId: 3,
                    title: 'Ten Chapter Novel',
                    titleName: 'Ten Chapter Novel',
                    pages: 10,
                    pagesRead: 0,
                    summary: '',
                    format: 3,
                    files: [{ id: 300, bytes: 2048, pages: 10, extension: '.epub', format: 3 }],
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse({});
      });

      const { target } = await mountLibrary();
      await waitForCondition(() =>
        Boolean(target.querySelector('[data-book-id="server-1:2:20"] [data-book-open]')),
      );

      // 1. Read single-spine EPUB to 52%, close, verify upload, Continue reading, card progress bar, and Hide done visibility
      target
        .querySelector<HTMLButtonElement>('[data-book-id="server-1:2:20"] [data-book-open]')!
        .click();
      flushSync();
      await waitForCondition(() => Boolean(target.querySelector('[data-mock-reader="true"]')));
      const firstProps = latestMockReaderProps!;
      firstProps.onRelocated({
        cfi: 'epubcfi(/6/2!/4/10/1:18)',
        xpath: '//body/DocFragment[1]/body/p[5]',
        percentage: 0.52,
        href: 'novella.xhtml',
        spineIndex: 0,
        pageIndex: 4,
        pageCount: 9,
      });
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 1);

      firstProps.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

      expect(uploadedBodies).toContainEqual(
        expect.objectContaining({
          chapterId: 20,
          pageNum: 1,
          bookScrollId: '//body/p[5]',
        }),
      );

      // Hide done (hideCompleted) is enabled by default; active single-spine card stays visible and shows 52%
      const singleCard = target.querySelector('[data-book-id="server-1:2:20"]');
      expect(singleCard).not.toBeNull();
      expect(singleCard?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
        '52',
      );
      expect(target.textContent).toContain('Continue reading');
      expect(target.textContent).toContain('52%');

      // Reopen single-spine EPUB online: exact CFI is preserved (including when legacy baseline was unbootstrapped)
      const savedBeforeReopen = await getReadingState(singleSpineBook.id);
      expect(savedBeforeReopen?.cfi).toBe('epubcfi(/6/2!/4/10/1:18)');
      target
        .querySelector<HTMLButtonElement>('[data-book-id="server-1:2:20"] [data-book-open]')!
        .click();
      flushSync();
      await waitForCondition(
        () =>
          Boolean(target.querySelector('[data-mock-reader="true"]')) &&
          latestMockReaderProps !== firstProps,
      );
      expect(latestMockReaderProps!.initialCfi).toBe('epubcfi(/6/2!/4/10/1:18)');
      expect((await getReadingState(singleSpineBook.id))?.cfi).toBe('epubcfi(/6/2!/4/10/1:18)');
      latestMockReaderProps!.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);

      // 2. Read Chapter 1 (spineIndex 0) of a 10-chapter EPUB, sync online (Kavita returns empty { pageNum: 0, bookScrollId: null }), and reopen
      const prevProps = latestMockReaderProps;
      target
        .querySelector<HTMLButtonElement>('[data-book-id="server-1:3:30"] [data-book-open]')!
        .click();
      flushSync();
      await waitForCondition(
        () =>
          Boolean(target.querySelector('[data-mock-reader="true"]')) &&
          latestMockReaderProps !== prevProps,
      );
      const ch1OpenProps = latestMockReaderProps!;
      ch1OpenProps.onRelocated({
        cfi: 'epubcfi(/6/2!/4/8/1:6)',
        xpath: '//body/DocFragment[1]/body/p[4]',
        percentage: 0.08,
        href: 'ch1.xhtml',
        spineIndex: 0,
        pageIndex: 2,
        pageCount: 6,
      });
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 1);
      ch1OpenProps.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);
      await waitForCondition(async () => (await getPendingSync(server.id)).length === 0);

      expect(uploadedBodies).toContainEqual(
        expect.objectContaining({
          chapterId: 30,
          pageNum: 0,
          bookScrollId: '//body/p[4]',
        }),
      );
      expect(
        target
          .querySelector('[data-book-id="server-1:3:30"] [role="progressbar"]')
          ?.getAttribute('aria-valuenow'),
      ).toBe('8');

      target
        .querySelector<HTMLButtonElement>('[data-book-id="server-1:3:30"] [data-book-open]')!
        .click();
      flushSync();
      await waitForCondition(
        () =>
          Boolean(target.querySelector('[data-mock-reader="true"]')) &&
          latestMockReaderProps !== ch1OpenProps,
      );
      expect(latestMockReaderProps!.initialCfi).toBe('epubcfi(/6/2!/4/8/1:6)');
      expect((await getReadingState(chapterOneBook.id))?.cfi).toBe('epubcfi(/6/2!/4/8/1:6)');

      // 3. Verify localMatchesRemoteBaseline matches identical unscoped Kavita Web positions when baseline is null
      latestMockReaderProps!.onBack();
      flushSync();
      await waitForCondition(() => target.querySelector('[data-mock-reader="true"]') === null);

      const rawStorage = JSON.parse(
        window.localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
      );
      rawStorage.readingState[singleSpineBook.id].serverPageNum = null;
      rawStorage.readingState[singleSpineBook.id].serverXpath = null;
      window.localStorage.setItem(BROWSER_READING_STATE_STORAGE_KEY, JSON.stringify(rawStorage));

      const beforeBootstrapProps = latestMockReaderProps;
      target
        .querySelector<HTMLButtonElement>('[data-book-id="server-1:2:20"] [data-book-open]')!
        .click();
      flushSync();
      await waitForCondition(
        () =>
          Boolean(target.querySelector('[data-mock-reader="true"]')) &&
          latestMockReaderProps !== beforeBootstrapProps,
      );
      expect(latestMockReaderProps!.initialCfi).toBe('epubcfi(/6/2!/4/10/1:18)');
      await waitForCondition(
        async () => (await getReadingState(singleSpineBook.id))?.serverPageNum === 1,
      );
      await expect(getReadingState(singleSpineBook.id)).resolves.toMatchObject({
        cfi: 'epubcfi(/6/2!/4/10/1:18)',
        serverPageNum: 1,
        serverXpath: '//body/p[5]',
      });
    },
  );

  it('reconciles completed Batch 1 series atomically when Batch 2 disconnects, sweeps deleted Batch 1 chapters, and skips Batch 1 on retry', async () => {
    const s1DeletedDownloaded: BookRecord = {
      ...seededBook,
      id: 'server-1:1:18',
      chapterId: 18,
      title: 'Deleted Downloaded Appendix',
      downloadPath: 'books/appendix-18.epub',
      downloadStatus: 'available',
      fileSize: 1024,
    };
    const s1DeletedUnretained: BookRecord = {
      ...seededBook,
      id: 'server-1:1:19',
      chapterId: 19,
      title: 'Deleted Ephemeral Sample',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const s42MovedBook: BookRecord = {
      ...seededBook,
      id: 'server-1:42:420',
      seriesId: 42,
      volumeId: 42,
      chapterId: 420,
      title: 'The Dispossessed',
      series: 'Old Hainish Folder',
      downloadPath: 'books/dispossessed.epub',
      downloadStatus: 'available',
      fileSize: 3072,
    };
    const s9Book: BookRecord = {
      ...seededBook,
      id: 'server-1:9:90',
      seriesId: 9,
      volumeId: 9,
      chapterId: 90,
      title: 'Series 9 Untouched',
      series: 'Series 9',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    await reconcileBooks(
      server.id,
      [seededBook, s1DeletedDownloaded, s1DeletedUnretained, s42MovedBook, s9Book],
      { preserveMissing: false },
    );
    await saveLocalProgress(
      seededBook,
      'epubcfi(/6/6!/4/2)',
      '//body/DocFragment[3]/body/p[2]',
      0.5,
      50,
    );
    await setPreferences(
      new Map([
        [`readerBookmarks:${seededBook.id}`, '[{"id":"bm-s1"}]'],
        [`readerAnnotations:${seededBook.id}`, '[{"id":"ann-s1"}]'],
        [`readerHistory:${seededBook.id}`, '[{"cfi":"epubcfi(/6/6!/4/2)"}]'],
        [`readerReturnStack:${seededBook.id}`, '["epubcfi(/6/2!/4/2)"]'],
        [`readerBookmarks:${s42MovedBook.id}`, '[{"id":"bm-42"}]'],
      ]),
    );

    let failBatch2 = true;
    const detailSeriesCalls: number[] = [];
    const uploadedPayloads: Array<Record<string, unknown>> = [];

    const seriesCatalog = Array.from({ length: 9 }, (_, idx) => {
      const seriesId = idx + 1;
      return {
        id: seriesId,
        libraryId: 1,
        name: seriesId === 1 ? 'Hainish Cycle' : `Series ${seriesId}`,
        format: 3,
        pages: seriesId === 3 ? 200 : 100,
        pagesRead: 0,
        created: '2026-09-01T00:00:00.000Z',
        latestReadDate: '0001-01-01T00:00:00',
        lastChapterAddedUtc: '2026-09-10T00:00:00.000Z',
      };
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Reader/progress') {
        if (failBatch2) {
          throw new TypeError('Failed to fetch');
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (body.chapterId !== 11) {
          return jsonResponse({ message: 'Stale chapter does not exist' }, 400);
        }
        uploadedPayloads.push(body);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(
          url.searchParams.get('PageNumber') ?? url.searchParams.get('pageNumber') ?? '1',
        );
        return jsonResponse(pageNumber === 1 ? seriesCatalog : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        detailSeriesCalls.push(seriesId);
        if (seriesId === 9 && failBatch2) {
          networkConnected = false;
          for (const listener of [...networkListeners]) {
            listener({ connected: false, connectionType: 'none' });
          }
          throw new TypeError('Failed to fetch');
        }
        if (seriesId === 1) {
          return jsonResponse({
            volumes: [
              {
                id: 1,
                chapters: [
                  {
                    id: 11,
                    volumeId: 1,
                    title: seededBook.title,
                    titleName: seededBook.title,
                    writers: [{ name: 'Ursula K. Le Guin' }],
                    pages: 100,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 101, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
          });
        }
        if (seriesId === 3) {
          return jsonResponse({
            volumes: [
              {
                id: 3,
                chapters: [
                  {
                    id: 30,
                    volumeId: 3,
                    title: 'Series 3',
                    titleName: 'Series 3',
                    pages: 100,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 300, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                  {
                    id: 320,
                    volumeId: 3,
                    title: s42MovedBook.title,
                    titleName: s42MovedBook.title,
                    writers: [{ name: 'Ursula K. Le Guin' }],
                    pages: 100,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 320, format: 3, extension: '.epub', bytes: 3072 }],
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Series ${seriesId}`,
                  titleName: `Series ${seriesId}`,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId * 100, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    await mountLibrary();

    // Wait for interrupted refresh to finish (Batch 1 succeeded, Batch 2 series 9 disconnected)
    await waitForCondition(
      async () =>
        detailSeriesCalls.includes(9) &&
        (await getSeriesSyncState(server.id)).fingerprints.size === 8,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    const booksAfterInterruption = await getBooks(server.id);
    const remappedS1 = booksAfterInterruption.find((item) => item.id === 'server-1:1:11');
    expect(remappedS1).toMatchObject({
      remoteAvailable: true,
      downloadPath: 'books/book-1.epub',
      downloadStatus: 'available',
    });
    expect(booksAfterInterruption.find((item) => item.id === seededBook.id)).toBeUndefined();
    expect(booksAfterInterruption.find((item) => item.id === s1DeletedDownloaded.id)).toMatchObject(
      {
        remoteAvailable: false,
      },
    );
    expect(
      booksAfterInterruption.find((item) => item.id === s1DeletedUnretained.id),
    ).toBeUndefined();
    expect(booksAfterInterruption.find((item) => item.id === 'server-1:3:320')).toMatchObject({
      remoteAvailable: true,
      downloadPath: 'books/dispossessed.epub',
    });
    expect(booksAfterInterruption.find((item) => item.id === s9Book.id)).toMatchObject({
      remoteAvailable: true,
    });

    await expect(getReadingState('server-1:1:11')).resolves.toMatchObject({
      cfi: 'epubcfi(/6/6!/4/2)',
      pendingSync: true,
    });
    const prefsAfterInterruption = await getPreferences([
      'readerBookmarks:server-1:1:11',
      'readerAnnotations:server-1:1:11',
      'readerHistory:server-1:1:11',
      'readerReturnStack:server-1:1:11',
      'readerBookmarks:server-1:3:320',
    ]);
    expect(prefsAfterInterruption.get('readerBookmarks:server-1:1:11')).toBe('[{"id":"bm-s1"}]');
    expect(prefsAfterInterruption.get('readerAnnotations:server-1:1:11')).toBe('[{"id":"ann-s1"}]');
    expect(prefsAfterInterruption.get('readerHistory:server-1:1:11')).toBe(
      '[{"cfi":"epubcfi(/6/6!/4/2)"}]',
    );
    expect(prefsAfterInterruption.get('readerReturnStack:server-1:1:11')).toBe(
      '["epubcfi(/6/2!/4/2)"]',
    );
    expect(prefsAfterInterruption.get('readerBookmarks:server-1:3:320')).toBe('[{"id":"bm-42"}]');

    const pendingAfterInterruption = await getPendingSync(server.id);
    expect(pendingAfterInterruption).toHaveLength(1);
    expect(pendingAfterInterruption[0]?.bookId).toBe('server-1:1:11');
    await expect(getSyncStatus(server.id)).resolves.toMatchObject({ pendingCount: 1 });

    // Restore Batch 2 connectivity and retry: Batch 1 series (1..8) are skipped and queued progress flushes
    failBatch2 = false;
    detailSeriesCalls.length = 0;
    networkConnected = true;
    for (const listener of [...networkListeners]) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    flushSync();

    await waitForCondition(
      async () =>
        (await getSeriesSyncState(server.id)).fingerprints.size === 9 &&
        (await getPendingSync(server.id)).length === 0,
    );
    expect(detailSeriesCalls).toEqual([9]);
    expect(uploadedPayloads).toEqual([
      expect.objectContaining({
        seriesId: 1,
        chapterId: 11,
      }),
    ]);
  });

  it('remaps cleanly without duplicate batch rows and flushes queued progress when Kavita edits a Batch 1 series again after an interrupted-refresh restart', async () => {
    const s9Book: BookRecord = {
      ...seededBook,
      id: 'server-1:9:90',
      seriesId: 9,
      volumeId: 9,
      chapterId: 90,
      title: 'Series 9 Book',
      series: 'Series 9',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    await reconcileBooks(server.id, [seededBook, s9Book], { preserveMissing: false });
    await saveLocalProgress(
      seededBook,
      'epubcfi(/6/8!/4/2)',
      '//body/DocFragment[4]/body/p[1]',
      0.4,
      40,
    );
    await setPreferences(
      new Map([
        [`readerBookmarks:${seededBook.id}`, '[{"id":"bm-restart"}]'],
        [`readerAnnotations:${seededBook.id}`, '[{"id":"ann-restart"}]'],
      ]),
    );

    const batch2Stall = deferred<void>();
    let currentS1ChapterId = 11;
    let currentS1FileId = 101;
    let currentS1AddedUtc = '2026-09-10T00:00:00.000Z';
    let stallSeries9 = true;
    const detailSeriesCalls: number[] = [];
    const uploadedPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Reader/progress') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (body.chapterId !== currentS1ChapterId) {
          return jsonResponse({ message: 'Chapter replaced on server' }, 400);
        }
        uploadedPayloads.push(body);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(
          url.searchParams.get('PageNumber') ?? url.searchParams.get('pageNumber') ?? '1',
        );
        if (pageNumber !== 1) return jsonResponse([]);
        return jsonResponse(
          Array.from({ length: 9 }, (_, idx) => {
            const seriesId = idx + 1;
            return {
              id: seriesId,
              libraryId: 1,
              name: seriesId === 1 ? 'Hainish Cycle' : `Series ${seriesId}`,
              format: 3,
              pages: 100,
              pagesRead: 0,
              created: '2026-09-01T00:00:00.000Z',
              latestReadDate: '0001-01-01T00:00:00',
              lastChapterAddedUtc: seriesId === 1 ? currentS1AddedUtc : '2026-09-10T00:00:00.000Z',
            };
          }),
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        detailSeriesCalls.push(seriesId);
        if (seriesId === 9 && stallSeries9) {
          await batch2Stall.promise;
        }
        if (seriesId === 1) {
          return jsonResponse({
            volumes: [
              {
                id: 1,
                chapters: [
                  {
                    id: currentS1ChapterId,
                    volumeId: 1,
                    title: seededBook.title,
                    titleName: seededBook.title,
                    writers: [{ name: 'Ursula K. Le Guin' }],
                    pages: 100,
                    pagesRead: 0,
                    format: 3,
                    files: [
                      {
                        id: currentS1FileId,
                        format: 3,
                        extension: '.epub',
                        bytes: 2048,
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Series ${seriesId}`,
                  titleName: `Series ${seriesId}`,
                  pages: 100,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId * 100, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    // First session: Batch 1 commits chapter 11 while Batch 2 (Series 9) is still in flight, then app force-stops
    const firstMount = await mountLibrary();
    await waitForCondition(async () => {
      const books = await getBooks(server.id);
      return (
        books.some((item) => item.id === 'server-1:1:11') &&
        (await getSeriesSyncState(server.id)).fingerprints.size === 8
      );
    });

    const idx = mountedInstances.indexOf(firstMount.instance);
    if (idx !== -1) mountedInstances.splice(idx, 1);
    await unmount(firstMount.instance);
    firstMount.target.remove();
    batch2Stall.resolve();

    // While stopped, Kavita rescans Series 1 again to chapter 12
    currentS1ChapterId = 12;
    currentS1FileId = 102;
    currentS1AddedUtc = '2026-09-12T00:00:00.000Z';
    stallSeries9 = false;
    detailSeriesCalls.length = 0;

    // Reopen Turnleaf: fetches only changed Series 1 & unfinished Series 9, remaps without duplicates, and flushes chapter 12
    const secondMount = await mountLibrary();
    await waitForCondition(
      async () =>
        (await getSeriesSyncState(server.id)).fingerprints.size === 9 &&
        (await getPendingSync(server.id)).length === 0,
    );
    await waitForCondition(() => Boolean(secondMount.target.textContent?.includes('9 of 9 books')));

    expect([...detailSeriesCalls].sort((a, b) => a - b)).toEqual([1, 9]);
    const finalBooks = await getBooks(server.id);
    const series1Books = finalBooks.filter((item) => item.seriesId === 1);
    expect(series1Books).toHaveLength(1);
    expect(series1Books[0]).toMatchObject({
      id: 'server-1:1:12',
      chapterId: 12,
      fileId: 102,
      remoteAvailable: true,
      downloadPath: 'books/book-1.epub',
    });
    expect(uploadedPayloads).toEqual([
      expect.objectContaining({
        seriesId: 1,
        chapterId: 12,
      }),
    ]);
    const prefs = await getPreferences([
      'readerBookmarks:server-1:1:12',
      'readerAnnotations:server-1:1:12',
    ]);
    expect(prefs.get('readerBookmarks:server-1:1:12')).toBe('[{"id":"bm-restart"}]');
    expect(prefs.get('readerAnnotations:server-1:1:12')).toBe('[{"id":"ann-restart"}]');
  });

  it('leaves local books and saved fingerprints unchanged for partial or failed series details inside a progressive batch', async () => {
    const priorFp2: SeriesFingerprint = {
      seriesId: 2,
      libraryId: 1,
      name: 'Series 2',
      format: 3,
      pages: 100,
      pagesRead: 0,
      created: '2026-09-01T00:00:00.000Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-09-01T00:00:00.000Z',
    };
    const priorFp3: SeriesFingerprint = {
      ...priorFp2,
      seriesId: 3,
      name: 'Series 3',
    };
    const localS2Book: BookRecord = {
      ...seededBook,
      id: 'server-1:2:20',
      seriesId: 2,
      volumeId: 2,
      chapterId: 20,
      title: 'Series 2 Local Book',
      series: 'Series 2',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const localS3Book: BookRecord = {
      ...seededBook,
      id: 'server-1:3:30',
      seriesId: 3,
      volumeId: 3,
      chapterId: 30,
      title: 'Series 3 Local Book',
      series: 'Series 3',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    await reconcileBooks(server.id, [seededBook, localS2Book, localS3Book], {
      preserveMissing: false,
      seriesFingerprints: [priorFp2, priorFp3],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(
          url.searchParams.get('PageNumber') ?? url.searchParams.get('pageNumber') ?? '1',
        );
        if (pageNumber !== 1) return jsonResponse([]);
        return jsonResponse([
          {
            id: 1,
            libraryId: 1,
            name: 'Hainish Cycle',
            format: 3,
            pages: 120,
            pagesRead: 0,
            created: '2026-09-01T00:00:00.000Z',
            latestReadDate: '0001-01-01T00:00:00',
            lastChapterAddedUtc: '2026-09-10T00:00:00.000Z',
          },
          {
            id: 2,
            libraryId: 1,
            name: 'Series 2',
            format: 3,
            pages: 250,
            pagesRead: 0,
            created: '2026-09-01T00:00:00.000Z',
            latestReadDate: '0001-01-01T00:00:00',
            lastChapterAddedUtc: '2026-09-10T00:00:00.000Z',
          },
          {
            id: 3,
            libraryId: 1,
            name: 'Series 3',
            format: 3,
            pages: 300,
            pagesRead: 0,
            created: '2026-09-01T00:00:00.000Z',
            latestReadDate: '0001-01-01T00:00:00',
            lastChapterAddedUtc: '2026-09-10T00:00:00.000Z',
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 1) {
          return jsonResponse({
            volumes: [
              {
                id: 1,
                chapters: [
                  {
                    id: 11,
                    volumeId: 1,
                    title: seededBook.title,
                    titleName: seededBook.title,
                    writers: [{ name: 'Ursula K. Le Guin' }],
                    pages: 120,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 101, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
          });
        }
        if (seriesId === 2) {
          // Malformed specials triggers normalizeSeriesDetail incomplete=true alongside a valid volume
          return jsonResponse({
            volumes: [
              {
                id: 2,
                chapters: [
                  {
                    id: 21,
                    volumeId: 2,
                    title: 'Partial Replacement Should Be Ignored',
                    titleName: 'Partial Replacement Should Be Ignored',
                    pages: 250,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 201, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
            specials: 'corrupted-specials-list',
          });
        }
        return jsonResponse({ message: 'Service Unavailable' }, 503);
      }
      if (url.pathname.endsWith('/api/Image/series-cover')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary();
    await waitForCondition(
      async () =>
        !target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')?.disabled &&
        (await getBooks(server.id)).some((item) => item.id === 'server-1:1:11'),
    );

    const savedBooks = await getBooks(server.id);
    // Series 1 completed cleanly and remapped
    expect(savedBooks.find((item) => item.id === 'server-1:1:11')).toMatchObject({
      pages: 120,
      remoteAvailable: true,
    });
    expect(savedBooks.find((item) => item.id === seededBook.id)).toBeUndefined();

    // Series 2 (incomplete=true) and Series 3 (503) kept their exact prior local books and fingerprints
    expect(savedBooks.find((item) => item.id === localS2Book.id)).toMatchObject({
      title: 'Series 2 Local Book',
      remoteAvailable: true,
    });
    expect(savedBooks.find((item) => item.id === 'server-1:2:21')).toBeUndefined();
    expect(savedBooks.find((item) => item.id === localS3Book.id)).toMatchObject({
      title: 'Series 3 Local Book',
      remoteAvailable: true,
    });

    const syncState = await getSeriesSyncState(server.id);
    expect(syncState.fingerprints.get(1)?.pages).toBe(120);
    expect(syncState.fingerprints.get(2)).toEqual(priorFp2);
    expect(syncState.fingerprints.get(3)).toEqual(priorFp3);
  });

  it('persists the first 8-series batch immediately and coalesces a 10,000-book progressive sync into at most 41 intermediate commits', async () => {
    const catalogSize = 10_000;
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

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        const start = (pageNumber - 1) * pageSize;
        return jsonResponse(remoteCatalog.slice(start, start + pageSize));
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Book ${seriesId}`,
                  titleName: `Book ${seriesId}`,
                  pages: 200,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId * 100, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    // Clear initial seeded book so we measure a clean 10,000-book progressive sync
    await removeDownload(seededBook.id);
    await reconcileBooks(server.id, [], { preserveMissing: false });
    nativeRuntime.reconcileCalls.length = 0;

    const { target } = await mountLibrary();
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(
        refreshBtn &&
        !refreshBtn.disabled &&
        nativeRuntime.reconcileCalls.some((call) => !call.preserveMissing),
      );
    }, 45_000);

    const intermediateCommits = nativeRuntime.reconcileCalls.filter((call) => call.preserveMissing);
    const finalCommits = nativeRuntime.reconcileCalls.filter((call) => !call.preserveMissing);

    expect(intermediateCommits[0]?.count).toBe(8);
    expect(intermediateCommits.length).toBeLessThanOrEqual(41);
    expect(finalCommits).toHaveLength(1);
    expect(finalCommits[0]?.count).toBe(10_000);
    const savedBooks = await getBooks(server.id);
    expect(savedBooks.filter((item) => item.remoteAvailable !== false)).toHaveLength(10_000);
    expect(savedBooks).toHaveLength(10_000);
  }, 60_000);

  it('keeps detail requests flowing past a slow series without exceeding the request limit', async () => {
    const remoteCatalog = Array.from({ length: 32 }, (_, idx) => ({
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
    const stalledSeries = deferred<void>();
    const requested: number[] = [];
    let active = 0;
    let maxActive = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') return jsonResponse(remoteCatalog);
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        requested.push(seriesId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (seriesId === 9) await stalledSeries.promise;
        else await Promise.resolve();
        active -= 1;
        return jsonResponse({
          volumes: [
            {
              id: seriesId,
              chapters: [
                {
                  id: seriesId * 10,
                  volumeId: seriesId,
                  title: `Book ${seriesId}`,
                  titleName: `Book ${seriesId}`,
                  pages: 200,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: seriesId * 100, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse([]);
    });

    await mountLibrary();
    // Series 9 is in the second batch; the third batch (17..24) must not wait for it.
    await waitForCondition(() => requested.includes(24));
    expect(requested).not.toContain(25);
    expect((await getSeriesSyncState(server.id)).fingerprints.size).toBe(8);

    stalledSeries.resolve();
    await waitForCondition(
      async () => (await getSeriesSyncState(server.id)).fingerprints.size === 32,
    );
    expect(maxActive).toBe(8);
    expect(requested).toHaveLength(32);
  });

  it('bypasses the delta cache but skips shelf fetches on manual refresh when shelves are unchanged', async () => {
    const remoteSeries = {
      id: 1,
      libraryId: 1,
      name: seededBook.title,
      format: 3,
      pages: seededBook.pages,
      pagesRead: seededBook.pagesRead,
      created: seededBook.createdAt,
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-01-05T00:00:00Z',
    };

    await reconcileBooks(server.id, [seededBook], {
      preserveMissing: false,
      seriesFingerprints: [
        {
          seriesId: remoteSeries.id,
          libraryId: remoteSeries.libraryId,
          name: remoteSeries.name,
          format: remoteSeries.format,
          pages: remoteSeries.pages,
          pagesRead: remoteSeries.pagesRead,
          created: remoteSeries.created,
          latestReadDate: remoteSeries.latestReadDate,
          lastChapterAddedUtc: remoteSeries.lastChapterAddedUtc,
        },
      ],
    });
    await saveServerLibraries(server.id, [{ id: 1, name: 'Books', type: 2 }]);
    await saveWantToReadShelf(server.id, [1]);
    await saveReadingListShelves(server.id, [
      {
        id: 5,
        title: 'Favorites',
        promoted: false,
        items: [{ order: 0, seriesId: 1, chapterId: 10 }],
      },
    ]);
    await saveCollectionShelves(server.id, [
      { id: 9, title: 'Classics', promoted: false, seriesIds: [1] },
    ]);

    let seriesPageCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesPageCalls += 1;
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [remoteSeries] : []);
      }
      if (url.pathname === '/api/WantToRead/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [{ id: 1 }] : []);
      }
      if (url.pathname === '/api/ReadingList/lists') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(
          pageNumber === 1 ? [{ id: 5, title: 'Favorites', promoted: false }] : [],
        );
      }
      if (url.pathname === '/api/ReadingList/items') {
        return jsonResponse([{ id: 1, order: 0, seriesId: 1, chapterId: 10 }]);
      }
      if (url.pathname === '/api/Collection/all') {
        return jsonResponse([{ id: 9, title: 'Classics', promoted: false }]);
      }
      if (url.pathname === '/api/Series/all-v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [{ id: 1 }] : []);
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => seriesPageCalls >= 1);
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    nativeRuntime.getBooksCalls = 0;
    nativeRuntime.getServerShelvesCalls = 0;
    const callsBeforeRefresh = seriesPageCalls;

    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => seriesPageCalls > callsBeforeRefresh);
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    expect(nativeRuntime.getBooksCalls).toBe(1);
    expect(nativeRuntime.getServerShelvesCalls).toBe(0);
  });

  it('loads browser book synopses lazily on demand in openMenu and caches them across re-opens', async () => {
    const remoteSeries = {
      id: 1,
      libraryId: 1,
      name: seededBook.title,
      format: 3,
      pages: seededBook.pages,
      pagesRead: seededBook.pagesRead,
      created: seededBook.createdAt,
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-01-05T00:00:00Z',
    };
    await reconcileBooks(
      server.id,
      [{ ...seededBook, descriptionHtml: '<p>Dropped at save</p>' }],
      {
        preserveMissing: false,
        seriesFingerprints: [
          {
            seriesId: remoteSeries.id,
            libraryId: remoteSeries.libraryId,
            name: remoteSeries.name,
            format: remoteSeries.format,
            pages: remoteSeries.pages,
            pagesRead: remoteSeries.pagesRead,
            created: remoteSeries.created,
            latestReadDate: remoteSeries.latestReadDate,
            lastChapterAddedUtc: remoteSeries.lastChapterAddedUtc,
          },
        ],
      },
    );

    let detailCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [remoteSeries] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailCalls += 1;
        return jsonResponse({
          volumes: [
            {
              id: seededBook.volumeId,
              chapters: [
                {
                  id: seededBook.chapterId,
                  volumeId: seededBook.volumeId,
                  title: seededBook.title,
                  titleName: seededBook.title,
                  summary: '<p>Lazily loaded <strong>chapter</strong> synopsis.</p>',
                  pages: seededBook.pages,
                  pagesRead: seededBook.pagesRead,
                  format: 3,
                  files: [{ id: 100, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-actions]')));
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });
    expect(detailCalls).toBe(0);

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Lazily loaded chapter synopsis.')),
    );
    expect(detailCalls).toBe(1);

    // Close and re-open menu: synopsis comes from LRU cache without a second network request
    target.querySelector<HTMLButtonElement>('button[title="Close"]')!.click();
    await waitForCondition(() => !target.textContent?.includes('Lazily loaded chapter synopsis.'));

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    await waitForCondition(() =>
      Boolean(target.textContent?.includes('Lazily loaded chapter synopsis.')),
    );
    expect(detailCalls).toBe(1);
  });

  async function seedPrimaryServer(): Promise<ServerConfig> {
    window.localStorage.clear();
    const primaryServer: ServerConfig = {
      ...server,
      id: 'primary',
    };
    const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(primaryServer, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: primaryServer.id,
        accountKey: '1:reader',
        libraryFingerprint: createLibraryFingerprint(initialLibraries),
        libraries: initialLibraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });
    return primaryServer;
  }

  it('revalidates Issue #51 chapter deletions and edits on manual refresh while preserving offline retained chapters', async () => {
    const primaryServer = await seedPrimaryServer();

    let currentDetail: KavitaSeriesDetail = structuredClone(issue51VolumeDetail);
    let detailCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([{ ...issue51SeriesSummary }]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailCalls += 1;
        return jsonResponse(currentDetail);
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ server: primaryServer });
    await waitForCondition(() => detailCalls === 1);
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    const initialBooks = await getBooks('primary');
    expect(initialBooks.map((b) => b.id).sort()).toEqual([
      'primary:82:1406:2114',
      'primary:82:1406:2115',
      'primary:82:1407',
      'primary:82:1408',
      'primary:82:1409',
    ]);

    // Mark 1408 as downloaded locally, then delete BOTH 1407 (unretained) and 1408 (downloaded) on Kavita and edit 1409,
    // while keeping SeriesDto summary fields identical (upstream Kavita omits lastModifiedUtc).
    await markDownloaded('primary:82:1408', 'books/primary-82-1408.epub', 4096);
    const mutated = createIssue51MutatedDetail();
    currentDetail = {
      ...mutated,
      volumes: mutated.volumes.filter((vol) => !vol.chapters.some((ch) => ch.id === 1408)),
    };

    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await waitForCondition(() => detailCalls === 2);
    await waitForCondition(() =>
      Boolean(
        target.textContent?.includes(
          'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)',
        ),
      ),
    );

    const refreshedBooks = await getBooks('primary');
    expect(refreshedBooks.find((b) => b.id === 'primary:82:1407')).toBeUndefined();
    expect(refreshedBooks.find((b) => b.id === 'primary:82:1409')).toMatchObject({
      title: 'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)',
      remoteAvailable: true,
    });
    expect(refreshedBooks.find((b) => b.id === 'primary:82:1408')).toMatchObject({
      remoteAvailable: false,
      downloadStatus: 'available',
      hasLocalData: true,
    });
  });

  it('chains a full bypass refresh behind an active automatic delta refresh', async () => {
    const primaryServer = await seedPrimaryServer();

    // Pre-seed local catalog + matching fingerprint so startup delta refresh sees 0 changed series
    const initialMapped = (await import('../kavita/mapper')).mapSeriesToBooks(
      'primary',
      issue51SeriesSummary,
      issue51VolumeDetail,
    );
    const initialFp = (await import('../kavita/mapper')).toSeriesFingerprint(issue51SeriesSummary);
    await reconcileBooks('primary', initialMapped, {
      seriesFingerprints: [initialFp],
    });

    const releaseStartupSeriesList = deferred<void>();
    let seriesListCalls = 0;
    let detailCalls = 0;
    const mutatedDetail = createIssue51MutatedDetail();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesListCalls += 1;
        if (seriesListCalls === 1) {
          await releaseStartupSeriesList.promise;
        }
        return jsonResponse([{ ...issue51SeriesSummary }]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailCalls += 1;
        return jsonResponse(mutatedDetail);
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ server: primaryServer });
    await waitForCondition(() => seriesListCalls === 1);

    // Trigger manual refresh via empty/alert or component while startup delta refresh is still in flight:
    // the Refresh library button is disabled while refreshing, so verify alert/programmatic refresh() or
    // trigger a reconnect delta refresh and queue manual refresh before reconnect starts/finishes.
    // Wait for startup delta refresh to complete with 0 detailCalls first, then start a slow reconnect delta refresh!
    releaseStartupSeriesList.resolve();
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });
    expect(detailCalls).toBe(0);

    // Now block a reconnect delta refresh BEFORE its /api/Series/v2 resolves, and click "Refresh library" right as reconnect starts!
    const releaseReconnectSeriesList = deferred<void>();
    const enteredReconnectSeriesList = deferred<void>();
    seriesListCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        seriesListCalls += 1;
        if (seriesListCalls === 1) {
          enteredReconnectSeriesList.resolve();
          await releaseReconnectSeriesList.promise;
        }
        return jsonResponse([{ ...issue51SeriesSummary }]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailCalls += 1;
        return jsonResponse(mutatedDetail);
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    for (const listener of [...networkListeners]) {
      listener({ connected: false, connectionType: 'none' });
    }
    window.dispatchEvent(new Event('offline'));
    flushSync();

    // Grab the enabled manual Refresh button before reconnect disables it, or invoke click right after online event before flush:
    const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!;
    networkConnected = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    for (const listener of [...networkListeners]) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    window.dispatchEvent(new Event('online'));
    await enteredReconnectSeriesList.promise;
    // Remove disabled attribute in DOM to simulate an overlapping manual refresh() call while delta refreshWork is active
    refreshBtn.disabled = false;
    refreshBtn.click();
    flushSync();

    releaseReconnectSeriesList.resolve();
    await waitForCondition(() => seriesListCalls >= 2 && detailCalls === 1);
    await waitForCondition(async () => {
      const saved = await getBooks('primary');
      return !saved.some((b) => b.id === 'primary:82:1407');
    });

    const savedAfterChain = await getBooks('primary');
    expect(savedAfterChain.find((b) => b.id === 'primary:82:1407')).toBeUndefined();
    expect(savedAfterChain.find((b) => b.id === 'primary:82:1409')?.title).toBe(
      'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)',
    );
  });

  it.each([
    [400, 'EpubTransferError'],
    [404, 'EpubTransferError'],
    [400, 'KavitaError'],
    [404, 'KavitaError'],
  ] as const)(
    'revalidates series on HTTP %i (%s) download error, evicts unretained ghost chapters, preserves retained chapters, and updates Continue Reading',
    async (downloadErrorStatus, errorKind) => {
      const primaryServer = await seedPrimaryServer();

      // Both parts of multi-file Vol 3 (1406:2114 and local-only 1406:2115) are completed, so Continue Reading initially selects Vol 5 (1407)
      const initialDetail = structuredClone(issue51VolumeDetail);
      initialDetail.volumes[0]!.chapters[0]!.pagesRead = 5;
      initialDetail.volumes[0]!.chapters[0]!.lastReadingProgressUtc = '2026-09-10T10:00:00Z';
      const seededBooks = mapSeriesToBooks('primary', issue51SeriesSummary, initialDetail);
      await reconcileBooks('primary', seededBooks, { preserveMissing: false });
      const secondPart = seededBooks.find((b) => b.id === 'primary:82:1406:2115')!;
      await markBookCompleted(secondPart);

      let currentDetail: KavitaSeriesDetail = initialDetail;
      let seriesListCalls = 0;
      let detailCalls = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Series/v2') {
          seriesListCalls += 1;
          return jsonResponse([{ ...issue51SeriesSummary }]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          detailCalls += 1;
          return jsonResponse(currentDetail);
        }
        if (url.pathname === '/api/Reader/get-progress') {
          return jsonResponse({
            libraryId: 1,
            seriesId: 82,
            volumeId: 189,
            chapterId: 1407,
            pageNum: 0,
            bookScrollId: null,
          });
        }
        if (url.pathname.startsWith('/api/Image/')) {
          return new Response(new Blob(['cover']), { status: 200 });
        }
        return jsonResponse({});
      });

      const { target } = await mountLibrary({ server: primaryServer });
      await waitForCondition(() => detailCalls === 1);
      await waitForCondition(() =>
        Boolean(target.querySelector('[data-book-id="primary:82:1407"]')),
      );

      // Retain Vol 7 (1408) with a local bookmark and delete BOTH Vol 5 (1407, unretained) and Vol 7 (1408, retained) on Kavita,
      // while editing Vol 6 (1409) so Continue Reading advances from deleted Vol 5 (1407) -> Vol 6 (Revised Edition) (1409)!
      await setPreference(
        'readerBookmarks:primary:82:1408',
        '[{"id":"bm-keep","cfi":"epubcfi(/6/2)"}]',
      );
      const mutated = createIssue51MutatedDetail();
      mutated.volumes[0]!.chapters[0]!.pagesRead = 5;
      mutated.volumes[0]!.chapters[0]!.lastReadingProgressUtc = '2026-09-10T10:00:00Z';
      currentDetail = {
        ...mutated,
        volumes: mutated.volumes.filter((vol) => !vol.chapters.some((ch) => ch.id === 1408)),
      };

      vi.mocked(downloadEpub).mockRejectedValueOnce(
        errorKind === 'EpubTransferError'
          ? new EpubTransferError(downloadErrorStatus, false)
          : new KavitaError('Missing chapter', 'server', downloadErrorStatus),
      );

      // Confirm Continue Reading hero card currently offers Vol 5 (primary:82:1407)
      const getContinueCard = () =>
        target.querySelector<HTMLButtonElement>('[data-continue-reading]');
      expect(getContinueCard()?.querySelector('[data-continue-title]')?.textContent?.trim()).toBe(
        'The Seven Great Monarchies Of The Ancient Eastern World, Vol 5',
      );

      const priorSeriesListCalls = seriesListCalls;
      getContinueCard()!.click();
      flushSync();

      // Single-series recovery calls getSeriesDetail(82) WITHOUT paginating /api/Series/v2
      await waitForCondition(() => detailCalls === 2);
      await waitForCondition(async () => {
        const saved = await getBooks('primary');
        return !saved.some((b) => b.id === 'primary:82:1407');
      });

      expect(seriesListCalls).toBe(priorSeriesListCalls);

      // Series 82 fingerprint was deleted so next delta refresh will also re-verify SeriesDto
      const syncStateAfterError = await getSeriesSyncState('primary');
      expect(syncStateAfterError.fingerprints.has(82)).toBe(false);

      // Retained Vol 7 (1408) stays available offline with remoteAvailable: false
      const savedBooks = await getBooks('primary');
      expect(savedBooks.find((b) => b.id === 'primary:82:1408')).toMatchObject({
        remoteAvailable: false,
        hasLocalData: true,
      });

      // Ghost chapter 1407 is gone, 1409 is updated, and Continue Reading now offers Vol 6 (Revised Edition) (1409)
      await waitForCondition(
        () =>
          target.querySelector('[data-book-id="primary:82:1407"]') === null &&
          getContinueCard()?.querySelector('[data-continue-title]')?.textContent?.trim() ===
            'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)',
      );
      const alertBanner = target.querySelector('[data-banner="download-failure"]');
      expect(alertBanner).not.toBeNull();
      const retryBtn = Array.from(alertBanner!.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Retry download'),
      );
      expect(retryBtn?.disabled).toBe(true);
    },
  );

  it('cleans up missingSeriesIds while keeping offline retained chapters when series-detail returns 404 after download 404', async () => {
    const primaryServer = await seedPrimaryServer();

    let seriesDeleted = false;
    let detailCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([{ ...issue51SeriesSummary }]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailCalls += 1;
        if (seriesDeleted) {
          return new Response('Series not found', { status: 404 });
        }
        return jsonResponse(issue51VolumeDetail);
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return new Response('Not Found', { status: 404 });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const { target } = await mountLibrary({ server: primaryServer });
    await waitForCondition(() => detailCalls === 1);
    await waitForCondition(() =>
      Boolean(target.querySelector('[data-book-id="primary:82:1407"] [data-book-open]')),
    );

    // Retain 1408 with a local bookmark; delete the entire series on Kavita
    await setPreference(
      'readerBookmarks:primary:82:1408',
      '[{"id":"bm-82-1408","cfi":"epubcfi(/6/4)"}]',
    );
    seriesDeleted = true;
    vi.mocked(downloadEpub).mockRejectedValueOnce(new EpubTransferError(404, false));

    target
      .querySelector<HTMLButtonElement>('[data-book-id="primary:82:1407"] [data-book-open]')!
      .click();
    flushSync();

    await waitForCondition(() => detailCalls === 2);
    await waitForCondition(async () => {
      const saved = await getBooks('primary');
      return saved.length === 1 && saved[0]?.id === 'primary:82:1408';
    });

    const remaining = await getBooks('primary');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      id: 'primary:82:1408',
      remoteAvailable: false,
      hasLocalData: true,
    });
    expect((await getSeriesSyncState('primary')).fingerprints.has(82)).toBe(false);
  });

  it('selectively fetches /api/Series/metadata for OPF-sparse EPUBs, populates card authors, Author filters, and Book Actions synopses, skips unchanged series on delta refresh, and re-fetches on manual forceFull refresh', async () => {
    const primaryServer = await seedPrimaryServer();

    const sparseSeries: KavitaSeries = {
      id: 101,
      libraryId: 1,
      name: 'Sparse OPF Chronicles',
      format: 3,
      pages: 220,
      pagesRead: 0,
      created: '2026-09-02T00:00:00Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-09-02T00:00:00Z',
      coverImage: 'series-101.webp',
      hasCoverImage: true,
    };
    const completeSeries: KavitaSeries = {
      id: 102,
      libraryId: 1,
      name: 'Embedded OPF Anthology',
      format: 3,
      pages: 180,
      pagesRead: 0,
      created: '2026-09-03T00:00:00Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-09-03T00:00:00Z',
      coverImage: 'series-102.webp',
      hasCoverImage: true,
    };

    let sparseWriterName = 'N. K. Jemisin';
    let sparseSynopsisHtml = '<p>Curated <em>Fifth Season</em> synopsis from Kavita Web.</p>';
    let sparseChapterLastModifiedUtc = '2026-09-02T00:00:00Z';
    const detailRequestedIds: number[] = [];
    const metadataRequestedIds: number[] = [];

    const mockKavitaFetch = () =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/Library/libraries') {
          return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
        }
        if (url.pathname === '/api/Series/v2') {
          return jsonResponse([{ ...sparseSeries }, { ...completeSeries }]);
        }
        if (url.pathname === '/api/Series/series-detail') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          detailRequestedIds.push(seriesId);
          if (seriesId === 101) {
            return jsonResponse({
              volumes: [
                {
                  id: 1010,
                  number: 1,
                  minNumber: 1,
                  chapters: [
                    {
                      id: 5001,
                      volumeId: 1010,
                      title: 'The Fifth Season',
                      titleName: 'The Fifth Season',
                      writers: [],
                      summary: '',
                      pages: 220,
                      pagesRead: 0,
                      format: 3,
                      coverImage: 'chapter-5001.webp',
                      hasCoverImage: true,
                      lastModifiedUtc: sparseChapterLastModifiedUtc,
                      files: [{ id: 9001, format: 3, extension: '.epub', bytes: 4096 }],
                    },
                  ],
                },
              ],
            });
          }
          return jsonResponse({
            volumes: [
              {
                id: 1020,
                number: 1,
                minNumber: 1,
                chapters: [
                  {
                    id: 5002,
                    volumeId: 1020,
                    title: 'Parable of the Sower',
                    titleName: 'Parable of the Sower',
                    writers: [{ name: 'Octavia E. Butler' }],
                    summary: '<p>Chapter-embedded OPF synopsis.</p>',
                    pages: 180,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 9002, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          });
        }
        if (url.pathname === '/api/Series/metadata') {
          const seriesId = Number(url.searchParams.get('seriesId'));
          metadataRequestedIds.push(seriesId);
          if (seriesId === 101) {
            return jsonResponse({
              id: 1,
              seriesId: 101,
              summary: sparseSynopsisHtml,
              writers: [{ name: sparseWriterName }],
            });
          }
          return jsonResponse({
            id: 2,
            seriesId: 102,
            summary: '<p>Series summary that should never be fetched or override chapter.</p>',
            writers: [{ name: 'Wrong Series Author' }],
          });
        }
        if (url.pathname.startsWith('/api/Image/')) {
          return new Response(new Blob(['cover']), { status: 200 });
        }
        return jsonResponse([]);
      });

    mockKavitaFetch();

    const firstMount = await mountLibrary({ server: primaryServer });
    await waitForCondition(() =>
      Boolean(firstMount.target.querySelector('[data-book-id="primary:101:5001"]')),
    );
    await waitForCondition(() => {
      const refreshBtn = firstMount.target.querySelector<HTMLButtonElement>(
        '[aria-label="Refresh library"]',
      );
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    // Both EPUB series 101 and 102 fetch /api/Series/metadata so genres/tags are synced; OPF-complete series 102 keeps chapter author/summary
    expect(detailRequestedIds.sort((a, b) => a - b)).toEqual([101, 102]);
    expect(metadataRequestedIds.sort((a, b) => a - b)).toEqual([101, 102]);

    // Card renders curated SeriesMetadataDto author, and OPF-complete book preserves chapter author
    const sparseCard = firstMount.target.querySelector<HTMLElement>(
      '[data-book-id="primary:101:5001"]',
    )!;
    expect(sparseCard.textContent).toContain('N. K. Jemisin');
    const completeCard = firstMount.target.querySelector<HTMLElement>(
      '[data-book-id="primary:102:5002"]',
    )!;
    expect(completeCard.textContent).toContain('Octavia E. Butler');

    // Author filter combobox includes curated SeriesMetadataDto writer
    const filterToggle = firstMount.target.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    );
    if (filterToggle && filterToggle.getAttribute('aria-expanded') === 'false') {
      filterToggle.click();
      flushSync();
    }
    const authorInput = firstMount.target.querySelector<HTMLInputElement>(
      'input[aria-label="Author"], button[aria-label^="Author"]',
    );
    if (authorInput) {
      authorInput.focus();
      authorInput.click();
      flushSync();
      expect(firstMount.target.textContent).toContain('N. K. Jemisin');
      expect(firstMount.target.textContent).toContain('Octavia E. Butler');
    }

    // Book Actions dialog renders curated SeriesMetadataDto synopsis
    sparseCard.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    await waitForCondition(() =>
      Boolean(
        firstMount.target
          .querySelector('#book-actions-synopsis')
          ?.textContent?.includes('Curated Fifth Season synopsis from Kavita Web.'),
      ),
    );
    firstMount.target.querySelector<HTMLButtonElement>('button[title="Close"]')!.click();
    flushSync();

    const initialCoverKey = (await getBooks('primary')).find(
      (b) => b.id === 'primary:101:5001',
    )?.coverKey;
    expect(initialCoverKey).toBeTruthy();

    // Unmount and remount (simulating repeat launch): unchanged series_fingerprints skip both detail and metadata
    const mountedIndex = mountedInstances.indexOf(firstMount.instance);
    if (mountedIndex >= 0) mountedInstances.splice(mountedIndex, 1);
    await unmount(firstMount.instance);
    firstMount.target.remove();
    detailRequestedIds.length = 0;
    metadataRequestedIds.length = 0;

    // Server admin curates SeriesMetadataDto and uploads a new chapter cover while SeriesDto stays unchanged
    sparseWriterName = 'N. K. Jemisin (Revised)';
    sparseSynopsisHtml = '<p>Updated series synopsis after Kavita Web edit.</p>';
    sparseChapterLastModifiedUtc = '2026-09-12T15:30:00Z';

    const secondMount = await mountLibrary({ server: primaryServer });
    await waitForCondition(() => {
      const refreshBtn = secondMount.target.querySelector<HTMLButtonElement>(
        '[aria-label="Refresh library"]',
      );
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });
    expect(detailRequestedIds).toEqual([]);
    expect(metadataRequestedIds).toEqual([]);

    // Tapping header Refresh ({ forceFull: true }) bypasses series_fingerprints, updates coverKey and metadata, and refreshes metadata for both EPUB series
    secondMount.target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    flushSync();

    await waitForCondition(() => detailRequestedIds.length === 2);
    await waitForCondition(() => {
      const refreshBtn = secondMount.target.querySelector<HTMLButtonElement>(
        '[aria-label="Refresh library"]',
      );
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    expect(detailRequestedIds.sort((a, b) => a - b)).toEqual([101, 102]);
    expect(metadataRequestedIds.sort((a, b) => a - b)).toEqual([101, 102]);

    const refreshedBooks = await getBooks('primary');
    const refreshedSparse = refreshedBooks.find((b) => b.id === 'primary:101:5001')!;
    expect(refreshedSparse.author).toBe('N. K. Jemisin (Revised)');
    expect(writersOfBook(refreshedSparse)).toEqual(['N. K. Jemisin (Revised)']);
    expect(refreshedSparse.coverKey).not.toBe(initialCoverKey);

    secondMount.target
      .querySelector<HTMLButtonElement>('[data-book-id="primary:101:5001"] [data-book-actions]')!
      .click();
    await waitForCondition(() =>
      Boolean(
        secondMount.target
          .querySelector('#book-actions-synopsis')
          ?.textContent?.includes('Updated series synopsis after Kavita Web edit.'),
      ),
    );
  });

  it('logs non-auth /api/Series/metadata failures via recordRefreshDiagnostic without aborting getSeriesDetail updates', async () => {
    clearDiagnostics();
    const primaryServer = await seedPrimaryServer();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([{ ...issue51SeriesSummary }]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(createIssue51MutatedDetail());
      }
      if (url.pathname === '/api/Series/metadata') {
        return new Response('Internal Server Error', { status: 500 });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary({ server: primaryServer });
    await waitForCondition(() => Boolean(target.querySelector('[data-book-id="primary:82:1409"]')));
    await waitForCondition(() => {
      const refreshBtn = target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]');
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });

    const saved = await getBooks('primary');
    expect(saved.find((b) => b.id === 'primary:82:1409')?.title).toBe(
      'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)',
    );
    expect(target.querySelector('[data-banner="refresh-error"]')).toBeNull();

    const exported = exportDiagnostics({ appVersion: 'test', platform: 'web' });
    expect(exported).toContain('endpoint=/api/Series/metadata');
    expect(exported).toContain('status=500');
  });

  it('marks a deleted retained unread chapter remoteAvailable: false immediately on HTTP 400 download error while preserving SeriesMetadataDto on surviving chapters', async () => {
    const primaryServer = await seedPrimaryServer();
    let chapterDeletedOnServer = false;
    let metadataFetches = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          {
            id: 55,
            libraryId: 1,
            name: 'Curated Duology',
            format: 3,
            pages: 300,
            pagesRead: 0,
            created: '2026-09-05T00:00:00Z',
            latestReadDate: '0001-01-01T00:00:00',
            lastChapterAddedUtc: '2026-09-05T00:00:00Z',
          },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const volumes = [
          ...(chapterDeletedOnServer
            ? []
            : [
                {
                  id: 551,
                  number: 1,
                  minNumber: 1,
                  chapters: [
                    {
                      id: 5501,
                      volumeId: 551,
                      title: 'Book One',
                      titleName: 'Book One',
                      writers: [],
                      summary: '',
                      pages: 150,
                      pagesRead: 0,
                      format: 3,
                      files: [{ id: 8501, format: 3, extension: '.epub', bytes: 4096 }],
                    },
                  ],
                },
              ]),
          {
            id: 552,
            number: 2,
            minNumber: 2,
            chapters: [
              {
                id: 5502,
                volumeId: 552,
                title: 'Book Two',
                titleName: 'Book Two',
                writers: [],
                summary: '',
                pages: 150,
                pagesRead: 0,
                format: 3,
                files: [{ id: 8502, format: 3, extension: '.epub', bytes: 4096 }],
              },
            ],
          },
        ];
        return jsonResponse({ volumes });
      }
      if (url.pathname === '/api/Series/metadata') {
        metadataFetches += 1;
        return jsonResponse({
          id: 55,
          seriesId: 55,
          summary: '<p>Series metadata summary preserved during 400 recovery.</p>',
          writers: [{ name: 'Lois McMaster Bujold' }],
        });
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: 55,
          volumeId: 551,
          chapterId: 5501,
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary({ server: primaryServer });
    await waitForCondition(() =>
      Boolean(target.querySelector('[data-book-id="primary:55:5501"] [data-book-open]')),
    );
    expect(metadataFetches).toBe(1);

    // Save a local bookmark on unread chapter 5501 so reconcileBooks retains it with remoteAvailable: false instead of deleting local notes
    await setPreference(
      'readerBookmarks:primary:55:5501',
      '[{"id":"bm-5501","cfi":"epubcfi(/6/2)"}]',
    );
    chapterDeletedOnServer = true;
    vi.mocked(downloadEpub).mockRejectedValueOnce(new EpubTransferError(400, false));

    target
      .querySelector<HTMLButtonElement>('[data-book-id="primary:55:5501"] [data-book-open]')!
      .click();
    flushSync();

    await waitForCondition(() => metadataFetches === 2);
    await waitForCondition(async () => {
      const saved = await getBooks('primary');
      return saved.find((b) => b.id === 'primary:55:5501')?.remoteAvailable === false;
    });

    const savedAfter400 = await getBooks('primary');
    expect(savedAfter400.find((b) => b.id === 'primary:55:5501')).toMatchObject({
      remoteAvailable: false,
      hasLocalData: true,
    });
    const survivingBook = savedAfter400.find((b) => b.id === 'primary:55:5502')!;
    expect(survivingBook).toMatchObject({
      remoteAvailable: true,
      author: 'Lois McMaster Bujold',
    });
    expect(writersOfBook(survivingBook)).toEqual(['Lois McMaster Bujold']);
  });

  it('shows conflict banner and book badge while staying online, resolves without downloading, and supports Reader manual Sync on held books', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    const remoteAhead = {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    };
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteAhead,
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    let saveProgressCalls = 0;
    let getProgressCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(80)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(80));
      }
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
        return jsonResponse(remoteAhead);
      }
      if (url.pathname === '/api/Reader/progress') {
        saveProgressCalls += 1;
        return jsonResponse({});
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));

    // Library stays online, does not show offline sync error, and does not blindly upload
    expect(target.querySelector('[data-book-conflict-badge]')).not.toBeNull();
    expect(target.textContent).not.toContain('Offline');
    expect(saveProgressCalls).toBe(0);

    // Clicking Review conflict opens the conflict modal WITHOUT downloading the EPUB
    const reviewBtn = target.querySelector<HTMLButtonElement>('[data-review-conflict]')!;
    expect(reviewBtn).not.toBeNull();
    reviewBtn.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    expect(vi.mocked(downloadEpub)).not.toHaveBeenCalled();
    expect(target.textContent).toContain('Choose where to continue');

    // Choosing "Keep this device's position" acknowledges baseline, clears hold, and uploads
    const keepLocalBtn = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes("Keep this device's position"))!;
    expect(keepLocalBtn).toBeDefined();
    keepLocalBtn.click();
    flushSync();

    await waitForCondition(() => saveProgressCalls >= 1);
    await waitForCondition(() => !target.querySelector('[data-sync-conflict-banner]'));
    expect((await getSyncStatus(server.id)).conflictCount).toBe(0);

    // Re-seed a held conflict while the book is downloaded and open in Reader, then test manual Sync
    await markDownloaded(heldBook.id, 'books/lh.epub', 1024);
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/30)', '//body/p[30]', 0.3, 30);
    const secondPending = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteAhead,
        baselinePageNum: 20,
        baselineXpath: '//body/p[20]',
        baselineUpdatedAt: '2026-09-02T00:00:00.000Z',
      },
      secondPending.revision,
      secondPending.updatedAt,
    );

    // Open the book via its card (conflict modal appears -> Continue from this device -> wait, we want it open with a hold)
    // Open while hold is cleared, then apply hold while open in Reader
    const openCardBtn = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${heldBook.id}"] [data-book-open]`,
    )!;
    openCardBtn.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    const keepLocalToOpen = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes('Continue from this device'))!;
    keepLocalToOpen.click();
    flushSync();
    await waitForCondition(() => latestReaderProps?.onSyncLatest !== undefined);

    // Now simulate a new conflict hold arising while the book is open
    const stateWhileOpen = (await getReadingState(heldBook.id))!;
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/35)', '//body/p[35]', 0.35, 35);
    const thirdPending = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteAhead,
        baselinePageNum: stateWhileOpen.serverPageNum ?? null,
        baselineXpath: stateWhileOpen.serverXpath ?? null,
        baselineUpdatedAt: stateWhileOpen.serverUpdatedAt ?? null,
      },
      thirdPending.revision,
      thirdPending.updatedAt,
    );

    const getCallsBefore = getProgressCalls;
    const saveCallsBefore = saveProgressCalls;
    const synced = await latestReaderProps!.onSyncLatest!(true);
    expect(getProgressCalls).toBe(getCallsBefore + 1);
    expect(synced).toMatchObject({
      xpath: expect.stringContaining('p[80]'),
      forceConfirm: true,
    });
    expect(typeof synced?.accept).toBe('function');
    expect(typeof synced?.stay).toBe('function');

    // Choosing "Stay here" clears the conflict hold and uploads local progress
    await synced!.stay!();
    await waitForCondition(() => saveProgressCalls > saveCallsBefore);
    expect((await getSyncStatus(server.id)).conflictCount).toBe(0);
  });

  it('parks focus on the conflict dialog and locks all buttons, Escape, and Back while saving local or Kavita choices, then restores focus to book actions', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    const remoteAhead = {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    };

    const seedConflict = async () => {
      await saveServer(server);
      await reconcileBooks(server.id, [heldBook]);
      await saveRemoteProgress(
        heldBook,
        {
          libraryId: heldBook.libraryId,
          seriesId: heldBook.seriesId,
          volumeId: heldBook.volumeId,
          chapterId: heldBook.chapterId,
          pageNum: 10,
          bookScrollId: '//body/p[10]',
          lastModifiedUtc: '2026-09-01T00:00:00.000Z',
        },
        null,
      );
      await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
      const pendingItem = (await getPendingSync(server.id))[0]!;
      await markSyncConflictHold(
        heldBook.id,
        {
          remote: remoteAhead,
          baselinePageNum: 10,
          baselineXpath: '//body/p[10]',
          baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
        },
        pendingItem.revision,
        pendingItem.updatedAt,
      );
    };

    await seedConflict();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(80)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(80));
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse(remoteAhead);
      }
      if (url.pathname === '/api/Reader/progress') {
        return jsonResponse({});
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const backHandlers: Array<() => boolean> = [];
    const { target } = await mountLibrary({
      registerBackHandler: (handler) => {
        backHandlers.push(handler);
        return () => {
          const index = backHandlers.indexOf(handler);
          if (index >= 0) backHandlers.splice(index, 1);
        };
      },
    });
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));

    // --- Part 1: Continue from this device ---
    const reviewBtn = target.querySelector<HTMLButtonElement>('[data-review-conflict]')!;
    reviewBtn.focus();
    reviewBtn.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    // Persistent role="alert" region exists even before any error
    const alertRegion = dialog.querySelector<HTMLElement>('[role="alert"]');
    expect(alertRegion).not.toBeNull();
    expect(alertRegion?.textContent?.trim()).toBe('');

    let releaseLocalSave!: () => void;
    nativeRuntime.acknowledgeConflictBaselineGate = () =>
      new Promise<void>((resolve) => {
        releaseLocalSave = resolve;
      });

    const keepLocalBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes("Keep this device's position"),
    )!;
    keepLocalBtn.focus();
    keepLocalBtn.click();
    flushSync();

    // Focus must stay on dialog container (never document.body) and all 4 buttons must be disabled
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement).not.toBe(document.body);
    const allButtonsWhileSavingLocal = [...dialog.querySelectorAll<HTMLButtonElement>('button')];
    expect(allButtonsWhileSavingLocal).toHaveLength(4);
    expect(allButtonsWhileSavingLocal.every((btn) => btn.disabled)).toBe(true);

    // Escape and Android Back must be ignored while saving
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(backHandlers.at(-1)?.()).toBe(true);
    flushSync();
    expect(target.querySelector('[role="dialog"]')).not.toBeNull();

    await waitForCondition(() => Boolean(releaseLocalSave));
    releaseLocalSave();
    nativeRuntime.acknowledgeConflictBaselineGate = null;

    await waitForCondition(() => !target.querySelector('[role="dialog"]'));
    await waitForCondition(() => !target.querySelector('[data-sync-conflict-banner]'));
    const bookActionsBtn = target.querySelector<HTMLButtonElement>(
      `article[data-book-id="${heldBook.id}"] [data-book-actions]`,
    )!;
    await waitForCondition(() => document.activeElement === bookActionsBtn);
    expect(document.activeElement).toBe(bookActionsBtn);

    // --- Part 2: Continue from Kavita ---
    await seedConflict();
    // Trigger sync status refresh by clicking Refresh
    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    );
    refreshBtn?.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));

    const reviewBtn2 = target.querySelector<HTMLButtonElement>('[data-review-conflict]')!;
    reviewBtn2.focus();
    reviewBtn2.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    const dialog2 = target.querySelector<HTMLElement>('[role="dialog"]')!;

    let releaseRemoteSave!: () => void;
    nativeRuntime.acceptRemoteProgressGate = () =>
      new Promise<void>((resolve) => {
        releaseRemoteSave = resolve;
      });

    const keepKavitaBtn = [...dialog2.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes("Use Kavita's position"),
    )!;
    keepKavitaBtn.focus();
    keepKavitaBtn.click();
    flushSync();

    await waitForCondition(() => Boolean(releaseRemoteSave));
    await waitForCondition(() =>
      [...dialog2.querySelectorAll<HTMLButtonElement>('button')].every((btn) => btn.disabled),
    );
    expect(document.activeElement).toBe(dialog2);
    expect(document.activeElement).not.toBe(document.body);
    expect(keepKavitaBtn.getAttribute('aria-busy')).toBe('true');

    // Escape and Android Back ignored while saving Kavita choice
    dialog2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(backHandlers.at(-1)?.()).toBe(true);
    flushSync();
    expect(target.querySelector('[role="dialog"]')).not.toBeNull();

    releaseRemoteSave();
    nativeRuntime.acceptRemoteProgressGate = null;

    await waitForCondition(() => !target.querySelector('[role="dialog"]'));
    await waitForCondition(() => !target.querySelector('[data-sync-conflict-banner]'));
    const bookActionsBtn2 = target.querySelector<HTMLButtonElement>(
      `article[data-book-id="${heldBook.id}"] [data-book-actions]`,
    )!;
    await waitForCondition(() => document.activeElement === bookActionsBtn2);
    expect(document.activeElement).toBe(bookActionsBtn2);
  });

  it('announces conflictError in persistent alert region and keeps focus inside dialog when local state changes before Kavita adoption', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    const remoteAhead = {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteAhead,
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(80)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(80));
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));
    target.querySelector<HTMLButtonElement>('[data-review-conflict]')!.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    const alertRegion = dialog.querySelector<HTMLElement>('[data-conflict-error][role="alert"]')!;
    expect(alertRegion.textContent?.trim()).toBe('');

    // Mutate local progress underneath so continueFromKavita detects a changed local position
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/35)', '//body/p[35]', 0.35, 35);

    const keepKavitaBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes("Use Kavita's position"),
    )!;
    keepKavitaBtn.focus();
    keepKavitaBtn.click();
    flushSync();

    await waitForCondition(() => (alertRegion.textContent?.trim().length ?? 0) > 0);
    expect(alertRegion.textContent).toContain('local reading position changed');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('shows busy state, blocks duplicate clicks, announces error, and preserves trigger focus when remote conflict lookup fails or is offline', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    // Held conflict with NO cached remote progress (remote: null in storage)
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: null as unknown as Parameters<typeof markSyncConflictHold>[1]['remote'],
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    let getProgressCalls = 0;
    let releaseProgressFetch!: () => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(10)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(10));
      }
      if (url.pathname === '/api/Reader/get-progress') {
        getProgressCalls += 1;
        if (getProgressCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseProgressFetch = resolve;
          });
        }
        return new Response('server error', { status: 500 });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));

    const reviewBtn = target.querySelector<HTMLButtonElement>('[data-review-conflict]')!;
    reviewBtn.focus();
    reviewBtn.click();
    flushSync();

    await waitForCondition(() => getProgressCalls === 1);
    expect(reviewBtn.getAttribute('aria-busy')).toBe('true');
    expect(reviewBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(reviewBtn);

    // Duplicate click while lookup is in flight must be ignored
    reviewBtn.click();
    flushSync();
    expect(getProgressCalls).toBe(1);

    // Network/server failure announces error in conflict-review-error banner and keeps focus on trigger button
    releaseProgressFetch();
    await waitForCondition(() => {
      const banner = target.querySelector<HTMLElement>('[data-banner="conflict-review-error"]');
      return Boolean(banner?.textContent?.includes('Could not load Kavita progress right now.'));
    });
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(reviewBtn);

    // Offline attempt announces offline error without calling fetch and keeps focus on trigger button
    const callsBeforeOffline = getProgressCalls;
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();
    reviewBtn.focus();
    reviewBtn.click();
    flushSync();
    await waitForCondition(() => {
      const banner = target.querySelector<HTMLElement>('[data-banner="conflict-review-error"]');
      return Boolean(
        banner?.textContent?.includes('Could not load Kavita progress while offline.'),
      );
    });
    expect(getProgressCalls).toBe(callsBeforeOffline);
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(reviewBtn);
  });

  it('prevents conflictDialog from mounting when Settings opens during a pending reviewHeldConflict call', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    const remoteAhead = {
      libraryId: heldBook.libraryId,
      seriesId: heldBook.seriesId,
      volumeId: heldBook.volumeId,
      chapterId: heldBook.chapterId,
      pageNum: 80,
      bookScrollId: '//body/p[80]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: null as unknown as Parameters<typeof markSyncConflictHold>[1]['remote'],
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    let resolveProgressFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(10)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(10));
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return new Promise<Response>((resolve) => {
          resolveProgressFetch = resolve;
        });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));

    const reviewBtn = target.querySelector<HTMLButtonElement>('[data-review-conflict]')!;
    reviewBtn.click();
    flushSync();
    await waitForCondition(() => Boolean(resolveProgressFetch));

    // User opens Settings while reviewHeldConflict is still fetching remote progress
    const settingsBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    settingsBtn.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('#library-settings-title')));

    // Now the in-flight getProgress resolves; conflictDialog MUST NOT mount
    resolveProgressFetch(jsonResponse(remoteAhead));
    await new Promise((resolve) => setTimeout(resolve, 25));
    flushSync();

    expect(target.querySelector('#sync-conflict-title')).toBeNull();
    expect(target.querySelector('#library-settings-title')).not.toBeNull();

    // Close Settings, start another pending reviewHeldConflict, and open Book Actions mid-flight
    const closeSettingsBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Close settings"]',
    )!;
    closeSettingsBtn.click();
    flushSync();
    await waitForCondition(() => !target.querySelector('#library-settings-title'));

    let resolveSecondFetch!: (response: Response) => void;
    resolveProgressFetch = undefined as unknown as (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        return new Promise<Response>((resolve) => {
          resolveSecondFetch = resolve;
        });
      }
      return jsonResponse([]);
    });

    reviewBtn.click();
    flushSync();
    await waitForCondition(() => Boolean(resolveSecondFetch));

    const bookActionsBtn = target.querySelector<HTMLButtonElement>(
      `article[data-book-id="${heldBook.id}"] [data-book-actions]`,
    )!;
    bookActionsBtn.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('#book-actions-title')));

    resolveSecondFetch(jsonResponse(remoteAhead));
    await new Promise((resolve) => setTimeout(resolve, 25));
    flushSync();

    expect(target.querySelector('#sync-conflict-title')).toBeNull();
    expect(target.querySelector('#book-actions-title')).not.toBeNull();
  });

  it('allows reviewing any conflicted book via Book Actions when multiple conflicts exist and hands off focus cleanly', async () => {
    const bookOne: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    const bookTwo: BookRecord = {
      ...seededBook,
      id: `${server.id}:2:20`,
      seriesId: 2,
      volumeId: 2,
      chapterId: 20,
      title: 'Piranesi',
      author: 'Susanna Clarke',
      pages: 100,
      pagesRead: 15,
      downloadStatus: 'none',
      downloadPath: null,
    };
    const remoteOne = {
      libraryId: bookOne.libraryId,
      seriesId: bookOne.seriesId,
      volumeId: bookOne.volumeId,
      chapterId: bookOne.chapterId,
      pageNum: 70,
      bookScrollId: '//body/p[70]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    };
    const remoteTwo = {
      libraryId: bookTwo.libraryId,
      seriesId: bookTwo.seriesId,
      volumeId: bookTwo.volumeId,
      chapterId: bookTwo.chapterId,
      pageNum: 85,
      bookScrollId: '//body/p[85]',
      lastModifiedUtc: '2026-09-03T00:00:00.000Z',
    };

    await saveServer(server);
    await reconcileBooks(server.id, [bookOne, bookTwo]);
    await saveRemoteProgress(
      bookOne,
      {
        libraryId: bookOne.libraryId,
        seriesId: bookOne.seriesId,
        volumeId: bookOne.volumeId,
        chapterId: bookOne.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveRemoteProgress(
      bookTwo,
      {
        libraryId: bookTwo.libraryId,
        seriesId: bookTwo.seriesId,
        volumeId: bookTwo.volumeId,
        chapterId: bookTwo.chapterId,
        pageNum: 15,
        bookScrollId: '//body/p[15]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(bookOne, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    await saveLocalProgress(bookTwo, 'epubcfi(/6/6!/4/40)', '//body/p[40]', 0.4, 40);
    const pendingItems = await getPendingSync(server.id);
    const pendingOne = pendingItems.find((item) => item.bookId === bookOne.id)!;
    const pendingTwo = pendingItems.find((item) => item.bookId === bookTwo.id)!;
    await markSyncConflictHold(
      bookOne.id,
      {
        remote: remoteOne,
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingOne.revision,
      pendingOne.updatedAt,
    );
    await markSyncConflictHold(
      bookTwo.id,
      {
        remote: remoteTwo,
        baselinePageNum: 15,
        baselineXpath: '//body/p[15]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingTwo.revision,
      pendingTwo.updatedAt,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(
          pageNumber === 1
            ? [
                seriesListItem(70),
                {
                  ...seriesListItem(85),
                  id: 2,
                  name: 'Piranesi',
                  localizedName: 'Piranesi',
                  sortName: 'Piranesi',
                },
              ]
            : [],
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 2) {
          return jsonResponse({
            volumes: [
              {
                id: 2,
                chapters: [
                  {
                    id: 20,
                    volumeId: 2,
                    title: 'Piranesi',
                    titleName: 'Piranesi',
                    pages: 100,
                    pagesRead: 85,
                    format: 3,
                    files: [{ id: 2, format: 3, extension: '.epub', bytes: 2048 }],
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse(seriesDetailPayload(70));
      }
      if (url.pathname === '/api/Reader/progress') {
        return jsonResponse({});
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    expect((await getSyncStatus(server.id)).conflictCount).toBe(2);

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-sync-conflict-banner]')));
    expect(target.querySelector('[data-sync-conflict-banner]')?.textContent).toContain(
      '2 books have reading conflicts',
    );

    // Open Book Actions on the second conflicted book (Piranesi)
    const bookTwoActionsBtn = target.querySelector<HTMLButtonElement>(
      `article[data-book-id="${bookTwo.id}"] [data-book-actions]`,
    )!;
    expect(bookTwoActionsBtn).not.toBeNull();
    bookTwoActionsBtn.focus();
    bookTwoActionsBtn.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('#book-actions-title')));
    const reviewConflictAction = target.querySelector<HTMLButtonElement>(
      '[data-book-action-review-conflict]',
    )!;
    expect(reviewConflictAction).not.toBeNull();
    reviewConflictAction.click();
    flushSync();

    // Book Actions closes and conflict dialog opens specifically for Piranesi
    await waitForCondition(() => Boolean(target.querySelector('#sync-conflict-title')));
    expect(target.querySelector('#book-actions-title')).toBeNull();
    expect(target.querySelector('#sync-conflict-description')?.textContent).toContain('Piranesi');

    // Cancel returns focus to Piranesi's [data-book-actions] button
    const cancelBtn = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelBtn.click();
    flushSync();

    await waitForCondition(() => !target.querySelector('#sync-conflict-title'));
    await waitForCondition(() => document.activeElement === bookTwoActionsBtn);
    expect(document.activeElement).toBe(bookTwoActionsBtn);
  });

  it('backfills genres and tags in background batches for unchanged upgraded series without re-fetching series-detail', async () => {
    const upgradedSeries = [201, 202].map((id) => ({
      id,
      libraryId: 1,
      name: `Upgraded Series ${id}`,
      format: 3,
      pages: 120,
      pagesRead: 0,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: '2026-01-10T00:00:00Z',
    }));

    await reconcileBooks(
      server.id,
      upgradedSeries.map((item) => ({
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
        seriesFingerprints: upgradedSeries.map((item) => ({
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

    const detailRequestedIds: number[] = [];
    const metadataRequestedIds: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? upgradedSeries : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        detailRequestedIds.push(Number(url.searchParams.get('seriesId')));
        return jsonResponse(seriesDetailPayload(0));
      }
      if (url.pathname === '/api/Series/metadata') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        metadataRequestedIds.push(seriesId);
        return jsonResponse({
          summary: '',
          writers: [],
          genres: [{ title: seriesId === 201 ? 'Sci-Fi' : 'Fantasy' }],
          tags: [{ title: seriesId === 201 ? 'Space Opera' : 'Epic' }],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const firstMount = await mountLibrary();
    await waitForCondition(async () => {
      const stored = (await getBooks(server.id)).filter(
        (item) => item.seriesId === 201 || item.seriesId === 202,
      );
      return (
        stored.length === 2 &&
        stored.every((item) => item.taxonomySynced === true && (item.genres?.length ?? 0) > 0)
      );
    });

    expect(detailRequestedIds).toEqual([]);
    expect(metadataRequestedIds.sort((a, b) => a - b)).toEqual([201, 202]);

    const storedAfterBackfill = await getBooks(server.id);
    expect(storedAfterBackfill.find((b) => b.seriesId === 201)).toMatchObject({
      genres: ['Sci-Fi'],
      tags: ['Space Opera'],
      taxonomySynced: true,
    });
    expect(storedAfterBackfill.find((b) => b.seriesId === 202)).toMatchObject({
      genres: ['Fantasy'],
      tags: ['Epic'],
      taxonomySynced: true,
    });

    // Unmount and remount: already-backfilled series must not re-fetch /api/Series/metadata
    const mountedIndex = mountedInstances.indexOf(firstMount.instance);
    if (mountedIndex >= 0) mountedInstances.splice(mountedIndex, 1);
    await unmount(firstMount.instance);
    firstMount.target.remove();
    metadataRequestedIds.length = 0;

    const secondMount = await mountLibrary();
    await waitForCondition(() => {
      const refreshBtn = secondMount.target.querySelector<HTMLButtonElement>(
        '[aria-label="Refresh library"]',
      );
      return Boolean(refreshBtn && !refreshBtn.disabled);
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(detailRequestedIds).toEqual([]);
    expect(metadataRequestedIds).toEqual([]);
  });

  it('expands the conflict banner for multiple held conflicts and lets readers review any book from the banner, grid/list cards, or Book Action Menu', async () => {
    const firstBook: BookRecord = {
      ...seededBook,
      id: `${server.id}:80:801`,
      seriesId: 80,
      volumeId: 800,
      chapterId: 801,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    const secondBook: BookRecord = {
      ...seededBook,
      id: `${server.id}:81:811`,
      seriesId: 81,
      volumeId: 810,
      chapterId: 811,
      title: 'Piranesi',
      author: 'Susanna Clarke',
      pages: 100,
      pagesRead: 15,
      downloadStatus: 'none',
      downloadPath: null,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [firstBook, secondBook]);

    for (const [book, localPct, remotePage] of [
      [firstBook, 0.42, 61],
      [secondBook, 0.31, 54],
    ] as const) {
      await saveRemoteProgress(
        book,
        {
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          pageNum: 10,
          bookScrollId: '//body/p[10]',
          lastModifiedUtc: '2026-09-01T00:00:00.000Z',
        },
        null,
      );
      await saveLocalProgress(
        book,
        `epubcfi(/6/6!/4/${Math.round(localPct * 100)})`,
        `//body/p[${Math.round(localPct * 100)}]`,
        localPct,
        Math.round(localPct * 100),
      );
      const pending = (await getPendingSync(server.id)).find((entry) => entry.bookId === book.id)!;
      await markSyncConflictHold(
        book.id,
        {
          remote: {
            libraryId: book.libraryId,
            seriesId: book.seriesId,
            volumeId: book.volumeId,
            chapterId: book.chapterId,
            pageNum: remotePage,
            bookScrollId: `//body/p[${remotePage}]`,
            lastModifiedUtc: '2026-09-02T00:00:00.000Z',
          },
          baselinePageNum: 10,
          baselineXpath: '//body/p[10]',
          baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
        },
        pending.revision,
        pending.updatedAt,
      );
    }

    let saveProgressCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(
          pageNumber === 1
            ? [
                { ...seriesListItem(80), name: firstBook.title },
                { ...seriesListItem(81), name: secondBook.title },
              ]
            : [],
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        if (seriesId === 81) {
          return jsonResponse({
            ...seriesDetailPayload(81),
            volumes: [
              {
                ...seriesDetailPayload(81).volumes[0]!,
                chapters: [
                  {
                    ...seriesDetailPayload(81).volumes[0]!.chapters[0]!,
                    id: 811,
                    title: secondBook.title,
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse({
          ...seriesDetailPayload(80),
          volumes: [
            {
              ...seriesDetailPayload(80).volumes[0]!,
              chapters: [
                {
                  ...seriesDetailPayload(80).volumes[0]!.chapters[0]!,
                  id: 801,
                  title: firstBook.title,
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Reader/progress') {
        saveProgressCalls += 1;
        return jsonResponse({});
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => target.querySelectorAll('[data-sync-conflict-item]').length === 2);

    const banner = target.querySelector('[data-sync-conflict-banner]')!;
    expect(banner.textContent).toContain('2 books have reading conflicts pausing sync.');
    expect(banner.textContent).toContain(firstBook.title);
    expect(banner.textContent).toContain(secondBook.title);

    // Click Review for the SECOND book directly from the expanded banner
    const secondReviewBtn = target.querySelector<HTMLButtonElement>(
      `[data-review-conflict="${CSS.escape(secondBook.id)}"]`,
    )!;
    expect(secondReviewBtn).not.toBeNull();
    secondReviewBtn.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    const dialog = target.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(secondBook.title);
    expect(dialog.textContent).toContain("Keep this device's position");
    expect(dialog.textContent).toContain("Use Kavita's position");
    expect(dialog.textContent).not.toContain('Continue from this device');

    // Close dialog via Cancel
    const cancelBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Cancel'),
    )!;
    cancelBtn.click();
    flushSync();
    await waitForCondition(() => !target.querySelector('[role="dialog"]'));

    // Click interactive Conflict pill button on the second book's GRID card
    const secondGridBadge = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${CSS.escape(secondBook.id)}"] button[data-book-conflict-badge]`,
    )!;
    expect(secondGridBadge).not.toBeNull();
    secondGridBadge.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    expect(target.querySelector('[role="dialog"]')?.textContent).toContain(secondBook.title);
    const closeBtn = target.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Close"]',
    )!;
    closeBtn.click();
    flushSync();
    await waitForCondition(() => !target.querySelector('[role="dialog"]'));

    // Switch to LIST view and click the interactive Conflict pill button on the second book's list card
    const listViewBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'List',
    )!;
    listViewBtn.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.querySelector(`.library-list-card button[data-book-conflict-badge]`)),
    );
    const secondListBadge = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${CSS.escape(secondBook.id)}"] button[data-book-conflict-badge]`,
    )!;
    secondListBadge.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    expect(target.querySelector('[role="dialog"]')?.textContent).toContain(secondBook.title);
    target.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!.click();
    flushSync();
    await waitForCondition(() => !target.querySelector('[role="dialog"]'));

    // Open Book Action Menu for the second book and select Review conflict
    const secondMenuBtn = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${CSS.escape(secondBook.id)}"] [data-book-actions]`,
    )!;
    secondMenuBtn.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.querySelector('[data-book-action-review-conflict]')),
    );
    expect(target.querySelector('[data-book-actions-conflict-summary]')?.textContent).toContain(
      'Reading conflict paused sync',
    );
    const menuReviewBtn = target.querySelector<HTMLButtonElement>(
      '[data-book-action-review-conflict]',
    )!;
    menuReviewBtn.click();
    flushSync();

    await waitForCondition(() =>
      Boolean(
        target
          .querySelector('[role="dialog"]')
          ?.textContent?.includes("Keep this device's position"),
      ),
    );
    expect(target.querySelector('[role="dialog"]')?.textContent).toContain(secondBook.title);

    // Resolve the second book and verify the banner collapses back to the single-conflict layout for the first book
    const keepLocalBtn = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes("Keep this device's position"))!;
    keepLocalBtn.click();
    flushSync();

    await waitForCondition(() => saveProgressCalls >= 1);
    await waitForCondition(() => target.querySelectorAll('[data-sync-conflict-item]').length === 0);
    expect(target.querySelector('[data-sync-conflict-banner]')?.textContent).toContain(
      `Reading conflict paused sync for ${firstBook.title}.`,
    );
    expect((await getSyncStatus(server.id)).conflictCount).toBe(1);
  });

  it('keeps the conflict dialog open with an alert error when acknowledgeConflictBaseline returns false or throws during library review', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: {
          libraryId: heldBook.libraryId,
          seriesId: heldBook.seriesId,
          volumeId: heldBook.volumeId,
          chapterId: heldBook.chapterId,
          pageNum: 75,
          bookScrollId: '//body/p[75]',
          lastModifiedUtc: '2026-09-02T00:00:00.000Z',
        },
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(80)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(80));
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-review-conflict]')));

    target.querySelector<HTMLButtonElement>('[data-review-conflict]')!.click();
    flushSync();
    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));

    // Case 1: acknowledgeConflictBaseline returns false (drifted local state)
    acknowledgeConflictBaselineInterceptor = async () => false;
    const keepLocalBtn = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes("Keep this device's position"))!;
    keepLocalBtn.click();
    flushSync();

    await waitForCondition(() =>
      Boolean(target.querySelector('[role="dialog"] [role="alert"]')?.textContent?.trim()),
    );
    expect(target.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
      'The local reading position changed.',
    );
    expect(keepLocalBtn.disabled).toBe(false);
    expect((await getSyncStatus(server.id)).conflictCount).toBe(1);

    // Case 2: acknowledgeConflictBaseline rejects (SQLite write failure)
    acknowledgeConflictBaselineInterceptor = async () => {
      throw new Error('SQLite busy');
    };
    keepLocalBtn.click();
    flushSync();

    await waitForCondition(() =>
      Boolean(
        target
          .querySelector('[role="dialog"] [role="alert"]')
          ?.textContent?.includes('Turnleaf could not confirm that choice.'),
      ),
    );
    expect(keepLocalBtn.disabled).toBe(false);
    expect((await getSyncStatus(server.id)).conflictCount).toBe(1);
  });

  it('shows visible error alerts when remote progress cannot be loaded offline or after a network failure during reviewHeldConflict', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'none',
      downloadPath: null,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        // Simulate a held conflict row whose cached remote payload is absent.
        remote: null as unknown as Parameters<typeof markSyncConflictHold>[1]['remote'],
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(80)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(80));
      }
      if (url.pathname === '/api/Reader/get-progress') {
        throw new TypeError('Failed to fetch');
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-review-conflict]')));

    // Network failure when clicking banner Review conflict
    target.querySelector<HTMLButtonElement>('[data-review-conflict]')!.click();
    flushSync();

    await waitForCondition(() =>
      Boolean(target.querySelector('[data-banner="conflict-review-error"]')),
    );
    expect(target.querySelector('[data-banner="conflict-review-error"]')?.textContent).toContain(
      'Could not load Kavita progress right now.',
    );
    expect(target.querySelector('[role="dialog"]')).toBeNull();

    // Go offline and trigger Review conflict from the Book Action Menu
    networkConnected = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    flushSync();
    await waitForCondition(() => Boolean(target.textContent?.includes('No network connection')));

    const actionsBtn = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${CSS.escape(heldBook.id)}"] [data-book-actions]`,
    )!;
    actionsBtn.click();
    flushSync();
    await waitForCondition(() =>
      Boolean(target.querySelector('[data-book-action-review-conflict]')),
    );

    target.querySelector<HTMLButtonElement>('[data-book-action-review-conflict]')!.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('#book-actions-error')));
    expect(target.querySelector('#book-actions-error')?.textContent).toContain(
      'Could not load Kavita progress while offline.',
    );
  });

  it('resolves remoteChapterLabel for already-downloaded conflicted books without downloading the EPUB', async () => {
    const heldBook: BookRecord = {
      ...seededBook,
      pages: 100,
      pagesRead: 10,
      downloadStatus: 'available',
      downloadPath: 'books/lh.epub',
    };
    await saveServer(server);
    await reconcileBooks(server.id, [heldBook]);
    await markDownloaded(heldBook.id, 'books/lh.epub', 2048);
    await saveRemoteProgress(
      heldBook,
      {
        libraryId: heldBook.libraryId,
        seriesId: heldBook.seriesId,
        volumeId: heldBook.volumeId,
        chapterId: heldBook.chapterId,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
    const pendingItem = (await getPendingSync(server.id))[0]!;
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: {
          libraryId: heldBook.libraryId,
          seriesId: heldBook.seriesId,
          volumeId: heldBook.volumeId,
          chapterId: heldBook.chapterId,
          pageNum: 60,
          bookScrollId: '//body/p[60]',
          lastModifiedUtc: '2026-09-02T00:00:00.000Z',
        },
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      pendingItem.revision,
      pendingItem.updatedAt,
    );

    resolveDownloadedEpubChapterLabelMock.mockResolvedValue('Chapter 12: Winter');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(80)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse(seriesDetailPayload(80));
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => Boolean(target.querySelector('[data-review-conflict]')));

    target.querySelector<HTMLButtonElement>('[data-review-conflict]')!.click();
    flushSync();

    await waitForCondition(() => Boolean(target.querySelector('[role="dialog"]')));
    expect(vi.mocked(downloadEpub)).not.toHaveBeenCalled();
    expect(verifyDownloadedEpubMock).toHaveBeenCalledWith('books/lh.epub');
    expect(target.querySelector('[role="dialog"]')?.textContent).toContain(
      '60% (Chapter 12: Winter)',
    );
  });

  it('does not copy a displaced offline row downloadPath onto a revised remote chapter after refresh', async () => {
    const oldPath = 'books/primary-10-101.dl-old.epub';
    const originalBook: BookRecord = {
      ...seededBook,
      title: 'Original Edition',
      fileName: 'Original.epub',
      pages: 100,
      pagesRead: 0,
      downloadPath: oldPath,
      downloadStatus: 'available',
      fileSize: 4096,
      remoteFileSize: 4096,
      remoteAvailable: true,
    };
    await saveServer(server);
    await reconcileBooks(server.id, [originalBook]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        const pageNumber = Number(url.searchParams.get('PageNumber') ?? '1');
        return jsonResponse(pageNumber === 1 ? [seriesListItem(0)] : []);
      }
      if (url.pathname === '/api/Series/series-detail') {
        const payload = seriesDetailPayload(0);
        const chapter = payload.volumes[0]!.chapters[0]!;
        chapter.title = 'Revised Edition';
        chapter.titleName = 'Revised Edition';
        return jsonResponse(payload);
      }
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse({
          libraryId: 1,
          seriesId: originalBook.seriesId,
          volumeId: originalBook.volumeId,
          chapterId: originalBook.chapterId,
          pageNum: 0,
          bookScrollId: null,
        });
      }
      if (url.pathname.startsWith('/api/Image/')) {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse([]);
    });

    const { target } = await mountLibrary();
    await waitForCondition(() => {
      const revised = target.querySelector<HTMLButtonElement>(
        '[aria-label^="Open Revised Edition,"]',
      );
      const offline = target.querySelector<HTMLButtonElement>(
        '[aria-label^="Open Original Edition,"]',
      );
      return Boolean(revised && offline);
    });

    const revisedButton = target.querySelector<HTMLButtonElement>(
      '[aria-label^="Open Revised Edition,"]',
    )!;
    const offlineButton = target.querySelector<HTMLButtonElement>(
      '[aria-label^="Open Original Edition,"]',
    )!;
    expect(offlineButton.getAttribute('aria-label')).toContain('downloaded for offline reading');
    expect(revisedButton.getAttribute('aria-label')).not.toContain(
      'downloaded for offline reading',
    );

    vi.mocked(downloadEpub).mockClear();
    revisedButton.click();
    flushSync();

    await waitForCondition(() => vi.mocked(downloadEpub).mock.calls.length === 1);
    const downloadCall = vi.mocked(downloadEpub).mock.calls[0]!;
    const downloadOptions = downloadCall[7];
    expect(downloadOptions?.archiveTarget).toBeDefined();
    expect(downloadOptions?.archiveTarget?.multiEpub).toBeFalsy();
    expect(downloadOptions?.archiveTarget?.ambiguous).toBeFalsy();
  });
});
