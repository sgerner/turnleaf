<script lang="ts">
  import { App } from '@capacitor/app';
  import { Capacitor } from '@capacitor/core';
  import { Network, type ConnectionStatus } from '@capacitor/network';
  import { tick, onDestroy, onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { fade, fly } from 'svelte/transition';
  import {
    getBookById,
    getBooks,
    getReadingState,
    getPreferences,
    getSyncStatus,
    acceptRemoteProgress,
    isBookDownloadOutdated,
    markDownloaded,
    markBookCompleted,
    removeDownload,
    removeServer,
    reconcileBooks,
    saveLocalProgress,
    saveRemoteProgress,
    saveServer,
    setPreference,
    type BookRecord,
    type ServerConfig,
    type SyncStatus,
    type StoredReadingState,
  } from '../database/database';
  import {
    bookDownloadPath,
    cacheCover,
    clearCoverCache,
    clearDownloadedBooks,
    cleanupInterruptedEpubDownloads,
    deleteDownloadedEpub,
    EPUB_DOWNLOAD_ENDPOINT,
    EpubTransferError,
    listDownloadedEpubs,
    verifyDownloadedEpub,
    type DownloadedBookFile,
    type LocalBookFile,
  } from '../downloads/native-download';
  import {
    beginEpubDownloadSession,
    isDownloadAbortError,
    type EpubDownloadSession,
  } from '../downloads/download-session';
  import { EpubValidationError } from '../downloads/epub-validation';
  import {
    createSharedCoverLoader,
    loadCoversWithConcurrency,
    type CoverLoadItem,
  } from '../downloads/cover-loader';
  import { KavitaClient, KavitaError } from '../kavita/client';
  import {
    applyKavitaFailure,
    applyKavitaSuccess,
    applyNetworkStatusChange,
    canAttemptKavitaRequest,
    createReachabilityState,
    hasActiveTransport,
    isKavitaNetworkFailure,
    type ReachabilityState,
  } from '../kavita/reachability';
  import { mapSeriesToBooks } from '../kavita/mapper';
  import { normalizeKavitaUtcTimestamp } from '../kavita/normalization';
  import type { KavitaProgress } from '../kavita/types';
  import type { ReaderLocation } from '../reader/session';
  import { removeApiKey, saveApiKey } from '../native/credentials';
  import { clearDiagnostics, recordDiagnostic } from '../diagnostics/log';
  import { fetchLatestGithubRelease, type ReleaseBanner } from '../github/releases';
  import { chooseOpenProgress, shouldPreferFurthest, toKavitaPageNumber } from '../sync/conflict';
  import { flushProgress } from '../sync/sync';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import DialogShell from './DialogShell.svelte';
  import TurnleafLogo from './TurnleafLogo.svelte';
  import ModalDialog from './ModalDialog.svelte';
  import {
    prepareBookOpen,
    type DownloadedBookResult,
    type OpenProgressCheckResult,
  } from './book-open';
  import {
    calculateVirtualWindow,
    columnsForLibraryWidth,
    GRID_GAP_PX,
    GRID_ROW_GAP_PX,
    LIST_ROW_GAP_PX,
    resultsContainerHeight,
    rowHeightFor,
    type LibraryViewMode,
    type VirtualWindow,
  } from './library-virtualization';
  import {
    DEFAULT_THEME,
    isSkeletonTheme,
    loadTheme,
    skeletonThemes,
    themeSwatches,
    type SkeletonTheme,
  } from '../themes/themes';
  import {
    bookActionsLabel,
    distinctBookSeries,
    downloadProgressLabel,
    downloadProgressValueText,
    openBookLabel,
  } from '../a11y/book-labels';
  import {
    getLocalePreference,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    SUPPORTED_LOCALES,
    t,
  } from '../i18n/index.svelte';
  import { activeElement, focusModal, restoreModalFocus } from '../a11y/modal-focus';

  let {
    server,
    apiKey,
    theme,
    mode,
    onThemeChange,
    onModeChange,
    onApiKeyChange,
    onServerDeleted,
    onChangeServerAddress,
    onReaderOpenChange,
    onOverlayActiveChange,
    onCheckForUpdates,
  }: {
    server: ServerConfig;
    apiKey: string;
    theme: string;
    mode: 'light' | 'dark';
    onThemeChange: (theme: SkeletonTheme) => void;
    onModeChange: (mode: 'light' | 'dark') => void;
    onApiKeyChange: (apiKey: string) => void;
    onServerDeleted: () => void;
    onChangeServerAddress: () => void;
    onReaderOpenChange?: ((open: boolean) => void) | undefined;
    onOverlayActiveChange?: (active: boolean) => void;
    onCheckForUpdates?: (() => Promise<ReleaseBanner | null>) | undefined;
  } = $props();
  type LibrarySortOrder = 'title' | 'author' | 'recent';
  let activeApiKey = $derived(apiKey);
  const client = $derived(new KavitaClient(server.baseUrl, activeApiKey, ensureClientTransport));
  const serverOrigin = $derived(new URL(server.baseUrl).origin);
  const COVER_LOAD_CONCURRENCY = 6;
  const sharedCoverLoader = createSharedCoverLoader<string | Blob>(
    async (seriesId, signal) => {
      const allowCoverDownload = async (): Promise<boolean> =>
        !initialRefreshPending &&
        (await networkAvailable({ manual: false })) &&
        !initialRefreshPending;
      if (Capacitor.isNativePlatform()) {
        try {
          return await cacheCover(
            client.coverUrl(seriesId),
            activeApiKey,
            seriesId,
            signal,
            server.id,
            allowCoverDownload,
            serverOrigin,
            {
              offlineFallback: !initialRefreshPending,
              beforeTransfer: (transferSignal) =>
                !transferSignal?.aborted &&
                !initialRefreshPending &&
                networkAvailable({ manual: false }),
            },
          );
        } catch (error) {
          if (!signal.aborted && isKavitaNetworkFailure(error)) {
            markKavitaUnreachable();
          }
          throw error;
        }
      }
      if (!(await allowCoverDownload())) throw new Error('Offline');
      try {
        const blob = await client.getCover(seriesId, signal);
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return blob;
      } catch (error) {
        if (!signal.aborted && isKavitaNetworkFailure(error)) {
          markKavitaUnreachable();
        }
        throw error;
      }
    },
    {
      concurrency: COVER_LOAD_CONCURRENCY,
      readCached: (seriesId, signal) => {
        if (!Capacitor.isNativePlatform()) return null;
        return (async () => {
          try {
            return await cacheCover(
              client.coverUrl(seriesId),
              activeApiKey,
              seriesId,
              signal,
              server.id,
              false,
              serverOrigin,
              { offlineFallback: !canAttemptKavitaRequest(reachability, { manual: false }) },
            );
          } catch (error) {
            if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
              throw error;
            }
            return null;
          }
        })();
      },
    },
  );
  let books = $state<BookRecord[]>([]);
  let displayableBooks = $derived(
    books.filter(
      (book) =>
        book.remoteAvailable !== false || Boolean(book.downloadPath) || Boolean(book.hasLocalData),
    ),
  );
  let query = $state('');
  let offlineMessage = $state('');
  let downloadedOnly = $state(false);
  let hideCompleted = $state(true);
  let queryTerms = $derived(normalizeLibrarySearch(query).split(' ').filter(Boolean));
  let sortOrder = $state<LibrarySortOrder>('title');
  let authorFilter = $state('');
  let seriesFilter = $state('');
  let filtersVisible = $state(false);
  let viewMode = $state<LibraryViewMode>('grid');
  let advancedFiltersActive = $derived(
    sortOrder !== 'title' || Boolean(authorFilter) || Boolean(seriesFilter),
  );
  let libraryFiltersActive = $derived(
    Boolean(query.trim()) || downloadedOnly || hideCompleted || advancedFiltersActive,
  );
  let authors = $derived(
    [
      ...new Set(
        displayableBooks
          .map((book) => book.author)
          .filter((author): author is string => Boolean(author)),
      ),
    ].sort((a, b) => a.localeCompare(b)),
  );
  let seriesNames = $derived(
    [
      ...new Set(
        displayableBooks
          .map((book) => book.series)
          .filter((series): series is string => Boolean(series)),
      ),
    ].sort((a, b) => a.localeCompare(b)),
  );
  const searchableText = $derived(
    new Map(
      displayableBooks.map((book) => [
        book.id,
        normalizeLibrarySearch(`${book.title} ${book.author ?? ''} ${book.series ?? ''}`),
      ]),
    ),
  );
  const sortedBooks = $derived(
    [...displayableBooks].sort((a, b) => {
      if (sortOrder === 'recent') {
        return (
          (b.lastReadAt ?? '').localeCompare(a.lastReadAt ?? '') || a.title.localeCompare(b.title)
        );
      }
      if (sortOrder === 'author') {
        return (
          (a.author ?? '').localeCompare(b.author ?? '') ||
          a.title.localeCompare(b.title) ||
          a.id.localeCompare(b.id)
        );
      }
      return a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
    }),
  );
  const visibleBooks = $derived(
    sortedBooks.filter((book) => {
      const completed = book.pages > 0 && book.pagesRead >= book.pages;
      return (
        queryTerms.every((term) => searchableText.get(book.id)?.includes(term)) &&
        (!downloadedOnly || Boolean(book.downloadPath)) &&
        (!hideCompleted || !completed) &&
        (!authorFilter || book.author === authorFilter) &&
        (!seriesFilter || book.series === seriesFilter)
      );
    }),
  );
  // Surface the most recently read, downloaded, in-progress book as a one-tap resume.
  let continueBook = $derived.by(() => {
    let latest: BookRecord | null = null;
    for (const book of displayableBooks) {
      if (!book.downloadPath || book.pages <= 0 || book.pagesRead >= book.pages || !book.lastReadAt)
        continue;
      if (!latest || book.lastReadAt.localeCompare(latest.lastReadAt ?? '') > 0) latest = book;
    }
    return latest;
  });
  let reading = $state<{
    book: BookRecord;
    url: string;
    cfi: string | null;
    xpath: string | null;
    percentage: number | null;
  } | null>(null);
  let readerBackHandler: (() => boolean) | null = null;
  let conflict = $state<{
    book: BookRecord;
    url: string;
    local: StoredReadingState;
    remote: KavitaProgress;
  } | null>(null);
  let conflictRemoteUpdatedAt = $derived(
    conflict ? normalizeKavitaUtcTimestamp(conflict.remote.lastModifiedUtc) : null,
  );
  let conflictError = $state('');
  const covers = new SvelteMap<number, string>();
  let coverReloadRequest = $state(0);
  let loading = $state(true);
  let refreshing = $state(false);
  let refreshWork: Promise<void> | null = null;
  let refreshController: AbortController | null = null;
  type CancelDownloadReason = 'user' | 'offline' | 'cleanup' | 'server-edit' | 'destroy';
  interface ActiveDownloadEntry {
    book: BookRecord;
    session: EpubDownloadSession;
    cancelReason: CancelDownloadReason | null;
    abortedBeforeStart: boolean;
  }

  let downloadingBookId = $state<string | null>(null);
  let downloadingBook = $state<BookRecord | null>(null);
  let downloadProbeBookIds = $state<string[]>([]);
  let downloadActive = $derived(Boolean(downloadingBookId) || downloadProbeBookIds.length > 0);
  let serverEditRevision = 0;
  let downloadPercent = $state<number | null>(null);
  let cleanupInProgress = $state(false);
  let cleanupRevision = 0;
  let localEpubFiles = $state<LocalBookFile[] | null>(null);
  let localReconcileWork: Promise<void> = Promise.resolve();
  let downloadedStorageBytes = $derived(
    localEpubFiles !== null
      ? localEpubFiles.reduce((sum, file) => sum + file.size, 0)
      : books.reduce((sum, book) => sum + (book.downloadPath ? (book.fileSize ?? 0) : 0), 0),
  );
  let removableDownloadCount = $derived.by(() => {
    const candidates = books.filter((book) => Boolean(book.downloadPath));
    if (localEpubFiles === null) return candidates.length;
    const trackedPaths = new Set(
      candidates.map((book) => book.downloadPath).filter((path): path is string => Boolean(path)),
    );
    const unmatched = localEpubFiles.filter((file) => !trackedPaths.has(file.relativePath)).length;
    return candidates.length + unmatched;
  });
  let downloadFailureBook = $state<BookRecord | null>(null);
  let downloadNotice = $state('');
  let failedDownloadCleanupPath = $state<string | null>(null);
  let downloadNeedsRefresh = $state(false);
  let activeDownloadEntry = $state.raw<ActiveDownloadEntry | null>(null);
  let downloadTrayElement = $state<HTMLElement | null>(null);
  let downloadTrayActionButton = $state<HTMLButtonElement | null>(null);
  let lastDownloadCancelMessage = '';
  let pendingDownloadSettlements: Array<{
    key: string;
    entry: ActiveDownloadEntry;
    promise: Promise<void>;
  }> = [];

  async function waitForPendingDownloadSettlements(targetKey?: string): Promise<void> {
    while (true) {
      const matching =
        targetKey !== undefined
          ? pendingDownloadSettlements
              .filter((item) => item.key === targetKey)
              .map((item) => item.promise)
          : pendingDownloadSettlements.map((item) => item.promise);
      if (matching.length === 0) return;
      await Promise.allSettled(matching);
    }
  }

  function hasUnwindingDownloadSettlements(targetKey?: string, committedOnly = false): boolean {
    return pendingDownloadSettlements.some(
      (item) =>
        item.entry !== activeDownloadEntry &&
        (targetKey === undefined || item.key === targetKey) &&
        (!committedOnly || item.entry.session.committed),
    );
  }

  async function waitForUnwindingDownloadSettlements(
    targetKey?: string,
    committedOnly = false,
  ): Promise<boolean> {
    let waited = false;
    while (true) {
      const matching = pendingDownloadSettlements
        .filter(
          (item) =>
            item.entry !== activeDownloadEntry &&
            (targetKey === undefined || item.key === targetKey) &&
            (!committedOnly || item.entry.session.committed),
        )
        .map((item) => item.promise);
      if (matching.length === 0) return waited;
      waited = true;
      await Promise.allSettled(matching);
    }
  }
  const activeDownloadBook = $derived(
    downloadingBookId
      ? (books.find((item) => item.id === downloadingBookId) ?? downloadingBook)
      : null,
  );
  const RECONNECT_FAST_POLL_CHECKS = 30;
  const MAX_RECONNECT_SETTLE_CHECKS = 84;
  let reachability = $state<ReachabilityState>(
    createReachabilityState(
      { connected: true, connectionType: 'unknown' },
      { native: false, browserOnline: true },
    ),
  );
  const offline = $derived(reachability.offline);
  const internetOffline = $derived(offline || !reachability.validated);
  let initialRefreshPending = false;
  let lastKnownNativeStatus: ConnectionStatus | null = null;
  let nativeConnectivityRecheckTimer: number | null = null;
  let reconnectSettleTimer: number | null = null;
  let reconnectSettleChecks = 0;
  type ProgressSyncOptions = {
    manual?: boolean;
    showFeedback?: boolean;
    recoveryProbe?: boolean;
  };

  type ProgressSyncOutcome =
    | { status: 'completed'; uploadedCount: number }
    | { status: 'unavailable' }
    | { status: 'abortedByDisconnect'; uploadedCount: number }
    | { status: 'skipped' }
    | { status: 'failed'; error: unknown; uploadedCount: number };

  let reconnectBringUpActive = false;
  let reconnectRefreshNeeded = false;
  let reconnectSyncRetryTimer: number | null = null;
  let reconnectSyncRetryCount = 0;
  let message = $state('');
  let messageRevision = 0;
  let syncStatus = $state<SyncStatus>({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  });
  let syncing = $state(false);
  let syncWork: Promise<void> | null = null;
  let syncAttempt: Promise<ProgressSyncOutcome> | null = null;
  let syncAttemptAllowedProbe = false;
  let syncAttemptShowFeedback = false;
  let pendingReconnectSync = false;
  let activeSyncStartRevision: number | null = null;
  let resolvingOpenProgress = $state(false);
  let openProgressProbe = $state.raw<AbortController | null>(null);
  let activeOpenController: AbortController | null = null;
  let openingBookId: string | null = null;
  let openingBookStartedDownloaded = false;
  let openGeneration = 0;
  let localProgressWriteGeneration = 0;
  let acceptingRemoteProgress = $state(false);
  const DISMISSED_RELEASE_PREFERENCE_KEY = 'dismissedReleaseVersion';
  const isAndroid = Capacitor.getPlatform() === 'android';
  const displayAppVersion = __APP_VERSION__.split('+', 1)[0] ?? __APP_VERSION__;
  let settingsVisible = $state(false);
  let checkingForUpdates = $state(false);
  let updateCheckStatus = $state('');
  let checkForUpdatesButton = $state<HTMLButtonElement | null>(null);
  let pendingTheme = $derived<SkeletonTheme>(isSkeletonTheme(theme) ? theme : DEFAULT_THEME);
  let pendingMode = $derived<'light' | 'dark'>(mode);
  let pendingAutoSync = $state(false);
  let replacementApiKey = $state('');
  let showReplacementKey = $state(false);
  let appearanceError = $state('');
  let settingsError = $state('');
  let themeSwitchSequence = 0;
  let replacingApiKey = $state(false);
  let deletingServer = $state(false);
  let confirmDeleteServer = $state(false);
  let credentialCleanupComplete = false;
  let actionMenuBook = $state<BookRecord | null>(null);
  const downloadTrayVisible = $derived(
    !settingsVisible &&
      !actionMenuBook &&
      !conflict &&
      Boolean(downloadingBookId || downloadFailureBook || failedDownloadCleanupPath),
  );
  let settingsDialog = $state<HTMLElement | null>(null);
  let settingsOpener: HTMLElement | null = null;
  let libraryMain = $state<HTMLElement | null>(null);
  let virtualGrid = $state<HTMLElement | null>(null);
  let gridColumns = $state(2);
  let rowHeight = $state(400);
  let virtualWindow = $state<VirtualWindow>(calculateVirtualWindow(0, 2, 400, 0, 0));
  let focusedRow = $state(-1);
  let measuredCardHeight = 0;
  let measuredLayoutKey = '';
  let cardResizeObserver: ResizeObserver | null = null;
  const renderedRows = $derived.by(() => {
    const { firstRow, lastRow, totalRows } = virtualWindow;
    const rows = Array.from({ length: lastRow - firstRow + 1 }, (_, offset) => firstRow + offset);
    if (focusedRow >= 0 && focusedRow < firstRow && focusedRow < totalRows)
      rows.unshift(focusedRow);
    if (focusedRow > lastRow && focusedRow < totalRows) rows.push(focusedRow);
    return rows;
  });
  let visibleCoverKey = $derived.by(() => {
    if (reading) return `${coverReloadRequest}:`;
    const firstIndex = virtualWindow.startIndex;
    const endIndex = virtualWindow.endIndex;
    const viewportBooks =
      endIndex > firstIndex
        ? visibleBooks.slice(firstIndex, endIndex)
        : visibleBooks.slice(0, Math.min(visibleBooks.length, gridColumns * 3));
    const booksToCover = continueBook ? [continueBook, ...viewportBooks] : viewportBooks;
    return `${coverReloadRequest}:${[...new Set(booksToCover.map((book) => book.seriesId))].join(',')}`;
  });
  let scrollContainer: HTMLElement | null = null;
  let scrollTarget: HTMLElement | Window | null = null;
  let cachedGridWidth = 400;
  let cachedListTop = 0;
  let cachedViewportHeight = 0;
  let cachedRootFontPx = 16;
  let cachedTextScaling = 1;
  let typographyMetricsDirty = true;
  let layoutMetricsDirty = true;
  let observedTheme = untrack(() => theme);
  let virtualizationFrame: number | null = null;
  let syncTimer: number | null = null;
  const cleanups: Array<() => Promise<void>> = [];
  const SERIES_DETAIL_BATCH_SIZE = 8;
  const VIRTUALIZATION_OVERSCAN_ROWS = 2;
  const OFFSCREEN_COVER_LIMIT = 48;
  let destroyed = false;
  let coverLoadController: AbortController | null = null;
  let coverLoadGeneration = 0;

  function normalizeLibrarySearch(value: string): string {
    return value
      .normalize('NFKD')
      .toLowerCase()
      .replace(/\p{M}/gu, '')
      .replace(/['’]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function progressOf(book: BookRecord): number {
    return book.pages ? Math.min(100, (book.pagesRead / book.pages) * 100) : 0;
  }

  function parseSortOrder(value: string | null): LibrarySortOrder {
    return value === 'author' || value === 'recent' ? value : 'title';
  }

  function parseViewMode(value: string | null): LibraryViewMode {
    return value === 'list' ? 'list' : 'grid';
  }

  function parseBooleanPreference(value: string | undefined, fallback: boolean): boolean {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return fallback;
  }

  function toggleDownloadedOnly(): void {
    downloadedOnly = !downloadedOnly;
    void setPreference('libraryDownloadedOnly', String(downloadedOnly));
  }

  function toggleHideCompleted(): void {
    hideCompleted = !hideCompleted;
    void setPreference('libraryHideCompleted', String(hideCompleted));
  }

  function handleSortChange(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value;
    sortOrder = parseSortOrder(value);
    void setPreference('librarySort', sortOrder);
  }

  function handleAuthorChange(event: Event): void {
    authorFilter = (event.currentTarget as HTMLSelectElement).value;
    void setPreference('libraryAuthor', authorFilter);
  }

  function handleSeriesChange(event: Event): void {
    seriesFilter = (event.currentTarget as HTMLSelectElement).value;
    void setPreference('librarySeries', seriesFilter);
  }

  function handleViewModeChange(next: LibraryViewMode): void {
    viewMode = next;
    void setPreference('libraryView', next);
    scheduleVirtualWindow();
  }

  function clearFilters(): void {
    query = '';
    downloadedOnly = false;
    hideCompleted = false;
    authorFilter = '';
    seriesFilter = '';
    sortOrder = 'title';
    void setPreference('libraryDownloadedOnly', 'false');
    void setPreference('libraryHideCompleted', 'false');
    void setPreference('librarySort', sortOrder);
    void setPreference('libraryAuthor', authorFilter);
    void setPreference('librarySeries', seriesFilter);
  }

  function insecureServer(): boolean {
    return server.baseUrl.toLowerCase().startsWith('http://');
  }

  function isMissingNativeFile(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008';
  }

  function rowGapPx(): number {
    return viewMode === 'list' ? LIST_ROW_GAP_PX : GRID_ROW_GAP_PX;
  }

  function readEntryBorderBoxHeight(entry: ResizeObserverEntry): number {
    const firstBox = entry.borderBoxSize?.[0];
    if (firstBox && typeof firstBox.blockSize === 'number' && firstBox.blockSize > 0) {
      return firstBox.blockSize;
    }
    if (entry.target instanceof HTMLElement && entry.target.offsetHeight > 0) {
      return entry.target.offsetHeight;
    }
    return entry.contentRect.height;
  }

  function observeBookCard(node: HTMLElement): { destroy: () => void } {
    cardResizeObserver?.observe(node);
    return {
      destroy() {
        cardResizeObserver?.unobserve(node);
      },
    };
  }

  function isSameVirtualWindow(a: VirtualWindow, b: VirtualWindow): boolean {
    return (
      a.firstRow === b.firstRow &&
      a.lastRow === b.lastRow &&
      a.startIndex === b.startIndex &&
      a.endIndex === b.endIndex &&
      a.totalRows === b.totalRows &&
      a.totalHeight === b.totalHeight
    );
  }

  function resolveScrollContainer(): HTMLElement | null {
    if (scrollContainer?.isConnected) return scrollContainer;
    scrollContainer = libraryMain?.closest<HTMLElement>('.app-stage') ?? null;
    return scrollContainer;
  }

  function refreshTypographyMetrics(): void {
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
      const rootStyle = getComputedStyle(document.documentElement);
      const parsedFontPx = Number.parseFloat(rootStyle.fontSize);
      cachedRootFontPx = Number.isFinite(parsedFontPx) && parsedFontPx > 0 ? parsedFontPx : 16;
      const parsedScaling = Number.parseFloat(rootStyle.getPropertyValue('--text-scaling'));
      cachedTextScaling = Number.isFinite(parsedScaling) && parsedScaling > 0 ? parsedScaling : 1;
    }
    typographyMetricsDirty = false;
  }

  function refreshLayoutMetrics(): void {
    const grid = virtualGrid;
    if (!grid) return;
    const container = resolveScrollContainer();
    const gridRect = grid.getBoundingClientRect();
    if (container) {
      const width = grid.clientWidth || container.clientWidth;
      if (width > 0) cachedGridWidth = width;
      const containerRect = container.getBoundingClientRect();
      cachedListTop = gridRect.top - containerRect.top + container.scrollTop;
      cachedViewportHeight = container.clientHeight;
    } else if (typeof window !== 'undefined') {
      const width = grid.clientWidth || window.innerWidth;
      if (width > 0) cachedGridWidth = width;
      cachedListTop = gridRect.top + window.scrollY;
      cachedViewportHeight = window.innerHeight;
    }
    layoutMetricsDirty = false;
  }

  function refreshVirtualMetrics(): void {
    refreshTypographyMetrics();
    refreshLayoutMetrics();
  }

  function handleWindowResize(): void {
    typographyMetricsDirty = true;
    layoutMetricsDirty = true;
    scheduleVirtualWindow();
  }

  function bookIndexFromNode(node: EventTarget | null): number {
    if (!virtualGrid || !(node instanceof Element)) return -1;
    let current: Element | null = node;
    while (current && current !== virtualGrid) {
      if (current instanceof HTMLElement) {
        const rawIndex = current.dataset.bookIndex;
        if (rawIndex !== undefined) {
          const parsed = Number(rawIndex);
          return Number.isInteger(parsed) &&
            parsed >= 0 &&
            visibleBooks[parsed]?.id === current.dataset.bookId
            ? parsed
            : -1;
        }
      }
      current = current.parentElement;
    }
    return -1;
  }

  function syncFocusedRow(columns = gridColumns): void {
    const index = bookIndexFromNode(activeElement());
    const nextFocused = index >= 0 ? Math.floor(index / columns) : -1;
    if (focusedRow !== nextFocused) focusedRow = nextFocused;
  }

  function handleResultsFocusIn(event: FocusEvent): void {
    const index = bookIndexFromNode(event.target);
    const nextFocused = index >= 0 ? Math.floor(index / gridColumns) : -1;
    if (focusedRow !== nextFocused) focusedRow = nextFocused;
  }

  function handleResultsFocusOut(event: FocusEvent): void {
    const index = bookIndexFromNode(event.relatedTarget);
    const nextFocused = index >= 0 ? Math.floor(index / gridColumns) : -1;
    if (focusedRow !== nextFocused) focusedRow = nextFocused;
  }

  function scheduleVirtualWindow(): void {
    if (
      destroyed ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function' ||
      virtualizationFrame !== null
    ) {
      return;
    }
    virtualizationFrame = window.requestAnimationFrame(() => {
      virtualizationFrame = null;
      updateVirtualWindow();
    });
  }

  function updateVirtualWindow(): void {
    if (destroyed || !virtualGrid) return;
    if (typographyMetricsDirty) refreshTypographyMetrics();
    if (layoutMetricsDirty) refreshLayoutMetrics();

    const nextColumns = columnsForLibraryWidth(
      cachedGridWidth,
      viewMode,
      cachedRootFontPx,
      GRID_GAP_PX,
    );
    const layoutKey = `${viewMode}:${nextColumns}:${cachedGridWidth}:${cachedRootFontPx}:${cachedTextScaling}`;
    if (layoutKey !== measuredLayoutKey) {
      measuredLayoutKey = layoutKey;
      measuredCardHeight = 0;
      if (cardResizeObserver) {
        for (const card of virtualGrid.querySelectorAll<HTMLElement>('[data-book-index]')) {
          cardResizeObserver.unobserve(card);
          cardResizeObserver.observe(card);
        }
      }
    }

    const estimatedRowHeight = rowHeightFor(
      cachedGridWidth,
      nextColumns,
      viewMode,
      cachedRootFontPx,
      cachedTextScaling,
    );
    const measuredRowHeight = measuredCardHeight > 0 ? measuredCardHeight + rowGapPx() : 0;
    const nextRowHeight = Math.max(estimatedRowHeight, measuredRowHeight);
    const columnsChanged = gridColumns !== nextColumns;
    if (columnsChanged) gridColumns = nextColumns;
    if (rowHeight !== nextRowHeight) rowHeight = nextRowHeight;
    if (columnsChanged && focusedRow >= 0) syncFocusedRow(nextColumns);

    let scrollOffset: number;
    if (scrollContainer) {
      scrollOffset = scrollContainer.scrollTop - cachedListTop;
    } else if (typeof window !== 'undefined') {
      scrollOffset = window.scrollY - cachedListTop;
    } else {
      return;
    }

    const nextWindow = calculateVirtualWindow(
      visibleBooks.length,
      nextColumns,
      nextRowHeight,
      scrollOffset,
      cachedViewportHeight,
      VIRTUALIZATION_OVERSCAN_ROWS,
    );
    if (!isSameVirtualWindow(virtualWindow, nextWindow)) {
      virtualWindow = nextWindow;
    }
  }

  async function scrollToBook(index: number): Promise<HTMLElement | null> {
    const grid = virtualGrid;
    if (!grid) return null;
    refreshVirtualMetrics();
    updateVirtualWindow();
    const rowTop = Math.floor(index / gridColumns) * rowHeight;
    if (scrollContainer) {
      scrollContainer.scrollTop = cachedListTop + rowTop;
    } else if (typeof window !== 'undefined') {
      window.scrollBy({ top: cachedListTop - window.scrollY + rowTop, behavior: 'instant' });
    }
    updateVirtualWindow();
    await tick();
    return grid.querySelector(`[data-book-index="${index}"]`);
  }

  async function continueTabbing(
    event: KeyboardEvent,
    index: number,
    control: 'open' | 'actions',
  ): Promise<void> {
    if (event.key !== 'Tab' || event.defaultPrevented || !virtualGrid) return;
    const backwards = event.shiftKey;
    const nextIndex = index + (backwards ? -1 : 1);
    if (nextIndex < 0 || nextIndex >= visibleBooks.length) return;
    const currentBook = visibleBooks[index];
    const openDisabled =
      !currentBook?.downloadPath &&
      currentBook?.id !== downloadingBookId &&
      (offline || currentBook?.remoteAvailable === false);
    const crossesCard = backwards ? control === 'open' || openDisabled : control === 'actions';
    if (!crossesCard) return;
    const nextIsVisible =
      nextIndex >= virtualWindow.startIndex && nextIndex < virtualWindow.endIndex;
    if (nextIsVisible || Math.floor(nextIndex / gridColumns) === focusedRow) return;

    event.preventDefault();
    const nextBook = await scrollToBook(nextIndex);
    const target = backwards
      ? nextBook?.querySelector<HTMLButtonElement>('[data-book-actions]')
      : nextBook?.querySelector<HTMLButtonElement>(
          '[data-book-open]:not(:disabled), [data-book-actions]',
        );
    target?.focus();
  }

  $effect(() => {
    if (!reading && visibleBooks.length > 0) {
      untrack(() => {
        if (focusedRow >= 0) syncFocusedRow();
        scheduleVirtualWindow();
      });
    } else if (untrack(() => focusedRow) !== -1) {
      focusedRow = -1;
    }
  });

  $effect(() => {
    const overlayActive = Boolean(reading || actionMenuBook || conflict || settingsVisible);
    onOverlayActiveChange?.(overlayActive);
    return () => onOverlayActiveChange?.(false);
  });

  $effect(() => {
    const [, ids] = visibleCoverKey.split(':');
    if (loading) return;
    const items = ids ? ids.split(',').map((id) => ({ seriesId: Number(id) })) : [];
    untrack(() => void loadCovers(items));
  });

  $effect(() => {
    if (viewMode === 'grid' || viewMode === 'list') {
      untrack(() => scheduleVirtualWindow());
    }
  });

  $effect(() => {
    if (theme === observedTheme) return;
    observedTheme = theme;
    untrack(() => {
      typographyMetricsDirty = true;
      layoutMetricsDirty = true;
      scheduleVirtualWindow();
    });
  });

  $effect(() => {
    const grid = virtualGrid;
    const main = libraryMain;
    if (!grid) return;

    return untrack(() => {
      refreshVirtualMetrics();
      updateVirtualWindow();

      const resizeObserver =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => {
              typographyMetricsDirty = true;
              layoutMetricsDirty = true;
              scheduleVirtualWindow();
            })
          : null;
      resizeObserver?.observe(grid);
      if (main) resizeObserver?.observe(main);
      if (scrollContainer) resizeObserver?.observe(scrollContainer);

      const cardsObserver =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver((entries) => {
              const currentKey = `${viewMode}:${gridColumns}:${cachedGridWidth}:${cachedRootFontPx}:${cachedTextScaling}`;
              if (currentKey !== measuredLayoutKey) {
                measuredLayoutKey = currentKey;
                measuredCardHeight = 0;
              }
              let updated = false;
              for (const entry of entries) {
                const cardHeight = Math.ceil(readEntryBorderBoxHeight(entry));
                if (cardHeight > measuredCardHeight) {
                  measuredCardHeight = cardHeight;
                  updated = true;
                }
              }
              if (updated && measuredCardHeight + rowGapPx() > rowHeight) {
                scheduleVirtualWindow();
              }
            })
          : null;
      cardResizeObserver = cardsObserver;
      if (cardsObserver) {
        for (const card of grid.querySelectorAll<HTMLElement>('[data-book-index]')) {
          cardsObserver.observe(card);
        }
      }

      const mutationObserver =
        typeof MutationObserver !== 'undefined'
          ? new MutationObserver((records) => {
              for (const record of records) {
                if (record.type === 'attributes') {
                  typographyMetricsDirty = true;
                }
                layoutMetricsDirty = true;
              }
              scheduleVirtualWindow();
            })
          : null;
      if (typeof document !== 'undefined') {
        mutationObserver?.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['style', 'class', 'data-theme'],
        });
      }
      if (main) mutationObserver?.observe(main, { childList: true });
      if (scrollContainer) mutationObserver?.observe(scrollContainer, { childList: true });

      return () => {
        if (cardResizeObserver === cardsObserver) cardResizeObserver = null;
        cardsObserver?.disconnect();
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
      };
    });
  });

  function upsertLocalEpubFile(relativePath: string, size: number): void {
    if (localEpubFiles === null) return;
    const existingIndex = localEpubFiles.findIndex((file) => file.relativePath === relativePath);
    if (existingIndex >= 0) {
      localEpubFiles = localEpubFiles.map((file, index) =>
        index === existingIndex ? { relativePath, size } : file,
      );
    } else {
      localEpubFiles = [...localEpubFiles, { relativePath, size }];
    }
  }

  function forgetLocalEpubFile(relativePath: string | null): void {
    if (!relativePath || localEpubFiles === null) return;
    if (localEpubFiles.some((file) => file.relativePath === relativePath)) {
      localEpubFiles = localEpubFiles.filter((file) => file.relativePath !== relativePath);
    }
  }

  async function refreshDownloadedStorage(): Promise<void> {
    const files = await listDownloadedEpubs().catch(() => null);
    if (files !== null && !destroyed) {
      localEpubFiles = files;
    }
  }

  function mergeConcurrentDownloads(
    nextBooks: BookRecord[],
    remapped?: ReadonlyMap<string, string>,
  ): BookRecord[] {
    const currentById = new Map(books.map((item) => [remapped?.get(item.id) ?? item.id, item]));
    return nextBooks.map((item) => {
      if (item.downloadPath) return item;
      const live = currentById.get(item.id);
      if (!live?.downloadPath) return item;
      return {
        ...item,
        downloadPath: live.downloadPath,
        downloadStatus: live.downloadStatus,
        fileSize: live.fileSize,
        ...(live.downloadedBytes !== undefined ? { downloadedBytes: live.downloadedBytes } : {}),
        ...(live.downloadedPages !== undefined ? { downloadedPages: live.downloadedPages } : {}),
        ...(live.downloadOutdated !== undefined ? { downloadOutdated: live.downloadOutdated } : {}),
        hasLocalData: true,
      };
    });
  }

  function enqueueLocalReconcileWork<T>(task: () => Promise<T>): Promise<T> {
    const run = localReconcileWork.then(task);
    localReconcileWork = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function collectCleanupCandidates(): Promise<BookRecord[]> {
    const persistedBooks = await getBooks(server.id, { includeDescription: false });
    const persistedDownloaded = persistedBooks.filter((item) => item.downloadPath);
    const seenIds = new Set(persistedDownloaded.map((item) => item.id));
    return [
      ...persistedDownloaded,
      ...books.filter((item) => item.downloadPath && !seenIds.has(item.id)),
    ];
  }

  function reconcileLocalDownloads(currentBooks: BookRecord[]): Promise<BookRecord[]> {
    const requestedCleanupRevision = cleanupRevision;
    return enqueueLocalReconcileWork(async () => {
      const waitedForUnwinding = await waitForUnwindingDownloadSettlements();
      let baseBooks = currentBooks;
      if (waitedForUnwinding || cleanupRevision !== requestedCleanupRevision) {
        if (destroyed) return baseBooks;
        baseBooks = await getBooks(server.id, { includeDescription: false });
      }
      if (destroyed || cleanupInProgress || deletingServer) return baseBooks;
      await cleanupInterruptedEpubDownloads();
      if (destroyed || cleanupInProgress || deletingServer) return baseBooks;
      const files = await listDownloadedEpubs().catch(() => null);
      if (files === null || destroyed || cleanupInProgress || deletingServer) return baseBooks;
      localEpubFiles = files;
      if (files.length === 0) return baseBooks;

      const availablePaths: ReadonlySet<string> = new Set(files.map((file) => file.relativePath));
      let nextFiles = files;
      let nextBooks = baseBooks;
      let deletedInvalidFile = false;

      const isDownloadPathActive = (candidatePath: string): boolean => {
        if (downloadingBookId && bookDownloadPath(downloadingBookId) === candidatePath) return true;
        return downloadProbeBookIds.some((id) => bookDownloadPath(id) === candidatePath);
      };

      for (const book of baseBooks) {
        if (destroyed || cleanupInProgress || deletingServer) break;
        if (book.downloadPath) continue;
        if (downloadingBookId === book.id || downloadProbeBookIds.includes(book.id)) continue;
        const candidatePath = bookDownloadPath(book.id);
        if (!candidatePath || !availablePaths.has(candidatePath)) continue;
        if (isDownloadPathActive(candidatePath)) continue;

        let verified: Awaited<ReturnType<typeof verifyDownloadedEpub>>;
        try {
          verified = await verifyDownloadedEpub(candidatePath);
        } catch {
          // Transient read error: keep the file on disk so a future scan can retry.
          continue;
        }
        if (destroyed || cleanupInProgress || deletingServer) break;
        if (
          downloadingBookId === book.id ||
          downloadProbeBookIds.includes(book.id) ||
          isDownloadPathActive(candidatePath)
        ) {
          continue;
        }
        if (!verified) {
          deletedInvalidFile = true;
          nextFiles = nextFiles.filter((entry) => entry.relativePath !== candidatePath);
          continue;
        }
        try {
          await markDownloaded(book.id, verified.relativePath, verified.size);
        } catch {
          continue;
        }
        nextFiles = nextFiles.map((entry) =>
          entry.relativePath === verified.relativePath
            ? { relativePath: verified.relativePath, size: verified.size }
            : entry,
        );
        const downloadedPages = book.pages > 0 ? book.pages : null;
        const remoteFileSize = book.remoteFileSize ?? book.fileSize ?? null;
        const adopted: BookRecord = {
          ...book,
          downloadPath: verified.relativePath,
          downloadStatus: 'available',
          fileSize: verified.size,
          remoteFileSize,
          downloadedBytes: verified.size,
          downloadedPages,
          downloadOutdated: isBookDownloadOutdated({
            downloadPath: verified.relativePath,
            downloadStatus: 'available',
            pages: book.pages,
            remoteFileSize,
            downloadedBytes: verified.size,
            downloadedPages,
          }),
          hasLocalData: true,
        };
        nextBooks = nextBooks.map((item) => (item.id === book.id ? adopted : item));
        if (destroyed || cleanupInProgress || deletingServer) break;
      }

      if (!destroyed && !cleanupInProgress && !deletingServer) {
        const refreshedFiles = deletedInvalidFile
          ? await listDownloadedEpubs().catch(() => null)
          : null;
        if (!destroyed && !cleanupInProgress && !deletingServer) {
          localEpubFiles = refreshedFiles ?? nextFiles;
        }
      }
      return nextBooks;
    });
  }

  onMount(async () => {
    void cleanupInterruptedEpubDownloads();
    const container = libraryMain?.closest<HTMLElement>('.app-stage') ?? null;
    scrollContainer = container;
    scrollTarget = container ?? window;
    scrollTarget.addEventListener('scroll', scheduleVirtualWindow, { passive: true });
    window.addEventListener('resize', handleWindowResize);
    scheduleVirtualWindow();

    const initialCleanupRevision = cleanupRevision;
    const [preferences, savedBooks] = await Promise.all([
      getPreferences([
        'syncFurthest',
        'librarySort',
        'libraryAuthor',
        'librarySeries',
        'libraryView',
        'libraryDownloadedOnly',
        'libraryHideCompleted',
      ]),
      getBooks(server.id, { includeDescription: false }),
    ]);
    if (destroyed) return;
    let reconciledBooks = await reconcileLocalDownloads(savedBooks);
    if (destroyed) return;
    pendingAutoSync = (preferences.get('syncFurthest') ?? 'true') === 'true';
    downloadedOnly = parseBooleanPreference(preferences.get('libraryDownloadedOnly'), false);
    hideCompleted = parseBooleanPreference(preferences.get('libraryHideCompleted'), true);
    sortOrder = parseSortOrder(preferences.get('librarySort') ?? null);
    authorFilter = preferences.get('libraryAuthor') ?? '';
    seriesFilter = preferences.get('librarySeries') ?? '';
    viewMode = parseViewMode(preferences.get('libraryView') ?? null);
    const status = await Network.getStatus().catch(() => null);
    if (destroyed) return;
    lastKnownNativeStatus = status;
    reachability = createReachabilityState(status, transportOptions());
    if (hasNativeOsTransport(status) && reachability.offline) {
      scheduleWebViewOnlineCheck();
    }
    if (cleanupRevision !== initialCleanupRevision) {
      await localReconcileWork;
      if (destroyed) return;
      reconciledBooks = await getBooks(server.id, { includeDescription: false });
      if (destroyed) return;
    }
    books = mergeConcurrentDownloads(reconciledBooks);
    retainCoversFor(books);
    initialRefreshPending = !reachability.offline;
    loading = false;
    void refreshSyncStatus();
    offlineMessage = reachability.offline ? disconnectedLibraryMessage() : '';
    if (destroyed) return;
    window.addEventListener('online', handleWindowConnectivityEvent);
    window.addEventListener('offline', handleWindowConnectivityEvent);
    cleanups.push(
      await registerListener(
        await Network.addListener('networkStatusChange', (nextStatus) => {
          if (destroyed) return;
          const revision = ++networkStatusRevision;
          clearNativeConnectivityRecheckTimer();
          if (!Capacitor.isNativePlatform()) {
            latestAppliedProbeId = ++statusProbeSequence;
            applyAcceptedNetworkStatus(nextStatus);
            return;
          }
          if (nextStatus.connectionType === 'none') {
            lastKnownNativeStatus = nextStatus;
            latestAppliedProbeId = ++statusProbeSequence;
            applyAcceptedNetworkStatus(nextStatus);
            scheduleNativeConnectivityRecheck(revision);
            return;
          }
          const isPotentialLoss = !hasActiveTransport(nextStatus, {
            native: true,
            browserOnline: true,
          });
          void confirmNativeNetworkStatus(revision, isPotentialLoss);
        }),
      ),
    );
    cleanups.push(
      await registerListener(
        await App.addListener('appStateChange', ({ isActive }) => {
          if (!destroyed && !isActive) void syncProgress(false);
        }),
      ),
    );
    cleanups.push(
      await registerListener(
        await App.addListener('backButton', () => {
          if (destroyed) return;
          if (settingsVisible) closeSettings();
          else if (conflict) closeConflict();
          else if (actionMenuBook) closeMenu();
          else if (reading) {
            if (readerBackHandler?.()) return;
            void closeReader();
          } else if (downloadingBookId) cancelActiveDownload('user', true);
          else if (openProgressProbe) openProgressProbe.abort();
          else if (filtersVisible) filtersVisible = false;
          else void App.exitApp();
        }),
      ),
    );
    if (!destroyed && !reachability.offline) {
      await syncAndRefresh();
    } else {
      initialRefreshPending = false;
    }
  });

  async function registerListener(handle: {
    remove: () => Promise<void>;
  }): Promise<() => Promise<void>> {
    if (destroyed) {
      await handle.remove();
      return async () => {};
    }
    return handle.remove;
  }

  function isNavigatorOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  function transportOptions() {
    return {
      native: Capacitor.isNativePlatform(),
      browserOnline: !isNavigatorOffline(),
    };
  }

  function isNativeWebViewOffline(): boolean {
    return Capacitor.isNativePlatform() && isNavigatorOffline();
  }

  function isCurrentlyOffline(): boolean {
    return offline || isNavigatorOffline();
  }

  function syncBrowserOfflineState(): void {
    if (!offline && isNavigatorOffline()) {
      latestAppliedProbeId = ++statusProbeSequence;
      applyAcceptedNetworkStatus(
        Capacitor.isNativePlatform()
          ? lastKnownNativeStatus
          : { connected: false, connectionType: 'none' },
      );
    }
  }

  function hasBlockingLibraryModal(): boolean {
    return Boolean(settingsVisible || actionMenuBook || conflict);
  }

  function hasNativeOsTransport(status: ConnectionStatus | null | undefined): boolean {
    return (
      Capacitor.isNativePlatform() &&
      hasActiveTransport(status, { native: true, browserOnline: true })
    );
  }

  function clearNativeConnectivityRecheckTimer(): void {
    if (nativeConnectivityRecheckTimer !== null) {
      window.clearTimeout(nativeConnectivityRecheckTimer);
      nativeConnectivityRecheckTimer = null;
    }
  }

  function clearReconnectSettleTimer(): void {
    if (reconnectSettleTimer !== null) {
      window.clearTimeout(reconnectSettleTimer);
      reconnectSettleTimer = null;
    }
  }

  function clearReconnectSyncRetryTimer(): void {
    if (reconnectSyncRetryTimer !== null) {
      window.clearTimeout(reconnectSyncRetryTimer);
      reconnectSyncRetryTimer = null;
    }
  }

  function disconnectedLibraryMessage(): string {
    return displayableBooks.length
      ? t('library.msg.offlineShowingSaved')
      : t('library.msg.offlineConnectToLoad');
  }

  function abortActiveNetworkProbes(): void {
    refreshController?.abort();
    openProgressProbe?.abort();
    cancelCoverLoading();
    sharedCoverLoader.cancel();
  }

  let networkStatusRevision = 0;
  let disconnectRevision = 0;
  let statusProbeSequence = 0;
  let latestAppliedProbeId = 0;

  function scheduleWebViewOnlineCheck(): void {
    if (
      reconnectSettleTimer !== null ||
      destroyed ||
      !hasNativeOsTransport(lastKnownNativeStatus) ||
      !isNativeWebViewOffline() ||
      reconnectSettleChecks >= MAX_RECONNECT_SETTLE_CHECKS
    ) {
      return;
    }
    const delayMs = reconnectSettleChecks < RECONNECT_FAST_POLL_CHECKS ? 100 : 500;
    reconnectSettleTimer = window.setTimeout(() => {
      reconnectSettleTimer = null;
      reconnectSettleChecks += 1;
      if (destroyed || !hasNativeOsTransport(lastKnownNativeStatus)) return;
      if (!isNativeWebViewOffline()) {
        latestAppliedProbeId = ++statusProbeSequence;
        applyAcceptedNetworkStatus(lastKnownNativeStatus);
      } else {
        scheduleWebViewOnlineCheck();
      }
    }, delayMs);
  }

  function scheduleNativeConnectivityRecheck(revision: number, delayMs = 300): void {
    if (!Capacitor.isNativePlatform() || destroyed) return;
    clearNativeConnectivityRecheckTimer();
    nativeConnectivityRecheckTimer = window.setTimeout(() => {
      nativeConnectivityRecheckTimer = null;
      if (destroyed || revision !== networkStatusRevision) return;
      void confirmNativeNetworkStatus(revision, false);
    }, delayMs);
  }

  function handleWindowConnectivityEvent(event: Event): void {
    if (destroyed) return;
    if (!Capacitor.isNativePlatform()) {
      if (event.type === 'offline' || isNavigatorOffline()) {
        latestAppliedProbeId = ++statusProbeSequence;
        applyAcceptedNetworkStatus({ connected: false, connectionType: 'none' });
        return;
      }
      void Network.getStatus()
        .then((status) => {
          if (destroyed) return;
          latestAppliedProbeId = ++statusProbeSequence;
          applyAcceptedNetworkStatus(status);
        })
        .catch(() => {});
      return;
    }
    if (!isNativeWebViewOffline() && !hasNativeOsTransport(lastKnownNativeStatus)) {
      clearNativeConnectivityRecheckTimer();
      void confirmNativeNetworkStatus(++networkStatusRevision, false);
      return;
    }
    latestAppliedProbeId = ++statusProbeSequence;
    applyAcceptedNetworkStatus(lastKnownNativeStatus);
  }

  function applyDisconnectedState(state: ReachabilityState): void {
    const wasOffline = reachability.offline;
    if (!wasOffline) {
      disconnectRevision += 1;
    }
    pendingReconnectSync = false;
    reconnectBringUpActive = false;
    reconnectRefreshNeeded = false;
    clearReconnectSyncRetryTimer();
    reconnectSyncRetryCount = 0;
    reachability = state;
    initialRefreshPending = false;
    if (!wasOffline) {
      abortActiveNetworkProbes();
    }
    if (downloadingBookId) {
      cancelActiveDownload('offline');
    }
    offlineMessage = disconnectedLibraryMessage();
  }

  function launchReconnectSyncAndRefresh(): void {
    if (syncWork) {
      pendingReconnectSync = true;
    }
    void syncAndRefresh().catch(() => {});
  }

  function applyAcceptedNetworkStatus(status: ConnectionStatus | null): void {
    const transition = applyNetworkStatusChange(reachability, status, transportOptions());
    if (!hasNativeOsTransport(status) || !transition.state.offline) {
      clearReconnectSettleTimer();
      reconnectSettleChecks = 0;
    } else {
      scheduleWebViewOnlineCheck();
    }
    if (transition.disconnected) {
      applyDisconnectedState(transition.state);
      return;
    }
    const recoveringFromOffline = reachability.offline;
    reachability = transition.state;
    if (transition.shouldReconnect) {
      clearReconnectSyncRetryTimer();
      reconnectSyncRetryCount = 0;
      reconnectBringUpActive = Capacitor.isNativePlatform() && recoveringFromOffline;
      reconnectRefreshNeeded = reconnectBringUpActive;
      initialRefreshPending = true;
      offlineMessage = '';
      launchReconnectSyncAndRefresh();
    }
  }

  async function confirmNativeNetworkStatus(revision: number, recheckAfter = false): Promise<void> {
    const disconnectAtStart = disconnectRevision;
    const probeId = ++statusProbeSequence;
    const liveStatus = await Network.getStatus().catch(() => null);
    if (
      destroyed ||
      revision !== networkStatusRevision ||
      disconnectRevision !== disconnectAtStart
    ) {
      return;
    }
    lastKnownNativeStatus = liveStatus;
    if (probeId > latestAppliedProbeId) {
      latestAppliedProbeId = probeId;
      applyAcceptedNetworkStatus(liveStatus);
    }
    if (recheckAfter) {
      scheduleNativeConnectivityRecheck(revision);
    }
  }

  function markKavitaUnreachable(): void {
    const next = applyKavitaFailure(reachability, new KavitaError('Unreachable', 'network'));
    if (!reachability.kavitaUnreachable && next.kavitaUnreachable) {
      cancelCoverLoading();
      sharedCoverLoader.cancel();
    }
    reachability = next;
  }

  function markKavitaReachable(): void {
    const wasUnreachable = reachability.kavitaUnreachable;
    reachability = applyKavitaSuccess(reachability);
    if (wasUnreachable) {
      offlineMessage = '';
      coverReloadRequest += 1;
    }
  }

  function webNetworkAvailable(options: { manual?: boolean } = {}): boolean {
    if (destroyed || !canAttemptKavitaRequest(reachability, options)) return false;
    if (!transportOptions().browserOnline) {
      latestAppliedProbeId = ++statusProbeSequence;
      applyAcceptedNetworkStatus({ connected: false, connectionType: 'none' });
      return false;
    }
    return canAttemptKavitaRequest(reachability, options);
  }

  async function networkAvailable(options: { manual?: boolean } = {}): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return webNetworkAvailable(options);
    if (destroyed || !canAttemptKavitaRequest(reachability, options)) return false;
    const disconnectAtStart = disconnectRevision;
    const probeId = ++statusProbeSequence;
    const status = await Network.getStatus().catch(() => null);
    if (destroyed || disconnectRevision !== disconnectAtStart) return false;
    if (probeId > latestAppliedProbeId) {
      latestAppliedProbeId = probeId;
      lastKnownNativeStatus = status;
      applyAcceptedNetworkStatus(status);
    }
    if (!hasActiveTransport(status, transportOptions())) {
      return false;
    }
    return !destroyed && canAttemptKavitaRequest(reachability, options);
  }

  async function ensureClientTransport(signal?: AbortSignal): Promise<boolean> {
    if (destroyed || signal?.aborted) return false;
    const available = await networkAvailable({ manual: true });
    return available && !destroyed && !signal?.aborted;
  }

  async function refreshSyncStatus(): Promise<void> {
    try {
      const status = await getSyncStatus(server.id);
      if (!destroyed) syncStatus = status;
    } catch {
      // A status read must not block opening the saved library.
    }
  }

  function hasSyncAuthFailure(error: unknown): boolean {
    return (
      error instanceof AggregateError &&
      error.errors.some((cause) => cause instanceof KavitaError && cause.kind === 'authentication')
    );
  }

  function startSingleProgressSync(options: ProgressSyncOptions): Promise<ProgressSyncOutcome> {
    if (syncAttempt) return syncAttempt;
    const showFeedback = options.showFeedback ?? false;
    const manual = options.manual ?? showFeedback;
    const recoveryProbe = options.recoveryProbe ?? false;
    const allowUnreachableProbe = manual || recoveryProbe;

    if (!allowUnreachableProbe && !canAttemptKavitaRequest(reachability, { manual: false })) {
      return Promise.resolve({ status: 'unavailable' });
    }
    const openBlocksSync =
      resolvingOpenProgress &&
      (openingBookStartedDownloaded ||
        downloadProbeBookIds.length === 0 ||
        openProgressProbe !== null ||
        downloadingBookId !== null);
    if (destroyed || conflict || openBlocksSync || acceptingRemoteProgress) {
      return Promise.resolve({ status: 'skipped' });
    }

    syncAttemptAllowedProbe = allowUnreachableProbe;
    syncAttemptShowFeedback = showFeedback;
    const attempt = runProgressSync({ showFeedback, allowUnreachableProbe });
    syncAttempt = attempt;
    const work = attempt
      .then(() => undefined)
      .finally(() => {
        if (syncAttempt === attempt) {
          syncAttempt = null;
          syncAttemptAllowedProbe = false;
          syncAttemptShowFeedback = false;
        }
        if (syncWork === work) {
          syncWork = null;
        }
        if (pendingReconnectSync && !destroyed) {
          pendingReconnectSync = false;
          void syncProgress({
            showFeedback: false,
            recoveryProbe: reconnectBringUpActive,
          });
        }
      });
    syncWork = work;
    return attempt;
  }

  async function runSharedProgressSync(
    options: ProgressSyncOptions = {},
  ): Promise<ProgressSyncOutcome> {
    const showFeedback = options.showFeedback ?? false;
    const manual = options.manual ?? showFeedback;
    const recoveryProbe = options.recoveryProbe ?? false;
    const allowUnreachableProbe = manual || recoveryProbe;

    if (syncAttempt) {
      const inFlightAttempt = syncAttempt;
      const inFlightWork = syncWork;
      const inFlightAllowedProbe = syncAttemptAllowedProbe;
      const inFlightShowFeedback = syncAttemptShowFeedback;
      const outcome = await inFlightAttempt;
      if (inFlightWork) await inFlightWork;
      if (
        outcome.status === 'unavailable' &&
        !inFlightAllowedProbe &&
        allowUnreachableProbe &&
        !destroyed &&
        !reachability.offline
      ) {
        return startSingleProgressSync({ manual, showFeedback, recoveryProbe });
      }
      if (showFeedback && !inFlightShowFeedback && !destroyed) {
        if (
          outcome.status === 'completed' &&
          syncStatus.pendingCount === 0 &&
          (outcome.uploadedCount > 0 || !reachability.kavitaUnreachable)
        ) {
          setMessage(t('library.msg.progressSynced'));
        } else if (outcome.status === 'failed' && !hasSyncAuthFailure(outcome.error)) {
          setMessage(t('library.msg.syncWaiting'));
        } else if (
          outcome.status === 'unavailable' ||
          (outcome.status === 'abortedByDisconnect' && syncStatus.pendingCount > 0)
        ) {
          setMessage(t('library.msg.syncOffline'));
        }
      }
      return outcome;
    }

    return startSingleProgressSync({ manual, showFeedback, recoveryProbe });
  }

  function syncProgress(options: boolean | ProgressSyncOptions = true): Promise<void> {
    const resolved: ProgressSyncOptions =
      typeof options === 'boolean' ? { manual: options, showFeedback: options } : options;
    return runSharedProgressSync(resolved).then(() => undefined);
  }

  function setMessage(next: string): void {
    messageRevision += 1;
    message = next;
  }

  function scheduleReconnectSyncRetry(forceRefresh = false): void {
    if (forceRefresh) reconnectRefreshNeeded = true;
    if (
      !reconnectBringUpActive ||
      !Capacitor.isNativePlatform() ||
      offline ||
      destroyed ||
      reconnectSyncRetryCount >= 3
    ) {
      if (reconnectSyncRetryCount >= 3) {
        reconnectBringUpActive = false;
        reconnectRefreshNeeded = false;
      }
      return;
    }
    if (reconnectSyncRetryTimer !== null) return;
    const delayMs = 500 * 2 ** reconnectSyncRetryCount;
    reconnectSyncRetryCount += 1;
    reconnectSyncRetryTimer = window.setTimeout(() => {
      reconnectSyncRetryTimer = null;
      if (destroyed || offline || !reconnectBringUpActive) return;
      if (reconnectRefreshNeeded) {
        void syncAndRefresh(false, { recoveryProbe: true }).catch(() => {});
      } else {
        void syncProgress({ showFeedback: false, recoveryProbe: true });
      }
    }, delayMs);
  }

  async function runProgressSync(options: {
    showFeedback: boolean;
    allowUnreachableProbe: boolean;
  }): Promise<ProgressSyncOutcome> {
    const { showFeedback, allowUnreachableProbe } = options;
    syncing = true;
    activeSyncStartRevision = messageRevision;
    let disconnectAtFlushStart = disconnectRevision;
    let uploadedCount = 0;
    let stoppedByTransport = false;
    try {
      const available = Capacitor.isNativePlatform()
        ? await networkAvailable({ manual: allowUnreachableProbe })
        : webNetworkAvailable({ manual: allowUnreachableProbe });
      if (!available) {
        if (showFeedback) setMessage(t('library.msg.syncOffline'));
        if (reconnectBringUpActive && Capacitor.isNativePlatform() && !offline && !destroyed) {
          scheduleNativeConnectivityRecheck(++networkStatusRevision);
          scheduleReconnectSyncRetry(true);
        }
        return { status: 'unavailable' };
      }
      disconnectAtFlushStart = disconnectRevision;
      const baseFlushClient = Capacitor.isNativePlatform()
        ? new KavitaClient(
            server.baseUrl,
            activeApiKey,
            async (signal) =>
              disconnectRevision === disconnectAtFlushStart &&
              (await ensureClientTransport(signal)),
          )
        : client;
      const flushClient = Object.create(baseFlushClient, {
        saveProgress: {
          value: async (progress: KavitaProgress) => {
            if (
              !Capacitor.isNativePlatform() &&
              (disconnectRevision !== disconnectAtFlushStart ||
                !webNetworkAvailable({ manual: true }))
            ) {
              stoppedByTransport = true;
              throw new KavitaError('No network connection.', 'network', undefined, true);
            }
            try {
              await baseFlushClient.saveProgress(progress);
              uploadedCount += 1;
            } catch (cause) {
              if (cause instanceof KavitaError && cause.transportDenied) {
                stoppedByTransport = true;
              }
              throw cause;
            }
          },
        },
      }) as KavitaClient;
      pendingReconnectSync = false;
      await flushProgress(flushClient, server.id);
      const remaining = await getSyncStatus(server.id).catch(() => null);
      if (!destroyed && remaining) syncStatus = remaining;
      if (
        disconnectRevision === disconnectAtFlushStart &&
        !stoppedByTransport &&
        !reachability.offline
      ) {
        if (uploadedCount > 0) {
          markKavitaReachable();
        }
        if (
          !reachability.kavitaUnreachable &&
          !refreshWork &&
          !reconnectRefreshNeeded &&
          (remaining?.pendingCount ?? 0) === 0
        ) {
          clearReconnectSyncRetryTimer();
          reconnectSyncRetryCount = 0;
          reconnectBringUpActive = false;
        }
        if (
          showFeedback &&
          (remaining?.pendingCount ?? 0) === 0 &&
          (uploadedCount > 0 || !reachability.kavitaUnreachable)
        ) {
          setMessage(t('library.msg.progressSynced'));
        }
        return { status: 'completed', uploadedCount };
      }
      if (showFeedback && (remaining?.pendingCount ?? 0) > 0) {
        setMessage(t('library.msg.syncOffline'));
      }
      return { status: 'abortedByDisconnect', uploadedCount };
    } catch (error) {
      const networkFailure = isKavitaNetworkFailure(error);
      if (
        disconnectRevision === disconnectAtFlushStart &&
        !pendingReconnectSync &&
        networkFailure
      ) {
        markKavitaUnreachable();
      }
      const hasAuthFailure = hasSyncAuthFailure(error);
      if (hasAuthFailure) {
        setMessage(t('library.msg.syncAuthRejected'));
      } else if (showFeedback) {
        setMessage(t('library.msg.syncWaiting'));
      }
      if (!hasAuthFailure && reconnectBringUpActive && networkFailure) {
        scheduleReconnectSyncRetry(false);
      }
      return { status: 'failed', error, uploadedCount };
    } finally {
      await refreshSyncStatus();
      activeSyncStartRevision = null;
      syncing = false;
    }
  }

  function cancelActiveOpen(): void {
    openGeneration += 1;
    openingBookId = null;
    openingBookStartedDownloaded = false;
    activeOpenController?.abort();
    activeOpenController = null;
    openProgressProbe?.abort();
    openProgressProbe = null;
    resolvingOpenProgress = false;
  }

  onDestroy(() => {
    destroyed = true;
    cancelActiveOpen();
    if (activeDownloadEntry) {
      activeDownloadEntry.cancelReason = 'destroy';
      activeDownloadEntry.abortedBeforeStart = true;
      activeDownloadEntry.session.abort();
      activeDownloadEntry = null;
    }
    onReaderOpenChange?.(false);
    if (syncTimer !== null) window.clearTimeout(syncTimer);
    clearNativeConnectivityRecheckTimer();
    clearReconnectSettleTimer();
    clearReconnectSyncRetryTimer();
    if (virtualizationFrame !== null) window.cancelAnimationFrame(virtualizationFrame);
    scrollTarget?.removeEventListener('scroll', scheduleVirtualWindow);
    window.removeEventListener('resize', handleWindowResize);
    window.removeEventListener('online', handleWindowConnectivityEvent);
    window.removeEventListener('offline', handleWindowConnectivityEvent);
    refreshController?.abort();
    cancelCoverLoading();
    clearCovers();
    sharedCoverLoader.cancel();
    cleanups.forEach((remove) => void remove());
  });

  async function syncAndRefresh(
    preserveMessage = false,
    options: { recoveryProbe?: boolean } = {},
  ): Promise<void> {
    const recoveryProbe = options.recoveryProbe ?? false;
    const baselineRevision = activeSyncStartRevision ?? messageRevision;
    const baselineMessage = activeSyncStartRevision !== null ? '' : message;
    await Promise.all([
      syncProgress({ showFeedback: false, recoveryProbe: recoveryProbe || reconnectBringUpActive }),
      startRefresh(preserveMessage, baselineRevision, baselineMessage),
    ]);
    if (destroyed || offline || reachability.kavitaUnreachable) return;
    await syncProgress(false);
    if (reconnectSyncRetryTimer === null && !offline && !reachability.kavitaUnreachable) {
      reconnectBringUpActive = false;
      reconnectRefreshNeeded = false;
      reconnectSyncRetryCount = 0;
    }
  }

  function refresh(): Promise<void> {
    return startRefresh(false);
  }

  function startRefresh(
    preserveMessage: boolean,
    requestedRevision = messageRevision,
    requestedMessage = message,
  ): Promise<void> {
    if (destroyed || offline) return Promise.resolve();
    if (refreshWork && refreshController?.signal.aborted) {
      return refreshWork.then(() =>
        startRefresh(preserveMessage, requestedRevision, requestedMessage),
      );
    }
    if (!refreshWork) {
      const work = refreshCatalog(preserveMessage, requestedRevision, requestedMessage).finally(
        () => {
          if (refreshWork === work) {
            initialRefreshPending = false;
            refreshController = null;
            refreshWork = null;
            refreshing = false;
          }
        },
      );
      refreshWork = work;
    }
    return refreshWork;
  }

  async function refreshCatalog(
    preserveMessage: boolean,
    initialRevision: number,
    initialMessage: string,
  ): Promise<void> {
    refreshing = true;
    const controller = new AbortController();
    refreshController = controller;
    const snapshotStartedAt = new Date().toISOString();
    let diagnosticEndpoint = '/api/unknown';
    if (!preserveMessage && messageRevision === initialRevision && message === initialMessage) {
      message = '';
    }
    try {
      if (!(await networkAvailable({ manual: true })) || controller.signal.aborted) return;
      diagnosticEndpoint = '/api/Series/v2';
      const series = await client.getBookSeries(controller.signal);
      const mapped: BookRecord[] = [];
      let incomplete = false;
      for (let index = 0; index < series.length; index += SERIES_DETAIL_BATCH_SIZE) {
        if (controller.signal.aborted) return;
        const batch = series.slice(index, index + SERIES_DETAIL_BATCH_SIZE);
        diagnosticEndpoint = '/api/Series/series-detail';
        mapped.push(
          ...(
            await Promise.all(
              batch.map(async (item) => {
                const detail = await client.getSeriesDetail(item.id, controller.signal);
                if (detail.incomplete) incomplete = true;
                return mapSeriesToBooks(server.id, item, detail);
              }),
            )
          ).flat(),
        );
      }
      if (controller.signal.aborted) return;
      // Reconcile only after every series page and detail batch completed.
      // Errors and lifecycle cancellation leave the last known local library intact.
      diagnosticEndpoint = '/api/unknown';
      const remapped = await reconcileBooks(server.id, mapped, {
        preserveMissing: incomplete,
        snapshotStartedAt,
      });
      if (destroyed) return;
      const refreshCleanupRevision = cleanupRevision;
      const savedBooks = await getBooks(server.id, { includeDescription: false });
      if (destroyed) return;
      let reconciledBooks = await reconcileLocalDownloads(savedBooks);
      if (destroyed) return;
      if (cleanupRevision !== refreshCleanupRevision) {
        await localReconcileWork;
        if (destroyed) return;
        reconciledBooks = await getBooks(server.id, { includeDescription: false });
        if (destroyed) return;
      }
      books = mergeConcurrentDownloads(reconciledBooks, remapped);
      const resolveRefreshedBook = (id: string) => {
        const targetId = remapped?.get(id) ?? id;
        return books.find((item) => item.id === targetId) ?? null;
      };
      if (openingBookId) {
        openingBookId = remapped?.get(openingBookId) ?? openingBookId;
      }
      if (reading) {
        const refreshedReading = resolveRefreshedBook(reading.book.id);
        if (refreshedReading) reading = { ...reading, book: refreshedReading };
      }
      if (conflict) {
        const refreshedConflict = resolveRefreshedBook(conflict.book.id);
        if (refreshedConflict) conflict = { ...conflict, book: refreshedConflict };
      }
      if (actionMenuBook) {
        const refreshedActionBook = resolveRefreshedBook(actionMenuBook.id);
        if (refreshedActionBook) actionMenuBook = refreshedActionBook;
      }
      retainCoversFor(books);
      initialRefreshPending = false;
      reconnectRefreshNeeded = false;
      reachability = applyKavitaSuccess(reachability);
      offlineMessage = '';
      coverReloadRequest += 1;
      if (!syncWork && reconnectSyncRetryTimer === null) {
        reconnectBringUpActive = false;
        reconnectSyncRetryCount = 0;
      }
      void refreshSyncStatus();
      if (downloadNeedsRefresh && downloadFailureBook) {
        const refreshedFailure = resolveRefreshedBook(downloadFailureBook.id);
        downloadNeedsRefresh = false;
        if (refreshedFailure?.downloadPath) {
          if (document.activeElement && downloadTrayElement?.contains(document.activeElement)) {
            focusCatalogTargetSynchronously(refreshedFailure.id);
          }
          downloadFailureBook = null;
          downloadNotice = '';
          setMessage(t('library.msg.bookReadyOffline', { title: refreshedFailure.title }));
          restoreCatalogFocusForBook(refreshedFailure.id);
        } else {
          if (refreshedFailure) downloadFailureBook = refreshedFailure;
          downloadNotice = t('library.msg.refreshedCanRetry');
        }
      } else if (downloadFailureBook) {
        const refreshedFailure = resolveRefreshedBook(downloadFailureBook.id);
        if (refreshedFailure) downloadFailureBook = refreshedFailure;
      }
      if (incomplete) setMessage(t('library.msg.incompleteDetails'));
    } catch (cause) {
      if (controller.signal.aborted || (cause instanceof KavitaError && cause.transportDenied)) {
        return;
      }
      initialRefreshPending = false;
      recordDiagnostic({
        category:
          cause instanceof KavitaError
            ? cause.kind === 'invalid-response'
              ? 'response'
              : 'request'
            : 'mapping',
        endpoint: diagnosticEndpoint,
        ...(cause instanceof KavitaError && cause.status ? { status: cause.status } : {}),
        actualType: cause instanceof Error ? 'object' : typeof cause,
        detail:
          cause instanceof KavitaError ? cause.kind.replace('_', '-') : 'library-refresh-failed',
      });
      const savedBooks = displayableBooks.length
        ? t('library.msg.showingSaved')
        : t('library.msg.noSavedBooksYet');
      if (cause instanceof KavitaError) {
        switch (cause.kind) {
          case 'authentication':
            offlineMessage = t('library.msg.refreshAuthRejected', { savedBooks });
            break;
          case 'invalid-response':
            offlineMessage = t('library.msg.refreshInvalidResponse', {
              message: cause.message,
              savedBooks,
            });
            coverReloadRequest += 1;
            break;
          case 'network':
            markKavitaUnreachable();
            offlineMessage = `${cause.message} ${savedBooks}`;
            if (reconnectBringUpActive && reconnectSyncRetryTimer === null) {
              scheduleReconnectSyncRetry(true);
            }
            break;
          case 'server':
            offlineMessage = `${cause.message} ${savedBooks}`;
            coverReloadRequest += 1;
            break;
        }
      } else {
        offlineMessage = t('library.msg.refreshFailed', { savedBooks });
      }
    }
  }

  function cancelCoverLoading(): void {
    coverLoadController?.abort();
    coverLoadController = null;
    coverLoadGeneration += 1;
  }

  function revokeBrowserCover(cover: string): void {
    if (cover.startsWith('blob:')) URL.revokeObjectURL(cover);
  }

  function clearCovers(): void {
    for (const cover of covers.values()) revokeBrowserCover(cover);
    covers.clear();
  }

  function retainCoversFor(items: BookRecord[]): void {
    const seriesIds = new Set(items.map((item) => item.seriesId));
    for (const [seriesId, cover] of covers) {
      if (seriesIds.has(seriesId)) continue;
      revokeBrowserCover(cover);
      covers.delete(seriesId);
    }
  }

  async function loadCovers(items: CoverLoadItem[]): Promise<void> {
    if (destroyed) return;
    const visibleSeriesIds = new Set(items.map((item) => item.seriesId));
    const offscreen = [...covers.keys()].filter((seriesId) => !visibleSeriesIds.has(seriesId));
    for (const seriesId of offscreen.slice(
      0,
      Math.max(0, offscreen.length - OFFSCREEN_COVER_LIMIT),
    )) {
      const cover = covers.get(seriesId);
      if (cover) revokeBrowserCover(cover);
      covers.delete(seriesId);
    }
    cancelCoverLoading();
    sharedCoverLoader.retain(visibleSeriesIds);
    const controller = new AbortController();
    const generation = coverLoadGeneration;
    coverLoadController = controller;
    try {
      await loadCoversWithConcurrency(items, {
        signal: controller.signal,
        concurrency: Math.max(COVER_LOAD_CONCURRENCY, items.length),
        hasCover: (seriesId) => Boolean(covers.get(seriesId)),
        load: (seriesId) => sharedCoverLoader.load(seriesId),
        onLoaded: (seriesId, cover) => {
          if (destroyed || controller.signal.aborted || generation !== coverLoadGeneration) {
            return;
          }
          const displayCover = typeof cover === 'string' ? cover : URL.createObjectURL(cover);
          const previous = covers.get(seriesId);
          if (previous && previous !== displayCover) revokeBrowserCover(previous);
          covers.set(seriesId, displayCover);
        },
      });
    } finally {
      if (coverLoadController === controller) coverLoadController = null;
    }
  }

  function hasValidCatalogFocus(): boolean {
    const active = document.activeElement;
    return (
      active instanceof HTMLElement &&
      active !== document.body &&
      active.isConnected &&
      Boolean(libraryMain?.contains(active)) &&
      !downloadTrayElement?.contains(active) &&
      !(active.hasAttribute('data-continue-reading') && !continueBook) &&
      !active.hasAttribute('disabled')
    );
  }

  function isElementInScrollport(element: HTMLElement): boolean {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return true;
    const container = resolveScrollContainer();
    if (container) {
      const containerRect = container.getBoundingClientRect();
      if (containerRect.height === 0) return true;
      return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
    }
    if (typeof window !== 'undefined' && window.innerHeight > 0) {
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }
    return true;
  }

  function focusCatalogTargetSynchronously(bookId: string | null): void {
    if (destroyed || reading || hasBlockingLibraryModal() || !libraryMain) return;
    if (hasValidCatalogFocus()) return;
    const cardControlSelector =
      '[data-book-open]:not(:disabled), [data-book-actions]:not(:disabled)';
    if (virtualGrid) {
      const cards = Array.from(virtualGrid.querySelectorAll<HTMLElement>('[data-book-id]'));
      if (bookId) {
        const matching = cards.find((card) => card.dataset.bookId === bookId);
        const matchingBtn = matching?.querySelector<HTMLButtonElement>(cardControlSelector);
        if (matchingBtn && isElementInScrollport(matchingBtn)) {
          matchingBtn.focus({ preventScroll: true });
          return;
        }
      }
      const inViewBtn = cards
        .map((card) => card.querySelector<HTMLButtonElement>(cardControlSelector))
        .find((btn): btn is HTMLButtonElement => Boolean(btn && isElementInScrollport(btn)));
      if (inViewBtn) {
        inViewBtn.focus({ preventScroll: true });
        return;
      }
      const firstOpenBtn = virtualGrid.querySelector<HTMLButtonElement>(cardControlSelector);
      if (firstOpenBtn) {
        firstOpenBtn.focus({ preventScroll: true });
        return;
      }
    }
    libraryMain.querySelector<HTMLElement>('#library-results')?.focus({ preventScroll: true });
  }

  function restoreCatalogFocusForBook(bookId: string | null): void {
    void tick().then(() => {
      focusCatalogTargetSynchronously(bookId);
    });
  }

  function dismissDownloadNotice(): void {
    const dismissedBookId = downloadFailureBook?.id ?? null;
    if (document.activeElement && downloadTrayElement?.contains(document.activeElement)) {
      focusCatalogTargetSynchronously(dismissedBookId);
    }
    downloadFailureBook = null;
    downloadNotice = '';
    downloadNeedsRefresh = false;
    restoreCatalogFocusForBook(dismissedBookId);
  }

  function cancelActiveDownload(reason: CancelDownloadReason, restoreTrayFocus = false): void {
    const entry = activeDownloadEntry;
    if (!entry) return;
    if (entry.session.committed && (reason === 'user' || reason === 'offline')) {
      if (activeOpenController && !openingBookStartedDownloaded) {
        cancelActiveOpen();
      }
      return;
    }
    entry.cancelReason = reason;
    entry.abortedBeforeStart = true;
    const book = entry.book;
    const hadTrayFocus = Boolean(
      document.activeElement && downloadTrayElement?.contains(document.activeElement),
    );
    if (activeOpenController && !openingBookStartedDownloaded) {
      cancelActiveOpen();
    }

    if (reason === 'offline') {
      activeDownloadEntry = null;
      downloadingBookId = null;
      downloadingBook = null;
      downloadPercent = null;
      entry.session.abort();
      recordDiagnostic({
        category: 'download',
        endpoint: EPUB_DOWNLOAD_ENDPOINT,
        detail: 'download-connection',
      });
      downloadNotice = `${t('library.msg.downloadConnectionFailed')} ${t('library.msg.openSettingsForDiagnostics')}`;
      downloadFailureBook = book;
      if (hadTrayFocus) {
        void tick().then(() => {
          const dismissBtn = downloadTrayElement?.querySelector<HTMLButtonElement>(
            '[data-download-tray-dismiss]',
          );
          if (dismissBtn && !dismissBtn.disabled) {
            dismissBtn.focus({ preventScroll: true });
          } else {
            focusCatalogTargetSynchronously(book.id);
          }
        });
      }
      return;
    }

    if (restoreTrayFocus || hadTrayFocus) {
      focusCatalogTargetSynchronously(book.id);
    }
    activeDownloadEntry = null;
    downloadingBookId = null;
    downloadingBook = null;
    downloadPercent = null;
    entry.session.abort();
    if (reason === 'user') {
      const cancelledText = t('library.msg.downloadCancelled', { title: book.title });
      lastDownloadCancelMessage = cancelledText;
      setMessage(cancelledText);
    }
    if (restoreTrayFocus || hadTrayFocus) {
      restoreCatalogFocusForBook(book.id);
    }
  }

  async function downloadBookFile(
    book: BookRecord,
    options: { openSignal?: AbortSignal | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<DownloadedBookResult | null> {
    const callerSignal = options.openSignal ?? options.signal;
    if (destroyed || callerSignal?.aborted) return null;
    if (book.remoteAvailable === false) {
      setMessage(t('library.msg.bookUnavailableFromKavita'));
      return null;
    }
    const isActiveOpenDownload = Boolean(
      options.openSignal &&
      activeOpenController &&
      options.openSignal === activeOpenController.signal,
    );
    if (
      downloadingBookId ||
      cleanupInProgress ||
      deletingServer ||
      (resolvingOpenProgress && !isActiveOpenDownload)
    ) {
      setMessage(t('library.msg.downloadBusy'));
      return null;
    }
    let available: boolean;
    if (Capacitor.isNativePlatform()) {
      downloadProbeBookIds = [...downloadProbeBookIds, book.id];
      const serverEditAtProbeStart = serverEditRevision;
      try {
        available = await networkAvailable({ manual: true });
      } finally {
        const probeIndex = downloadProbeBookIds.indexOf(book.id);
        if (probeIndex >= 0) {
          downloadProbeBookIds = downloadProbeBookIds.filter((_, index) => index !== probeIndex);
        }
      }
      if (destroyed || callerSignal?.aborted || serverEditRevision !== serverEditAtProbeStart) {
        return null;
      }
      if (
        downloadingBookId ||
        cleanupInProgress ||
        deletingServer ||
        (resolvingOpenProgress && !isActiveOpenDownload)
      ) {
        setMessage(t('library.msg.downloadBusy'));
        return null;
      }
    } else {
      available = webNetworkAvailable({ manual: true });
    }
    if (!available) {
      setMessage(t('library.msg.downloadOffline'));
      return null;
    }
    const settlementKey = bookDownloadPath(book.id) ?? book.id;
    if (hasUnwindingDownloadSettlements(settlementKey, true)) {
      await waitForUnwindingDownloadSettlements(settlementKey, true);
      if (
        destroyed ||
        callerSignal?.aborted ||
        downloadingBookId ||
        cleanupInProgress ||
        deletingServer ||
        (resolvingOpenProgress && !isActiveOpenDownload)
      ) {
        return null;
      }
    }
    if (lastDownloadCancelMessage && message === lastDownloadCancelMessage) {
      setMessage('');
    }
    lastDownloadCancelMessage = '';

    const sessionController = new AbortController();
    let detachCallerSignal: (() => void) | null = null;
    if (callerSignal) {
      const forwardAbort = () => {
        if (!entry.session.committed) sessionController.abort();
      };
      callerSignal.addEventListener('abort', forwardAbort, { once: true });
      detachCallerSignal = () => callerSignal.removeEventListener('abort', forwardAbort);
    }

    const placeholderSession: EpubDownloadSession = {
      runId: 'pending',
      temporaryPath: '',
      signal: sessionController.signal,
      committed: false,
      result: Promise.reject(new DOMException('Aborted', 'AbortError')),
      abort: () => sessionController.abort(),
    };
    void placeholderSession.result.catch(() => {});

    const entry: ActiveDownloadEntry = {
      book,
      session: placeholderSession,
      cancelReason: null,
      abortedBeforeStart: false,
    };
    activeDownloadEntry = entry;
    downloadingBookId = book.id;
    downloadingBook = book;
    downloadPercent = null;
    downloadFailureBook = null;
    downloadNotice = '';
    failedDownloadCleanupPath = null;
    downloadNeedsRefresh = false;

    const previousPath = book.downloadPath;
    const isCancelled = (): boolean =>
      destroyed ||
      (!entry.session.committed && Boolean(callerSignal?.aborted)) ||
      entry.cancelReason !== null ||
      sessionController.signal.aborted;

    const cleanupCancelledPersistedDownload = async (
      persistedPath: string,
      persistedBookId: string,
    ): Promise<void> => {
      if (
        destroyed &&
        previousPath &&
        entry.cancelReason !== 'cleanup' &&
        entry.cancelReason !== 'server-edit'
      ) {
        if (previousPath !== persistedPath) {
          await deleteDownloadedEpub(previousPath).catch(() => {});
        }
        return;
      }
      if (
        previousPath !== persistedPath ||
        entry.cancelReason === 'cleanup' ||
        entry.cancelReason === 'server-edit'
      ) {
        const deleted = await deleteDownloadedEpub(persistedPath).then(
          () => true,
          (err) => isMissingNativeFile(err),
        );
        if (deleted) {
          if (!destroyed) forgetLocalEpubFile(persistedPath);
          await removeDownload(persistedBookId).catch(() => {});
        }
      }
    };

    const restoreTrayFocusIfNeeded = (targetBookId: string): boolean => {
      const hadTrayFocus = Boolean(
        activeDownloadEntry === entry &&
        document.activeElement &&
        downloadTrayElement?.contains(document.activeElement),
      );
      if (hadTrayFocus) {
        focusCatalogTargetSynchronously(targetBookId);
      }
      return hadTrayFocus;
    };

    const runDownloadLifecycle = async (): Promise<DownloadedBookResult | null> => {
      let downloadedFile: DownloadedBookFile | null = null;
      try {
        const session = beginEpubDownloadSession({
          downloadUrl: client.downloadUrl(book.chapterId),
          apiKey: activeApiKey,
          bookId: book.id.replaceAll(':', '-'),
          onProgress: (percent) => {
            if (activeDownloadEntry === entry && downloadingBookId !== null && !isCancelled()) {
              downloadPercent = percent;
            }
          },
          serverOrigin,
          signal: sessionController.signal,
          beforeTransfer: ensureClientTransport,
          onAbortedResolution: (abortedFile) => {
            if (
              !previousPath ||
              previousPath !== abortedFile.relativePath ||
              entry.cancelReason === 'cleanup' ||
              entry.cancelReason === 'server-edit'
            ) {
              void deleteDownloadedEpub(abortedFile.relativePath)
                .then(
                  () => true,
                  (err) => isMissingNativeFile(err),
                )
                .then((deleted) => {
                  if (deleted && !destroyed) {
                    forgetLocalEpubFile(abortedFile.relativePath);
                  }
                });
            }
          },
        });
        entry.session = session;

        const file = await session.result;
        if (isCancelled()) {
          if (
            !previousPath ||
            previousPath !== file.relativePath ||
            entry.cancelReason === 'cleanup' ||
            entry.cancelReason === 'server-edit'
          ) {
            const deleted = await deleteDownloadedEpub(file.relativePath).then(
              () => true,
              (err) => isMissingNativeFile(err),
            );
            if (deleted && !destroyed) forgetLocalEpubFile(file.relativePath);
          }
          return null;
        }
        const downloadedBytes = book.remoteFileSize ?? file.transferredSize ?? file.size;
        const downloadedPages = book.pages > 0 ? book.pages : null;
        downloadedFile = file;
        upsertLocalEpubFile(file.relativePath, file.size);
        await markDownloaded(book.id, file.relativePath, file.size, {
          downloadedBytes,
          downloadedPages,
        });
        downloadedFile = null;
        if (isCancelled()) {
          await cleanupCancelledPersistedDownload(file.relativePath, openingBookId ?? book.id);
          return null;
        }
        markKavitaReachable();
        if (previousPath && previousPath !== file.relativePath) {
          const deletedPrevious = await deleteDownloadedEpub(previousPath).then(
            () => true,
            (err) => isMissingNativeFile(err),
          );
          if (deletedPrevious && !destroyed) {
            forgetLocalEpubFile(previousPath);
          }
        }
        if (isCancelled()) {
          await cleanupCancelledPersistedDownload(file.relativePath, openingBookId ?? book.id);
          return null;
        }
        if (!books.some((item) => item.id === book.id)) {
          const savedBooks = await getBooks(server.id, { includeDescription: false }).catch(
            () => null,
          );
          if (isCancelled()) {
            const remappedPersisted = Array.isArray(savedBooks)
              ? (savedBooks.find((item) => item.downloadPath === file.relativePath) ?? null)
              : null;
            await cleanupCancelledPersistedDownload(
              file.relativePath,
              remappedPersisted?.id ?? openingBookId ?? book.id,
            );
            return null;
          }
          if (Array.isArray(savedBooks)) {
            books = savedBooks;
            const persisted =
              savedBooks.find((item) => item.downloadPath === file.relativePath) ?? null;
            if (persisted) {
              if (openingBookId === book.id) {
                openingBookId = persisted.id;
              }
              if (actionMenuBook?.id === book.id || actionMenuBook?.id === persisted.id) {
                actionMenuBook = persisted;
              }
              if (reading?.book.id === book.id || reading?.book.id === persisted.id) {
                reading = { ...reading, book: persisted };
              }
              const hadTrayFocus = restoreTrayFocusIfNeeded(persisted.id);
              setMessage(t('library.msg.bookReadyOffline', { title: persisted.title }));
              if (hadTrayFocus) {
                restoreCatalogFocusForBook(persisted.id);
              }
              return { book: persisted, file };
            }
          }
        }
        const refreshed: BookRecord = {
          ...book,
          downloadPath: file.relativePath,
          downloadStatus: 'available',
          fileSize: file.size,
          remoteFileSize: book.remoteFileSize ?? downloadedBytes,
          downloadedBytes,
          downloadedPages,
          downloadOutdated: false,
          hasLocalData: true,
        };
        books = books.map((item) => (item.id === book.id ? refreshed : item));
        if (actionMenuBook?.id === book.id) actionMenuBook = refreshed;
        if (reading?.book.id === book.id) reading = { ...reading, book: refreshed };
        const hadTrayFocus = restoreTrayFocusIfNeeded(book.id);
        setMessage(t('library.msg.bookReadyOffline', { title: book.title }));
        if (hadTrayFocus) {
          restoreCatalogFocusForBook(book.id);
        }
        return { book: refreshed, file };
      } catch (error) {
        if (!downloadedFile && (isCancelled() || isDownloadAbortError(error))) {
          return null;
        }
        let detail = 'download-storage';
        let status: number | undefined;
        let cleanupFailed = false;
        let failureText: string;
        if (downloadedFile) {
          const downloadedPath = downloadedFile.relativePath;
          const lookupBookId = openingBookId ?? book.id;
          let lookup = await getBookById(lookupBookId, { includeDescription: false }).then(
            (savedBook) => ({ ok: true as const, savedBook }),
            () => ({ ok: false as const, savedBook: null }),
          );
          if (lookup.ok && !lookup.savedBook) {
            lookup = await getBooks(server.id, { includeDescription: false }).then(
              (savedBooks) => ({
                ok: true as const,
                savedBook: savedBooks.find((item) => item.downloadPath === downloadedPath) ?? null,
              }),
              () => ({ ok: false as const, savedBook: null }),
            );
          }
          const persistedBook =
            lookup.ok && lookup.savedBook?.downloadPath === downloadedPath
              ? lookup.savedBook
              : null;
          if (isCancelled()) {
            if (persistedBook) {
              await cleanupCancelledPersistedDownload(downloadedPath, persistedBook.id);
            } else if (
              lookup.ok &&
              (previousPath !== downloadedPath ||
                entry.cancelReason === 'cleanup' ||
                entry.cancelReason === 'server-edit')
            ) {
              const deleted = await deleteDownloadedEpub(downloadedPath).then(
                () => true,
                (err) => isMissingNativeFile(err),
              );
              if (deleted && !destroyed) {
                forgetLocalEpubFile(downloadedPath);
              }
            }
            return null;
          }
          if (persistedBook) {
            if (previousPath && previousPath !== downloadedPath) {
              const deletedPrevious = await deleteDownloadedEpub(previousPath).then(
                () => true,
                (err) => isMissingNativeFile(err),
              );
              if (deletedPrevious && !destroyed) {
                forgetLocalEpubFile(previousPath);
              }
            }
            if (isCancelled()) {
              await cleanupCancelledPersistedDownload(downloadedPath, persistedBook.id);
              return null;
            }
            markKavitaReachable();
            if (openingBookId === book.id) {
              openingBookId = persistedBook.id;
            }
            books = books.some((item) => item.id === persistedBook.id)
              ? books.map((item) => (item.id === persistedBook.id ? persistedBook : item))
              : [...books, persistedBook];
            if (actionMenuBook?.id === book.id || actionMenuBook?.id === persistedBook.id) {
              actionMenuBook = persistedBook;
            }
            if (reading?.book.id === book.id || reading?.book.id === persistedBook.id) {
              reading = { ...reading, book: persistedBook };
            }
            const hadTrayFocus = restoreTrayFocusIfNeeded(persistedBook.id);
            setMessage(t('library.msg.bookReadyOffline', { title: book.title }));
            if (hadTrayFocus) {
              restoreCatalogFocusForBook(persistedBook.id);
            }
            return { book: persistedBook, file: downloadedFile };
          }
          if (lookup.ok) {
            try {
              await deleteDownloadedEpub(downloadedPath);
              if (!destroyed) forgetLocalEpubFile(downloadedPath);
              downloadedFile = null;
            } catch {
              cleanupFailed = true;
              if (!destroyed) failedDownloadCleanupPath = downloadedPath;
            }
          } else {
            if (!destroyed) downloadNeedsRefresh = true;
          }
        }
        if (isCancelled()) {
          return null;
        }

        if (error instanceof EpubTransferError) {
          status = error.status;
          detail = error.connectionFailed ? 'download-connection' : 'download-transfer';
          if (isKavitaNetworkFailure(error)) {
            markKavitaUnreachable();
          }
          if (status === 401) {
            failureText = t('library.msg.downloadAuthRejected');
          } else if (status === 403) {
            failureText = t('library.msg.downloadDenied');
          } else if (status !== undefined) {
            failureText = t('library.msg.downloadHttpStatus', { status });
          } else if (error.connectionFailed) {
            failureText = t('library.msg.downloadConnectionFailed');
          } else {
            failureText = t('library.msg.downloadTransferFailed');
          }
        } else if (error instanceof KavitaError) {
          status = error.status;
          detail = error.kind === 'network' ? 'download-connection' : 'download-transfer';
          failureText = error.message;
        } else if (error instanceof EpubValidationError) {
          detail = 'download-validation';
          failureText = error.message;
        } else {
          failureText = t('library.msg.downloadSaveFailed');
        }
        if (cleanupFailed) {
          detail = 'download-storage-cleanup';
          failureText = t('library.msg.downloadCleanupFailed');
        } else if (downloadNeedsRefresh) {
          detail = 'download-status-unconfirmed';
          failureText = t('library.msg.downloadStatusUnconfirmed');
        }
        recordDiagnostic({
          category: 'download',
          endpoint: EPUB_DOWNLOAD_ENDPOINT,
          status,
          detail,
        });
        if (activeDownloadEntry === entry || activeDownloadEntry === null) {
          downloadNotice = `${failureText} ${t('library.msg.openSettingsForDiagnostics')}`;
          downloadFailureBook = book;
        }
        return null;
      } finally {
        detachCallerSignal?.();
        if (activeDownloadEntry === entry) {
          activeDownloadEntry = null;
          downloadingBookId = null;
          downloadingBook = null;
          downloadPercent = null;
        }
      }
    };

    const lifecyclePromise = runDownloadLifecycle();
    const settlementEntry = {
      key: settlementKey,
      entry,
      promise: lifecyclePromise.then(
        () => undefined,
        () => undefined,
      ),
    };
    pendingDownloadSettlements = [...pendingDownloadSettlements, settlementEntry];
    void settlementEntry.promise.finally(() => {
      pendingDownloadSettlements = pendingDownloadSettlements.filter(
        (item) => item !== settlementEntry,
      );
    });
    return lifecyclePromise;
  }

  async function download(
    book: BookRecord,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<BookRecord | null> {
    const downloaded = await downloadBookFile(book, { signal: options.signal });
    return downloaded?.book ?? null;
  }

  async function retryDownloadCleanup(): Promise<void> {
    const path = failedDownloadCleanupPath;
    if (!path || downloadingBookId || cleanupInProgress) return;
    const hadTrayFocus = Boolean(
      document.activeElement && downloadTrayElement?.contains(document.activeElement),
    );
    cleanupInProgress = true;
    downloadNotice = t('library.msg.removingLeftover');
    try {
      await deleteDownloadedEpub(path);
      forgetLocalEpubFile(path);
      const targetBookId = downloadFailureBook?.id ?? null;
      if (hadTrayFocus) {
        focusCatalogTargetSynchronously(targetBookId);
      }
      failedDownloadCleanupPath = null;
      downloadFailureBook = null;
      downloadNotice = '';
      setMessage(t('library.msg.leftoverRemoved'));
      if (hadTrayFocus) {
        restoreCatalogFocusForBook(targetBookId);
      }
    } catch {
      downloadNotice = t('library.msg.leftoverRemoveFailed');
      if (hadTrayFocus) {
        void tick().then(() => {
          downloadTrayActionButton?.focus({ preventScroll: true });
        });
      }
    } finally {
      cleanupInProgress = false;
    }
  }

  async function remove(book: BookRecord, allowDuringCleanup = false): Promise<boolean> {
    if ((cleanupInProgress && !allowDuringCleanup) || downloadProbeBookIds.includes(book.id)) {
      setMessage(t('library.msg.removeBusy'));
      return false;
    }
    if (downloadingBookId === book.id) {
      cancelActiveDownload('cleanup');
    }
    if (openingBookId === book.id) {
      cancelActiveOpen();
    }
    await waitForPendingDownloadSettlements(
      book.downloadPath ?? bookDownloadPath(book.id) ?? book.id,
    );
    let fileCleared = false;
    try {
      if (book.downloadPath) {
        try {
          await deleteDownloadedEpub(book.downloadPath);
        } catch (error) {
          if (!isMissingNativeFile(error)) throw error;
        }
        fileCleared = true;
        forgetLocalEpubFile(book.downloadPath);
        if (failedDownloadCleanupPath === book.downloadPath) {
          failedDownloadCleanupPath = null;
        }
      }
      await removeDownload(book.id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : t('library.msg.storageError');
      setMessage(
        fileCleared
          ? t('library.msg.removeStatusFailed', { title: book.title })
          : t('library.msg.removeFailed', { title: book.title, detail }),
      );
      return false;
    }
    if (downloadFailureBook?.id === book.id && !failedDownloadCleanupPath) {
      downloadFailureBook = {
        ...book,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: book.remoteFileSize ?? null,
        downloadedBytes: null,
        downloadedPages: null,
        downloadOutdated: false,
      };
    }
    if (book.remoteAvailable === false) {
      const savedBooks = await getBooks(server.id, { includeDescription: false }).catch(() => null);
      if (Array.isArray(savedBooks)) {
        books = mergeConcurrentDownloads(savedBooks);
        return true;
      }
    }
    books = books.flatMap((item) => {
      if (item.id !== book.id) return [item];
      if (item.remoteAvailable === false) return [];
      return [
        {
          ...item,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: item.remoteFileSize ?? null,
          downloadedBytes: null,
          downloadedPages: null,
          downloadOutdated: false,
        },
      ];
    });
    return true;
  }

  async function checkOpenProgress(
    book: BookRecord,
    force?: boolean,
    probe = new AbortController(),
    openSignal?: AbortSignal,
  ): Promise<OpenProgressCheckResult> {
    const isCancelled = () => destroyed || Boolean(openSignal?.aborted);
    if (isCancelled()) {
      return { ok: true as const, local: null, remote: null };
    }
    try {
      let remote: KavitaProgress | null = null;
      if (
        !probe.signal.aborted &&
        book.remoteAvailable !== false &&
        canAttemptKavitaRequest(reachability, { manual: Boolean(force) })
      ) {
        let timedOut = false;
        openProgressProbe = probe;
        const abort = new Promise<null>((resolve) => {
          if (probe.signal.aborted) {
            resolve(null);
            return;
          }
          probe.signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        const timer = window.setTimeout(() => {
          timedOut = true;
          probe.abort();
        }, 1_500);
        const upload = syncWork;
        try {
          remote = await Promise.race([
            abort,
            (async () => {
              // Compare revisions only after any previous upload has settled.
              await upload?.catch(() => {});
              if (isCancelled() || probe.signal.aborted) return null;
              if (
                !(await networkAvailable({ manual: Boolean(force) })) ||
                isCancelled() ||
                probe.signal.aborted
              ) {
                return null;
              }
              try {
                const progress = await client.getProgress(book.chapterId, probe.signal);
                if (!isCancelled() && !probe.signal.aborted) markKavitaReachable();
                return progress;
              } catch (cause) {
                if (!isCancelled() && !probe.signal.aborted && isKavitaNetworkFailure(cause)) {
                  markKavitaUnreachable();
                }
                return null;
              }
            })(),
          ]);
          if (timedOut && !isCancelled()) markKavitaUnreachable();
        } finally {
          window.clearTimeout(timer);
          if (openProgressProbe === probe) openProgressProbe = null;
        }
      }
      if (isCancelled()) {
        return { ok: true as const, local: null, remote: null };
      }
      const local = await getReadingState(book.id);
      if (isCancelled()) {
        return { ok: true as const, local: null, remote: null };
      }
      return { ok: true as const, local, remote };
    } catch (error) {
      return { ok: false as const, error };
    }
  }

  async function open(book: BookRecord, options: { preferFurthest?: boolean } = {}): Promise<void> {
    if (downloadingBookId === book.id) {
      cancelActiveDownload('user');
      return;
    }
    if (destroyed || reading || hasBlockingLibraryModal() || deletingServer) return;
    if (!book.downloadPath) {
      if (book.remoteAvailable === false) {
        setMessage(
          book.hasLocalData
            ? t('library.msg.removedNotesRetained', { title: book.title })
            : t('library.msg.bookUnavailableFromKavita'),
        );
        return;
      }
      if (isCurrentlyOffline()) {
        syncBrowserOfflineState();
        setMessage(t('library.msg.downloadOffline'));
        return;
      }
      if (downloadActive || cleanupInProgress || resolvingOpenProgress) {
        await download(book);
        return;
      }
    } else if (resolvingOpenProgress || cleanupInProgress) {
      return;
    }
    const openController = new AbortController();
    const currentOpenGeneration = ++openGeneration;
    const openLocalProgressGeneration = localProgressWriteGeneration;
    activeOpenController = openController;
    openingBookId = book.id;
    openingBookStartedDownloaded = Boolean(book.downloadPath);
    resolvingOpenProgress = true;
    const isOpenCancelled = () =>
      destroyed || openController.signal.aborted || currentOpenGeneration !== openGeneration;
    try {
      const prepared = await prepareBookOpen(book, {
        preferFurthest: options.preferFurthest,
        signal: openController.signal,
        downloadBook: (targetBook, signal) => downloadBookFile(targetBook, { openSignal: signal }),
        verifyDownloadedEpub,
        checkOpenProgress: (targetBook, force, probe) =>
          checkOpenProgress(targetBook, force, probe, openController.signal),
        clearMissingDownload: async (missingBook) => {
          if (isOpenCancelled()) return null;
          const hadContinueFocus =
            document.activeElement instanceof HTMLElement &&
            document.activeElement.hasAttribute('data-continue-reading');
          const targetId = openingBookId ?? missingBook.id;
          forgetLocalEpubFile(missingBook.downloadPath);
          await removeDownload(targetId);
          openingBookStartedDownloaded = false;
          if (isOpenCancelled()) return null;
          setMessage(t('library.msg.downloadedFileMissing'));
          let refreshed = await getBookById(targetId, { includeDescription: false });
          if (!refreshed && missingBook.remoteAvailable !== false) {
            const savedBooks = await getBooks(server.id, { includeDescription: false }).catch(
              () => null,
            );
            refreshed =
              savedBooks?.find(
                (item) =>
                  item.chapterId === missingBook.chapterId &&
                  item.seriesId === missingBook.seriesId,
              ) ?? null;
          }
          if (isOpenCancelled()) return null;
          if (refreshed && openingBookId) {
            openingBookId = refreshed.id;
          }
          books = refreshed
            ? books.some((item) => item.id === refreshed.id || item.id === missingBook.id)
              ? books.map((item) =>
                  item.id === refreshed.id || item.id === missingBook.id ? refreshed : item,
                )
              : [...books, refreshed]
            : books.filter((item) => item.id !== targetId && item.id !== missingBook.id);
          if (actionMenuBook?.id === missingBook.id || actionMenuBook?.id === targetId) {
            actionMenuBook = refreshed;
          }
          if (hadContinueFocus) {
            focusCatalogTargetSynchronously(refreshed?.id ?? missingBook.id);
            restoreCatalogFocusForBook(refreshed?.id ?? missingBook.id);
          }
          if (isCurrentlyOffline() || hasBlockingLibraryModal()) {
            syncBrowserOfflineState();
            return null;
          }
          if (refreshed?.remoteAvailable === false) {
            setMessage(
              refreshed.hasLocalData
                ? t('library.msg.removedNotesRetained', { title: refreshed.title })
                : t('library.msg.bookUnavailableFromKavita'),
            );
            return null;
          }
          return refreshed;
        },
        isDestroyed: isOpenCancelled,
      });
      if (isOpenCancelled()) return;
      if (prepared.status !== 'ready') {
        if (prepared.status === 'read-failed') {
          setMessage(t('library.msg.openReadFailed'));
        } else if (prepared.status === 'progress-failed') {
          setMessage(t('library.msg.openProgressFailed'));
        }
        return;
      }

      const { file, remote } = prepared;
      openingBookStartedDownloaded = true;
      const targetBookId = openingBookId ?? prepared.book.id;
      const latestInLibrary = books.find((item) => item.id === targetBookId) ?? null;
      const resolvedBook = latestInLibrary?.downloadPath ? latestInLibrary : prepared.book;
      openingBookId = resolvedBook.id;
      const local =
        resolvedBook.id !== book.id || localProgressWriteGeneration !== openLocalProgressGeneration
          ? await getReadingState(resolvedBook.id)
          : prepared.local;
      if (isOpenCancelled() || reading || hasBlockingLibraryModal() || deletingServer) return;
      const preferFurthest = shouldPreferFurthest(pendingAutoSync, options.preferFurthest);
      const openProgress = chooseOpenProgress(local, remote, resolvedBook.pages, preferFurthest);
      if (openProgress === 'remote' && remote) {
        try {
          if (!(await saveRemoteProgress(resolvedBook, remote, local))) {
            if (!isOpenCancelled()) {
              setMessage(t('library.msg.savedPositionChangedReopen'));
            }
            return;
          }
          if (isOpenCancelled() || reading || hasBlockingLibraryModal() || deletingServer) return;
          updateRemoteBookProgress(resolvedBook, remote);
        } catch {
          if (!isOpenCancelled()) {
            setMessage(t('library.msg.saveRemotePositionFailed'));
          }
          return;
        }
        if (isOpenCancelled() || reading || hasBlockingLibraryModal() || deletingServer) return;
        reading = buildRemoteReading(resolvedBook, file.webViewUrl, remote);
        return;
      }
      if (openProgress === 'local') {
        reading = buildLocalReading(resolvedBook, file.webViewUrl, local);
        if (activeOpenController === openController) {
          activeOpenController = null;
          openingBookId = null;
          openingBookStartedDownloaded = false;
        }
        resolvingOpenProgress = false;
        if (preferFurthest) void syncProgress(false);
        return;
      }
      if (openProgress === 'conflict' && local && remote) {
        openConflict({ book: resolvedBook, url: file.webViewUrl, local, remote });
        return;
      }
      reading = {
        book: resolvedBook,
        url: file.webViewUrl,
        cfi: local?.cfi ?? null,
        xpath: local ? null : (remote?.bookScrollId ?? null),
        percentage:
          !local && remote
            ? pageRatio(resolvedBook, remote.pageNum)
            : !local
              ? pageRatio(resolvedBook, resolvedBook.pagesRead)
              : null,
      };
    } catch {
      if (!isOpenCancelled()) {
        setMessage(t('library.msg.openProgressFailed'));
      }
    } finally {
      if (activeOpenController === openController) {
        activeOpenController = null;
        openingBookId = null;
        openingBookStartedDownloaded = false;
      }
      if (currentOpenGeneration === openGeneration) {
        resolvingOpenProgress = false;
      }
    }
  }

  async function retryReaderDownload(signal?: AbortSignal): Promise<void> {
    const current = reading;
    if (!current || isCurrentlyOffline() || current.book.remoteAvailable === false) {
      throw new Error(t('library.msg.bookUnavailableFromKavita'));
    }
    const refreshed = await download(current.book, { signal });
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (!refreshed) throw new Error(downloadNotice || t('library.msg.couldNotDownloadBook'));
    if (!destroyed && reading?.book.id === current.book.id) {
      reading = { ...current, book: refreshed };
    }
  }

  function pageRatio(book: BookRecord, page: number): number | null {
    if (!book.pages || page <= 0) return null;
    return Math.max(0, Math.min(0.999, page / book.pages));
  }

  function buildRemoteReading(
    book: BookRecord,
    url: string,
    remote: KavitaProgress,
  ): NonNullable<typeof reading> {
    return {
      book,
      url,
      cfi: null,
      xpath: remote.bookScrollId ?? null,
      percentage: pageRatio(book, remote.pageNum),
    };
  }

  function buildLocalReading(
    book: BookRecord,
    url: string,
    local: StoredReadingState | null,
  ): NonNullable<typeof reading> {
    return {
      book,
      url,
      cfi: local?.cfi || null,
      xpath: local?.xpath ?? null,
      percentage: local?.percentage ?? null,
    };
  }

  async function relocated(book: BookRecord, location: ReaderLocation): Promise<void> {
    const activeBook =
      books.find((item) => item.id === book.id) ??
      (reading
        ? (books.find((item) => item.id === reading?.book.id) ?? reading.book)
        : undefined) ??
      book;
    await saveLocalProgress(
      activeBook,
      location.cfi,
      location.xpath,
      location.percentage,
      location.spineIndex,
    );
    void refreshSyncStatus();
    const pagesRead = toKavitaPageNumber(
      location.percentage,
      activeBook.pages,
      location.spineIndex,
      activeBook.downloadPath ? activeBook.downloadedPages : null,
    );
    const lastReadAt = new Date().toISOString();
    const savedBook = books.find((item) => item.id === activeBook.id);
    if (savedBook) {
      savedBook.pagesRead = pagesRead;
      savedBook.lastReadAt = lastReadAt;
      savedBook.hasLocalData = true;
    }
    if (reading?.book.id === activeBook.id) {
      reading = {
        ...reading,
        book: { ...reading.book, pagesRead, lastReadAt, hasLocalData: true },
      };
    }
    if (syncTimer !== null) window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(() => void syncProgress(false), 2_500);
  }

  async function syncLatestForReader(
    book: BookRecord,
    manual: boolean,
  ): Promise<{
    xpath: string | null;
    percentage: number | null;
    accept?: () => Promise<void>;
  } | null> {
    if (!manual && !pendingAutoSync) return null;
    if (book.remoteAvailable === false) {
      if (manual) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      return null;
    }
    if (!manual && !(await networkAvailable({ manual: false }))) {
      return null;
    }
    if (manual) {
      const syncOutcome = await runSharedProgressSync({
        manual: true,
        showFeedback: false,
      });
      if (syncOutcome.status === 'failed') {
        throw new Error(t('library.msg.progressWaitingToUpload'), {
          cause: syncOutcome.error,
        });
      }
      if (syncOutcome.status === 'unavailable' || (syncOutcome.status === 'skipped' && destroyed)) {
        throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      }
      if (syncOutcome.status === 'abortedByDisconnect') {
        if (reachability.offline) {
          throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
        }
        throw new Error(t('library.msg.progressWaitingToUpload'));
      }
    }
    const local = await getReadingState(book.id);
    if (local?.pendingSync) {
      if (manual) throw new Error(t('library.msg.newerPositionSavedHere'));
      return null;
    }
    let remote: KavitaProgress;
    try {
      remote = await client.getProgress(book.chapterId);
      markKavitaReachable();
    } catch (cause) {
      if (isKavitaNetworkFailure(cause)) markKavitaUnreachable();
      throw cause;
    }
    if (!manual && chooseOpenProgress(local, remote, book.pages, true) !== 'remote') return null;
    return {
      xpath: remote.bookScrollId ?? null,
      percentage: pageRatio(book, remote.pageNum),
      accept: async () => {
        acceptingRemoteProgress = true;
        try {
          // An upload cannot race with deletion of the exact revision it is sending.
          await syncWork;
          const accepted = await saveRemoteProgress(book, remote, local);
          if (!accepted) throw new Error(t('library.msg.savedPositionChangedResync'));
          updateRemoteBookProgress(book, remote);
          void refreshSyncStatus();
        } finally {
          acceptingRemoteProgress = false;
        }
      },
    };
  }

  function updateRemoteBookProgress(book: BookRecord, remote: KavitaProgress): void {
    const savedBook = books.find((item) => item.id === book.id);
    if (savedBook) {
      const hasRemoteProgress = remote.pageNum > 0 || Boolean(remote.bookScrollId);
      savedBook.pagesRead = Math.max(0, Math.min(book.pages, remote.pageNum));
      savedBook.lastReadAt =
        normalizeKavitaUtcTimestamp(remote.lastModifiedUtc) ??
        (hasRemoteProgress ? new Date().toISOString() : null);
    }
  }

  async function markDone(book: BookRecord): Promise<void> {
    if (openingBookId === book.id && !downloadActive) {
      cancelActiveOpen();
    }
    localProgressWriteGeneration += 1;
    await markBookCompleted(book);
    void refreshSyncStatus();
    const savedBook = books.find((item) => item.id === book.id);
    if (savedBook) {
      savedBook.pagesRead = book.pages;
      savedBook.lastReadAt = new Date().toISOString();
    }
    void syncProgress(false);
    setMessage(t('library.msg.markedAsRead', { title: book.title }));
    closeMenu();
  }

  async function syncFurthest(book: BookRecord): Promise<void> {
    closeMenu();
    if (isCurrentlyOffline() || book.remoteAvailable === false) {
      syncBrowserOfflineState();
      setMessage(
        book.remoteAvailable === false
          ? t('library.msg.bookUnavailableFromKavita')
          : t('library.msg.downloadOffline'),
      );
      return;
    }
    await open(book, { preferFurthest: true });
  }

  async function closeReader(): Promise<void> {
    const bookId = reading?.book.id;
    reading = null;
    await tick();
    if (reading || !libraryMain) return;

    const index = visibleBooks.findIndex((book) => book.id === bookId);
    if (index >= 0 && virtualGrid) {
      const card = await scrollToBook(index);
      const control =
        card?.querySelector<HTMLElement>('[data-book-open]:not(:disabled)') ??
        card?.querySelector<HTMLElement>('[data-book-actions]');
      if (control) {
        control.focus();
        return;
      }
    }
    libraryMain.querySelector<HTMLElement>('#library-results')?.focus();
  }

  function openMenu(book: BookRecord): void {
    actionMenuBook = book;
  }

  function closeMenu(): void {
    actionMenuBook = null;
  }

  function ensureLibraryFocusAfterMenuClose(): void {
    if (reading || actionMenuBook || conflict || settingsVisible || !libraryMain) return;
    if (!libraryMain.contains(document.activeElement)) {
      libraryMain.querySelector<HTMLElement>('#library-results')?.focus();
    }
  }

  function openConflict(next: NonNullable<typeof conflict>): void {
    conflictError = '';
    conflict = next;
  }

  function closeConflict(): void {
    if (acceptingRemoteProgress) return;
    dismissConflict();
  }

  function dismissConflict(): void {
    conflict = null;
    conflictError = '';
  }

  async function continueFromKavita(): Promise<void> {
    const current = conflict;
    if (!current || acceptingRemoteProgress) return;
    const { local } = current;
    if (!local.pendingSync || local.syncRevision == null) {
      conflictError = t('conflict.localChanged');
      return;
    }

    acceptingRemoteProgress = true;
    try {
      const accepted = await acceptRemoteProgress(
        current.book,
        current.remote,
        local.syncRevision,
        local.localUpdatedAt,
      );
      if (!accepted) {
        dismissConflict();
        await open(current.book);
        return;
      }

      updateRemoteBookProgress(current.book, current.remote);
      reading = buildRemoteReading(current.book, current.url, current.remote);
      dismissConflict();
      void refreshSyncStatus();
    } catch {
      conflictError = t('conflict.confirmFailed');
    } finally {
      acceptingRemoteProgress = false;
    }
  }

  function openSettings(): void {
    settingsOpener = activeElement();
    settingsVisible = true;
    focusModal(() => settingsDialog);
  }

  function closeSettings(): void {
    settingsVisible = false;
    showReplacementKey = false;
    updateCheckStatus = '';
    const opener = settingsOpener;
    settingsOpener = null;
    restoreModalFocus(opener);
  }

  function handleChangeServerAddress(): void {
    serverEditRevision += 1;
    if (downloadingBookId) {
      cancelActiveDownload('server-edit');
    }
    downloadFailureBook = null;
    downloadNotice = '';
    onChangeServerAddress();
  }

  async function internetAvailable(): Promise<boolean> {
    if (destroyed || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      return false;
    }
    if (!Capacitor.isNativePlatform()) {
      return !internetOffline;
    }
    const disconnectAtStart = disconnectRevision;
    const probeId = ++statusProbeSequence;
    const status = await Network.getStatus().catch(() => null);
    if (destroyed || disconnectRevision !== disconnectAtStart) return false;
    if (probeId > latestAppliedProbeId) {
      latestAppliedProbeId = probeId;
      lastKnownNativeStatus = status;
      applyAcceptedNetworkStatus(status);
    }
    return (
      !destroyed &&
      status?.connected === true &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    );
  }

  async function checkForUpdates(): Promise<void> {
    if (!isAndroid || checkingForUpdates || destroyed) return;
    const hadButtonFocus =
      typeof document !== 'undefined' && document.activeElement === checkForUpdatesButton;
    checkingForUpdates = true;
    updateCheckStatus = '';
    if (hadButtonFocus) settingsDialog?.focus();
    try {
      const online = await internetAvailable();
      if (!online) {
        if (!destroyed) updateCheckStatus = t('settings.updatesOffline');
        return;
      }
      await setPreference(DISMISSED_RELEASE_PREFERENCE_KEY, '');
      if (destroyed || internetOffline) return;
      const latest = onCheckForUpdates
        ? await onCheckForUpdates()
        : await fetchLatestGithubRelease(__APP_VERSION__);
      if (destroyed || internetOffline) return;
      if (latest) {
        closeSettings();
        return;
      }
      updateCheckStatus = t('settings.noUpdatesFound', { version: displayAppVersion });
    } catch {
      if (!destroyed) {
        updateCheckStatus = t('settings.noUpdatesFound', { version: displayAppVersion });
      }
    } finally {
      checkingForUpdates = false;
      if (hadButtonFocus && settingsVisible && !internetOffline && !destroyed) {
        void tick().then(() => {
          if (settingsVisible && !internetOffline && !destroyed) {
            checkForUpdatesButton?.focus();
          }
        });
      }
    }
  }

  async function removeAllDownloads(): Promise<void> {
    if (downloadActive || cleanupInProgress || deletingServer) return;
    const totalCount = removableDownloadCount;
    if (
      totalCount === 0 ||
      !window.confirm(
        t(
          totalCount === 1
            ? 'library.msg.removeAllConfirmOne'
            : 'library.msg.removeAllConfirmOther',
          { count: totalCount },
        ),
      )
    )
      return;
    if (downloadActive || cleanupInProgress || deletingServer) return;
    cleanupInProgress = true;
    cleanupRevision += 1;
    cancelActiveOpen();
    try {
      await enqueueLocalReconcileWork(async () => {
        try {
          await waitForPendingDownloadSettlements();
          let candidates: BookRecord[];
          try {
            candidates = await collectCleanupCandidates();
          } catch (error) {
            await refreshDownloadedStorage();
            const detail = error instanceof Error ? error.message : t('library.msg.storageError');
            setMessage(t('library.msg.removeAllCleanupFailed', { detail }));
            closeSettings();
            return;
          }
          const failed: string[] = [];
          for (const book of candidates) {
            if (!(await remove(book, true))) failed.push(book.title);
          }
          if (failed.length === 0) {
            try {
              const hadCleanupFailure = failedDownloadCleanupPath !== null;
              await clearDownloadedBooks();
              failedDownloadCleanupPath = null;
              if (hadCleanupFailure) {
                downloadFailureBook = null;
                downloadNotice = '';
              }
              if (localEpubFiles !== null) localEpubFiles = [];
              const removedCount = Math.max(totalCount, candidates.length);
              setMessage(
                t(
                  removedCount === 1 ? 'library.msg.removedAllOne' : 'library.msg.removedAllOther',
                  { count: removedCount },
                ),
              );
            } catch (error) {
              await refreshDownloadedStorage();
              const detail = error instanceof Error ? error.message : t('library.msg.storageError');
              setMessage(t('library.msg.removeAllCleanupFailed', { detail }));
            }
          } else {
            const latestBooks = await getBooks(server.id, { includeDescription: false }).catch(
              () => null,
            );
            if (latestBooks && !destroyed) {
              books = mergeConcurrentDownloads(latestBooks);
            }
            await refreshDownloadedStorage();
            const succeeded = candidates.length - failed.length;
            const names = `${failed.slice(0, 2).join(', ')}${failed.length > 2 ? ', …' : ''}`;
            setMessage(
              t(
                succeeded === 1
                  ? 'library.msg.removedPartialOne'
                  : 'library.msg.removedPartialOther',
                { succeeded, failed: failed.length, names },
              ),
            );
          }
          closeSettings();
        } finally {
          cleanupRevision += 1;
        }
      });
    } finally {
      cleanupInProgress = false;
    }
  }

  async function clearCache(): Promise<void> {
    cancelCoverLoading();
    sharedCoverLoader.retain(new Set());
    await sharedCoverLoader.waitForIdle();
    if (destroyed) return;
    await clearCoverCache();
    if (destroyed) return;
    clearCovers();
    coverReloadRequest += 1;
    setMessage(t('library.msg.coverCacheCleared'));
    closeSettings();
  }

  async function updateTheme(next: SkeletonTheme): Promise<void> {
    const requestId = ++themeSwitchSequence;
    try {
      const loaded = await loadTheme(next);
      if (!loaded) throw new Error('Theme unavailable');
    } catch {
      if (requestId === themeSwitchSequence && !destroyed) {
        appearanceError = t('settings.themeLoadError');
      }
      return;
    }
    if (requestId !== themeSwitchSequence || destroyed) return;
    appearanceError = '';
    pendingTheme = next;
    onThemeChange(next);
    await setPreference('uiTheme', next);
  }

  async function updateMode(next: 'light' | 'dark'): Promise<void> {
    pendingMode = next;
    onModeChange(next);
    await setPreference('uiMode', next);
  }

  async function updateLocale(event: Event): Promise<void> {
    const value = (event.currentTarget as HTMLSelectElement).value;
    const next = normalizeLocalePreference(value);
    setLocalePreference(next);
    await setPreference(LOCALE_PREFERENCE_KEY, next);
  }

  async function updateAutoSync(next: boolean): Promise<void> {
    pendingAutoSync = next;
    await setPreference('syncFurthest', String(next));
  }

  function handleRelocated(location: ReaderLocation): void {
    if (!reading) return;
    void relocated(reading.book, location);
  }

  function registerReaderBackHandler(handler: () => boolean): () => void {
    readerBackHandler = handler;
    return () => {
      if (readerBackHandler === handler) readerBackHandler = null;
    };
  }

  async function updateApiKey(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    settingsError = '';
    replacingApiKey = true;
    try {
      const nextKey = replacementApiKey.trim();
      if (!nextKey) throw new Error(t('settings.error.enterNewKey'));
      if (!(await networkAvailable({ manual: true }))) {
        throw new Error(t('settings.error.updateApiKeyOffline'));
      }

      serverEditRevision += 1;
      if (downloadingBookId) {
        cancelActiveDownload('server-edit');
      }

      const result = await new KavitaClient(
        server.baseUrl,
        nextKey,
        ensureClientTransport,
      ).testConnection();
      if (result.bookLibraries.length === 0) {
        throw new Error(t('settings.error.noBookLibraries'));
      }

      const updatedServer: ServerConfig = {
        ...server,
        kavitaVersion: result.version,
        lastConnectedAt: new Date().toISOString(),
      };
      await saveApiKey(server.credentialRef, nextKey);
      await saveServer(updatedServer);
      // An upload started with the previous key may still be finishing.
      reconnectBringUpActive = false;
      reconnectRefreshNeeded = false;
      clearReconnectSyncRetryTimer();
      reconnectSyncRetryCount = 0;
      while (syncWork) {
        pendingReconnectSync = false;
        await syncWork;
      }
      pendingReconnectSync = false;
      refreshController?.abort();
      activeApiKey = nextKey;
      onApiKeyChange(nextKey);
      markKavitaReachable();
      replacementApiKey = '';
      setMessage(t('library.msg.apiKeyUpdated'));
      closeSettings();
      await syncAndRefresh(true);
    } catch (cause) {
      if (isKavitaNetworkFailure(cause)) markKavitaUnreachable();
      settingsError =
        cause instanceof Error ? cause.message : t('settings.error.updateApiKeyFailed');
    } finally {
      replacingApiKey = false;
    }
  }

  async function deleteServer(): Promise<void> {
    if (downloadActive || cleanupInProgress || deletingServer) return;
    settingsError = '';
    deletingServer = true;
    cleanupInProgress = true;
    cleanupRevision += 1;
    cancelActiveOpen();
    try {
      await enqueueLocalReconcileWork(async () => {
        try {
          await waitForPendingDownloadSettlements();
          const candidates = await collectCleanupCandidates();
          for (const book of candidates) {
            if (!(await remove(book, true))) {
              throw new Error(message || t('library.msg.storageError'));
            }
          }
          await clearDownloadedBooks();
          failedDownloadCleanupPath = null;
          downloadFailureBook = null;
          downloadNotice = '';
          downloadNeedsRefresh = false;
          if (localEpubFiles !== null) localEpubFiles = [];
        } finally {
          cleanupRevision += 1;
        }
      });
      cleanupInProgress = false;
      refreshController?.abort();
      cancelCoverLoading();
      sharedCoverLoader.retain(new Set());
      await sharedCoverLoader.waitForIdle();
      await clearCoverCache().catch(() => {});
      clearCovers();
      if (!credentialCleanupComplete) {
        await removeApiKey(server.credentialRef);
        credentialCleanupComplete = true;
      }
      await removeServer(server.id);
      await clearDiagnostics();
      onServerDeleted();
      setMessage(t('library.msg.serverRemoved'));
      closeSettings();
    } catch (cause) {
      if (!credentialCleanupComplete) {
        const latestBooks = await getBooks(server.id, { includeDescription: false }).catch(
          () => null,
        );
        if (latestBooks && !destroyed) {
          books = mergeConcurrentDownloads(latestBooks);
        }
      }
      await refreshDownloadedStorage();
      settingsError = credentialCleanupComplete
        ? t('settings.error.deleteServerPartial')
        : cause instanceof Error
          ? t('settings.error.deleteServerDetail', { detail: cause.message })
          : t('settings.error.deleteServerGeneric');
    } finally {
      cleanupInProgress = false;
      deletingServer = false;
      confirmDeleteServer = false;
    }
  }
</script>

{#if reading}
  {#await import('./Reader.svelte')}
    <p class="m-8" role="status">{t('library.openingReader')}</p>
  {:then { default: Reader }}
    <Reader
      bookUrl={reading.url}
      bookId={reading.book.id}
      title={reading.book.title}
      defaultMode={mode}
      initialCfi={reading.cfi}
      initialXPath={reading.xpath}
      initialPercentage={reading.percentage}
      onBack={() => void closeReader()}
      onRelocated={handleRelocated}
      onSyncLatest={offline || reading.book.remoteAvailable === false
        ? undefined
        : (manual) => syncLatestForReader(reading!.book, manual)}
      onRetryDownload={offline || reading.book.remoteAvailable === false
        ? undefined
        : retryReaderDownload}
      onMountChange={onReaderOpenChange}
      registerBackHandler={registerReaderBackHandler}
    />
  {:catch}
    <div class="m-8 grid justify-items-start gap-3">
      <p role="alert">{t('library.readerLoadError')}</p>
      <button class="btn preset-tonal-surface" type="button" onclick={() => void closeReader()}>
        {t('library.backToLibrary')}
      </button>
    </div>
  {/await}
{:else}
  <main
    bind:this={libraryMain}
    class="mx-auto min-h-full max-w-6xl px-4 pb-16 pt-[max(1.5rem,env(safe-area-inset-top))] sm:px-6"
    inert={Boolean(actionMenuBook || conflict || settingsVisible)}
  >
    <a
      href="#library-results"
      class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:p-3 preset-filled-surface-50-950"
    >
      {t('library.skipToBooks')}
    </a>
    <p class="sr-only" role="status">
      {offlineMessage || message || (refreshing ? t('library.refreshing') : '')}
      {#if !loading && !refreshing}
        {t('library.booksCountSentence', {
          visible: visibleBooks.length,
          total: displayableBooks.length,
        })}
      {/if}
    </p>
    <header class="flex items-center justify-between gap-4">
      <div class="flex min-w-0 items-center gap-3">
        <TurnleafLogo size={36} wordmark={false} />
        <div class="min-w-0 leading-tight">
          <h1 class="truncate font-serif text-3xl text-primary-950-50">Turnleaf</h1>
        </div>
      </div>
      <div class="card preset-tonal-surface flex shrink-0 gap-1 p-1">
        <button
          class="btn btn-sm preset-tonal-surface h-11 w-11 !p-0"
          type="button"
          onclick={openSettings}
          aria-label={t('library.openSettingsAriaLabel')}
          title={t('library.settingsTitle')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path
              fill="currentColor"
              d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.63l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.4 7.4 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.43h-3.84a.5.5 0 0 0-.5.43l-.36 2.54c-.57.23-1.11.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.77 8.85a.5.5 0 0 0 .12.63l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94L2.89 14.52a.5.5 0 0 0-.12.63l1.92 3.32c.12.21.37.3.6.22l2.39-.96c.51.4 1.06.72 1.63.94l.36 2.54c.04.24.25.43.5.43h3.84c.25 0 .46-.19.5-.43l.36-2.54c.57-.23 1.11-.54 1.63-.94l2.39.96c.23.08.48-.01.6-.22l1.92-3.32a.5.5 0 0 0-.12-.63l-2.03-1.58ZM12 15.2a3.2 3.2 0 1 1 0-6.4 3.2 3.2 0 0 1 0 6.4Z"
            />
          </svg>
        </button>
        <button
          class="btn btn-sm preset-tonal-surface h-11 w-11 !p-0"
          type="button"
          onclick={refresh}
          disabled={refreshing || offline}
          aria-label={t('library.refreshLibraryAriaLabel')}
          title={t('library.refreshTitle')}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            class="h-5 w-5"
            class:animate-spin={refreshing}
          >
            <path
              fill="currentColor"
              d="M17.65 6.35A7.95 7.95 0 0 0 12 4c-4.41 0-8 3.59-8 8H2l3.89 3.89.07.14L10 12H7a5 5 0 1 1 1.46 3.54l-1.42 1.42A7 7 0 1 0 17.65 6.35Z"
            />
          </svg>
        </button>
      </div>
    </header>

    {#if continueBook}
      {@const continueSeries = distinctBookSeries(continueBook)}
      <button
        class="card preset-tonal-surface mt-6 flex w-full cursor-pointer flex-wrap items-center gap-4 p-3 text-left sm:gap-5 sm:p-4"
        type="button"
        data-continue-reading
        aria-disabled={!continueBook.downloadPath &&
        (offline || continueBook.remoteAvailable === false)
          ? 'true'
          : undefined}
        onclick={() => void open(continueBook!)}
        transition:fade
      >
        {#if covers.get(continueBook.seriesId)}
          <img
            class="h-24 w-16 shrink-0 rounded-lg object-cover shadow-md sm:h-28 sm:w-20"
            src={covers.get(continueBook.seriesId)}
            loading="lazy"
            decoding="async"
            alt=""
          />
        {:else}
          <div
            class="h-24 w-16 shrink-0 rounded-lg shadow-md preset-filled-surface-200-800 sm:h-28 sm:w-20"
            aria-hidden="true"
          ></div>
        {/if}
        <div class="min-w-[min(100%,10rem)] flex-1">
          <p class="text-xs uppercase tracking-wider text-surface-700-300">
            {t('library.continueReading')}
          </p>
          <h2
            class="mt-0.5 line-clamp-2 break-words font-serif text-xl leading-tight text-surface-950-50"
          >
            {continueBook.title}
          </h2>
          <p class="mt-0.5 truncate text-sm text-surface-700-300">
            {continueBook.author ?? t('library.unknownAuthor')}
          </p>
          {#if continueSeries}
            <p class="mt-0.5 truncate text-xs text-surface-700-300">{continueSeries}</p>
          {/if}
          <div class="mt-2 flex items-center gap-2">
            <div class="progress-track h-2 flex-1 overflow-hidden rounded-full" aria-hidden="true">
              <div class="progress-fill h-full" style:width={`${progressOf(continueBook)}%`}></div>
            </div>
            <span class="text-xs tabular-nums text-surface-700-300">
              {Math.round(progressOf(continueBook))}%
              <span class="sr-only">
                {continueBook.remoteAvailable === false
                  ? t('library.completeRemovedFromServer')
                  : t('library.complete')}
              </span>
            </span>
          </div>
        </div>
      </button>
    {/if}

    <div class="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
      <div class="relative min-w-[min(100%,14rem)] flex-1">
        <label class="sr-only" for="library-search">{t('library.searchLabel')}</label>
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          class="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-surface-700-300"
        >
          <path
            fill="currentColor"
            d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14Z"
          />
        </svg>
        <input
          id="library-search"
          class="input preset-tonal-surface min-h-11 pl-10 pr-14 text-sm"
          type="search"
          placeholder={t('library.searchPlaceholder')}
          bind:value={query}
        />
        {#if query}
          <button
            type="button"
            class="btn btn-sm absolute right-1 top-1/2 min-h-11 min-w-11 -translate-y-1/2 p-0 preset-filled-surface-200-800"
            onclick={() => (query = '')}
            aria-label={t('library.clearSearch')}
            title={t('library.clearSearch')}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
              <path
                fill="currentColor"
                d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
              />
            </svg>
          </button>
        {/if}
      </div>
      <div
        class="flex flex-wrap items-stretch gap-1.5"
        role="group"
        aria-label={t('library.filtersAriaLabel')}
      >
        <button
          class="btn btn-sm btn-multiline min-h-11 flex-1 basis-auto px-3 py-1.5 !text-xs sm:flex-initial sm:!text-sm {downloadedOnly
            ? 'preset-filled-primary-700-300'
            : 'preset-filled-tertiary-100-900'}"
          type="button"
          data-pressed-indicator
          aria-pressed={downloadedOnly}
          onclick={toggleDownloadedOnly}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
            {#if downloadedOnly}
              <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
            {:else}
              <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
            {/if}
          </svg>
          <span class="sm:hidden">{t('library.downloadedShort')}</span>
          <span class="hidden sm:inline">{t('library.downloadedOnly')}</span>
        </button>
        <button
          class="btn btn-sm btn-multiline min-h-11 flex-1 basis-auto px-3 py-1.5 !text-xs sm:flex-initial sm:!text-sm {hideCompleted
            ? 'preset-filled-primary-700-300'
            : 'preset-filled-tertiary-100-900'}"
          type="button"
          data-pressed-indicator
          aria-pressed={hideCompleted}
          onclick={toggleHideCompleted}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
            {#if hideCompleted}
              <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
            {:else}
              <path
                fill="currentColor"
                d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"
              />
            {/if}
          </svg>
          <span class="sm:hidden">{t('library.hideDoneShort')}</span>
          <span class="hidden sm:inline">{t('library.hideCompleted')}</span>
        </button>
        <button
          class="btn btn-sm min-h-11 min-w-11 shrink-0 !p-0 {filtersVisible || advancedFiltersActive
            ? 'preset-filled-primary-700-300'
            : 'preset-filled-tertiary-100-900'}"
          type="button"
          aria-expanded={filtersVisible}
          aria-controls="library-filter-panel"
          aria-label={filtersVisible ? t('library.hideFilters') : t('library.showFilters')}
          title={t('library.moreFiltersTooltip')}
          onclick={() => (filtersVisible = !filtersVisible)}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path fill="currentColor" d="M3 5h18v2H3V5zm3 6h12v2H6v-2zm3 6h6v2H9v-2z" />
          </svg>
        </button>
        {#if libraryFiltersActive}
          <button
            class="btn btn-sm min-h-11 min-w-11 shrink-0 !p-0 preset-tonal-surface"
            type="button"
            onclick={clearFilters}
            aria-label={t('library.clearFiltersAriaLabel')}
            title={t('library.clearFiltersTooltip')}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
              <path
                fill="currentColor"
                d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
              />
            </svg>
          </button>
        {/if}
      </div>
    </div>
    {#if filtersVisible}
      <div
        id="library-filter-panel"
        class="preset-tonal-surface mt-3 rounded-xl p-4"
        role="region"
        aria-labelledby="library-filter-panel-title"
        transition:fly={{ y: -8, duration: 160 }}
      >
        <div class="flex items-center justify-between gap-3">
          <h2 id="library-filter-panel-title" class="text-sm font-medium">
            {t('library.moreFiltersTitle')}
          </h2>
          {#if advancedFiltersActive}
            <span class="text-xs text-surface-700-300">{t('library.filtersActive')}</span>
          {/if}
        </div>
        <div class="mt-3 grid gap-3 sm:grid-cols-3">
          <label class="label">
            <span class="label-text">{t('library.sortOrder')}</span>
            <select
              class="select preset-tonal-surface"
              value={sortOrder}
              onchange={handleSortChange}
            >
              <option value="title">{t('library.sortTitle')}</option>
              <option value="author">{t('library.sortAuthor')}</option>
              <option value="recent">{t('library.sortRecent')}</option>
            </select>
          </label>
          <label class="label">
            <span class="label-text">{t('library.author')}</span>
            <select
              class="select preset-tonal-surface"
              value={authorFilter}
              onchange={handleAuthorChange}
            >
              <option value="">{t('library.allAuthors')}</option>
              {#each authors as author (author)}
                <option value={author}>{author}</option>
              {/each}
            </select>
          </label>
          <label class="label">
            <span class="label-text">{t('library.series')}</span>
            <select
              class="select preset-tonal-surface"
              value={seriesFilter}
              onchange={handleSeriesChange}
            >
              <option value="">{t('library.allSeries')}</option>
              {#each seriesNames as series (series)}
                <option value={series}>{series}</option>
              {/each}
            </select>
          </label>
        </div>
      </div>
    {/if}

    {#if !loading && displayableBooks.length > 0}
      <div
        class="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-surface-700-300"
      >
        <p>
          {t('library.booksCount', {
            visible: visibleBooks.length,
            total: displayableBooks.length,
          })}
        </p>
        <div
          class="flex flex-wrap items-center gap-1"
          role="group"
          aria-label={t('library.viewAriaLabel')}
        >
          <button
            class="btn btn-sm btn-multiline min-h-11 {viewMode === 'grid'
              ? 'preset-filled-primary-700-300'
              : 'preset-tonal-surface'}"
            type="button"
            aria-pressed={viewMode === 'grid'}
            onclick={() => handleViewModeChange('grid')}
          >
            {t('library.viewGrid')}
          </button>
          <button
            class="btn btn-sm btn-multiline min-h-11 {viewMode === 'list'
              ? 'preset-filled-primary-700-300'
              : 'preset-tonal-surface'}"
            type="button"
            aria-pressed={viewMode === 'list'}
            onclick={() => handleViewModeChange('list')}
          >
            {t('library.viewList')}
          </button>
        </div>
      </div>
    {/if}

    {#if offlineMessage}
      <div class="alert preset-tonal-warning mt-5" transition:fade>
        {offlineMessage}
      </div>
    {/if}
    {#if resolvingOpenProgress && !downloadActive}
      <div class="alert preset-tonal-surface mt-4 flex flex-wrap items-center gap-3">
        <p role="status">{t('library.openingDownloadedBook')}</p>
        {#if openProgressProbe}
          <button
            type="button"
            class="btn preset-tonal-primary"
            onclick={() => openProgressProbe?.abort()}
          >
            {t('library.openOffline')}
          </button>
        {/if}
      </div>
    {/if}
    {#snippet downloadProgressBar(book: BookRecord | undefined, trackClass: string)}
      <div
        class="progress-track {trackClass}"
        role="progressbar"
        aria-label={book ? downloadProgressLabel(book) : t('library.downloadProgressFallback')}
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={downloadPercent ?? undefined}
        aria-valuetext={downloadProgressValueText(downloadPercent)}
      >
        <div
          class="progress-fill h-full"
          class:animate-pulse={downloadPercent === null}
          style:width={`${downloadPercent ?? 35}%`}
        ></div>
      </div>
    {/snippet}

    {#snippet coverBadges(book: BookRecord, badgeClass: string)}
      {#if book.remoteAvailable === false || (book.downloadPath && book.downloadOutdated)}
        <span class="badge-icon preset-filled-warning-500 {badgeClass}">
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
            <path
              fill="currentColor"
              d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
            />
          </svg>
          <span class="sr-only">
            {book.remoteAvailable === false
              ? t('library.removedFromServer')
              : t('library.updateAvailable')}
          </span>
        </span>
      {:else if book.downloadPath}
        <span aria-hidden="true" class="badge-icon preset-filled-primary-600-400 {badgeClass}">
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
            <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
          </svg>
        </span>
      {/if}
    {/snippet}

    {#snippet readingProgressBar(book: BookRecord, trackClass: string)}
      {@const progress = progressOf(book)}
      {#if progress > 0}
        {@const roundedProgress = Math.round(progress)}
        <div
          class="progress-track {trackClass}"
          role="progressbar"
          aria-label={t('library.readingProgressFor', { title: book.title })}
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={roundedProgress}
          aria-valuetext={t('library.percentComplete', { percent: roundedProgress })}
        >
          <div class="progress-fill h-full" style:width={`${progress}%`}></div>
        </div>
      {/if}
    {/snippet}

    {#snippet cardButtons(book: BookRecord, bookIndex: number, includeProgressInLabel: boolean)}
      {@const openLabel = openBookLabel(book, {
        includeProgress: includeProgressInLabel,
        downloadingBookId,
        downloadPercent,
        offline,
        cancelActiveDownload: true,
      })}
      <button
        class="absolute inset-0 z-0 rounded-lg text-left"
        type="button"
        data-book-open
        onclick={() => void open(book)}
        onkeydown={(event) => void continueTabbing(event, bookIndex, 'open')}
        aria-label={openLabel}
        disabled={!book.downloadPath &&
          downloadingBookId !== book.id &&
          (offline || book.remoteAvailable === false)}
      >
        <span class="sr-only">{openLabel}</span>
      </button>
      <button
        class="btn btn-sm preset-tonal-tertiary absolute right-3 top-3 z-10 h-11 w-11 !p-0 shadow-md"
        type="button"
        data-book-actions
        onclick={() => openMenu(book)}
        onkeydown={(event) => void continueTabbing(event, bookIndex, 'actions')}
        aria-label={bookActionsLabel(book, { downloadingBookId, downloadPercent, offline })}
        title={t('library.moreActions')}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
          <path
            fill="currentColor"
            d="M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"
          />
        </svg>
      </button>
    {/snippet}

    {#if message}
      <div
        class="alert preset-tonal-surface mt-4 flex flex-wrap items-center justify-between gap-3"
        role="status"
        transition:fade
      >
        <p class="min-w-0 flex-1">{message}</p>
      </div>
    {/if}
    {#if syncStatus.pendingCount > 0}
      <div
        class="alert preset-tonal-warning mt-4 flex flex-wrap items-center justify-between gap-3"
        role="status"
      >
        <div class="min-w-0">
          <p>
            {syncStatus.failedCount > 0
              ? t(
                  syncStatus.failedCount === 1
                    ? 'library.syncFailedOne'
                    : 'library.syncFailedOther',
                  {
                    count: syncStatus.failedCount,
                  },
                )
              : t(
                  syncStatus.pendingCount === 1
                    ? 'library.syncPendingOne'
                    : 'library.syncPendingOther',
                  { count: syncStatus.pendingCount },
                )}
          </p>
          {#if syncStatus.lastError}
            <p class="mt-1 truncate text-xs">
              {t('library.lastError', { error: syncStatus.lastError })}
            </p>
          {/if}
        </div>
        <button
          class="btn btn-sm btn-multiline preset-tonal-warning min-h-11 shrink-0"
          type="button"
          onclick={() => void syncProgress()}
          disabled={syncing || offline}
        >
          {syncing ? t('library.retrying') : t('library.retrySync')}
        </button>
      </div>
    {/if}

    {#if loading}
      <div
        id="library-results"
        tabindex="-1"
        class="mt-20 flex flex-col items-center gap-4 text-surface-700-300"
        transition:fade
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          class="h-8 w-8 animate-spin text-primary-500-700"
        >
          <path fill="currentColor" d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z" />
        </svg>
        <p class="text-sm">{t('library.openingSavedLibrary')}</p>
      </div>
    {:else if displayableBooks.length === 0}
      <div
        id="library-results"
        tabindex="-1"
        class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
        transition:fade
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-12 w-12 text-surface-400-600">
          <path
            fill="currentColor"
            d="M18 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-6 16a4 4 0 1 1 0-8 4 4 0 0 1 0 8z"
          />
        </svg>
        <p>{t('library.noEpubBooks')}</p>
        <button
          class="btn preset-tonal-surface mt-2 h-11"
          type="button"
          onclick={() => void refresh()}
          disabled={refreshing || offline}
        >
          {refreshing ? t('library.refreshingButton') : t('library.refreshLibraryButton')}
        </button>
      </div>
    {:else if visibleBooks.length === 0}
      <div
        id="library-results"
        tabindex="-1"
        class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
        transition:fade
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-12 w-12 text-surface-400-600">
          <path
            fill="currentColor"
            d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14Z"
          />
        </svg>
        <p>{t('library.noBooksMatch')}</p>
        {#if libraryFiltersActive}
          <button class="btn preset-tonal-surface mt-2 h-11" type="button" onclick={clearFilters}>
            {t('library.clearSearchAndFilters')}
          </button>
        {/if}
      </div>
    {:else}
      <section
        id="library-results"
        bind:this={virtualGrid}
        class="relative mt-8"
        style={`height: ${resultsContainerHeight(virtualWindow.totalHeight, viewMode)}px; contain: layout style;`}
        tabindex="-1"
        aria-label={t('library.booksSectionAriaLabel')}
        onfocusin={handleResultsFocusIn}
        onfocusout={handleResultsFocusOut}
      >
        {#each renderedRows as rowIndex (rowIndex)}
          {@const rowStart = rowIndex * gridColumns}
          {@const rowEnd = Math.min(visibleBooks.length, rowStart + gridColumns)}
          <div
            class="absolute inset-x-0 grid items-start gap-x-4"
            style={`height: ${rowHeight}px; top: ${rowIndex * rowHeight}px; grid-template-columns: repeat(${gridColumns}, minmax(0, 1fr)); contain: size layout style;`}
          >
            {#each visibleBooks.slice(rowStart, rowEnd) as book, bookOffset (book.id)}
              {@const bookIndex = rowStart + bookOffset}
              {@const bookSeries = distinctBookSeries(book)}
              <article
                use:observeBookCard
                class="relative min-w-0 text-left"
                data-book-id={book.id}
                data-book-index={bookIndex}
                oncontextmenu={(event) => {
                  event.preventDefault();
                  openMenu(book);
                }}
              >
                {#if viewMode === 'list'}
                  <div class="library-list-card group relative">
                    <div
                      class="library-list-card-inner preset-tonal-surface relative flex min-h-24 items-center gap-4 rounded-lg p-3 pr-16 text-left shadow-md transition-shadow duration-300 group-hover:shadow-xl"
                    >
                      <div class="relative h-20 w-14 shrink-0 overflow-hidden rounded-md">
                        {#if covers.get(book.seriesId)}
                          <img
                            class="h-full w-full object-cover"
                            src={covers.get(book.seriesId)}
                            loading="lazy"
                            decoding="async"
                            alt=""
                          />
                        {/if}
                        {@render coverBadges(book, 'absolute left-1 top-1 h-6 w-6 p-0')}
                      </div>
                      <div class="library-list-card-body min-w-0 flex-1">
                        <h2
                          class="line-clamp-2 break-words font-serif text-base leading-snug text-surface-950-50"
                        >
                          {book.title}
                        </h2>
                        <p class="mt-1 truncate text-sm text-surface-700-300">
                          {book.author ?? t('library.unknownAuthor')}
                        </p>
                        {#if bookSeries}
                          <p class="mt-1 truncate text-xs text-surface-700-300">{bookSeries}</p>
                        {/if}
                        {#if book.remoteAvailable === false}
                          <p class="mt-1 truncate text-xs text-warning-700-300">
                            {book.downloadPath
                              ? t('library.unavailableSavedOffline')
                              : t('library.unavailableNotesSaved')}
                          </p>
                        {:else if book.downloadPath && book.downloadOutdated}
                          <p class="mt-1 truncate text-xs text-warning-700-300">
                            {t('library.updateAvailable')}
                          </p>
                        {/if}
                        {#if downloadingBookId === book.id}
                          <div class="mt-2 flex items-center gap-2">
                            {@render downloadProgressBar(
                              book,
                              'h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-300-700',
                            )}
                            <span
                              class="shrink-0 text-xs font-semibold tabular-nums text-surface-700-300"
                              aria-hidden="true"
                            >
                              {downloadPercent === null ? '…' : `${downloadPercent}%`}
                            </span>
                          </div>
                        {/if}
                        {@render readingProgressBar(
                          book,
                          'mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700',
                        )}
                      </div>
                    </div>
                    {@render cardButtons(book, bookIndex, false)}
                  </div>
                {:else}
                  <div class="group relative">
                    <div
                      class="preset-tonal-surface relative aspect-[2/3] overflow-hidden rounded-lg shadow-md transition-shadow duration-300 group-hover:shadow-xl"
                    >
                      {#if covers.get(book.seriesId)}
                        <img
                          class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
                          src={covers.get(book.seriesId)}
                          loading="lazy"
                          decoding="async"
                          alt=""
                        />
                      {/if}
                      {@render coverBadges(book, 'absolute left-2 top-2 h-7 w-7 p-0 shadow-md')}
                      {#if downloadingBookId === book.id}
                        <span
                          class="pointer-events-none absolute bottom-[8px] left-[6px] z-10 inline-flex max-w-[calc(100%-12px)] items-center gap-[4px] whitespace-nowrap rounded-full px-[7px] py-[2px] text-xs font-semibold leading-tight tabular-nums shadow-md preset-filled-primary-700-300"
                          role="progressbar"
                          aria-label={downloadProgressLabel(book)}
                          aria-valuemin="0"
                          aria-valuemax="100"
                          aria-valuenow={downloadPercent ?? undefined}
                          aria-valuetext={downloadProgressValueText(downloadPercent)}
                        >
                          <svg
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            class="h-[13px] w-[13px] shrink-0 animate-spin"
                          >
                            <path
                              fill="currentColor"
                              d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
                            />
                          </svg>
                          <span class="truncate" aria-hidden="true">
                            {downloadPercent === null ? '…' : `${downloadPercent}%`}
                          </span>
                        </span>
                      {/if}
                      {@render readingProgressBar(
                        book,
                        'pointer-events-none absolute inset-x-0 bottom-0 z-10 h-2',
                      )}
                    </div>
                    {@render cardButtons(book, bookIndex, true)}
                    <div class="mt-3">
                      <h2
                        class="line-clamp-2 font-serif text-base leading-snug text-surface-950-50"
                      >
                        {book.title}
                      </h2>
                      <p class="mt-1 truncate text-sm text-surface-700-300">
                        {book.author ?? t('library.unknownAuthor')}
                      </p>
                      {#if bookSeries}
                        <p class="mt-1 truncate text-xs text-surface-700-300">{bookSeries}</p>
                      {/if}
                      {#if book.remoteAvailable === false}
                        <p class="mt-1 truncate text-xs text-warning-700-300">
                          {book.downloadPath
                            ? t('library.unavailableSavedOffline')
                            : t('library.unavailableNotesSaved')}
                        </p>
                      {:else if book.downloadPath && book.downloadOutdated}
                        <p class="mt-1 truncate text-xs text-warning-700-300">
                          {t('library.updateAvailable')}
                        </p>
                      {/if}
                    </div>
                  </div>
                {/if}
              </article>
            {/each}
          </div>
        {/each}
      </section>
    {/if}

    {#if downloadTrayVisible}
      <div
        bind:this={downloadTrayElement}
        data-download-tray
        class="sticky bottom-[max(12px,env(safe-area-inset-bottom))] z-30 mt-4 max-h-[48dvh] overflow-y-auto rounded-xl border border-[var(--control-border)] preset-filled-surface-50-950 p-2.5 shadow-2xl sm:p-3"
        role={downloadFailureBook ? 'alert' : 'status'}
        aria-live={downloadFailureBook ? 'assertive' : 'polite'}
      >
        <div class="flex flex-wrap items-center justify-between gap-2.5">
          <div class="min-w-0 flex-1 basis-40">
            <p
              class="{downloadingBookId
                ? 'line-clamp-2'
                : ''} break-words text-sm font-medium leading-snug text-surface-950-50"
            >
              {#if downloadingBookId}
                {t('library.msg.downloadingBook', {
                  title: activeDownloadBook?.title ?? '',
                })}
              {:else}
                {downloadNotice}
              {/if}
            </p>
            {#if downloadingBookId}
              <div class="mt-2 flex items-center gap-2">
                {@render downloadProgressBar(
                  activeDownloadBook ?? undefined,
                  'h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-300-700',
                )}
                <span
                  class="min-w-9 shrink-0 text-right text-xs font-semibold tabular-nums text-surface-950-50"
                >
                  {downloadPercent === null ? '…' : `${downloadPercent}%`}
                </span>
              </div>
            {/if}
          </div>
          <div class="flex shrink-0 flex-wrap items-center gap-2">
            <button
              bind:this={downloadTrayActionButton}
              data-download-tray-action
              class="btn btn-sm btn-multiline min-h-[44px] !min-w-[44px] shrink-0 {downloadingBookId
                ? 'preset-tonal-error'
                : 'preset-filled-primary-700-300'}"
              type="button"
              aria-label={downloadingBookId && activeDownloadBook
                ? t('library.cancelDownloadAriaLabel', { title: activeDownloadBook.title })
                : undefined}
              disabled={!downloadingBookId &&
                (failedDownloadCleanupPath
                  ? cleanupInProgress
                  : downloadNeedsRefresh
                    ? refreshing || offline
                    : Boolean(
                        offline ||
                        cleanupInProgress ||
                        deletingServer ||
                        downloadProbeBookIds.length > 0 ||
                        (downloadFailureBook && downloadFailureBook.remoteAvailable === false),
                      ))}
              onclick={() => {
                if (downloadingBookId) {
                  cancelActiveDownload('user', true);
                } else if (failedDownloadCleanupPath) {
                  if (!cleanupInProgress) void retryDownloadCleanup();
                } else if (downloadNeedsRefresh) {
                  if (!refreshing) void refresh();
                } else if (downloadFailureBook) {
                  void download(downloadFailureBook);
                }
              }}
            >
              {#if downloadingBookId}
                {t('common.cancel')}
              {:else if failedDownloadCleanupPath}
                {cleanupInProgress ? t('library.cleaningUp') : t('library.retryCleanup')}
              {:else if downloadNeedsRefresh}
                {refreshing ? t('library.refreshingButton') : t('library.refreshLibraryButton')}
              {:else}
                {t('library.retryDownload')}
              {/if}
            </button>
            {#if downloadFailureBook && !failedDownloadCleanupPath && !cleanupInProgress}
              <button
                data-download-tray-dismiss
                class="btn btn-sm btn-multiline preset-tonal-surface min-h-[44px] !min-w-[44px] shrink-0"
                type="button"
                aria-label={t('library.dismissDownloadNoticeAriaLabel')}
                onclick={dismissDownloadNotice}
              >
                {t('common.dismiss')}
              </button>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  </main>
{/if}

<ModalDialog
  open={Boolean(actionMenuBook)}
  labelledBy="book-actions-title"
  describedBy={actionMenuBook?.remoteAvailable === false
    ? 'book-actions-removed-warning'
    : undefined}
  maxWidthClass="max-w-md"
  panelClass="p-4"
  backdropClass="z-40 bg-black/45"
  onClose={closeMenu}
  onAfterClose={ensureLibraryFocusAfterMenuClose}
>
  {#if actionMenuBook}
    {@const actionMenuSeries = distinctBookSeries(actionMenuBook)}
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0 flex-1">
        <p class="text-xs uppercase tracking-wider text-surface-700-300">
          {t('bookActions.eyebrow')}
        </p>
        <h2
          id="book-actions-title"
          class="mt-1 line-clamp-2 break-words font-serif text-2xl text-surface-950-50"
        >
          {actionMenuBook.title}
        </h2>
        <p class="truncate text-sm text-surface-700-300">
          {actionMenuBook.author ?? t('library.unknownAuthor')}
        </p>
        {#if actionMenuSeries}
          <p class="mt-0.5 truncate text-xs text-surface-700-300">{actionMenuSeries}</p>
        {/if}
      </div>
      <button
        class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 !p-0"
        type="button"
        onclick={closeMenu}
        aria-label={t('bookActions.closeAriaLabel')}
        title={t('common.close')}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
          <path
            fill="currentColor"
            d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
          />
        </svg>
      </button>
    </div>

    {#if actionMenuBook.remoteAvailable === false}
      <div
        id="book-actions-removed-warning"
        class="mt-4 flex items-start gap-2.5 rounded-xl preset-tonal-warning p-3 text-sm"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="mt-0.5 h-5 w-5 shrink-0">
          <path
            fill="currentColor"
            d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
          />
        </svg>
        <p class="min-w-0 break-words">
          {actionMenuBook.downloadPath
            ? t('bookActions.removedWarning')
            : t('bookActions.removedNotesWarning')}
        </p>
      </div>
    {:else if actionMenuBook.downloadPath && actionMenuBook.downloadOutdated}
      <p class="mt-3 rounded-md p-2.5 text-xs preset-tonal-warning">
        {t('bookActions.outdatedWarning')}
      </p>
    {/if}

    <div class="mt-4 grid gap-2">
      <button
        class="btn btn-multiline min-h-11 preset-filled-primary-700-300 justify-start text-left"
        type="button"
        disabled={!actionMenuBook.downloadPath &&
          (downloadActive || offline || actionMenuBook.remoteAvailable === false)}
        onclick={() => {
          const book = actionMenuBook;
          closeMenu();
          if (book) void open(book);
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
          <path fill="currentColor" d="M8 5v14l11-7z" />
        </svg>
        <span>
          {actionMenuBook.downloadPath
            ? t('bookActions.openBook')
            : t('bookActions.downloadAndOpen')}
        </span>
      </button>
      {#if actionMenuBook.downloadPath && actionMenuBook.downloadOutdated && actionMenuBook.remoteAvailable !== false}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-warning justify-start text-left"
          type="button"
          disabled={downloadActive || resolvingOpenProgress || offline}
          onclick={() => {
            const book = actionMenuBook;
            closeMenu();
            if (book) void download(book);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
          </svg>
          <span>{t('bookActions.updateDownload')}</span>
        </button>
      {/if}
      {#if !actionMenuBook.downloadPath}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-surface justify-start text-left"
          type="button"
          disabled={downloadActive ||
            resolvingOpenProgress ||
            offline ||
            actionMenuBook.remoteAvailable === false}
          onclick={() => {
            const book = actionMenuBook;
            closeMenu();
            if (book) void download(book);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
          </svg>
          <span>{t('bookActions.downloadForOffline')}</span>
        </button>
      {/if}
      <button
        class="btn btn-multiline min-h-11 preset-tonal-primary justify-start text-left"
        type="button"
        disabled={offline ||
          actionMenuBook.remoteAvailable === false ||
          (!actionMenuBook.downloadPath && downloadActive)}
        onclick={() => {
          const book = actionMenuBook;
          closeMenu();
          if (book) void syncFurthest(book);
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
          <path fill="currentColor" d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z" />
        </svg>
        <span>{t('bookActions.syncFurthestRead')}</span>
      </button>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-tertiary justify-start text-left"
        type="button"
        onclick={() => {
          const book = actionMenuBook;
          closeMenu();
          if (book) void markDone(book);
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
          <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19l12-12-1.41-1.41z" />
        </svg>
        <span>{t('bookActions.markAsRead')}</span>
      </button>
      {#if actionMenuBook.downloadPath}
        <button
          class="btn btn-multiline min-h-11 preset-outlined-error-500 justify-start text-left"
          type="button"
          aria-describedby={actionMenuBook.remoteAvailable === false
            ? 'book-actions-removed-warning'
            : undefined}
          onclick={() => {
            const book = actionMenuBook;
            closeMenu();
            if (book) void remove(book);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path
              fill="currentColor"
              d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
            />
          </svg>
          <span>{t('bookActions.removeDownload')}</span>
        </button>
      {/if}
    </div>
  {/if}
</ModalDialog>

<ModalDialog
  open={Boolean(conflict)}
  labelledBy="sync-conflict-title"
  maxWidthClass="max-w-sm"
  panelClass="p-4 sm:p-6"
  backdropClass="z-40 bg-black/55"
  onClose={closeConflict}
>
  {#if conflict}
    <h2 id="sync-conflict-title" class="break-words font-serif text-2xl">
      {t('conflict.title')}
    </h2>
    <p class="mt-3 break-words text-surface-600-400">
      {t('conflict.descriptionPrefix')}<strong class="break-words">{conflict.book.title}</strong>{t(
        'conflict.descriptionSuffix',
      )}
    </p>
    <dl class="mt-4 grid gap-2 text-sm">
      <div>
        <dt class="font-medium">{t('conflict.thisDevice')}</dt>
        <dd class="break-words">
          {Math.round(conflict.local.percentage * 100)}% ·
          {new Date(conflict.local.localUpdatedAt).toLocaleString()}
        </dd>
      </div>
      <div>
        <dt class="font-medium">{t('conflict.kavita')}</dt>
        <dd class="break-words">
          {#if conflict.book.pages > 0}
            {t('conflict.pageOf', { page: conflict.remote.pageNum, total: conflict.book.pages })}
          {:else}
            {t('conflict.page', { page: conflict.remote.pageNum })}
          {/if}
          {#if conflictRemoteUpdatedAt}
            · {new Date(conflictRemoteUpdatedAt).toLocaleString()}
          {/if}
        </dd>
      </div>
    </dl>
    <div class="mt-6 grid gap-3">
      {#if conflictError}
        <p class="break-words text-sm text-error-700-300" role="alert">{conflictError}</p>
      {/if}
      <button
        class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
        type="button"
        disabled={acceptingRemoteProgress}
        onclick={() => {
          reading = buildLocalReading(conflict!.book, conflict!.url, conflict!.local);
          closeConflict();
          void syncProgress(false);
        }}
      >
        {t('conflict.continueLocal')}
      </button>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-primary"
        type="button"
        disabled={acceptingRemoteProgress}
        onclick={() => void continueFromKavita()}
      >
        {acceptingRemoteProgress ? t('conflict.savingChoice') : t('conflict.continueKavita')}
      </button>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-surface"
        type="button"
        onclick={closeConflict}
      >
        {t('common.cancel')}
      </button>
    </div>
  {/if}
</ModalDialog>

{#if settingsVisible}
  <DialogShell
    bind:dialogElement={settingsDialog}
    labelledBy="library-settings-title"
    onClose={closeSettings}
  >
    {#snippet header()}
      <div class="flex items-center justify-between gap-3">
        <h2 id="library-settings-title" class="min-w-0 break-words font-serif text-2xl sm:text-3xl">
          {t('settings.title')}
        </h2>
        <button
          class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 p-0"
          type="button"
          onclick={closeSettings}
          aria-label={t('settings.closeAriaLabel')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path
              fill="currentColor"
              d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
            />
          </svg>
        </button>
      </div>
    {/snippet}

    <section class="mt-3" aria-labelledby="library-settings-appearance-title">
      <h3 id="library-settings-appearance-title" class="text-lg font-medium">
        {t('settings.appearanceTitle')}
      </h3>
      <p class="mt-1 text-sm text-surface-700-300">
        {t('settings.appearanceDescription')}
      </p>
      <div class="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,6.5rem),1fr))] gap-2">
        <button
          class="btn btn-multiline min-h-11 {pendingMode === 'light'
            ? 'preset-filled-primary-700-300'
            : 'preset-tonal-surface'}"
          type="button"
          aria-pressed={pendingMode === 'light'}
          onclick={() => void updateMode('light')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path
              fill="currentColor"
              d="M6.76 4.84l-1.8-1.79-1.41 1.41 1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91l-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7l1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91l1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z"
            />
          </svg>
          {t('common.light')}
        </button>
        <button
          class="btn btn-multiline min-h-11 {pendingMode === 'dark'
            ? 'preset-filled-primary-700-300'
            : 'preset-tonal-surface'}"
          type="button"
          aria-pressed={pendingMode === 'dark'}
          onclick={() => void updateMode('dark')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path
              fill="currentColor"
              d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.39 5.39 0 0 1-4.4 2.26 5.4 5.4 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z"
            />
          </svg>
          {t('common.dark')}
        </button>
      </div>

      <p class="mt-6 text-xs uppercase tracking-wider text-surface-700-300">
        {t('settings.themePalette')}
      </p>
      <div class="mt-3 flex flex-wrap gap-2" role="group" aria-label={t('settings.themePalette')}>
        {#each skeletonThemes as option (option)}
          {@const swatch = themeSwatches[option]}
          <button
            class="relative inline-flex h-11 w-11 items-center justify-center overflow-hidden rounded-md border border-[var(--control-border)] {pendingTheme ===
            option
              ? 'preset-filled-primary-700-300'
              : 'preset-tonal-surface'}"
            type="button"
            data-pressed-indicator
            aria-pressed={pendingTheme === option}
            aria-label={t('settings.useThemeAriaLabel', { theme: option })}
            title={option}
            onclick={() => void updateTheme(option)}
          >
            <span class="flex h-full w-full">
              <span class="h-full flex-1" style:background-color={swatch.primary}></span>
              <span class="h-full flex-1" style:background-color={swatch.secondary}></span>
              <span class="h-full flex-1" style:background-color={swatch.tertiary}></span>
            </span>
            {#if pendingTheme === option}
              <span
                class="pointer-events-none absolute inset-0 grid place-items-center rounded-md bg-black/25 ring-2 ring-inset ring-black/85"
                aria-hidden="true"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  class="h-6 w-6 rounded-full bg-black/85 p-1 ring-2 ring-white"
                  fill="white"
                >
                  <path d="m9 16.2-3.5-3.5L4 14.2l5 5 11-11-1.5-1.4z" />
                </svg>
              </span>
            {/if}
          </button>
        {/each}
      </div>
      {#if appearanceError}
        <div class="alert preset-tonal-error mt-3" role="alert">
          {appearanceError}
        </div>
      {/if}

      <div class="mt-6">
        <label class="label" for="library-settings-language">
          <span class="text-xs uppercase tracking-wider text-surface-700-300">
            {t('settings.languageTitle')}
          </span>
          <p class="mt-1 text-sm text-surface-700-300">
            {t('settings.languageDescription')}
          </p>
          <select
            id="library-settings-language"
            class="select preset-tonal-surface mt-2"
            value={getLocalePreference()}
            onchange={(event) => void updateLocale(event)}
          >
            <option value="system">{t('settings.languageSystemDefault')}</option>
            {#each SUPPORTED_LOCALES as option (option.code)}
              <option value={option.code}>{option.nativeName}</option>
            {/each}
          </select>
        </label>
      </div>

      <p class="mt-6 text-xs uppercase tracking-wider text-surface-700-300">
        {t('settings.syncSectionTitle')}
      </p>
      <p class="mt-1 text-sm text-surface-700-300">
        {t('settings.syncDescription')}
      </p>
      <div
        class="mt-2 flex min-h-12 flex-wrap items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
      >
        <span class="min-w-0 flex-1 font-medium text-surface-950-50">
          {t('settings.autoSyncFurthest')}
        </span>
        <button
          class="switch-button"
          type="button"
          role="switch"
          aria-checked={pendingAutoSync}
          aria-label={t('settings.autoSyncFurthest')}
          onclick={() => void updateAutoSync(!pendingAutoSync)}
        >
          <span
            class={`switch-track ${pendingAutoSync ? 'switch-checked' : ''}`}
            aria-hidden="true"
          >
            <span class="switch-thumb"></span>
          </span>
        </button>
      </div>
    </section>

    <section class="mt-7" aria-labelledby="library-settings-connection-title">
      <h3 id="library-settings-connection-title" class="text-lg font-medium">
        {t('settings.connectionTitle')}
      </h3>
      <p class="mt-1 text-sm text-surface-700-300">
        {t('settings.connectionDescription')}
      </p>
      <dl class="mt-3 space-y-2 text-sm">
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt class="text-surface-700-300">{t('settings.serverLabel')}</dt>
          <dd class="break-url sm:text-right">{server.displayName}</dd>
        </div>
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt class="text-surface-700-300">{t('settings.addressLabel')}</dt>
          <dd class="break-url sm:text-right">{server.baseUrl}</dd>
        </div>
      </dl>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-surface mt-3"
        type="button"
        disabled={cleanupInProgress || replacingApiKey || deletingServer}
        onclick={handleChangeServerAddress}
      >
        {t('settings.changeServerAddress')}
      </button>
      {#if insecureServer()}
        <div class="alert preset-tonal-warning mt-4" role="alert">
          {t('settings.plainHttpWarning')}
        </div>
      {/if}

      <form class="mt-4 grid gap-3" onsubmit={updateApiKey}>
        <div class="label">
          <label for="replacement-api-key" class="label-text">{t('settings.replaceApiKey')}</label>
          <div class="responsive-input-row">
            <input
              id="replacement-api-key"
              class="input min-w-0 flex-1"
              type={showReplacementKey ? 'text' : 'password'}
              spellcheck="false"
              autocomplete="off"
              bind:value={replacementApiKey}
              placeholder={t('settings.replaceApiKeyPlaceholder')}
              aria-invalid={settingsError ? true : undefined}
              aria-describedby={settingsError ? 'settings-key-error' : undefined}
              required
            />
            <button
              class="btn btn-multiline min-h-11 preset-tonal-surface"
              type="button"
              onclick={() => (showReplacementKey = !showReplacementKey)}
            >
              {showReplacementKey ? t('onboarding.hideKey') : t('onboarding.showKey')}
            </button>
            <button
              class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
              type="submit"
              disabled={replacingApiKey || offline}
            >
              {replacingApiKey ? t('settings.testing') : t('common.save')}
            </button>
          </div>
          <span class="label-text text-xs text-surface-700-300">
            {t('settings.newKeyHelp')}
          </span>
        </div>
        <div
          id="settings-key-error"
          role="alert"
          class="break-words"
          class:alert={settingsError}
          class:preset-tonal-error={settingsError}
        >
          {settingsError}
        </div>
        <button
          class="btn btn-multiline min-h-11 preset-tonal-error"
          type="button"
          onclick={() => (confirmDeleteServer = true)}
          disabled={downloadActive || cleanupInProgress || deletingServer}
        >
          {t('settings.deleteServer')}
        </button>
      </form>
    </section>

    <section class="mt-7" aria-labelledby="library-settings-storage-title">
      <h3 id="library-settings-storage-title" class="text-lg font-medium">
        {t('settings.storageTitle')}
      </h3>
      <p class="mt-1 text-sm text-surface-700-300">
        {t('settings.storageDescription')}
      </p>
      <div class="mt-3 grid gap-2">
        <button
          class="btn btn-multiline min-h-11 preset-outlined-error-500"
          type="button"
          onclick={clearCache}
        >
          {t('settings.clearCoverCache')}
        </button>
        <button
          class="btn btn-multiline min-h-11 preset-tonal-error"
          type="button"
          disabled={downloadActive ||
            cleanupInProgress ||
            deletingServer ||
            removableDownloadCount === 0}
          onclick={removeAllDownloads}
        >
          {t('settings.removeAllDownloads')}
        </button>
      </div>
      <dl class="mt-4 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <dt class="text-surface-700-300">{t('settings.downloadedStorage')}</dt>
          <dd class="tabular-nums">
            {(downloadedStorageBytes / 1_048_576).toFixed(1)} MB
          </dd>
        </div>
      </dl>
    </section>
    {#if isAndroid}
      <section class="mt-7" aria-labelledby="library-settings-updates-title">
        <h3 id="library-settings-updates-title" class="text-lg font-medium">
          {t('settings.updatesTitle')}
        </h3>
        <p class="mt-1 text-sm text-surface-700-300">
          {t('settings.updatesDescription', { version: displayAppVersion })}
        </p>
        <div class="mt-3 grid gap-2">
          <button
            bind:this={checkForUpdatesButton}
            class="btn preset-tonal-surface min-h-11 w-full whitespace-normal text-center"
            type="button"
            disabled={internetOffline || checkingForUpdates}
            onclick={() => void checkForUpdates()}
          >
            {checkingForUpdates ? t('settings.checkingForUpdates') : t('settings.checkForUpdates')}
          </button>
        </div>
        {#if updateCheckStatus}
          <p class="mt-3 text-sm text-surface-700-300" role="status">
            {updateCheckStatus}
          </p>
        {/if}
      </section>
    {/if}
    <DiagnosticsPanel kavitaVersion={server.kavitaVersion} />
    {#if confirmDeleteServer}
      <div class="mt-7 rounded-xl border border-[var(--control-border-error)] p-4" transition:fade>
        <p class="text-sm font-medium text-error-700-300">
          {t('settings.deleteServerConfirmTitle')}
        </p>
        <p class="mt-2 text-sm text-surface-700-300">
          {t('settings.deleteServerConfirmBody')}
        </p>
        <div class="mt-4 flex flex-wrap gap-2">
          <button
            class="btn btn-multiline min-h-11 preset-outlined-error-500"
            type="button"
            onclick={() => void deleteServer()}
            disabled={downloadActive || cleanupInProgress || deletingServer}
          >
            {deletingServer ? t('settings.deleting') : t('settings.deleteNow')}
          </button>
          <button
            class="btn btn-multiline min-h-11 preset-tonal-surface"
            type="button"
            onclick={() => (confirmDeleteServer = false)}
            disabled={deletingServer}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
    {/if}
  </DialogShell>
{/if}

<style>
  .switch-track {
    position: relative;
    display: inline-flex;
    align-items: center;
    width: 3rem;
    height: 1.75rem;
    flex: none;
    border-radius: 9999px;
    border: 2px solid var(--control-border);
    background-color: var(--switch-track-bg);
    padding: 0.15rem;
    cursor: pointer;
    transition:
      background-color 160ms ease,
      border-color 160ms ease;
  }

  .switch-track.switch-checked {
    background-color: var(--switch-track-checked-bg);
    border-color: var(--switch-track-checked-bg);
  }

  .switch-button {
    display: inline-grid;
    width: 3rem;
    height: 2.75rem;
    flex: none;
    place-items: center;
    border: 0;
    padding: 0;
    background: transparent;
    cursor: pointer;
  }

  .switch-thumb {
    width: 1.25rem;
    height: 1.25rem;
    border-radius: 9999px;
    background-color: var(--switch-thumb-bg);
    transform: translateX(0);
    transition:
      transform 160ms ease,
      background-color 160ms ease;
  }

  .switch-checked .switch-thumb {
    background-color: var(--switch-thumb-checked-bg);
    transform: translateX(1.2rem);
  }

  .library-list-card {
    container-type: inline-size;
  }

  @container (max-width: 18rem) {
    .library-list-card-inner {
      flex-wrap: wrap;
      align-items: flex-start;
      padding-right: 0.75rem;
    }

    .library-list-card-body {
      flex-basis: 100%;
    }
  }
</style>
