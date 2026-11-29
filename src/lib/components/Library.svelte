<script lang="ts">
  import { App } from '@capacitor/app';
  import { Capacitor } from '@capacitor/core';
  import { Network } from '@capacitor/network';
  import { tick, onDestroy, onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { fade, fly } from 'svelte/transition';
  import {
    getBooks,
    getReadingState,
    getPreferences,
    getSyncStatus,
    acceptRemoteProgress,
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
    computeReadingListBookOrder,
    emptyServerShelves,
    getServerShelves,
    saveCollectionShelves,
    saveReadingListShelves,
    saveServerLibraries,
    saveWantToReadShelf,
    writersOfBook,
    type ServerShelvesSnapshot,
    type StoredCollectionShelf,
    type StoredReadingListShelf,
  } from '../database/shelves';
  import {
    cacheCover,
    clearCoverCache,
    cleanupInterruptedEpubDownloads,
    deleteDownloadedEpub,
    downloadEpub,
    EPUB_DOWNLOAD_ENDPOINT,
    EpubTransferError,
    verifyDownloadedEpub,
  } from '../downloads/native-download';
  import { EpubValidationError } from '../downloads/epub-validation';
  import {
    createSharedCoverLoader,
    loadCoversWithConcurrency,
    type CoverLoadItem,
  } from '../downloads/cover-loader';
  import { KavitaClient, KavitaError } from '../kavita/client';
  import { mapSeriesToBooks } from '../kavita/mapper';
  import type { KavitaProgress } from '../kavita/types';
  import type { ReaderLocation } from '../reader/session';
  import { removeApiKey, saveApiKey } from '../native/credentials';
  import { clearDiagnostics, recordDiagnostic } from '../diagnostics/log';
  import { chooseOpenProgress, shouldPreferFurthest, toKavitaPageNumber } from '../sync/conflict';
  import { flushProgress } from '../sync/sync';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import DialogShell from './DialogShell.svelte';
  import FilterCombobox from './FilterCombobox.svelte';
  import TurnleafLogo from './TurnleafLogo.svelte';
  import {
    calculateVirtualWindow,
    columnsForWidth,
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
  import {
    activeElement,
    focusModal,
    restoreFocus,
    restoreModalFocus,
    trapModalKeydown,
  } from '../a11y/modal-focus';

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
  } = $props();
  type LibrarySortOrder = 'title' | 'author' | 'recent' | 'added' | 'sequence';
  let activeApiKey = $derived(apiKey);
  const client = $derived(new KavitaClient(server.baseUrl, activeApiKey));
  const serverOrigin = $derived(new URL(server.baseUrl).origin);
  const sharedCoverLoader = createSharedCoverLoader<string | Blob>(async (seriesId, signal) => {
    if (Capacitor.isNativePlatform()) {
      return cacheCover(
        client.coverUrl(seriesId),
        activeApiKey,
        seriesId,
        signal,
        server.id,
        await networkAvailable(),
        serverOrigin,
      );
    }
    if (offline) throw new Error('Offline');
    const blob = await client.getCover(seriesId, signal);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    return blob;
  });
  let books = $state<BookRecord[]>([]);
  let shelvesSnapshot = $state<ServerShelvesSnapshot>(emptyServerShelves());
  let displayableBooks = $derived(
    books.filter((book) => book.remoteAvailable !== false || Boolean(book.downloadPath)),
  );
  let query = $state('');
  let offlineMessage = $state('');
  let downloadedOnly = $state(false);
  let hideCompleted = $state(true);
  let activeShelf = $state('all');
  let queryTerms = $derived(normalizeLibrarySearch(query).split(' ').filter(Boolean));
  let sortOrder = $state<LibrarySortOrder>('title');
  let authorFilter = $state('');
  let seriesFilter = $state('');
  let filtersVisible = $state(false);
  let openCombobox = $state<'author' | 'series' | null>(null);
  let viewMode = $state<LibraryViewMode>('grid');
  let isReadingListShelf = $derived(activeShelf.startsWith('reading-list:'));
  let defaultSort = $derived<LibrarySortOrder>(isReadingListShelf ? 'sequence' : 'title');
  let advancedFiltersActive = $derived(
    sortOrder !== defaultSort || Boolean(authorFilter) || Boolean(seriesFilter),
  );
  let libraryFiltersActive = $derived(
    Boolean(query.trim()) ||
      activeShelf !== 'all' ||
      downloadedOnly ||
      hideCompleted ||
      advancedFiltersActive,
  );
  const shelfOptions = $derived.by(() => {
    const options: Array<{ key: string; label: string }> = [
      { key: 'all', label: t('library.shelfAll') },
      { key: 'want-to-read', label: t('library.shelfWantToRead') },
    ];
    const knownLibraryIds = new Set(shelvesSnapshot.libraries.map((library) => library.id));
    for (const library of shelvesSnapshot.libraries) {
      options.push({ key: `library:${library.id}`, label: library.name });
    }
    const distinctBookLibraryIds = [
      ...new Set(displayableBooks.map((book) => book.libraryId)),
    ].sort((a, b) => a - b);
    if (distinctBookLibraryIds.length > 1) {
      for (const libraryId of distinctBookLibraryIds) {
        if (knownLibraryIds.has(libraryId)) continue;
        options.push({
          key: `library:${libraryId}`,
          label: t('library.fallbackLibraryName', { id: libraryId }),
        });
      }
    }
    for (const list of shelvesSnapshot.readingLists) {
      options.push({
        key: `reading-list:${list.id}`,
        label: t('library.shelfReadingListLabel', { title: list.title }),
      });
    }
    for (const collection of shelvesSnapshot.collections) {
      options.push({
        key: `collection:${collection.id}`,
        label: t('library.shelfCollectionLabel', { title: collection.title }),
      });
    }
    if (activeShelf !== 'all' && !options.some((option) => option.key === activeShelf)) {
      options.push({ key: activeShelf, label: fallbackShelfLabel(activeShelf) });
    }
    return options;
  });
  const activeShelfLabel = $derived(
    shelfOptions.find((option) => option.key === activeShelf)?.label ??
      fallbackShelfLabel(activeShelf),
  );
  const readingListMembership = $derived.by(() => {
    if (!activeShelf.startsWith('reading-list:')) return null;
    const listId = Number(activeShelf.slice('reading-list:'.length));
    const list = shelvesSnapshot.readingLists.find((entry) => entry.id === listId);
    return computeReadingListBookOrder(list, displayableBooks);
  });
  const shelfBooks = $derived.by(() => {
    if (activeShelf === 'all') return displayableBooks;
    if (activeShelf === 'want-to-read') {
      const seriesSet = new Set(shelvesSnapshot.wantToReadSeriesIds);
      return displayableBooks.filter((book) => seriesSet.has(book.seriesId));
    }
    if (activeShelf.startsWith('library:')) {
      const libraryId = Number(activeShelf.slice('library:'.length));
      return displayableBooks.filter((book) => book.libraryId === libraryId);
    }
    if (activeShelf.startsWith('reading-list:') && readingListMembership) {
      return displayableBooks.filter((book) => readingListMembership.has(book.id));
    }
    if (activeShelf.startsWith('collection:')) {
      const collectionId = Number(activeShelf.slice('collection:'.length));
      const collection = shelvesSnapshot.collections.find((entry) => entry.id === collectionId);
      if (!collection) return [];
      const seriesSet = new Set(collection.seriesIds);
      return displayableBooks.filter((book) => seriesSet.has(book.seriesId));
    }
    return displayableBooks;
  });
  const libraryCollator = new Intl.Collator();
  const bookWriters = $derived.by(() => {
    const items = displayableBooks;
    return untrack(() => new Map(items.map((book) => [book.id, writersOfBook(book)])));
  });
  let authors = $derived.by(() => {
    const items = displayableBooks;
    const writersMap = bookWriters;
    return untrack(() =>
      [...new Set(items.flatMap((book) => writersMap.get(book.id) ?? []))].sort(
        libraryCollator.compare,
      ),
    );
  });
  let seriesNames = $derived.by(() => {
    const items = displayableBooks;
    return untrack(() =>
      [
        ...new Set(
          items.map((book) => book.series).filter((series): series is string => Boolean(series)),
        ),
      ].sort(libraryCollator.compare),
    );
  });
  const searchableText = $derived.by(() => {
    const items = displayableBooks;
    const writersMap = bookWriters;
    return untrack(
      () =>
        new Map(
          items.map((book) => [
            book.id,
            normalizeLibrarySearch(
              `${book.title} ${book.author ?? ''} ${(writersMap.get(book.id) ?? []).join(' ')} ${book.series ?? ''}`,
            ),
          ]),
        ),
    );
  });
  const sortedBooks = $derived(
    [...shelfBooks].sort((a, b) => {
      if (sortOrder === 'sequence' && readingListMembership) {
        const orderA = readingListMembership.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const orderB = readingListMembership.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return (
          orderA - orderB ||
          libraryCollator.compare(a.title, b.title) ||
          libraryCollator.compare(a.id, b.id)
        );
      }
      if (sortOrder === 'added') {
        return (
          libraryCollator.compare(b.createdAt ?? '', a.createdAt ?? '') ||
          libraryCollator.compare(a.title, b.title) ||
          libraryCollator.compare(a.id, b.id)
        );
      }
      if (sortOrder === 'recent') {
        return (
          libraryCollator.compare(b.lastReadAt ?? '', a.lastReadAt ?? '') ||
          libraryCollator.compare(a.title, b.title)
        );
      }
      if (sortOrder === 'author') {
        return (
          libraryCollator.compare(a.author ?? '', b.author ?? '') ||
          libraryCollator.compare(a.title, b.title) ||
          libraryCollator.compare(a.id, b.id)
        );
      }
      return libraryCollator.compare(a.title, b.title) || libraryCollator.compare(a.id, b.id);
    }),
  );
  const visibleBooks = $derived(
    sortedBooks.filter((book) => {
      const completed = book.pages > 0 && book.pagesRead >= book.pages;
      return (
        queryTerms.every((term) => searchableText.get(book.id)?.includes(term)) &&
        (!downloadedOnly || Boolean(book.downloadPath)) &&
        (!hideCompleted || !completed) &&
        (!authorFilter || (bookWriters.get(book.id) ?? []).includes(authorFilter)) &&
        (!seriesFilter || book.series === seriesFilter)
      );
    }),
  );
  const activeChips = $derived.by(() => {
    const chips: Array<{
      id: string;
      label: string;
      removeLabel: string;
      onRemove: () => void;
    }> = [];
    if (activeShelf !== 'all') {
      chips.push({
        id: 'shelf',
        label: t('library.chipShelf', { shelf: activeShelfLabel }),
        removeLabel: t('library.removeShelfFilter', { shelf: activeShelfLabel }),
        onRemove: () => selectShelf('all'),
      });
    }
    if (sortOrder !== defaultSort) {
      const label = sortLabelFor(sortOrder);
      chips.push({
        id: 'sort',
        label: t('library.chipSort', { sort: label }),
        removeLabel: t('library.removeSortFilter', { sort: label }),
        onRemove: () => setSortOrder(defaultSort),
      });
    }
    if (authorFilter) {
      chips.push({
        id: 'author',
        label: t('library.chipAuthor', { author: authorFilter }),
        removeLabel: t('library.removeAuthorFilter', { author: authorFilter }),
        onRemove: () => selectAuthorFilter(''),
      });
    }
    if (seriesFilter) {
      chips.push({
        id: 'series',
        label: t('library.chipSeries', { series: seriesFilter }),
        removeLabel: t('library.removeSeriesFilter', { series: seriesFilter }),
        onRemove: () => selectSeriesFilter(''),
      });
    }
    return chips;
  });
  const activeFilterSummaryNames = $derived.by(() => {
    const names: string[] = [];
    if (activeShelf !== 'all') {
      names.push(t('library.chipShelf', { shelf: activeShelfLabel }));
    }
    if (authorFilter) {
      names.push(t('library.chipAuthor', { author: authorFilter }));
    }
    if (seriesFilter) {
      names.push(t('library.chipSeries', { series: seriesFilter }));
    }
    if (downloadedOnly) {
      names.push(t('library.downloadedOnly'));
    }
    if (hideCompleted) {
      names.push(t('library.hideCompleted'));
    }
    return names;
  });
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
  let conflictError = $state('');
  const covers = new SvelteMap<number, string>();
  let coverReloadRequest = $state(0);
  let loading = $state(true);
  let refreshing = $state(false);
  let refreshWork: Promise<void> | null = null;
  let refreshController: AbortController | null = null;
  let downloadingBookId = $state<string | null>(null);
  let downloadPercent = $state<number | null>(null);
  let cleanupInProgress = $state(false);
  let downloadFailureBook = $state<BookRecord | null>(null);
  let failedDownloadCleanupPath = $state<string | null>(null);
  let downloadNeedsRefresh = $state(false);
  let offline = $state(false);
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
  let activeSyncStartRevision: number | null = null;
  let resolvingOpenProgress = $state(false);
  let openProgressProbe = $state.raw<AbortController | null>(null);
  let kavitaUnreachable = false;
  let acceptingRemoteProgress = $state(false);
  let settingsVisible = $state(false);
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
  let actionMenuDialog = $state<HTMLElement | null>(null);
  let conflictDialog = $state<HTMLElement | null>(null);
  let settingsDialog = $state<HTMLElement | null>(null);
  let actionMenuOpener: HTMLElement | null = null;
  let conflictOpener: HTMLElement | null = null;
  let settingsOpener: HTMLElement | null = null;
  let libraryMain = $state<HTMLElement | null>(null);
  let virtualGrid = $state<HTMLElement | null>(null);
  let gridColumns = $state(2);
  let rowHeight = $state(400);
  let virtualWindow = $state<VirtualWindow>(calculateVirtualWindow(0, 2, 400, 0, 0));
  let focusedRow = $state(-1);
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
  const COVER_LOAD_CONCURRENCY = 6;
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

  function fallbackShelfLabel(shelfKey: string): string {
    if (shelfKey === 'want-to-read') return t('library.shelfWantToRead');
    if (shelfKey.startsWith('library:')) {
      return t('library.fallbackLibraryName', { id: shelfKey.slice('library:'.length) });
    }
    if (shelfKey.startsWith('reading-list:')) {
      return t('library.shelfReadingListLabel', {
        title: `#${shelfKey.slice('reading-list:'.length)}`,
      });
    }
    if (shelfKey.startsWith('collection:')) {
      return t('library.shelfCollectionLabel', {
        title: `#${shelfKey.slice('collection:'.length)}`,
      });
    }
    return t('library.shelfAll');
  }

  function sortLabelFor(order: LibrarySortOrder): string {
    switch (order) {
      case 'author':
        return t('library.sortAuthor');
      case 'recent':
        return t('library.sortRecent');
      case 'added':
        return t('library.sortAdded');
      case 'sequence':
        return t('library.sortSequence');
      case 'title':
      default:
        return t('library.sortTitle');
    }
  }

  function parseShelfPreference(value: string | null | undefined): string {
    if (!value || value === 'all') return 'all';
    if (value === 'want-to-read') return 'want-to-read';
    if (/^(library|reading-list|collection):[1-9]\d*$/.test(value)) return value;
    return 'all';
  }

  function parseSortOrder(value: string | null, shelf = 'all'): LibrarySortOrder {
    const isList = shelf.startsWith('reading-list:');
    if (value === 'sequence' && isList) return 'sequence';
    if (value === 'author' || value === 'recent' || value === 'added' || value === 'title') {
      return value;
    }
    return isList ? 'sequence' : 'title';
  }

  function parseViewMode(value: string | null): LibraryViewMode {
    return value === 'list' ? 'list' : 'grid';
  }

  function parseBooleanPreference(value: string | undefined, fallback: boolean): boolean {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return fallback;
  }

  function resetResultsScroll(): void {
    focusedRow = -1;
    const container = resolveScrollContainer();
    if (container) {
      container.scrollTop = 0;
    } else if (typeof window !== 'undefined' && window.scrollY > 0) {
      try {
        window.scrollTo({ top: 0, behavior: 'instant' });
      } catch {
        // Ignore unimplemented window.scrollTo in non-browser environments.
      }
    }
    layoutMetricsDirty = true;
    updateVirtualWindow();
    scheduleVirtualWindow();
  }

  function handleSearchInput(event: Event): void {
    query = (event.currentTarget as HTMLInputElement).value;
    resetResultsScroll();
  }

  function clearSearch(): void {
    query = '';
    resetResultsScroll();
  }

  function selectShelf(nextShelf: string): void {
    const parsed = parseShelfPreference(nextShelf);
    activeShelf = parsed;
    void setPreference('libraryShelf', parsed);
    if (parsed.startsWith('reading-list:')) {
      sortOrder = 'sequence';
      void setPreference('librarySort', 'sequence');
    } else if (sortOrder === 'sequence') {
      sortOrder = 'title';
      void setPreference('librarySort', 'title');
    }
    resetResultsScroll();
  }

  function toggleDownloadedOnly(): void {
    downloadedOnly = !downloadedOnly;
    void setPreference('libraryDownloadedOnly', String(downloadedOnly));
    resetResultsScroll();
  }

  function toggleHideCompleted(): void {
    hideCompleted = !hideCompleted;
    void setPreference('libraryHideCompleted', String(hideCompleted));
    resetResultsScroll();
  }

  function setSortOrder(next: LibrarySortOrder): void {
    sortOrder = next;
    void setPreference('librarySort', sortOrder);
    resetResultsScroll();
  }

  function handleSortChange(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value;
    setSortOrder(parseSortOrder(value, activeShelf));
  }

  function selectAuthorFilter(next: string): void {
    authorFilter = next;
    void setPreference('libraryAuthor', authorFilter);
    resetResultsScroll();
  }

  function selectSeriesFilter(next: string): void {
    seriesFilter = next;
    void setPreference('librarySeries', seriesFilter);
    resetResultsScroll();
  }

  function handleViewModeChange(next: LibraryViewMode): void {
    viewMode = next;
    void setPreference('libraryView', next);
    scheduleVirtualWindow();
  }

  function clearNarrowingFilters(): void {
    downloadedOnly = false;
    hideCompleted = false;
    authorFilter = '';
    seriesFilter = '';
    openCombobox = null;
    void setPreference('libraryDownloadedOnly', 'false');
    void setPreference('libraryHideCompleted', 'false');
    void setPreference('libraryAuthor', '');
    void setPreference('librarySeries', '');
    resetResultsScroll();
  }

  function clearFilters(): void {
    query = '';
    activeShelf = 'all';
    downloadedOnly = false;
    hideCompleted = false;
    authorFilter = '';
    seriesFilter = '';
    sortOrder = 'title';
    openCombobox = null;
    void setPreference('libraryShelf', 'all');
    void setPreference('libraryDownloadedOnly', 'false');
    void setPreference('libraryHideCompleted', 'false');
    void setPreference('librarySort', sortOrder);
    void setPreference('libraryAuthor', authorFilter);
    void setPreference('librarySeries', seriesFilter);
    resetResultsScroll();
  }

  function insecureServer(): boolean {
    return server.baseUrl.toLowerCase().startsWith('http://');
  }

  function isMissingNativeFile(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008';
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

    const nextColumns = columnsForWidth(cachedGridWidth, viewMode);
    const nextRowHeight = rowHeightFor(
      cachedGridWidth,
      nextColumns,
      viewMode,
      cachedRootFontPx,
      cachedTextScaling,
    );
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
    const crossesCard = backwards
      ? control === 'open' || visibleBooks[index]?.id === downloadingBookId
      : control === 'actions';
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
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
      };
    });
  });

  onMount(async () => {
    void cleanupInterruptedEpubDownloads();
    const container = libraryMain?.closest<HTMLElement>('.app-stage') ?? null;
    scrollContainer = container;
    scrollTarget = container ?? window;
    scrollTarget.addEventListener('scroll', scheduleVirtualWindow, { passive: true });
    window.addEventListener('resize', handleWindowResize);
    scheduleVirtualWindow();

    const [preferences, savedBooks, savedShelves] = await Promise.all([
      getPreferences([
        'syncFurthest',
        'libraryShelf',
        'librarySort',
        'libraryAuthor',
        'librarySeries',
        'libraryView',
        'libraryDownloadedOnly',
        'libraryHideCompleted',
      ]),
      getBooks(server.id, { includeDescription: false }),
      getServerShelves(server.id),
    ]);
    if (destroyed) return;
    shelvesSnapshot = savedShelves;
    pendingAutoSync = (preferences.get('syncFurthest') ?? 'true') === 'true';
    downloadedOnly = parseBooleanPreference(preferences.get('libraryDownloadedOnly'), false);
    hideCompleted = parseBooleanPreference(preferences.get('libraryHideCompleted'), true);
    activeShelf = parseShelfPreference(preferences.get('libraryShelf'));
    sortOrder = parseSortOrder(preferences.get('librarySort') ?? null, activeShelf);
    authorFilter = preferences.get('libraryAuthor') ?? '';
    seriesFilter = preferences.get('librarySeries') ?? '';
    viewMode = parseViewMode(preferences.get('libraryView') ?? null);
    offline = !(await Network.getStatus().catch(() => null))?.connected;
    if (destroyed) return;
    books = savedBooks;
    retainCoversFor(books);
    loading = false;
    void refreshSyncStatus();
    offlineMessage = offline
      ? displayableBooks.length
        ? t('library.msg.offlineShowingSaved')
        : t('library.msg.offlineConnectToLoad')
      : '';
    if (destroyed) return;
    cleanups.push(
      await registerListener(
        await Network.addListener('networkStatusChange', ({ connected }) => {
          if (destroyed) return;
          const wasOffline = offline;
          offline = !connected;
          if (!connected) {
            refreshController?.abort();
            openProgressProbe?.abort();
          }
          coverReloadRequest += 1;
          kavitaUnreachable = false;
          offlineMessage = connected
            ? ''
            : displayableBooks.length
              ? t('library.msg.offlineShowingSaved')
              : t('library.msg.offlineConnectToLoad');
          if (connected && wasOffline) {
            const baselineRevision = activeSyncStartRevision ?? messageRevision;
            const baselineMessage = activeSyncStartRevision !== null ? '' : message;
            void syncProgress(false);
            void startRefresh(false, baselineRevision, baselineMessage);
          }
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
          if (conflict) closeConflict();
          else if (actionMenuBook) closeMenu();
          else if (reading) {
            if (readerBackHandler?.()) return;
            void closeReader();
          } else if (settingsVisible) closeSettings();
          else if (openCombobox !== null) openCombobox = null;
          else if (filtersVisible) filtersVisible = false;
          else void App.exitApp();
        }),
      ),
    );
    if (!destroyed && !offline) {
      const baselineRevision = activeSyncStartRevision ?? messageRevision;
      const baselineMessage = activeSyncStartRevision !== null ? '' : message;
      void syncProgress(false);
      await startRefresh(false, baselineRevision, baselineMessage);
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

  async function networkAvailable(): Promise<boolean> {
    if (offline || destroyed) return false;
    if (!Capacitor.isNativePlatform()) return true;
    const status = await Network.getStatus().catch(() => null);
    return !offline && !destroyed && status?.connected === true;
  }

  async function refreshSyncStatus(): Promise<void> {
    try {
      const status = await getSyncStatus(server.id);
      if (!destroyed) syncStatus = status;
    } catch {
      // A status read must not block opening the saved library.
    }
  }

  function syncProgress(showFeedback = true): Promise<void> {
    if (syncWork) return syncWork;
    if (destroyed || conflict || resolvingOpenProgress || acceptingRemoteProgress) {
      return Promise.resolve();
    }
    syncWork = runProgressSync(showFeedback).finally(() => {
      syncWork = null;
    });
    return syncWork;
  }

  function setMessage(next: string): void {
    messageRevision += 1;
    message = next;
  }

  async function runProgressSync(showFeedback: boolean): Promise<void> {
    syncing = true;
    activeSyncStartRevision = messageRevision;
    try {
      const available = Capacitor.isNativePlatform()
        ? await networkAvailable()
        : !offline && !destroyed;
      if (!available) {
        if (showFeedback) setMessage(t('library.msg.syncOffline'));
        return;
      }
      await flushProgress(client, server.id);
      if (showFeedback) setMessage(t('library.msg.progressSynced'));
    } catch (error) {
      if (
        error instanceof AggregateError &&
        error.errors.some(
          (cause) => cause instanceof KavitaError && cause.kind === 'authentication',
        )
      ) {
        setMessage(t('library.msg.syncAuthRejected'));
      } else if (showFeedback) {
        setMessage(t('library.msg.syncWaiting'));
      }
    } finally {
      await refreshSyncStatus();
      activeSyncStartRevision = null;
      syncing = false;
    }
  }

  onDestroy(() => {
    destroyed = true;
    onReaderOpenChange?.(false);
    if (syncTimer !== null) window.clearTimeout(syncTimer);
    if (virtualizationFrame !== null) window.cancelAnimationFrame(virtualizationFrame);
    scrollTarget?.removeEventListener('scroll', scheduleVirtualWindow);
    window.removeEventListener('resize', handleWindowResize);
    openProgressProbe?.abort();
    refreshController?.abort();
    cancelCoverLoading();
    clearCovers();
    sharedCoverLoader.cancel();
    cleanups.forEach((remove) => void remove());
  });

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
      if (!(await networkAvailable()) || controller.signal.aborted) return;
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
      await reconcileBooks(server.id, mapped, { preserveMissing: incomplete, snapshotStartedAt });
      if (destroyed) return;
      books = await getBooks(server.id, { includeDescription: false });
      retainCoversFor(books);
      coverReloadRequest += 1;
      if (downloadNeedsRefresh && downloadFailureBook) {
        const refreshedFailure = books.find((item) => item.id === downloadFailureBook?.id) ?? null;
        downloadNeedsRefresh = false;
        if (refreshedFailure?.downloadPath) {
          downloadFailureBook = null;
          message = t('library.msg.bookReadyOffline', { title: refreshedFailure.title });
        } else {
          if (refreshedFailure) downloadFailureBook = refreshedFailure;
          message = t('library.msg.refreshedCanRetry');
        }
      }
      kavitaUnreachable = false;
      offlineMessage = '';
      if (incomplete) message = t('library.msg.incompleteDetails');
      await syncOptionalShelves(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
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
            break;
          case 'network':
            kavitaUnreachable = true;
          // fall through
          case 'server':
            offlineMessage = `${cause.message} ${savedBooks}`;
            break;
        }
      } else {
        offlineMessage = t('library.msg.refreshFailed', { savedBooks });
      }
    }
  }

  function recordOptionalShelfFailure(endpoint: string, cause: unknown, signal: AbortSignal): void {
    if (signal.aborted || destroyed) return;
    if (cause instanceof Error && cause.name === 'AbortError') return;
    if (cause instanceof KavitaError) return;
    recordDiagnostic({
      category: 'mapping',
      endpoint,
      actualType: cause instanceof Error ? 'object' : typeof cause,
      detail: 'shelf-sync-failed',
    });
  }

  async function syncOptionalShelves(signal: AbortSignal): Promise<void> {
    if (destroyed || signal.aborted || !(await networkAvailable())) return;

    await Promise.all([
      (async () => {
        if (typeof client.getBookLibraries !== 'function') return;
        const libraries = await client.getBookLibraries(signal);
        if (signal.aborted || destroyed) return;
        await saveServerLibraries(server.id, libraries);
      })().catch((cause) => recordOptionalShelfFailure('/api/Library/libraries', cause, signal)),
      (async () => {
        if (typeof client.getWantToReadSeriesIds !== 'function') return;
        const seriesIds = await client.getWantToReadSeriesIds(signal);
        if (signal.aborted || destroyed) return;
        await saveWantToReadShelf(server.id, seriesIds);
      })().catch((cause) => recordOptionalShelfFailure('/api/want-to-read/v2', cause, signal)),
      (async () => {
        if (typeof client.getReadingLists !== 'function') return;
        const lists = await client.getReadingLists(signal);
        if (signal.aborted || destroyed) return;
        const populated: StoredReadingListShelf[] = [];
        for (let index = 0; index < lists.length; index += SERIES_DETAIL_BATCH_SIZE) {
          if (signal.aborted || destroyed) return;
          const batch = lists.slice(index, index + SERIES_DETAIL_BATCH_SIZE);
          const batchItems = await Promise.all(
            batch.map(async (list): Promise<StoredReadingListShelf> => ({
              id: list.id,
              title: list.title,
              promoted: list.promoted,
              items: (await client.getReadingListItems(list.id, signal)).map((item) => ({
                order: item.order,
                seriesId: item.seriesId,
                chapterId: item.chapterId,
              })),
            })),
          );
          populated.push(...batchItems);
        }
        if (signal.aborted || destroyed) return;
        await saveReadingListShelves(server.id, populated);
      })().catch((cause) => recordOptionalShelfFailure('/api/ReadingList/lists', cause, signal)),
      (async () => {
        if (typeof client.getCollections !== 'function') return;
        const collections = await client.getCollections(signal);
        if (signal.aborted || destroyed) return;
        const populated: StoredCollectionShelf[] = [];
        for (let index = 0; index < collections.length; index += SERIES_DETAIL_BATCH_SIZE) {
          if (signal.aborted || destroyed) return;
          const batch = collections.slice(index, index + SERIES_DETAIL_BATCH_SIZE);
          const batchSeries = await Promise.all(
            batch.map(async (collection): Promise<StoredCollectionShelf> => ({
              id: collection.id,
              title: collection.title,
              promoted: collection.promoted,
              seriesIds: await client.getCollectionSeriesIds(collection.id, signal),
            })),
          );
          populated.push(...batchSeries);
        }
        if (signal.aborted || destroyed) return;
        await saveCollectionShelves(server.id, populated);
      })().catch((cause) => recordOptionalShelfFailure('/api/Collection', cause, signal)),
    ]);

    if (destroyed || signal.aborted) return;
    shelvesSnapshot = await getServerShelves(server.id);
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
        concurrency: COVER_LOAD_CONCURRENCY,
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

  async function download(book: BookRecord): Promise<BookRecord | null> {
    if (downloadingBookId || cleanupInProgress) {
      message = t('library.msg.downloadBusy');
      return null;
    }
    downloadingBookId = book.id;
    downloadPercent = null;
    downloadFailureBook = null;
    failedDownloadCleanupPath = null;
    downloadNeedsRefresh = false;
    message = t('library.msg.downloadingBook', { title: book.title });
    let downloadedPath: string | null = null;
    try {
      const file = await downloadEpub(
        client.downloadUrl(book.chapterId),
        activeApiKey,
        book.id.replaceAll(':', '-'),
        (percent) => {
          if (downloadingBookId === book.id) downloadPercent = percent;
        },
        serverOrigin,
      );
      downloadedPath = file.relativePath;
      await markDownloaded(book.id, file.relativePath, file.size);
      downloadedPath = null;
      const refreshed = {
        ...book,
        downloadPath: file.relativePath,
        downloadStatus: 'available',
        fileSize: file.size,
      };
      books = books.map((item) => (item.id === book.id ? refreshed : item));
      message = t('library.msg.bookReadyOffline', { title: book.title });
      return refreshed;
    } catch (error) {
      let detail = 'download-storage';
      let status: number | undefined;
      let cleanupFailed = false;
      if (downloadedPath) {
        const savedBooks = await getBooks(server.id, { includeDescription: false }).catch(
          () => null,
        );
        const persistedBook =
          savedBooks?.find((item) => item.id === book.id && item.downloadPath === downloadedPath) ??
          null;
        if (persistedBook && savedBooks) {
          books = savedBooks;
          message = t('library.msg.bookReadyOffline', { title: book.title });
          return persistedBook;
        }
        if (savedBooks) {
          try {
            await deleteDownloadedEpub(downloadedPath);
            downloadedPath = null;
          } catch {
            cleanupFailed = true;
            failedDownloadCleanupPath = downloadedPath;
          }
        } else {
          downloadNeedsRefresh = true;
        }
      }

      if (error instanceof EpubTransferError) {
        status = error.status;
        detail = error.connectionFailed ? 'download-connection' : 'download-transfer';
        if (status === 401) {
          message = t('library.msg.downloadAuthRejected');
        } else if (status === 403) {
          message = t('library.msg.downloadDenied');
        } else if (status !== undefined) {
          message = t('library.msg.downloadHttpStatus', { status });
        } else if (error.connectionFailed) {
          message = t('library.msg.downloadConnectionFailed');
        } else {
          message = t('library.msg.downloadTransferFailed');
        }
      } else if (error instanceof KavitaError) {
        status = error.status;
        detail = 'download-transfer';
        message = error.message;
      } else if (error instanceof EpubValidationError) {
        detail = 'download-validation';
        message = error.message;
      } else {
        message = t('library.msg.downloadSaveFailed');
      }
      if (cleanupFailed) {
        detail = 'download-storage-cleanup';
        message = t('library.msg.downloadCleanupFailed');
      } else if (downloadNeedsRefresh) {
        detail = 'download-status-unconfirmed';
        message = t('library.msg.downloadStatusUnconfirmed');
      }
      recordDiagnostic({ category: 'download', endpoint: EPUB_DOWNLOAD_ENDPOINT, status, detail });
      message += ` ${t('library.msg.openSettingsForDiagnostics')}`;
      downloadFailureBook = book;
      return null;
    } finally {
      downloadingBookId = null;
      downloadPercent = null;
    }
  }

  async function retryDownloadCleanup(): Promise<void> {
    const path = failedDownloadCleanupPath;
    if (!path || downloadingBookId || cleanupInProgress) return;
    cleanupInProgress = true;
    message = t('library.msg.removingLeftover');
    try {
      await deleteDownloadedEpub(path);
      failedDownloadCleanupPath = null;
      message = t('library.msg.leftoverRemoved');
    } catch {
      message = t('library.msg.leftoverRemoveFailed');
    } finally {
      cleanupInProgress = false;
    }
  }

  async function remove(book: BookRecord): Promise<boolean> {
    if (downloadingBookId || cleanupInProgress) {
      message = t('library.msg.removeBusy');
      return false;
    }
    let fileCleared = false;
    try {
      if (book.downloadPath) {
        try {
          await deleteDownloadedEpub(book.downloadPath);
        } catch (error) {
          if (!isMissingNativeFile(error)) throw error;
        }
        fileCleared = true;
      }
      await removeDownload(book.id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : t('library.msg.storageError');
      message = fileCleared
        ? t('library.msg.removeStatusFailed', { title: book.title })
        : t('library.msg.removeFailed', { title: book.title, detail });
      return false;
    }
    books = books.map((item) =>
      item.id === book.id
        ? {
            ...item,
            downloadPath: null,
            downloadStatus: 'none',
            fileSize: null,
          }
        : item,
    );
    return true;
  }

  async function checkOpenProgress(book: BookRecord, force?: boolean) {
    try {
      let remote: KavitaProgress | null = null;
      if (!offline && (!kavitaUnreachable || force) && book.remoteAvailable !== false) {
        const probe = new AbortController();
        openProgressProbe = probe;
        const abort = new Promise<null>((resolve) => {
          probe.signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        const timer = window.setTimeout(() => probe.abort(), 1_500);
        const upload = syncWork;
        try {
          remote = await Promise.race([
            abort,
            (async () => {
              // Compare revisions only after any previous upload has settled.
              await upload;
              if (probe.signal.aborted) return null;
              if (!(await networkAvailable()) || probe.signal.aborted) return null;
              return client.getProgress(book.chapterId, probe.signal).catch(() => null);
            })(),
          ]);
        } finally {
          window.clearTimeout(timer);
          openProgressProbe = null;
        }
      }
      return { ok: true as const, local: await getReadingState(book.id), remote };
    } catch (error) {
      return { ok: false as const, error };
    }
  }

  async function open(book: BookRecord, options: { preferFurthest?: boolean } = {}): Promise<void> {
    if (!book.downloadPath) {
      const refreshed = await download(book);
      if (refreshed) await open(refreshed, options);
      return;
    }
    if (destroyed || reading || conflict || resolvingOpenProgress) return;
    resolvingOpenProgress = true;
    let file: Awaited<ReturnType<typeof verifyDownloadedEpub>>;
    let local: StoredReadingState | null = null;
    let remote: KavitaProgress | null = null;
    try {
      const fileCheck = verifyDownloadedEpub(book.downloadPath).then(
        (verified) => ({ ok: true as const, verified }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const [verification, progress] = await Promise.all([
        fileCheck,
        checkOpenProgress(book, options.preferFurthest),
      ]);
      if (!verification.ok) {
        message = t('library.msg.openReadFailed');
        return;
      }
      file = verification.verified;
      if (file && !progress.ok) {
        message = t('library.msg.openProgressFailed');
        return;
      }
      if (file && progress.ok) [local, remote] = [progress.local, progress.remote];
    } catch {
      message = t('library.msg.openProgressFailed');
      return;
    } finally {
      resolvingOpenProgress = false;
    }
    if (destroyed) return;
    if (!file) {
      await removeDownload(book.id);
      message = t('library.msg.downloadedFileMissing');
      books = await getBooks(server.id, { includeDescription: false });
      const refreshed = books.find((item) => item.id === book.id) ?? null;
      if (refreshed) await open(refreshed, options);
      return;
    }
    const preferFurthest = shouldPreferFurthest(pendingAutoSync, options.preferFurthest);
    const openProgress = chooseOpenProgress(local, remote, book.pages, preferFurthest);
    if (openProgress === 'remote' && remote) {
      resolvingOpenProgress = true;
      try {
        if (!(await saveRemoteProgress(book, remote, local))) {
          message = t('library.msg.savedPositionChangedReopen');
          return;
        }
        updateRemoteBookProgress(book, remote);
      } catch {
        message = t('library.msg.saveRemotePositionFailed');
        return;
      } finally {
        resolvingOpenProgress = false;
      }
      if (destroyed) return;
      reading = {
        book,
        url: file.webViewUrl,
        cfi: null,
        xpath: remote.bookScrollId ?? null,
        percentage: remotePercentage(remote, book),
      };
      return;
    }
    if (openProgress === 'local') {
      reading = {
        book,
        url: file.webViewUrl,
        cfi: local?.cfi || null,
        xpath: local?.xpath ?? null,
        percentage: local?.percentage ?? null,
      };
      if (preferFurthest) void syncProgress(false);
      return;
    }
    if (openProgress === 'conflict' && local && remote) {
      openConflict({ book, url: file.webViewUrl, local, remote });
      return;
    }
    reading = {
      book,
      url: file.webViewUrl,
      cfi: local?.cfi ?? null,
      xpath: local ? null : (remote?.bookScrollId ?? null),
      percentage:
        !local && remote
          ? remotePercentage(remote, book)
          : !local
            ? metadataPercentage(book)
            : null,
    };
  }

  async function retryReaderDownload(): Promise<void> {
    const current = reading;
    if (!current || offline || current.book.remoteAvailable === false) {
      throw new Error(t('library.msg.bookUnavailableFromKavita'));
    }
    const refreshed = await download(current.book);
    if (!refreshed) throw new Error(t('library.msg.couldNotDownloadBook'));
    if (reading?.book.id === current.book.id) reading = { ...current, book: refreshed };
  }

  function remotePercentage(remote: KavitaProgress, book: BookRecord): number | null {
    if (!book.pages || remote.pageNum <= 0) return null;
    return Math.max(0, Math.min(0.999, remote.pageNum / book.pages));
  }

  function metadataPercentage(book: BookRecord): number | null {
    if (!book.pages || book.pagesRead <= 0) return null;
    return Math.max(0, Math.min(0.999, book.pagesRead / book.pages));
  }

  async function relocated(book: BookRecord, location: ReaderLocation): Promise<void> {
    await saveLocalProgress(
      book,
      location.cfi,
      location.xpath,
      location.percentage,
      location.spineIndex,
    );
    const pagesRead = toKavitaPageNumber(location.percentage, book.pages, location.spineIndex);
    const lastReadAt = new Date().toISOString();
    const savedBook = books.find((item) => item.id === book.id);
    if (savedBook) {
      savedBook.pagesRead = pagesRead;
      savedBook.lastReadAt = lastReadAt;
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
    if (book.remoteAvailable === false || !(await networkAvailable())) {
      if (manual) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      return null;
    }
    if (manual) {
      try {
        await flushProgress(client, server.id);
      } catch {
        throw new Error(t('library.msg.progressWaitingToUpload'));
      } finally {
        void refreshSyncStatus();
      }
    }
    const local = await getReadingState(book.id);
    if (local?.pendingSync) {
      if (manual) throw new Error(t('library.msg.newerPositionSavedHere'));
      return null;
    }
    const remote = await client.getProgress(book.chapterId);
    if (!manual && chooseOpenProgress(local, remote, book.pages, true) !== 'remote') return null;
    return {
      xpath: remote.bookScrollId ?? null,
      percentage: remotePercentage(remote, book),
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
      savedBook.pagesRead = Math.max(0, Math.min(book.pages, remote.pageNum));
      savedBook.lastReadAt = remote.lastModifiedUtc ?? new Date().toISOString();
    }
  }

  async function markDone(book: BookRecord): Promise<void> {
    await markBookCompleted(book);
    const savedBook = books.find((item) => item.id === book.id);
    if (savedBook) {
      savedBook.pagesRead = book.pages;
      savedBook.lastReadAt = new Date().toISOString();
    }
    void syncProgress(false);
    message = t('library.msg.markedAsRead', { title: book.title });
    closeMenu();
  }

  async function syncFurthest(book: BookRecord): Promise<void> {
    closeMenu();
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
    actionMenuOpener = activeElement();
    actionMenuBook = book;
    focusModal(() => actionMenuDialog);
  }

  function closeMenu(): void {
    actionMenuBook = null;
    const opener = actionMenuOpener;
    actionMenuOpener = null;
    void tick().then(() => {
      if (reading || actionMenuBook || !libraryMain) return;
      restoreFocus(opener);
      if (!libraryMain.contains(document.activeElement)) {
        libraryMain.querySelector<HTMLElement>('#library-results')?.focus();
      }
    });
  }

  function openConflict(next: NonNullable<typeof conflict>): void {
    conflictOpener = activeElement();
    conflictError = '';
    conflict = next;
    focusModal(() => conflictDialog);
  }

  function closeConflict(): void {
    if (acceptingRemoteProgress) return;
    dismissConflict();
  }

  function dismissConflict(): void {
    conflict = null;
    conflictError = '';
    const opener = conflictOpener;
    conflictOpener = null;
    restoreModalFocus(opener);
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

      const lastReadAt = current.remote.lastModifiedUtc ?? new Date().toISOString();
      const pagesRead = Math.max(0, Math.min(current.book.pages, current.remote.pageNum));
      books = books.map((book) =>
        book.id === current.book.id ? { ...book, pagesRead, lastReadAt } : book,
      );
      reading = {
        book: current.book,
        url: current.url,
        cfi: null,
        xpath: current.remote.bookScrollId ?? null,
        percentage: remotePercentage(current.remote, current.book),
      };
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
    const opener = settingsOpener;
    settingsOpener = null;
    restoreModalFocus(opener);
  }

  async function removeAllDownloads(): Promise<void> {
    const candidates = books.filter((item) => item.downloadPath);
    if (
      !candidates.length ||
      downloadingBookId ||
      !window.confirm(
        t(
          candidates.length === 1
            ? 'library.msg.removeAllConfirmOne'
            : 'library.msg.removeAllConfirmOther',
          { count: candidates.length },
        ),
      )
    )
      return;
    const failed: string[] = [];
    for (const book of candidates) {
      if (!(await remove(book))) failed.push(book.title);
    }
    if (failed.length === 0) {
      message = candidates.length
        ? t(candidates.length === 1 ? 'library.msg.removedAllOne' : 'library.msg.removedAllOther', {
            count: candidates.length,
          })
        : t('library.msg.noDownloadsToRemove');
    } else {
      const succeeded = candidates.length - failed.length;
      const names = `${failed.slice(0, 2).join(', ')}${failed.length > 2 ? ', …' : ''}`;
      message = t(
        succeeded === 1 ? 'library.msg.removedPartialOne' : 'library.msg.removedPartialOther',
        { succeeded, failed: failed.length, names },
      );
    }
    closeSettings();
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
    message = t('library.msg.coverCacheCleared');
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

      const result = await new KavitaClient(server.baseUrl, nextKey).testConnection();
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
      await saveServerLibraries(server.id, result.bookLibraries).catch(() => {});
      if (!destroyed) shelvesSnapshot = await getServerShelves(server.id);
      // An upload started with the previous key may still be finishing.
      while (syncWork) await syncWork;
      refreshController?.abort();
      activeApiKey = nextKey;
      onApiKeyChange(nextKey);
      replacementApiKey = '';
      setMessage(t('library.msg.apiKeyUpdated'));
      closeSettings();
      await Promise.all([syncProgress(false), startRefresh(true)]);
    } catch (cause) {
      settingsError =
        cause instanceof Error ? cause.message : t('settings.error.updateApiKeyFailed');
    } finally {
      replacingApiKey = false;
    }
  }

  async function deleteServer(): Promise<void> {
    settingsError = '';
    deletingServer = true;
    try {
      for (const book of books.filter((item) => item.downloadPath)) await remove(book);
      cancelCoverLoading();
      await clearCoverCache().catch(() => {});
      clearCovers();
      if (!credentialCleanupComplete) {
        await removeApiKey(server.credentialRef);
        credentialCleanupComplete = true;
      }
      await removeServer(server.id);
      await clearDiagnostics();
      onServerDeleted();
      message = t('library.msg.serverRemoved');
      closeSettings();
    } catch (cause) {
      settingsError = credentialCleanupComplete
        ? t('settings.error.deleteServerPartial')
        : cause instanceof Error
          ? t('settings.error.deleteServerDetail', { detail: cause.message })
          : t('settings.error.deleteServerGeneric');
    } finally {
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
      onSyncLatest={(manual) => syncLatestForReader(reading!.book, manual)}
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
    <p class="sr-only" data-active-filters-status role="status" aria-live="polite">
      {activeChips.length === 0
        ? t('library.activeFiltersCountNone')
        : t(
            activeChips.length === 1
              ? 'library.activeFiltersCountOne'
              : 'library.activeFiltersCountOther',
            { count: activeChips.length },
          )}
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
          disabled={refreshing}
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
      <button
        class="card preset-tonal-surface mt-6 flex w-full cursor-pointer items-center gap-4 p-3 text-left sm:gap-5 sm:p-4"
        type="button"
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
        <div class="min-w-0 flex-1">
          <p class="text-xs uppercase tracking-wider text-surface-700-300">
            {t('library.continueReading')}
          </p>
          <h2 class="mt-0.5 truncate font-serif text-xl leading-tight text-surface-950-50">
            {continueBook.title}
          </h2>
          <p class="mt-0.5 truncate text-sm text-surface-700-300">
            {continueBook.author ?? t('library.unknownAuthor')}
          </p>
          <div class="mt-2 flex items-center gap-2">
            <div
              class="h-2 flex-1 overflow-hidden rounded-full preset-filled-surface-200-800"
              aria-hidden="true"
            >
              <div
                class="h-full preset-filled-primary-600-400"
                style:width={`${progressOf(continueBook)}%`}
              ></div>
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

    {#if !loading && displayableBooks.length > 0}
      <div
        class="mt-5 flex flex-wrap gap-2"
        role="group"
        aria-label={t('library.shelvesAriaLabel')}
      >
        {#each shelfOptions as shelf (shelf.key)}
          <button
            class="btn btn-sm min-h-11 h-auto max-w-full !whitespace-normal break-words px-3 py-2 text-left text-xs sm:text-sm {activeShelf ===
            shelf.key
              ? 'preset-filled-primary-700-300'
              : 'preset-tonal-surface'}"
            type="button"
            aria-pressed={activeShelf === shelf.key}
            onclick={() => selectShelf(shelf.key)}
          >
            {shelf.label}
          </button>
        {/each}
      </div>
    {/if}

    <div class="mt-4 flex flex-col sm:flex-row sm:items-center">
      <div class="relative grow">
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
          class="input preset-tonal-surface h-11 pl-10 pr-14 text-sm"
          type="search"
          placeholder={t('library.searchPlaceholder')}
          value={query}
          oninput={handleSearchInput}
        />
        {#if query}
          <button
            type="button"
            class="btn btn-sm absolute right-1 top-1/2 h-11 w-11 -translate-y-1/2 p-0 preset-filled-surface-200-800"
            onclick={clearSearch}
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
        class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto]"
        role="group"
        aria-label={t('library.filtersAriaLabel')}
      >
        <button
          class="h-11 min-w-0 overflow-hidden !px-2 !py-0 btn btn-sm !text-xs sm:!text-sm rounded-none {downloadedOnly
            ? 'preset-filled-primary-700-300'
            : 'preset-filled-tertiary-100-900'}"
          type="button"
          aria-pressed={downloadedOnly}
          onclick={toggleDownloadedOnly}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
            <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
          </svg>
          <span class="truncate sm:hidden">{t('library.downloadedShort')}</span>
          <span class="hidden truncate sm:inline">{t('library.downloadedOnly')}</span>
        </button>
        <button
          class="h-11 min-w-0 overflow-hidden !px-2 !py-0 btn btn-sm !text-xs sm:!text-sm rounded-none {hideCompleted
            ? 'preset-filled-primary-700-300'
            : 'preset-filled-tertiary-100-900'}"
          type="button"
          aria-pressed={hideCompleted}
          onclick={toggleHideCompleted}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
            <path
              fill="currentColor"
              d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"
            />
          </svg>
          <span class="truncate sm:hidden">{t('library.hideDoneShort')}</span>
          <span class="hidden truncate sm:inline">{t('library.hideCompleted')}</span>
        </button>
        <button
          class="btn btn-sm h-11 w-11 !p-0 rounded-none {filtersVisible || advancedFiltersActive
            ? 'preset-filled-primary-700-300'
            : 'preset-filled-tertiary-100-900'}"
          type="button"
          aria-expanded={filtersVisible}
          aria-controls="library-filter-panel"
          aria-label={filtersVisible ? t('library.hideFilters') : t('library.showFilters')}
          title={t('library.moreFiltersTooltip')}
          onclick={() => {
            openCombobox = null;
            filtersVisible = !filtersVisible;
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path fill="currentColor" d="M3 5h18v2H3V5zm3 6h12v2H6v-2zm3 6h6v2H9v-2z" />
          </svg>
        </button>
        {#if libraryFiltersActive}
          <button
            class="btn btn-sm h-11 w-11 !p-0 rounded-none preset-tonal-surface"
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
    {#if !filtersVisible && activeChips.length > 0}
      <div
        class="mt-3 flex flex-wrap items-center gap-2"
        role="region"
        aria-label={t('library.activeFiltersAriaLabel')}
      >
        {#each activeChips as chip (chip.id)}
          <button
            class="btn btn-sm preset-tonal-primary min-h-11 h-auto max-w-full gap-1.5 !whitespace-normal break-words px-3 py-2 text-left text-xs sm:text-sm"
            type="button"
            aria-label={chip.removeLabel}
            title={chip.removeLabel}
            onclick={chip.onRemove}
          >
            <span class="min-w-0 flex-1 break-words">{chip.label}</span>
            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
              <path
                fill="currentColor"
                d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
              />
            </svg>
          </button>
        {/each}
      </div>
    {/if}
    {#if filtersVisible}
      <div
        id="library-filter-panel"
        class="preset-tonal-surface mt-3 rounded-xl border border-surface-300/40 p-4"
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
              id="library-sort-select"
              class="select preset-tonal-surface min-h-11 h-11"
              value={sortOrder}
              onchange={handleSortChange}
            >
              {#if isReadingListShelf}
                <option value="sequence">{t('library.sortSequence')}</option>
              {/if}
              <option value="title">{t('library.sortTitle')}</option>
              <option value="author">{t('library.sortAuthor')}</option>
              <option value="recent">{t('library.sortRecent')}</option>
              <option value="added">{t('library.sortAdded')}</option>
            </select>
          </label>
          <FilterCombobox
            id="library-author-combobox"
            label={t('library.author')}
            value={authorFilter}
            allLabel={t('library.allAuthors')}
            placeholder={t('library.authorSearchPlaceholder')}
            clearLabel={t('library.clearAuthorFilter')}
            options={authors}
            open={openCombobox === 'author'}
            onOpenChange={(nextOpen) => {
              openCombobox = nextOpen ? 'author' : openCombobox === 'author' ? null : openCombobox;
            }}
            onSelect={selectAuthorFilter}
          />
          <FilterCombobox
            id="library-series-combobox"
            label={t('library.series')}
            value={seriesFilter}
            allLabel={t('library.allSeries')}
            placeholder={t('library.seriesSearchPlaceholder')}
            clearLabel={t('library.clearSeriesFilter')}
            options={seriesNames}
            open={openCombobox === 'series'}
            onOpenChange={(nextOpen) => {
              openCombobox = nextOpen ? 'series' : openCombobox === 'series' ? null : openCombobox;
            }}
            onSelect={selectSeriesFilter}
          />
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
        <div class="flex items-center gap-1" role="group" aria-label={t('library.viewAriaLabel')}>
          <button
            class="btn btn-sm h-11 {viewMode === 'grid'
              ? 'preset-filled-primary-700-300'
              : 'preset-tonal-surface'}"
            type="button"
            aria-pressed={viewMode === 'grid'}
            onclick={() => handleViewModeChange('grid')}
          >
            {t('library.viewGrid')}
          </button>
          <button
            class="btn btn-sm h-11 {viewMode === 'list'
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
    {#if resolvingOpenProgress}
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
    {#if message}
      <div
        class="alert preset-tonal-surface mt-4 flex flex-wrap items-center justify-between gap-3"
        role={downloadFailureBook ? 'alert' : 'status'}
        transition:fade
      >
        <p class="min-w-0 flex-1">{message}</p>
        {#if downloadingBookId}
          {@const downloadingBook = books.find((book) => book.id === downloadingBookId)}
          <div class="flex shrink-0 items-center gap-2">
            <div
              class="h-2 w-24 overflow-hidden rounded-full bg-surface-300-700"
              role="progressbar"
              aria-label={downloadingBook
                ? downloadProgressLabel(downloadingBook)
                : t('library.downloadProgressFallback')}
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={downloadPercent ?? undefined}
              aria-valuetext={downloadProgressValueText(downloadPercent)}
            >
              <div
                class="h-full preset-filled-primary-600-400"
                class:animate-pulse={downloadPercent === null}
                style:width={`${downloadPercent ?? 35}%`}
              ></div>
            </div>
            <span class="min-w-8 text-right text-xs tabular-nums">
              {downloadPercent === null ? '…' : `${downloadPercent}%`}
            </span>
          </div>
        {/if}
        {#if downloadFailureBook}
          {#if failedDownloadCleanupPath}
            <button
              class="btn btn-sm preset-tonal-surface h-11 shrink-0"
              type="button"
              onclick={() => void retryDownloadCleanup()}
              disabled={cleanupInProgress}
            >
              {cleanupInProgress ? t('library.cleaningUp') : t('library.retryCleanup')}
            </button>
          {:else if downloadNeedsRefresh}
            <button
              class="btn btn-sm preset-tonal-surface h-11 shrink-0"
              type="button"
              onclick={() => void refresh()}
              disabled={refreshing}
            >
              {t('library.refreshLibraryButton')}
            </button>
          {:else}
            <button
              class="btn btn-sm preset-tonal-surface h-11 shrink-0"
              type="button"
              onclick={() => void download(downloadFailureBook!)}
              disabled={Boolean(downloadingBookId) ||
                offline ||
                downloadFailureBook.remoteAvailable === false}
            >
              {t('library.retryDownload')}
            </button>
          {/if}
        {/if}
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
            <p class="mt-1 truncate text-xs opacity-80">
              {t('library.lastError', { error: syncStatus.lastError })}
            </p>
          {/if}
        </div>
        <button
          class="btn btn-sm preset-tonal-warning h-10 shrink-0"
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
        {#if query.trim()}
          <p>{t('library.noBooksMatch')}</p>
          {#if libraryFiltersActive}
            <button
              class="btn preset-tonal-surface mt-2 min-h-11 h-auto !whitespace-normal"
              type="button"
              onclick={clearFilters}
            >
              {t('library.clearSearchAndFilters')}
            </button>
          {/if}
        {:else if activeShelf !== 'all' && shelfBooks.length === 0 && !downloadedOnly && !authorFilter && !seriesFilter}
          <p>{t('library.noBooksInShelf', { shelf: activeShelfLabel })}</p>
          <button
            class="btn preset-tonal-surface mt-2 min-h-11 h-auto !whitespace-normal"
            type="button"
            onclick={() => selectShelf('all')}
          >
            {t('library.showAllBooks')}
          </button>
        {:else}
          <p>
            {t('library.noBooksMatchFilters', {
              filters: activeFilterSummaryNames.join(', '),
            })}
          </p>
          <div class="mt-2 flex flex-wrap justify-center gap-2">
            {#if activeShelf !== 'all'}
              <button
                class="btn preset-tonal-surface min-h-11 h-auto !whitespace-normal"
                type="button"
                onclick={() => selectShelf('all')}
              >
                {t('library.showAllBooks')}
              </button>
            {/if}
            {#if downloadedOnly || hideCompleted || authorFilter || seriesFilter}
              <button
                class="btn preset-tonal-surface min-h-11 h-auto !whitespace-normal"
                type="button"
                onclick={activeShelf !== 'all' && shelfBooks.length > 0
                  ? clearNarrowingFilters
                  : clearFilters}
              >
                {t('library.clearActiveFilters')}
              </button>
            {/if}
          </div>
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
            class="absolute inset-x-0 grid gap-x-4"
            style={`height: ${rowHeight}px; top: ${rowIndex * rowHeight}px; grid-template-columns: repeat(${gridColumns}, minmax(0, 1fr)); contain: size layout style;`}
          >
            {#each visibleBooks.slice(rowStart, rowEnd) as book, bookOffset (book.id)}
              {@const bookIndex = rowStart + bookOffset}
              <article
                class="relative text-left"
                data-book-id={book.id}
                data-book-index={bookIndex}
                oncontextmenu={(event) => {
                  event.preventDefault();
                  openMenu(book);
                }}
              >
                {#if viewMode === 'list'}
                  <div class="group relative">
                    <div
                      class="preset-tonal-surface relative flex min-h-24 items-center gap-4 rounded-lg p-3 pr-16 text-left shadow-md transition-shadow duration-300 group-hover:shadow-xl"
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
                        {#if book.downloadPath && book.remoteAvailable !== false}
                          <span
                            aria-hidden="true"
                            class="badge-icon preset-filled-primary-600-400 absolute left-1 top-1 h-6 w-6 p-0"
                          >
                            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                              <path
                                fill="currentColor"
                                d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"
                              />
                            </svg>
                          </span>
                        {/if}
                        {#if book.remoteAvailable === false && book.downloadPath}
                          <span
                            class="badge-icon preset-filled-warning-500 absolute left-1 top-1 h-6 w-6 p-0"
                          >
                            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                              <path
                                fill="currentColor"
                                d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
                              />
                            </svg>
                            <span class="sr-only">{t('library.removedFromServer')}</span>
                          </span>
                        {/if}
                      </div>
                      <div class="min-w-0 flex-1">
                        <h2
                          class="line-clamp-2 font-serif text-base leading-snug text-surface-950-50"
                        >
                          {book.title}
                        </h2>
                        <p class="mt-1 truncate text-sm text-surface-700-300">
                          {book.author ?? t('library.unknownAuthor')}
                        </p>
                        {#if book.series}
                          <p class="mt-1 truncate text-xs text-surface-700-300">{book.series}</p>
                        {/if}
                        {#if downloadingBookId === book.id}
                          <div
                            class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700"
                            role="progressbar"
                            aria-label={downloadProgressLabel(book)}
                            aria-valuemin="0"
                            aria-valuemax="100"
                            aria-valuenow={downloadPercent ?? undefined}
                            aria-valuetext={downloadProgressValueText(downloadPercent)}
                          >
                            <div
                              class="h-full preset-filled-primary-600-400"
                              class:animate-pulse={downloadPercent === null}
                              style:width={`${downloadPercent ?? 35}%`}
                            ></div>
                          </div>
                        {/if}
                        {#if progressOf(book) > 0}
                          <div
                            class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700"
                            role="progressbar"
                            aria-label={t('library.readingProgressFor', { title: book.title })}
                            aria-valuemin="0"
                            aria-valuemax="100"
                            aria-valuenow={Math.round(progressOf(book))}
                            aria-valuetext={t('library.percentComplete', {
                              percent: Math.round(progressOf(book)),
                            })}
                          >
                            <div
                              class="h-full preset-filled-primary-600-400"
                              style:width={`${progressOf(book)}%`}
                            ></div>
                          </div>
                        {/if}
                      </div>
                    </div>
                    <button
                      class="absolute inset-0 z-0 rounded-lg text-left"
                      type="button"
                      data-book-open
                      onclick={() => void open(book)}
                      onkeydown={(event) => void continueTabbing(event, bookIndex, 'open')}
                      aria-label={openBookLabel(book, {
                        includeProgress: false,
                        downloadingBookId,
                        downloadPercent,
                      })}
                      disabled={downloadingBookId === book.id}
                    >
                      <span class="sr-only">
                        {openBookLabel(book, {
                          includeProgress: false,
                          downloadingBookId,
                          downloadPercent,
                        })}
                      </span>
                    </button>
                    <button
                      class="btn btn-sm preset-tonal-tertiary absolute right-3 top-3 z-10 h-11 w-11 !p-0 shadow-md"
                      type="button"
                      data-book-actions
                      onclick={() => openMenu(book)}
                      onkeydown={(event) => void continueTabbing(event, bookIndex, 'actions')}
                      aria-label={bookActionsLabel(book, { downloadingBookId, downloadPercent })}
                      title={t('library.moreActions')}
                    >
                      <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                        <path
                          fill="currentColor"
                          d="M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"
                        />
                      </svg>
                    </button>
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
                      {#if book.downloadPath && book.remoteAvailable !== false}
                        <span
                          aria-hidden="true"
                          class="badge-icon preset-filled-primary-600-400 absolute left-2 top-2 h-7 w-7 p-0 shadow-md"
                        >
                          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                            <path
                              fill="currentColor"
                              d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"
                            />
                          </svg>
                        </span>
                      {/if}
                      {#if book.remoteAvailable === false && book.downloadPath}
                        <span
                          class="badge-icon preset-filled-warning-500 absolute left-2 top-2 h-7 w-7 p-0 shadow-md"
                        >
                          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                            <path
                              fill="currentColor"
                              d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
                            />
                          </svg>
                          <span class="sr-only">{t('library.removedFromServer')}</span>
                        </span>
                      {/if}
                      {#if downloadingBookId === book.id}
                        <span
                          class="badge-icon preset-filled-primary-600-400 absolute left-2 top-2 h-7 w-7 p-0 shadow-md"
                          role="progressbar"
                          aria-label={downloadProgressLabel(book)}
                          aria-valuemin="0"
                          aria-valuemax="100"
                          aria-valuenow={downloadPercent ?? undefined}
                          aria-valuetext={downloadProgressValueText(downloadPercent)}
                        >
                          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 animate-spin">
                            <path
                              fill="currentColor"
                              d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
                            />
                          </svg>
                        </span>
                      {/if}
                      {#if progressOf(book) > 0}
                        <div
                          class="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-2"
                          role="progressbar"
                          aria-label={t('library.readingProgressFor', { title: book.title })}
                          aria-valuemin="0"
                          aria-valuemax="100"
                          aria-valuenow={Math.round(progressOf(book))}
                          aria-valuetext={t('library.percentComplete', {
                            percent: Math.round(progressOf(book)),
                          })}
                        >
                          <div
                            class="h-full preset-filled-primary-600-400"
                            style:width={`${progressOf(book)}%`}
                          ></div>
                        </div>
                      {/if}
                    </div>
                    <button
                      class="absolute inset-0 z-0 rounded-lg text-left"
                      type="button"
                      data-book-open
                      onclick={() => void open(book)}
                      onkeydown={(event) => void continueTabbing(event, bookIndex, 'open')}
                      aria-label={openBookLabel(book, { downloadingBookId, downloadPercent })}
                      disabled={downloadingBookId === book.id}
                    >
                      <span class="sr-only">
                        {openBookLabel(book, { downloadingBookId, downloadPercent })}
                      </span>
                    </button>
                    <button
                      class="btn btn-sm preset-tonal-tertiary absolute right-3 top-3 z-10 h-11 w-11 !p-0 shadow-md"
                      type="button"
                      data-book-actions
                      onclick={() => openMenu(book)}
                      onkeydown={(event) => void continueTabbing(event, bookIndex, 'actions')}
                      aria-label={bookActionsLabel(book, { downloadingBookId, downloadPercent })}
                      title={t('library.moreActions')}
                    >
                      <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                        <path
                          fill="currentColor"
                          d="M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"
                        />
                      </svg>
                    </button>
                    <div class="mt-3">
                      <h2
                        class="line-clamp-2 font-serif text-base leading-snug text-surface-950-50"
                      >
                        {book.title}
                      </h2>
                      <p class="mt-1 truncate text-sm text-surface-700-300">
                        {book.author ?? t('library.unknownAuthor')}
                      </p>
                    </div>
                  </div>
                {/if}
              </article>
            {/each}
          </div>
        {/each}
      </section>
    {/if}
  </main>
{/if}

{#if actionMenuBook}
  <div
    class="fixed inset-0 z-40 grid place-items-center bg-black/45 p-4"
    role="presentation"
    transition:fade
    onclick={(event) => event.target === event.currentTarget && closeMenu()}
  >
    <div
      bind:this={actionMenuDialog}
      class="card preset-filled-surface-50-950 w-full max-w-md overflow-hidden p-4 shadow-2xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="book-actions-title"
      aria-describedby={actionMenuBook.remoteAvailable === false
        ? 'book-actions-removed-warning'
        : undefined}
      tabindex="-1"
      onkeydown={(event) => trapModalKeydown(event, actionMenuDialog!, closeMenu)}
      transition:fly={{ y: 16, duration: 150 }}
    >
      <div class="flex items-start justify-between gap-4">
        <div class="min-w-0">
          <p class="text-xs uppercase tracking-wider text-surface-700-300">
            {t('bookActions.eyebrow')}
          </p>
          <h2 id="book-actions-title" class="mt-1 truncate font-serif text-2xl text-surface-950-50">
            {actionMenuBook.title}
          </h2>
          <p class="truncate text-sm text-surface-700-300">
            {actionMenuBook.author ?? t('library.unknownAuthor')}
          </p>
        </div>
        <button
          class="btn btn-sm h-11 w-11 !p-0"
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
          class="mt-4 flex items-start gap-2.5 rounded-xl border border-warning-600-400 bg-warning-500/15 p-3 text-sm text-surface-950-50"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            class="mt-0.5 h-5 w-5 shrink-0 text-warning-800-200"
          >
            <path
              fill="currentColor"
              d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
            />
          </svg>
          <p>{t('bookActions.removedWarning')}</p>
        </div>
      {/if}

      <div class="mt-4 grid gap-2">
        <button
          class="btn preset-filled-primary-700-300 justify-start"
          type="button"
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
        {#if !actionMenuBook.downloadPath}
          <button
            class="btn preset-tonal-surface justify-start"
            type="button"
            disabled={Boolean(downloadingBookId) ||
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
          class="btn preset-tonal-primary justify-start"
          type="button"
          onclick={() => {
            const book = actionMenuBook;
            closeMenu();
            if (book) void syncFurthest(book);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path
              fill="currentColor"
              d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
            />
          </svg>
          <span>{t('bookActions.syncFurthestRead')}</span>
        </button>
        <button
          class="btn preset-tonal-tertiary justify-start"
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
        {#each writersOfBook(actionMenuBook) as writer (writer)}
          <button
            class="btn preset-tonal-surface min-h-11 h-auto justify-start !whitespace-normal text-left"
            type="button"
            onclick={() => {
              closeMenu();
              selectAuthorFilter(writer);
            }}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
              <path
                fill="currentColor"
                d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"
              />
            </svg>
            <span class="min-w-0 flex-1 break-words">
              {t('bookActions.filterByAuthor', { author: writer })}
            </span>
          </button>
        {/each}
        {#if actionMenuBook.series}
          <button
            class="btn preset-tonal-surface min-h-11 h-auto justify-start !whitespace-normal text-left"
            type="button"
            onclick={() => {
              const series = actionMenuBook?.series ?? '';
              closeMenu();
              if (series) selectSeriesFilter(series);
            }}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
              <path
                fill="currentColor"
                d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H8V4h12v12z"
              />
            </svg>
            <span class="min-w-0 flex-1 break-words">
              {t('bookActions.filterBySeries', { series: actionMenuBook.series })}
            </span>
          </button>
        {/if}
        {#if actionMenuBook.downloadPath}
          <button
            class="btn preset-outlined-error-500 justify-start"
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
    </div>
  </div>
{/if}

{#if conflict}
  <div
    class="fixed inset-0 z-40 grid place-items-center bg-black/55 p-5"
    role="presentation"
    transition:fade
    onclick={(event) => event.target === event.currentTarget && closeConflict()}
  >
    <div
      bind:this={conflictDialog}
      class="card preset-filled-surface-50-950 w-full max-w-sm p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-conflict-title"
      tabindex="-1"
      onkeydown={(event) => trapModalKeydown(event, conflictDialog!, closeConflict)}
      transition:fly={{ y: 16, duration: 150 }}
    >
      <h2 id="sync-conflict-title" class="font-serif text-2xl">{t('conflict.title')}</h2>
      <p class="mt-3 text-surface-600-400">
        {t('conflict.descriptionPrefix')}<strong>{conflict.book.title}</strong>{t(
          'conflict.descriptionSuffix',
        )}
      </p>
      <dl class="mt-4 grid gap-2 text-sm">
        <div>
          <dt class="font-medium">{t('conflict.thisDevice')}</dt>
          <dd>
            {Math.round(conflict.local.percentage * 100)}% ·
            {new Date(conflict.local.localUpdatedAt).toLocaleString()}
          </dd>
        </div>
        <div>
          <dt class="font-medium">{t('conflict.kavita')}</dt>
          <dd>
            {#if conflict.book.pages > 0}
              {t('conflict.pageOf', { page: conflict.remote.pageNum, total: conflict.book.pages })}
            {:else}
              {t('conflict.page', { page: conflict.remote.pageNum })}
            {/if}
            {#if conflict.remote.lastModifiedUtc}
              · {new Date(conflict.remote.lastModifiedUtc).toLocaleString()}
            {/if}
          </dd>
        </div>
      </dl>
      <div class="mt-6 grid gap-3">
        {#if conflictError}
          <p class="text-sm text-error-700-300" role="alert">{conflictError}</p>
        {/if}
        <button
          class="btn preset-filled-primary-700-300"
          type="button"
          disabled={acceptingRemoteProgress}
          onclick={() => {
            reading = {
              book: conflict!.book,
              url: conflict!.url,
              cfi: conflict!.local.cfi || null,
              xpath: conflict!.local.xpath,
              percentage: conflict!.local.percentage,
            };
            closeConflict();
            void syncProgress(false);
          }}
        >
          {t('conflict.continueLocal')}
        </button>
        <button
          class="btn preset-tonal-primary"
          type="button"
          disabled={acceptingRemoteProgress}
          onclick={() => void continueFromKavita()}
        >
          {acceptingRemoteProgress ? t('conflict.savingChoice') : t('conflict.continueKavita')}
        </button>
        <button class="btn preset-tonal-surface" type="button" onclick={closeConflict}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if settingsVisible}
  <DialogShell
    bind:dialogElement={settingsDialog}
    labelledBy="library-settings-title"
    onClose={closeSettings}
  >
    {#snippet header()}
      <div class="flex items-center justify-between gap-3">
        <h2 id="library-settings-title" class="font-serif text-3xl">{t('settings.title')}</h2>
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
      <div class="mt-3 grid grid-cols-2 gap-2">
        <button
          class="btn {pendingMode === 'light'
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
          class="btn {pendingMode === 'dark'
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
            class="relative inline-flex h-11 w-11 items-center justify-center overflow-hidden rounded-md {pendingTheme ===
            option
              ? 'preset-filled-primary-700-300 ring-2 ring-primary-500 ring-offset-2'
              : 'preset-tonal-surface'}"
            type="button"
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
              <span class="absolute inset-0 grid place-items-center bg-black/20" aria-hidden="true">
                <svg viewBox="0 0 24 24" class="h-5 w-5 drop-shadow" fill="white">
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
        class="mt-2 flex min-h-12 items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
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
            class={`switch-track ${pendingAutoSync ? 'switch-checked' : ''} ${
              pendingAutoSync ? 'preset-filled-primary-700-300' : 'preset-filled-secondary-700-300'
            }`}
            aria-hidden="true"
          >
            <span class="switch-thumb preset-filled-tertiary-100-900"></span>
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
        <div class="flex items-center justify-between gap-3">
          <dt class="text-surface-700-300">{t('settings.serverLabel')}</dt>
          <dd class="truncate text-right">{server.displayName}</dd>
        </div>
        <div class="flex items-center justify-between gap-3">
          <dt class="text-surface-700-300">{t('settings.addressLabel')}</dt>
          <dd class="truncate text-right">{server.baseUrl}</dd>
        </div>
      </dl>
      <button
        class="btn preset-tonal-surface mt-3"
        type="button"
        disabled={Boolean(downloadingBookId) ||
          cleanupInProgress ||
          replacingApiKey ||
          deletingServer}
        onclick={onChangeServerAddress}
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
          <div class="flex flex-wrap gap-2">
            <input
              id="replacement-api-key"
              class="input min-w-0 flex-1 max-w-96"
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
              class="btn preset-tonal-surface"
              type="button"
              onclick={() => (showReplacementKey = !showReplacementKey)}
            >
              {showReplacementKey ? t('onboarding.hideKey') : t('onboarding.showKey')}
            </button>
            <button
              class="btn preset-filled-primary-700-300 shrink-0"
              type="submit"
              disabled={replacingApiKey}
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
          class:alert={settingsError}
          class:preset-tonal-error={settingsError}
        >
          {settingsError}
        </div>
        <button
          class="btn preset-tonal-error"
          type="button"
          onclick={() => (confirmDeleteServer = true)}
          disabled={deletingServer}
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
        <button class="btn preset-outlined-error-500" type="button" onclick={clearCache}>
          {t('settings.clearCoverCache')}
        </button>
        <button
          class="btn preset-tonal-error"
          type="button"
          disabled={Boolean(downloadingBookId) || !books.some((book) => book.downloadPath)}
          onclick={removeAllDownloads}
        >
          {t('settings.removeAllDownloads')}
        </button>
      </div>
      <dl class="mt-4 text-sm">
        <div class="flex items-center justify-between gap-3">
          <dt class="text-surface-700-300">{t('settings.downloadedStorage')}</dt>
          <dd class="tabular-nums">
            {(
              books.reduce((sum, book) => sum + (book.downloadPath ? (book.fileSize ?? 0) : 0), 0) /
              1_048_576
            ).toFixed(1)} MB
          </dd>
        </div>
      </dl>
    </section>
    <DiagnosticsPanel kavitaVersion={server.kavitaVersion} />
    {#if confirmDeleteServer}
      <div class="mt-7 rounded-xl border border-error-500/35 p-4" transition:fade>
        <p class="text-sm font-medium text-error-700-300">
          {t('settings.deleteServerConfirmTitle')}
        </p>
        <p class="mt-2 text-sm text-surface-700-300">
          {t('settings.deleteServerConfirmBody')}
        </p>
        <div class="mt-4 flex gap-2">
          <button
            class="btn preset-outlined-error-500"
            type="button"
            onclick={() => void deleteServer()}
            disabled={deletingServer}
          >
            {deletingServer ? t('settings.deleting') : t('settings.deleteNow')}
          </button>
          <button
            class="btn preset-tonal-surface"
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
    border: 1px solid color-mix(in srgb, var(--color-primary-900) 35%, transparent);
    padding: 0.2rem;
    box-shadow:
      inset 0 1px 1px hsl(0 0% 100% / 0.08),
      0 1px 4px hsl(0 0% 0% / 0.2);
    cursor: pointer;
    transition:
      background-color 160ms ease,
      border-color 160ms ease,
      box-shadow 160ms ease;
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
    width: 1.35rem;
    height: 1.35rem;
    border-radius: 9999px;
    box-shadow:
      inset 0 1px 1px hsl(0 0% 100% / 0.3),
      0 1px 2px hsl(0 0% 0% / 0.28);
    transform: translateX(0);
    transition: transform 160ms ease;
  }

  .switch-checked .switch-thumb {
    transform: translateX(1.2rem);
  }
</style>
