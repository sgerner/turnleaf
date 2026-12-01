// @vitest-environment jsdom

import { types } from 'node:util';
import type * as CapacitorCoreModule from '@capacitor/core';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BookRecord,
  ServerConfig,
  StoredReadingState,
  SyncStatus,
} from '../database/database';
import type * as DatabaseModule from '../database/database';
import type * as KavitaClientModule from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import type * as SessionModule from '../reader/session';
import type { ReaderLocation } from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import { bookActionsLabel, openBookLabel } from '../a11y/book-labels';
import { setLocalePreference } from '../i18n/index.svelte';

const {
  mocks,
  networkGetStatusMock,
  networkAddListenerMock,
  appAddListenerMock,
  appExitMock,
  getBookByIdMock,
  getBooksMock,
  getReadingStateMock,
  getPreferencesMock,
  getSyncStatusMock,
  acceptRemoteProgressMock,
  markDownloadedMock,
  markBookCompletedMock,
  removeDownloadMock,
  removeDownloadsMock,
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
  deleteAllDownloadedEpubsMock,
  deleteDownloadedEpubMock,
  downloadEpubMock,
  listDownloadedEpubsMock,
  removeApiKeyMock,
  saveApiKeyMock,
  flushProgressMock,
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
  destroySessionMock,
} = vi.hoisted(() => {
  const networkGetStatusMock =
    vi.fn<() => Promise<{ connected: boolean; connectionType: string }>>();
  const networkAddListenerMock = vi.fn<() => Promise<{ remove: () => Promise<void> }>>();
  const appAddListenerMock = vi.fn<() => Promise<{ remove: () => Promise<void> }>>();
  const appExitMock = vi.fn<() => Promise<void>>();
  const getBooksMock =
    vi.fn<
      (serverId: string, options?: { includeDescription?: boolean }) => Promise<BookRecord[]>
    >();
  const getBookByIdMock =
    vi.fn<
      (bookId: string, options?: { includeDescription?: boolean }) => Promise<BookRecord | null>
    >();
  const getReadingStateMock = vi.fn<(bookId: string) => Promise<StoredReadingState | null>>();
  const getPreferencesMock = vi.fn<(keys: readonly string[]) => Promise<Map<string, string>>>();
  const getSyncStatusMock = vi.fn<(serverId: string) => Promise<SyncStatus>>();
  const acceptRemoteProgressMock =
    vi.fn<
      (
        book: BookRecord,
        remote: KavitaProgress,
        expectedRevision: number,
        expectedUpdatedAt: string,
      ) => Promise<boolean>
    >();
  const markDownloadedMock =
    vi.fn<
      (
        bookId: string,
        path: string,
        size: number,
        baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
      ) => Promise<void>
    >();
  const markBookCompletedMock = vi.fn<(book: BookRecord) => Promise<void>>();
  const removeDownloadMock = vi.fn<(bookId: string) => Promise<void>>();
  const removeDownloadsMock = vi.fn<(bookIds: readonly string[]) => Promise<void>>();
  const removeServerMock = vi.fn<(serverId: string) => Promise<void>>();
  const reconcileBooksMock =
    vi.fn<
      (
        serverId: string,
        books: BookRecord[],
        options?: { preserveMissing?: boolean; snapshotStartedAt?: string },
      ) => Promise<Map<string, string>>
    >();
  const saveLocalProgressMock =
    vi.fn<
      (
        book: BookRecord,
        cfi: string,
        xpath: string | null,
        percentage: number,
        spineIndex?: number,
      ) => Promise<void>
    >();
  const saveRemoteProgressMock =
    vi.fn<
      (
        book: BookRecord,
        remote: KavitaProgress,
        expected: StoredReadingState | null,
      ) => Promise<boolean>
    >();
  const saveServerMock = vi.fn<(config: ServerConfig) => Promise<void>>();
  const setPreferenceMock = vi.fn<(key: string, value: string) => Promise<void>>();
  const setPreferencesMock = vi.fn<() => Promise<void>>();
  const bookDownloadPathMock = vi.fn<(bookId: string) => string | null>();
  const cacheCoverMock = vi.fn<() => Promise<string>>();
  const clearCoverCacheMock = vi.fn<() => Promise<void>>();
  const clearDownloadedBooksMock = vi.fn<() => Promise<void>>();
  const cleanupInterruptedEpubDownloadsMock = vi.fn<() => Promise<void>>();
  const deleteAllDownloadedEpubsMock =
    vi.fn<
      (
        relativePaths?: readonly string[],
      ) => Promise<{ removedPaths: string[]; failedPaths: string[] }>
    >();
  const deleteDownloadedEpubMock = vi.fn<(relativePath: string) => Promise<void>>();
  const downloadEpubMock = vi.fn<
    (
      downloadUrl: string,
      apiKey: string,
      bookId: string,
      onProgress?: (percent: number | null) => void,
    ) => Promise<{
      relativePath: string;
      nativeUri?: string;
      webViewUrl?: string;
      size: number;
    }>
  >();
  const listDownloadedEpubsMock =
    vi.fn<() => Promise<Array<{ relativePath: string; size: number }> | null>>();
  const verifyDownloadedEpubMock = vi.fn<
    (relativePath: string) => Promise<{
      relativePath?: string;
      nativeUri?: string;
      webViewUrl: string;
      size?: number;
    } | null>
  >();
  const removeApiKeyMock = vi.fn<(credentialRef: string) => Promise<void>>();
  const saveApiKeyMock = vi.fn<(credentialRef: string, apiKey: string) => Promise<void>>();
  const flushProgressMock = vi.fn<() => Promise<void>>();
  const loadThemeMock = vi.fn<() => Promise<boolean>>();
  const getBookSeriesMock = vi.fn<() => Promise<unknown[]>>();
  const getSeriesDetailMock = vi.fn<
    () => Promise<{
      volumes: unknown[];
      chapters?: unknown[];
      specials?: unknown[];
      storylineChapters?: unknown[];
      incomplete?: boolean;
    }>
  >();
  const getProgressMock = vi.fn<(chapterId: number) => Promise<KavitaProgress | null>>();
  const getCoverMock = vi.fn<() => Promise<Blob>>();
  const saveProgressMock = vi.fn<() => Promise<void>>();
  const testConnectionMock = vi.fn();
  const openSessionMock = vi.fn();
  const displayServerLocationMock = vi.fn();
  const displayServerPercentageMock = vi.fn();
  const resizeSessionMock = vi.fn();
  const destroySessionMock = vi.fn();

  const mocks = {
    nativePlatform: false,
    useStubReader: false,
    connected: false,
    books: [] as BookRecord[],
    preferences: new Map<string, string>(),
    syncStatus: {
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    } satisfies SyncStatus,
    getBooks: getBooksMock,
    getBookById: getBookByIdMock,
    getReadingState: getReadingStateMock,
    getPreferences: getPreferencesMock,
    getSyncStatus: getSyncStatusMock,
    acceptRemoteProgress: acceptRemoteProgressMock,
    markDownloaded: markDownloadedMock,
    markBookCompleted: markBookCompletedMock,
    removeDownload: removeDownloadMock,
    removeDownloads: removeDownloadsMock,
    removeServer: removeServerMock,
    reconcileBooks: reconcileBooksMock,
    saveLocalProgress: saveLocalProgressMock,
    saveRemoteProgress: saveRemoteProgressMock,
    saveServer: saveServerMock,
    setPreference: setPreferenceMock,
    bookDownloadPath: bookDownloadPathMock,
    cacheCover: cacheCoverMock,
    clearCoverCache: clearCoverCacheMock,
    clearDownloadedBooks: clearDownloadedBooksMock,
    cleanupInterruptedEpubDownloads: cleanupInterruptedEpubDownloadsMock,
    deleteAllDownloadedEpubs: deleteAllDownloadedEpubsMock,
    deleteDownloadedEpub: deleteDownloadedEpubMock,
    downloadEpub: downloadEpubMock,
    listDownloadedEpubs: listDownloadedEpubsMock,
    verifyDownloadedEpub: verifyDownloadedEpubMock,
    removeApiKey: removeApiKeyMock,
    saveApiKey: saveApiKeyMock,
    flushProgress: flushProgressMock,
    getBookSeries: getBookSeriesMock,
    getSeriesDetail: getSeriesDetailMock,
    getProgress: getProgressMock,
    getCover: getCoverMock,
    readerProps: null as null | {
      bookId: string;
      title: string;
      onBack: () => void;
      onRelocated: (location: ReaderLocation) => void;
    },
  };

  return {
    mocks,
    networkGetStatusMock,
    networkAddListenerMock,
    appAddListenerMock,
    appExitMock,
    getBookByIdMock,
    getBooksMock,
    getReadingStateMock,
    getPreferencesMock,
    getSyncStatusMock,
    acceptRemoteProgressMock,
    markDownloadedMock,
    markBookCompletedMock,
    removeDownloadMock,
    removeDownloadsMock,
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
    deleteAllDownloadedEpubsMock,
    deleteDownloadedEpubMock,
    downloadEpubMock,
    listDownloadedEpubsMock,
    removeApiKeyMock,
    saveApiKeyMock,
    flushProgressMock,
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
    destroySessionMock,
  };
});

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => mocks.nativePlatform,
      getPlatform: () => (mocks.nativePlatform ? 'android' : 'web'),
      convertFileSrc: (uri: string) => `web://${uri}`,
    },
  };
});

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
    getReadingState: getReadingStateMock,
    getPreferences: getPreferencesMock,
    getSyncStatus: getSyncStatusMock,
    acceptRemoteProgress: acceptRemoteProgressMock,
    markDownloaded: markDownloadedMock,
    markBookCompleted: markBookCompletedMock,
    removeDownload: removeDownloadMock,
    removeDownloads: removeDownloadsMock,
    removeServer: removeServerMock,
    reconcileBooks: reconcileBooksMock,
    saveLocalProgress: saveLocalProgressMock,
    saveRemoteProgress: saveRemoteProgressMock,
    saveServer: saveServerMock,
    setPreference: setPreferenceMock,
    setPreferences: setPreferencesMock,
  };
});

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {
    constructor(
      readonly status: number | undefined,
      readonly connectionFailed: boolean,
    ) {
      super('The EPUB transfer failed.');
    }
  },
  bookDownloadPath: bookDownloadPathMock,
  cacheCover: cacheCoverMock,
  clearCoverCache: clearCoverCacheMock,
  clearDownloadedBooks: clearDownloadedBooksMock,
  cleanupInterruptedEpubDownloads: cleanupInterruptedEpubDownloadsMock,
  deleteAllDownloadedEpubs: deleteAllDownloadedEpubsMock,
  deleteDownloadedEpub: deleteDownloadedEpubMock,
  downloadEpub: downloadEpubMock,
  listDownloadedEpubs: listDownloadedEpubsMock,
  verifyDownloadedEpub: verifyDownloadedEpubMock,
}));

