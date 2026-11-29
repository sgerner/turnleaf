// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { BookRecord, ServerConfig, StoredReadingState } from '../database/database';
import type { KavitaProgress } from '../kavita/types';
import type * as KavitaClientModule from '../kavita/client';
import type * as ThemesModule from '../themes/themes';

const {
  networkGetStatusMock,
  networkAddListenerMock,
  appAddListenerMock,
  appExitMock,
  getBooksMock,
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
  cleanupInterruptedEpubDownloadsMock,
  clearCoverCacheMock,
  cacheCoverMock,
  deleteDownloadedEpubMock,
  downloadEpubMock,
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
  destroySessionMock,
} = vi.hoisted(() => ({
  networkGetStatusMock: vi.fn(),
  networkAddListenerMock: vi.fn(),
  appAddListenerMock: vi.fn(),
  appExitMock: vi.fn(),
  getBooksMock: vi.fn(),
  getReadingStateMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  getSyncStatusMock: vi.fn(),
  acceptRemoteProgressMock: vi.fn(),
  markDownloadedMock: vi.fn(),
  markBookCompletedMock: vi.fn(),
  removeDownloadMock: vi.fn(),
  removeServerMock: vi.fn(),
  reconcileBooksMock: vi.fn(),
  saveLocalProgressMock: vi.fn(),
  saveRemoteProgressMock: vi.fn(),
  saveServerMock: vi.fn(),
  setPreferenceMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  verifyDownloadedEpubMock: vi.fn(),
  cleanupInterruptedEpubDownloadsMock: vi.fn(),
  clearCoverCacheMock: vi.fn(),
  cacheCoverMock: vi.fn(),
  deleteDownloadedEpubMock: vi.fn(),
  downloadEpubMock: vi.fn(),
  flushProgressMock: vi.fn(),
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
  destroySessionMock: vi.fn(),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: networkGetStatusMock,
    addListener: networkAddListenerMock,
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appAddListenerMock,
    exitApp: appExitMock,
  },
}));

vi.mock('../database/database', () => ({
  getBooks: getBooksMock,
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
}));

vi.mock('../downloads/native-download', () => ({
  cacheCover: cacheCoverMock,
  clearCoverCache: clearCoverCacheMock,
  cleanupInterruptedEpubDownloads: cleanupInterruptedEpubDownloadsMock,
  deleteDownloadedEpub: deleteDownloadedEpubMock,
  downloadEpub: downloadEpubMock,
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  verifyDownloadedEpub: verifyDownloadedEpubMock,
}));

vi.mock('../sync/sync', () => ({
  flushProgress: flushProgressMock,
}));

vi.mock('../native/credentials', () => ({
  removeApiKey: vi.fn().mockResolvedValue(undefined),
  saveApiKey: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: loadThemeMock,
    skeletonThemes: ['fennec', 'eink', 'catppuccin'],
  };
});

vi.mock('../kavita/client', async (importOriginal) => {
  const actual = await importOriginal<typeof KavitaClientModule>();
  return {
    ...actual,
    KavitaClient: class MockKavitaClient {
      constructor(
        public readonly baseUrl: string,
        public readonly apiKey: string,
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

vi.mock('../reader/session', () => ({
  resolveReaderKeyboardAction: vi.fn(() => null),
  ReaderSession: class MockReaderSession {
    open = openSessionMock;
    displayServerLocation = displayServerLocationMock;
    displayServerPercentage = displayServerPercentageMock;
    tableOfContents = () => [];
    getVisiblePassages = () => [];
    clearTextSelection = vi.fn();
    updateHighlights = vi.fn();
    destroy = destroySessionMock;
  },
}));

import Library from './Library.svelte';

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    Element.prototype.animate = (() => {
      const anim = {
        currentTime: 0,
        playState: 'running',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {
          anim.playState = 'idle';
        },
        finish() {
          anim.playState = 'finished';
        },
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

describe('Library reading progress helpers and reconciliation flows', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;
  let currentBooks: BookRecord[];

  beforeEach(() => {
    for (const mockFn of [
      networkGetStatusMock,
      networkAddListenerMock,
      appAddListenerMock,
      appExitMock,
      getBooksMock,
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
      cleanupInterruptedEpubDownloadsMock,
      clearCoverCacheMock,
      cacheCoverMock,
      deleteDownloadedEpubMock,
      downloadEpubMock,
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
      destroySessionMock,
    ]) {
      mockFn.mockReset();
    }

    ensureElementAnimate();
    currentBooks = [makeBook()];

    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    networkAddListenerMock.mockResolvedValue({ remove: async () => {} });
    appAddListenerMock.mockResolvedValue({ remove: async () => {} });
    appExitMock.mockResolvedValue(undefined);

    getPreferencesMock.mockResolvedValue(new Map());
    setPreferenceMock.mockResolvedValue(undefined);
    setPreferencesMock.mockResolvedValue(undefined);
    getBooksMock.mockImplementation(async () => currentBooks);
    getReadingStateMock.mockResolvedValue(null);
    getSyncStatusMock.mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    reconcileBooksMock.mockResolvedValue(undefined);
    saveRemoteProgressMock.mockResolvedValue(true);
    acceptRemoteProgressMock.mockResolvedValue(true);
    markBookCompletedMock.mockResolvedValue(undefined);
    saveLocalProgressMock.mockResolvedValue(undefined);
    flushProgressMock.mockResolvedValue(undefined);

    verifyDownloadedEpubMock.mockImplementation(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    }));
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);
    clearCoverCacheMock.mockResolvedValue(undefined);
    deleteDownloadedEpubMock.mockResolvedValue(undefined);
    loadThemeMock.mockResolvedValue(true);

    // Return [] so onMount catalog refresh succeeds and keeps kavitaUnreachable = false.
    getBookSeriesMock.mockResolvedValue([]);
    getCoverMock.mockResolvedValue(new Blob(['cover']));
    getProgressMock.mockRejectedValue(new Error('No remote progress configured'));

    openSessionMock.mockResolvedValue(undefined);
    displayServerLocationMock.mockResolvedValue(true);
    displayServerPercentageMock.mockResolvedValue(undefined);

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
