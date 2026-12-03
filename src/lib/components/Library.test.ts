// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import type {
  BookRecord,
  ServerConfig,
  StoredReadingState,
  SyncStatus,
} from '../database/database';
import type * as KavitaClientModule from '../kavita/client';
import type * as NativeDownloadModule from '../downloads/native-download';
import type { KavitaProgress } from '../kavita/types';
import type * as SessionModule from '../reader/session';
import type * as SyncModule from '../sync/sync';
import type * as ThemesModule from '../themes/themes';

const {
  networkGetStatusMock,
  networkAddListenerMock,
  appAddListenerMock,
  appExitMock,
  getBookByIdMock,
  getBooksMock,
  getBookAnnotationCountsMock,
  getBookBookmarkCountsMock,
  getServerAnnotationsMock,
  getBookAnnotationsMock,
  getBookBookmarksMock,
  getBookHistoryMock,
  getReadingStateMock,
  getPreferencesMock,
  getSyncStatusMock,
  acceptRemoteProgressMock,
  markDownloadedMock,
  markBookCompletedMock,
  removeDownloadMock,
  removeServerMock,
  reconcileBooksMock,
  saveLocalProgressMock,
  saveRemoteProgressMock,
  saveServerMock,
  setPreferenceMock,
  setPreferencesMock,
  verifyDownloadedEpubMock,
  bookDownloadPathMock,
  cleanupInterruptedEpubDownloadsMock,
  clearCoverCacheMock,
  clearDownloadedBooksMock,
  cacheCoverMock,
  deleteDownloadedEpubMock,
  downloadEpubMock,
  listDownloadedEpubsMock,
  flushProgressMock,
  syncBookStudyDataMock,
  syncLibraryAnnotationsMock,
  loadThemeMock,
  getBookSeriesMock,
  getSeriesDetailMock,
  getProgressMock,
  getCoverMock,
  saveProgressMock,
  testConnectionMock,
  openSessionMock,
  displayServerLocationMock,
  displayServerPercentageMock,
  resizeSessionMock,
  waitForPendingNavigationMock,
  flushPendingNavigationMock,
  destroySessionMock,
} = vi.hoisted(() => ({
  networkGetStatusMock: vi.fn(),
  networkAddListenerMock: vi.fn(),
  appAddListenerMock: vi.fn(),
  appExitMock: vi.fn(),
  getBookByIdMock: vi.fn(),
  getBooksMock: vi.fn(),
  getBookAnnotationCountsMock: vi.fn(),
  getBookBookmarkCountsMock: vi.fn(),
  getServerAnnotationsMock: vi.fn(),
  getBookAnnotationsMock: vi.fn(),
  getBookBookmarksMock: vi.fn(),
  getBookHistoryMock: vi.fn(),
  getReadingStateMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  getSyncStatusMock: vi.fn(),
  acceptRemoteProgressMock: vi.fn(),
  markDownloadedMock: vi.fn<(bookId: string, path: string, size: number) => Promise<void>>(),
  markBookCompletedMock: vi.fn(),
  removeDownloadMock: vi.fn(),
  removeServerMock: vi.fn(),
  reconcileBooksMock: vi.fn(),
  saveLocalProgressMock: vi.fn(),
  saveRemoteProgressMock: vi.fn(),
  saveServerMock: vi.fn(),
  setPreferenceMock: vi.fn<(key: string, value: string) => Promise<void>>(),
  setPreferencesMock: vi.fn(),
  verifyDownloadedEpubMock: vi.fn(),
  bookDownloadPathMock: vi.fn<(bookId: string) => string | null>(),
  cleanupInterruptedEpubDownloadsMock: vi.fn(),
  clearCoverCacheMock: vi.fn(),
  clearDownloadedBooksMock: vi.fn(),
  cacheCoverMock: vi.fn(),
  deleteDownloadedEpubMock: vi.fn(),
  downloadEpubMock:
    vi.fn<
      (
        url: string,
        apiKey: string,
        bookKey: string,
        onProgress?: (percent: number | null) => void,
      ) => Promise<{ relativePath: string; size: number }>
    >(),
  listDownloadedEpubsMock: vi.fn(),
  flushProgressMock: vi.fn(),
  syncBookStudyDataMock: vi.fn(),
  syncLibraryAnnotationsMock: vi.fn(),
  loadThemeMock: vi.fn(),
  getBookSeriesMock: vi.fn(),
  getSeriesDetailMock: vi.fn(),
  getProgressMock: vi.fn(),
  getCoverMock: vi.fn(),
  saveProgressMock: vi.fn(),
  testConnectionMock: vi.fn(),
  openSessionMock: vi.fn(),
  displayServerLocationMock: vi.fn(),
  displayServerPercentageMock: vi.fn(),
  resizeSessionMock: vi.fn(),
  waitForPendingNavigationMock: vi.fn(),
  flushPendingNavigationMock: vi.fn(),
  destroySessionMock: vi.fn(),
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appAddListenerMock,
    exitApp: appExitMock,
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: networkGetStatusMock,
    addListener: networkAddListenerMock,
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getBookById: getBookByIdMock,
    getBooks: getBooksMock,
    getBookAnnotationCounts: getBookAnnotationCountsMock,
    getBookBookmarkCounts: getBookBookmarkCountsMock,
    getServerAnnotations: getServerAnnotationsMock,
    getBookAnnotations: getBookAnnotationsMock,
    getBookBookmarks: getBookBookmarksMock,
    getBookHistory: getBookHistoryMock,
    deleteBookAnnotation: vi.fn(async () => {}),
    deleteBookBookmark: vi.fn(async () => {}),
    recordBookHistory: vi.fn(async () => []),
    renameBookBookmark: vi.fn(async () => null),
    saveBookAnnotation: vi.fn(),
    saveBookBookmark: vi.fn(),
    saveResolvedBookAnnotations: vi.fn(async () => {}),
    saveResolvedBookBookmarks: vi.fn(async () => {}),
    updateBookAnnotationNote: vi.fn(async () => null),
    getReadingState: getReadingStateMock,
    getPreferences: getPreferencesMock,
    getSyncStatus: getSyncStatusMock,
    acceptRemoteProgress: acceptRemoteProgressMock,
    markDownloaded: markDownloadedMock,
    markBookCompleted: markBookCompletedMock,
    removeDownload: removeDownloadMock,
    removeServer: removeServerMock,
    reconcileBooks: reconcileBooksMock,
    saveLocalProgress: saveLocalProgressMock,
    saveRemoteProgress: saveRemoteProgressMock,
    saveServer: saveServerMock,
    setPreference: setPreferenceMock,
    setPreferences: setPreferencesMock,
  };
});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  class MockEpubTransferError extends Error {
    status: number | undefined;
    connectionFailed: boolean;
    constructor(message: string, status?: number, connectionFailed = false) {
      super(message);
      this.status = status;
      this.connectionFailed = connectionFailed;
    }
  }

  return {
    bookDownloadPath: bookDownloadPathMock,
    isServerBookDownloadPath: (path: string, serverId: string) =>
      path.startsWith(`books/${serverId.replaceAll(':', '-')}-`),
    cacheCover: cacheCoverMock,
    clearCoverCache: clearCoverCacheMock,
    clearDownloadedBooks: clearDownloadedBooksMock,
    cleanupInterruptedEpubDownloads: cleanupInterruptedEpubDownloadsMock,
    deleteDownloadedEpub: deleteDownloadedEpubMock,
    downloadEpub: downloadEpubMock,
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    EpubTransferError: MockEpubTransferError,
    listDownloadedEpubs: listDownloadedEpubsMock,
    resolveCoverCacheKey: actual.resolveCoverCacheKey,
    verifyDownloadedEpub: verifyDownloadedEpubMock,
  };
});

vi.mock('../sync/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof SyncModule>();
  return {
    ...actual,
    flushProgress: flushProgressMock,
    syncBookStudyData: syncBookStudyDataMock,
    syncLibraryAnnotations: syncLibraryAnnotationsMock,
  };
});

vi.mock('../native/credentials', () => ({
  removeApiKey: vi.fn().mockResolvedValue(undefined),
  saveApiKey: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: loadThemeMock,
  };
});