vi.mock('../native/credentials', () => ({
  removeApiKey: removeApiKeyMock,
  saveApiKey: saveApiKeyMock,
}));

vi.mock('../sync/sync', () => ({
  flushProgress: flushProgressMock,
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['vintage', 'fennec'],
    loadTheme: loadThemeMock,
  };
});

vi.mock('./Reader.svelte', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  return {
    default: (anchor: unknown, props: typeof mocks.readerProps) => {
      if (mocks.useStubReader) {
        mocks.readerProps = props;
        return {};
      }
      return actual.default(anchor, props);
    },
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
      destroy = destroySessionMock;
    },
  };
});

import Library from './Library.svelte';

function stubWebAnimations(): void {
  Element.prototype.animate = vi.fn(() => {
    const animation = {
      currentTime: 0,
      playState: 'running',
      effect: null,
      onfinish: null as ((event?: AnimationPlaybackEvent) => void) | null,
      cancel: () => {
        animation.playState = 'idle';
      },
      finish: () => {
        animation.playState = 'finished';
        animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      },
      play: () => {},
      pause: () => {},
    };
    queueMicrotask(() => {
      if (animation.playState !== 'idle') {
        animation.playState = 'finished';
        animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      }
    });
    return animation as unknown as Animation;
  });
}

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    stubWebAnimations();
  }
}

