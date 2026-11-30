// @vitest-environment jsdom

import { types } from 'node:util';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BookRecord,
  ServerConfig,
  StoredReadingState,
  SyncStatus,
} from '../database/database';
import type { KavitaProgress } from '../kavita/types';
import type { ReaderLocation } from '../reader/session';
import type * as ThemesModule from '../themes/themes';
import { bookActionsLabel, openBookLabel } from '../a11y/book-labels';
import { setLocalePreference } from '../i18n/index.svelte';

const mocks = vi.hoisted(() => ({
  nativePlatform: false,
  connected: false,
  books: [] as BookRecord[],
  preferences: new Map<string, string>(),
  syncStatus: {
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  } satisfies SyncStatus,
  getBooks:
    vi.fn<
      (serverId: string, options?: { includeDescription?: boolean }) => Promise<BookRecord[]>
    >(),
  getBookById:
    vi.fn<
      (bookId: string, options?: { includeDescription?: boolean }) => Promise<BookRecord | null>
    >(),
  getReadingState: vi.fn<(bookId: string) => Promise<StoredReadingState | null>>(),
  getPreferences: vi.fn<(keys: readonly string[]) => Promise<Map<string, string>>>(),
  getSyncStatus: vi.fn<(serverId: string) => Promise<SyncStatus>>(),
  acceptRemoteProgress:
    vi.fn<
      (
        book: BookRecord,
        remote: KavitaProgress,
        expectedRevision: number,
        expectedUpdatedAt: string,
      ) => Promise<boolean>
    >(),
  markDownloaded:
    vi.fn<
      (
        bookId: string,
        path: string,
        size: number,
        baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
      ) => Promise<void>
    >(),
  markBookCompleted: vi.fn<(book: BookRecord) => Promise<void>>(),
  removeDownload: vi.fn<(bookId: string) => Promise<void>>(),
  removeDownloads: vi.fn<(bookIds: readonly string[]) => Promise<void>>(),
  removeServer: vi.fn<(serverId: string) => Promise<void>>(),
  reconcileBooks:
    vi.fn<
      (
        serverId: string,
        books: BookRecord[],
        options?: { preserveMissing?: boolean; snapshotStartedAt?: string },
      ) => Promise<Map<string, string>>
    >(),
  saveLocalProgress:
    vi.fn<
      (
        book: BookRecord,
        cfi: string,
        xpath: string | null,
        percentage: number,
        spineIndex?: number,
      ) => Promise<void>
    >(),
  saveRemoteProgress:
    vi.fn<
      (
        book: BookRecord,
        remote: KavitaProgress,
        expected: StoredReadingState | null,
      ) => Promise<boolean>
    >(),
  saveServer: vi.fn<(config: ServerConfig) => Promise<void>>(),
  setPreference: vi.fn<(key: string, value: string) => Promise<void>>(),
  cacheCover: vi.fn<() => Promise<string>>(),
  clearCoverCache: vi.fn<() => Promise<void>>(),
  cleanupInterruptedEpubDownloads: vi.fn<() => Promise<void>>(),
  deleteAllDownloadedEpubs:
    vi.fn<
      (
        relativePaths?: readonly string[],
      ) => Promise<{ removedPaths: string[]; failedPaths: string[] }>
    >(),
  deleteDownloadedEpub: vi.fn<(relativePath: string) => Promise<void>>(),
  downloadEpub: vi.fn<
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
  >(),
  verifyDownloadedEpub: vi.fn<
    (relativePath: string) => Promise<{
      relativePath?: string;
      nativeUri?: string;
      webViewUrl: string;
      size?: number;
    } | null>
  >(),
  removeApiKey: vi.fn<(credentialRef: string) => Promise<void>>(),
  saveApiKey: vi.fn<(credentialRef: string, apiKey: string) => Promise<void>>(),
  flushProgress: vi.fn<() => Promise<void>>(),
  getBookSeries: vi.fn<() => Promise<unknown[]>>(),
  getSeriesDetail: vi.fn<
    () => Promise<{
      volumes: unknown[];
      chapters?: unknown[];
      specials?: unknown[];
      storylineChapters?: unknown[];
      incomplete?: boolean;
    }>
  >(),
  getProgress: vi.fn<(chapterId: number) => Promise<KavitaProgress | null>>(),
  getCover: vi.fn<() => Promise<Blob>>(),
  readerProps: null as null | {
    bookId: string;
    title: string;
    onBack: () => void;
    onRelocated: (location: ReaderLocation) => void;
  },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.nativePlatform,
    getPlatform: () => (mocks.nativePlatform ? 'android' : 'web'),
    convertFileSrc: (uri: string) => `web://${uri}`,
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: async () => ({ remove: async () => undefined }),
    exitApp: async () => undefined,
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: async () => ({
      connected: mocks.connected,
      connectionType: mocks.connected ? 'wifi' : 'none',
    }),
    addListener: async () => ({ remove: async () => undefined }),
  },
}));