vi.mock('../kavita/client', async (importOriginal) => {
  const actual = await importOriginal<typeof KavitaClientModule>();
  return {
    ...actual,
    KavitaClient: class MockKavitaClient {
      constructor(
        public readonly baseUrl: string,
        public readonly apiKey?: string,
      ) {}

      getBookSeries = getBookSeriesMock;
      getSeriesDetail = getSeriesDetailMock;
      getProgress = getProgressMock;
      getCover = getCoverMock;
      saveProgress = saveProgressMock;
      testConnection = testConnectionMock;
      coverUrl(seriesId: number): string {
        return `${this.baseUrl}/api/Image/series-cover?seriesId=${seriesId}`;
      }
      coverUrls(target: unknown): string[] {
        return [
          `${this.baseUrl}/api/Image/series-cover?target=${encodeURIComponent(String(target))}`,
        ];
      }
      downloadUrl(chapterId: number): string {
        return `${this.baseUrl}/api/Download/chapter?chapterId=${chapterId}`;
      }
    },
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = openSessionMock;
      displayServerLocation = displayServerLocationMock;
      displayServerPercentage = displayServerPercentageMock;
      resize = resizeSessionMock;
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      resolveAnnotationLocations = vi.fn(async (items: unknown[]) => items);
      resolveBookmarkLocations = vi.fn(async (items: unknown[]) => items);
      waitForPendingNavigation = waitForPendingNavigationMock;
      flushPendingNavigation = flushPendingNavigationMock;
      destroy = destroySessionMock;
    },
  };
});

import Library from './Library.svelte';
import { setLocalePreference } from '../i18n/index.svelte';

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    Element.prototype.animate = (() => {
      const anim = {
        currentTime: 0,
        playState: 'running',
        effect: null,
        onfinish: null as ((event?: AnimationPlaybackEvent) => void) | null,
        cancel() {
          anim.playState = 'idle';
        },
        finish() {
          anim.playState = 'finished';
          anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
        },
        play() {},
        pause() {},
      };
      queueMicrotask(() => {
        if (anim.playState !== 'idle') {
          anim.playState = 'finished';
          anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
        }
      });
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;
  }
}

function resetAllMocks(): void {
  for (const mockFn of [
    networkGetStatusMock,
    networkAddListenerMock,
    appAddListenerMock,
    appExitMock,
    getBookByIdMock,
    getBooksMock,
    getBookAnnotationCountsMock,
    getBookBookmarkCountsMock,
    getServerAnnotationsMock,
    getBookAnnotationsMock,
    getBookBookmarksMock,
    getBookHistoryMock,
    getReadingStateMock,
    getPreferencesMock,
    getSyncStatusMock,
    acceptRemoteProgressMock,
    markDownloadedMock,
    markBookCompletedMock,
    removeDownloadMock,
    removeServerMock,
    reconcileBooksMock,
    saveLocalProgressMock,
    saveRemoteProgressMock,
    saveServerMock,
    setPreferenceMock,
    setPreferencesMock,
    verifyDownloadedEpubMock,
    bookDownloadPathMock,
    cleanupInterruptedEpubDownloadsMock,
    clearCoverCacheMock,
    clearDownloadedBooksMock,
    cacheCoverMock,
    deleteDownloadedEpubMock,
    downloadEpubMock,
    listDownloadedEpubsMock,
    flushProgressMock,
    syncBookStudyDataMock,
    syncLibraryAnnotationsMock,
    loadThemeMock,
    getBookSeriesMock,
    getSeriesDetailMock,
    getProgressMock,
    getCoverMock,
    saveProgressMock,
    testConnectionMock,
    openSessionMock,
    displayServerLocationMock,
    displayServerPercentageMock,
    resizeSessionMock,
    waitForPendingNavigationMock,
    flushPendingNavigationMock,
    destroySessionMock,
  ]) {
    mockFn.mockReset();
  }
}