function resetAllMocks(): void {
  mocks.nativePlatform = false;
  mocks.useStubReader = false;
  mocks.readerProps = null;
  for (const mockFn of [
    networkGetStatusMock,
    networkAddListenerMock,
    appAddListenerMock,
    appExitMock,
    getBookByIdMock,
    getBooksMock,
    getReadingStateMock,
    getPreferencesMock,
    getSyncStatusMock,
    acceptRemoteProgressMock,
    markDownloadedMock,
    markBookCompletedMock,
    removeDownloadMock,
    removeDownloadsMock,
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
    deleteAllDownloadedEpubsMock,
    deleteDownloadedEpubMock,
    downloadEpubMock,
    listDownloadedEpubsMock,
    removeApiKeyMock,
    saveApiKeyMock,
    flushProgressMock,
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
        onServerDeleted: vi.fn(),
        onChangeServerAddress: vi.fn(),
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
    getReadingStateMock.mockResolvedValue(null);
    getPreferencesMock.mockImplementation(async () => new Map(mocks.preferences));
    getSyncStatusMock.mockImplementation(async () => ({ ...mocks.syncStatus }));
    acceptRemoteProgressMock.mockResolvedValue(true);
    markDownloadedMock.mockResolvedValue(undefined);
    markBookCompletedMock.mockResolvedValue(undefined);
    removeDownloadMock.mockResolvedValue(undefined);
    removeDownloadsMock.mockResolvedValue(undefined);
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
    deleteAllDownloadedEpubsMock.mockImplementation(async (paths = []) => ({
      removedPaths: [...paths],
      failedPaths: [],
    }));
    deleteDownloadedEpubMock.mockResolvedValue(undefined);
    listDownloadedEpubsMock.mockResolvedValue(null);
    verifyDownloadedEpubMock.mockResolvedValue({ webViewUrl: 'blob:test-book' });
    removeApiKeyMock.mockResolvedValue(undefined);
    saveApiKeyMock.mockResolvedValue(undefined);
    flushProgressMock.mockResolvedValue(undefined);
    loadThemeMock.mockResolvedValue(true);

    getCoverMock.mockRejectedValue(new Error('Cover fetch disabled in unit test'));
    getBookSeriesMock.mockResolvedValue([]);
    getSeriesDetailMock.mockResolvedValue({ volumes: [], incomplete: false });
    getProgressMock.mockResolvedValue(null);
  });

  afterEach(async () => {
    if (mountedComponent) {
      await unmount(mountedComponent);
      mountedComponent = null;
    }
    stage?.remove();
    stage = null;
    document.body.innerHTML = '';
    setLocalePreference('system');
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

    flushSync(() => {
      setLocalePreference('zh-Hans');
    });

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
});

describe('Library.svelte raw catalog state and batched cleanup', () => {
  const server: ServerConfig = {
    id: 'server',
    displayName: 'Test Kavita',
    baseUrl: 'https://books.example.com',
    credentialRef: 'cred-1',
    kavitaVersion: '0.8.0',
    lastConnectedAt: '2026-01-01T00:00:00.000Z',
  };

  function makeCatalog(count: number, downloadedCount = 0): BookRecord[] {
    return Array.from({ length: count }, (_, index) => {
      const padded = String(index).padStart(5, '0');
      const downloaded = index < downloadedCount;
      return {
        id: `server:1:${index}`,
        serverId: server.id,
        libraryId: 1,
        seriesId: (index % 50) + 1,
        volumeId: index + 1,
        chapterId: index + 1,
        title: `Book ${padded}`,
        author: `Author ${String(index % 25).padStart(2, '0')}`,
        series: `Series ${String(index % 15).padStart(2, '0')}`,
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: downloaded ? `books/server-1-${index}.epub` : null,
        downloadStatus: downloaded ? 'available' : 'none',
        fileSize: downloaded ? 1_048_576 : null,
        remoteAvailable: true,
      };
    });
  }

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function settle(): Promise<void> {
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }

  const mountedInstances: Array<Record<string, unknown>> = [];
  let rafSpy: ReturnType<typeof vi.spyOn> | null = null;
  let cancelRafSpy: ReturnType<typeof vi.spyOn> | null = null;

  function renderLibrary(
    overrides: Partial<{
      onServerDeleted: () => void;
      onOverlayActiveChange: (active: boolean) => void;
    }> = {},
  ) {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: overrides.onServerDeleted ?? vi.fn(),
        onChangeServerAddress: vi.fn(),
        ...(overrides.onOverlayActiveChange
          ? { onOverlayActiveChange: overrides.onOverlayActiveChange }
          : {}),
      },
    });
    flushSync();
    mountedInstances.push(instance);
    return { target, instance };
  }

  beforeEach(() => {
    resetAllMocks();
    stubWebAnimations();
    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      return window.setTimeout(() => callback(performance.now()), 0);
    });
    cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      window.clearTimeout(id);
    });
    window.scrollBy = vi.fn();
    mocks.nativePlatform = true;
    mocks.useStubReader = true;
    mocks.connected = false;
    mocks.readerProps = null;
    appAddListenerMock.mockResolvedValue({ remove: async () => undefined });
    appExitMock.mockResolvedValue(undefined);
    networkGetStatusMock.mockImplementation(async () => ({
      connected: mocks.connected,
      connectionType: mocks.connected ? 'wifi' : 'none',
    }));
    networkAddListenerMock.mockResolvedValue({ remove: async () => undefined });
    loadThemeMock.mockResolvedValue(true);
    mocks.getPreferences.mockResolvedValue(new Map([['syncFurthest', 'false']]));
    mocks.getSyncStatus.mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    mocks.getBooks.mockResolvedValue([]);
    mocks.getBookById.mockResolvedValue(null);
    mocks.getReadingState.mockResolvedValue(null);
    mocks.acceptRemoteProgress.mockResolvedValue(true);
    mocks.markDownloaded.mockResolvedValue(undefined);
    mocks.markBookCompleted.mockResolvedValue(undefined);
    mocks.removeDownload.mockResolvedValue(undefined);
    mocks.removeDownloads.mockResolvedValue(undefined);
    mocks.removeServer.mockResolvedValue(undefined);
    mocks.reconcileBooks.mockResolvedValue(new Map());
    mocks.saveLocalProgress.mockResolvedValue(undefined);
    mocks.saveRemoteProgress.mockResolvedValue(true);
    mocks.saveServer.mockResolvedValue(undefined);
    mocks.setPreference.mockResolvedValue(undefined);
    setPreferencesMock.mockResolvedValue(undefined);
    mocks.bookDownloadPath.mockImplementation(
      (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    );
    mocks.cacheCover.mockResolvedValue('web://cover.img');
    mocks.clearCoverCache.mockResolvedValue(undefined);
    mocks.clearDownloadedBooks.mockResolvedValue(undefined);
    mocks.cleanupInterruptedEpubDownloads.mockResolvedValue(undefined);
    mocks.deleteAllDownloadedEpubs.mockImplementation(async (paths = []) => ({
      removedPaths: [...paths],
      failedPaths: [],
    }));
    mocks.deleteDownloadedEpub.mockResolvedValue(undefined);
    mocks.downloadEpub.mockImplementation(async (_url, _key, safeId) => ({
      relativePath: `books/${safeId}.epub`,
      nativeUri: `file://books/${safeId}.epub`,
      webViewUrl: `web://books/${safeId}.epub`,
      size: 2_097_152,
    }));
    mocks.listDownloadedEpubs.mockResolvedValue(null);
    mocks.verifyDownloadedEpub.mockImplementation(async (path) => ({
      relativePath: path,
      nativeUri: `file://${path}`,
      webViewUrl: `web://${path}`,
      size: 1_048_576,
    }));
    mocks.removeApiKey.mockResolvedValue(undefined);
    mocks.saveApiKey.mockResolvedValue(undefined);
    mocks.flushProgress.mockResolvedValue(undefined);
    mocks.getBookSeries.mockResolvedValue([]);
    mocks.getSeriesDetail.mockResolvedValue({ volumes: [] });
    mocks.getProgress.mockResolvedValue(null);
    mocks.getCover.mockRejectedValue(new Error('Cover fetch disabled in unit test'));
  });

  afterEach(async () => {
    for (const instance of mountedInstances.splice(0)) {
      await unmount(instance);
    }
    document.body.innerHTML = '';
    mocks.nativePlatform = false;
    mocks.useStubReader = false;
    mocks.readerProps = null;
    rafSpy?.mockRestore();
    cancelRafSpy?.mockRestore();
    rafSpy = null;
    cancelRafSpy = null;
    vi.restoreAllMocks();
  });

  it.each([500, 5_000, 10_000])(
    'stores %i BookRecord objects in $state.raw without deep proxies',
    async (size) => {
      let proxiedReads = 0;
      let rawReads = 0;
      const catalog = makeCatalog(size, 2).map((book) => {
        const record = { ...book };
        const rawTitle = record.title;
        Object.defineProperty(record, 'title', {
          enumerable: true,
          configurable: true,
          get() {
            if (types.isProxy(this)) proxiedReads += 1;
            else rawReads += 1;
            return rawTitle;
          },
        });
        return record;
      });
      mocks.getBooks.mockResolvedValueOnce(catalog);

      const { target } = renderLibrary();
      await settle();

      expect(target.textContent).toContain(`${size} of ${size} books`);
      expect(rawReads).toBeGreaterThan(size);
      expect(proxiedReads).toBe(0);
    },
  );

  it('skips reassigning and resorting books when refreshCatalog returns identical ordered rows', async () => {
    mocks.connected = true;
    const initial = makeCatalog(500, 3);
    let refreshedTitleReads = 0;
    const refreshedIdentical = makeCatalog(500, 3).map((book) => {
      const record = { ...book };
      const rawTitle = record.title;
      Object.defineProperty(record, 'title', {
        enumerable: true,
        configurable: true,
        get() {
          refreshedTitleReads += 1;
          return rawTitle;
        },
      });
      return record;
    });
    const refreshGate = createDeferred<Map<string, string>>();
    mocks.reconcileBooks.mockImplementationOnce(() => refreshGate.promise);
    mocks.getBooks.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshedIdentical);

    const { target } = renderLibrary();
    await settle();
    expect(target.textContent).toContain('500 of 500 books');

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare');
    refreshGate.resolve(new Map());
    await settle();

    expect(mocks.reconcileBooks).toHaveBeenCalledOnce();
    expect(mocks.getBooks).toHaveBeenCalledTimes(2);
    expect(localeSpy).not.toHaveBeenCalled();
    // areBookListsEqual compares fields once to verify equality, then skips reassigning books:
    expect(refreshedTitleReads).toBe(500);
  });

  it.each(['title', 'author'] as const)(
    'skips localeCompare when sortOrder is %s across single-book progress and download updates',
    async (order) => {
      mocks.connected = true;
      const catalog = makeCatalog(500, 1);
      mocks.getPreferences.mockResolvedValueOnce(
        new Map([
          ['syncFurthest', 'false'],
          ['librarySort', order],
        ]),
      );
      mocks.getBooks.mockResolvedValue(catalog);
      const { target } = renderLibrary();
      await settle();

      const localeSpy = vi.spyOn(String.prototype, 'localeCompare');

      // 1. Download an undownloaded book: persists to SQLite first, updates storage total & card without localeCompare.
      const downloadDeferred = createDeferred<void>();
      mocks.markDownloaded.mockImplementationOnce(() => downloadDeferred.promise);

      const targetIndex = order === 'author' ? 25 : 1;
      const targetBook = catalog[targetIndex]!;
      const actionBtn = target.querySelector<HTMLButtonElement>(
        `[aria-label="${bookActionsLabel(targetBook)}"]`,
      );
      expect(actionBtn).not.toBeNull();
      actionBtn!.click();
      await settle();

      const downloadForOffline = Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Download for offline'),
      );
      expect(downloadForOffline).toBeDefined();
      downloadForOffline!.click();
      await settle();

      // Before markDownloaded resolves, book is not yet marked offline in memory.
      const targetDownloadedLabel = openBookLabel({
        ...targetBook,
        downloadPath: 'books/downloaded.epub',
      });
      expect(target.querySelector(`[aria-label="${targetDownloadedLabel}"]`)).toBeNull();

      downloadDeferred.resolve();
      await settle();

      expect(target.querySelector(`[aria-label="${targetDownloadedLabel}"]`)).not.toBeNull();

      // Open settings to check storage total updated (1.0 MB + 2.0 MB = 3.0 MB).
      target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
      await settle();
      expect(target.textContent).toContain('3.0 MB');
      target.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
      await settle();

      // 2. Relocated inside Reader: persists first, updates continueBook and visibleBooks without localeCompare.
      const downloadedBook = catalog[0]!;
      mocks.readerProps = null;
      target
        .querySelector<HTMLButtonElement>(`[aria-label="${openBookLabel(downloadedBook)}"]`)!
        .click();
      await vi.waitFor(() => {
        expect(mocks.readerProps).not.toBeNull();
      });

      const progressDeferred = createDeferred<void>();
      mocks.saveLocalProgress.mockImplementationOnce(() => progressDeferred.promise);
      mocks.readerProps!.onRelocated({
        cfi: 'epubcfi(/6/4)',
        xpath: '/html/body/p[1]',
        percentage: 0.45,
        spineIndex: 44,
        href: 'chapter-45.xhtml',
        pageIndex: 0,
        pageCount: 1,
      });
      await settle();
      progressDeferred.resolve();
      await settle();

      mocks.readerProps!.onBack();
      mocks.readerProps = null;
      await settle();

      const findContinueButton = (expectedProgress: string) =>
        Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
          (button) =>
            button.textContent?.includes('Continue reading') &&
            button.textContent?.includes(downloadedBook.title) &&
            button.textContent?.includes(expectedProgress),
        ) ?? null;

      expect(findContinueButton('45%')).not.toBeNull();

      // 3. continueFromKavita on conflict: persists first, updates progress without localeCompare.
      mocks.getReadingState.mockResolvedValueOnce({
        cfi: 'epubcfi(/6/4)',
        xpath: '/html/body/p[1]',
        percentage: 0.45,
        localUpdatedAt: '2026-02-01T00:00:00.000Z',
        syncedLocalUpdatedAt: null,
        serverUpdatedAt: null,
        pendingSync: true,
        syncRevision: 2,
      });
      mocks.getProgress.mockResolvedValueOnce({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 1,
        pageNum: 80,
        bookScrollId: '/html/body/p[8]',
        lastModifiedUtc: '2026-02-02T00:00:00.000Z',
      });

      target
        .querySelector<HTMLButtonElement>(
          `[aria-label="${openBookLabel({ ...downloadedBook, pagesRead: 45 })}"]`,
        )!
        .click();
      await settle();

      const acceptDeferred = createDeferred<boolean>();
      mocks.acceptRemoteProgress.mockImplementationOnce(() => acceptDeferred.promise);
      const continueFromKavitaBtn = Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Continue from Kavita'),
      );
      expect(continueFromKavitaBtn).toBeDefined();
      continueFromKavitaBtn!.click();
      await settle();

      expect(document.body.textContent).toContain('Saving choice');
      acceptDeferred.resolve(true);
      await vi.waitFor(() => {
        expect(mocks.readerProps).not.toBeNull();
      });
      mocks.readerProps!.onBack();
      await settle();

      expect(findContinueButton('80%')).not.toBeNull();

      // 4. Remove single download: persists first, updates storage total without localeCompare.
      target
        .querySelector<HTMLButtonElement>(`[aria-label="${bookActionsLabel(targetBook)}"]`)!
        .click();
      await settle();
      const removeBtn = Array.from(document.body.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Remove download'),
      );
      expect(removeBtn).toBeDefined();
      removeBtn!.click();
      await settle();
      expect(mocks.removeDownload).toHaveBeenCalledWith(targetBook.id);

      // 5. Mark as read: persists first, hides completed book from visibleBooks and clears continueBook without localeCompare.
      const completeDeferred = createDeferred<void>();
      mocks.markBookCompleted.mockImplementationOnce(() => completeDeferred.promise);
      target
        .querySelector<HTMLButtonElement>(`[aria-label="${bookActionsLabel(downloadedBook)}"]`)!
        .click();
      await settle();
      const markReadBtn = Array.from(document.body.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Mark as read'),
      );
      expect(markReadBtn).toBeDefined();
      markReadBtn!.click();
      await settle();

      // Still visible before markBookCompleted resolves.
      expect(target.textContent).toContain('500 of 500 books');
      completeDeferred.resolve();
      await settle();

      expect(target.textContent).toContain('499 of 500 books');
      expect(target.textContent).not.toContain('Continue reading');

      expect(localeSpy).not.toHaveBeenCalled();
    },
  );

  it('batches removeAllDownloads into one filesystem cleanup and one SQLite write while blocking overlaps', async () => {
    const catalog = makeCatalog(500, 500);
    mocks.getBooks.mockResolvedValueOnce(catalog);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const { target } = renderLibrary();
    await settle();

    const cleanupDeferred = createDeferred<{ removedPaths: string[]; failedPaths: string[] }>();
    mocks.deleteAllDownloadedEpubs.mockImplementationOnce(() => cleanupDeferred.promise);

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    expect(target.textContent).toContain('500.0 MB');

    const removeAllBtn = Array.from(target.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Remove all downloaded books'),
    )!;
    removeAllBtn.click();
    await settle();

    // While cleanupInProgress is active, overlapping single-book removal is blocked.
    target.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
    await settle();
    target
      .querySelector<HTMLButtonElement>(`[aria-label="${bookActionsLabel(catalog[0]!)}"]`)!
      .click();
    await settle();
    const singleRemoveBtn = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Remove download'),
    )!;
    singleRemoveBtn.click();
    await settle();
    expect(mocks.removeDownload).not.toHaveBeenCalled();
    expect(target.textContent).toContain(
      'Wait for the current download or cleanup to finish before removing a book.',
    );

    cleanupDeferred.resolve({
      removedPaths: catalog.map((book) => book.downloadPath!),
      failedPaths: [],
    });
    await settle();

    expect(mocks.deleteAllDownloadedEpubs).toHaveBeenCalledOnce();
    expect(mocks.removeDownloads).toHaveBeenCalledExactlyOnceWith(catalog.map((book) => book.id));
    expect(mocks.removeDownload).not.toHaveBeenCalled();
    expect(target.textContent).toContain('Removed 500 downloaded books. Kavita was not changed.');

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    expect(target.textContent).toContain('0.0 MB');
  });

  it('reports failed files during partial removeAllDownloads cleanup and updates SQLite only for removed files', async () => {
    const catalog = makeCatalog(4, 3);
    mocks.getBooks.mockResolvedValueOnce(catalog);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.deleteAllDownloadedEpubs.mockResolvedValueOnce({
      removedPaths: ['books/server-1-0.epub'],
      failedPaths: ['books/server-1-1.epub', 'books/server-1-2.epub'],
    });

    const { target } = renderLibrary();
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Remove all downloaded books'))!
      .click();
    await settle();

    expect(mocks.removeDownloads).toHaveBeenCalledExactlyOnceWith(['server:1:0']);
    expect(mocks.removeDownload).not.toHaveBeenCalled();
    expect(target.textContent).toContain(
      '1 download removed; 2 could not be removed (Book 00001, Book 00002). Try again.',
    );

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    expect(target.textContent).toContain('2.0 MB');
  });

  it('deletes server via bulk EPUB cleanup and removeServer cascade without per-book removeDownload calls', async () => {
    const catalog = makeCatalog(20, 10);
    mocks.getBooks.mockResolvedValueOnce(catalog);
    const onServerDeleted = vi.fn();

    const { target } = renderLibrary({ onServerDeleted });
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Delete server')!
      .click();
    await settle();

    const cleanupDeferred = createDeferred<{ removedPaths: string[]; failedPaths: string[] }>();
    mocks.deleteAllDownloadedEpubs.mockImplementationOnce(() => cleanupDeferred.promise);

    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Delete now')!
      .click();
    await settle();

    expect(mocks.deleteAllDownloadedEpubs).toHaveBeenCalledExactlyOnceWith(
      catalog.slice(0, 10).map((book) => book.downloadPath!),
    );
    expect(mocks.removeServer).not.toHaveBeenCalled();

    cleanupDeferred.resolve({
      removedPaths: catalog.slice(0, 10).map((book) => book.downloadPath!),
      failedPaths: [],
    });
    await settle();

    expect(mocks.clearCoverCache).toHaveBeenCalledOnce();
    expect(mocks.removeApiKey).toHaveBeenCalledExactlyOnceWith(server.credentialRef);
    expect(mocks.removeServer).toHaveBeenCalledExactlyOnceWith(server.id);
    expect(mocks.removeDownload).not.toHaveBeenCalled();
    expect(mocks.removeDownloads).not.toHaveBeenCalled();
    expect(onServerDeleted).toHaveBeenCalledOnce();
  });

  it('keeps the server configuration when bulk EPUB cleanup reports failed paths', async () => {
    const catalog = makeCatalog(20, 10);
    mocks.getBooks.mockResolvedValueOnce(catalog);
    const { target } = renderLibrary();
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Delete server')!
      .click();
    await settle();

    mocks.deleteAllDownloadedEpubs.mockResolvedValueOnce({
      removedPaths: [],
      failedPaths: ['books/server-0-1.epub'],
    });
    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Delete now')!
      .click();
    await settle();

    expect(mocks.removeApiKey).not.toHaveBeenCalled();
    expect(mocks.removeServer).not.toHaveBeenCalled();
    expect(target.textContent).toContain('Could not remove the server safely');
    expect(target.textContent).toContain('Retry cleanup before deleting this server.');
  });

  it('keeps DialogShell header/body layout, overlay inert state, and focus handling across delete confirmation', async () => {
    const catalog = makeCatalog(4, 2);
    mocks.getBooks.mockResolvedValueOnce(catalog);
    const onOverlayActiveChange = vi.fn();

    const { target } = renderLibrary({ onOverlayActiveChange });
    await settle();

    const isInert = (element: HTMLElement) =>
      Boolean(element.inert || element.hasAttribute('inert'));

    const main = target.querySelector<HTMLElement>('main')!;
    expect(isInert(main)).toBe(false);
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(false);

    const openSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Open settings"]',
    )!;
    openSettingsBtn.focus();
    openSettingsBtn.click();
    await settle();

    expect(isInert(main)).toBe(true);
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(true);

    const dialog = target.querySelector<HTMLElement>('[role="dialog"]')!;
    const header = dialog.querySelector<HTMLElement>('.dialog-header')!;
    const body = dialog.querySelector<HTMLElement>('.dialog-body')!;
    const closeSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close settings"]',
    )!;
    const deleteServerBtn = Array.from(body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Delete server',
    )!;
    const removeAllBtn = Array.from(body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Remove all downloaded books'),
    )!;

    expect(header.contains(closeSettingsBtn)).toBe(true);
    expect(body.classList.contains('overflow-y-auto')).toBe(true);
    expect(body.contains(deleteServerBtn)).toBe(true);
    expect(body.contains(removeAllBtn)).toBe(true);
    expect(document.activeElement).toBe(closeSettingsBtn);

    deleteServerBtn.focus();
    deleteServerBtn.click();
    await settle();

    const confirmRegion = body.querySelector<HTMLElement>(
      '[aria-labelledby="library-confirm-delete-server-title"]',
    )!;
    const deleteNowBtn = Array.from(
      confirmRegion.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Delete now')!;
    const cancelDeleteBtn = Array.from(
      confirmRegion.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    const settingsSectionsWrapper = body.firstElementChild as HTMLElement;

    expect(confirmRegion).not.toBeNull();
    expect(isInert(settingsSectionsWrapper)).toBe(true);
    expect(isInert(main)).toBe(true);
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(true);
    expect(document.activeElement).toBe(deleteNowBtn);

    // Forward Tab from Cancel wraps directly to Close settings, skipping inert settings controls.
    cancelDeleteBtn.focus();
    cancelDeleteBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(closeSettingsBtn);

    // Pressing Escape inside delete confirmation cancels confirmation first and restores focus to Delete server.
    deleteNowBtn.focus();
    deleteNowBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();

    expect(
      body.querySelector('[aria-labelledby="library-confirm-delete-server-title"]'),
    ).toBeNull();
    expect(isInert(settingsSectionsWrapper)).toBe(false);
    expect(target.querySelector('[role="dialog"]')).not.toBeNull();
    expect(isInert(main)).toBe(true);
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(true);
    expect(document.activeElement).toBe(deleteServerBtn);

    closeSettingsBtn.click();
    await settle();

    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(isInert(main)).toBe(false);
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(false);
    expect(document.activeElement).toBe(openSettingsBtn);
  });

  it('reloads covers on unchanged catalog refresh and updates card progress after reader close', async () => {
    const initialBook: BookRecord = {
      ...makeCatalog(1, 0)[0]!,
      title: 'Turnleaf CI EPUB',
      author: null,
      series: 'Turnleaf CI EPUB',
      pages: 2,
      pagesRead: 0,
    };
    mocks.connected = true;
    mocks.getBooks
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...initialBook }])
      .mockResolvedValueOnce([{ ...initialBook }]);
    mocks.getBookSeries.mockResolvedValue([
      {
        id: initialBook.seriesId,
        libraryId: initialBook.libraryId,
        name: initialBook.title,
        format: 3,
        pages: 2,
        pagesRead: 0,
        created: initialBook.createdAt,
      },
    ]);
    mocks.getSeriesDetail.mockResolvedValue({
      chapters: [],
      specials: [],
      storylineChapters: [],
      volumes: [
        {
          id: initialBook.volumeId,
          chapters: [
            {
              id: initialBook.chapterId,
              volumeId: initialBook.volumeId,
              title: initialBook.title,
              titleName: initialBook.title,
              pages: 2,
              pagesRead: 0,
              format: 3,
              writers: [],
              files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
            },
          ],
        },
      ],
    });
    mocks.cacheCover
      .mockRejectedValueOnce(new Error('Cross-origin redirect blocked'))
      .mockResolvedValue('web://covers/series-1.png');
    mocks.downloadEpub.mockResolvedValue({
      relativePath: 'books/server-1-0.epub',
      nativeUri: 'file:///data/books/server-1-0.epub',
      webViewUrl: 'web://books/server-1-0.epub',
      size: 2048,
    });
    mocks.verifyDownloadedEpub.mockResolvedValue({
      relativePath: 'books/server-1-0.epub',
      nativeUri: 'file:///data/books/server-1-0.epub',
      webViewUrl: 'web://books/server-1-0.epub',
      size: 2048,
    });
    mocks.getProgress.mockResolvedValue({
      libraryId: 1,
      seriesId: initialBook.seriesId,
      volumeId: initialBook.volumeId,
      chapterId: initialBook.chapterId,
      pageNum: 0,
    });

    const { target } = renderLibrary();
    await settle();
    await settle();

    expect(mocks.cacheCover).toHaveBeenCalledTimes(1);
    expect(
      target.querySelector('[data-book-open]')?.parentElement?.querySelector('img'),
    ).toBeNull();

    // Refreshing when getBooks returns identical records still increments coverReloadRequest.
    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await settle();
    await settle();

    expect(mocks.cacheCover).toHaveBeenCalledTimes(2);
    expect(
      target
        .querySelector('[data-book-open]')
        ?.parentElement?.querySelector<HTMLImageElement>('img')?.src,
    ).toBe('web://covers/series-1.png');

    // Download and open reader, relocate to chapter 2 (50%), then return to library.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await settle();
    await settle();

    expect(mocks.readerProps?.bookId).toBe(initialBook.id);
    mocks.readerProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/2:0)',
      xpath: '//body/DocFragment[2]/body/h1',
      href: 'chapter-2.xhtml',
      percentage: 0.5,
      spineIndex: 1,
      pageIndex: 0,
      pageCount: 1,
    });
    await settle();

    mocks.readerProps!.onBack();
    await settle();
    await settle();

    expect(
      target.querySelector(
        `[aria-label="Open ${initialBook.title}, downloaded for offline reading, 50% complete"]`,
      ),
    ).not.toBeNull();
    expect(target.textContent).toContain('Continue reading');
    expect(
      target
        .querySelector('[data-book-open]')
        ?.parentElement?.querySelector<HTMLImageElement>('img')?.src,
    ).toBe('web://covers/series-1.png');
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
    getReadingStateMock.mockResolvedValue(null);
    getSyncStatusMock.mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    reconcileBooksMock.mockResolvedValue(new Map());
    removeDownloadsMock.mockResolvedValue(undefined);
    saveRemoteProgressMock.mockResolvedValue(true);
    acceptRemoteProgressMock.mockResolvedValue(true);
    markBookCompletedMock.mockResolvedValue(undefined);
    saveLocalProgressMock.mockResolvedValue(undefined);
    flushProgressMock.mockResolvedValue(undefined);
    removeApiKeyMock.mockResolvedValue(undefined);
    saveApiKeyMock.mockResolvedValue(undefined);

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
    deleteAllDownloadedEpubsMock.mockImplementation(async (paths = []) => ({
      removedPaths: [...paths],
      failedPaths: [],
    }));
    deleteDownloadedEpubMock.mockResolvedValue(undefined);
    listDownloadedEpubsMock.mockResolvedValue(null);
    loadThemeMock.mockResolvedValue(true);

    // Return [] so onMount catalog refresh succeeds and keeps kavitaUnreachable = false.
    getBookSeriesMock.mockResolvedValue([]);
    getCoverMock.mockResolvedValue(new Blob(['cover']));
    getProgressMock.mockRejectedValue(new Error('No remote progress configured'));

    openSessionMock.mockResolvedValue(undefined);
    displayServerLocationMock.mockResolvedValue(true);
    displayServerPercentageMock.mockResolvedValue(undefined);
    resizeSessionMock.mockResolvedValue(undefined);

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
        onServerDeleted: vi.fn(),
        onChangeServerAddress: vi.fn(),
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
    markReadButton!.click();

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
});