vi.mock('../database/database', () => ({
  getBooks: mocks.getBooks,
  getBookById: mocks.getBookById,
  getReadingState: mocks.getReadingState,
  getPreferences: mocks.getPreferences,
  getSyncStatus: mocks.getSyncStatus,
  acceptRemoteProgress: mocks.acceptRemoteProgress,
  markDownloaded: mocks.markDownloaded,
  markBookCompleted: mocks.markBookCompleted,
  removeDownload: mocks.removeDownload,
  removeDownloads: mocks.removeDownloads,
  removeServer: mocks.removeServer,
  reconcileBooks: mocks.reconcileBooks,
  saveLocalProgress: mocks.saveLocalProgress,
  saveRemoteProgress: mocks.saveRemoteProgress,
  saveServer: mocks.saveServer,
  setPreference: mocks.setPreference,
}));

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
  cacheCover: mocks.cacheCover,
  clearCoverCache: mocks.clearCoverCache,
  cleanupInterruptedEpubDownloads: mocks.cleanupInterruptedEpubDownloads,
  deleteAllDownloadedEpubs: mocks.deleteAllDownloadedEpubs,
  deleteDownloadedEpub: mocks.deleteDownloadedEpub,
  downloadEpub: mocks.downloadEpub,
  verifyDownloadedEpub: mocks.verifyDownloadedEpub,
}));

vi.mock('../native/credentials', () => ({
  removeApiKey: mocks.removeApiKey,
  saveApiKey: mocks.saveApiKey,
}));

vi.mock('../sync/sync', () => ({
  flushProgress: mocks.flushProgress,
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['vintage', 'fennec'],
    loadTheme: async () => true,
  };
});

vi.mock('../kavita/client', () => ({
  KavitaError: class KavitaError extends Error {
    constructor(
      readonly kind: string,
      message: string,
      readonly status?: number,
    ) {
      super(message);
    }
  },
  KavitaClient: class {
    readonly baseUrl: string;
    constructor(baseUrl: string) {
      this.baseUrl = baseUrl;
    }
    coverUrl(seriesId: number): string {
      return `${this.baseUrl}/api/Image/series-cover?seriesId=${seriesId}`;
    }
    downloadUrl(chapterId: number): string {
      return `${this.baseUrl}/api/Download/chapter?chapterId=${chapterId}`;
    }
    getBookSeries = mocks.getBookSeries;
    getSeriesDetail = mocks.getSeriesDetail;
    getProgress = mocks.getProgress;
    getCover = mocks.getCover;
  },
}));

vi.mock('./Reader.svelte', () => ({
  default: (_anchor: unknown, props: typeof mocks.readerProps) => {
    mocks.readerProps = props;
  },
}));

import Library from './Library.svelte';