describe('Library card snippets', () => {
  const snippetServer: ServerConfig = {
    id: 'server-1',
    displayName: 'Home Kavita',
    baseUrl: 'https://kavita.example',
    credentialRef: 'cred-1',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-11-21T00:00:00.000Z',
  };

  const mocks = {
    connected: false,
    books: [] as BookRecord[],
    annotationCounts: new Map<string, number>(),
    bookmarkCounts: new Map<string, number>(),
    preferences: new Map<string, string>(),
    syncStatus: {
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    } satisfies SyncStatus,
  };

  function makeSnippetBook(
    overrides: Partial<BookRecord> & { id: string; title: string },
  ): BookRecord {
    const numericId = Number.parseInt(overrides.id.replace(/\D+/g, ''), 10) || 1;
    return {
      serverId: snippetServer.id,
      libraryId: 1,
      seriesId: numericId,
      volumeId: numericId,
      chapterId: numericId,
      author: 'Ursula K. Le Guin',
      series: null,
      descriptionHtml: null,
      format: 'epub',
      pages: 200,
      pagesRead: 0,
      createdAt: '2026-11-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      ...overrides,
    };
  }

  let stage: HTMLDivElement | null = null;
  let mountedComponent: Record<string, unknown> | null = null;
  let stageWidth = 500;
  let stageHeight = 800;

  function zeroRect(top = 0): DOMRect {
    return {
      x: 0,
      y: top,
      top,
      left: 0,
      right: stageWidth,
      bottom: top + stageHeight,
      width: stageWidth,
      height: stageHeight,
      toJSON: () => ({}),
    } as DOMRect;
  }

  async function mountLibrary(): Promise<HTMLDivElement> {
    stage = document.createElement('div');
    stage.className = 'app-stage';
    stage.scrollTop = 0;
    Object.defineProperty(stage, 'clientHeight', {
      configurable: true,
      get: () => stageHeight,
    });
    stage.getBoundingClientRect = () => zeroRect(0);
    document.body.append(stage);

    mountedComponent = mount(Library, {
      target: stage,
      props: {
        server: snippetServer,
        apiKey: 'test-api-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(stage?.querySelector('section#library-results')).not.toBeNull();
    });

    const grid = stage.querySelector<HTMLElement>('section#library-results');
    if (grid) {
      Object.defineProperty(grid, 'clientWidth', {
        configurable: true,
        get: () => stageWidth,
      });
      grid.getBoundingClientRect = () => zeroRect(-(stage?.scrollTop ?? 0));
    }

    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    await tick();
    return stage;
  }

  function getCard(root: ParentNode, bookId: string): HTMLElement {
    const card = root.querySelector<HTMLElement>(`article[data-book-id="${bookId}"]`);
    if (!card) throw new Error(`Expected card for ${bookId}`);
    return card;
  }

  function switchView(root: ParentNode, label: 'Grid' | 'List'): void {
    const group = root.querySelector('[role="group"][aria-label="Library view"]');
    const button = Array.from(group?.querySelectorAll('button') ?? []).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!button) throw new Error(`Missing ${label} view toggle`);
    flushSync(() => {
      button.click();
    });
  }

  beforeEach(() => {
    resetAllMocks();
    ensureElementAnimate();
    mocks.connected = false;
    mocks.books = [];
    mocks.annotationCounts = new Map();
    mocks.bookmarkCounts = new Map();
    mocks.preferences = new Map();
    stageWidth = 500;
    stageHeight = 800;

    appAddListenerMock.mockResolvedValue({ remove: async () => {} });
    appExitMock.mockResolvedValue(undefined);
    networkGetStatusMock.mockImplementation(async () => ({
      connected: mocks.connected,
      connectionType: mocks.connected ? 'wifi' : 'none',
    }));
    networkAddListenerMock.mockResolvedValue({ remove: async () => {} });

    getBookByIdMock.mockImplementation(async (bookId: string) => {
      const found = mocks.books.find((book) => book.id === bookId);
      return found ? { ...found } : null;
    });
    getBooksMock.mockImplementation(async () => mocks.books.map((book) => ({ ...book })));
    getBookAnnotationCountsMock.mockImplementation(async () => new Map(mocks.annotationCounts));
    getBookBookmarkCountsMock.mockImplementation(async () => new Map(mocks.bookmarkCounts));
    getServerAnnotationsMock.mockResolvedValue([]);
    getBookAnnotationsMock.mockResolvedValue([]);
    getBookBookmarksMock.mockResolvedValue([]);
    getBookHistoryMock.mockResolvedValue([]);
    getReadingStateMock.mockResolvedValue(null);
    getPreferencesMock.mockImplementation(async () => new Map(mocks.preferences));
    getSyncStatusMock.mockImplementation(async () => ({ ...mocks.syncStatus }));
    acceptRemoteProgressMock.mockResolvedValue(true);
    markDownloadedMock.mockResolvedValue(undefined);
    markBookCompletedMock.mockResolvedValue(undefined);
    removeDownloadMock.mockResolvedValue(undefined);
    removeServerMock.mockResolvedValue(undefined);
    reconcileBooksMock.mockResolvedValue(new Map());
    saveLocalProgressMock.mockResolvedValue(undefined);
    saveRemoteProgressMock.mockResolvedValue(true);
    saveServerMock.mockResolvedValue(undefined);
    setPreferenceMock.mockResolvedValue(undefined);
    setPreferencesMock.mockResolvedValue(undefined);

    bookDownloadPathMock.mockImplementation(
      (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    );
    cacheCoverMock.mockResolvedValue('');
    clearCoverCacheMock.mockResolvedValue(undefined);
    clearDownloadedBooksMock.mockResolvedValue(undefined);
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);
    deleteDownloadedEpubMock.mockResolvedValue(undefined);
    listDownloadedEpubsMock.mockResolvedValue(null);
    verifyDownloadedEpubMock.mockResolvedValue({ webViewUrl: 'blob:test-book' });
    flushProgressMock.mockResolvedValue(undefined);
    syncBookStudyDataMock.mockResolvedValue(null);
    syncLibraryAnnotationsMock.mockResolvedValue([]);
    loadThemeMock.mockResolvedValue(true);

    getCoverMock.mockRejectedValue(new Error('Cover fetch disabled in unit test'));
    getBookSeriesMock.mockResolvedValue([]);
    getSeriesDetailMock.mockResolvedValue({ volumes: [], incomplete: false });
    getProgressMock.mockResolvedValue(null);
  });

  afterEach(async () => {
    if (mountedComponent) {
      unmount(mountedComponent);
      mountedComponent = null;
    }
    stage?.remove();
    stage = null;
    document.body.innerHTML = '';
    await setLocalePreference('system');
  });

  it('preserves distinct [data-book-open] aria-labels, .sr-only text, and 44px [data-book-actions] buttons across grid and list views', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'A Wizard of Earthsea',
        series: 'Earthsea Cycle',
        pages: 200,
        pagesRead: 100,
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'The Left Hand of Darkness',
        pages: 200,
        pagesRead: 0,
        downloadPath: null,
      }),
    ];

    const root = await mountLibrary();

    // Grid view: [data-book-open] includes author, distinct series, download status, and progress in aria-label and .sr-only
    const gridCard1 = getCard(root, 'book-1');
    const gridOpen1 = gridCard1.querySelector<HTMLButtonElement>('[data-book-open]');
    const gridActions1 = gridCard1.querySelector<HTMLButtonElement>('[data-book-actions]');
    expect(gridOpen1?.getAttribute('aria-label')).toBe(
      'Open A Wizard of Earthsea, by Ursula K. Le Guin, Earthsea Cycle, downloaded for offline reading, 50% complete',
    );
    expect(gridOpen1?.querySelector('.sr-only')?.textContent).toBe(
      'Open A Wizard of Earthsea, by Ursula K. Le Guin, Earthsea Cycle, downloaded for offline reading, 50% complete',
    );
    expect(gridActions1?.getAttribute('aria-label')).toBe(
      'Book actions for A Wizard of Earthsea, by Ursula K. Le Guin, Earthsea Cycle',
    );
    expect(gridActions1?.className).toContain('h-11');
    expect(gridActions1?.className).toContain('w-11');

    // Switch to List view: [data-book-open] omits progress in aria-label and .sr-only (since reading progressbar is a sibling) while keeping author/series
    switchView(root, 'List');
    const listCard1 = getCard(root, 'book-1');
    const listOpen1 = listCard1.querySelector<HTMLButtonElement>('[data-book-open]');
    const listActions1 = listCard1.querySelector<HTMLButtonElement>('[data-book-actions]');
    expect(listOpen1?.getAttribute('aria-label')).toBe(
      'Open A Wizard of Earthsea, by Ursula K. Le Guin, Earthsea Cycle, downloaded for offline reading',
    );
    expect(listOpen1?.querySelector('.sr-only')?.textContent).toBe(
      'Open A Wizard of Earthsea, by Ursula K. Le Guin, Earthsea Cycle, downloaded for offline reading',
    );
    expect(listActions1?.getAttribute('aria-label')).toBe(
      'Book actions for A Wizard of Earthsea, by Ursula K. Le Guin, Earthsea Cycle',
    );
    expect(listActions1?.className).toContain('h-11');
    expect(listActions1?.className).toContain('w-11');

    // Clicking [data-book-actions] opens the Book actions modal and restores focus on close
    listActions1?.focus();
    flushSync(() => {
      listActions1?.click();
    });
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('#book-actions-title')?.textContent).toBe('A Wizard of Earthsea');

    const closeButton = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close book actions"]',
    );
    flushSync(() => {
      closeButton?.click();
    });
    await tick();
    expect(document.activeElement).toBe(listActions1);
  });

  it('renders cover status badges, removed-from-server screen-reader descriptions, and reading progress bars with view-specific static Tailwind classes', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'Downloaded Book',
        pages: 200,
        pagesRead: 70,
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
        remoteAvailable: true,
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'Orphaned Book',
        pages: 200,
        pagesRead: 0,
        downloadPath: 'books/book-2.epub',
        downloadStatus: 'available',
        remoteAvailable: false,
      }),
    ];

    const root = await mountLibrary();

    // Grid view badges & reading progress bar
    const gridDownloaded = getCard(root, 'book-1');
    const gridPrimaryBadge = gridDownloaded.querySelector(
      '.badge-icon.preset-filled-primary-600-400',
    );
    expect(gridPrimaryBadge?.getAttribute('aria-hidden')).toBe('true');
    expect(gridPrimaryBadge?.className).toContain('left-2 top-2 h-7 w-7 p-0 shadow-md');
    expect(gridDownloaded.querySelector('.badge-icon.preset-filled-warning-500')).toBeNull();

    const gridProgress = gridDownloaded.querySelector<HTMLElement>(
      '[role="progressbar"][aria-label="Reading progress for Downloaded Book"]',
    );
    expect(gridProgress?.className).toContain(
      'pointer-events-none absolute inset-x-0 bottom-0 z-10 h-2',
    );
    expect(gridProgress?.getAttribute('aria-valuenow')).toBe('35');
    expect(gridProgress?.getAttribute('aria-valuetext')).toBe('35% complete');
    expect(gridProgress?.firstElementChild?.getAttribute('style')).toContain('width: 35%');

    const gridOrphaned = getCard(root, 'book-2');
    const gridWarningBadge = gridOrphaned.querySelector('.badge-icon.preset-filled-warning-500');
    expect(gridWarningBadge?.className).toContain('left-2 top-2 h-7 w-7 p-0 shadow-md');
    expect(gridWarningBadge?.querySelector('.sr-only')?.textContent).toBe('Removed from server');
    expect(
      gridOrphaned.querySelector<HTMLButtonElement>('[data-book-open]')?.getAttribute('aria-label'),
    ).toBe(
      'Open Orphaned Book, by Ursula K. Le Guin, downloaded for offline reading, removed from server',
    );
    expect(
      gridOrphaned
        .querySelector<HTMLButtonElement>('[data-book-actions]')
        ?.getAttribute('aria-label'),
    ).toBe('Book actions for Orphaned Book, by Ursula K. Le Guin, removed from server');
    expect(gridOrphaned.querySelector('.badge-icon.preset-filled-primary-600-400')).toBeNull();
    expect(gridOrphaned.querySelector('[role="progressbar"]')).toBeNull();

    // List view badges & reading progress bar
    switchView(root, 'List');
    const listDownloaded = getCard(root, 'book-1');
    const listPrimaryBadge = listDownloaded.querySelector(
      '.badge-icon.preset-filled-primary-600-400',
    );
    expect(listPrimaryBadge?.getAttribute('aria-hidden')).toBe('true');
    expect(listPrimaryBadge?.className).toContain('left-1 top-1 h-6 w-6 p-0');
    expect(listPrimaryBadge?.className).not.toContain('shadow-md');

    const listProgress = listDownloaded.querySelector<HTMLElement>(
      '[role="progressbar"][aria-label="Reading progress for Downloaded Book"]',
    );
    expect(listProgress?.className).toContain(
      'mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700',
    );
    expect(listProgress?.getAttribute('aria-valuenow')).toBe('35');
    expect(listProgress?.getAttribute('aria-valuetext')).toBe('35% complete');

    const listOrphaned = getCard(root, 'book-2');
    const listWarningBadge = listOrphaned.querySelector('.badge-icon.preset-filled-warning-500');
    expect(listWarningBadge?.className).toContain('left-1 top-1 h-6 w-6 p-0');
    expect(listWarningBadge?.querySelector('.sr-only')?.textContent).toBe('Removed from server');
    expect(
      listOrphaned
        .querySelector<HTMLButtonElement>('[data-book-actions]')
        ?.getAttribute('aria-label'),
    ).toBe('Book actions for Orphaned Book, by Ursula K. Le Guin, removed from server');
    expect(listOrphaned.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('renders indeterminate and determinate download progress across banner, list cards, and grid spinner', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'The Tombs of Atuan',
        series: 'Earthsea Cycle',
        downloadPath: null,
      }),
    ];

    let reportProgress: ((percent: number | null) => void) | undefined;
    let finishDownload: ((value: { relativePath: string; size: number }) => void) | undefined;
    downloadEpubMock.mockImplementation(
      (_url, _apiKey, _bookKey, onProgress) =>
        new Promise((resolve) => {
          reportProgress = onProgress;
          finishDownload = resolve;
        }),
    );

    mocks.connected = true;
    const root = await mountLibrary();
    switchView(root, 'List');

    // Trigger download via the Book actions menu ("Download for offline")
    const actionsButton = getCard(root, 'book-1').querySelector<HTMLButtonElement>(
      '[data-book-actions]',
    );
    flushSync(() => {
      actionsButton?.click();
    });
    const downloadAction = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Download for offline'),
    );
    expect(downloadAction).toBeDefined();
    flushSync(() => {
      downloadAction?.click();
    });
    await tick();

    // Indeterminate state (downloadPercent === null): banner + list card both render progressbar with author + series label
    const expectedDownloadLabel =
      'Download progress for The Tombs of Atuan, by Ursula K. Le Guin, Earthsea Cycle';
    const indeterminateBars = root.querySelectorAll<HTMLElement>(
      `[role="progressbar"][aria-label="${expectedDownloadLabel}"]`,
    );
    expect(indeterminateBars).toHaveLength(2);
    expect(indeterminateBars[0]?.className).toContain(
      'h-2 w-24 overflow-hidden rounded-full bg-surface-300-700',
    );
    expect(indeterminateBars[1]?.className).toContain(
      'mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700',
    );
    for (const bar of indeterminateBars) {
      expect(bar.hasAttribute('aria-valuenow')).toBe(false);
      expect(bar.getAttribute('aria-valuetext')).toBe('Download in progress');
      expect(bar.firstElementChild?.classList.contains('animate-pulse')).toBe(true);
      expect(bar.firstElementChild?.getAttribute('style')).toContain('width: 35%');
    }
    expect(
      getCard(root, 'book-1').querySelector<HTMLButtonElement>('[data-book-open]')?.disabled,
    ).toBe(true);
    expect(
      getCard(root, 'book-1')
        .querySelector<HTMLButtonElement>('[data-book-actions]')
        ?.getAttribute('aria-label'),
    ).toBe(
      'Book actions for The Tombs of Atuan, by Ursula K. Le Guin, Earthsea Cycle, download in progress',
    );

    // Determinate state (downloadPercent = 64)
    flushSync(() => {
      reportProgress?.(64);
    });
    for (const bar of indeterminateBars) {
      expect(bar.getAttribute('aria-valuenow')).toBe('64');
      expect(bar.getAttribute('aria-valuetext')).toBe('64% downloaded');
      expect(bar.firstElementChild?.classList.contains('animate-pulse')).toBe(false);
      expect(bar.firstElementChild?.getAttribute('style')).toContain('width: 64%');
    }
    expect(
      getCard(root, 'book-1')
        .querySelector<HTMLButtonElement>('[data-book-actions]')
        ?.getAttribute('aria-label'),
    ).toBe(
      'Book actions for The Tombs of Atuan, by Ursula K. Le Guin, Earthsea Cycle, 64% downloaded',
    );

    // Grid view renders both the banner progressbar and the spinner badge progressbar on the card
    switchView(root, 'Grid');
    const gridBars = root.querySelectorAll<HTMLElement>(
      `[role="progressbar"][aria-label="${expectedDownloadLabel}"]`,
    );
    expect(gridBars).toHaveLength(2);
    const gridCard = getCard(root, 'book-1');
    expect(gridCard.querySelector('svg.animate-spin')).not.toBeNull();
    expect(gridCard.querySelector<HTMLButtonElement>('[data-book-open]')?.disabled).toBe(true);
    expect(
      gridCard.querySelector<HTMLButtonElement>('[data-book-actions]')?.getAttribute('aria-label'),
    ).toBe(
      'Book actions for The Tombs of Atuan, by Ursula K. Le Guin, Earthsea Cycle, 64% downloaded',
    );

    // Finish download so pending work settles cleanly
    finishDownload?.({ relativePath: 'books/book-1.epub', size: 1024 });
    await vi.waitFor(() => {
      expect(
        getCard(root, 'book-1').querySelector<HTMLButtonElement>('[data-book-open]')?.disabled,
      ).toBe(false);
    });
  });

  it('supports Tab and Shift+Tab keyboard navigation across virtualized cards and disabled downloading cards', async () => {
    stageHeight = 140;
    mocks.preferences.set('libraryView', 'list');
    mocks.books = Array.from({ length: 8 }, (_, index) =>
      makeSnippetBook({
        id: `book-${index + 1}`,
        title: `Book ${index + 1}`,
        downloadPath: index === 4 ? null : 'books/ready.epub',
        downloadStatus: index === 4 ? 'none' : 'available',
      }),
    );

    let finishDownload: ((value: { relativePath: string; size: number }) => void) | undefined;
    downloadEpubMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDownload = resolve;
        }),
    );

    mocks.connected = true;
    const root = await mountLibrary();
    expect(root.querySelector('article[data-book-id="book-3"]')).not.toBeNull();
    expect(root.querySelector('article[data-book-id="book-4"]')).toBeNull();

    // Forward Tab from [data-book-actions] on book-3 (index 2) scrolls to book-4 (index 3) and focuses [data-book-open]
    const actions3 = getCard(root, 'book-3').querySelector<HTMLButtonElement>(
      '[data-book-actions]',
    );
    actions3?.focus();
    const forwardEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    actions3?.dispatchEvent(forwardEvent);
    expect(forwardEvent.defaultPrevented).toBe(true);

    await vi.waitFor(() => {
      const open4 = getCard(root, 'book-4').querySelector<HTMLButtonElement>('[data-book-open]');
      expect(document.activeElement).toBe(open4);
    });

    // Start downloading book-5 (index 4) so its [data-book-open] button becomes disabled
    flushSync(() => {
      getCard(root, 'book-5').querySelector<HTMLButtonElement>('[data-book-open]')?.click();
    });
    await tick();
    expect(
      getCard(root, 'book-5').querySelector<HTMLButtonElement>('[data-book-open]')?.disabled,
    ).toBe(true);

    root.scrollTop = 0;
    root.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    await tick();

    // Scroll so book-5 is off-screen below book-4, then Tab forward into book-5: should skip disabled [data-book-open] and focus [data-book-actions]
    root.scrollTop = 152;
    root.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    await tick();
    expect(root.querySelector('article[data-book-id="book-5"]')).toBeNull();

    const actions4 = getCard(root, 'book-4').querySelector<HTMLButtonElement>(
      '[data-book-actions]',
    );
    actions4?.focus();
    const tabIntoDisabled = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    actions4?.dispatchEvent(tabIntoDisabled);
    expect(tabIntoDisabled.defaultPrevented).toBe(true);

    await vi.waitFor(() => {
      const actions5 = getCard(root, 'book-5').querySelector<HTMLButtonElement>(
        '[data-book-actions]',
      );
      expect(document.activeElement).toBe(actions5);
    });

    // Scroll down so book-4 leaves the virtual window, then Shift+Tab from [data-book-actions] on downloading book-5 crosses back to book-4 [data-book-actions]
    root.scrollTop = 7 * 152;
    const grid = root.querySelector<HTMLElement>('#library-results');
    grid?.dispatchEvent(new Event('focusout'));
    root.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    await tick();
    expect(root.querySelector('article[data-book-id="book-4"]')).toBeNull();

    const actions5AfterScroll = getCard(root, 'book-5').querySelector<HTMLButtonElement>(
      '[data-book-actions]',
    );
    actions5AfterScroll?.focus();
    const backwardEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    actions5AfterScroll?.dispatchEvent(backwardEvent);
    expect(backwardEvent.defaultPrevented).toBe(true);

    await vi.waitFor(() => {
      const actions4AfterScroll = getCard(root, 'book-4').querySelector<HTMLButtonElement>(
        '[data-book-actions]',
      );
      expect(document.activeElement).toBe(actions4AfterScroll);
    });

    finishDownload?.({ relativePath: 'books/book-5.epub', size: 1024 });
    await tick();
  });

  it('reactively localizes shared card and status snippets when switching to zh-Hans', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'Downloaded Book',
        pages: 200,
        pagesRead: 70,
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
        remoteAvailable: false,
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'Pending Download',
        downloadPath: null,
      }),
    ];

    let finishDownload: ((value: { relativePath: string; size: number }) => void) | undefined;
    downloadEpubMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDownload = resolve;
        }),
    );

    mocks.connected = true;
    const root = await mountLibrary();
    switchView(root, 'List');

    // Start download on book-2 so banner and list downloadProgressBar snippets are rendered
    flushSync(() => {
      getCard(root, 'book-2').querySelector<HTMLButtonElement>('[data-book-actions]')?.click();
    });
    const downloadAction = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Download for offline'),
    );
    flushSync(() => {
      downloadAction?.click();
    });
    await tick();

    await setLocalePreference('zh-Hans');
    flushSync();

    const listOrphaned = getCard(root, 'book-1');
    expect(
      listOrphaned.querySelector('.badge-icon.preset-filled-warning-500 .sr-only')?.textContent,
    ).toBe('已从服务器移除');
    const listReadingBar = listOrphaned.querySelector<HTMLElement>(
      '[role="progressbar"][aria-label="《Downloaded Book》的阅读进度"]',
    );
    expect(listReadingBar?.getAttribute('aria-valuetext')).toBe('已完成 35%');
    expect(
      listOrphaned.querySelector<HTMLButtonElement>('[data-book-actions]')?.getAttribute('title'),
    ).toBe('更多操作');
    expect(
      listOrphaned.querySelector<HTMLButtonElement>('[data-book-open]')?.getAttribute('aria-label'),
    ).toBe('打开《Downloaded Book》, 作者 Ursula K. Le Guin, 已下载供离线阅读, 已从服务器移除');

    const zhDownloadBars = root.querySelectorAll<HTMLElement>(
      '[role="progressbar"][aria-label="《Pending Download》的下载进度, 作者 Ursula K. Le Guin"]',
    );
    expect(zhDownloadBars).toHaveLength(2);
    for (const bar of zhDownloadBars) {
      expect(bar.getAttribute('aria-valuetext')).toBe('正在下载');
    }

    finishDownload?.({ relativePath: 'books/book-2.epub', size: 1024 });
    await tick();
  });

  it('surfaces retained non-downloaded annotated books in shared card snippets and book actions', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-retained',
        title: 'Tehanu',
        pages: 240,
        pagesRead: 0,
        downloadPath: null,
        downloadStatus: 'none',
        remoteAvailable: false,
      }),
    ];
    mocks.annotationCounts.set('book-retained', 2);

    const root = await mountLibrary();
    const gridCard = getCard(root, 'book-retained');
    expect(
      gridCard.querySelector('.badge-icon.preset-filled-warning-500 .sr-only')?.textContent,
    ).toBe('Removed from server');
    expect(
      gridCard.querySelector<HTMLButtonElement>('[data-book-open]')?.getAttribute('aria-label'),
    ).toBe('View 2 saved highlights for Tehanu, by Ursula K. Le Guin, removed from server');

    flushSync(() => {
      gridCard.querySelector<HTMLButtonElement>('[data-book-actions]')?.click();
    });
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    );
    const buttons = Array.from(dialog?.querySelectorAll('button') ?? []);
    const downloadAndOpen = buttons.find((button) =>
      button.textContent?.includes('Download and open'),
    );
    const viewNotes = buttons.find((button) =>
      button.textContent?.includes('View highlights and notes (2)'),
    );
    expect(downloadAndOpen?.disabled).toBe(true);
    expect(viewNotes).toBeDefined();
  });

  function confirmBulkRemoval(root: HTMLElement, title: string): void {
    flushSync();
    const dialog = root.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog?.textContent).toContain(title);
    const confirm = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove downloads',
    );
    expect(confirm).toBeDefined();
    confirm!.click();
  }

  it('removes a single downloaded book via Settings and disables bulk removal when none remain', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'A Wizard of Earthsea',
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
        fileSize: 1_048_576,
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'The Tombs of Atuan',
        downloadPath: null,
      }),
    ];
    removeDownloadMock.mockImplementation(async (bookId: string) => {
      mocks.books = mocks.books.map((book) =>
        book.id === bookId ? { ...book, downloadPath: null, downloadStatus: 'none' } : book,
      );
    });

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const root = await mountLibrary();
      flushSync(() => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
      });

      const removeAllButton = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove all downloaded books',
      );
      expect(removeAllButton?.disabled).toBe(false);

      flushSync(() => {
        removeAllButton?.click();
      });

      confirmBulkRemoval(root, 'Remove 1 downloaded book?');
      expect(confirmSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(root.querySelector('button[aria-label="Close settings"]')).toBeNull();
        expect(root.textContent).toContain('Removed 1 downloaded book. Kavita was not changed.');
      });
      expect(deleteDownloadedEpubMock).toHaveBeenCalledExactlyOnceWith('books/book-1.epub');
      expect(removeDownloadMock).toHaveBeenCalledExactlyOnceWith('book-1');
      expect(clearDownloadedBooksMock).toHaveBeenCalledOnce();

      flushSync(() => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
      });
      const disabledRemoveAllButton = Array.from(
        root.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent?.trim() === 'Remove all downloaded books');
      expect(disabledRemoveAllButton?.disabled).toBe(true);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('removes multiple downloaded books via Settings with plural confirmation and status message', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'A Wizard of Earthsea',
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
        fileSize: 1_048_576,
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'The Tombs of Atuan',
        downloadPath: 'books/book-2.epub',
        downloadStatus: 'available',
        fileSize: 1_048_576,
      }),
      makeSnippetBook({
        id: 'book-3',
        title: 'The Farthest Shore',
        downloadPath: null,
      }),
    ];
    removeDownloadMock.mockImplementation(async (bookId: string) => {
      mocks.books = mocks.books.map((book) =>
        book.id === bookId ? { ...book, downloadPath: null, downloadStatus: 'none' } : book,
      );
    });

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const root = await mountLibrary();
      flushSync(() => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
      });

      const removeAllButton = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove all downloaded books',
      );
      expect(removeAllButton?.disabled).toBe(false);

      flushSync(() => {
        removeAllButton?.click();
      });

      confirmBulkRemoval(root, 'Remove 2 downloaded books?');
      expect(confirmSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(root.querySelector('button[aria-label="Close settings"]')).toBeNull();
        expect(root.textContent).toContain('Removed 2 downloaded books. Kavita was not changed.');
      });
      expect(deleteDownloadedEpubMock).toHaveBeenCalledTimes(2);
      expect(deleteDownloadedEpubMock).toHaveBeenNthCalledWith(1, 'books/book-1.epub');
      expect(deleteDownloadedEpubMock).toHaveBeenNthCalledWith(2, 'books/book-2.epub');
      expect(removeDownloadMock).toHaveBeenCalledTimes(2);
      expect(clearDownloadedBooksMock).toHaveBeenCalledOnce();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('reports singular partial-failure summary without wiping books directory', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'A Wizard of Earthsea',
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'The Tombs of Atuan',
        downloadPath: 'books/book-2.epub',
        downloadStatus: 'available',
      }),
    ];
    removeDownloadMock.mockImplementation(async (bookId: string) => {
      mocks.books = mocks.books.map((book) =>
        book.id === bookId ? { ...book, downloadPath: null, downloadStatus: 'none' } : book,
      );
    });
    deleteDownloadedEpubMock.mockImplementation(async (path: string) => {
      if (path === 'books/book-2.epub') throw new Error('Storage locked');
    });

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const root = await mountLibrary();
      flushSync(() => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
      });
      Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Remove all downloaded books')
        ?.click();

      confirmBulkRemoval(root, 'Remove 2 downloaded books?');
      expect(confirmSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(root.querySelector('button[aria-label="Close settings"]')).toBeNull();
        expect(root.textContent).toContain(
          '1 download removed; 1 could not be removed (The Tombs of Atuan). Try again.',
        );
      });
      expect(clearDownloadedBooksMock).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('reports plural partial-failure summary with truncated failed titles without wiping books directory', async () => {
    mocks.books = [
      makeSnippetBook({
        id: 'book-1',
        title: 'A Wizard of Earthsea',
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
      }),
      makeSnippetBook({
        id: 'book-2',
        title: 'The Tombs of Atuan',
        downloadPath: 'books/book-2.epub',
        downloadStatus: 'available',
      }),
      makeSnippetBook({
        id: 'book-3',
        title: 'The Farthest Shore',
        downloadPath: 'books/book-3.epub',
        downloadStatus: 'available',
      }),
      makeSnippetBook({
        id: 'book-4',
        title: 'Tehanu',
        downloadPath: 'books/book-4.epub',
        downloadStatus: 'available',
      }),
      makeSnippetBook({
        id: 'book-5',
        title: 'The Other Wind',
        downloadPath: 'books/book-5.epub',
        downloadStatus: 'available',
      }),
    ];
    removeDownloadMock.mockImplementation(async (bookId: string) => {
      mocks.books = mocks.books.map((book) =>
        book.id === bookId ? { ...book, downloadPath: null, downloadStatus: 'none' } : book,
      );
    });
    deleteDownloadedEpubMock.mockImplementation(async (path: string) => {
      if (
        path === 'books/book-3.epub' ||
        path === 'books/book-4.epub' ||
        path === 'books/book-5.epub'
      ) {
        throw new Error('Storage locked');
      }
    });

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const root = await mountLibrary();
      flushSync(() => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
      });
      Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Remove all downloaded books')
        ?.click();

      confirmBulkRemoval(root, 'Remove 5 downloaded books?');
      expect(confirmSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(root.querySelector('button[aria-label="Close settings"]')).toBeNull();
        expect(root.textContent).toContain(
          '2 downloads removed; 3 could not be removed (The Farthest Shore, Tehanu, …). Try again.',
        );
      });
      expect(clearDownloadedBooksMock).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });
});

describe('Library reading progress helpers and reconciliation flows', () => {
  const server: ServerConfig = {
    id: 'server-1',
    baseUrl: 'https://books.example.com',
    displayName: 'Home Library',
    credentialRef: 'cred-1',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-01-01T00:00:00.000Z',
  };

  function makeBook(overrides: Partial<BookRecord> = {}): BookRecord {
    return {
      id: 'book-1',
      serverId: server.id,
      libraryId: 1,
      seriesId: 10,
      volumeId: 100,
      chapterId: 1000,
      title: 'Progress Helpers Handbook',
      author: 'Ada Lovelace',
      series: 'Turnleaf Notes',
      descriptionHtml: null,
      format: 'EPUB',
      pages: 200,
      pagesRead: 40,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/book-1.epub',
      downloadStatus: 'available',
      fileSize: 524_288,
      remoteAvailable: true,
      ...overrides,
    };
  }

  function makeRemoteProgress(overrides: Partial<KavitaProgress> = {}): KavitaProgress {
    return {
      libraryId: 1,
      seriesId: 10,
      volumeId: 100,
      chapterId: 1000,
      pageNum: 50,
      bookScrollId: '//body/div[1]/p[5]',
      ...overrides,
    };
  }

  function makeLocalState(overrides: Partial<StoredReadingState> = {}): StoredReadingState {
    return {
      cfi: 'epubcfi(/6/4!/4/2)',
      xpath: '//body/div[1]/p[2]',
      percentage: 0.2,
      localUpdatedAt: '2026-02-01T00:00:00.000Z',
      syncedLocalUpdatedAt: '2026-02-01T00:00:00.000Z',
      serverUpdatedAt: '2026-02-01T00:00:00.000Z',
      pendingSync: false,
      syncRevision: 1,
      ...overrides,
    };
  }

  function expectLastReaderOpen(
    initialCfi: string | null,
    initialXPath: string | null,
    initialPercentage: number | null,
  ): void {
    const lastCall = openSessionMock.mock.calls.at(-1);
    expect(lastCall).toBeDefined();
    expect(lastCall![0]).toBeInstanceOf(HTMLElement);
    expect(lastCall!.slice(1, 4)).toEqual([initialCfi, initialXPath, initialPercentage]);
  }

  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;
  let currentBooks: BookRecord[];

  beforeEach(() => {
    resetAllMocks();
    ensureElementAnimate();
    currentBooks = [makeBook()];

    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    networkAddListenerMock.mockResolvedValue({ remove: async () => {} });
    appAddListenerMock.mockResolvedValue({ remove: async () => {} });
    appExitMock.mockResolvedValue(undefined);

    getPreferencesMock.mockResolvedValue(new Map());
    setPreferenceMock.mockResolvedValue(undefined);
    setPreferencesMock.mockResolvedValue(undefined);
    getBookByIdMock.mockImplementation(async (bookId: string) => {
      const found = currentBooks.find((book) => book.id === bookId);
      return found ? { ...found } : null;
    });
    getBooksMock.mockImplementation(async () => currentBooks.map((book) => ({ ...book })));
    getBookAnnotationCountsMock.mockResolvedValue(new Map());
    getBookBookmarkCountsMock.mockResolvedValue(new Map());
    getServerAnnotationsMock.mockResolvedValue([]);
    getBookAnnotationsMock.mockResolvedValue([]);
    getBookBookmarksMock.mockResolvedValue([]);
    getBookHistoryMock.mockResolvedValue([]);
    getReadingStateMock.mockResolvedValue(null);
    getSyncStatusMock.mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    reconcileBooksMock.mockResolvedValue(new Map());
    saveRemoteProgressMock.mockResolvedValue(true);
    acceptRemoteProgressMock.mockResolvedValue(true);
    markBookCompletedMock.mockResolvedValue(undefined);
    saveLocalProgressMock.mockResolvedValue(undefined);
    flushProgressMock.mockResolvedValue(undefined);
    syncBookStudyDataMock.mockResolvedValue(null);
    syncLibraryAnnotationsMock.mockResolvedValue([]);

    bookDownloadPathMock.mockImplementation(
      (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    );
    verifyDownloadedEpubMock.mockImplementation(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    }));
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);
    clearCoverCacheMock.mockResolvedValue(undefined);
    clearDownloadedBooksMock.mockResolvedValue(undefined);
    deleteDownloadedEpubMock.mockResolvedValue(undefined);
    listDownloadedEpubsMock.mockResolvedValue(null);
    loadThemeMock.mockResolvedValue(true);

    // Return [] so onMount catalog refresh succeeds and keeps kavitaUnreachable = false.
    getBookSeriesMock.mockResolvedValue([]);
    getCoverMock.mockResolvedValue(new Blob(['cover']));
    getProgressMock.mockRejectedValue(new Error('No remote progress configured'));

    openSessionMock.mockResolvedValue(undefined);
    displayServerLocationMock.mockResolvedValue(true);
    displayServerPercentageMock.mockResolvedValue(true);
    resizeSessionMock.mockResolvedValue(undefined);
    waitForPendingNavigationMock.mockResolvedValue(undefined);
    flushPendingNavigationMock.mockReturnValue(false);

    target = document.createElement('div');
    target.className = 'app-stage';
    document.body.append(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  async function mountLibrary(): Promise<void> {
    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-api-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(reconcileBooksMock).toHaveBeenCalledTimes(1);
      expect(
        target.querySelector('button[aria-label="Refresh library"]')?.hasAttribute('disabled'),
      ).toBe(false);
    });
    flushSync();
  }

  async function openFirstVisibleBook(): Promise<void> {
    const openButton = target.querySelector<HTMLButtonElement>('[data-book-open]');
    expect(openButton).not.toBeNull();
    openButton!.click();
    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledTimes(1);
    });
    flushSync();
  }

  async function closeReaderView(): Promise<void> {
    const showControls = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Show reading controls"]',
    );
    if (showControls) {
      showControls.click();
      flushSync();
    }

    const backButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to library"]',
    );
    expect(backButton).not.toBeNull();
    backButton!.click();
    await vi.waitFor(() => {
      expect(target.querySelector('.reader-shell')).toBeNull();
    });
    flushSync();
  }

  function toggleHideCompletedFilter(): void {
    const group = target.querySelector('[role="group"][aria-label="Library filters"]');
    const button = [...(group?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((item) =>
      item.textContent?.includes('Hide completed'),
    );
    expect(button).toBeDefined();
    flushSync(() => {
      button!.click();
    });
  }

  async function inspectReactiveBookState(
    bookId: string,
  ): Promise<{ pagesRead: number; lastReadAt: string | null }> {
    let snapshot: { pagesRead: number; lastReadAt: string | null } | null = null;
    markBookCompletedMock.mockImplementationOnce(async (book: BookRecord) => {
      snapshot = { pagesRead: book.pagesRead, lastReadAt: book.lastReadAt };
    });

    const actionsButton = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${bookId}"] [data-book-actions]`,
    );
    expect(actionsButton).not.toBeNull();
    flushSync(() => {
      actionsButton!.click();
    });

    const markReadButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Mark as read'),
    );
    expect(markReadButton).toBeDefined();
    flushSync(() => {
      markReadButton!.click();
    });

    const confirmMarkReadButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((btn) => btn.textContent?.trim() === 'Mark as read');
    expect(confirmMarkReadButton).toBeDefined();
    confirmMarkReadButton!.click();

    await vi.waitFor(() => {
      expect(snapshot).not.toBeNull();
    });
    flushSync();
    return snapshot!;
  }

  describe('remote opens', () => {
    it('opens remote progress with cfi null, remote xpath, clamped ratio, and updated book metadata', async () => {
      currentBooks = [
        makeBook({ pages: 200, pagesRead: 10, lastReadAt: '2026-01-01T00:00:00.000Z' }),
      ];
      getReadingStateMock.mockResolvedValue(null);
      getProgressMock.mockResolvedValue(
        makeRemoteProgress({
          pageNum: 50,
          bookScrollId: '//body/div[1]/p[5]',
          lastModifiedUtc: '2026-04-10T09:30:00.000Z',
        }),
      );

      await mountLibrary();
      await openFirstVisibleBook();

      expect(saveRemoteProgressMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'book-1' }),
        expect.objectContaining({ pageNum: 50, bookScrollId: '//body/div[1]/p[5]' }),
        null,
      );
      expectLastReaderOpen(null, '//body/div[1]/p[5]', 0.25);

      await closeReaderView();
      const progressBar = target.querySelector('[data-book-id="book-1"] [role="progressbar"]');
      expect(progressBar?.getAttribute('aria-valuenow')).toBe('25');

      const state = await inspectReactiveBookState('book-1');
      expect(state).toEqual({
        pagesRead: 50,
        lastReadAt: '2026-04-10T09:30:00.000Z',
      });
    });

    it('clamps remote ratio to 0.999, clamps pagesRead to book.pages, and falls back when lastModifiedUtc is omitted', async () => {
      currentBooks = [makeBook({ pages: 200, pagesRead: 20, lastReadAt: null })];
      getReadingStateMock.mockResolvedValue(null);
      const remoteWithoutTimestamp: KavitaProgress = {
        libraryId: 1,
        seriesId: 10,
        volumeId: 100,
        chapterId: 1000,
        pageNum: 250,
        bookScrollId: null,
      };
      getProgressMock.mockResolvedValue(remoteWithoutTimestamp);

      const beforeIso = new Date().toISOString();
      await mountLibrary();
      await openFirstVisibleBook();
      const afterIso = new Date().toISOString();

      expectLastReaderOpen(null, null, 0.999);

      // Completed book (pagesRead clamped to 200) is hidden by hideCompleted until toggled
      await closeReaderView();
      expect(target.querySelector('[data-book-id="book-1"]')).toBeNull();
      toggleHideCompletedFilter();

      const state = await inspectReactiveBookState('book-1');
      expect(state.pagesRead).toBe(200);
      expect(state.lastReadAt).not.toBeNull();
      expect(state.lastReadAt! >= beforeIso && state.lastReadAt! <= afterIso).toBe(true);
    });

    it('returns null percentage and clamps pagesRead to 0 when remote pageNum is non-positive or book.pages is 0', async () => {
      currentBooks = [makeBook({ pages: 200, pagesRead: 35 })];
      getReadingStateMock.mockResolvedValue(null);
      getProgressMock.mockResolvedValue(
        makeRemoteProgress({
          pageNum: -5,
          bookScrollId: '//body/div[1]/p[1]',
          lastModifiedUtc: '2026-04-11T00:00:00.000Z',
        }),
      );

      await mountLibrary();
      await openFirstVisibleBook();

      expectLastReaderOpen(null, '//body/div[1]/p[1]', null);

      await closeReaderView();
      expect(target.querySelector('[data-book-id="book-1"] [role="progressbar"]')).toBeNull();
      const negativeClamped = await inspectReactiveBookState('book-1');
      expect(negativeClamped).toEqual({
        pagesRead: 0,
        lastReadAt: '2026-04-11T00:00:00.000Z',
      });

      openSessionMock.mockClear();

      currentBooks = [makeBook({ id: 'book-zero', pages: 0, pagesRead: 0 })];
      getProgressMock.mockResolvedValue(
        makeRemoteProgress({
          pageNum: 12,
          bookScrollId: '//body/div[1]/p[3]',
          lastModifiedUtc: '2026-04-12T00:00:00.000Z',
        }),
      );

      target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.click();
      await vi.waitFor(() => {
        expect(target.querySelector('[data-book-id="book-zero"]')).not.toBeNull();
      });
      flushSync();

      await openFirstVisibleBook();
      expectLastReaderOpen(null, '//body/div[1]/p[3]', null);

      await closeReaderView();
      const zeroPagesState = await inspectReactiveBookState('book-zero');
      expect(zeroPagesState).toEqual({
        pagesRead: 0,
        lastReadAt: '2026-04-12T00:00:00.000Z',
      });
    });
  });

  describe('local opens', () => {
    it('forwards local cfi, xpath, and percentage when opening from local state', async () => {
      currentBooks = [makeBook()];
      getReadingStateMock.mockResolvedValue(
        makeLocalState({
          cfi: 'epubcfi(/6/8!/4/10)',
          xpath: '//body/section[2]/p[5]',
          percentage: 0.42,
        }),
      );
      getProgressMock.mockResolvedValue(makeRemoteProgress({ pageNum: 0, bookScrollId: null }));

      await mountLibrary();
      await openFirstVisibleBook();

      expectLastReaderOpen('epubcfi(/6/8!/4/10)', '//body/section[2]/p[5]', 0.42);
    });

    it('normalizes empty local cfi to null while preserving null xpath and zero percentage', async () => {
      currentBooks = [makeBook()];
      getReadingStateMock.mockResolvedValue(
        makeLocalState({
          cfi: '',
          xpath: null,
          percentage: 0,
        }),
      );
      getProgressMock.mockResolvedValue(makeRemoteProgress({ pageNum: 0, bookScrollId: null }));

      await mountLibrary();
      await openFirstVisibleBook();

      expectLastReaderOpen(null, null, 0);
    });
  });

  describe('metadata fallbacks', () => {
    it('falls back to clamped book.pagesRead ratio when remote progress is unavailable, including completed books after toggling hideCompleted', async () => {
      const inProgressBook = makeBook({ id: 'book-meta', pages: 200, pagesRead: 50 });
      const completedBook = makeBook({
        id: 'book-done',
        title: 'Completed Volume',
        pages: 200,
        pagesRead: 220,
      });
      const unreadBook = makeBook({
        id: 'book-unread',
        title: 'Unread Volume',
        pages: 200,
        pagesRead: 0,
      });
      currentBooks = [inProgressBook, completedBook, unreadBook];
      getReadingStateMock.mockResolvedValue(null);
      getProgressMock.mockRejectedValue(new Error('Offline or progress probe failed'));

      await mountLibrary();

      // Completed book is hidden by default while hideCompleted is active
      expect(target.querySelector('[data-book-id="book-done"]')).toBeNull();

      // Open in-progress book -> metadata fallback 50 / 200 = 0.25
      target
        .querySelector<HTMLButtonElement>('[data-book-id="book-meta"] [data-book-open]')
        ?.click();
      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      expectLastReaderOpen(null, null, 0.25);

      await closeReaderView();
      openSessionMock.mockClear();

      // Open unread book -> metadata fallback returns null when pagesRead <= 0
      target
        .querySelector<HTMLButtonElement>('[data-book-id="book-unread"] [data-book-open]')
        ?.click();
      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      expectLastReaderOpen(null, null, null);

      await closeReaderView();
      openSessionMock.mockClear();

      // When remote returns pageNum: 0 and bookScrollId: null, fallback uses remote pageRatio -> null
      getProgressMock.mockResolvedValueOnce(makeRemoteProgress({ pageNum: 0, bookScrollId: null }));
      target
        .querySelector<HTMLButtonElement>('[data-book-id="book-meta"] [data-book-open]')
        ?.click();
      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      expectLastReaderOpen(null, null, null);

      await closeReaderView();
      openSessionMock.mockClear();

      // Toggle hideCompleted off so the completed book (pagesRead >= pages) can be opened -> clamped to 0.999
      toggleHideCompletedFilter();
      const completedOpen = target.querySelector<HTMLButtonElement>(
        '[data-book-id="book-done"] [data-book-open]',
      );
      expect(completedOpen).not.toBeNull();
      completedOpen!.click();

      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      expectLastReaderOpen(null, null, 0.999);
    });
  });

  describe('conflict choices and Reader syncLatestForReader', () => {
    it('opens local reading state (normalizing empty cfi and preserving zero percentage) when choosing Continue from this device', async () => {
      currentBooks = [makeBook()];
      getReadingStateMock.mockResolvedValue(
        makeLocalState({
          cfi: '',
          xpath: '//body/div[1]/p[1]',
          percentage: 0,
          pendingSync: true,
          syncRevision: 1,
        }),
      );
      getProgressMock.mockResolvedValue(
        makeRemoteProgress({
          pageNum: 80,
          bookScrollId: '//body/div[1]/p[80]',
          lastModifiedUtc: '2026-04-15T12:00:00.000Z',
        }),
      );

      await mountLibrary();
      flushProgressMock.mockClear();

      target.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
      await vi.waitFor(() => {
        expect(target.querySelector('#sync-conflict-title')).not.toBeNull();
      });
      flushSync();

      const continueLocalButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Continue from this device',
      );
      expect(continueLocalButton).toBeDefined();
      continueLocalButton!.click();

      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      expectLastReaderOpen(null, '//body/div[1]/p[1]', 0);
      expect(flushProgressMock).toHaveBeenCalledTimes(1);
    });

    it('reuses updateRemoteBookProgress and remote reading builder in continueFromKavita with syncRevision: 1', async () => {
      currentBooks = [
        makeBook({ pages: 200, pagesRead: 30, lastReadAt: '2026-01-02T00:00:00.000Z' }),
      ];
      getReadingStateMock.mockResolvedValue(
        makeLocalState({
          cfi: 'epubcfi(/6/4!/4/6)',
          xpath: '//body/div[1]/p[6]',
          percentage: 0.15,
          localUpdatedAt: '2026-04-14T10:00:00.000Z',
          pendingSync: true,
          syncRevision: 1,
        }),
      );
      // Omit lastModifiedUtc and exceed book.pages to verify fallback and clamping in continueFromKavita.
      const conflictingRemote: KavitaProgress = {
        libraryId: 1,
        seriesId: 10,
        volumeId: 100,
        chapterId: 1000,
        pageNum: 240,
        bookScrollId: '//body/div[1]/p[120]',
      };
      getProgressMock.mockResolvedValue(conflictingRemote);

      await mountLibrary();

      target.querySelector<HTMLButtonElement>('[data-book-open]')?.click();
      await vi.waitFor(() => {
        expect(target.querySelector('#sync-conflict-title')).not.toBeNull();
      });
      flushSync();

      const continueKavitaButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Continue from Kavita',
      );
      expect(continueKavitaButton).toBeDefined();

      const beforeIso = new Date().toISOString();
      continueKavitaButton!.click();

      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      const afterIso = new Date().toISOString();

      expect(acceptRemoteProgressMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'book-1' }),
        conflictingRemote,
        1,
        '2026-04-14T10:00:00.000Z',
      );
      expectLastReaderOpen(null, '//body/div[1]/p[120]', 0.999);

      // Closing Reader reflects reactive completion state in Library (hidden until hideCompleted is toggled)
      await closeReaderView();
      expect(target.querySelector('[data-book-id="book-1"]')).toBeNull();
      toggleHideCompletedFilter();
      expect(target.querySelector('[data-book-id="book-1"]')).not.toBeNull();

      const state = await inspectReactiveBookState('book-1');
      expect(state.pagesRead).toBe(200);
      expect(state.lastReadAt).not.toBeNull();
      expect(state.lastReadAt! >= beforeIso && state.lastReadAt! <= afterIso).toBe(true);
    });

    it('clamps remote ratio and updates book progress when syncing latest inside Reader', async () => {
      currentBooks = [
        makeBook({ pages: 200, pagesRead: 40, lastReadAt: '2026-01-02T00:00:00.000Z' }),
      ];
      const localState = makeLocalState({
        cfi: 'epubcfi(/6/4!/4/2)',
        xpath: '//body/div[1]/p[2]',
        percentage: 0.2,
        pendingSync: false,
      });
      getReadingStateMock.mockResolvedValue(localState);
      getProgressMock.mockResolvedValueOnce(makeRemoteProgress({ pageNum: 0, bookScrollId: null }));

      await mountLibrary();
      await openFirstVisibleBook();

      // Subsequent manual sync in Reader fetches remote progress beyond book.pages without bookScrollId
      getProgressMock.mockResolvedValueOnce({
        libraryId: 1,
        seriesId: 10,
        volumeId: 100,
        chapterId: 1000,
        pageNum: 210,
        bookScrollId: null,
        lastModifiedUtc: '2026-04-20T08:00:00.000Z',
      });

      target
        .querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')
        ?.click();
      flushSync();

      const syncButton = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Sync latest reading position"]',
      );
      expect(syncButton).not.toBeNull();
      syncButton!.click();

      await vi.waitFor(() => {
        const confirmBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
          btn.textContent?.includes('Go to latest position'),
        );
        expect(confirmBtn).toBeDefined();
      });
      flushSync();

      const confirmButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
        btn.textContent?.includes('Go to latest position'),
      )!;
      confirmButton.click();

      await vi.waitFor(() => {
        expect(displayServerPercentageMock).toHaveBeenCalledWith(0.999);
        expect(saveRemoteProgressMock).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'book-1' }),
          expect.objectContaining({ pageNum: 210 }),
          localState,
          undefined,
        );
      });

      await closeReaderView();
      expect(target.querySelector('[data-book-id="book-1"]')).toBeNull();
      toggleHideCompletedFilter();

      const state = await inspectReactiveBookState('book-1');
      expect(state).toEqual({
        pagesRead: 200,
        lastReadAt: '2026-04-20T08:00:00.000Z',
      });
    });
  });

  describe('buffered close + immediate reopen', () => {
    it('flushes a navigation still buffered inside ReaderSession on close and preserves the final CFI across an immediate reopen', async () => {
      currentBooks = [makeBook({ pages: 200, pagesRead: 20 })];
      let persistedState = makeLocalState({
        cfi: 'epubcfi(/6/2!/4/2:0)',
        xpath: '//body/DocFragment[1]/body/p[1]',
        percentage: 0.1,
        pendingSync: false,
      });
      getReadingStateMock.mockImplementation(async () => ({ ...persistedState }));
      getProgressMock.mockResolvedValue(makeRemoteProgress({ pageNum: 0, bookScrollId: null }));

      let capturedOnRelocated:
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
            origin: 'restore' | 'navigation',
          ) => void)
        | null = null;
      openSessionMock.mockImplementation(async (...args: unknown[]) => {
        capturedOnRelocated = args[5] as typeof capturedOnRelocated;
      });

      await mountLibrary();
      await openFirstVisibleBook();
      expectLastReaderOpen('epubcfi(/6/2!/4/2:0)', '//body/DocFragment[1]/body/p[1]', 0.1);

      let releaseProgressWrite!: () => void;
      const progressWriteGate = new Promise<void>((resolve) => {
        releaseProgressWrite = resolve;
      });
      let progressWriteStarted = false;
      saveLocalProgressMock.mockImplementationOnce(
        async (_book: BookRecord, cfi: string, xpath: string | null, percentage: number) => {
          progressWriteStarted = true;
          await progressWriteGate;
          persistedState = makeLocalState({
            cfi,
            xpath,
            percentage,
            pendingSync: true,
            syncRevision: 2,
          });
        },
      );

      // Buffer the final navigation inside ReaderSession so it only flushes when closeReader invokes Reader's flush handler.
      waitForPendingNavigationMock.mockImplementationOnce(async () => {
        capturedOnRelocated?.(
          {
            cfi: 'epubcfi(/6/8!/4/12:0)',
            xpath: '//body/DocFragment[4]/body/p[6]',
            href: 'chapter-4.xhtml',
            percentage: 0.72,
            spineIndex: 3,
            pageIndex: 2,
            pageCount: 5,
          },
          'navigation',
        );
      });

      target
        .querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')
        ?.click();
      flushSync();
      target.querySelector<HTMLButtonElement>('button[aria-label="Back to library"]')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(waitForPendingNavigationMock).toHaveBeenCalledTimes(1);
        expect(progressWriteStarted).toBe(true);
      });
      // Reader remains mounted while the flushed relocation's saveLocalProgress write is draining.
      expect(target.querySelector('.reader-shell')).not.toBeNull();
      expect(destroySessionMock).not.toHaveBeenCalled();

      // Release the persistence write and immediately reopen as soon as the library card renders.
      releaseProgressWrite();
      await vi.waitFor(() => {
        expect(target.querySelector('.reader-shell')).toBeNull();
        expect(target.querySelector('[data-book-open]')).not.toBeNull();
      });
      flushSync();

      openSessionMock.mockClear();
      target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledTimes(1);
      });
      expectLastReaderOpen('epubcfi(/6/8!/4/12:0)', '//body/DocFragment[4]/body/p[6]', 0.72);
    });
  });
});