function stubWebAnimations(): void {
  Element.prototype.animate = vi.fn(() => {
    const animation = {
      onfinish: null as (() => void) | null,
      cancel: () => {},
      finish: () => {
        animation.onfinish?.();
      },
      play: () => {},
      pause: () => {},
    };
    queueMicrotask(() => animation.onfinish?.());
    return animation as unknown as Animation;
  });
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

  function makeBook(overrides: Partial<BookRecord> & { id: string; title: string }): BookRecord {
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
    vi.clearAllMocks();
    stubWebAnimations();
    mocks.nativePlatform = false;
    mocks.connected = false;
    mocks.books = [];
    mocks.preferences = new Map();
    mocks.readerProps = null;
    mocks.getBooks.mockImplementation(async () => mocks.books.map((book) => ({ ...book })));
    mocks.getBookById.mockImplementation(async (bookId) => {
      const found = mocks.books.find((book) => book.id === bookId);
      return found ? { ...found } : null;
    });
    mocks.getReadingState.mockResolvedValue(null);
    mocks.getPreferences.mockImplementation(async () => new Map(mocks.preferences));
    mocks.getSyncStatus.mockImplementation(async () => ({ ...mocks.syncStatus }));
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
    mocks.cacheCover.mockResolvedValue('');
    mocks.clearCoverCache.mockResolvedValue(undefined);
    mocks.cleanupInterruptedEpubDownloads.mockResolvedValue(undefined);
    mocks.deleteAllDownloadedEpubs.mockResolvedValue({ removedPaths: [], failedPaths: [] });
    mocks.deleteDownloadedEpub.mockResolvedValue(undefined);
    mocks.downloadEpub.mockReset();
    mocks.verifyDownloadedEpub.mockResolvedValue({ webViewUrl: 'blob:test-book' });
    mocks.removeApiKey.mockResolvedValue(undefined);
    mocks.saveApiKey.mockResolvedValue(undefined);
    mocks.flushProgress.mockResolvedValue(undefined);
    mocks.getBookSeries.mockResolvedValue([]);
    mocks.getSeriesDetail.mockResolvedValue({ volumes: [], incomplete: false });
    mocks.getProgress.mockResolvedValue(null);
    mocks.getCover.mockRejectedValue(new Error('Cover fetch disabled in unit test'));
    stageWidth = 500;
    stageHeight = 800;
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
      makeBook({
        id: 'book-1',
        title: 'A Wizard of Earthsea',
        series: 'Earthsea Cycle',
        pages: 200,
        pagesRead: 100,
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
      }),
      makeBook({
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
      makeBook({
        id: 'book-1',
        title: 'Downloaded Book',
        pages: 200,
        pagesRead: 70,
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
        remoteAvailable: true,
      }),
      makeBook({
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
      makeBook({
        id: 'book-1',
        title: 'The Tombs of Atuan',
        series: 'Earthsea Cycle',
        downloadPath: null,
      }),
    ];

    let reportProgress: ((percent: number | null) => void) | undefined;
    let finishDownload: ((value: { relativePath: string; size: number }) => void) | undefined;
    mocks.downloadEpub.mockImplementation(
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
      makeBook({
        id: `book-${index + 1}`,
        title: `Book ${index + 1}`,
        downloadPath: index === 4 ? null : 'books/ready.epub',
        downloadStatus: index === 4 ? 'none' : 'available',
      }),
    );

    let finishDownload: ((value: { relativePath: string; size: number }) => void) | undefined;
    mocks.downloadEpub.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDownload = resolve;
        }),
    );

    const root = await mountLibrary();

    // With 140px viewport height in list view (~152px rows + 2 overscan rows), rows 0..2 render initially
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
      makeBook({
        id: 'book-1',
        title: 'Downloaded Book',
        pages: 200,
        pagesRead: 70,
        downloadPath: 'books/book-1.epub',
        downloadStatus: 'available',
        remoteAvailable: false,
      }),
      makeBook({
        id: 'book-2',
        title: 'Pending Download',
        downloadPath: null,
      }),
    ];

    let finishDownload: ((value: { relativePath: string; size: number }) => void) | undefined;
    mocks.downloadEpub.mockImplementation(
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
    vi.clearAllMocks();
    stubWebAnimations();
    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      return window.setTimeout(() => callback(performance.now()), 0);
    });
    cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      window.clearTimeout(id);
    });
    window.scrollBy = vi.fn();
    mocks.nativePlatform = true;
    mocks.connected = false;
    mocks.readerProps = null;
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
    mocks.cacheCover.mockResolvedValue('web://cover.img');
    mocks.clearCoverCache.mockResolvedValue(undefined);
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
      target
        .querySelector<HTMLButtonElement>(`[aria-label="${openBookLabel(downloadedBook)}"]`)!
        .click();
      await settle();
      expect(mocks.readerProps).not.toBeNull();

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
      await settle();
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
