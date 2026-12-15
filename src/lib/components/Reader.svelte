<script lang="ts">
  import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
  import { App } from '@capacitor/app';
  import {
    Capacitor,
    SystemBars,
    type PluginListenerHandle,
    type SystemBarType,
    type SystemBarsStyle,
  } from '@capacitor/core';
  import { tick, onDestroy, onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { motionFade, motionFly } from '../a11y/motion';
  import { getPreferences, setPreferences } from '../database/database';
  import { KeepAwake } from '../native/keep-awake';
  import { IOSNoteExport } from '../native/ios-note-export';
  import { AppPrivateTransfer } from '../native/private-transfer';
  import { ReaderChrome } from '../native/reader-chrome';
  import { VolumeButtons } from '../native/volume-buttons';
  import { createReaderNativeFeatures } from '../native/reader-native-features';
  import {
    clampPageMargin,
    clampScreenDimming,
    defaultAppearance,
    defaultReaderFontSize,
    MAX_PAGE_MARGIN,
    MAX_SCREEN_DIMMING,
    MIN_PAGE_MARGIN,
    parseAppearance,
    READING_MODES,
    readingColorScheme,
    resolveDynamicTypeScale,
    serializeAppearance,
    type Appearance,
    type ReadingColorScheme,
    type ReadingMode,
    type ResolvedReadingMode,
  } from '../reader/appearance';
  import { computeFootnotePopoverLayout, type FootnoteViewportBounds } from '../reader/footnotes';
  import {
    resolveSystemUiMode,
    resolveUiMode,
    subscribeSystemUiMode,
    type UiMode,
  } from '../themes/themes';
  import { hasInteractiveReaderFocus } from '../reader/interactive-focus';
  import { PageTurnAnimator, pageExitSign, type PageTurn } from '../reader/page-turn-animation';
  import { formatReaderClock, startMinuteTicker } from '../reader/reader-clock';
  import { createStatusBarReveal } from '../reader/status-bar-reveal';
  import {
    nextProgressDisplay,
    timeLeft,
    wordsLeftInBook,
    wordsLeftInChapter,
    type TimeLeft,
  } from '../reader/reading-time';
  import {
    createReadingTimeController,
    type ReadingTimeController,
    type ReadingTimeSnapshot,
  } from '../reader/reading-time-controller';
  import {
    ReaderSession,
    parseExternalLinkUrl,
    resolveReaderHardwareAction,
    resolveReaderKeyboardAction,
    resolveReaderTapZone,
    resolveReaderSwipeAction,
    type ReaderAxis,
    type ReaderDirection,
    type ReaderFootnotePopover,
    type ReaderIllustration,
    type ReaderLinkReturnTarget,
    type ReaderLocation,
    type ReaderReadingDirection,
    type ReaderSearchDirection,
    type ReaderSearchProgress,
    type ReaderSearchStepOutcome,
    type ReaderSelection,
    type ReaderSwipeDrag,
    type ReaderTapZone,
    type TocItem,
  } from '../reader/session';
  import {
    MAX_READER_SEARCH_RESULTS,
    normalizeReaderSearchQuery,
    sortChapterSearchMatches,
    type ReaderSearchCursor,
    type ReaderSearchExcerptSegment,
    type ReaderSearchResult,
  } from '../reader/search';
  import {
    MAX_ANNOTATIONS,
    MAX_ANNOTATION_EXCERPT_CODE_POINTS,
    addAnnotation,
    annotationChapters,
    annotationsMarkdown,
    bookmarkChapters,
    bookmarksMarkdown,
    exceedsAnnotationExcerptLimit,
    filterAnnotations,
    filterBookmarks,
    formatAnnotationPercentage,
    markdownExportFileStem,
    parseAnnotations,
    removeAnnotation,
    serializeAnnotations,
    updateAnnotation,
    type AnnotationLocationMetadata,
    type AnnotationNoteFilter,
    type AnnotationSortOrder,
    type StoredAnnotation,
  } from '../reader/annotations';
  import {
    MAX_BOOKMARKS,
    hasCustomBookmarkLabel,
    locationLabel,
    mergeReaderPreferenceValue,
    normalizeBookmarkChapter,
    normalizeBookmarkExcerpt,
    parseBookmarks,
    parseLocationHistory,
    parseReturnStack,
    popReturnLocation,
    pushReturnLocation,
    READER_PREFERENCE_PREFIXES,
    reconcileRestoredReturnStack,
    recordLocation,
    removeBookmark,
    renameBookmark,
    returnStackPreferenceKey,
    serializeLocations,
    type StoredReaderLocation,
    type StoredReturnLocation,
  } from '../reader/bookmarks';
  import {
    findBookmarksInRange,
    togglePageBookmark,
    type CurrentReaderLocation,
  } from '../reader/bookmark-range';
  import {
    mergeNoteMetaPreferenceValue,
    NOTE_META_PREFERENCE_PREFIX,
    optionalPortableBookFields,
  } from '../reader/note-meta';
  import { readerPreferenceKeys } from '../reader/preferences';
  import {
    activeElement,
    focusFirstElement,
    focusModal,
    focusViewEntry,
    isFocusableElement,
    observeScrollableRegion,
    restoreFocus,
    restoreModalFocus,
    trapModalKeydown,
    type FocusableTarget,
  } from '../a11y/modal-focus';
  import { distinctBookSeries } from '../a11y/book-labels';
  import {
    forwardDialogScrollKey,
    isProgrammaticScrollSettling,
    scrollElementByPage,
  } from '../a11y/stage-scroll';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import {
    ItemHeightCache,
    PANEL_FALLBACK_VIEWPORT_HEIGHT_PX,
    PANEL_LIST_GAP_PX,
    PANEL_OVERSCAN_ITEMS,
    anchorPanelScrollTop,
    annotationEstimatedHeightFor,
    bookmarkEstimatedHeightFor,
    buildVirtualListSegments,
    calculateVariableHeightWindow,
    clipAnnotationAriaExcerpt,
    computeVariableHeightLayout,
    createCardSizeTracker,
    getRenderedPanelIndices,
    searchResultEstimatedHeightFor,
    targetScrollTopForControlBounds,
    targetScrollTopForPanelItem,
    type MeasuredHeightChange,
    type PanelScrollAlignment,
  } from '../reader/panel-virtualization';
  import {
    MAX_TOC_VISUAL_DEPTH,
    TOC_FALLBACK_VIEWPORT_HEIGHT_PX,
    TOC_OVERSCAN_ROWS,
    TOC_ROW_HEIGHT_PX,
    TOC_VIRTUALIZATION_THRESHOLD,
    canonicalSectionHref,
    decodeHrefFragment,
    getRenderedTocIndices,
    indexToc,
    resolveActiveTocIndex,
    sectionLabelForHref,
    tocRowHeightFor,
    type IndexedToc,
    type IndexedTocNode,
  } from '../reader/toc';
  import DialogShell from './DialogShell.svelte';
  import { readTypographyMetrics } from './library-virtualization';
  import ReaderImageViewer from './ReaderImageViewer.svelte';
  import ReaderDictionaryDialog from './ReaderDictionaryDialog.svelte';
  import ReaderDictionarySettings from './ReaderDictionarySettings.svelte';
  import { normalizeLookupTerm } from '../dictionary/dictionary-format';
  import {
    defineTerm,
    getDictionaryStore,
    loadDictionarySettings,
    saveDictionarySettings,
  } from '../dictionary/dictionary-service';

  import {
    getResolvedLocale,
    hasMessageDescriptor,
    isMessageKey,
    t,
    translateDescriptor,
    type MessageKey,
  } from '../i18n/index.svelte';

  function formatReaderError(cause: unknown, fallbackKey: MessageKey): string {
    if (hasMessageDescriptor(cause)) {
      return translateDescriptor(cause.descriptor);
    }
    if (cause instanceof Error && isMessageKey(cause.message)) {
      return t(cause.message);
    }
    if (getResolvedLocale() === 'en' && cause instanceof Error && cause.message.trim()) {
      return cause.message;
    }
    return t(fallbackKey);
  }

  type SyncedLocation = {
    xpath: string | null;
    percentage: number | null;
    accept?: (resolvedCfi?: string) => Promise<void>;
    stay?: () => Promise<void>;
    forceConfirm?: boolean;
  };

  type InitialRemoteAdoption = {
    fallback: {
      cfi: string | null;
      xpath: string | null;
      percentage: number | null;
    } | null;
    accept: (resolvedCfi?: string) => Promise<boolean>;
    abort?: () => void;
  };

  type TocSelectionOperation = {
    session: ReaderSession;
    dialogId: number;
    requestId: number;
    navigationAttempt: number;
    href: string;
    rowIndex: number;
    hasFragment: boolean;
    settled: boolean;
  };

  type ReaderConfirmation =
    | {
        kind: 'delete-annotation';
        annotation: StoredAnnotation;
        opener: HTMLElement | null;
      }
    | {
        kind: 'delete-bookmark';
        bookmark: StoredReaderLocation;
        source: 'list' | 'current';
        opener: HTMLElement | null;
      }
    | {
        kind: 'open-external-link';
        url: string;
        host: string;
        opener: HTMLElement | null;
      }
    | {
        kind: 'define-word';
        term: string;
        opener: HTMLElement | null;
      };

  let {
    bookUrl,
    bookId,
    title,
    author = null,
    writers = undefined,
    series = null,
    chapterKey = null,
    libraryId = null,
    seriesId = null,
    chapterId = null,
    fileId = null,
    defaultMode = defaultAppearance.mode,
    initialCfi = null,
    initialXPath = null,
    initialPercentage = null,
    initialRemoteAdoption = null,
    onBack,
    onRelocated,
    localProgressErrorMessage = '',
    onSyncLatest,
    syncProgress = true,
    onRetryDownload,
    onMountChange,
    registerBackHandler,
    registerBeforeFlush,
  }: {
    bookUrl: string;
    bookId: string;
    title: string;
    author?: string | null | undefined;
    writers?: readonly string[] | undefined;
    series?: string | null | undefined;
    chapterKey?: string | null | undefined;
    libraryId?: number | null | undefined;
    seriesId?: number | null | undefined;
    chapterId?: number | null | undefined;
    fileId?: number | null | undefined;
    defaultMode?: Appearance['mode'];
    initialCfi?: string | null;
    initialXPath?: string | null;
    initialPercentage?: number | null;
    initialRemoteAdoption?: InitialRemoteAdoption | null;
    onBack: () => void;
    onRelocated: (location: ReaderLocation) => void;
    localProgressErrorMessage?: string;
    onSyncLatest?: ((manual: boolean) => Promise<SyncedLocation | null>) | undefined;
    syncProgress?: boolean | undefined;
    onRetryDownload?: (() => Promise<void>) | undefined;
    onMountChange?: ((mounted: boolean) => void) | undefined;
    registerBackHandler?: (handler: () => boolean) => () => void;
    registerBeforeFlush?: ((flush: () => void) => () => void) | undefined;
  } = $props();

  let readerShell: HTMLElement;
  let readerStage: HTMLDivElement;
  let viewport: HTMLDivElement;
  let pageAnimator: PageTurnAnimator | null = null;
  let columnAnimator: { view: HTMLElement; animator: PageTurnAnimator } | null = null;
  let dragExitedPage = false;
  /** Live neighbouring-column state for the current drag (`undefined` until first move). */
  let dragColumn: LiveColumn | null | undefined = undefined;
  /** Finger offset a released column drag hands to the page turn it triggers. */
  let pendingColumnTurnOffset: number | null = null;
  let marginPointer: { id: number; x: number; y: number; dragged: boolean } | null = null;
  let readerToolbar = $state<HTMLElement | null>(null);
  let topRevealButton = $state<HTMLButtonElement | null>(null);
  let progressRevealButton = $state<HTMLButtonElement | null>(null);
  let cornerBookmarkButton = $state<HTMLButtonElement | null>(null);
  let returnExcursionButton = $state<HTMLButtonElement | null>(null);
  let searchMatchBar = $state<HTMLElement | null>(null);
  let nextMatchButton = $state<HTMLButtonElement | null>(null);
  let session: ReaderSession | null = null;
  let sessionReady = $state(false);
  let controlsVisible = $state(false);
  let settingsVisible = $state(false);
  let tocVisible = $state(false);
  let bookmarksVisible = $state(false);
  let annotationsVisible = $state(false);
  let searchVisible = $state(false);
  let jumpVisible = $state(false);
  let settingsPanel = $state<HTMLElement | null>(null);
  let tocPanel = $state<HTMLElement | null>(null);
  let tocScrollContainer = $state<HTMLElement | null>(null);
  let tocListElement = $state<HTMLUListElement | null>(null);
  let bookmarksPanel = $state<HTMLElement | null>(null);
  let bookmarksScrollContainer = $state<HTMLElement | null>(null);
  let bookmarksListElement = $state<HTMLUListElement | null>(null);
  let annotationsPanel = $state<HTMLElement | null>(null);
  let annotationsScrollContainer = $state<HTMLElement | null>(null);
  let annotationsListElement = $state<HTMLUListElement | null>(null);
  let searchPanel = $state<HTMLElement | null>(null);
  let searchScrollContainer = $state<HTMLElement | null>(null);
  let searchListElement = $state<HTMLOListElement | null>(null);
  let jumpPanel = $state<HTMLElement | null>(null);
  let syncConfirmationPanel = $state<HTMLElement | null>(null);
  let syncConfirmationBody = $state<HTMLDivElement | null>(null);
  let readerConfirmPanel = $state<HTMLElement | null>(null);
  let errorPanel = $state<HTMLElement | null>(null);
  let errorPanelBody = $state<HTMLDivElement | null>(null);
  let activeIllustration = $state<ReaderIllustration | null>(null);
  let imageViewerDialog = $state<HTMLElement | null>(null);
  let activeFootnote = $state.raw<ReaderFootnotePopover | null>(null);
  let footnotePopoverElement = $state<HTMLElement | null>(null);
  let footnotePopoverHeight = $state(0);
  let footnoteOpener: FocusableTarget | null = null;
  let settingsOpener: HTMLElement | null = null;
  let tocOpener: HTMLElement | null = null;
  let bookmarksOpener: HTMLElement | null = null;
  let annotationsOpener: HTMLElement | null = null;
  let searchOpener: HTMLElement | null = null;
  let jumpOpener: HTMLElement | null = null;
  let syncConfirmationOpener: HTMLElement | null = null;
  let errorOpener: HTMLElement | null = null;
  interface ChapterIllustrationLocator {
    baseURI: string | null;
    id: string | null;
    localName: string;
    childPath: number[];
  }

  let imageViewerOpener: FocusableTarget | null = null;
  let imageViewerOpenerLocator: ChapterIllustrationLocator | null = null;
  let errorRestoreReturnControl = false;
  let toc = $state<TocItem[]>([]);
  let spineHrefs = $state<string[]>([]);
  let selectedTocHref = $state<string | null>(null);
  let selectedTocRowIndex = $state(-1);
  let selectedTocCfi = $state<string | null>(null);
  let tocDialogId = 0;
  let tocFocusRequestId = 0;
  let tocSelectionRequestId = 0;
  let pendingTocSelection: TocSelectionOperation | null = null;
  let awaitingPostDisplayRelocation = false;
  let tocRowHeight = $state(TOC_ROW_HEIGHT_PX);
  let typographyRootFontPx = $state(16);
  let typographyTextScaling = $state(1);
  let tocTypographyDirty = true;
  let tocScrollTop = $state(0);
  let tocViewportHeightPx = $state(TOC_FALLBACK_VIEWPORT_HEIGHT_PX);
  let tocListOffsetTop = $state(0);
  let focusedTocIndex = $state(-1);
  let rovingTocIndex = $state(-1);
  let tocHeightsVersion = $state(0);
  const tocHeightCache = new ItemHeightCache();
  const tocSizeTracker = createCardSizeTracker(tocHeightCache, (changes) => {
    if (!destroyed) handleTocHeightsChanged(changes);
  });
  const observeTocRow = (node: HTMLElement, id: string) => tocSizeTracker.observe(node, id);
  let tocVirtualizationFrame: number | null = null;
  let previousDocumentTitle = '';
  let appliedDocumentTitle = '';
  let bookmarks = $state<StoredReaderLocation[]>([]);
  let locationHistory = $state<StoredReaderLocation[]>([]);
  let editingBookmarkId = $state<string | null>(null);
  let bookmarkDraft = $state('');
  let bookmarkMessage = $state('');
  let bookmarkLimitMessage = $state('');
  let annotations = $state<StoredAnnotation[]>([]);
  let storedNoteMetaRaw: string | undefined = undefined;
  const platform = Capacitor.getPlatform?.();
  const androidReader = platform === 'android';
  const nativeReader = Capacitor.isNativePlatform() || androidReader || platform === 'ios';
  let exportMessage = $state('');
  let exportFallback = $state('');
  let bookmarkExportMessage = $state('');
  let bookmarkExportFallback = $state('');
  let includeBookmarksInExport = $state(false);
  let exporting = $state(false);
  let selectionMessage = $state('');
  let selectedText = $state<ReaderSelection | null>(null);
  let selectedTextGroup = $state<HTMLElement | null>(null);
  let visiblePassages = $state<ReaderSelection[]>([]);
  let selectedPassageIndex = $state(0);
  let visiblePassagesStale = false;
  let selectedPassage = $state<ReaderSelection | null>(null);
  let annotationMessage = $state('');
  let editingAnnotationId = $state<string | null>(null);
  let annotationDraft = $state('');
  let annotationLimitMessage = $state('');
  let annotationSortOrder = $state<AnnotationSortOrder>('reading');
  let annotationSearchQuery = $state('');
  let annotationChapterFilter = $state('');
  let annotationNoteFilter = $state<AnnotationNoteFilter>('all');
  let annotationFilterStatusActive = $state(false);
  let bookmarkSortOrder = $state<AnnotationSortOrder>('reading');
  let bookmarkSearchQuery = $state('');
  let bookmarkChapterFilter = $state('');
  let bookmarkFilterStatusActive = $state(false);
  const annotationDrafts = new SvelteMap<string, string>();
  let bookmarksScrollTop = $state(0);
  let bookmarksViewportHeight = $state(PANEL_FALLBACK_VIEWPORT_HEIGHT_PX);
  let bookmarksListOffsetTop = $state(0);
  let bookmarksListGapPx = $state(PANEL_LIST_GAP_PX);
  let focusedBookmarkIndex = $state(-1);
  let bookmarkHeightsVersion = $state(0);
  const bookmarkHeightCache = new ItemHeightCache();
  const bookmarkSizeTracker = createCardSizeTracker(bookmarkHeightCache, (changes) => {
    if (!destroyed) handleBookmarkHeightsChanged(changes);
  });
  const observeBookmarkCard = (node: HTMLElement, id: string) =>
    bookmarkSizeTracker.observe(node, id);

  let annotationsScrollTop = $state(0);
  let annotationsViewportHeight = $state(PANEL_FALLBACK_VIEWPORT_HEIGHT_PX);
  let annotationsListOffsetTop = $state(0);
  let annotationsListGapPx = $state(PANEL_LIST_GAP_PX);
  let focusedAnnotationIndex = $state(-1);
  let annotationHeightsVersion = $state(0);
  const annotationHeightCache = new ItemHeightCache();
  const annotationSizeTracker = createCardSizeTracker(annotationHeightCache, (changes) => {
    if (!destroyed) handleAnnotationHeightsChanged(changes);
  });
  const observeAnnotationCard = (node: HTMLElement, id: string) =>
    annotationSizeTracker.observe(node, id);

  let searchScrollTop = $state(0);
  let searchViewportHeight = $state(PANEL_FALLBACK_VIEWPORT_HEIGHT_PX);
  let searchListOffsetTop = $state(0);
  let searchListGapPx = $state(PANEL_LIST_GAP_PX);
  let focusedSearchIndex = $state(-1);
  let searchHeightsVersion = $state(0);
  const searchHeightCache = new ItemHeightCache();
  const searchSizeTracker = createCardSizeTracker(searchHeightCache, (changes) => {
    if (!destroyed) handleSearchHeightsChanged(changes);
  });
  const observeSearchCard = (node: HTMLElement, id: string) => searchSizeTracker.observe(node, id);

  const bookmarkChapterOptions = $derived(bookmarkChapters(bookmarks));
  const activeBookmarkChapterFilter = $derived(
    bookmarkChapterFilter && bookmarkChapterOptions.includes(bookmarkChapterFilter)
      ? bookmarkChapterFilter
      : '',
  );
  const bookmarkFiltersActive = $derived(
    Boolean(bookmarkSearchQuery.trim()) || Boolean(activeBookmarkChapterFilter),
  );
  const filteredBookmarks = $derived(
    filterBookmarks(bookmarks, {
      query: bookmarkSearchQuery,
      chapter: activeBookmarkChapterFilter,
      sortOrder: bookmarkSortOrder,
    }),
  );

  function resetBookmarksListScroll(): void {
    focusedBookmarkIndex = -1;
    bookmarksScrollTop = 0;
    if (bookmarksScrollContainer) bookmarksScrollContainer.scrollTop = 0;
  }

  function clearBookmarkFilters(restoreSearchFocus = false): void {
    bookmarkSearchQuery = '';
    bookmarkChapterFilter = '';
    resetBookmarksListScroll();
    if (restoreSearchFocus) {
      focusReaderTarget(() => bookmarksPanel, 'bookmark-search');
    }
  }

  const annotationChapterOptions = $derived(annotationChapters(annotations));
  const activeAnnotationChapterFilter = $derived(
    annotationChapterFilter && annotationChapterOptions.includes(annotationChapterFilter)
      ? annotationChapterFilter
      : '',
  );
  const annotationFiltersActive = $derived(
    Boolean(annotationSearchQuery.trim()) ||
      Boolean(activeAnnotationChapterFilter) ||
      annotationNoteFilter !== 'all',
  );
  const filteredAnnotations = $derived(
    filterAnnotations(annotations, {
      query: annotationSearchQuery,
      chapter: activeAnnotationChapterFilter,
      noteFilter: annotationNoteFilter,
      sortOrder: annotationSortOrder,
    }),
  );
  const resolvedBookAuthor = $derived.by(() => {
    const primary = author?.replace(/\s+/g, ' ').trim();
    if (primary) return primary;
    const joined = (writers ?? [])
      .map((writer) => writer.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(', ');
    return joined || null;
  });
  const resolvedBookSeries = $derived(distinctBookSeries({ title, series: series ?? null }));
  const canExportAnnotations = $derived(
    !exporting &&
      (annotationFiltersActive
        ? filteredAnnotations.length > 0
        : filteredAnnotations.length > 0 || (includeBookmarksInExport && bookmarks.length > 0)),
  );

  function resetAnnotationsListScroll(): void {
    focusedAnnotationIndex = -1;
    annotationsScrollTop = 0;
    if (annotationsScrollContainer) annotationsScrollContainer.scrollTop = 0;
  }

  function clearAnnotationFilters(restoreSearchFocus = false): void {
    annotationSearchQuery = '';
    annotationChapterFilter = '';
    annotationNoteFilter = 'all';
    resetAnnotationsListScroll();
    if (restoreSearchFocus) {
      focusReaderTarget(() => annotationsPanel, 'annotation-search');
    }
  }

  const bookmarkLimitText = () => t('reader.bookmarks.limitReached', { max: MAX_BOOKMARKS });
  const annotationLimitText = () => t('reader.annotations.limitReached', { max: MAX_ANNOTATIONS });

  function hasSelectionDraft(): boolean {
    return Boolean((selectedText ?? selectedPassage) && annotationDraft.trim());
  }
  let searchQuery = $state('');
  let searchedQuery = $state('');
  let searched = $state(false);
  let searchResults = $state<ReaderSearchResult[]>([]);
  let searching = $state(false);
  let searchStepping = $state(false);
  let searchScannedChapters = $state(0);
  let searchTotalChapters = $state(0);
  let searchTruncated = $state(false);
  let searchNextCursor = $state<ReaderSearchCursor | null>(null);
  let searchMatchBarVisible = $state(false);
  let activeSearchQuery = $state('');
  let activeSearchMatch = $state<ReaderSearchResult | null>(null);
  let activeSearchStep = $state<ReaderSearchStepOutcome | null>(null);
  let activeSearchLocationCfi: string | null = null;
  let stagedSearchDockFallback: {
    token: symbol;
    visible: boolean;
    query: string;
    match: ReaderSearchResult | null;
    step: ReaderSearchStepOutcome | null;
    locationCfi: string | null;
  } | null = null;
  let searchStatusAnnouncement = $state('');
  let searchReturnTarget = $state<ReaderLinkReturnTarget | null>(null);
  let searchReturnHadLocalNavigation = false;
  let navigationCommittedDuringSearch = false;
  let pendingSearchLocation: ReaderLocation | null = null;
  let pendingSearchOrigin: {
    target: ReaderLinkReturnTarget;
    hadLocalNavigation: boolean;
  } | null = null;
  let suppressSearchPendingDepth = 0;
  let readerSyncMessage = $state('');
  let searchError = $state('');
  let searchController: AbortController | null = null;
  let appearance = $state<Appearance>({ ...defaultAppearance });
  let hasCustomFontSize = $state(false);
  let systemTextScale = $state(resolveDynamicTypeScale());
  let systemUiMode = $state<UiMode>(resolveSystemUiMode());
  // Sepia is its own palette; System follows the OS light/dark mode.
  const resolvedReadingMode = $derived<ResolvedReadingMode>(
    appearance.mode === 'sepia' ? 'sepia' : resolveUiMode(appearance.mode, systemUiMode),
  );
  const resolvedDefaultMode = $derived<ResolvedReadingMode>(
    defaultMode === 'sepia' ? 'sepia' : resolveUiMode(defaultMode, systemUiMode),
  );
  let unsubscribeSystemUiMode: (() => void) | null = null;
  const readerFontSize = $derived(
    hasCustomFontSize ? appearance.fontSize : defaultReaderFontSize(systemTextScale),
  );
  let location = $state<ReaderLocation | null>(null);
  let sessionDirection = $state<ReaderDirection>('ltr');
  let sessionAxis = $state<ReaderAxis>('horizontal');
  type ActiveExcursion = {
    origin: 'jump' | 'link';
    spineIndex: number;
    pageTurns: number;
    scrollDistancePx?: number;
    lastScrollTop?: number | null;
  };

  const SCROLL_SETTLE_DEBOUNCE_MS = 300;
  let scrollSettleTimer: number | null = null;
  let pendingScrolledCommit: {
    location: ReaderLocation;
    session: ReaderSession | null;
    commitProgress: boolean;
    recordHistory: boolean;
  } | null = null;

  let returnStack = $state<StoredReturnLocation[]>([]);
  let excursionControls = $state<HTMLElement | null>(null);
  let linkReturnRevision = 0;
  let activeExcursion: ActiveExcursion | null = null;
  const linkReturnTargets = new SvelteMap<string, ReaderLinkReturnTarget>();
  const excursionEntryOrigins = new SvelteMap<string, 'jump' | 'link'>();
  let pageJumpDraft = $state<string | number | null>(1);
  let percentJumpDraft = $state<string | number | null>(0);
  let jumpError = $state('');
  let scrubPreviewPercent = $state<number | null>(null);
  let scrubbingPointerActive = $state(false);
  let scrubbingPointerMoved = false;
  let scrubPointerStartPercent: number | null = null;
  let pendingPointerReleasePercent: number | null = null;
  let lastInputCommittedPercent: number | null = null;
  let pendingSyncLocation = $state<SyncedLocation | null>(null);
  let readerConfirm = $state<ReaderConfirmation | null>(null);
  let error = $state('');
  let startupOpenFailed = $state(false);
  let retryingReader = $state(false);
  let hideTimer: number | null = null;
  let footerVisible = $state(false);
  let clockLabel = $state('');
  let readingTime = $state.raw<ReadingTimeSnapshot | null>(null);
  let readingTimeController: ReadingTimeController | null = null;
  let readingDirection = $state<ReaderReadingDirection>('ltr');
  type RevealSwipeState = {
    id: number | null;
    pointerType: string;
    x: number;
    y: number;
    maxTravel: number;
    startWallTime: number;
    startEventTime: number | null;
    aborted: boolean;
  };
  let bottomPointerSwipe: RevealSwipeState | null = null;
  let bottomTouchSwipe: RevealSwipeState | null = null;
  let topPointerSwipe: RevealSwipeState | null = null;
  let topTouchSwipe: RevealSwipeState | null = null;
  let handledBottomTouchViaPointer = false;
  let handledTopTouchViaPointer = false;
  let suppressTopRevealClickUntil = 0;
  let appearanceFrame: number | null = null;
  let saveTimer: number | null = null;
  let resumeHandle: PluginListenerHandle | null = null;
  let removeBackHandler: (() => void) | null = null;
  let removeBeforeFlush: (() => void) | null = null;
  let syncingLatest = $state(false);
  let interactiveReaderFocus = $state(false);
  let dialogNativePageKeyFocus = $state(false);
  let shellHeldFocus = false;
  let destroyed = false;
  let localNavigationDuringSession = false;
  let localNavigationRevision = 0;
  let turnInFlight = false;
  let queuedTurnDirection: 'next' | 'previous' | null = null;
  let queuedTurnGeneration = 0;
  let navigationGeneration = 0;
  let jumpOperationGeneration = 0;
  let bookmarksPanelGeneration = 0;
  let annotationsPanelGeneration = 0;
  let searchPanelGeneration = 0;
  let hasCommittedPosition = false;
  let returningFromExcursion = false;
  let pendingReturn: {
    session: ReaderSession;
    attempt: number;
    revision: number;
    linkTarget: ReaderLinkReturnTarget | null;
    stackBeforeReturn: StoredReturnLocation[];
    remaining: StoredReturnLocation[];
    restoreFocusAfterClear: boolean;
  } | null = null;
  let staySupersededReturn = false;
  let recordSyncedLocationOnRestore = false;
  let returnStackModified = false;
  let jumpPanelGeneration = 0;
  let tocPanelGeneration = 0;
  let chromeGeneration = 0;
  let activeBookId = untrack(() => bookId);

  function readingModeLabel(mode: ReadingMode): string {
    if (mode === 'system') return t('common.system');
    if (mode === 'sepia') return t('reader.appearance.modeSepia');
    return mode === 'light' ? t('common.light') : t('common.dark');
  }

  function systemBarsStyleForMode(mode: ReadingColorScheme): SystemBarsStyle {
    return (mode === 'dark' ? 'DARK' : 'LIGHT') as SystemBarsStyle;
  }

  const nativeFeatures = nativeReader
    ? createReaderNativeFeatures({
        hideSystemBars: () => SystemBars.hide({ animation: 'NONE' }),
        showSystemBars: () => SystemBars.show({ animation: 'NONE' }),
        setSystemBarsStyle: (mode) => SystemBars.setStyle({ style: systemBarsStyleForMode(mode) }),
        setReaderChrome: (enabled) => ReaderChrome.setEnabled({ enabled }),
        setPageButtons:
          platform === 'android'
            ? (enabled) => ReaderChrome.setPageButtons?.({ enabled }) ?? Promise.resolve()
            : undefined,
        setStatusBarVisible:
          platform === 'android'
            ? (visible) => ReaderChrome.setStatusBar?.({ visible }) ?? Promise.resolve()
            : (visible) => {
                const options = { bar: 'StatusBar' as SystemBarType, animation: 'NONE' as const };
                return visible ? SystemBars.show(options) : SystemBars.hide(options);
              },
        setOrientation:
          platform === 'android'
            ? (orientation) => ReaderChrome.setOrientation?.({ orientation }) ?? Promise.resolve()
            : undefined,
        setVolumeButtons: (enabled) => VolumeButtons.setEnabled({ enabled }),
        setKeepAwake: (enabled) => KeepAwake.setEnabled({ enabled }),
      })
    : null;

  // Opening the reader controls also shows the system status bar (time, battery,
  // notifications). The viewport top is pinned meanwhile so the page never reflows.
  const statusBarReveal = nativeFeatures
    ? createStatusBarReveal({
        apply: (visible) => nativeFeatures.setStatusBarVisible(visible),
        lock: () => {
          if (!readerShell || !viewport) return;
          readerShell.style.setProperty('--reader-viewport-top', `${viewport.offsetTop}px`);
        },
        unlock: () => {
          readerShell?.style.removeProperty('--reader-viewport-top');
          // Releasing the pin grows the viewport by the status-bar height;
          // sync now so a resize deferred behind a page turn is applied
          // instead of stranding the EPUB iframe at the pinned size.
          session?.syncViewportLayout?.();
        },
      })
    : null;

  const preferenceKeys = $derived(readerPreferenceKeys(bookId));
  const nativePageButtonsEnabled = $derived(
    !startupOpenFailed &&
      (hasOpenReaderPanel() ? !dialogNativePageKeyFocus : !interactiveReaderFocus),
  );

  function hasDialogNativePageKeyFocus(): boolean {
    if (typeof document === 'undefined') return false;
    const panel = activeReaderModal()?.panel;
    const active = document.activeElement;
    if (!panel || !(active instanceof Element) || !panel.contains(active)) {
      return false;
    }
    return Boolean(active.closest(DIALOG_NATIVE_PAGE_KEY_SELECTOR));
  }

  function syncInteractiveReaderFocus(): void {
    if (destroyed) return;
    shellHeldFocus = Boolean(
      readerShell &&
      typeof document !== 'undefined' &&
      document.activeElement instanceof Node &&
      readerShell.contains(document.activeElement),
    );
    interactiveReaderFocus = hasInteractiveReaderFocus(null, viewport);
    dialogNativePageKeyFocus = hasDialogNativePageKeyFocus();
  }

  function blurIfFocusedInside(container: HTMLElement | null): void {
    if (
      container &&
      typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement &&
      container.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  }

  function handleFocusTransition(event?: Event): void {
    if (destroyed) return;
    if (event?.type !== 'focusout') {
      syncInteractiveReaderFocus();
    }
    queueMicrotask(syncInteractiveReaderFocus);
  }

  onMount(async () => {
    onMountChange?.(true);
    previousDocumentTitle = document.title;
    appliedDocumentTitle = `${title} · Turnleaf`;
    document.title = appliedDocumentTitle;
    if (registerBackHandler) removeBackHandler = registerBackHandler(handleBackButton);
    if (registerBeforeFlush) removeBeforeFlush = registerBeforeFlush(flushPendingReaderState);
    window.addEventListener('keydown', handleKeyboardNavigation);
    window.addEventListener('turnleafDynamicType', handleDynamicTypeChange);
    systemTextScale = resolveDynamicTypeScale();
    systemUiMode = resolveSystemUiMode();
    unsubscribeSystemUiMode = subscribeSystemUiMode(handleSystemUiModeChange);
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focusin', handleFocusTransition);
    window.addEventListener('focusout', handleFocusTransition);
    window.addEventListener('blur', handleFocusTransition);
    window.addEventListener('turnleafVolumeButton', handleVolumeButton);
    window.addEventListener('turnleafPageButton', handlePageButton);
    readerShell.addEventListener('pointerdown', trackMarginPointer);
    readerShell.addEventListener('pointermove', trackMarginDrag);
    readerShell.addEventListener('pointercancel', trackMarginDrag);
    readerShell.addEventListener('click', handleMarginClick);
    syncInteractiveReaderFocus();
    const requestedBookId = bookId;
    const requestedKeys = readerPreferenceKeys(requestedBookId);
    const requestedReturnStackKey = returnStackPreferenceKey(requestedBookId);
    const preferences = await getPreferences([
      'appearance',
      requestedKeys.bookmarks,
      requestedKeys.history,
      requestedKeys.annotations,
      requestedKeys.noteMeta,
      requestedReturnStackKey,
    ]);
    if (destroyed) return;
    const saved = preferences.get('appearance');
    appearance = saved ? parseAppearance(saved) : { ...defaultAppearance, mode: defaultMode };
    hasCustomFontSize = saved ? appearance.fontSize !== defaultAppearance.fontSize : false;
    bookmarks = parseBookmarks(preferences.get(requestedKeys.bookmarks) ?? null);
    locationHistory = parseLocationHistory(preferences.get(requestedKeys.history) ?? null);
    annotations = parseAnnotations(preferences.get(requestedKeys.annotations) ?? null);
    storedNoteMetaRaw = preferences.get(requestedKeys.noteMeta);
    returnStack = parseReturnStack(preferences.get(requestedReturnStackKey) ?? null);
    if (bookId !== requestedBookId) {
      await syncReaderPreferencesForBook(bookId);
      if (destroyed) return;
    }
    const chromeEnabling = enableNativeReaderChrome();
    try {
      await openReaderSession();
    } catch (cause) {
      if (destroyed || nativeFeatures?.isSuperseded()) return;
      startupOpenFailed = true;
      session?.destroy();
      session = null;
      sessionReady = false;
      openReaderError(
        hasMessageDescriptor(cause)
          ? translateDescriptor(cause.descriptor)
          : t('reader.error.epubOpenFailed'),
      );
      await restoreNativeReaderChrome();
      return;
    }

    await Promise.all([chromeEnabling, listenForReaderResume()]);
  });

  function readCurrentScrollMetrics(
    activeSession: ReaderSession | null = session,
  ): { scrollTop: number; viewportHeight: number } | null {
    const fromSession = activeSession?.getScrollMetrics?.();
    if (fromSession && fromSession.viewportHeight > 0) {
      return fromSession;
    }
    const container = viewport?.querySelector<HTMLElement>('.epub-container') ?? viewport ?? null;
    if (!container) return fromSession ?? null;
    const viewportHeight =
      container.clientHeight || container.getBoundingClientRect?.().height || 0;
    const scrollTop = Number.isFinite(container.scrollTop) ? container.scrollTop : 0;
    if (viewportHeight > 0) {
      return { scrollTop, viewportHeight };
    }
    return fromSession ?? null;
  }

  function createExcursion(
    origin: 'jump' | 'link',
    spineIndex: number,
    activeSession: ReaderSession | null = session,
  ): ActiveExcursion {
    const metrics = readCurrentScrollMetrics(activeSession);
    return {
      origin,
      spineIndex,
      pageTurns: 0,
      scrollDistancePx: 0,
      lastScrollTop: metrics?.scrollTop ?? null,
    };
  }

  function scheduleScrolledLocationCommit(
    next: ReaderLocation,
    activeSession: ReaderSession | null,
    commitProgress: boolean,
    recordHistory: boolean,
  ): void {
    const priorCommitProgress = pendingScrolledCommit?.commitProgress ?? false;
    const priorRecordHistory = pendingScrolledCommit?.recordHistory ?? false;
    pendingScrolledCommit = {
      location: next,
      session: activeSession,
      commitProgress: priorCommitProgress || commitProgress,
      recordHistory: priorRecordHistory || recordHistory,
    };
    if (scrollSettleTimer !== null) {
      window.clearTimeout(scrollSettleTimer);
    }
    scrollSettleTimer = window.setTimeout(() => {
      scrollSettleTimer = null;
      flushPendingScrolledCommit();
    }, SCROLL_SETTLE_DEBOUNCE_MS);
  }

  function flushPendingScrolledCommit(): void {
    if (scrollSettleTimer !== null) {
      window.clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }
    const pending = pendingScrolledCommit;
    pendingScrolledCommit = null;
    if (!pending) return;
    if (pending.commitProgress) {
      commitLocationProgress(pending.location, pending.session);
    }
    if (pending.recordHistory) {
      recordHistoryLocation(pending.location);
    }
  }

  async function openReaderSession(restoreOverride?: {
    cfi?: string | null;
    xpath?: string | null;
    percentage?: number | null;
  }): Promise<void> {
    linkReturnRevision += 1;
    navigationGeneration += 1;
    turnInFlight = false;
    queuedTurnDirection = null;
    sessionDirection = 'ltr';
    sessionAxis = 'horizontal';
    readingDirection = 'ltr';
    const targetBookUrl = bookUrl;
    const nextSession = new ReaderSession(targetBookUrl, title);
    session = nextSession;
    spineHrefs = [];
    selectedTocHref = null;
    selectedTocRowIndex = -1;
    selectedTocCfi = null;
    tocSelectionRequestId += 1;
    pendingTocSelection = null;
    awaitingPostDisplayRelocation = false;
    nextSession.updateHighlights(annotations);
    if (activeSearchMatch?.cfi) {
      nextSession.setSearchHighlight?.(activeSearchMatch.cfi);
    }
    pendingReturn = null;
    staySupersededReturn = false;
    activeExcursion = null;
    recordSyncedLocationOnRestore = false;
    let initialRestoreSettled = false;
    let seedPendingOnRestore = false;
    let restoredPosition = false;
    const pendingInitialRemoteAdoption = initialRemoteAdoption;
    nextSession.setInitialRestoreFallback?.(pendingInitialRemoteAdoption?.fallback ?? null);
    nextSession.setExternalLinkHandler?.((url, opener) => {
      if (!destroyed && session === nextSession) requestExternalLink(url, opener);
    });
    nextSession.setSwipeDragHandler?.((drag) => handleSwipeDrag(drag, nextSession));
    const restoreCfi = restoreOverride ? (restoreOverride.cfi ?? null) : initialCfi;
    const restoreXPath = restoreOverride ? (restoreOverride.xpath ?? null) : initialXPath;
    const restorePercentage = restoreOverride
      ? (restoreOverride.percentage ?? null)
      : initialPercentage;
    const restored = await nextSession.open(
      viewport,
      restoreCfi,
      restoreXPath,
      restorePercentage,
      readerAppearance(),
      (next, origin, returnTarget) => {
        if (destroyed || session !== nextSession) return;
        const previous = location;
        if (previous?.cfi !== next.cfi || origin !== 'restore') {
          dismissFootnotePopover(false);
        }
        if (previous?.cfi !== next.cfi && !(origin === 'restore' && annotationsVisible)) {
          if (!hasSelectionDraft()) {
            selectedText = null;
            selectedPassage = null;
          } else if (!selectedText && selectedPassage) {
            selectedText = selectedPassage;
            selectedPassage = null;
          }
        }
        const isDirectNavigation = origin === 'page' || origin === 'jump' || origin === 'return';
        const activePendingToc =
          isDirectNavigation &&
          pendingTocSelection &&
          ownsTocSelection(pendingTocSelection) &&
          matchesPendingTocSection(pendingTocSelection.href, next.href)
            ? pendingTocSelection
            : null;
        if (activePendingToc) {
          if (activePendingToc.hasFragment) {
            selectedTocHref = activePendingToc.href;
            selectedTocRowIndex = activePendingToc.rowIndex;
            selectedTocCfi = next.cfi;
          } else {
            selectedTocHref = null;
            selectedTocRowIndex = -1;
            selectedTocCfi = null;
          }
          activePendingToc.settled = true;
          awaitingPostDisplayRelocation = false;
        } else if (
          isDirectNavigation &&
          awaitingPostDisplayRelocation &&
          selectedTocHref !== null &&
          canonicalSectionHref(next.href) === canonicalSectionHref(selectedTocHref)
        ) {
          selectedTocCfi = next.cfi;
          awaitingPostDisplayRelocation = false;
        } else if (selectedTocHref !== null && next.cfi !== selectedTocCfi) {
          selectedTocHref = null;
          selectedTocRowIndex = -1;
          selectedTocCfi = null;
          awaitingPostDisplayRelocation = false;
        }
        if (next.direction) sessionDirection = next.direction;
        if (next.axis) sessionAxis = next.axis;
        const resolvedNext = resolveLocationWithChapterLabel(next, nextSession);
        location = resolvedNext;
        readingDirection =
          nextSession.readingDirection?.() ?? resolvedNext.direction ?? sessionDirection;
        if (!scrubbingPointerActive && !(origin === 'jump' && hasFocusedProgressScrubber())) {
          scrubPreviewPercent = null;
        }
        if (annotationsVisible) {
          if (selectedText !== null) {
            visiblePassages = [];
            selectedPassageIndex = 0;
            visiblePassagesStale = true;
          } else {
            refreshVisiblePassages();
          }
        }
        updateDocumentTitle();
        if (origin === 'restore') {
          if (!nextSession.hasPendingNavigation?.('return')) {
            pendingReturn = null;
            if (staySupersededReturn) {
              staySupersededReturn = false;
              commitLocationProgress(resolvedNext, nextSession);
              recordHistoryLocation(resolvedNext);
            }
          }
          if (pendingSearchLocation !== null) {
            pendingSearchLocation = resolvedNext;
          }
          if (recordSyncedLocationOnRestore) {
            recordSyncedLocationOnRestore = false;
            recordHistoryLocation(resolvedNext);
          }
          if (initialRestoreSettled && seedPendingOnRestore) {
            seedPendingOnRestore = false;
            if (restoredPosition) {
              recordHistoryLocation(resolvedNext);
            }
            reconcileReturnStackWithLocation(resolvedNext.cfi, resolvedNext.href);
            if (returnStack.length > 0 && activeExcursion === null) {
              activeExcursion = createExcursion('link', resolvedNext.spineIndex, nextSession);
            }
          }
          return;
        }
        if (origin === 'search') {
          flushPendingScrolledCommit();
          seedPendingOnRestore = false;
          recordSyncedLocationOnRestore = false;
          if (!nextSession.hasPendingNavigation?.('return')) {
            pendingReturn = null;
            staySupersededReturn = false;
          }
          if (suppressSearchPendingDepth === 0) {
            if (!searchReturnTarget && pendingSearchOrigin) {
              searchReturnTarget = pendingSearchOrigin.target;
              searchReturnHadLocalNavigation = pendingSearchOrigin.hadLocalNavigation;
              navigationCommittedDuringSearch = false;
              pendingSearchOrigin = null;
            }
            pendingSearchLocation = resolvedNext;
            localNavigationDuringSession = true;
            localNavigationRevision += 1;
          }
          return;
        }
        if (origin === 'link') {
          linkReturnRevision += 1;
          navigationGeneration += 1;
        } else if (origin === 'jump' || origin === 'page') {
          linkReturnRevision += 1;
        }
        seedPendingOnRestore = false;
        recordSyncedLocationOnRestore = false;
        pendingSearchLocation = null;
        localNavigationDuringSession = true;
        localNavigationRevision += 1;
        if (origin === 'jump' || origin === 'link') {
          flushPendingScrolledCommit();
          if (!nextSession.hasPendingNavigation?.('return')) {
            pendingReturn = null;
            staySupersededReturn = false;
          }
          const isUnreadAtStart =
            origin === 'jump' &&
            !hasCommittedPosition &&
            returnStack.length === 0 &&
            previous !== null &&
            previous.percentage <= 0;
          const originPercentage = previous ? { percentage: previous.percentage } : {};
          const originTarget: StoredReturnLocation | null = returnTarget
            ? { cfi: returnTarget.cfi, href: returnTarget.href, ...originPercentage }
            : previous
              ? { cfi: previous.cfi, href: previous.href, ...originPercentage }
              : null;
          if (isUnreadAtStart || !originTarget?.cfi) {
            commitLocationProgress(resolvedNext, nextSession);
            recordHistoryLocation(resolvedNext);
          } else {
            if (previous) {
              locationHistory = recordLocation(
                locationHistory,
                readerLocation(previous),
                undefined,
                t('reader.bookmarks.currentPage'),
              );
            }
            const isSameJumpCfi = origin === 'jump' && originTarget.cfi === next.cfi;
            if (!isSameJumpCfi) {
              const existingReturnOrigin = returnStack.find(
                (entry) => entry.cfi === originTarget.cfi,
              );
              const originKey = returnLocationKey(existingReturnOrigin ?? originTarget);
              excursionEntryOrigins.set(originKey, origin);
              if (origin === 'link' && returnTarget) {
                linkReturnTargets.set(originKey, returnTarget);
              }
              activeExcursion = createExcursion(origin, next.spineIndex, nextSession);
              if (!existingReturnOrigin) {
                setReturnStack(pushReturnLocation(returnStack, originTarget));
              }
            }
            recordHistoryLocation(resolvedNext);
          }
          if (origin === 'link') showControls();
          return;
        }
        if (origin === 'page') {
          const isScrolled = appearance.flow === 'scrolled';
          if (returnStack.length === 0) {
            if (isScrolled) {
              scheduleScrolledLocationCommit(resolvedNext, nextSession, true, true);
              return;
            }
            commitLocationProgress(resolvedNext, nextSession);
          } else {
            const excursionOrigin = activeExcursion?.origin ?? 'link';
            const baseSpineIndex =
              activeExcursion?.spineIndex ?? previous?.spineIndex ?? resolvedNext.spineIndex;
            const previousTurns = activeExcursion?.pageTurns ?? 0;
            const movedPage =
              !previous ||
              previous.cfi !== resolvedNext.cfi ||
              previous.pageIndex !== resolvedNext.pageIndex ||
              previous.spineIndex !== resolvedNext.spineIndex;
            const nextTurns = movedPage ? previousTurns + 1 : previousTurns;
            if (isScrolled) {
              const scrollMetrics = readCurrentScrollMetrics(nextSession);
              if (resolvedNext.spineIndex !== baseSpineIndex) {
                clearExcursionReturnStack(nextSession);
                scheduleScrolledLocationCommit(resolvedNext, nextSession, true, true);
                return;
              }
              if (scrollMetrics && scrollMetrics.viewportHeight > 0) {
                const prevScrollTop = activeExcursion?.lastScrollTop ?? null;
                const deltaPx =
                  prevScrollTop !== null ? Math.abs(scrollMetrics.scrollTop - prevScrollTop) : 0;
                const nextScrollDistancePx = (activeExcursion?.scrollDistancePx ?? 0) + deltaPx;
                if (nextScrollDistancePx > scrollMetrics.viewportHeight * 2) {
                  clearExcursionReturnStack(nextSession);
                  scheduleScrolledLocationCommit(resolvedNext, nextSession, true, true);
                  return;
                }
                activeExcursion = {
                  origin: excursionOrigin,
                  spineIndex: baseSpineIndex,
                  pageTurns: previousTurns,
                  scrollDistancePx: nextScrollDistancePx,
                  lastScrollTop: scrollMetrics.scrollTop,
                };
                scheduleScrolledLocationCommit(resolvedNext, nextSession, false, true);
                return;
              }
              if (nextTurns > 2) {
                clearExcursionReturnStack(nextSession);
                scheduleScrolledLocationCommit(resolvedNext, nextSession, true, true);
                return;
              }
              activeExcursion = {
                origin: excursionOrigin,
                spineIndex: baseSpineIndex,
                pageTurns: nextTurns,
                scrollDistancePx: activeExcursion?.scrollDistancePx ?? 0,
                lastScrollTop: activeExcursion?.lastScrollTop ?? null,
              };
              scheduleScrolledLocationCommit(resolvedNext, nextSession, false, true);
              return;
            }
            if (resolvedNext.spineIndex !== baseSpineIndex || nextTurns > 2) {
              clearExcursionReturnStack(nextSession);
              commitLocationProgress(resolvedNext, nextSession);
            } else {
              activeExcursion = {
                origin: excursionOrigin,
                spineIndex: baseSpineIndex,
                pageTurns: nextTurns,
              };
            }
          }
          recordHistoryLocation(resolvedNext);
          return;
        }
        if (origin === 'return') {
          flushPendingScrolledCommit();
          if (staySupersededReturn) {
            staySupersededReturn = false;
            pendingReturn = null;
            commitLocationProgress(resolvedNext, nextSession);
            recordHistoryLocation(resolvedNext);
            return;
          }
          const settlingReturn = pendingReturn;
          pendingReturn = null;
          if (settlingReturn) {
            settlePendingReturn(settlingReturn);
          }
          recordHistoryLocation(resolvedNext);
        }
      },
      handleReaderTap,
      (selection) => {
        if (destroyed) return;
        if (selection) {
          dismissFootnotePopover(false);
          selectionMessage = '';
          if (!hasSelectionDraft()) {
            selectedText = selection;
          }
        } else if (!annotationsVisible && !hasSelectionDraft()) {
          selectedText = null;
        }
      },
      handleKeyboardNavigation,
      (illustration, opener) => openImageViewer(illustration, opener),
      handleFocusTransition,
      (popover, opener) => handleFootnotePopover(popover, opener),
    );
    if (!destroyed && session === nextSession) {
      let adoptedInitialRemote = false;
      if (pendingInitialRemoteAdoption) {
        const hasRemoteTarget = Boolean(
          initialXPath || (typeof initialPercentage === 'number' && initialPercentage > 0),
        );
        const usedFallback = nextSession.didUseInitialRestoreFallback?.() === true;
        const remoteRestored =
          (hasRemoteTarget || pendingInitialRemoteAdoption.fallback === null) &&
          restored !== false &&
          !usedFallback;
        if (remoteRestored) {
          const navigationRevisionBeforeAccept = localNavigationRevision;
          const restoreLinkRevision = linkReturnRevision;
          const stillOwnsRestore = () =>
            !destroyed &&
            session === nextSession &&
            localNavigationRevision === navigationRevisionBeforeAccept &&
            linkReturnRevision === restoreLinkRevision &&
            !hasPendingReaderNavigation(nextSession);
          const currentLocationForAccept: ReaderLocation | null = location;
          const resolvedRemoteCfi = currentLocationForAccept?.cfi || undefined;
          adoptedInitialRemote = await pendingInitialRemoteAdoption.accept(resolvedRemoteCfi);
          if (adoptedInitialRemote && stillOwnsRestore()) {
            pendingReturn = null;
            staySupersededReturn = false;
            setReturnStack([]);
          }
        } else {
          pendingInitialRemoteAdoption.abort?.();
          if (!usedFallback && pendingInitialRemoteAdoption.fallback) {
            const fallback = pendingInitialRemoteAdoption.fallback;
            suppressSearchPendingDepth += 1;
            try {
              let fallbackRestored = false;
              if (fallback.cfi) {
                fallbackRestored =
                  (await nextSession.displayCfi?.(fallback.cfi, 'search').catch(() => false)) ===
                  true;
              }
              if (!fallbackRestored && fallback.xpath) {
                fallbackRestored =
                  (await nextSession.displayServerLocation?.(fallback.xpath).catch(() => false)) ===
                  true;
              }
              if (
                !fallbackRestored &&
                typeof fallback.percentage === 'number' &&
                fallback.percentage > 0
              ) {
                await nextSession.displayServerPercentage?.(fallback.percentage).catch(() => false);
              }
            } finally {
              suppressSearchPendingDepth = Math.max(0, suppressSearchPendingDepth - 1);
            }
          }
        }
      }
      if (destroyed || session !== nextSession) return;
      if (typeof nextSession.getDirection === 'function') {
        sessionDirection = nextSession.getDirection();
      }
      if (typeof nextSession.getAxis === 'function') {
        sessionAxis = nextSession.getAxis();
      }
      sessionReady = true;
      readingDirection = nextSession.readingDirection?.() ?? sessionDirection;
      initialRestoreSettled = true;
      restoredPosition =
        Boolean(restored) ||
        adoptedInitialRemote ||
        nextSession.didRestoreInitialFallbackPosition?.() === true;
      if (restoredPosition) {
        hasCommittedPosition = true;
      }
      const currentLocation: ReaderLocation | null = location;
      if (currentLocation) {
        if (restoredPosition) {
          recordHistoryLocation(currentLocation);
        }
        if (!adoptedInitialRemote) {
          reconcileReturnStackWithLocation(currentLocation.cfi, currentLocation.href);
          if (returnStack.length > 0 && activeExcursion === null) {
            activeExcursion = createExcursion('link', currentLocation.spineIndex, nextSession);
          }
        }
      } else {
        seedPendingOnRestore = true;
      }
      const nextToc = nextSession.tableOfContents();
      const nextSpineHrefs = nextSession.spineHrefs?.() ?? [];
      toc = nextToc;
      spineHrefs = nextSpineHrefs;
      startReadingTime(nextSession, nextSpineHrefs);
      const backfilled = backfillLegacyAnnotations(
        annotations,
        nextSession,
        nextToc,
        nextSpineHrefs,
      );
      if (backfilled.changed) {
        annotations = backfilled.annotations;
        queuePreference(preferenceKeys.annotations, serializeAnnotations(annotations));
        queueCurrentBookNoteMeta(preferenceKeys.noteMeta);
      }
      const backfilledBookmarks = backfillLegacyLocations(
        bookmarks,
        nextSession,
        nextToc,
        nextSpineHrefs,
      );
      if (backfilledBookmarks.changed) {
        bookmarks = backfilledBookmarks.locations;
        queuePreference(preferenceKeys.bookmarks, serializeLocations(bookmarks));
      }
      const backfilledHistory = backfillLegacyLocations(
        locationHistory,
        nextSession,
        nextToc,
        nextSpineHrefs,
      );
      if (backfilledHistory.changed) {
        locationHistory = backfilledHistory.locations;
        queuePreference(preferenceKeys.history, serializeLocations(locationHistory));
      }
      updateDocumentTitle();
      syncInteractiveReaderFocus();
    }
  }

  async function enableNativeReaderChrome(): Promise<void> {
    if (!nativeFeatures || destroyed) return;
    syncInteractiveReaderFocus();
    try {
      await nativeFeatures.enable(
        appearance.keepAwake,
        appearance.volumeButtons && !hasOpenReaderPanel(),
        nativePageButtonsEnabled,
        readingColorScheme(resolvedReadingMode),
      );
    } catch {
      // Native reader chrome is optional; the reader itself should keep working.
    }
  }

  async function restoreNativeReaderChrome(): Promise<void> {
    await nativeFeatures?.restore(readingColorScheme(resolvedDefaultMode));
  }

  async function listenForReaderResume(): Promise<void> {
    if (!nativeFeatures || destroyed || resumeHandle) return;

    try {
      let backgrounded = false;
      const handle = await App.addListener('appStateChange', ({ isActive }) => {
        if (destroyed) return;
        if (!isActive) {
          backgrounded = true;
          flushPendingReaderState();
          return;
        }
        if (!backgrounded) return;
        backgrounded = false;
        queueMicrotask(() => {
          if (!destroyed) void syncLatestLocation(false);
        });
      });
      if (destroyed) {
        await handle.remove();
        return;
      }
      resumeHandle = handle;
    } catch {
      // Resume syncing is optional; the reader itself should keep working.
    }
  }

  $effect(() => {
    const nextBookId = bookId;
    if (nextBookId === activeBookId) return;
    activeBookId = nextBookId;
    dismissFootnotePopover(false);
    includeBookmarksInExport = false;
    bookmarkFilterStatusActive = false;
    annotationFilterStatusActive = false;
    bookmarkExportMessage = '';
    bookmarkExportFallback = '';
    exportMessage = '';
    exportFallback = '';
    void syncReaderPreferencesForBook(nextBookId);
  });

  $effect(() => {
    if (!bookmarksVisible) {
      bookmarkFilterStatusActive = false;
    } else if (bookmarkFiltersActive) {
      bookmarkFilterStatusActive = true;
    }
  });

  $effect(() => {
    if (!annotationsVisible) {
      annotationFilterStatusActive = false;
    } else if (annotationFiltersActive) {
      annotationFilterStatusActive = true;
    }
  });

  $effect(() => {
    if (!nativeFeatures) return;
    void nativeFeatures.setVolumeButtons(appearance.volumeButtons && !hasOpenReaderPanel());
  });

  $effect.pre(() => {
    if (!nativeFeatures) return;
    void nativeFeatures.setPageButtons(nativePageButtonsEnabled);
  });

  $effect(() => {
    // Rotation resizes the viewport; the session's resize handling keeps the reading position.
    const orientation = appearance.orientation;
    untrack(() => void nativeFeatures?.setOrientation(orientation));
  });

  $effect(() => {
    const revealStatusBar = controlsVisible && sessionReady;
    untrack(() => statusBarReveal?.set(revealStatusBar));
  });

  function startReadingTime(target: ReaderSession, hrefs: string[]): void {
    readingTimeController?.dispose();
    readingTimeController = null;
    readingTime = null;
    if (hrefs.length === 0 || typeof target.countSectionWords !== 'function') return;
    const controller = createReadingTimeController({
      bookId,
      fileId,
      spineHrefs: hrefs,
      countSection: (spineIndex, signal) => target.countSectionWords(spineIndex, signal),
      loadPreferences: (keys) => getPreferences(keys),
      savePreference: (key, value) => {
        void setPreferences(new Map([[key, value]])).catch(() => undefined);
      },
      onChange: (snapshot) => {
        if (readingTimeController === controller) readingTime = snapshot;
      },
    });
    readingTimeController = controller;
    void controller.start();
  }

  $effect(() => {
    const current = location;
    if (!current) return;
    const paginated = appearance.flow === 'paginated';
    untrack(() =>
      readingTimeController?.observe(
        {
          spineIndex: current.spineIndex,
          pageIndex: current.pageIndex,
          pageCount: current.pageCount,
        },
        paginated,
      ),
    );
  });

  $effect(() => {
    // Page timing only counts uninterrupted reading.
    const paused = controlsVisible || hasOpenReaderPanel();
    untrack(() => (paused ? readingTimeController?.interrupt() : readingTimeController?.resume()));
  });

  $effect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') readingTimeController?.interrupt();
      else if (!controlsVisible && !hasOpenReaderPanel()) readingTimeController?.resume();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  });

  function formatTimeLeft(value: TimeLeft | null): string | null {
    if (!value) return null;
    if (value.hours === 0 && value.minutes === 0) return t('reader.timeLeft.lessThanMinute');
    if (value.hours === 0) return t('reader.timeLeft.minutes', { minutes: value.minutes });
    return t('reader.timeLeft.hoursMinutes', { hours: value.hours, minutes: value.minutes });
  }

  const progressDetailLabel = $derived.by(() => {
    const display = appearance.progressDisplay;
    if (display === 'page' || !location) return null;
    const position = location;
    const snapshot = readingTime;
    if (!snapshot) return t('reader.timeLeft.calculating');
    const words =
      display === 'chapterTime'
        ? wordsLeftInChapter(position, snapshot.counts)
        : wordsLeftInBook(position, snapshot.counts);
    const formatted = formatTimeLeft(timeLeft(words, snapshot.wordsPerMinute));
    if (!formatted) return t('reader.timeLeft.calculating');
    return display === 'chapterTime'
      ? t('reader.timeLeft.chapter', { time: formatted })
      : t('reader.timeLeft.book', { time: formatted });
  });

  /*
   * "Always" keeps the subtle reading details in the bottom margin while reading. The bar
   * would sit over the page's last lines, so it stays tap-to-show. The search dock takes
   * over the bottom of the screen, as it does for a tapped footer.
   */
  const footerAlwaysShown = $derived(
    appearance.footerStyle === 'subtle' &&
      appearance.footerVisibility === 'always' &&
      !searchMatchBarVisible,
  );
  const footerShown = $derived(footerVisible || footerAlwaysShown);

  function cycleProgressDisplay(): void {
    updateFooterDisplay({ progressDisplay: nextProgressDisplay(appearance.progressDisplay) });
  }

  $effect(() => {
    // The footer clock only ticks while it is on screen.
    if (
      !footerShown ||
      controlsVisible ||
      !appearance.showClock ||
      appearance.footerLeft !== 'clock'
    ) {
      return;
    }
    const locale = getResolvedLocale();
    return startMinuteTicker((now) => {
      clockLabel = formatReaderClock(now, locale);
    });
  });

  $effect(() => {
    void controlsVisible;
    void footerVisible;
    void selectedText;
    void returnStack.length;
    void searchMatchBarVisible;
    void sessionReady;
    void hasOpenReaderPanel();
    void tick().then(syncInteractiveReaderFocus);
  });

  $effect(() => {
    const anyVirtualPanelOpen =
      tocVisible || bookmarksVisible || annotationsVisible || searchVisible;
    if (!anyVirtualPanelOpen) {
      return;
    }

    const handleTypographyChange = () => {
      tocTypographyDirty = true;
      refreshTocRowHeight(tocVisible && tocVirtualized);
      if (tocVisible && tocVirtualized) {
        updateTocVirtualWindow();
      }
      if (bookmarksVisible) {
        syncBookmarksVirtualMetrics(true);
      }
      if (annotationsVisible) {
        syncAnnotationsVirtualMetrics(true);
      }
      if (searchVisible) {
        syncSearchVirtualMetrics(true);
      }
    };

    const mutationObserver =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(handleTypographyChange)
        : null;
    if (typeof document !== 'undefined') {
      mutationObserver?.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style', 'class', 'data-theme'],
      });
    }

    const handleResize = () => {
      tocTypographyDirty = true;
      refreshTocRowHeight(false);
      if (tocVisible && tocVirtualized) {
        scheduleTocVirtualWindow();
      }
      if (bookmarksVisible) {
        syncBookmarksVirtualMetrics(true);
      }
      if (annotationsVisible) {
        syncAnnotationsVirtualMetrics(true);
      }
      if (searchVisible) {
        syncSearchVirtualMetrics(true);
      }
    };
    window.addEventListener('resize', handleResize);

    return () => {
      mutationObserver?.disconnect();
      window.removeEventListener('resize', handleResize);
    };
  });

  $effect(() => {
    if (!tocVisible || !tocVirtualized || !tocScrollContainer) {
      return;
    }
    const container = tocScrollContainer;
    const listElement = tocListElement;
    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            tocTypographyDirty = true;
            scheduleTocVirtualWindow();
          })
        : null;
    resizeObserver?.observe(container);
    if (listElement) resizeObserver?.observe(listElement);

    return () => {
      resizeObserver?.disconnect();
    };
  });

  $effect(() => {
    tocHeightCache.prune(tocRowEntities.map((entry) => entry.id));
  });

  $effect(() => {
    bookmarkHeightCache.prune(bookmarks.map((entry) => entry.id));
  });

  $effect(() => {
    annotationHeightCache.prune(annotations.map((entry) => entry.id));
  });

  $effect(() => {
    searchHeightCache.prune(virtualSearchItems.map((entry) => entry.id));
  });

  $effect(() => {
    if (!searchVisible || !searchScrollContainer) return;
    void searchError;
    void searching;
    void searched;
    void searchTruncated;
    void searchNextCursor;
    void searchResults.length;
    const scrollContainer = searchScrollContainer;
    const listElement = searchListElement;
    void tick().then(() => syncSearchVirtualMetrics(true));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncSearchVirtualMetrics(true));
    observer.observe(scrollContainer);
    if (listElement) observer.observe(listElement);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (!bookmarksVisible || !bookmarksScrollContainer) return;
    void bookmarkLimitMessage;
    void bookmarkExportMessage;
    void bookmarkExportFallback;
    void bookmarks.length;
    void filteredBookmarks.length;
    void bookmarkFiltersActive;
    const scrollContainer = bookmarksScrollContainer;
    const listElement = bookmarksListElement;
    void tick().then(() => syncBookmarksVirtualMetrics(true));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncBookmarksVirtualMetrics(true));
    observer.observe(scrollContainer);
    if (listElement) observer.observe(listElement);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (!annotationsVisible || !annotationsScrollContainer) return;
    void selectedText;
    void visiblePassages.length;
    void annotationLimitMessage;
    void exportMessage;
    void exportFallback;
    void includeBookmarksInExport;
    void bookmarks.length;
    void annotations.length;
    void filteredAnnotations.length;
    void annotationFiltersActive;
    const scrollContainer = annotationsScrollContainer;
    const listElement = annotationsListElement;
    void tick().then(() => syncAnnotationsVirtualMetrics(true));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncAnnotationsVirtualMetrics(true));
    observer.observe(scrollContainer);
    if (listElement) observer.observe(listElement);
    return () => observer.disconnect();
  });

  async function retryReaderOpen(): Promise<void> {
    if (!startupOpenFailed || !onRetryDownload || retryingReader) return;
    retryingReader = true;
    try {
      await onRetryDownload();
      await tick();
      if (destroyed) return;
      error = '';
      const chromeEnabling = enableNativeReaderChrome();
      await openReaderSession();
      if (destroyed) return;
      startupOpenFailed = false;
      restoreModalFocus(null, () => readerToolbar ?? topRevealButton);
      await Promise.all([chromeEnabling, listenForReaderResume()]);
    } catch (cause) {
      if (destroyed) return;
      session?.destroy();
      session = null;
      sessionReady = false;
      await restoreNativeReaderChrome();
      startupOpenFailed = true;
      error = formatReaderError(cause, 'reader.error.epubRetryFailed');
    } finally {
      retryingReader = false;
      if (!destroyed && error) {
        focusModal(
          () => errorPanel,
          (panel) => {
            if (errorPanelBody) errorPanelBody.scrollTop = 0;
            return panel.querySelector<HTMLButtonElement>('button:not([disabled])');
          },
          { preventScroll: true },
        );
      }
    }
  }

  onDestroy(() => {
    // Stop word counting first: disposing aborts any in-flight section scan
    // and flushes pending saves, and must not be skipped if later teardown
    // (session destroy, preference flushes) throws.
    readingTimeController?.dispose();
    readingTimeController = null;
    pageAnimator?.reset();
    pageAnimator = null;
    columnAnimator?.animator.reset();
    columnAnimator = null;
    queuedTurnDirection = null;
    session?.flushPendingNavigation?.();
    flushPendingScrolledCommit();
    commitPendingSearchLocation();
    flushPendingAppearance();
    session?.destroy();
    session = null;
    destroyed = true;
    linkReturnRevision += 1;
    linkReturnTargets.clear();
    excursionEntryOrigins.clear();
    activeExcursion = null;
    navigationGeneration += 1;
    jumpOperationGeneration += 1;
    annotationsPanelGeneration += 1;
    jumpPanelGeneration += 1;
    tocPanelGeneration += 1;
    chromeGeneration += 1;
    onMountChange?.(false);
    removeBackHandler?.();
    removeBackHandler = null;
    removeBeforeFlush?.();
    removeBeforeFlush = null;
    window.removeEventListener('keydown', handleKeyboardNavigation);
    window.removeEventListener('turnleafDynamicType', handleDynamicTypeChange);
    unsubscribeSystemUiMode?.();
    unsubscribeSystemUiMode = null;
    window.removeEventListener('focus', handleWindowFocus);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('focusin', handleFocusTransition);
    window.removeEventListener('focusout', handleFocusTransition);
    window.removeEventListener('blur', handleFocusTransition);
    window.removeEventListener('turnleafVolumeButton', handleVolumeButton);
    window.removeEventListener('turnleafPageButton', handlePageButton);
    const hadShellFocus =
      shellHeldFocus ||
      Boolean(
        readerShell &&
        typeof document !== 'undefined' &&
        document.activeElement instanceof Node &&
        readerShell.contains(document.activeElement),
      );
    shellHeldFocus = false;
    blurIfFocusedInside(readerShell);
    if (
      hadShellFocus &&
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.activeElement === document.body
    ) {
      window.dispatchEvent(new FocusEvent('focusout'));
    }
    readerShell?.removeEventListener('pointerdown', trackMarginPointer);
    readerShell?.removeEventListener('pointermove', trackMarginDrag);
    readerShell?.removeEventListener('pointercancel', trackMarginDrag);
    readerShell?.removeEventListener('click', handleMarginClick);
    if (document.title === appliedDocumentTitle) {
      document.title = previousDocumentTitle;
    }
    if (hideTimer !== null) window.clearTimeout(hideTimer);
    if (tocVirtualizationFrame !== null) window.cancelAnimationFrame(tocVirtualizationFrame);
    tocSizeTracker.disconnect();
    bookmarkSizeTracker.disconnect();
    annotationSizeTracker.disconnect();
    searchSizeTracker.disconnect();
    tocHeightCache.clear();
    bookmarkHeightCache.clear();
    annotationHeightCache.clear();
    searchHeightCache.clear();
    pendingTocSelection = null;
    flushPendingPreferences();
    searchController?.abort();
    revokeIllustrationUrl(activeIllustration);
    activeIllustration = null;
    imageViewerOpener = null;
    imageViewerOpenerLocator = null;
    const handle = resumeHandle;
    resumeHandle = null;
    void handle?.remove();
    statusBarReveal?.dispose();
    void nativeFeatures?.disable(readingColorScheme(resolvedDefaultMode));
  });

  function showControls(restoreToolbarFocus = document.activeElement === topRevealButton): void {
    controlsVisible = true;
    scheduleChromeHide();
    if (restoreToolbarFocus) {
      void tick().then(() => {
        if (!destroyed && controlsVisible && !hasOpenReaderPanel()) {
          focusFirstElement(readerToolbar);
        }
      });
    }
  }

  function restorePanelFocus(
    opener: HTMLElement | null,
    fallback?: string | (() => HTMLElement | null),
  ): void {
    void tick().then(() => {
      if (destroyed || hasOpenReaderPanel()) return;
      const target = opener !== null && isFocusableElement(opener) ? opener : null;
      const resolvedFallback =
        typeof fallback === 'string'
          ? (readerToolbar?.querySelector<HTMLElement>(fallback) ??
            readerToolbar ??
            topRevealButton)
          : fallback?.();
      restoreFocus(target, resolvedFallback);
    });
  }

  function hasFocusedProgressScrubber(): boolean {
    return (
      typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLInputElement &&
      document.activeElement.classList.contains('reader-scrubber-range')
    );
  }

  function resetScrubberInteraction(): void {
    scrubbingPointerActive = false;
    scrubbingPointerMoved = false;
    scrubPointerStartPercent = null;
    pendingPointerReleasePercent = null;
    scrubPreviewPercent = null;
    lastInputCommittedPercent = null;
  }

  function hideControls(): void {
    if (controlsVisible) chromeGeneration += 1;
    controlsVisible = false;
    resetScrubberInteraction();
  }

  function escapeSelectorValue(value: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return value.replace(/["\\]/g, '\\$&');
  }

  async function focusReaderTargetAsync(
    getPanel: () => HTMLElement | null,
    selector: string,
    id: string,
  ): Promise<void> {
    const expectedAnnotationsGen = annotationsPanelGeneration;
    await tick();
    if (destroyed) return;
    const panel = getPanel();
    if (!panel) return;

    if (panel === bookmarksPanel) {
      const bookmarkIndex = filteredBookmarks.findIndex((entry) => entry.id === id);
      if (bookmarkIndex >= 0) {
        await scrollBookmarkIndexIntoView(bookmarkIndex);
      }
    } else if (panel === annotationsPanel) {
      if (annotationsPanelGeneration !== expectedAnnotationsGen) return;
      const annotationIndex = filteredAnnotations.findIndex((entry) => entry.id === id);
      if (annotationIndex >= 0) {
        await scrollAnnotationIndexIntoView(annotationIndex);
      }
      if (annotationsPanelGeneration !== expectedAnnotationsGen) return;
    }

    if (destroyed || getPanel() !== panel) return;
    focusModal(getPanel, (container) => container.querySelector<HTMLElement>(selector));
    if (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement)) {
      if (panel === bookmarksPanel && bookmarksScrollContainer) {
        alignBookmarkFocusedTarget(document.activeElement);
      } else if (panel === annotationsPanel && annotationsScrollContainer) {
        alignAnnotationFocusedTarget(document.activeElement);
      }
    }
  }

  function focusReaderTarget(
    panelOrGetter: HTMLElement | null | (() => HTMLElement | null),
    target: string,
    id?: string,
  ): void {
    const getPanel = typeof panelOrGetter === 'function' ? panelOrGetter : () => panelOrGetter;
    const selector =
      id === undefined
        ? `[data-reader-focus="${escapeSelectorValue(target)}"]`
        : `[data-reader-focus="${escapeSelectorValue(target)}"][data-reader-focus-id="${escapeSelectorValue(id)}"]`;
    if (id === undefined) {
      focusModal(getPanel, (container) => container.querySelector<HTMLElement>(selector));
      return;
    }
    void focusReaderTargetAsync(getPanel, selector, id);
  }

  function hasOpenReaderPanel(): boolean {
    return (
      settingsVisible ||
      tocVisible ||
      bookmarksVisible ||
      annotationsVisible ||
      searchVisible ||
      jumpVisible ||
      activeIllustration !== null ||
      pendingSyncLocation !== null ||
      readerConfirm !== null ||
      Boolean(error)
    );
  }

  function syncJumpDrafts(): void {
    pageJumpDraft = String((location?.pageIndex ?? 0) + 1);
    percentJumpDraft = String(Math.round((location?.percentage ?? 0) * 100));
    jumpError = '';
  }

  function hasTopLevelAlert(): boolean {
    return (
      activeIllustration !== null ||
      pendingSyncLocation !== null ||
      readerConfirm !== null ||
      Boolean(error)
    );
  }

  function revokeIllustrationUrl(item: ReaderIllustration | null): void {
    if (item?.revokeOnClose && item.src.startsWith('blob:')) {
      URL.revokeObjectURL(item.src);
    }
  }

  function captureIllustrationOpenerLocator(
    opener: FocusableTarget | null,
  ): ChapterIllustrationLocator | null {
    const openerDoc = opener?.ownerDocument;
    if (!opener || !openerDoc || openerDoc === document || !openerDoc.body?.contains(opener)) {
      return null;
    }
    const childPath: number[] = [];
    let current: Element | null = opener;
    while (current && current !== openerDoc.body) {
      const parent: Element | null = current.parentElement;
      if (!parent) return null;
      const index = Array.prototype.indexOf.call(parent.children, current);
      if (index < 0) return null;
      childPath.push(index);
      current = parent;
    }
    if (current !== openerDoc.body) return null;
    childPath.reverse();
    return {
      baseURI: openerDoc.baseURI || null,
      id: opener.id || null,
      localName: opener.localName,
      childPath,
    };
  }

  function resolveIllustrationOpenerForRestore(
    opener: FocusableTarget | null,
    locator: ChapterIllustrationLocator | null,
  ): FocusableTarget | null {
    if (opener?.isConnected) {
      const ownerDoc = opener.ownerDocument;
      if (ownerDoc === document || ownerDoc?.defaultView?.frameElement?.isConnected) {
        return opener;
      }
    }
    if (!locator) return opener;
    const frameDoc = viewport?.querySelector<HTMLIFrameElement>('iframe')?.contentDocument;
    if (!frameDoc?.body) return opener;
    if (locator.baseURI && frameDoc.baseURI && frameDoc.baseURI !== locator.baseURI) {
      return opener;
    }
    let candidate: Element | null = locator.id ? frameDoc.getElementById(locator.id) : null;
    if (!candidate || candidate.localName !== locator.localName) {
      candidate = frameDoc.body;
      for (const index of locator.childPath) {
        candidate = candidate.children.item(index);
        if (!candidate) break;
      }
    }
    if (
      candidate &&
      candidate.localName === locator.localName &&
      typeof (candidate as HTMLElement).focus === 'function'
    ) {
      return candidate as FocusableTarget;
    }
    return opener;
  }

  function openImageViewer(
    illustration: ReaderIllustration,
    opener: FocusableTarget | null = activeElement(),
  ): void {
    if (
      destroyed ||
      Boolean(error) ||
      Boolean(pendingSyncLocation) ||
      Boolean(readerConfirm) ||
      settingsVisible ||
      tocVisible ||
      bookmarksVisible ||
      annotationsVisible ||
      searchVisible ||
      jumpVisible
    ) {
      revokeIllustrationUrl(illustration);
      return;
    }
    if (activeIllustration && activeIllustration.src !== illustration.src) {
      revokeIllustrationUrl(activeIllustration);
    }
    dismissFootnotePopover(false);
    pauseChromeHide();
    const openerDoc = opener?.ownerDocument ?? document;
    imageViewerOpener =
      opener &&
      opener !== document.body &&
      opener !== document.documentElement &&
      opener !== openerDoc.body &&
      opener !== openerDoc.documentElement
        ? opener
        : (viewport?.querySelector<HTMLElement>('iframe') ?? activeElement());
    imageViewerOpenerLocator = captureIllustrationOpenerLocator(imageViewerOpener);
    closeOpenSubpanels();
    activeIllustration = illustration;
    focusModal(
      () => imageViewerDialog,
      (container) =>
        container.querySelector<HTMLElement>(
          '[data-viewer-action="zoom-out"]:not([disabled]):not([aria-disabled="true"]), [data-viewer-action="zoom-in"]:not([disabled]):not([aria-disabled="true"]), [data-viewer-action="close"]:not([disabled]):not([aria-disabled="true"])',
        ),
    );
  }

  function closeImageViewer(): void {
    if (!activeIllustration) return;
    const current = activeIllustration;
    activeIllustration = null;
    revokeIllustrationUrl(current);
    const opener = imageViewerOpener;
    const openerLocator = imageViewerOpenerLocator;
    imageViewerOpener = null;
    imageViewerOpenerLocator = null;
    blurIfFocusedInside(imageViewerDialog);
    restoreModalFocus(
      resolveIllustrationOpenerForRestore(opener, openerLocator),
      () =>
        viewport?.querySelector<HTMLElement>('iframe') ??
        (controlsVisible ? readerToolbar : topRevealButton),
    );
    void tick().then(syncInteractiveReaderFocus);
    resumeChromeHide();
  }

  function canDismissError(): boolean {
    return session !== null && sessionReady && !startupOpenFailed;
  }

  function errorFallbackTarget(): HTMLElement | null {
    if (errorRestoreReturnControl && returnExcursionButton) return returnExcursionButton;
    if (pendingSyncLocation) return syncConfirmationPanel;
    if (settingsVisible) return settingsPanel;
    if (tocVisible) return tocPanel;
    if (bookmarksVisible) return bookmarksPanel;
    if (annotationsVisible) return annotationsPanel;
    if (searchVisible) return searchPanel;
    if (jumpVisible) return jumpPanel;
    return readerToolbar ?? topRevealButton;
  }

  function openReaderError(
    message: string,
    opener: HTMLElement | null = null,
    restoreReturnControl = false,
  ): void {
    pauseChromeHide();
    dismissFootnotePopover(false);
    blurIfFocusedInside(readerConfirmPanel);
    readerConfirm = null;
    if (activeIllustration) {
      revokeIllustrationUrl(activeIllustration);
      activeIllustration = null;
      imageViewerOpener = null;
      imageViewerOpenerLocator = null;
    }
    errorOpener = opener;
    errorRestoreReturnControl = restoreReturnControl;
    error = message;
    focusModal(
      () => errorPanel,
      (panel) => {
        if (errorPanelBody) errorPanelBody.scrollTop = 0;
        return panel.querySelector<HTMLButtonElement>('button:not([disabled])');
      },
      { preventScroll: true },
    );
  }

  function dismissError(): void {
    if (!canDismissError()) return;
    error = '';
    const opener = errorOpener;
    errorOpener = null;
    blurIfFocusedInside(errorPanel);
    void tick().then(() => {
      const fallback = errorFallbackTarget();
      errorRestoreReturnControl = false;
      restoreFocus(opener, fallback);
    });
    resumeChromeHide();
  }

  function requestBack(): void {
    queuedTurnDirection = null;
    flushPendingReaderState();
    onBack();
  }

  function handleErrorDialogClose(): void {
    if (canDismissError()) {
      dismissError();
    } else if (!retryingReader) {
      requestBack();
    }
  }

  function pauseChromeHide(): void {
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function resumeChromeHide(): void {
    if (controlsVisible && !hasOpenReaderPanel()) scheduleChromeHide();
  }

  function clearBookmarkEditState(): void {
    editingBookmarkId = null;
    bookmarkDraft = '';
  }

  function clearSavedAnnotationEditState(): void {
    editingAnnotationId = null;
    annotationDrafts.clear();
  }

  function resetTocDialogState(): void {
    if (tocVisible) tocPanelGeneration += 1;
    tocDialogId += 1;
    tocFocusRequestId += 1;
    tocSelectionRequestId += 1;
    pendingTocSelection = null;
    tocVisible = false;
    tocOpener = null;
    focusedTocIndex = -1;
    rovingTocIndex = -1;
    if (tocVirtualizationFrame !== null) {
      window.cancelAnimationFrame(tocVirtualizationFrame);
      tocVirtualizationFrame = null;
    }
  }

  function isActiveTocDialog(dialogId: number): boolean {
    return !destroyed && tocVisible && tocDialogId === dialogId;
  }

  function isTopTocDialog(dialogId: number): boolean {
    return isActiveTocDialog(dialogId) && !hasTopLevelAlert();
  }

  function ownsTocSelection(operation: TocSelectionOperation): boolean {
    return (
      isTopTocDialog(operation.dialogId) &&
      isCurrentNavigationAttempt(operation.session, operation.navigationAttempt) &&
      tocSelectionRequestId === operation.requestId &&
      pendingTocSelection === operation
    );
  }

  function matchesPendingTocSection(pendingHref: string, relocatedHref: string): boolean {
    const pendingSection = canonicalSectionHref(pendingHref);
    const relocatedSection = canonicalSectionHref(relocatedHref);
    if (!pendingSection || !relocatedSection) return true;
    return (
      pendingSection === relocatedSection ||
      relocatedSection.endsWith(`/${pendingSection}`) ||
      pendingSection.endsWith(`/${relocatedSection}`)
    );
  }

  function openSettings(): void {
    pauseChromeHide();
    settingsOpener = activeElement();
    resetTocDialogState();
    clearBookmarkEditState();
    clearSavedAnnotationEditState();
    settingsVisible = true;
    if (bookmarksVisible) bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    if (annotationsVisible) annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedBookmarkIndex = -1;
    focusedAnnotationIndex = -1;
    focusedSearchIndex = -1;
    if (searchVisible) searchPanelGeneration += 1;
    searchVisible = false;
    if (jumpVisible) jumpPanelGeneration += 1;
    jumpVisible = false;
    pendingSyncLocation = null;
    bookmarksOpener = null;
    annotationsOpener = null;
    searchOpener = null;
    jumpOpener = null;
    syncConfirmationOpener = null;
    focusModal(() => settingsPanel);
  }

  function closeSettings(): void {
    flushPendingAppearance();
    settingsVisible = false;
    const opener = settingsOpener;
    settingsOpener = null;
    blurIfFocusedInside(settingsPanel);
    restorePanelFocus(opener);
    resumeChromeHide();
  }

  function openToc(): void {
    flushPendingAppearance();
    pauseChromeHide();
    const opener = activeElement();
    resetTocDialogState();
    clearBookmarkEditState();
    clearSavedAnnotationEditState();
    syncJumpDrafts();
    tocPanelGeneration += 1;
    tocOpener = opener;
    tocVisible = true;
    settingsVisible = false;
    if (bookmarksVisible) bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    if (annotationsVisible) annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedBookmarkIndex = -1;
    focusedAnnotationIndex = -1;
    focusedSearchIndex = -1;
    if (searchVisible) searchPanelGeneration += 1;
    searchVisible = false;
    if (jumpVisible) jumpPanelGeneration += 1;
    jumpVisible = false;
    pendingSyncLocation = null;
    settingsOpener = null;
    bookmarksOpener = null;
    annotationsOpener = null;
    searchOpener = null;
    jumpOpener = null;
    syncConfirmationOpener = null;
    tocTypographyDirty = true;
    refreshTocRowHeight(false);
    void initializeTocDialog(tocDialogId, tocFocusRequestId);
  }

  function closeToc(): void {
    const opener = tocOpener;
    jumpError = '';
    resetScrubberInteraction();
    blurIfFocusedInside(tocPanel);
    resetTocDialogState();
    restorePanelFocus(opener);
    resumeChromeHide();
  }

  function openBookmarks(): void {
    flushPendingAppearance();
    pauseChromeHide();
    bookmarksOpener = activeElement();
    resetTocDialogState();
    clearBookmarkEditState();
    clearSavedAnnotationEditState();
    tocTypographyDirty = true;
    refreshTocRowHeight(false);
    bookmarkMessage = '';
    bookmarkExportMessage = '';
    bookmarkExportFallback = '';
    bookmarksPanelGeneration += 1;
    bookmarksVisible = true;
    settingsVisible = false;
    if (annotationsVisible) annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedAnnotationIndex = -1;
    focusedSearchIndex = -1;
    if (searchVisible) searchPanelGeneration += 1;
    searchVisible = false;
    if (jumpVisible) jumpPanelGeneration += 1;
    jumpVisible = false;
    pendingSyncLocation = null;
    settingsOpener = null;
    annotationsOpener = null;
    searchOpener = null;
    jumpOpener = null;
    syncConfirmationOpener = null;
    focusedBookmarkIndex = -1;
    bookmarksScrollTop = 0;
    focusModal(() => bookmarksPanel);
  }

  function closeBookmarks(): void {
    bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    focusedBookmarkIndex = -1;
    clearBookmarkEditState();
    bookmarkMessage = '';
    bookmarkLimitMessage = '';
    bookmarkExportMessage = '';
    bookmarkExportFallback = '';
    const opener = bookmarksOpener;
    bookmarksOpener = null;
    blurIfFocusedInside(bookmarksPanel);
    restorePanelFocus(opener);
    resumeChromeHide();
  }

  function refreshVisiblePassages(): void {
    visiblePassagesStale = false;
    const nextPassages = session?.getVisiblePassages() ?? [];
    visiblePassages = nextPassages;
    if (nextPassages.length === 0) {
      selectedPassageIndex = 0;
      if (!hasSelectionDraft()) {
        selectedPassage = null;
      } else if (!selectedText && selectedPassage) {
        selectedText = selectedPassage;
        selectedPassage = null;
      }
      return;
    }
    const target = selectedPassage;
    const exactIndex = target
      ? nextPassages.findIndex(
          (passage) => passage.cfi === target.cfi && passage.text === target.text,
        )
      : -1;
    const resolvedIndex =
      exactIndex >= 0
        ? exactIndex
        : target
          ? nextPassages.findIndex((passage) => passage.cfi === target.cfi)
          : -1;
    if (resolvedIndex >= 0) {
      selectedPassageIndex = resolvedIndex;
      selectedPassage = nextPassages[resolvedIndex] ?? null;
    } else {
      if (!selectedText && target && annotationDraft.trim()) {
        selectedText = target;
      }
      selectedPassageIndex = 0;
      selectedPassage = nextPassages[0] ?? null;
    }
  }

  function clipPassageOptionLabel(text: string, index: number): string {
    const preview = text.length > 88 ? `${text.slice(0, 87).trimEnd()}…` : text;
    return t('reader.annotations.passageOption', { index: index + 1, preview });
  }

  function restoreViewportFrameFocus(): void {
    void tick().then(() => {
      const frame = viewport?.querySelector<HTMLElement>('iframe') ?? null;
      restoreFocus(frame, readerToolbar ?? topRevealButton);
    });
  }

  function openAnnotations(focusAnnotationId?: string): void {
    flushPendingAppearance();
    controlsVisible = true;
    pauseChromeHide();
    annotationsOpener = activeElement();
    if (selectedText !== null) {
      visiblePassages = [];
      selectedPassageIndex = 0;
      visiblePassagesStale = true;
    } else {
      refreshVisiblePassages();
    }
    annotationMessage = '';
    resetTocDialogState();
    clearBookmarkEditState();
    if (!focusAnnotationId) {
      clearSavedAnnotationEditState();
    }
    tocTypographyDirty = true;
    refreshTocRowHeight(false);
    annotationsPanelGeneration += 1;
    annotationsVisible = true;
    settingsVisible = false;
    if (bookmarksVisible) bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    focusedBookmarkIndex = -1;
    focusedSearchIndex = -1;
    if (searchVisible) searchPanelGeneration += 1;
    searchVisible = false;
    if (jumpVisible) jumpPanelGeneration += 1;
    jumpVisible = false;
    pendingSyncLocation = null;
    settingsOpener = null;
    bookmarksOpener = null;
    searchOpener = null;
    jumpOpener = null;
    syncConfirmationOpener = null;
    searchController?.abort();
    searchController = null;
    searching = false;
    focusedAnnotationIndex = -1;
    annotationsScrollTop = 0;
    if (focusAnnotationId) {
      if (!filteredAnnotations.some((entry) => entry.id === focusAnnotationId)) {
        clearAnnotationFilters();
      }
      focusReaderTarget(() => annotationsPanel, 'annotation-editor', focusAnnotationId);
    } else {
      focusModal(() => annotationsPanel);
    }
  }

  function closeAnnotations(): void {
    annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedAnnotationIndex = -1;
    clearSavedAnnotationEditState();
    if (!hasSelectionDraft()) {
      selectedText = null;
      selectedPassage = null;
      annotationDraft = '';
    }
    visiblePassages = [];
    selectedPassageIndex = 0;
    visiblePassagesStale = false;
    annotationMessage = '';
    annotationLimitMessage = '';
    exportFallback = '';
    exportMessage = '';
    const opener = annotationsOpener;
    annotationsOpener = null;
    blurIfFocusedInside(annotationsPanel);
    restorePanelFocus(opener, '[aria-controls="reader-annotations"]');
    resumeChromeHide();
  }

  function openSearch(): void {
    flushPendingAppearance();
    controlsVisible = true;
    pauseChromeHide();
    searchOpener = activeElement();
    if (!searchQuery.trim() && activeSearchQuery) {
      searchQuery = activeSearchQuery;
    }
    resetTocDialogState();
    clearBookmarkEditState();
    clearSavedAnnotationEditState();
    tocTypographyDirty = true;
    refreshTocRowHeight(false);
    searchPanelGeneration += 1;
    searchVisible = true;
    settingsVisible = false;
    if (bookmarksVisible) bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    if (annotationsVisible) annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedBookmarkIndex = -1;
    focusedAnnotationIndex = -1;
    if (jumpVisible) jumpPanelGeneration += 1;
    jumpVisible = false;
    pendingSyncLocation = null;
    settingsOpener = null;
    bookmarksOpener = null;
    annotationsOpener = null;
    jumpOpener = null;
    syncConfirmationOpener = null;
    searchError = '';
    focusedSearchIndex = -1;
    searchScrollTop = 0;
    focusModal(() => searchPanel);
  }

  function closeSearch(): void {
    searchPanelGeneration += 1;
    searchVisible = false;
    focusedSearchIndex = -1;
    searchController?.abort();
    searchController = null;
    searching = false;
    searchStepping = false;
    const opener = searchOpener;
    searchOpener = null;
    blurIfFocusedInside(searchPanel);
    restorePanelFocus(opener);
    resumeChromeHide();
  }

  function openJump(): void {
    flushPendingAppearance();
    controlsVisible = true;
    pauseChromeHide();
    jumpOpener = activeElement();
    resetTocDialogState();
    clearBookmarkEditState();
    clearSavedAnnotationEditState();
    syncJumpDrafts();
    jumpPanelGeneration += 1;
    jumpVisible = true;
    settingsVisible = false;
    if (bookmarksVisible) bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    if (annotationsVisible) annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedBookmarkIndex = -1;
    focusedAnnotationIndex = -1;
    focusedSearchIndex = -1;
    if (searchVisible) searchPanelGeneration += 1;
    searchVisible = false;
    pendingSyncLocation = null;
    settingsOpener = null;
    bookmarksOpener = null;
    annotationsOpener = null;
    searchOpener = null;
    syncConfirmationOpener = null;
    searchController?.abort();
    searchController = null;
    searching = false;
    searchStepping = false;
    focusModal(() => jumpPanel);
  }

  function closeJump(): void {
    jumpPanelGeneration += 1;
    jumpVisible = false;
    jumpError = '';
    resetScrubberInteraction();
    const opener = jumpOpener;
    jumpOpener = null;
    blurIfFocusedInside(jumpPanel);
    restorePanelFocus(opener, () => readerToolbar ?? topRevealButton);
    resumeChromeHide();
  }

  function closeOpenSubpanels(): void {
    flushPendingAppearance();
    dismissFootnotePopover(false);
    blurIfFocusedInside(settingsPanel);
    blurIfFocusedInside(tocPanel);
    blurIfFocusedInside(bookmarksPanel);
    blurIfFocusedInside(annotationsPanel);
    blurIfFocusedInside(searchPanel);
    blurIfFocusedInside(jumpPanel);
    settingsVisible = false;
    resetTocDialogState();
    if (bookmarksVisible) bookmarksPanelGeneration += 1;
    bookmarksVisible = false;
    if (annotationsVisible) annotationsPanelGeneration += 1;
    annotationsVisible = false;
    focusedBookmarkIndex = -1;
    focusedAnnotationIndex = -1;
    focusedSearchIndex = -1;
    if (searchVisible) searchPanelGeneration += 1;
    searchVisible = false;
    if (jumpVisible) jumpPanelGeneration += 1;
    jumpVisible = false;
    settingsOpener = null;
    bookmarksOpener = null;
    annotationsOpener = null;
    searchOpener = null;
    jumpOpener = null;
    jumpError = '';
    resetScrubberInteraction();
    clearBookmarkEditState();
    clearSavedAnnotationEditState();
    bookmarkMessage = '';
    bookmarkLimitMessage = '';
    bookmarkExportMessage = '';
    bookmarkExportFallback = '';
    if (!hasSelectionDraft()) {
      selectedText = null;
      annotationDraft = '';
    }
    visiblePassages = [];
    selectedPassageIndex = 0;
    visiblePassagesStale = false;
    annotationMessage = '';
    annotationLimitMessage = '';
    exportFallback = '';
    exportMessage = '';
    searchController?.abort();
    searchController = null;
    searching = false;
    searchStepping = false;
  }

  function openSyncConfirmation(
    progress: SyncedLocation,
    opener: HTMLElement | null = activeElement(),
  ): void {
    pauseChromeHide();
    dismissFootnotePopover(false);
    blurIfFocusedInside(readerConfirmPanel);
    readerConfirm = null;
    if (activeIllustration) {
      revokeIllustrationUrl(activeIllustration);
      activeIllustration = null;
      imageViewerOpener = null;
      imageViewerOpenerLocator = null;
    }
    syncConfirmationOpener = opener;
    closeOpenSubpanels();
    pendingSyncLocation = progress;
    if (!error) {
      focusModal(
        () => syncConfirmationPanel,
        (panel) => {
          if (syncConfirmationBody) syncConfirmationBody.scrollTop = 0;
          return panel.querySelector<HTMLButtonElement>('button:not([disabled])');
        },
        { preventScroll: true },
      );
    }
  }

  function closeSyncConfirmation(restore = true): void {
    pendingSyncLocation = null;
    const opener = syncConfirmationOpener;
    syncConfirmationOpener = null;
    blurIfFocusedInside(syncConfirmationPanel);
    if (restore) restorePanelFocus(opener, '[data-reader-focus="sync-latest"]');
    resumeChromeHide();
  }

  function requestExternalLink(url: string, opener: HTMLElement | null): void {
    const safeUrl = parseExternalLinkUrl(url);
    if (!safeUrl || error || pendingSyncLocation || readerConfirm) return;
    dismissFootnotePopover(false);
    pauseChromeHide();
    readerConfirm = {
      kind: 'open-external-link',
      url: safeUrl,
      host: new URL(safeUrl).host,
      opener,
    };
  }

  function confirmExternalLink(url: string): void {
    blurIfFocusedInside(readerConfirmPanel);
    readerConfirm = null;
    resumeChromeHide();
    const safeUrl = parseExternalLinkUrl(url);
    if (!safeUrl) return;
    // Same path as the app's other external links: Capacitor hands target="_blank"
    // navigations to the system browser, and the browser preview opens a new tab.
    const anchor = document.createElement('a');
    anchor.href = safeUrl;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.click();
  }

  const selectedLookupTerm = $derived(selectedText ? normalizeLookupTerm(selectedText.text) : null);

  function defineSelection(event: MouseEvent & { currentTarget: HTMLButtonElement }): void {
    const term = selectedLookupTerm;
    if (!term || error || pendingSyncLocation || readerConfirm) return;
    dismissFootnotePopover(false);
    pauseChromeHide();
    readerConfirm = { kind: 'define-word', term, opener: event.currentTarget };
  }

  async function lookUpDefinition(term: string, signal: AbortSignal) {
    const [settings, store] = await Promise.all([loadDictionarySettings(), getDictionaryStore()]);
    return defineTerm(term, { settings, store, signal });
  }

  async function allowOnlineDictionary(): Promise<void> {
    const settings = await loadDictionarySettings();
    await saveDictionarySettings({ ...settings, onlineLookup: true });
  }

  function cancelReaderConfirm(): void {
    blurIfFocusedInside(readerConfirmPanel);
    readerConfirm = null;
    resumeChromeHide();
  }

  function previewText(value: string, limit: number): string {
    const normalized = value.trim().replace(/\s+/g, ' ');
    return normalized.length > limit ? `${normalized.slice(0, limit - 1).trimEnd()}…` : normalized;
  }

  /** Footer taps change what it shows without opening the reader controls. */
  function updateFooterDisplay(patch: Partial<Appearance>): void {
    appearance = { ...appearance, ...patch };
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(flushPendingPreferences, 500);
    scheduleChromeHide();
  }

  function toggleFooterLeft(): void {
    updateFooterDisplay({ footerLeft: appearance.footerLeft === 'clock' ? 'chapter' : 'clock' });
  }

  function showFooter(): void {
    footerVisible = true;
    scheduleChromeHide();
  }

  function handleProgressReveal(): void {
    // With the details always shown, the chip opens the full reading controls instead.
    // The chip goes inert while the controls are open, so a keyboard activation must
    // move focus into the toolbar rather than dropping it on <body>.
    if (footerAlwaysShown) {
      showControls(
        document.activeElement === progressRevealButton ||
          document.activeElement === topRevealButton,
      );
    } else toggleFooter();
  }

  function toggleFooter(): void {
    if (footerVisible) footerVisible = false;
    else showFooter();
  }

  function localizedSectionFallback(spineIndex: number): string {
    return t('reader.sectionFallback', { index: spineIndex + 1 });
  }

  const tocIndex = $derived(indexToc(toc, spineHrefs, localizedSectionFallback));
  const tocRows = $derived(tocIndex.items);
  const tocRowEntities = $derived(
    tocRows.map((row) => ({
      ...row,
      id: `toc-${row.index}`,
    })),
  );
  const tocVirtualized = $derived(tocRows.length > TOC_VIRTUALIZATION_THRESHOLD);
  const tocVirtualLayout = $derived.by(() => {
    void tocHeightsVersion;
    return computeVariableHeightLayout(tocRowEntities, tocHeightCache, tocRowHeight, 0);
  });
  const tocVirtualWindow = $derived.by(() => {
    if (!tocVirtualized) return { startIndex: 0, endIndex: 0 };
    const listScrollTop = Math.max(0, tocScrollTop - tocListOffsetTop);
    const effectiveViewport = Math.max(
      0,
      Math.min(tocViewportHeightPx, tocScrollTop + tocViewportHeightPx - tocListOffsetTop),
    );
    return calculateVariableHeightWindow(
      tocVirtualLayout,
      listScrollTop,
      effectiveViewport,
      TOC_OVERSCAN_ROWS,
    );
  });
  const renderedTocIndices = $derived(
    tocVirtualized ? getRenderedTocIndices(tocRows.length, tocVirtualWindow, focusedTocIndex) : [],
  );
  const tocSegments = $derived(
    tocVirtualized
      ? buildVirtualListSegments(tocRowEntities, tocVirtualLayout, renderedTocIndices, 0)
      : [],
  );
  const bookmarkEstimatedHeight = $derived(
    bookmarkEstimatedHeightFor(typographyRootFontPx, typographyTextScaling),
  );
  const annotationEstimatedHeight = $derived(
    annotationEstimatedHeightFor(typographyRootFontPx, typographyTextScaling),
  );
  const searchResultEstimatedHeight = $derived(
    searchResultEstimatedHeightFor(typographyRootFontPx, typographyTextScaling),
  );
  const activeDirection = $derived<ReaderDirection>(location?.direction ?? sessionDirection);
  const activeAxis = $derived<ReaderAxis>(location?.axis ?? sessionAxis);
  const previousPageShortcuts = $derived(
    activeDirection === 'rtl'
      ? 'ArrowRight ArrowUp PageUp Shift+Space'
      : 'ArrowLeft ArrowUp PageUp Shift+Space',
  );
  const nextPageShortcuts = $derived(
    activeDirection === 'rtl'
      ? 'ArrowLeft ArrowDown PageDown Space'
      : 'ArrowRight ArrowDown PageDown Space',
  );
  const keyboardHelpText = $derived(
    activeDirection === 'rtl' ? t('reader.keyboardHelpRtl') : t('reader.keyboardHelp'),
  );
  const tapZonesMirrored = $derived(
    appearance.tapZones === 'left-handed' ? activeDirection !== 'rtl' : activeDirection === 'rtl',
  );
  const firstTapZoneAction = $derived<'previous' | 'next'>(
    appearance.tapZones === 'top-bottom' ? 'previous' : tapZonesMirrored ? 'next' : 'previous',
  );
  const lastTapZoneAction = $derived<'previous' | 'next'>(
    firstTapZoneAction === 'next' ? 'previous' : 'next',
  );
  const tapZonesPreviewAriaLabel = $derived(
    appearance.tapZones === 'disabled'
      ? t('reader.tapZones.disabled')
      : appearance.tapZones === 'top-bottom'
        ? t('reader.tapZones.topBottom')
        : appearance.tapZones === 'left-right'
          ? tapZonesMirrored
            ? t('reader.tapZones.leftRightMirrored')
            : t('reader.tapZones.leftRight')
          : tapZonesMirrored
            ? t('reader.tapZones.nextLeft')
            : t('reader.tapZones.nextRight'),
  );
  const decimalFormatter = $derived(
    new Intl.NumberFormat(getResolvedLocale(), {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }),
  );
  const spacingFormatter = $derived(
    new Intl.NumberFormat(getResolvedLocale(), {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
  );
  const dimmingPercent = $derived(Math.round(appearance.dimming * 100));
  const bookmarkVirtualLayout = $derived.by(() => {
    void bookmarkHeightsVersion;
    return computeVariableHeightLayout(
      filteredBookmarks,
      bookmarkHeightCache,
      bookmarkEstimatedHeight,
      bookmarksListGapPx,
    );
  });
  const bookmarkVirtualWindow = $derived.by(() => {
    const listScrollTop = Math.max(0, bookmarksScrollTop - bookmarksListOffsetTop);
    const effectiveViewport = Math.max(
      0,
      Math.min(
        bookmarksViewportHeight,
        bookmarksScrollTop + bookmarksViewportHeight - bookmarksListOffsetTop,
      ),
    );
    return calculateVariableHeightWindow(
      bookmarkVirtualLayout,
      listScrollTop,
      effectiveViewport,
      PANEL_OVERSCAN_ITEMS,
    );
  });
  const editingBookmarkIndex = $derived(
    editingBookmarkId !== null
      ? filteredBookmarks.findIndex((bookmark) => bookmark.id === editingBookmarkId)
      : -1,
  );
  const renderedBookmarkIndices = $derived(
    getRenderedPanelIndices(filteredBookmarks.length, bookmarkVirtualWindow, [
      focusedBookmarkIndex,
      editingBookmarkIndex,
    ]),
  );
  const bookmarkSegments = $derived(
    buildVirtualListSegments(
      filteredBookmarks,
      bookmarkVirtualLayout,
      renderedBookmarkIndices,
      bookmarksListGapPx,
    ),
  );

  const annotationVirtualLayout = $derived.by(() => {
    void annotationHeightsVersion;
    return computeVariableHeightLayout(
      filteredAnnotations,
      annotationHeightCache,
      annotationEstimatedHeight,
      annotationsListGapPx,
    );
  });
  const annotationVirtualWindow = $derived.by(() => {
    const listScrollTop = Math.max(0, annotationsScrollTop - annotationsListOffsetTop);
    const effectiveViewport = Math.max(
      0,
      Math.min(
        annotationsViewportHeight,
        annotationsScrollTop + annotationsViewportHeight - annotationsListOffsetTop,
      ),
    );
    return calculateVariableHeightWindow(
      annotationVirtualLayout,
      listScrollTop,
      effectiveViewport,
      PANEL_OVERSCAN_ITEMS,
    );
  });
  const editingAnnotationIndex = $derived(
    editingAnnotationId !== null
      ? filteredAnnotations.findIndex((annotation) => annotation.id === editingAnnotationId)
      : -1,
  );
  const renderedAnnotationIndices = $derived(
    getRenderedPanelIndices(filteredAnnotations.length, annotationVirtualWindow, [
      focusedAnnotationIndex,
      editingAnnotationIndex,
    ]),
  );
  const annotationSegments = $derived(
    buildVirtualListSegments(
      filteredAnnotations,
      annotationVirtualLayout,
      renderedAnnotationIndices,
      annotationsListGapPx,
    ),
  );

  const virtualSearchItems = $derived(
    searchResults.map((result, index) => ({
      id: `${searchedQuery}:${index}:${result.cfi}`,
      result,
    })),
  );
  const searchVirtualLayout = $derived.by(() => {
    void searchHeightsVersion;
    return computeVariableHeightLayout(
      virtualSearchItems,
      searchHeightCache,
      searchResultEstimatedHeight,
      searchListGapPx,
    );
  });
  const searchVirtualWindow = $derived.by(() => {
    const listScrollTop = Math.max(0, searchScrollTop - searchListOffsetTop);
    const effectiveViewport = Math.max(
      0,
      Math.min(searchViewportHeight, searchScrollTop + searchViewportHeight - searchListOffsetTop),
    );
    return calculateVariableHeightWindow(
      searchVirtualLayout,
      listScrollTop,
      effectiveViewport,
      PANEL_OVERSCAN_ITEMS,
    );
  });
  const renderedSearchIndices = $derived(
    getRenderedPanelIndices(virtualSearchItems.length, searchVirtualWindow, [focusedSearchIndex]),
  );
  const searchResultSegments = $derived(
    buildVirtualListSegments(
      virtualSearchItems,
      searchVirtualLayout,
      renderedSearchIndices,
      searchListGapPx,
    ),
  );

  const CARD_FOCUSABLE_SELECTOR = [
    'a[href]',
    'area[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  function panelViewportHeight(panel: HTMLElement): number {
    return panel.clientHeight > 0 ? panel.clientHeight : PANEL_FALLBACK_VIEWPORT_HEIGHT_PX;
  }

  function readListGapPx(list: HTMLElement | null): number {
    if (!list || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
      return PANEL_LIST_GAP_PX;
    }
    const parsed = Number.parseFloat(window.getComputedStyle(list).rowGap);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : PANEL_LIST_GAP_PX;
  }

  function getPanelListOffsetTop(panel: HTMLElement, list: HTMLElement): number {
    let top = 0;
    let current: HTMLElement | null = list;
    while (current && current !== panel) {
      top += current.offsetTop || 0;
      const offsetParent = current.offsetParent as HTMLElement | null;
      if (offsetParent) {
        if (offsetParent === panel || !panel.contains(offsetParent)) {
          break;
        }
        current = offsetParent;
      } else {
        current = current.parentElement;
      }
    }
    if (top > 0) return top;
    const panelRect = panel.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    if (
      (panelRect.height === 0 && panelRect.width === 0) ||
      (listRect.height === 0 && listRect.width === 0)
    ) {
      return 0;
    }
    const rectDiff = listRect.top - panelRect.top + panel.scrollTop;
    return Math.max(0, rectDiff);
  }

  function syncBookmarksVirtualMetrics(includeGap = false): void {
    if (destroyed || !bookmarksVisible || !bookmarksScrollContainer) return;
    bookmarksScrollTop = bookmarksScrollContainer.scrollTop;
    bookmarksViewportHeight = panelViewportHeight(bookmarksScrollContainer);
    if (bookmarksListElement) {
      bookmarksListOffsetTop = getPanelListOffsetTop(
        bookmarksScrollContainer,
        bookmarksListElement,
      );
      if (includeGap) bookmarksListGapPx = readListGapPx(bookmarksListElement);
    }
  }

  function syncAnnotationsVirtualMetrics(includeGap = false): void {
    if (destroyed || !annotationsVisible || !annotationsScrollContainer) return;
    annotationsScrollTop = annotationsScrollContainer.scrollTop;
    annotationsViewportHeight = panelViewportHeight(annotationsScrollContainer);
    if (annotationsListElement) {
      annotationsListOffsetTop = getPanelListOffsetTop(
        annotationsScrollContainer,
        annotationsListElement,
      );
      if (includeGap) annotationsListGapPx = readListGapPx(annotationsListElement);
    }
  }

  function syncSearchVirtualMetrics(includeGap = false): void {
    if (destroyed || !searchVisible || !searchScrollContainer) return;
    searchScrollTop = searchScrollContainer.scrollTop;
    searchViewportHeight = panelViewportHeight(searchScrollContainer);
    if (searchListElement) {
      searchListOffsetTop = getPanelListOffsetTop(searchScrollContainer, searchListElement);
      if (includeGap) searchListGapPx = readListGapPx(searchListElement);
    }
  }

  function syncTocVirtualMetrics(): void {
    if (destroyed || !tocVisible || !tocScrollContainer) return;
    tocScrollTop = tocScrollContainer.scrollTop;
    tocViewportHeightPx = tocViewportHeight(tocScrollContainer);
    if (tocListElement) {
      tocListOffsetTop = getPanelListOffsetTop(tocScrollContainer, tocListElement);
    } else {
      tocListOffsetTop = 0;
    }
  }

  function measureControlBoundsInContainer(
    container: HTMLElement,
    control: HTMLElement,
  ): { top: number; height: number } | null {
    const controlRect = control.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    if (controlRect.height > 0 && containerRect.height > 0) {
      const clientTop = container.clientTop || 0;
      const top = Math.max(
        0,
        controlRect.top - (containerRect.top + clientTop) + container.scrollTop,
      );
      return { top, height: controlRect.height };
    }
    const offsetHeight = control.offsetHeight || 0;
    if (offsetHeight > 0) {
      return {
        top: getPanelListOffsetTop(container, control),
        height: offsetHeight,
      };
    }
    return null;
  }

  function alignNonCardControlInContainer(container: HTMLElement, control: HTMLElement): number {
    const viewport = panelViewportHeight(container);
    const measured = measureControlBoundsInContainer(container, control);
    if (measured) {
      const nextScrollTop = targetScrollTopForControlBounds(
        measured.top,
        measured.height,
        container.scrollTop,
        viewport,
        12,
      );
      if (nextScrollTop !== container.scrollTop) {
        container.scrollTop = nextScrollTop;
      }
      return container.scrollTop;
    }
    const targetTop = getPanelListOffsetTop(container, control);
    if (targetTop === 0 && container.clientHeight === 0 && control.offsetHeight === 0) {
      return container.scrollTop;
    }
    if (targetTop < container.scrollTop) {
      container.scrollTop = Math.max(0, targetTop - 12);
    } else if (targetTop > container.scrollTop + viewport) {
      container.scrollTop = Math.max(0, targetTop - viewport + 44);
    }
    return container.scrollTop;
  }

  function alignTocFocusedControl(
    container: HTMLElement,
    control: HTMLElement,
    index: number,
  ): number {
    if (!tocVirtualized) {
      return alignNonCardControlInContainer(container, control);
    }
    syncTocVirtualMetrics();
    const measured = measureControlBoundsInContainer(container, control);
    const nextScrollTop = measured
      ? targetScrollTopForControlBounds(
          measured.top,
          measured.height,
          container.scrollTop,
          tocViewportHeightPx,
        )
      : targetScrollTopForPanelItem(
          tocVirtualLayout,
          index,
          tocListOffsetTop,
          container.scrollTop,
          tocViewportHeightPx,
        );
    if (nextScrollTop !== container.scrollTop) {
      container.scrollTop = nextScrollTop;
    }
    tocScrollTop = container.scrollTop;
    return tocScrollTop;
  }

  function resolveCardControlFallbackAlign(
    card: HTMLElement,
    control: HTMLElement,
    itemHeight: number,
    viewportHeight: number,
  ): PanelScrollAlignment {
    if (itemHeight < viewportHeight) return 'nearest';
    const focusables = getCardFocusableElements(card);
    if (focusables.length > 0 && control === focusables[0]) return 'start';
    if (focusables.length > 1 && focusables.includes(control)) return 'end';
    return 'nearest';
  }

  function alignBookmarkFocusedTarget(target: HTMLElement): void {
    if (!bookmarksScrollContainer) return;
    const card = target.closest<HTMLElement>('[data-bookmark-index]');
    if (card) {
      const index = Number(card.dataset.bookmarkIndex);
      if (Number.isInteger(index) && index >= 0 && index < filteredBookmarks.length) {
        focusedBookmarkIndex = index;
        syncBookmarksVirtualMetrics(false);
        const measured = measureControlBoundsInContainer(bookmarksScrollContainer, target);
        const nextScrollTop = measured
          ? targetScrollTopForControlBounds(
              measured.top,
              measured.height,
              bookmarksScrollContainer.scrollTop,
              bookmarksViewportHeight,
            )
          : targetScrollTopForPanelItem(
              bookmarkVirtualLayout,
              index,
              bookmarksListOffsetTop,
              bookmarksScrollContainer.scrollTop,
              bookmarksViewportHeight,
              resolveCardControlFallbackAlign(
                card,
                target,
                bookmarkVirtualLayout.heights[index] ?? bookmarkEstimatedHeight,
                bookmarksViewportHeight,
              ),
            );
        if (nextScrollTop !== bookmarksScrollContainer.scrollTop) {
          bookmarksScrollContainer.scrollTop = nextScrollTop;
        }
        bookmarksScrollTop = bookmarksScrollContainer.scrollTop;
      }
      return;
    }
    focusedBookmarkIndex = -1;
    if (target !== bookmarksScrollContainer && bookmarksScrollContainer.contains(target)) {
      bookmarksScrollTop = alignNonCardControlInContainer(bookmarksScrollContainer, target);
    }
  }

  function alignAnnotationFocusedTarget(target: HTMLElement): void {
    if (!annotationsScrollContainer) return;
    const card = target.closest<HTMLElement>('[data-annotation-index]');
    if (card) {
      const index = Number(card.dataset.annotationIndex);
      if (Number.isInteger(index) && index >= 0 && index < filteredAnnotations.length) {
        focusedAnnotationIndex = index;
        syncAnnotationsVirtualMetrics(false);
        const measured = measureControlBoundsInContainer(annotationsScrollContainer, target);
        const nextScrollTop = measured
          ? targetScrollTopForControlBounds(
              measured.top,
              measured.height,
              annotationsScrollContainer.scrollTop,
              annotationsViewportHeight,
            )
          : targetScrollTopForPanelItem(
              annotationVirtualLayout,
              index,
              annotationsListOffsetTop,
              annotationsScrollContainer.scrollTop,
              annotationsViewportHeight,
              resolveCardControlFallbackAlign(
                card,
                target,
                annotationVirtualLayout.heights[index] ?? annotationEstimatedHeight,
                annotationsViewportHeight,
              ),
            );
        if (nextScrollTop !== annotationsScrollContainer.scrollTop) {
          annotationsScrollContainer.scrollTop = nextScrollTop;
        }
        annotationsScrollTop = annotationsScrollContainer.scrollTop;
      }
      return;
    }
    focusedAnnotationIndex = -1;
    if (target !== annotationsScrollContainer && annotationsScrollContainer.contains(target)) {
      annotationsScrollTop = alignNonCardControlInContainer(annotationsScrollContainer, target);
    }
  }

  function handleBookmarkHeightsChanged(changes: readonly MeasuredHeightChange[]): void {
    const suppressAnchoring = isProgrammaticScrollSettling(bookmarksScrollContainer);
    if (bookmarksVisible && bookmarksScrollContainer) {
      syncBookmarksVirtualMetrics(false);
      const anchored = anchorPanelScrollTop({
        items: filteredBookmarks,
        changes,
        heightCache: bookmarkHeightCache,
        estimatedHeightPx: bookmarkEstimatedHeight,
        gapPx: bookmarksListGapPx,
        listOffsetTop: bookmarksListOffsetTop,
        scrollTop: bookmarksScrollContainer.scrollTop,
        focusedIndex: focusedBookmarkIndex,
        suppressAnchoring,
      });
      if (anchored !== bookmarksScrollContainer.scrollTop) {
        bookmarksScrollContainer.scrollTop = anchored;
      }
      bookmarksScrollTop = bookmarksScrollContainer.scrollTop;
    }
    bookmarkHeightsVersion += 1;
    if (bookmarksVisible && !suppressAnchoring) {
      const focusedBookmarkId =
        focusedBookmarkIndex >= 0 && focusedBookmarkIndex < filteredBookmarks.length
          ? filteredBookmarks[focusedBookmarkIndex]?.id
          : null;
      const focusedChanged =
        focusedBookmarkId !== null && changes.some((change) => change.id === focusedBookmarkId);
      void tick().then(() => {
        if (
          destroyed ||
          !bookmarksVisible ||
          !bookmarksScrollContainer ||
          isProgrammaticScrollSettling(bookmarksScrollContainer) ||
          !(document.activeElement instanceof HTMLElement) ||
          !bookmarksListElement?.contains(document.activeElement)
        ) {
          return;
        }
        const focusedInWindow =
          focusedBookmarkIndex >= bookmarkVirtualWindow.startIndex &&
          focusedBookmarkIndex < bookmarkVirtualWindow.endIndex;
        if (!focusedInWindow && !focusedChanged) return;
        alignBookmarkFocusedTarget(document.activeElement);
      });
    }
  }

  function handleAnnotationHeightsChanged(changes: readonly MeasuredHeightChange[]): void {
    const suppressAnchoring = isProgrammaticScrollSettling(annotationsScrollContainer);
    if (annotationsVisible && annotationsScrollContainer) {
      syncAnnotationsVirtualMetrics(false);
      const anchored = anchorPanelScrollTop({
        items: filteredAnnotations,
        changes,
        heightCache: annotationHeightCache,
        estimatedHeightPx: annotationEstimatedHeight,
        gapPx: annotationsListGapPx,
        listOffsetTop: annotationsListOffsetTop,
        scrollTop: annotationsScrollContainer.scrollTop,
        focusedIndex: focusedAnnotationIndex,
        suppressAnchoring,
      });
      if (anchored !== annotationsScrollContainer.scrollTop) {
        annotationsScrollContainer.scrollTop = anchored;
      }
      annotationsScrollTop = annotationsScrollContainer.scrollTop;
    }
    annotationHeightsVersion += 1;
    if (annotationsVisible && !suppressAnchoring) {
      const focusedAnnotationId =
        focusedAnnotationIndex >= 0 && focusedAnnotationIndex < filteredAnnotations.length
          ? filteredAnnotations[focusedAnnotationIndex]?.id
          : null;
      const focusedChanged =
        focusedAnnotationId !== null && changes.some((change) => change.id === focusedAnnotationId);
      void tick().then(() => {
        if (
          destroyed ||
          !annotationsVisible ||
          !annotationsScrollContainer ||
          isProgrammaticScrollSettling(annotationsScrollContainer) ||
          !(document.activeElement instanceof HTMLElement) ||
          !annotationsListElement?.contains(document.activeElement)
        ) {
          return;
        }
        const focusedInWindow =
          focusedAnnotationIndex >= annotationVirtualWindow.startIndex &&
          focusedAnnotationIndex < annotationVirtualWindow.endIndex;
        if (!focusedInWindow && !focusedChanged) return;
        alignAnnotationFocusedTarget(document.activeElement);
      });
    }
  }

  function handleTocHeightsChanged(changes: readonly MeasuredHeightChange[]): void {
    const suppressAnchoring = isProgrammaticScrollSettling(tocScrollContainer);
    if (tocVisible && tocVirtualized && tocScrollContainer) {
      syncTocVirtualMetrics();
      const anchored = anchorPanelScrollTop({
        items: tocRowEntities,
        changes,
        heightCache: tocHeightCache,
        estimatedHeightPx: tocRowHeight,
        gapPx: 0,
        listOffsetTop: tocListOffsetTop,
        scrollTop: tocScrollContainer.scrollTop,
        focusedIndex: focusedTocIndex,
        suppressAnchoring,
      });
      if (anchored !== tocScrollContainer.scrollTop) {
        tocScrollContainer.scrollTop = anchored;
      }
      tocScrollTop = tocScrollContainer.scrollTop;
    }
    tocHeightsVersion += 1;
    if (tocVisible && tocVirtualized && !suppressAnchoring) {
      const focusedTocId =
        focusedTocIndex >= 0 && focusedTocIndex < tocRowEntities.length
          ? tocRowEntities[focusedTocIndex]?.id
          : null;
      const focusedChanged =
        focusedTocId !== null && changes.some((change) => change.id === focusedTocId);
      void tick().then(() => {
        if (
          destroyed ||
          !tocVisible ||
          !tocVirtualized ||
          !tocScrollContainer ||
          isProgrammaticScrollSettling(tocScrollContainer) ||
          !(document.activeElement instanceof HTMLElement)
        ) {
          return;
        }
        const focusedTreeItem = document.activeElement.closest<HTMLElement>('[data-toc-index]');
        if (focusedTreeItem && tocScrollContainer.contains(focusedTreeItem)) {
          const focusedIdx = Number(focusedTreeItem.dataset.tocIndex);
          if (Number.isInteger(focusedIdx) && focusedIdx >= 0 && focusedIdx < tocRows.length) {
            const focusedInWindow =
              focusedIdx >= tocVirtualWindow.startIndex && focusedIdx < tocVirtualWindow.endIndex;
            if (!focusedInWindow && !focusedChanged) return;
            alignTocFocusedControl(tocScrollContainer, focusedTreeItem, focusedIdx);
          }
        }
      });
    }
  }

  function alignSearchFocusedTarget(target: HTMLElement): void {
    if (!searchScrollContainer) return;
    const card = target.closest<HTMLElement>('[data-search-result-index]');
    if (card) {
      const index = Number(card.dataset.searchResultIndex);
      if (Number.isInteger(index) && index >= 0 && index < searchResults.length) {
        focusedSearchIndex = index;
        syncSearchVirtualMetrics(false);
        const measured = measureControlBoundsInContainer(searchScrollContainer, target);
        const nextScrollTop = measured
          ? targetScrollTopForControlBounds(
              measured.top,
              measured.height,
              searchScrollContainer.scrollTop,
              searchViewportHeight,
            )
          : targetScrollTopForPanelItem(
              searchVirtualLayout,
              index,
              searchListOffsetTop,
              searchScrollContainer.scrollTop,
              searchViewportHeight,
              resolveCardControlFallbackAlign(
                card,
                target,
                searchVirtualLayout.heights[index] ?? searchResultEstimatedHeight,
                searchViewportHeight,
              ),
            );
        if (nextScrollTop !== searchScrollContainer.scrollTop) {
          searchScrollContainer.scrollTop = nextScrollTop;
        }
        searchScrollTop = searchScrollContainer.scrollTop;
      }
      return;
    }
    focusedSearchIndex = -1;
    if (target !== searchScrollContainer && searchScrollContainer.contains(target)) {
      searchScrollTop = alignNonCardControlInContainer(searchScrollContainer, target);
    }
  }

  function handleSearchHeightsChanged(changes: readonly MeasuredHeightChange[]): void {
    const suppressAnchoring = isProgrammaticScrollSettling(searchScrollContainer);
    if (searchVisible && searchScrollContainer) {
      syncSearchVirtualMetrics(false);
      const anchored = anchorPanelScrollTop({
        items: virtualSearchItems,
        changes,
        heightCache: searchHeightCache,
        estimatedHeightPx: searchResultEstimatedHeight,
        gapPx: searchListGapPx,
        listOffsetTop: searchListOffsetTop,
        scrollTop: searchScrollContainer.scrollTop,
        focusedIndex: focusedSearchIndex,
        suppressAnchoring,
      });
      if (anchored !== searchScrollContainer.scrollTop) {
        searchScrollContainer.scrollTop = anchored;
      }
      searchScrollTop = searchScrollContainer.scrollTop;
    }
    searchHeightsVersion += 1;
    if (searchVisible && !suppressAnchoring) {
      const focusedSearchId =
        focusedSearchIndex >= 0 && focusedSearchIndex < virtualSearchItems.length
          ? virtualSearchItems[focusedSearchIndex]?.id
          : null;
      const focusedChanged =
        focusedSearchId !== null && changes.some((change) => change.id === focusedSearchId);
      void tick().then(() => {
        if (
          destroyed ||
          !searchVisible ||
          !searchScrollContainer ||
          isProgrammaticScrollSettling(searchScrollContainer) ||
          !(document.activeElement instanceof HTMLElement) ||
          !searchListElement?.contains(document.activeElement)
        ) {
          return;
        }
        const focusedInWindow =
          focusedSearchIndex >= searchVirtualWindow.startIndex &&
          focusedSearchIndex < searchVirtualWindow.endIndex;
        if (!focusedInWindow && !focusedChanged) return;
        alignSearchFocusedTarget(document.activeElement);
      });
    }
  }

  function getCardFocusableElements(card: HTMLElement): HTMLElement[] {
    return [...card.querySelectorAll<HTMLElement>(CARD_FOCUSABLE_SELECTOR)].filter((element) =>
      isFocusableElement(element),
    );
  }

  function getTabbableDialogElements(panel: HTMLElement): HTMLElement[] {
    return [...panel.querySelectorAll<HTMLElement>(CARD_FOCUSABLE_SELECTOR)].filter(
      (element) => isFocusableElement(element) && element.tabIndex >= 0,
    );
  }

  async function scrollBookmarkIndexIntoView(
    index: number,
    align: PanelScrollAlignment = 'nearest',
  ): Promise<void> {
    if (destroyed || !bookmarksScrollContainer || index < 0 || index >= filteredBookmarks.length)
      return;
    syncBookmarksVirtualMetrics(false);
    const nextScrollTop = targetScrollTopForPanelItem(
      bookmarkVirtualLayout,
      index,
      bookmarksListOffsetTop,
      bookmarksScrollContainer.scrollTop,
      bookmarksViewportHeight,
      align,
    );
    if (nextScrollTop !== bookmarksScrollContainer.scrollTop) {
      bookmarksScrollContainer.scrollTop = nextScrollTop;
    }
    bookmarksScrollTop = bookmarksScrollContainer.scrollTop;
    focusedBookmarkIndex = index;
    await tick();
    if (destroyed || !bookmarksScrollContainer) return;
    syncBookmarksVirtualMetrics(false);
    const settledScrollTop = targetScrollTopForPanelItem(
      bookmarkVirtualLayout,
      index,
      bookmarksListOffsetTop,
      bookmarksScrollContainer.scrollTop,
      bookmarksViewportHeight,
      align,
    );
    if (settledScrollTop !== bookmarksScrollContainer.scrollTop) {
      bookmarksScrollContainer.scrollTop = settledScrollTop;
      bookmarksScrollTop = settledScrollTop;
    }
  }

  async function scrollAnnotationIndexIntoView(
    index: number,
    align: PanelScrollAlignment = 'nearest',
  ): Promise<void> {
    if (
      destroyed ||
      !annotationsScrollContainer ||
      index < 0 ||
      index >= filteredAnnotations.length
    ) {
      return;
    }
    syncAnnotationsVirtualMetrics(false);
    const nextScrollTop = targetScrollTopForPanelItem(
      annotationVirtualLayout,
      index,
      annotationsListOffsetTop,
      annotationsScrollContainer.scrollTop,
      annotationsViewportHeight,
      align,
    );
    if (nextScrollTop !== annotationsScrollContainer.scrollTop) {
      annotationsScrollContainer.scrollTop = nextScrollTop;
    }
    annotationsScrollTop = annotationsScrollContainer.scrollTop;
    focusedAnnotationIndex = index;
    await tick();
    if (destroyed || !annotationsScrollContainer) return;
    syncAnnotationsVirtualMetrics(false);
    const settledScrollTop = targetScrollTopForPanelItem(
      annotationVirtualLayout,
      index,
      annotationsListOffsetTop,
      annotationsScrollContainer.scrollTop,
      annotationsViewportHeight,
      align,
    );
    if (settledScrollTop !== annotationsScrollContainer.scrollTop) {
      annotationsScrollContainer.scrollTop = settledScrollTop;
      annotationsScrollTop = settledScrollTop;
    }
  }

  async function scrollSearchIndexIntoView(
    index: number,
    align: PanelScrollAlignment = 'nearest',
  ): Promise<void> {
    if (destroyed || !searchScrollContainer || index < 0 || index >= searchResults.length) {
      return;
    }
    syncSearchVirtualMetrics(false);
    const nextScrollTop = targetScrollTopForPanelItem(
      searchVirtualLayout,
      index,
      searchListOffsetTop,
      searchScrollContainer.scrollTop,
      searchViewportHeight,
      align,
    );
    if (nextScrollTop !== searchScrollContainer.scrollTop) {
      searchScrollContainer.scrollTop = nextScrollTop;
    }
    searchScrollTop = searchScrollContainer.scrollTop;
    focusedSearchIndex = index;
    await tick();
    if (destroyed || !searchScrollContainer) return;
    syncSearchVirtualMetrics(false);
    const settledScrollTop = targetScrollTopForPanelItem(
      searchVirtualLayout,
      index,
      searchListOffsetTop,
      searchScrollContainer.scrollTop,
      searchViewportHeight,
      align,
    );
    if (settledScrollTop !== searchScrollContainer.scrollTop) {
      searchScrollContainer.scrollTop = settledScrollTop;
      searchScrollTop = settledScrollTop;
    }
  }

  async function focusBookmarkCardBoundaryControl(
    index: number,
    boundary: 'first' | 'last',
  ): Promise<void> {
    const align: PanelScrollAlignment = boundary === 'last' ? 'end' : 'start';
    const existingCard = bookmarksListElement?.querySelector<HTMLElement>(
      `[data-bookmark-index="${index}"]`,
    );
    if (existingCard) {
      const focusables = getCardFocusableElements(existingCard);
      const targetControl = boundary === 'last' ? focusables[focusables.length - 1] : focusables[0];
      if (targetControl) {
        targetControl.focus({ preventScroll: true });
        alignBookmarkFocusedTarget(targetControl);
        return;
      }
    }
    const expectedGen = bookmarksPanelGeneration;
    await scrollBookmarkIndexIntoView(index, align);
    if (bookmarksPanelGeneration !== expectedGen) return;
    const targetCard = bookmarksListElement?.querySelector<HTMLElement>(
      `[data-bookmark-index="${index}"]`,
    );
    if (!targetCard) return;
    const focusables = getCardFocusableElements(targetCard);
    const targetControl = boundary === 'last' ? focusables[focusables.length - 1] : focusables[0];
    if (!targetControl) return;
    targetControl.focus({ preventScroll: true });
    alignBookmarkFocusedTarget(targetControl);
  }

  async function focusAnnotationCardBoundaryControl(
    index: number,
    boundary: 'first' | 'last',
  ): Promise<void> {
    const align: PanelScrollAlignment = boundary === 'last' ? 'end' : 'start';
    const existingCard = annotationsListElement?.querySelector<HTMLElement>(
      `[data-annotation-index="${index}"]`,
    );
    if (existingCard) {
      const focusables = getCardFocusableElements(existingCard);
      const targetControl = boundary === 'last' ? focusables[focusables.length - 1] : focusables[0];
      if (targetControl) {
        targetControl.focus({ preventScroll: true });
        alignAnnotationFocusedTarget(targetControl);
        return;
      }
    }
    const expectedGen = annotationsPanelGeneration;
    await scrollAnnotationIndexIntoView(index, align);
    if (annotationsPanelGeneration !== expectedGen) return;
    const targetCard = annotationsListElement?.querySelector<HTMLElement>(
      `[data-annotation-index="${index}"]`,
    );
    if (!targetCard) return;
    const focusables = getCardFocusableElements(targetCard);
    const targetControl = boundary === 'last' ? focusables[focusables.length - 1] : focusables[0];
    if (!targetControl) return;
    targetControl.focus({ preventScroll: true });
    alignAnnotationFocusedTarget(targetControl);
  }

  async function focusSearchCardBoundaryControl(
    index: number,
    boundary: 'first' | 'last',
  ): Promise<void> {
    const align: PanelScrollAlignment = boundary === 'last' ? 'end' : 'start';
    const existingCard = searchListElement?.querySelector<HTMLElement>(
      `[data-search-result-index="${index}"]`,
    );
    if (existingCard) {
      const focusables = getCardFocusableElements(existingCard);
      const targetControl = boundary === 'last' ? focusables[focusables.length - 1] : focusables[0];
      if (targetControl) {
        targetControl.focus({ preventScroll: true });
        alignSearchFocusedTarget(targetControl);
        return;
      }
    }
    const expectedGen = searchPanelGeneration;
    await scrollSearchIndexIntoView(index, align);
    if (searchPanelGeneration !== expectedGen) return;
    const targetCard = searchListElement?.querySelector<HTMLElement>(
      `[data-search-result-index="${index}"]`,
    );
    if (!targetCard) return;
    const focusables = getCardFocusableElements(targetCard);
    const targetControl = boundary === 'last' ? focusables[focusables.length - 1] : focusables[0];
    if (!targetControl) return;
    targetControl.focus({ preventScroll: true });
    alignSearchFocusedTarget(targetControl);
  }

  function handleBookmarksPanelFocusIn(event: FocusEvent): void {
    if (!bookmarksScrollContainer) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    alignBookmarkFocusedTarget(target);
  }

  function handleBookmarksFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (!next || !bookmarksListElement?.contains(next)) {
      focusedBookmarkIndex = -1;
    }
  }

  function handleAnnotationsPanelFocusIn(event: FocusEvent): void {
    if (!annotationsScrollContainer) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    alignAnnotationFocusedTarget(target);
  }

  function handleAnnotationsFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (!next || !annotationsListElement?.contains(next)) {
      focusedAnnotationIndex = -1;
    }
  }

  async function continueBookmarkTabbing(event: KeyboardEvent): Promise<void> {
    if (event.defaultPrevented || event.isComposing) return;
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === 'Escape' &&
      editingBookmarkId !== null &&
      !hasTopLevelAlert()
    ) {
      event.preventDefault();
      cancelActiveBookmarkEdit();
      return;
    }
    if (
      event.key !== 'Tab' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !bookmarksPanel ||
      !bookmarksScrollContainer ||
      !bookmarksListElement ||
      filteredBookmarks.length === 0 ||
      hasTopLevelAlert()
    ) {
      return;
    }

    const active = document.activeElement as HTMLElement | null;
    const card = (event.target as Element | null)?.closest<HTMLElement>('[data-bookmark-index]');
    if (card && bookmarksListElement.contains(card)) {
      const index = Number(card.dataset.bookmarkIndex);
      if (!Number.isInteger(index) || index < 0 || index >= filteredBookmarks.length) return;
      const focusables = getCardFocusableElements(card);
      if (focusables.length === 0) return;
      const boundaryControl = event.shiftKey ? focusables[0] : focusables[focusables.length - 1];
      if (active !== boundaryControl) return;

      const nextIndex = index + (event.shiftKey ? -1 : 1);
      if (nextIndex < 0 || nextIndex >= filteredBookmarks.length) return;
      if (bookmarksListElement.querySelector(`[data-bookmark-index="${nextIndex}"]`)) return;

      event.preventDefault();
      await focusBookmarkCardBoundaryControl(nextIndex, event.shiftKey ? 'last' : 'first');
      return;
    }

    const dialogFocusables = getTabbableDialogElements(bookmarksPanel);
    if (dialogFocusables.length === 0) return;
    const beforeList = dialogFocusables.filter(
      (element) =>
        !bookmarksListElement!.contains(element) &&
        Boolean(
          element.compareDocumentPosition(bookmarksListElement!) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
    );
    const afterList = dialogFocusables.filter(
      (element) =>
        !bookmarksListElement!.contains(element) &&
        Boolean(
          element.compareDocumentPosition(bookmarksListElement!) & Node.DOCUMENT_POSITION_PRECEDING,
        ),
    );

    if (event.shiftKey) {
      if (active === dialogFocusables[0] && afterList.length === 0) {
        event.preventDefault();
        await focusBookmarkCardBoundaryControl(filteredBookmarks.length - 1, 'last');
        return;
      }
      if (
        afterList.length > 0 &&
        active === afterList[0] &&
        !bookmarksListElement.querySelector(
          `[data-bookmark-index="${filteredBookmarks.length - 1}"]`,
        )
      ) {
        event.preventDefault();
        await focusBookmarkCardBoundaryControl(filteredBookmarks.length - 1, 'last');
      }
      return;
    }

    if (
      beforeList.length > 0 &&
      active === beforeList[beforeList.length - 1] &&
      !bookmarksListElement.querySelector('[data-bookmark-index="0"]')
    ) {
      event.preventDefault();
      await focusBookmarkCardBoundaryControl(0, 'first');
    }
  }

  async function continueAnnotationTabbing(event: KeyboardEvent): Promise<void> {
    if (event.defaultPrevented || event.isComposing) return;
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === 'Escape' &&
      editingAnnotationId !== null &&
      !hasTopLevelAlert()
    ) {
      event.preventDefault();
      cancelActiveAnnotationEdit();
      return;
    }
    if (
      event.key !== 'Tab' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !annotationsPanel ||
      !annotationsScrollContainer ||
      !annotationsListElement ||
      filteredAnnotations.length === 0 ||
      hasTopLevelAlert()
    ) {
      return;
    }

    const active = document.activeElement as HTMLElement | null;
    const card = (event.target as Element | null)?.closest<HTMLElement>('[data-annotation-index]');
    if (card && annotationsListElement.contains(card)) {
      const index = Number(card.dataset.annotationIndex);
      if (!Number.isInteger(index) || index < 0 || index >= filteredAnnotations.length) return;
      const focusables = getCardFocusableElements(card);
      if (focusables.length === 0) return;
      const boundaryControl = event.shiftKey ? focusables[0] : focusables[focusables.length - 1];
      if (active !== boundaryControl) return;

      const nextIndex = index + (event.shiftKey ? -1 : 1);
      if (nextIndex < 0 || nextIndex >= filteredAnnotations.length) return;
      if (annotationsListElement.querySelector(`[data-annotation-index="${nextIndex}"]`)) return;

      event.preventDefault();
      await focusAnnotationCardBoundaryControl(nextIndex, event.shiftKey ? 'last' : 'first');
      return;
    }

    const dialogFocusables = getTabbableDialogElements(annotationsPanel);
    if (dialogFocusables.length === 0) return;
    const beforeList = dialogFocusables.filter(
      (element) =>
        !annotationsListElement!.contains(element) &&
        Boolean(
          element.compareDocumentPosition(annotationsListElement!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
    );
    const afterList = dialogFocusables.filter(
      (element) =>
        !annotationsListElement!.contains(element) &&
        Boolean(
          element.compareDocumentPosition(annotationsListElement!) &
          Node.DOCUMENT_POSITION_PRECEDING,
        ),
    );

    if (event.shiftKey) {
      if (active === dialogFocusables[0] && afterList.length === 0) {
        event.preventDefault();
        await focusAnnotationCardBoundaryControl(filteredAnnotations.length - 1, 'last');
        return;
      }
      if (
        afterList.length > 0 &&
        active === afterList[0] &&
        !annotationsListElement.querySelector(
          `[data-annotation-index="${filteredAnnotations.length - 1}"]`,
        )
      ) {
        event.preventDefault();
        await focusAnnotationCardBoundaryControl(filteredAnnotations.length - 1, 'last');
      }
      return;
    }

    if (
      beforeList.length > 0 &&
      active === beforeList[beforeList.length - 1] &&
      !annotationsListElement.querySelector('[data-annotation-index="0"]')
    ) {
      event.preventDefault();
      await focusAnnotationCardBoundaryControl(0, 'first');
    }
  }

  function handleSearchPanelFocusIn(event: FocusEvent): void {
    if (!searchScrollContainer) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    alignSearchFocusedTarget(target);
  }

  function handleSearchFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (!next || !searchListElement?.contains(next)) {
      focusedSearchIndex = -1;
    }
  }

  async function continueSearchTabbing(event: KeyboardEvent): Promise<void> {
    if (
      event.key !== 'Tab' ||
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !searchPanel ||
      !searchScrollContainer ||
      !searchListElement ||
      searchResults.length === 0 ||
      hasTopLevelAlert()
    ) {
      return;
    }

    const active = document.activeElement as HTMLElement | null;
    const card = (event.target as Element | null)?.closest<HTMLElement>(
      '[data-search-result-index]',
    );
    if (card && searchListElement.contains(card)) {
      const index = Number(card.dataset.searchResultIndex);
      if (!Number.isInteger(index) || index < 0 || index >= searchResults.length) return;
      const focusables = getCardFocusableElements(card);
      if (focusables.length === 0) return;
      const boundaryControl = event.shiftKey ? focusables[0] : focusables[focusables.length - 1];
      if (active !== boundaryControl) return;

      const nextIndex = index + (event.shiftKey ? -1 : 1);
      if (nextIndex < 0 || nextIndex >= searchResults.length) return;
      if (searchListElement.querySelector(`[data-search-result-index="${nextIndex}"]`)) return;

      event.preventDefault();
      await focusSearchCardBoundaryControl(nextIndex, event.shiftKey ? 'last' : 'first');
      return;
    }

    const dialogFocusables = getTabbableDialogElements(searchPanel);
    if (dialogFocusables.length === 0) return;
    const beforeList = dialogFocusables.filter(
      (element) =>
        !searchListElement!.contains(element) &&
        Boolean(
          element.compareDocumentPosition(searchListElement!) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
    );
    const afterList = dialogFocusables.filter(
      (element) =>
        !searchListElement!.contains(element) &&
        Boolean(
          element.compareDocumentPosition(searchListElement!) & Node.DOCUMENT_POSITION_PRECEDING,
        ),
    );

    if (event.shiftKey) {
      if (active === dialogFocusables[0] && afterList.length === 0) {
        event.preventDefault();
        await focusSearchCardBoundaryControl(searchResults.length - 1, 'last');
        return;
      }
      if (
        afterList.length > 0 &&
        active === afterList[0] &&
        !searchListElement.querySelector(`[data-search-result-index="${searchResults.length - 1}"]`)
      ) {
        event.preventDefault();
        await focusSearchCardBoundaryControl(searchResults.length - 1, 'last');
      }
      return;
    }

    if (
      beforeList.length > 0 &&
      active === beforeList[beforeList.length - 1] &&
      !searchListElement.querySelector('[data-search-result-index="0"]')
    ) {
      event.preventDefault();
      await focusSearchCardBoundaryControl(0, 'first');
    }
  }

  let resolvedLocationTocState: {
    cfi: string;
    href: string;
    spineIndex: number;
    passedAnchorsKey: string | null;
    chapterLabel: string | null;
    tocIndex: IndexedToc;
    selectedTocHref: string | null;
    selectedTocRowIndex: number;
    selectedTocCfi: string | null;
  } | null = null;

  const activeTocIndex = $derived.by(() => {
    if (!location) return -1;
    if (
      selectedTocRowIndex >= 0 &&
      selectedTocRowIndex < tocRows.length &&
      selectedTocCfi !== null &&
      location.cfi === selectedTocCfi
    ) {
      return selectedTocRowIndex;
    }
    return resolveActiveTocIndex(tocIndex, {
      href:
        selectedTocHref !== null && location.cfi === selectedTocCfi
          ? selectedTocHref
          : location.href,
      spineIndex: location.spineIndex,
      passedAnchors: location.passedAnchors,
      spineHrefs,
    });
  });
  const activeSectionLabel = $derived.by(() => {
    if (!location) return t('reader.openingBook');
    if (
      location.chapterLabel !== undefined &&
      resolvedLocationTocState !== null &&
      resolvedLocationTocState.cfi === location.cfi &&
      resolvedLocationTocState.href === location.href &&
      resolvedLocationTocState.spineIndex === location.spineIndex &&
      resolvedLocationTocState.chapterLabel === location.chapterLabel &&
      resolvedLocationTocState.passedAnchorsKey ===
        (location.passedAnchors ? location.passedAnchors.join('\u0000') : null) &&
      resolvedLocationTocState.tocIndex === tocIndex &&
      resolvedLocationTocState.selectedTocHref === selectedTocHref &&
      resolvedLocationTocState.selectedTocRowIndex === selectedTocRowIndex &&
      resolvedLocationTocState.selectedTocCfi === selectedTocCfi
    ) {
      return location.chapterLabel || localizedSectionFallback(location.spineIndex);
    }
    return (
      tocRows[activeTocIndex]?.label.trim() ||
      sectionLabelForHref(
        tocIndex.labels,
        location.href,
        location.spineIndex,
        spineHrefs,
        localizedSectionFallback,
      )
    );
  });

  function tocViewportHeight(container: HTMLElement, rowHeight = tocRowHeight): number {
    return container.clientHeight > 0
      ? container.clientHeight
      : Math.max(TOC_FALLBACK_VIEWPORT_HEIGHT_PX, rowHeight * 8);
  }

  function clampTocScrollTop(
    scrollTop: number,
    viewportHeight: number,
    totalHeight = tocVirtualLayout.totalHeight,
  ): number {
    const maxScrollTop = Math.max(0, tocListOffsetTop + totalHeight - viewportHeight);
    return Math.min(maxScrollTop, Math.max(0, scrollTop));
  }

  function refreshTocRowHeight(scaleExistingScroll = false): void {
    const { rootFontPx, textScaling } = readTypographyMetrics();
    const prevHeight = tocRowHeight;
    const nextHeight = tocRowHeightFor(rootFontPx, textScaling);
    const typographyChanged =
      rootFontPx !== typographyRootFontPx || textScaling !== typographyTextScaling;
    tocTypographyDirty = false;
    if (typographyChanged) {
      typographyRootFontPx = rootFontPx;
      typographyTextScaling = textScaling;
      tocHeightCache.clear();
      bookmarkHeightCache.clear();
      annotationHeightCache.clear();
      searchHeightCache.clear();
      tocHeightsVersion += 1;
      bookmarkHeightsVersion += 1;
      annotationHeightsVersion += 1;
      searchHeightsVersion += 1;
    }
    if (nextHeight !== prevHeight) {
      tocRowHeight = nextHeight;
      if (
        scaleExistingScroll &&
        tocScrollContainer &&
        prevHeight > 0 &&
        tocScrollContainer.scrollTop > 0
      ) {
        const viewportHeight = tocViewportHeight(tocScrollContainer, nextHeight);
        const scaledTop = Math.round((tocScrollContainer.scrollTop / prevHeight) * nextHeight);
        tocScrollContainer.scrollTop = clampTocScrollTop(
          scaledTop,
          viewportHeight,
          tocRows.length * nextHeight,
        );
        tocScrollTop = tocScrollContainer.scrollTop;
      }
    }
  }

  function updateTocVirtualWindow(explicitFocusedIndex?: number): void {
    if (destroyed || !tocVirtualized || !tocScrollContainer) return;
    if (tocTypographyDirty) refreshTocRowHeight(true);
    syncTocVirtualMetrics();
    if (explicitFocusedIndex !== undefined) {
      focusedTocIndex =
        Number.isInteger(explicitFocusedIndex) &&
        explicitFocusedIndex >= 0 &&
        explicitFocusedIndex < tocRows.length
          ? explicitFocusedIndex
          : -1;
    } else {
      const activeControl = document.activeElement?.closest<HTMLElement>('[data-toc-index]');
      const activeIdx = activeControl ? Number(activeControl.dataset.tocIndex) : -1;
      focusedTocIndex =
        Number.isInteger(activeIdx) && activeIdx >= 0 && activeIdx < tocRows.length
          ? activeIdx
          : -1;
    }
  }

  function scheduleTocVirtualWindow(): void {
    if (destroyed || !tocVirtualized) return;
    syncTocVirtualMetrics();
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function' ||
      tocVirtualizationFrame !== null
    ) {
      return;
    }
    tocVirtualizationFrame = window.requestAnimationFrame(() => {
      tocVirtualizationFrame = null;
      updateTocVirtualWindow();
    });
  }

  function isTocRowVisibleInContainer(container: HTMLElement, index: number): boolean {
    if (index < 0 || index >= tocRows.length) return false;
    const viewportHeight = tocViewportHeight(container);
    const scrollTop = container.scrollTop;
    if (tocVirtualized) {
      const rowTop = tocListOffsetTop + (tocVirtualLayout.offsets[index] ?? index * tocRowHeight);
      const rowHeight = tocVirtualLayout.heights[index] ?? tocRowHeight;
      const rowBottom = rowTop + rowHeight;
      const fullyVisible = rowTop >= scrollTop && rowBottom <= scrollTop + viewportHeight;
      const intersectsCompactViewport =
        rowHeight >= viewportHeight && rowBottom > scrollTop && rowTop < scrollTop + viewportHeight;
      return fullyVisible || intersectsCompactViewport;
    }
    const element = container.querySelector<HTMLElement>(`[data-toc-index="${index}"]`);
    if (!element) return false;
    const measured = measureControlBoundsInContainer(container, element);
    if (!measured) return true;
    const rowTop = measured.top;
    const rowBottom = rowTop + measured.height;
    return (
      (rowTop >= scrollTop && rowBottom <= scrollTop + viewportHeight) ||
      (measured.height >= viewportHeight &&
        rowBottom > scrollTop &&
        rowTop < scrollTop + viewportHeight)
    );
  }

  function firstVisibleTocIndex(container: HTMLElement): number {
    if (tocRows.length === 0) return -1;
    const viewportHeight = tocViewportHeight(container);
    const scrollTop = container.scrollTop;
    if (tocVirtualized) {
      const listScrollTop = Math.max(0, scrollTop - tocListOffsetTop);
      const windowAtTop = calculateVariableHeightWindow(
        tocVirtualLayout,
        listScrollTop,
        viewportHeight,
        0,
      );
      const firstCandidate = Math.min(tocRows.length - 1, Math.max(0, windowAtTop.startIndex));
      const candidateTop = tocListOffsetTop + (tocVirtualLayout.offsets[firstCandidate] ?? 0);
      if (candidateTop < scrollTop && firstCandidate + 1 < tocRows.length) {
        const nextIndex = firstCandidate + 1;
        const nextTop = tocListOffsetTop + (tocVirtualLayout.offsets[nextIndex] ?? 0);
        const nextHeight = tocVirtualLayout.heights[nextIndex] ?? tocRowHeight;
        if (nextTop + nextHeight <= scrollTop + viewportHeight) {
          return nextIndex;
        }
      }
      return firstCandidate;
    }

    const buttons = [...container.querySelectorAll<HTMLElement>('[data-toc-index]')];
    for (const button of buttons) {
      const idx = Number(button.dataset.tocIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= tocRows.length) continue;
      if (isTocRowVisibleInContainer(container, idx)) return idx;
    }
    return 0;
  }

  function firstTargetTocIndex(container: HTMLElement): number {
    if (tocRows.length === 0) return -1;
    if (rovingTocIndex >= 0 && isTocRowVisibleInContainer(container, rovingTocIndex)) {
      return rovingTocIndex;
    }
    if (activeTocIndex >= 0 && isTocRowVisibleInContainer(container, activeTocIndex)) {
      return activeTocIndex;
    }
    return firstVisibleTocIndex(container);
  }

  const effectiveRovingTocIndex = $derived.by(() => {
    if (tocRows.length === 0) return -1;
    if (!tocVirtualized) {
      if (rovingTocIndex >= 0 && rovingTocIndex < tocRows.length) return rovingTocIndex;
      if (activeTocIndex >= 0 && activeTocIndex < tocRows.length) return activeTocIndex;
      return 0;
    }
    if (focusedTocIndex >= 0 && renderedTocIndices.includes(focusedTocIndex)) {
      return focusedTocIndex;
    }
    if (tocScrollContainer) {
      const target = firstTargetTocIndex(tocScrollContainer);
      if (target >= 0 && renderedTocIndices.includes(target)) return target;
    }
    if (rovingTocIndex >= 0 && renderedTocIndices.includes(rovingTocIndex)) {
      return rovingTocIndex;
    }
    if (activeTocIndex >= 0 && renderedTocIndices.includes(activeTocIndex)) {
      return activeTocIndex;
    }
    return renderedTocIndices[0] ?? 0;
  });

  async function initializeTocDialog(
    dialogId = tocDialogId,
    focusRequestId = tocFocusRequestId,
  ): Promise<void> {
    await tick();
    if (
      !isActiveTocDialog(dialogId) ||
      tocFocusRequestId !== focusRequestId ||
      !tocPanel ||
      activeReaderModal()?.panel !== tocPanel
    ) {
      return;
    }
    rovingTocIndex = activeTocIndex >= 0 ? activeTocIndex : 0;
    const container = tocScrollContainer;
    if (container) {
      if (tocVirtualized) {
        refreshTocRowHeight(false);
        syncTocVirtualMetrics();
        const viewportHeight = tocViewportHeight(container);
        if (activeTocIndex >= 0) {
          const itemTop =
            tocListOffsetTop +
            (tocVirtualLayout.offsets[activeTocIndex] ?? activeTocIndex * tocRowHeight);
          const itemHeight = tocVirtualLayout.heights[activeTocIndex] ?? tocRowHeight;
          const centerOffset = Math.max(0, Math.floor((viewportHeight - itemHeight) / 2));
          container.scrollTop = clampTocScrollTop(itemTop - centerOffset, viewportHeight);
        } else {
          container.scrollTop = 0;
        }
        updateTocVirtualWindow(activeTocIndex);
        await tick();
      } else if (activeTocIndex >= 0) {
        const viewportHeight = tocViewportHeight(container, TOC_ROW_HEIGHT_PX);
        const currentItem = container.querySelector<HTMLElement>('[aria-current="location"]');
        const itemHeight =
          currentItem && currentItem.offsetHeight > 0
            ? currentItem.offsetHeight
            : TOC_ROW_HEIGHT_PX;
        const itemTop =
          currentItem && currentItem.offsetTop > 0
            ? currentItem.offsetTop
            : activeTocIndex * TOC_ROW_HEIGHT_PX;
        const centerOffset = Math.max(0, Math.floor((viewportHeight - itemHeight) / 2));
        const maxScrollTop =
          container.scrollHeight > viewportHeight
            ? container.scrollHeight - viewportHeight
            : Math.max(0, tocRows.length * TOC_ROW_HEIGHT_PX - viewportHeight);
        container.scrollTop = Math.min(maxScrollTop, Math.max(0, itemTop - centerOffset));
        currentItem?.scrollIntoView?.({ block: 'center' });
      } else {
        container.scrollTop = 0;
      }
    }
    if (
      !isTopTocDialog(dialogId) ||
      tocFocusRequestId !== focusRequestId ||
      !tocPanel ||
      activeReaderModal()?.panel !== tocPanel
    ) {
      return;
    }
    const currentItem = container?.querySelector<HTMLElement>('[aria-current="location"]') ?? null;
    if (currentItem) {
      focusedTocIndex = activeTocIndex;
      rovingTocIndex = activeTocIndex;
      currentItem.focus({ preventScroll: true });
      if (container) {
        alignTocFocusedControl(container, currentItem, activeTocIndex);
      }
    } else {
      focusFirstElement(tocPanel);
    }
  }

  function handleTocFocusIn(event: FocusEvent): void {
    if (!tocScrollContainer) return;
    const control = (event.target as Element | null)?.closest<HTMLElement>('[data-toc-index]');
    const index = control ? Number(control.dataset.tocIndex) : -1;
    if (!Number.isInteger(index) || index < 0 || index >= tocRows.length) return;
    rovingTocIndex = index;
    focusedTocIndex = index;
    if (!tocVirtualized) {
      if (control) alignNonCardControlInContainer(tocScrollContainer, control);
      return;
    }
    syncTocVirtualMetrics();
    const measured = control ? measureControlBoundsInContainer(tocScrollContainer, control) : null;
    const nextScrollTop = measured
      ? targetScrollTopForControlBounds(
          measured.top,
          measured.height,
          tocScrollContainer.scrollTop,
          tocViewportHeightPx,
        )
      : targetScrollTopForPanelItem(
          tocVirtualLayout,
          index,
          tocListOffsetTop,
          tocScrollContainer.scrollTop,
          tocViewportHeightPx,
        );
    if (nextScrollTop !== tocScrollContainer.scrollTop) {
      tocScrollContainer.scrollTop = nextScrollTop;
    }
    updateTocVirtualWindow(index);
  }

  function handleTocFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (!next || !tocScrollContainer?.contains(next)) {
      focusedTocIndex = -1;
    }
    if (tocVirtualized) {
      scheduleTocVirtualWindow();
    }
  }

  async function focusTocRow(index: number): Promise<void> {
    const dialogId = tocDialogId;
    const container = tocScrollContainer;
    const panel = tocPanel;
    if (
      !container ||
      !panel ||
      index < 0 ||
      index >= tocRows.length ||
      !isTopTocDialog(dialogId) ||
      activeReaderModal()?.panel !== panel
    ) {
      return;
    }
    const requestId = ++tocFocusRequestId;
    rovingTocIndex = index;
    if (tocVirtualized) {
      syncTocVirtualMetrics();
      const nextScrollTop = targetScrollTopForPanelItem(
        tocVirtualLayout,
        index,
        tocListOffsetTop,
        container.scrollTop,
        tocViewportHeightPx,
      );
      if (nextScrollTop !== container.scrollTop) {
        container.scrollTop = nextScrollTop;
      }
      updateTocVirtualWindow(index);
    } else {
      focusedTocIndex = index;
    }
    await tick();
    if (
      !isTopTocDialog(dialogId) ||
      tocFocusRequestId !== requestId ||
      tocScrollContainer !== container ||
      activeReaderModal()?.panel !== panel
    ) {
      return;
    }
    const targetButton = container.querySelector<HTMLButtonElement>(`[data-toc-index="${index}"]`);
    if (!targetButton) return;
    targetButton.focus({ preventScroll: true });
    if (tocVirtualized) {
      syncTocVirtualMetrics();
      const measured = measureControlBoundsInContainer(container, targetButton);
      const settledScrollTop = measured
        ? targetScrollTopForControlBounds(
            measured.top,
            measured.height,
            container.scrollTop,
            tocViewportHeightPx,
          )
        : targetScrollTopForPanelItem(
            tocVirtualLayout,
            index,
            tocListOffsetTop,
            container.scrollTop,
            tocViewportHeightPx,
          );
      if (settledScrollTop !== container.scrollTop) {
        container.scrollTop = settledScrollTop;
      }
      updateTocVirtualWindow(index);
    } else {
      alignNonCardControlInContainer(container, targetButton);
    }
  }

  function handleTocDialogKeydown(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.key !== 'Tab' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      tocRows.length === 0 ||
      !tocPanel ||
      !tocScrollContainer ||
      !isTopTocDialog(tocDialogId)
    ) {
      return;
    }
    const active = document.activeElement;
    const isCloseButton =
      active instanceof HTMLButtonElement &&
      tocPanel.contains(active) &&
      !tocScrollContainer.contains(active);
    if (!isCloseButton) return;

    event.preventDefault();
    const targetIndex = firstTargetTocIndex(tocScrollContainer);
    if (targetIndex < 0) return;
    void focusTocRow(targetIndex);
  }

  async function selectTocItem(
    href: string,
    rowIndex: number,
    triggerElement: HTMLElement | null = null,
  ): Promise<void> {
    const activeSession = session;
    if (!activeSession || !tocVisible || hasTopLevelAlert()) return;
    linkReturnRevision += 1;
    flushPendingAppearance();
    const opener = triggerElement ?? activeElement();
    tocFocusRequestId += 1;
    tocSelectionRequestId += 1;
    const operation: TocSelectionOperation = {
      session: activeSession,
      dialogId: tocDialogId,
      requestId: tocSelectionRequestId,
      navigationAttempt: ++navigationGeneration,
      href,
      rowIndex,
      hasFragment: Boolean(decodeHrefFragment(href)),
      settled: false,
    };
    pendingTocSelection = operation;
    awaitingPostDisplayRelocation = false;
    try {
      await activeSession.display(href);
      if (activeSession.wasLastDisplayAborted?.()) return;
      if (ownsTocSelection(operation)) {
        if (operation.hasFragment) {
          if (!operation.settled) {
            selectedTocHref = href;
            selectedTocRowIndex = rowIndex;
            selectedTocCfi = location?.cfi ?? null;
            awaitingPostDisplayRelocation = true;
          }
        } else {
          selectedTocHref = null;
          selectedTocRowIndex = -1;
          selectedTocCfi = null;
          awaitingPostDisplayRelocation = false;
        }
        closeToc();
        showControls();
      } else if (
        session === activeSession &&
        isTopTocDialog(operation.dialogId) &&
        tocSelectionRequestId === operation.requestId &&
        pendingTocSelection === operation
      ) {
        closeToc();
      }
    } catch (cause) {
      if (!ownsTocSelection(operation) || activeSession.wasLastDisplayAborted?.()) return;
      if (operation.settled) {
        selectedTocHref = null;
        selectedTocRowIndex = -1;
        selectedTocCfi = null;
      }
      awaitingPostDisplayRelocation = false;
      tocSelectionRequestId += 1;
      pendingTocSelection = null;
      const liveRowButton =
        rowIndex >= 0
          ? (tocScrollContainer?.querySelector<HTMLElement>(`[data-toc-index="${rowIndex}"]`) ??
            null)
          : null;
      const errorReturnTarget =
        opener && opener.isConnected && tocPanel?.contains(opener)
          ? opener
          : (liveRowButton ?? opener);
      openReaderError(
        formatReaderError(cause, 'reader.error.pageDisplayFailed'),
        errorReturnTarget,
      );
    } finally {
      if (pendingTocSelection === operation) {
        pendingTocSelection = null;
      }
    }
  }

  async function handleTocItemKeydown(event: KeyboardEvent, index: number): Promise<void> {
    if (event.defaultPrevented) return;
    if (
      !tocScrollContainer ||
      !tocPanel ||
      !isTopTocDialog(tocDialogId) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      focusFirstElement(tocPanel);
      return;
    }
    if (!event.shiftKey && (event.key === 'PageDown' || event.key === 'PageUp')) {
      const metrics = getDialogScrollableMetrics(tocScrollContainer);
      if (metrics.maxScrollTop > 0) {
        event.preventDefault();
        if (
          scrollElementByPage(
            tocScrollContainer,
            event.key === 'PageDown' ? 'next' : 'previous',
            metrics,
          )
        ) {
          scheduleTocVirtualWindow();
        }
      }
      return;
    }
    const row = tocRows[index];
    if (!row) return;
    const isRtlTree =
      activeDirection === 'rtl' ||
      (event.currentTarget instanceof Element &&
        event.currentTarget.closest('[dir]')?.getAttribute('dir')?.toLowerCase() === 'rtl');
    const childKey = isRtlTree ? 'ArrowLeft' : 'ArrowRight';
    const parentKey = isRtlTree ? 'ArrowRight' : 'ArrowLeft';
    let targetIndex = index;
    if (event.key === 'ArrowDown') {
      targetIndex = Math.min(tocRows.length - 1, index + 1);
    } else if (event.key === 'ArrowUp') {
      targetIndex = Math.max(0, index - 1);
    } else if (event.key === childKey) {
      if (row.firstChildIndex >= 0) {
        targetIndex = row.firstChildIndex;
      }
    } else if (event.key === parentKey) {
      if (row.parentIndex >= 0) {
        targetIndex = row.parentIndex;
      }
    } else if (event.key === 'Home') {
      targetIndex = 0;
    } else if (event.key === 'End') {
      targetIndex = tocRows.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    if (targetIndex === index) return;
    await focusTocRow(targetIndex);
  }

  function searchResultSectionLabel(result: ReaderSearchResult): string {
    return sectionLabelForHref(
      tocIndex.labels,
      result.href,
      result.spineIndex,
      spineHrefs,
      localizedSectionFallback,
    );
  }

  function updateDocumentTitle(): void {
    const section = location
      ? ` · ${activeSectionLabel} · ${t('reader.documentTitlePage', { page: location.pageIndex + 1 })}`
      : '';
    appliedDocumentTitle = `${title}${section} · Turnleaf`;
    document.title = appliedDocumentTitle;
  }

  function returnProgressLabel(): string | null {
    const percentage = returnStack[0]?.percentage;
    return typeof percentage === 'number' ? `${Math.round(percentage * 100)}%` : null;
  }

  function excursionReturnLabel(): string {
    const progress = returnProgressLabel();
    const count = returnStack.length;
    if (progress) {
      return count > 1
        ? t('reader.excursionReturnToCount', { progress, count })
        : t('reader.excursionReturnTo', { progress });
    }
    return count > 1 ? t('reader.excursionReturnCount', { count }) : t('reader.excursionReturn');
  }

  function excursionReturnAriaLabel(): string {
    const progress = returnProgressLabel();
    const count = returnStack.length;
    if (progress) {
      return count > 1
        ? t('reader.excursionReturnToCountAriaLabel', { progress, count })
        : t('reader.excursionReturnToAriaLabel', { progress });
    }
    return count > 1
      ? t('reader.excursionReturnCountAriaLabel', { count })
      : t('reader.excursionReturnAriaLabel');
  }

  function currentProgressLabel(): string {
    return `${Math.round((location?.percentage ?? 0) * 100)}%`;
  }

  function displayedProgressPercent(): number {
    return scrubPreviewPercent ?? Math.round((location?.percentage ?? 0) * 100);
  }

  function scheduleChromeHide(): void {
    if (hideTimer !== null) window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      hideTimer = null;
      if (hasOpenReaderPanel()) return;
      const focused = document.activeElement;
      const restoreToolbarFocus = Boolean(
        readerToolbar && focused && readerToolbar.contains(focused),
      );
      // The footer leaves the DOM too: move keyboard focus to the button that brings it back
      // first, so it never falls to <body>.
      if (
        !restoreToolbarFocus &&
        footerVisible &&
        !footerAlwaysShown &&
        focused?.closest('.reader-bottom')
      ) {
        (progressRevealButton ?? topRevealButton)?.focus({ preventScroll: true });
      }
      hideControls();
      footerVisible = false;
      if (restoreToolbarFocus) void tick().then(() => topRevealButton?.focus());
    }, 5_000);
  }

  function flushPendingAppearance(): void {
    if (appearanceFrame === null) return;
    window.cancelAnimationFrame(appearanceFrame);
    appearanceFrame = null;
    if (!destroyed) session?.applyAppearance(readerAppearance());
  }

  function readerAppearance(): Appearance {
    return { ...appearance, mode: resolvedReadingMode, fontSize: readerFontSize };
  }

  function handleSystemUiModeChange(nextMode: UiMode): void {
    if (destroyed || nextMode === systemUiMode) return;
    systemUiMode = nextMode;
    if (appearance.mode === 'system') {
      session?.applyAppearance(readerAppearance());
      void nativeFeatures?.setSystemBarsStyle(nextMode);
    }
  }

  function handleWindowFocus(): void {
    handleSystemUiModeChange(resolveSystemUiMode());
  }

  function handleDynamicTypeChange(): void {
    if (destroyed) return;
    systemTextScale = resolveDynamicTypeScale();
    tocTypographyDirty = true;
    refreshTocRowHeight(tocVisible && tocVirtualized);
    if (!hasCustomFontSize) session?.applyAppearance(readerAppearance());
  }

  function updateAppearance(patch: Partial<Appearance>, deferSessionUpdate = false): void {
    const previousFlow = appearance.flow;
    const flowChanged = patch.flow !== undefined && patch.flow !== previousFlow;
    if (flowChanged) {
      session?.flushPendingNavigation?.();
      flushPendingScrolledCommit();
    }
    if (patch.fontSize !== undefined) hasCustomFontSize = true;
    appearance = {
      ...appearance,
      ...patch,
      margin: patch.margin === undefined ? appearance.margin : clampPageMargin(patch.margin),
      dimming: patch.dimming === undefined ? appearance.dimming : clampScreenDimming(patch.dimming),
    };
    if (flowChanged) {
      if (appearanceFrame !== null) {
        window.cancelAnimationFrame(appearanceFrame);
        appearanceFrame = null;
      }
      session?.applyAppearance(readerAppearance());
    } else if (deferSessionUpdate && typeof window.requestAnimationFrame === 'function') {
      if (appearanceFrame === null) {
        appearanceFrame = window.requestAnimationFrame(() => {
          appearanceFrame = null;
          if (!destroyed) session?.applyAppearance(readerAppearance());
        });
      }
    } else {
      if (appearanceFrame !== null) {
        window.cancelAnimationFrame(appearanceFrame);
        appearanceFrame = null;
      }
      session?.applyAppearance(readerAppearance());
    }
    if (patch.mode !== undefined) {
      void nativeFeatures?.setSystemBarsStyle(readingColorScheme(resolvedReadingMode));
    }
    if (patch.keepAwake !== undefined) {
      void nativeFeatures?.setKeepAwake(patch.keepAwake);
    }
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(flushPendingPreferences, 500);
    showControls();
  }

  function commitSliderAppearance(patch: Partial<Appearance>): void {
    const changed = (Object.keys(patch) as Array<keyof Appearance>).some(
      (key) => appearance[key] !== patch[key],
    );
    if (changed) updateAppearance(patch);
    else flushPendingAppearance();
  }

  function resolvePureChapterLabel(next: ReaderLocation): string | undefined {
    const direct = normalizeBookmarkChapter(next.chapterLabel);
    if (direct) return direct;
    const resolvedTocRow = resolveActiveTocIndex(tocIndex, {
      href: next.href,
      spineIndex: next.spineIndex,
      passedAnchors: next.passedAnchors,
      spineHrefs,
    });
    const rowLabel = normalizeBookmarkChapter(tocIndex.items[resolvedTocRow]?.label);
    if (rowLabel) return rowLabel;
    return normalizeBookmarkChapter(
      sectionLabelForHref(tocIndex.labels, next.href, next.spineIndex, spineHrefs, () => ''),
    );
  }

  function captureCurrentBookmarkExcerpt(): string | undefined {
    const passages =
      session && typeof session.getVisiblePassages === 'function'
        ? session.getVisiblePassages()
        : [];
    for (const passage of passages) {
      const normalized = normalizeBookmarkExcerpt(passage.text);
      if (normalized) return normalized;
    }
    return undefined;
  }

  function readerLocation(next: ReaderLocation, excerpt?: string): CurrentReaderLocation {
    const chapter = resolvePureChapterLabel(next);
    const normalizedExcerpt = normalizeBookmarkExcerpt(excerpt);
    return {
      cfi: next.cfi,
      ...(next.endCfi !== undefined ? { endCfi: next.endCfi } : {}),
      href: next.href,
      percentage: next.percentage,
      ...(chapter ? { chapter } : {}),
      ...(normalizedExcerpt ? { excerpt: normalizedExcerpt } : {}),
    };
  }

  async function syncReaderPreferencesForBook(targetBookId: string): Promise<void> {
    try {
      const targetKeys = readerPreferenceKeys(targetBookId);
      const targetReturnStackKey = returnStackPreferenceKey(targetBookId);
      const stored = await getPreferences([
        targetKeys.bookmarks,
        targetKeys.history,
        targetKeys.annotations,
        targetKeys.noteMeta,
        targetReturnStackKey,
      ]);
      if (destroyed || bookId !== targetBookId) return;
      const currentBookmarksJson = bookmarks.length ? serializeLocations(bookmarks) : undefined;
      const currentHistoryJson = locationHistory.length
        ? serializeLocations(locationHistory)
        : undefined;
      const currentAnnotationsJson = annotations.length
        ? serializeAnnotations(annotations)
        : undefined;

      const storedBookmarks = stored.get(targetKeys.bookmarks);
      const storedHistory = stored.get(targetKeys.history);
      const storedAnnotations = stored.get(targetKeys.annotations);
      const storedNoteMeta = stored.get(targetKeys.noteMeta);
      const storedReturnStack = stored.get(targetReturnStackKey);
      storedNoteMetaRaw = storedNoteMeta;

      const mergedBookmarks = mergeReaderPreferenceValue(
        'readerBookmarks:',
        storedBookmarks,
        currentBookmarksJson,
      );
      const mergedHistory = mergeReaderPreferenceValue(
        'readerHistory:',
        storedHistory,
        currentHistoryJson,
      );
      const mergedAnnotations = mergeReaderPreferenceValue(
        'readerAnnotations:',
        storedAnnotations,
        currentAnnotationsJson,
      );

      let backfilledSyncedBookmarks = false;
      if (mergedBookmarks !== undefined) {
        let nextBookmarks = parseBookmarks(mergedBookmarks);
        if (session && sessionReady) {
          const backfilled = backfillLegacyLocations(nextBookmarks, session, toc);
          if (backfilled.changed) {
            nextBookmarks = backfilled.locations;
            backfilledSyncedBookmarks = true;
          }
        }
        bookmarks = nextBookmarks;
      }
      let backfilledSyncedHistory = false;
      if (mergedHistory !== undefined) {
        let nextHistory = parseLocationHistory(mergedHistory);
        if (session && sessionReady) {
          const backfilled = backfillLegacyLocations(nextHistory, session, toc);
          if (backfilled.changed) {
            nextHistory = backfilled.locations;
            backfilledSyncedHistory = true;
          }
        }
        locationHistory = nextHistory;
      }
      let backfilledSyncedAnnotations = false;
      if (mergedAnnotations !== undefined) {
        let nextAnnotations = parseAnnotations(mergedAnnotations);
        if (session && sessionReady) {
          const backfilled = backfillLegacyAnnotations(nextAnnotations, session, toc);
          if (backfilled.changed) {
            nextAnnotations = backfilled.annotations;
            backfilledSyncedAnnotations = true;
          }
        }
        annotations = nextAnnotations;
        session?.updateHighlights(annotations);
      }
      if (returnStackModified || returnStack.length > 0) {
        const currentReturnStackJson = JSON.stringify(returnStack);
        if (currentReturnStackJson !== storedReturnStack) {
          queuePreference(targetReturnStackKey, currentReturnStackJson);
        }
      } else if (storedReturnStack !== undefined) {
        returnStack = parseReturnStack(storedReturnStack);
        syncLinkReturnTargets(returnStack);
        syncActiveExcursionFromStack(returnStack, location?.spineIndex ?? 0);
      }

      if (
        mergedBookmarks !== undefined &&
        (mergedBookmarks !== storedBookmarks || backfilledSyncedBookmarks)
      ) {
        queuePreference(
          targetKeys.bookmarks,
          backfilledSyncedBookmarks ? serializeLocations(bookmarks) : mergedBookmarks,
        );
      }
      if (
        mergedHistory !== undefined &&
        (mergedHistory !== storedHistory || backfilledSyncedHistory)
      ) {
        queuePreference(
          targetKeys.history,
          backfilledSyncedHistory ? serializeLocations(locationHistory) : mergedHistory,
        );
      }
      if (
        mergedAnnotations !== undefined &&
        (mergedAnnotations !== storedAnnotations || backfilledSyncedAnnotations)
      ) {
        queuePreference(
          targetKeys.annotations,
          backfilledSyncedAnnotations ? serializeAnnotations(annotations) : mergedAnnotations,
        );
      }
      if (bookmarks.length > 0 || annotations.length > 0) {
        queueCurrentBookNoteMeta(targetKeys.noteMeta, storedNoteMeta);
      }
    } catch {
      // Keep in-memory reader notes and bookmarks intact if preference reload fails.
    }
  }

  function buildCurrentBookNoteMetaJson(): string | undefined {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) return undefined;
    const normalizedAuthor =
      author?.trim() ||
      (writers && writers.length > 0
        ? writers
            .map((entry) => entry.trim())
            .filter(Boolean)
            .join(', ')
        : '') ||
      null;
    const normalizedSeries = series?.trim() || null;
    return JSON.stringify({
      title: trimmedTitle,
      author: normalizedAuthor,
      series: normalizedSeries,
      ...optionalPortableBookFields({
        chapterKey,
        libraryId,
        seriesId,
        chapterId,
        fileId,
      }),
    });
  }

  function queueCurrentBookNoteMeta(
    targetKey: string = preferenceKeys.noteMeta,
    existingRaw: string | undefined = storedNoteMetaRaw,
  ): void {
    const incomingRaw = buildCurrentBookNoteMetaJson();
    if (!incomingRaw) return;
    const merged = mergeNoteMetaPreferenceValue(existingRaw, incomingRaw);
    if (merged === undefined || merged === existingRaw) return;
    storedNoteMetaRaw = merged;
    queuePreference(targetKey, merged);
  }

  function queuePreference(key: string, value: string): void {
    const matchedPrefix = READER_PREFERENCE_PREFIXES.find((prefix) => key.startsWith(prefix));
    const targetKey = key.startsWith('readerReturnStack:')
      ? returnStackPreferenceKey(bookId)
      : key.startsWith(NOTE_META_PREFERENCE_PREFIX)
        ? `${NOTE_META_PREFERENCE_PREFIX}${bookId}`
        : matchedPrefix
          ? `${matchedPrefix}${bookId}`
          : key;
    void setPreferences(new Map([[targetKey, value]])).catch(() => undefined);
  }

  function flushPendingPreferences(): void {
    if (saveTimer === null) return;
    window.clearTimeout(saveTimer);
    saveTimer = null;
    flushPendingAppearance();
    queuePreference('appearance', serializeAppearance(appearance));
  }

  function returnLocationKey(entry: Pick<StoredReturnLocation, 'cfi' | 'href'>): string {
    return `${entry.cfi}|${entry.href}`;
  }

  function syncLinkReturnTargets(stack: readonly StoredReturnLocation[]): void {
    if (stack.length === 0) {
      linkReturnTargets.clear();
      excursionEntryOrigins.clear();
      return;
    }
    const activeKeys = new Set(stack.map((entry) => returnLocationKey(entry)));
    for (const key of linkReturnTargets.keys()) {
      if (!activeKeys.has(key)) {
        linkReturnTargets.delete(key);
      }
    }
    for (const key of excursionEntryOrigins.keys()) {
      if (!activeKeys.has(key)) {
        excursionEntryOrigins.delete(key);
      }
    }
  }

  function syncActiveExcursionFromStack(
    stack: readonly StoredReturnLocation[],
    spineIndex: number,
  ): void {
    if (stack.length === 0) {
      activeExcursion = null;
      return;
    }
    const topOrigin = excursionEntryOrigins.get(returnLocationKey(stack[0]!)) ?? 'link';
    activeExcursion = createExcursion(topOrigin, spineIndex);
  }

  function setReturnStack(next: StoredReturnLocation[]): void {
    returnStackModified = true;
    returnStack = next;
    if (next.length === 0) {
      activeExcursion = null;
    }
    syncLinkReturnTargets(next);
    queuePreference(returnStackPreferenceKey(activeBookId), JSON.stringify(next));
  }

  function clearExcursionReturnStack(activeSession: ReaderSession | null = session): void {
    if (returnStack.length === 0) {
      activeExcursion = null;
      return;
    }
    const restoreFocusAfterClear = Boolean(
      excursionControls &&
      typeof document !== 'undefined' &&
      document.activeElement &&
      excursionControls.contains(document.activeElement),
    );
    if (restoreFocusAfterClear) {
      blurIfFocusedInside(excursionControls);
    }
    if (!activeSession?.hasPendingNavigation?.('return')) {
      pendingReturn = null;
      staySupersededReturn = false;
    }
    setReturnStack([]);
    if (restoreFocusAfterClear) {
      void tick().then(() => {
        const currentFocus = activeElement();
        if (destroyed || hasOpenReaderPanel() || (currentFocus && currentFocus !== document.body)) {
          return;
        }
        if (controlsVisible && readerToolbar) {
          focusFirstElement(readerToolbar);
        } else {
          (topRevealButton ?? readerShell)?.focus({ preventScroll: true });
        }
      });
    }
  }

  function reconcileReturnStackWithLocation(restoredCfi: string, restoredHref?: string): void {
    const reconciled = reconcileRestoredReturnStack(returnStack, restoredCfi, restoredHref);
    if (reconciled.length !== returnStack.length) {
      setReturnStack(reconciled);
    }
  }

  function recordHistoryLocation(next: ReaderLocation): void {
    locationHistory = recordLocation(
      locationHistory,
      readerLocation(next),
      undefined,
      t('reader.bookmarks.currentPage'),
    );
    queuePreference(preferenceKeys.history, serializeLocations(locationHistory));
  }

  function resolveLocationWithChapterLabel(
    next: ReaderLocation,
    activeSession: ReaderSession | null = session,
  ): ReaderLocation {
    if (next.chapterLabel !== undefined) return next;
    const useLiveTocIndex = sessionReady && activeSession === session;
    const effectiveToc = useLiveTocIndex
      ? toc
      : toc.length > 0
        ? toc
        : (activeSession?.tableOfContents() ?? []);
    const effectiveSpineHrefs = useLiveTocIndex
      ? spineHrefs
      : spineHrefs.length > 0
        ? spineHrefs
        : (activeSession?.spineHrefs?.() ?? []);
    const effectiveTocIndex =
      useLiveTocIndex ||
      ((effectiveToc === toc || (effectiveToc.length === 0 && toc.length === 0)) &&
        (effectiveSpineHrefs === spineHrefs ||
          (effectiveSpineHrefs.length === 0 && spineHrefs.length === 0)))
        ? tocIndex
        : indexToc(effectiveToc, effectiveSpineHrefs, localizedSectionFallback);
    const resolvedTocRow =
      selectedTocRowIndex >= 0 &&
      selectedTocRowIndex < effectiveTocIndex.items.length &&
      selectedTocCfi !== null &&
      next.cfi === selectedTocCfi
        ? selectedTocRowIndex
        : resolveActiveTocIndex(effectiveTocIndex, {
            href:
              selectedTocHref !== null && next.cfi === selectedTocCfi ? selectedTocHref : next.href,
            spineIndex: next.spineIndex,
            passedAnchors: next.passedAnchors,
            spineHrefs: effectiveSpineHrefs,
          });
    const resolvedChapterLabel =
      effectiveTocIndex.items[resolvedTocRow]?.label.trim() ||
      sectionLabelForHref(
        effectiveTocIndex.labels,
        next.href,
        next.spineIndex,
        effectiveSpineHrefs,
        () => '',
      ).trim() ||
      null;
    const resolvedLocation: ReaderLocation = { ...next, chapterLabel: resolvedChapterLabel };
    resolvedLocationTocState = {
      cfi: resolvedLocation.cfi,
      href: resolvedLocation.href,
      spineIndex: resolvedLocation.spineIndex,
      passedAnchorsKey: resolvedLocation.passedAnchors
        ? resolvedLocation.passedAnchors.join('\u0000')
        : null,
      chapterLabel: resolvedChapterLabel,
      tocIndex: effectiveTocIndex,
      selectedTocHref,
      selectedTocRowIndex,
      selectedTocCfi,
    };
    return resolvedLocation;
  }

  function commitLocationProgress(
    next: ReaderLocation,
    activeSession: ReaderSession | null = session,
  ): void {
    hasCommittedPosition = true;
    localNavigationDuringSession = true;
    if (searchReturnTarget || pendingSearchOrigin) {
      navigationCommittedDuringSearch = true;
    }
    const resolved =
      next.chapterLabel !== undefined ? next : resolveLocationWithChapterLabel(next, activeSession);
    if (location?.cfi === resolved.cfi && location.chapterLabel !== resolved.chapterLabel) {
      location = resolved;
    }
    onRelocated(resolved);
  }

  function commitPendingSearchLocation(): void {
    if (!pendingSearchLocation) return;
    const committed = pendingSearchLocation;
    pendingSearchLocation = null;
    localNavigationDuringSession = true;
    localNavigationRevision += 1;
    if (searchReturnTarget || pendingSearchOrigin) {
      navigationCommittedDuringSearch = true;
    }
    if (returnStack.length > 0) {
      clearExcursionReturnStack();
    }
    hasCommittedPosition = true;
    onRelocated(committed);
    recordHistoryLocation(committed);
  }

  function commitPendingJumpExcursion(): void {
    if (
      activeExcursion?.origin !== 'jump' ||
      returnStack.length === 0 ||
      !location ||
      pendingReturn !== null ||
      Boolean(session?.hasPendingNavigation?.('return'))
    ) {
      return;
    }
    const committed = location;
    localNavigationRevision += 1;
    clearExcursionReturnStack();
    commitLocationProgress(committed);
  }

  function flushPendingReaderState(): void {
    if (destroyed) return;
    session?.flushPendingNavigation?.();
    flushPendingScrolledCommit();
    commitPendingSearchLocation();
    flushPendingAppearance();
    flushPendingPreferences();
  }

  const visibleBookmarks = $derived(
    location ? findBookmarksInRange(bookmarks, readerLocation(location)) : [],
  );
  const pageBookmarked = $derived(visibleBookmarks.length > 0);

  function toggleCurrentBookmark(): void {
    if (!location) return;
    const excerpt = pageBookmarked ? undefined : captureCurrentBookmarkExcerpt();
    const current = readerLocation(location, excerpt);
    const currentPageLabel = t('reader.bookmarks.currentPage');
    const customBookmark =
      visibleBookmarks.find((bookmark) => hasCustomBookmarkLabel(bookmark, currentPageLabel)) ??
      null;
    if (customBookmark) {
      pauseChromeHide();
      selectionMessage = '';
      bookmarkMessage = '';
      readerConfirm = {
        kind: 'delete-bookmark',
        bookmark: customBookmark,
        source: 'current',
        opener: activeElement(),
      };
      return;
    }
    const wasBookmarked = pageBookmarked;
    const next = togglePageBookmark(bookmarks, current, undefined, currentPageLabel);
    if (!wasBookmarked && next.length === bookmarks.length) {
      bookmarkLimitMessage = bookmarkLimitText();
      controlsVisible = true;
      if (!bookmarksVisible) openBookmarks();
      return;
    }
    if (!wasBookmarked) {
      commitPendingSearchLocation();
    }
    bookmarks = next;
    if (editingBookmarkId && !next.some((bookmark) => bookmark.id === editingBookmarkId)) {
      editingBookmarkId = null;
    }
    bookmarkMessage = '';
    bookmarkLimitMessage = '';
    queuePreference(preferenceKeys.bookmarks, serializeLocations(bookmarks));
    if (bookmarks.length > 0) queueCurrentBookNoteMeta();
    if (controlsVisible) resumeChromeHide();
  }

  function startBookmarkEdit(bookmark: StoredReaderLocation): void {
    editingBookmarkId = bookmark.id;
    bookmarkDraft = bookmark.label;
    focusReaderTarget(() => bookmarksPanel, 'bookmark-editor', bookmark.id);
  }

  function saveBookmarkName(bookmark: StoredReaderLocation): void {
    bookmarks = renameBookmark(bookmarks, bookmark.id, bookmarkDraft);
    clearBookmarkEditState();
    queuePreference(preferenceKeys.bookmarks, serializeLocations(bookmarks));
    if (bookmarks.length > 0) queueCurrentBookNoteMeta();
    const stillVisible = filteredBookmarks.some((entry) => entry.id === bookmark.id);
    if (stillVisible) {
      focusReaderTarget(() => bookmarksPanel, 'bookmark-rename', bookmark.id);
    } else {
      focusModal(() => bookmarksPanel);
    }
  }

  function cancelBookmarkEdit(bookmark: StoredReaderLocation): void {
    clearBookmarkEditState();
    const stillVisible = filteredBookmarks.some((entry) => entry.id === bookmark.id);
    if (stillVisible) {
      focusReaderTarget(() => bookmarksPanel, 'bookmark-rename', bookmark.id);
    } else {
      focusModal(() => bookmarksPanel);
    }
  }

  function cancelActiveBookmarkEdit(): void {
    const activeId = editingBookmarkId;
    if (!activeId) return;
    clearBookmarkEditState();
    if (filteredBookmarks.some((entry) => entry.id === activeId)) {
      focusReaderTarget(() => bookmarksPanel, 'bookmark-rename', activeId);
    } else {
      focusModal(() => bookmarksPanel);
    }
  }

  function deleteBookmark(bookmark: StoredReaderLocation): void {
    pauseChromeHide();
    selectionMessage = '';
    bookmarkMessage = '';
    readerConfirm = {
      kind: 'delete-bookmark',
      bookmark,
      source: 'list',
      opener: activeElement(),
    };
  }

  function confirmDeleteBookmark(
    bookmark: StoredReaderLocation,
    source: 'list' | 'current',
    opener: HTMLElement | null,
  ): void {
    const visibleIndex = filteredBookmarks.findIndex((entry) => entry.id === bookmark.id);
    bookmarks = removeBookmark(bookmarks, bookmark.id);
    if (editingBookmarkId && !bookmarks.some((entry) => entry.id === editingBookmarkId)) {
      editingBookmarkId = null;
    }
    if (bookmarks.length < MAX_BOOKMARKS) bookmarkLimitMessage = '';
    blurIfFocusedInside(readerConfirmPanel);
    readerConfirm = null;
    queuePreference(preferenceKeys.bookmarks, serializeLocations(bookmarks));
    if (bookmarks.length > 0) queueCurrentBookNoteMeta();
    const deletedMessage = t('reader.bookmarks.deleted', { label: bookmark.label });
    if (bookmarksVisible) {
      bookmarkMessage = deletedMessage;
      selectionMessage = '';
    } else {
      bookmarkMessage = '';
      selectionMessage = deletedMessage;
    }
    resumeChromeHide();
    if (source === 'current') {
      if (bookmarksVisible) {
        focusReaderTarget(() => bookmarksPanel, 'bookmark-current');
      } else {
        restoreModalFocus(opener, () => cornerBookmarkButton ?? readerToolbar ?? topRevealButton);
      }
      return;
    }
    const next =
      visibleIndex >= 0
        ? filteredBookmarks[Math.min(visibleIndex, filteredBookmarks.length - 1)]
        : filteredBookmarks[0];
    focusReaderTarget(
      () => bookmarksPanel,
      next ? 'bookmark-location' : 'bookmark-current',
      next?.id,
    );
  }

  function backfillLegacyLocations(
    entries: readonly StoredReaderLocation[],
    reader: ReaderSession,
    nextToc: readonly TocItem[],
    nextSpineHrefs: readonly string[] = spineHrefs,
  ): { locations: StoredReaderLocation[]; changed: boolean } {
    if (entries.length === 0) return { locations: [], changed: false };
    const indexed = indexToc(nextToc, nextSpineHrefs);
    const currentPageLabel = t('reader.bookmarks.currentPage');
    let changed = false;

    const updated = entries.map((entry) => {
      if (normalizeBookmarkChapter(entry.chapter)) return entry;
      const resolved =
        typeof reader.resolveAnnotationLocation === 'function'
          ? reader.resolveAnnotationLocation(entry.cfi, entry.href)
          : null;
      const href = entry.href.trim() || resolved?.href || '';
      let chapter = '';
      if (resolved) {
        chapter = sectionLabelForHref(
          indexed.labels,
          href || resolved.href,
          resolved.spineIndex,
          nextSpineHrefs,
          () => '',
        ).trim();
      }
      if (!chapter && href) {
        chapter = (
          indexed.labels.get(href) ??
          indexed.labels.get(canonicalSectionHref(href)) ??
          ''
        ).trim();
      }
      const normalizedChapter = normalizeBookmarkChapter(chapter);
      if (!normalizedChapter) return entry;

      changed = true;
      const nextLabel = hasCustomBookmarkLabel(entry, currentPageLabel)
        ? entry.label
        : locationLabel(entry.percentage, entry.href, currentPageLabel, normalizedChapter);
      return {
        ...entry,
        chapter: normalizedChapter,
        label: nextLabel,
      };
    });

    return { locations: changed ? updated : [...entries], changed };
  }

  function backfillLegacyAnnotations(
    entries: readonly StoredAnnotation[],
    reader: ReaderSession,
    nextToc: readonly TocItem[],
    nextSpineHrefs: readonly string[] = spineHrefs,
  ): { annotations: StoredAnnotation[]; changed: boolean } {
    if (entries.length === 0) return { annotations: [], changed: false };
    const indexed = indexToc(nextToc, nextSpineHrefs);
    let changed = false;

    const updated = entries.map((annotation) => {
      const hasHref = Boolean(annotation.href?.trim());
      const hasChapter = Boolean(annotation.chapter?.trim());
      const hasPercentage =
        typeof annotation.percentage === 'number' && Number.isFinite(annotation.percentage);
      if (hasHref && hasChapter && hasPercentage) return annotation;

      const resolved =
        typeof reader.resolveAnnotationLocation === 'function'
          ? reader.resolveAnnotationLocation(annotation.cfi, annotation.href)
          : null;
      const href = annotation.href?.trim() || resolved?.href || '';
      let chapter = annotation.chapter?.trim() || '';
      if (!chapter) {
        if (resolved) {
          chapter = sectionLabelForHref(
            indexed.labels,
            href || resolved.href,
            resolved.spineIndex,
            nextSpineHrefs,
          );
        } else if (href) {
          chapter =
            indexed.labels.get(href) ?? indexed.labels.get(canonicalSectionHref(href)) ?? '';
        }
      }
      const percentage = hasPercentage ? annotation.percentage : resolved?.percentage;

      if (
        href === (annotation.href ?? '') &&
        chapter === (annotation.chapter ?? '') &&
        percentage === annotation.percentage
      ) {
        return annotation;
      }

      changed = true;
      return {
        ...annotation,
        ...(href ? { href } : {}),
        ...(chapter ? { chapter } : {}),
        ...(percentage !== undefined ? { percentage } : {}),
      };
    });

    return { annotations: changed ? updated : [...entries], changed };
  }

  function currentAnnotationMetadata(cfi: string): AnnotationLocationMetadata {
    const resolved =
      session && typeof session.resolveAnnotationLocation === 'function'
        ? session.resolveAnnotationLocation(cfi)
        : null;
    if (
      location &&
      (!resolved ||
        resolved.spineIndex === location.spineIndex ||
        canonicalSectionHref(resolved.href) === canonicalSectionHref(location.href))
    ) {
      return {
        ...(location.href ? { href: location.href } : {}),
        chapter: activeSectionLabel,
        percentage: location.percentage,
      };
    }
    if (!resolved) return {};
    return {
      href: resolved.href,
      chapter: sectionLabelForHref(tocIndex.labels, resolved.href, resolved.spineIndex, spineHrefs),
      percentage: resolved.percentage,
    };
  }

  function saveAnnotation(
    target: ReaderSelection | null = selectedText,
    openOnLimit = false,
  ): StoredAnnotation | null {
    if (!target) return null;
    const trimmedCfi = target.cfi.trim();
    const trimmedExcerpt = target.text.trim();
    if (!trimmedCfi || !trimmedExcerpt) return null;
    const hadNote = Boolean(annotationDraft.trim());
    const wasTruncated = exceedsAnnotationExcerptLimit(trimmedExcerpt);
    const next = addAnnotation(
      annotations,
      target.cfi,
      target.text,
      annotationDraft,
      currentAnnotationMetadata(trimmedCfi),
    );
    const saved = next.find((annotation) => annotation.cfi === trimmedCfi) ?? null;
    if (!saved) {
      annotationLimitMessage = annotationLimitText();
      annotationMessage = '';
      if (openOnLimit && !annotationsVisible) openAnnotations();
      return null;
    }
    commitPendingSearchLocation();
    annotations = next;
    annotationLimitMessage = '';
    if (hadNote && annotationDrafts.has(saved.id)) {
      annotationDrafts.set(saved.id, saved.note);
    }
    session?.updateHighlights(annotations);
    const unmountedSelection = annotationsVisible && selectedText !== null;
    annotationDraft = '';
    selectedText = null;
    if (unmountedSelection && visiblePassagesStale) {
      refreshVisiblePassages();
    }
    selectedPassage = visiblePassages[selectedPassageIndex] ?? visiblePassages[0] ?? null;
    const formattedExcerptCap = new Intl.NumberFormat(getResolvedLocale()).format(
      MAX_ANNOTATION_EXCERPT_CODE_POINTS,
    );
    annotationMessage = wasTruncated
      ? hadNote
        ? t('reader.annotations.highlightAndNoteSavedTruncated', { max: formattedExcerptCap })
        : t('reader.annotations.highlightSavedTruncated', { max: formattedExcerptCap })
      : hadNote
        ? t('reader.annotations.highlightAndNoteSaved')
        : t('reader.annotations.highlightSaved');
    queuePreference(preferenceKeys.annotations, serializeAnnotations(annotations));
    if (annotations.length > 0) queueCurrentBookNoteMeta();
    if (unmountedSelection) {
      if (!filteredAnnotations.some((entry) => entry.id === saved.id)) {
        clearAnnotationFilters();
      }
      focusReaderTarget(
        () => annotationsPanel,
        editingAnnotationId === saved.id ? 'annotation-editor' : 'annotation-edit',
        saved.id,
      );
    }
    return saved;
  }

  function highlightSelection(): void {
    const restoreFrameFocus = Boolean(
      selectedTextGroup &&
      document.activeElement &&
      selectedTextGroup.contains(document.activeElement),
    );
    if (saveAnnotation(selectedText, true)) {
      selectionMessage = annotationMessage;
      if (restoreFrameFocus) restoreViewportFrameFocus();
    }
  }

  function startSelectionNote(): void {
    const wasTruncated = Boolean(selectedText && exceedsAnnotationExcerptLimit(selectedText.text));
    const saved = saveAnnotation(selectedText, true);
    if (!saved) return;
    const savedAnnouncement = annotationMessage;
    selectionMessage = savedAnnouncement;
    editingAnnotationId = saved.id;
    if (!annotationDrafts.has(saved.id)) {
      annotationDrafts.set(saved.id, saved.note);
    }
    openAnnotations(saved.id);
    if (wasTruncated) {
      annotationMessage = savedAnnouncement;
    }
  }

  function editAnnotation(annotation: StoredAnnotation): void {
    const draft = annotationDrafts.get(annotation.id) ?? annotation.note;
    annotations = updateAnnotation(annotations, annotation.id, draft);
    annotationDrafts.delete(annotation.id);
    editingAnnotationId = null;
    annotationLimitMessage = '';
    queuePreference(preferenceKeys.annotations, serializeAnnotations(annotations));
    if (annotations.length > 0) queueCurrentBookNoteMeta();
    const stillVisible = filteredAnnotations.some((entry) => entry.id === annotation.id);
    focusReaderTarget(
      () => annotationsPanel,
      stillVisible ? 'annotation-edit' : 'annotations-heading',
      stillVisible ? annotation.id : undefined,
    );
  }

  function startAnnotationEdit(annotation: StoredAnnotation): void {
    editingAnnotationId = annotation.id;
    if (!annotationDrafts.has(annotation.id)) {
      annotationDrafts.set(annotation.id, annotation.note);
    }
    focusReaderTarget(() => annotationsPanel, 'annotation-editor', annotation.id);
  }

  function cancelAnnotationEdit(annotation: StoredAnnotation): void {
    annotationDrafts.delete(annotation.id);
    editingAnnotationId = null;
    const stillVisible = filteredAnnotations.some((entry) => entry.id === annotation.id);
    focusReaderTarget(
      () => annotationsPanel,
      stillVisible ? 'annotation-edit' : 'annotations-heading',
      stillVisible ? annotation.id : undefined,
    );
  }

  function cancelActiveAnnotationEdit(): void {
    const activeId = editingAnnotationId;
    if (!activeId) return;
    annotationDrafts.delete(activeId);
    editingAnnotationId = null;
    const stillVisible = filteredAnnotations.some((entry) => entry.id === activeId);
    focusReaderTarget(
      () => annotationsPanel,
      stillVisible ? 'annotation-edit' : 'annotations-heading',
      stillVisible ? activeId : undefined,
    );
  }

  function deleteAnnotation(annotation: StoredAnnotation): void {
    pauseChromeHide();
    selectionMessage = '';
    annotationMessage = '';
    readerConfirm = {
      kind: 'delete-annotation',
      annotation,
      opener: activeElement(),
    };
  }

  function confirmDeleteAnnotation(annotation: StoredAnnotation): void {
    const visibleIndex = filteredAnnotations.findIndex((entry) => entry.id === annotation.id);
    annotations = removeAnnotation(annotations, annotation.id);
    annotationDrafts.delete(annotation.id);
    if (editingAnnotationId === annotation.id) editingAnnotationId = null;
    if (annotations.length < MAX_ANNOTATIONS) annotationLimitMessage = '';
    blurIfFocusedInside(readerConfirmPanel);
    readerConfirm = null;
    session?.updateHighlights(annotations);
    queuePreference(preferenceKeys.annotations, serializeAnnotations(annotations));
    if (annotations.length > 0) queueCurrentBookNoteMeta();
    const deletedMessage = annotation.note
      ? t('reader.annotations.highlightAndNoteDeleted')
      : t('reader.annotations.highlightDeleted');
    if (annotationsVisible) {
      annotationMessage = deletedMessage;
      selectionMessage = '';
    } else {
      annotationMessage = '';
      selectionMessage = deletedMessage;
    }
    resumeChromeHide();
    const next =
      visibleIndex >= 0
        ? filteredAnnotations[Math.min(visibleIndex, filteredAnnotations.length - 1)]
        : filteredAnnotations[0];
    focusReaderTarget(
      () => annotationsPanel,
      next ? 'annotation-edit' : 'annotations-heading',
      next?.id,
    );
  }

  async function openAnnotationLocation(annotation: StoredAnnotation): Promise<void> {
    const reader = session;
    if (!reader) return;
    linkReturnRevision += 1;
    awaitingPostDisplayRelocation = false;
    flushPendingAppearance();
    const opener = activeElement();
    const navGeneration = ++navigationGeneration;
    const panelGeneration = annotationsPanelGeneration;
    const ownsAnnotationJump = (): boolean =>
      !destroyed &&
      session === reader &&
      navigationGeneration === navGeneration &&
      annotationsVisible &&
      annotationsPanelGeneration === panelGeneration &&
      !error &&
      !pendingSyncLocation &&
      !readerConfirm;
    const resolveErrorOpener = (): HTMLElement | null =>
      opener && annotationsPanel?.contains(opener) ? opener : annotationsPanel;

    let restored: boolean;
    try {
      restored = await reader.displayCfi(annotation.cfi);
    } catch {
      restored = false;
    }
    if (!ownsAnnotationJump() || (!restored && reader.wasLastDisplayAborted?.())) return;
    if (!restored) {
      if (!annotation.href) {
        openReaderError(t('reader.error.savedLocationUnavailable'), resolveErrorOpener());
        return;
      }
      try {
        await reader.display(annotation.href);
      } catch {
        if (!ownsAnnotationJump() || reader.wasLastDisplayAborted?.()) return;
        openReaderError(t('reader.error.savedLocationUnavailable'), resolveErrorOpener());
        return;
      }
      if (!ownsAnnotationJump()) return;
    }
    closeAnnotations();
    showControls();
  }

  async function copySelection(): Promise<void> {
    const selection = selectedText;
    if (!selection) return;
    const restoreFrameFocus = Boolean(
      selectedTextGroup &&
      document.activeElement &&
      selectedTextGroup.contains(document.activeElement),
    );
    try {
      await navigator.clipboard.writeText(selection.text);
      if (destroyed) return;
      if (!hasSelectionDraft() && selectedText === selection) {
        const focusWasInAnnotations = Boolean(
          annotationsVisible &&
          annotationsPanel &&
          document.activeElement &&
          annotationsPanel.contains(document.activeElement),
        );
        selectedText = null;
        if (annotationsVisible) {
          if (visiblePassagesStale) refreshVisiblePassages();
          selectedPassage = visiblePassages[selectedPassageIndex] ?? visiblePassages[0] ?? null;
          if (focusWasInAnnotations) {
            void tick().then(() => {
              if (
                !destroyed &&
                annotationsVisible &&
                annotationsPanel &&
                !hasTopLevelAlert() &&
                (!document.activeElement || !annotationsPanel.contains(document.activeElement))
              ) {
                focusReaderTarget(() => annotationsPanel, 'passage-select');
              }
            });
          }
        }
      }
      selectionMessage = t('reader.annotations.selectionCopied');
      if (restoreFrameFocus && !hasOpenReaderPanel()) restoreViewportFrameFocus();
    } catch {
      if (destroyed) return;
      selectionMessage = t('reader.annotations.selectionCopyFailed');
    }
  }

  function resolveBookmarkChapterForExport(bookmark: StoredReaderLocation): string | undefined {
    const storedChapter = normalizeBookmarkChapter(bookmark.chapter);
    if (storedChapter) return storedChapter;
    const resolved =
      session && typeof session.resolveAnnotationLocation === 'function'
        ? session.resolveAnnotationLocation(bookmark.cfi, bookmark.href)
        : null;
    const href = bookmark.href.trim() || resolved?.href || '';
    if (resolved) {
      const label = sectionLabelForHref(
        tocIndex.labels,
        href || resolved.href,
        resolved.spineIndex,
        spineHrefs,
        () => '',
      ).trim();
      if (label) return label;
    }
    if (href) {
      const direct =
        tocIndex.labels.get(href) ?? tocIndex.labels.get(canonicalSectionHref(href)) ?? '';
      if (direct.trim()) return direct.trim();
    }
    return undefined;
  }

  function formatBookmarkPercentage(percentage: number): string {
    return `${Math.round(Math.max(0, Math.min(1, percentage)) * 100)}%`;
  }

  function bookmarkCardHeading(bookmark: StoredReaderLocation): string {
    const chapter = normalizeBookmarkChapter(bookmark.chapter);
    if (chapter) return chapter;
    return bookmark.label;
  }

  function recentLocationDisplayLabel(entry: StoredReaderLocation): string {
    const chapter = normalizeBookmarkChapter(entry.chapter);
    if (chapter) return `${chapter} · ${formatBookmarkPercentage(entry.percentage)}`;
    return entry.label;
  }

  async function deliverMarkdownExport(
    markdown: string,
    suffix: 'notes' | 'bookmarks',
    copy: boolean,
    isStillCurrent: () => boolean,
    setStatus: (message: string, fallback?: string) => void,
  ): Promise<void> {
    const name = markdownExportFileStem(title);
    try {
      if (copy) {
        await navigator.clipboard.writeText(markdown);
        if (!isStillCurrent()) return;
        setStatus(t('reader.annotations.markdownCopied'));
      } else if (Capacitor.isNativePlatform() && androidReader) {
        const filename = `${name}-${suffix}-${Date.now()}.md`;
        const result = await AppPrivateTransfer.exportMarkdown({
          fileName: filename,
          content: markdown,
        });
        if (!isStillCurrent()) return;
        if (result.exported) {
          setStatus(
            t('reader.annotations.savedMarkdown', {
              filename: result.fileName || filename,
            }),
          );
        }
      } else if (Capacitor.getPlatform() === 'ios') {
        const filename = `${name}-${suffix}-${Date.now()}.md`;
        const result = await IOSNoteExport.exportMarkdown({ filename, markdown });
        if (!isStillCurrent()) return;
        if (result.exported) {
          setStatus(
            t('reader.annotations.savedMarkdown', {
              filename: result.fileName || filename,
            }),
          );
        } else {
          setStatus(t('reader.annotations.copyFallback'), markdown);
        }
      } else if (Capacitor.isNativePlatform()) {
        const filename = `${name}-${suffix}-${Date.now()}.md`;
        await Filesystem.writeFile({
          path: filename,
          data: markdown,
          directory: Directory.Documents,
          encoding: Encoding.UTF8,
        });
        if (!isStillCurrent()) return;
        setStatus(t('reader.annotations.savedToDocuments', { filename }));
      } else {
        const webFilename = `${name}-${suffix}.md`;
        const blob = new Blob([markdown], { type: 'text/markdown' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = webFilename;
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
        if (isStillCurrent()) {
          setStatus(t('reader.annotations.savedMarkdown', { filename: webFilename }));
        }
      }
    } catch {
      if (!isStillCurrent()) return;
      setStatus(t('reader.annotations.copyFallback'), markdown);
    } finally {
      exporting = false;
    }
  }

  async function exportAnnotations(copy = false): Promise<void> {
    if (!canExportAnnotations) return;
    exportMessage = '';
    exportFallback = '';
    exporting = true;
    const panelGeneration = annotationsPanelGeneration;
    const targetBookId = bookId;
    const cleanExportTitle = title.replace(/\s+/g, ' ').trim() || 'Book';
    const exportBookmarksList =
      includeBookmarksInExport && bookmarks.length > 0 ? bookmarks : undefined;
    const markdown = annotationsMarkdown(title, filteredAnnotations, {
      locale: getResolvedLocale(),
      defaultChapter: t('reader.annotations.savedTitle'),
      heading: t('reader.annotations.markdownHeading', { title: cleanExportTitle }),
      author: resolvedBookAuthor,
      series: resolvedBookSeries,
      authorLine: resolvedBookAuthor
        ? t('reader.annotations.markdownAuthor', { author: resolvedBookAuthor })
        : undefined,
      seriesLine: resolvedBookSeries
        ? t('reader.annotations.markdownSeries', { series: resolvedBookSeries })
        : undefined,
      sortOrder: annotationSortOrder,
      bookmarks: exportBookmarksList,
      bookmarksHeading: t('reader.bookmarks.listTitle'),
      highlightsHeading: t('reader.annotations.savedTitle'),
      resolveBookmarkChapter: resolveBookmarkChapterForExport,
    });
    await deliverMarkdownExport(
      markdown,
      'notes',
      copy,
      () =>
        !destroyed &&
        bookId === targetBookId &&
        annotationsVisible &&
        annotationsPanelGeneration === panelGeneration,
      (message, fallback = '') => {
        exportMessage = message;
        exportFallback = fallback;
      },
    );
  }

  async function exportBookmarks(copy = false): Promise<void> {
    if (!filteredBookmarks.length || exporting) return;
    bookmarkExportMessage = '';
    bookmarkExportFallback = '';
    exporting = true;
    const panelGeneration = bookmarksPanelGeneration;
    const targetBookId = bookId;
    const cleanExportTitle = title.replace(/\s+/g, ' ').trim() || 'Book';
    const markdown = bookmarksMarkdown(title, filteredBookmarks, {
      locale: getResolvedLocale(),
      heading: t('reader.bookmarks.markdownHeading', { title: cleanExportTitle }),
      author: resolvedBookAuthor,
      series: resolvedBookSeries,
      authorLine: resolvedBookAuthor
        ? t('reader.annotations.markdownAuthor', { author: resolvedBookAuthor })
        : undefined,
      seriesLine: resolvedBookSeries
        ? t('reader.annotations.markdownSeries', { series: resolvedBookSeries })
        : undefined,
      sortOrder: bookmarkSortOrder,
      bookmarksHeading: t('reader.bookmarks.listTitle'),
      resolveBookmarkChapter: resolveBookmarkChapterForExport,
    });
    await deliverMarkdownExport(
      markdown,
      'bookmarks',
      copy,
      () =>
        !destroyed &&
        bookId === targetBookId &&
        bookmarksVisible &&
        bookmarksPanelGeneration === panelGeneration,
      (message, fallback = '') => {
        bookmarkExportMessage = message;
        bookmarkExportFallback = fallback;
      },
    );
  }

  function resultExcerptSegments(result: ReaderSearchResult): ReaderSearchExcerptSegment[] {
    if (result.segments && result.segments.length > 0) {
      return result.segments;
    }
    return result.excerpt ? [{ text: result.excerpt, match: false }] : [];
  }

  function captureSearchReturnTarget(): {
    target: ReaderLinkReturnTarget;
    hadLocalNavigation: boolean;
  } | null {
    if (searchReturnTarget) {
      return {
        target: searchReturnTarget,
        hadLocalNavigation: searchReturnHadLocalNavigation,
      };
    }
    if (!location) return null;
    return {
      target: { cfi: location.cfi, href: location.href },
      hadLocalNavigation: localNavigationDuringSession,
    };
  }

  function formatActiveSearchSummary(
    match: ReaderSearchResult | null,
    step: ReaderSearchStepOutcome | null,
  ): string {
    if (!match) return '';
    const section = searchResultSectionLabel(match);
    if (step && step.chapterMatchCount > 0 && step.chapterMatchIndex >= 0) {
      return t('reader.search.matchPositionInSection', {
        section,
        index: step.chapterMatchIndex + 1,
        total: step.chapterMatchCount,
      });
    }
    return section;
  }

  function splitBdiToken(
    formatted: string,
    token: string,
  ): { prefix: string; token: string; suffix: string } | null {
    if (!token) return null;
    const index = formatted.indexOf(token);
    if (index < 0) return null;
    return {
      prefix: formatted.slice(0, index),
      token,
      suffix: formatted.slice(index + token.length),
    };
  }

  function stageSearchDock(next: {
    query: string;
    match: ReaderSearchResult;
    step: ReaderSearchStepOutcome | null;
  }): symbol {
    const token = Symbol('search-dock');
    stagedSearchDockFallback = stagedSearchDockFallback
      ? { ...stagedSearchDockFallback, token }
      : {
          token,
          visible: searchMatchBarVisible,
          query: activeSearchQuery,
          match: activeSearchMatch,
          step: activeSearchStep,
          locationCfi: activeSearchLocationCfi,
        };
    activeSearchQuery = next.query;
    activeSearchMatch = next.match;
    activeSearchStep = next.step;
    searchMatchBarVisible = true;
    return token;
  }

  function rollbackSearchDock(token: symbol | null): void {
    if (!token || stagedSearchDockFallback?.token !== token) return;
    const prior = stagedSearchDockFallback;
    stagedSearchDockFallback = null;
    searchMatchBarVisible = prior.visible;
    activeSearchQuery = prior.query;
    activeSearchMatch = prior.match;
    activeSearchStep = prior.step;
    activeSearchLocationCfi = prior.locationCfi;
  }

  function commitSearchDock(token: symbol | null): void {
    if (token && stagedSearchDockFallback?.token === token) {
      stagedSearchDockFallback = null;
    }
  }

  async function performSessionStepSearch(
    query: string,
    options: {
      pivotCfi: string | null;
      direction: ReaderSearchDirection;
      inclusive: boolean;
      signal: AbortSignal;
    },
  ): Promise<ReaderSearchStepOutcome> {
    const activeSession = session as
      | (ReaderSession & {
          stepSearch?: ReaderSession['stepSearch'];
        })
      | null;
    if (!activeSession) {
      return {
        match: null,
        wrapped: false,
        chapterMatchIndex: -1,
        chapterMatchCount: 0,
        scannedChapters: 0,
        totalChapters: 0,
      };
    }
    if (typeof activeSession.stepSearch === 'function') {
      return activeSession.stepSearch(query, options);
    }
    const fallbackResults = await activeSession.search(query, options.signal);
    if (fallbackResults.length === 0) {
      return {
        match: null,
        wrapped: false,
        chapterMatchIndex: -1,
        chapterMatchCount: 0,
        scannedChapters: 0,
        totalChapters: 0,
      };
    }
    const exactIdx = options.pivotCfi
      ? fallbackResults.findIndex((item) => item.cfi === options.pivotCfi)
      : -1;
    let chosenIdx = options.direction === 'next' ? 0 : fallbackResults.length - 1;
    let wrapped = false;
    if (exactIdx >= 0) {
      if (options.inclusive) {
        chosenIdx = exactIdx;
      } else if (options.direction === 'next') {
        chosenIdx = (exactIdx + 1) % fallbackResults.length;
        wrapped = exactIdx + 1 >= fallbackResults.length;
      } else {
        chosenIdx = (exactIdx - 1 + fallbackResults.length) % fallbackResults.length;
        wrapped = exactIdx - 1 < 0;
      }
    }
    const chosen = fallbackResults[chosenIdx] ?? null;
    return {
      match: chosen,
      wrapped,
      chapterMatchIndex: chosen ? 0 : -1,
      chapterMatchCount: chosen ? 1 : 0,
      scannedChapters: 1,
      totalChapters: 1,
    };
  }

  async function performSessionStreamSearch(
    query: string,
    signal: AbortSignal,
    onProgress: (progress: ReaderSearchProgress) => void,
    cursor: ReaderSearchCursor | null = null,
  ): Promise<ReaderSearchProgress> {
    const activeSession = session as
      | (ReaderSession & {
          streamSearch?: ReaderSession['streamSearch'];
        })
      | null;
    if (!activeSession) {
      return {
        results: [],
        scannedChapters: 0,
        totalChapters: 0,
        truncated: false,
        limit: MAX_READER_SEARCH_RESULTS,
      };
    }
    if (typeof activeSession.streamSearch === 'function') {
      return activeSession.streamSearch(query, {
        signal,
        limit: MAX_READER_SEARCH_RESULTS,
        cursor,
        onProgress,
      });
    }
    const fallbackResults = await activeSession.search(query, signal);
    const normalizedResults = fallbackResults.slice(0, MAX_READER_SEARCH_RESULTS).map((item) => ({
      ...item,
      segments: resultExcerptSegments(item),
    }));
    const progress: ReaderSearchProgress = {
      results: normalizedResults,
      scannedChapters: spineHrefs.length,
      totalChapters: spineHrefs.length,
      truncated: fallbackResults.length > MAX_READER_SEARCH_RESULTS,
      limit: MAX_READER_SEARCH_RESULTS,
    };
    onProgress(progress);
    return progress;
  }

  function applySearchHighlight(cfi: string | null): void {
    (
      session as
        | (ReaderSession & {
            setSearchHighlight?: ReaderSession['setSearchHighlight'];
          })
        | null
    )?.setSearchHighlight?.(cfi);
  }

  async function runIncrementalSearch(): Promise<void> {
    const trimmed = searchQuery.trim();
    if (!session || !trimmed) {
      searched = false;
      searchedQuery = '';
      searchResults = [];
      searchTruncated = false;
      searchError = trimmed ? t('reader.search.stillOpening') : '';
      return;
    }
    searchController?.abort();
    const controller = new AbortController();
    searchController = controller;
    searching = true;
    searchStepping = true;
    searchError = '';

    const reader = session;
    linkReturnRevision += 1;
    const attempt = ++navigationGeneration;
    const normalized = normalizeReaderSearchQuery(trimmed);
    const stayedOnMatchPage =
      activeSearchMatch !== null &&
      (location === null ||
        activeSearchLocationCfi === null ||
        location.cfi === activeSearchLocationCfi);
    const sameActiveQuery =
      stayedOnMatchPage && normalizeReaderSearchQuery(activeSearchQuery) === normalized;
    const pivotCfi = sameActiveQuery ? activeSearchMatch!.cfi : (location?.cfi ?? null);
    const inclusive = !sameActiveQuery;
    const candidateReturn = captureSearchReturnTarget();

    try {
      const outcome = await performSessionStepSearch(trimmed, {
        pivotCfi,
        direction: 'next',
        inclusive,
        signal: controller.signal,
      });
      if (searchController !== controller || !isCurrentNavigationAttempt(reader, attempt)) return;

      if (!outcome.match) {
        searched = true;
        searchedQuery = '';
        searchResults = [];
        searchTruncated = false;
        searchScannedChapters = outcome.scannedChapters;
        searchTotalChapters = outcome.totalChapters;
        if (!sameActiveQuery) {
          stagedSearchDockFallback = null;
          searchMatchBarVisible = false;
          activeSearchMatch = null;
          activeSearchStep = null;
          activeSearchLocationCfi = null;
          applySearchHighlight(null);
        }
        return;
      }

      flushPendingAppearance();
      const wasDockVisible = searchMatchBarVisible;
      const dockToken = stageSearchDock({
        query: trimmed,
        match: outcome.match,
        step: outcome,
      });
      await tick();
      if (searchController !== controller || !isCurrentNavigationAttempt(reader, attempt)) {
        rollbackSearchDock(dockToken);
        return;
      }
      if (!wasDockVisible) {
        reader.syncViewportLayout?.();
      }
      pendingSearchOrigin = searchReturnTarget ? null : candidateReturn;
      let displayed = false;
      try {
        displayed = await reader.displayCfi(outcome.match.cfi, 'search');
      } catch (cause) {
        rollbackSearchDock(dockToken);
        throw cause;
      } finally {
        if (pendingSearchOrigin === candidateReturn) {
          pendingSearchOrigin = null;
        }
      }
      if (searchController !== controller || !isCurrentNavigationAttempt(reader, attempt)) {
        rollbackSearchDock(dockToken);
        return;
      }
      if (!displayed) {
        rollbackSearchDock(dockToken);
        searchError = t('reader.search.resultUnavailable');
        return;
      }
      if (!searchReturnTarget && candidateReturn) {
        searchReturnTarget = candidateReturn.target;
        searchReturnHadLocalNavigation = candidateReturn.hadLocalNavigation;
        navigationCommittedDuringSearch = false;
      }

      commitSearchDock(dockToken);
      applySearchHighlight(outcome.match.cfi);
      activeSearchQuery = trimmed;
      activeSearchMatch = outcome.match;
      activeSearchStep = outcome;
      activeSearchLocationCfi = location?.cfi ?? outcome.match.cfi;
      searchMatchBarVisible = true;
      const summary = formatActiveSearchSummary(outcome.match, outcome);
      searchStatusAnnouncement = outcome.wrapped
        ? `${t('reader.search.matchWrappedStart')} ${summary}`.trim()
        : summary;

      searchVisible = false;
      searchOpener = null;
      hideControls();
      footerVisible = false;
      pauseChromeHide();
      void tick().then(() => nextMatchButton?.focus());
    } catch (cause) {
      if (!controller.signal.aborted && isCurrentNavigationAttempt(reader, attempt)) {
        searchError = formatReaderError(cause, 'reader.search.failed');
      }
    } finally {
      if (searchController === controller) {
        searching = false;
        searchStepping = false;
        searchController = null;
        if (searchVisible && searchPanel && !searchPanel.contains(document.activeElement)) {
          void tick().then(() => {
            if (searchVisible && searchPanel && !searchPanel.contains(document.activeElement)) {
              (
                searchPanel.querySelector<HTMLElement>('button[type="submit"]') ?? searchPanel
              ).focus();
            }
          });
        }
      }
    }
  }

  function isCurrentNavigationAttempt(reader: ReaderSession, attempt: number): boolean {
    return !destroyed && session === reader && attempt === navigationGeneration;
  }

  async function runFullBookSearch(resumeCursor: ReaderSearchCursor | null = null): Promise<void> {
    const trimmed = searchQuery.trim();
    if (!session || !trimmed) {
      searched = false;
      searchedQuery = '';
      searchResults = [];
      searchTruncated = false;
      searchNextCursor = null;
      searchScannedChapters = 0;
      searchTotalChapters = 0;
      searchError = trimmed ? t('reader.search.stillOpening') : '';
      return;
    }
    const cursor =
      resumeCursor?.query === normalizeReaderSearchQuery(trimmed) ? resumeCursor : null;
    const priorResults = cursor ? searchResults : [];
    searchController?.abort();
    const controller = new AbortController();
    searchController = controller;
    searching = true;
    searchStepping = false;
    searched = false;
    searchedQuery = trimmed;
    if (!cursor) {
      focusedSearchIndex = -1;
      searchScrollTop = 0;
      if (searchScrollContainer) searchScrollContainer.scrollTop = 0;
      searchResults = [];
      searchTruncated = false;
      searchNextCursor = null;
      searchScannedChapters = 0;
      searchTotalChapters = spineHrefs.length;
    }
    searchError = '';
    if (!activeSearchMatch) {
      activeSearchQuery = trimmed;
    }
    try {
      const finalProgress = await performSessionStreamSearch(
        trimmed,
        controller.signal,
        (progress) => {
          if (searchController !== controller) return;
          searchScannedChapters = progress.scannedChapters;
          searchTotalChapters = progress.totalChapters;
          if (!cursor) {
            searchResults = progress.results;
            searchTruncated = progress.truncated;
            searchNextCursor = progress.nextCursor ?? null;
          }
        },
        cursor,
      );
      if (searchController === controller) {
        searchResults = [...priorResults, ...finalProgress.results];
        searchScannedChapters = finalProgress.scannedChapters;
        searchTotalChapters = finalProgress.totalChapters;
        searchTruncated = finalProgress.truncated;
        searchNextCursor = finalProgress.nextCursor ?? null;
        searched = true;
      }
    } catch (cause) {
      if (!controller.signal.aborted && searchController === controller) {
        if (!cursor) {
          searchResults = [];
          searchTruncated = false;
          searchNextCursor = null;
        }
        searchError = formatReaderError(cause, 'reader.search.failed');
      }
    } finally {
      if (searchController === controller) {
        searching = false;
        searchController = null;
        if (searchVisible && searchPanel && !searchPanel.contains(document.activeElement)) {
          void tick().then(() => {
            if (searchVisible && searchPanel && !searchPanel.contains(document.activeElement)) {
              (
                searchPanel.querySelector<HTMLElement>('[data-search-find-all]') ??
                searchPanel.querySelector<HTMLElement>('button[type="submit"]') ??
                searchPanel
              ).focus();
            }
          });
        }
      }
    }
  }

  function continueFullBookSearch(): void {
    const cursor = searchNextCursor;
    if (cursor) void runFullBookSearch(cursor);
  }

  async function stepActiveSearch(direction: ReaderSearchDirection): Promise<void> {
    const query = (activeSearchQuery || searchQuery).trim();
    const reader = session;
    if (!reader || !query) return;
    linkReturnRevision += 1;
    const attempt = ++navigationGeneration;
    awaitingPostDisplayRelocation = false;
    searchController?.abort();
    const controller = new AbortController();
    searchController = controller;
    searchStepping = true;

    const stayedOnMatchPage =
      activeSearchMatch !== null &&
      (location === null ||
        activeSearchLocationCfi === null ||
        location.cfi === activeSearchLocationCfi);
    const pivotCfi = stayedOnMatchPage ? activeSearchMatch!.cfi : (location?.cfi ?? null);
    const inclusive = !stayedOnMatchPage && direction === 'next';
    const candidateReturn = captureSearchReturnTarget();
    const opener = activeElement();
    const restoreMatchFocus = Boolean(opener && searchMatchBar?.contains(opener));

    try {
      const outcome = await performSessionStepSearch(query, {
        pivotCfi,
        direction,
        inclusive,
        signal: controller.signal,
      });
      if (searchController !== controller || !isCurrentNavigationAttempt(reader, attempt)) return;
      if (!outcome.match) {
        searchStatusAnnouncement = t('reader.search.noMatches');
        return;
      }

      flushPendingAppearance();
      let dockToken: symbol | null = null;
      if (!searchMatchBarVisible) {
        dockToken = stageSearchDock({
          query,
          match: outcome.match,
          step: outcome,
        });
        await tick();
        if (searchController !== controller || !isCurrentNavigationAttempt(reader, attempt)) {
          rollbackSearchDock(dockToken);
          return;
        }
        reader.syncViewportLayout?.();
      }
      pendingSearchOrigin = searchReturnTarget ? null : candidateReturn;
      let displayed = false;
      try {
        displayed = await reader.displayCfi(outcome.match.cfi, 'search');
      } catch (cause) {
        rollbackSearchDock(dockToken);
        throw cause;
      } finally {
        if (pendingSearchOrigin === candidateReturn) {
          pendingSearchOrigin = null;
        }
      }
      if (searchController !== controller || !isCurrentNavigationAttempt(reader, attempt)) {
        rollbackSearchDock(dockToken);
        return;
      }
      if (!displayed) {
        rollbackSearchDock(dockToken);
        searchError = t('reader.search.resultUnavailable');
        searchStatusAnnouncement = searchError;
        return;
      }
      if (!searchReturnTarget && candidateReturn) {
        searchReturnTarget = candidateReturn.target;
        searchReturnHadLocalNavigation = candidateReturn.hadLocalNavigation;
        navigationCommittedDuringSearch = false;
      }

      commitSearchDock(dockToken);
      applySearchHighlight(outcome.match.cfi);
      activeSearchQuery = query;
      activeSearchMatch = outcome.match;
      activeSearchStep = outcome;
      activeSearchLocationCfi = location?.cfi ?? outcome.match.cfi;
      searchMatchBarVisible = true;
      const summary = formatActiveSearchSummary(outcome.match, outcome);
      const wrapNotice = outcome.wrapped
        ? direction === 'next'
          ? t('reader.search.matchWrappedStart')
          : t('reader.search.matchWrappedEnd')
        : '';
      searchStatusAnnouncement = wrapNotice ? `${wrapNotice} ${summary}`.trim() : summary;
    } catch (cause) {
      if (!controller.signal.aborted && isCurrentNavigationAttempt(reader, attempt)) {
        openReaderError(formatReaderError(cause, 'reader.search.failed'), opener);
      }
    } finally {
      if (searchController === controller) {
        searchStepping = false;
        searchController = null;
        if (restoreMatchFocus) {
          void tick().then(() => {
            const currentFocus = activeElement();
            if (
              !destroyed &&
              searchMatchBarVisible &&
              !hasOpenReaderPanel() &&
              (!currentFocus ||
                currentFocus === document.body ||
                searchMatchBar?.contains(currentFocus))
            ) {
              restoreFocus(opener, searchMatchBar);
            }
          });
        }
      }
    }
  }

  function openAllSearchResults(): void {
    if (activeSearchQuery && !searchQuery.trim()) {
      searchQuery = activeSearchQuery;
    } else if (
      activeSearchQuery &&
      normalizeReaderSearchQuery(searchQuery) !== normalizeReaderSearchQuery(activeSearchQuery)
    ) {
      searchQuery = activeSearchQuery;
    }
    openSearch();
    void runFullBookSearch();
  }

  function isSameSearchSection(left: ReaderSearchResult, right: ReaderSearchResult): boolean {
    if (left.spineIndex !== right.spineIndex) return false;
    if (!left.href || !right.href) return true;
    return canonicalSectionHref(left.href) === canonicalSectionHref(right.href);
  }

  function resolveChapterStepFromResults(
    targetResult: ReaderSearchResult,
    results: readonly ReaderSearchResult[],
  ): ReaderSearchStepOutcome | null {
    const sameChapter = results.filter((candidate) => isSameSearchSection(candidate, targetResult));
    const ordered = sortChapterSearchMatches(
      sameChapter.some((candidate) => candidate.cfi === targetResult.cfi)
        ? sameChapter
        : [...sameChapter, targetResult],
    );
    const chapterMatchIndex = ordered.findIndex((candidate) => candidate.cfi === targetResult.cfi);
    if (chapterMatchIndex < 0 || ordered.length === 0) return null;
    return {
      match: targetResult,
      wrapped: false,
      chapterMatchIndex,
      chapterMatchCount: ordered.length,
      scannedChapters: Math.max(1, searchScannedChapters),
      totalChapters: Math.max(1, searchTotalChapters || spineHrefs.length),
    };
  }

  async function openSearchResult(result: ReaderSearchResult): Promise<void> {
    const reader = session;
    if (!reader) return;
    const resolvedQuery = (searchedQuery || searchQuery.trim() || activeSearchQuery).trim();
    const resultsSnapshot = searchResults;
    const lastLoadedResult = resultsSnapshot[resultsSnapshot.length - 1];
    const chapterMayBeIncomplete =
      Boolean(resolvedQuery) &&
      (!searched ||
        normalizeReaderSearchQuery(searchedQuery) !== normalizeReaderSearchQuery(resolvedQuery) ||
        (searchTruncated &&
          (searchNextCursor === null ||
            (searchNextCursor.sectionCursor !== null &&
              lastLoadedResult !== undefined &&
              isSameSearchSection(lastLoadedResult, result)))));
    searchController?.abort();
    const controller = new AbortController();
    searchController = controller;
    searching = false;
    searchStepping = false;
    flushPendingAppearance();
    const candidateReturn = captureSearchReturnTarget();
    linkReturnRevision += 1;
    const attempt = ++navigationGeneration;
    awaitingPostDisplayRelocation = false;
    searchError = '';
    let resolvedStep = resolveChapterStepFromResults(result, resultsSnapshot);
    const wasDockVisible = searchMatchBarVisible;
    let dockToken: symbol | null = null;
    try {
      dockToken = stageSearchDock({
        query: searchQuery.trim() || resolvedQuery,
        match: result,
        step: resolvedStep,
      });
      await tick();
      if (
        searchController !== controller ||
        !isCurrentNavigationAttempt(reader, attempt) ||
        !searchVisible
      ) {
        rollbackSearchDock(dockToken);
        return;
      }
      if (!wasDockVisible) {
        reader.syncViewportLayout?.();
      }
      pendingSearchOrigin = searchReturnTarget ? null : candidateReturn;
      let displayed = false;
      try {
        displayed = await reader.displayCfi(result.cfi, 'search');
      } finally {
        if (pendingSearchOrigin === candidateReturn) {
          pendingSearchOrigin = null;
        }
      }
      if (
        searchController !== controller ||
        !isCurrentNavigationAttempt(reader, attempt) ||
        !searchVisible
      ) {
        rollbackSearchDock(dockToken);
        return;
      }
      if (!displayed) {
        rollbackSearchDock(dockToken);
        if (!reader.wasLastDisplayAborted?.()) {
          searchError = t('reader.search.resultUnavailable');
        }
        return;
      }
      if (!searchReturnTarget && candidateReturn) {
        searchReturnTarget = candidateReturn.target;
        searchReturnHadLocalNavigation = candidateReturn.hadLocalNavigation;
        navigationCommittedDuringSearch = false;
      }

      if (chapterMayBeIncomplete) {
        try {
          const stepOutcome = await performSessionStepSearch(resolvedQuery, {
            pivotCfi: result.cfi,
            direction: 'next',
            inclusive: true,
            signal: controller.signal,
          });
          if (
            searchController !== controller ||
            !isCurrentNavigationAttempt(reader, attempt) ||
            !searchVisible
          ) {
            rollbackSearchDock(dockToken);
            return;
          }
          if (
            stepOutcome.match &&
            stepOutcome.chapterMatchCount > 0 &&
            stepOutcome.chapterMatchIndex >= 0 &&
            isSameSearchSection(stepOutcome.match, result)
          ) {
            resolvedStep = {
              ...stepOutcome,
              match: result,
              wrapped: false,
            };
          }
        } catch {
          if (
            controller.signal.aborted ||
            searchController !== controller ||
            !isCurrentNavigationAttempt(reader, attempt) ||
            !searchVisible
          ) {
            rollbackSearchDock(dockToken);
            return;
          }
        }
      }

      commitSearchDock(dockToken);
      applySearchHighlight(result.cfi);
      activeSearchQuery = searchQuery.trim() || resolvedQuery;
      activeSearchMatch = result;
      activeSearchStep = resolvedStep;
      activeSearchLocationCfi = location?.cfi ?? result.cfi;
      searchMatchBarVisible = true;
      searchStatusAnnouncement = formatActiveSearchSummary(result, resolvedStep);
      searchVisible = false;
      searchOpener = null;
      hideControls();
      footerVisible = false;
      pauseChromeHide();
      void tick().then(() => nextMatchButton?.focus());
    } catch {
      rollbackSearchDock(dockToken);
      if (!isCurrentNavigationAttempt(reader, attempt) || reader.wasLastDisplayAborted?.()) return;
      searchError = t('reader.search.resultUnavailable');
    } finally {
      if (searchController === controller) {
        searchController = null;
      }
    }
  }

  function closeSearchMatchBar(): void {
    const shouldRestoreFocus = Boolean(
      searchMatchBar && document.activeElement && searchMatchBar.contains(document.activeElement),
    );
    blurIfFocusedInside(searchMatchBar);
    searchController?.abort();
    searchController = null;
    searching = false;
    searchStepping = false;
    commitPendingSearchLocation();
    pendingSearchOrigin = null;
    stagedSearchDockFallback = null;
    searchMatchBarVisible = false;
    activeSearchMatch = null;
    activeSearchStep = null;
    activeSearchLocationCfi = null;
    searchReturnTarget = null;
    searchReturnHadLocalNavigation = false;
    navigationCommittedDuringSearch = false;
    searchStatusAnnouncement = '';
    applySearchHighlight(null);
    if (shouldRestoreFocus) {
      void tick().then(() => {
        const currentFocus = activeElement();
        if (destroyed || hasOpenReaderPanel() || (currentFocus && currentFocus !== document.body)) {
          return;
        }
        if (controlsVisible && readerToolbar) {
          focusFirstElement(readerToolbar);
        } else {
          (topRevealButton ?? readerShell)?.focus({ preventScroll: true });
        }
      });
    }
  }

  async function returnBeforeSearch(): Promise<void> {
    const reader = session;
    if (!reader) return;
    if (!searchReturnTarget) {
      closeSearchMatchBar();
      return;
    }
    linkReturnRevision += 1;
    flushPendingAppearance();
    const opener = activeElement();
    const target = searchReturnTarget;
    const hadLocalNavigation = searchReturnHadLocalNavigation;
    const hadCommittedNavigation = navigationCommittedDuringSearch;
    searchController?.abort();
    searchController = null;
    searching = false;
    searchStepping = false;
    const attempt = ++navigationGeneration;
    awaitingPostDisplayRelocation = false;
    suppressSearchPendingDepth += 1;
    try {
      const restored = await reader.displayCfi(target.cfi, 'search');
      if (!isCurrentNavigationAttempt(reader, attempt)) return;
      if (!restored) {
        if (reader.wasLastDisplayAborted?.()) return;
        if (!target.href) throw new Error(t('reader.search.returnLocationUnavailable'));
        await reader.display(target.href, 'search');
        if (!isCurrentNavigationAttempt(reader, attempt)) return;
      }
      if (hadCommittedNavigation) {
        localNavigationDuringSession = true;
        localNavigationRevision += 1;
        if (location && returnStack.length === 0) {
          onRelocated(location);
        }
      } else {
        localNavigationDuringSession = hadLocalNavigation;
      }
      pendingSearchLocation = null;
      pendingSearchOrigin = null;
      closeSearchMatchBar();
      showControls();
    } catch {
      if (!isCurrentNavigationAttempt(reader, attempt) || reader.wasLastDisplayAborted?.()) return;
      openReaderError(t('reader.search.returnLocationUnavailable'), opener);
    } finally {
      suppressSearchPendingDepth = Math.max(0, suppressSearchPendingDepth - 1);
    }
  }

  async function returnToLocation(saved: StoredReaderLocation): Promise<void> {
    const reader = session;
    if (!reader) return;
    linkReturnRevision += 1;
    awaitingPostDisplayRelocation = false;
    flushPendingAppearance();
    const opener = activeElement();
    const attempt = ++navigationGeneration;
    try {
      const restored = await reader.displayCfi(saved.cfi);
      if (!isCurrentNavigationAttempt(reader, attempt)) return;
      if (!restored) {
        if (reader.wasLastDisplayAborted?.()) return;
        if (!saved.href) {
          openReaderError(t('reader.error.savedLocationUnavailable'), opener);
          return;
        }
        await reader.display(saved.href);
        if (!isCurrentNavigationAttempt(reader, attempt)) return;
      }
      closeBookmarks();
      showControls();
    } catch {
      if (!isCurrentNavigationAttempt(reader, attempt) || reader.wasLastDisplayAborted?.()) return;
      openReaderError(t('reader.error.savedLocationUnavailable'), opener);
    }
  }

  function settlePendingReturn(settlingReturn: NonNullable<typeof pendingReturn>): void {
    if (returnStack !== settlingReturn.stackBeforeReturn) return;
    const restoreExcursionFocus =
      settlingReturn.remaining.length === 0 &&
      (settlingReturn.restoreFocusAfterClear ||
        Boolean(
          excursionControls &&
          document.activeElement &&
          excursionControls.contains(document.activeElement),
        ));
    if (restoreExcursionFocus) {
      blurIfFocusedInside(excursionControls);
    }
    setReturnStack(settlingReturn.remaining);
    syncActiveExcursionFromStack(settlingReturn.remaining, location?.spineIndex ?? 0);
    const stackAfterReturn = returnStack;
    showControls();
    const { session: returnSession, attempt, revision, linkTarget } = settlingReturn;
    if (linkTarget) {
      void (async () => {
        await tick();
        const canFocusReturnTarget = () =>
          isCurrentNavigationAttempt(returnSession, attempt) &&
          !hasOpenReaderPanel() &&
          linkReturnRevision === revision &&
          returnStack === stackAfterReturn;
        if (!canFocusReturnTarget()) return;
        const focusedOrigin =
          (await returnSession.focusLinkReturnTarget?.(linkTarget, canFocusReturnTarget)) ?? false;
        if (!canFocusReturnTarget()) return;
        if (!focusedOrigin) {
          const frame = viewport?.querySelector<HTMLElement>('iframe') ?? null;
          if (!frame || document.activeElement !== frame) {
            restoreFocus(frame, readerToolbar ?? topRevealButton);
          }
        }
      })();
    } else if (restoreExcursionFocus) {
      void tick().then(() => {
        const currentFocus = activeElement();
        if (
          isCurrentNavigationAttempt(returnSession, attempt) &&
          linkReturnRevision === revision &&
          !hasOpenReaderPanel() &&
          (!currentFocus || currentFocus === document.body)
        ) {
          if (controlsVisible && readerToolbar) {
            focusFirstElement(readerToolbar);
          } else {
            (topRevealButton ?? readerShell)?.focus({ preventScroll: true });
          }
        }
      });
    }
  }

  async function returnFromExcursion(): Promise<void> {
    const activeSession = session;
    if (!activeSession || returnStack.length === 0 || returningFromExcursion || pendingReturn) {
      return;
    }
    const stackBeforeReturn = returnStack;
    const { target, remaining } = popReturnLocation(stackBeforeReturn);
    if (!target) return;
    const linkTarget = linkReturnTargets.get(returnLocationKey(target)) ?? null;
    awaitingPostDisplayRelocation = false;
    flushPendingAppearance();
    const opener = activeElement();
    const restoreReturnControl = opener === returnExcursionButton;
    const restoreFocusAfterClear = Boolean(
      remaining.length === 0 &&
      excursionControls &&
      document.activeElement &&
      excursionControls.contains(document.activeElement),
    );
    const revision = ++linkReturnRevision;
    const attempt = ++navigationGeneration;
    queuedTurnDirection = null;
    const activePendingReturn = {
      session: activeSession,
      attempt,
      revision,
      linkTarget,
      stackBeforeReturn,
      remaining,
      restoreFocusAfterClear,
    };
    pendingReturn = activePendingReturn;
    returningFromExcursion = true;
    try {
      const restored = await activeSession.displayCfi(target.cfi, 'return');
      if (!restored) {
        if (
          !isCurrentNavigationAttempt(activeSession, attempt) ||
          linkReturnRevision !== revision ||
          returnStack !== stackBeforeReturn ||
          activeSession.wasLastDisplayAborted?.()
        ) {
          if (pendingReturn === activePendingReturn) pendingReturn = null;
          return;
        }
        if (!target.href) {
          if (pendingReturn === activePendingReturn) pendingReturn = null;
          if (!activeSession.hasPendingNavigation?.('return')) staySupersededReturn = false;
          openReaderError(
            t('reader.error.previousLocationUnavailable'),
            opener,
            restoreReturnControl,
          );
          return;
        }
        await activeSession.display(target.href, 'return');
      }
      if (!activeSession.hasPendingNavigation?.('return')) {
        staySupersededReturn = false;
      }
      if (
        pendingReturn === activePendingReturn &&
        typeof activeSession.hasPendingNavigation !== 'function' &&
        isCurrentNavigationAttempt(activeSession, attempt) &&
        linkReturnRevision === revision &&
        returnStack === stackBeforeReturn
      ) {
        pendingReturn = null;
        settlePendingReturn(activePendingReturn);
      } else if (
        (destroyed ||
          session !== activeSession ||
          returnStack !== stackBeforeReturn ||
          !activeSession.hasPendingNavigation?.('return')) &&
        pendingReturn === activePendingReturn
      ) {
        pendingReturn = null;
      }
    } catch {
      if (pendingReturn === activePendingReturn) {
        pendingReturn = null;
      }
      if (!activeSession.hasPendingNavigation?.('return')) {
        staySupersededReturn = false;
      }
      if (
        isCurrentNavigationAttempt(activeSession, attempt) &&
        linkReturnRevision === revision &&
        returnStack === stackBeforeReturn &&
        !activeSession.wasLastDisplayAborted?.()
      ) {
        openReaderError(
          t('reader.error.previousLocationUnavailable'),
          opener,
          restoreReturnControl,
        );
      }
    } finally {
      returningFromExcursion = false;
    }
  }

  function stayAtCurrentLocation(): void {
    if (returnStack.length === 0) return;
    linkReturnRevision += 1;
    navigationGeneration += 1;
    queuedTurnDirection = null;
    const restoreFocusAfterClear = Boolean(
      excursionControls &&
      document.activeElement &&
      excursionControls.contains(document.activeElement),
    );
    if (restoreFocusAfterClear) {
      blurIfFocusedInside(excursionControls);
    }
    if (pendingReturn !== null || Boolean(session?.hasPendingNavigation?.('return'))) {
      staySupersededReturn = true;
    }
    pendingReturn = null;
    pendingSearchLocation = null;
    localNavigationDuringSession = true;
    localNavigationRevision += 1;
    setReturnStack([]);
    if (location) {
      commitLocationProgress(location);
      recordHistoryLocation(location);
    }
    if (restoreFocusAfterClear) {
      void tick().then(() => {
        const currentFocus = activeElement();
        if (destroyed || hasOpenReaderPanel() || (currentFocus && currentFocus !== document.body)) {
          return;
        }
        if (controlsVisible && readerToolbar) {
          focusFirstElement(readerToolbar);
        } else {
          (topRevealButton ?? readerShell)?.focus({ preventScroll: true });
        }
      });
    }
  }

  function ensurePreJumpHistory(previous: ReaderLocation | null): void {
    if (!previous || !location || previous.cfi === location.cfi) return;
    if (locationHistory.some((entry) => entry.cfi === previous.cfi)) return;
    const currentPageLabel = t('reader.bookmarks.currentPage');
    const current = location;
    let nextHistory = recordLocation(
      locationHistory,
      readerLocation(previous),
      undefined,
      currentPageLabel,
    );
    nextHistory = recordLocation(nextHistory, readerLocation(current), undefined, currentPageLabel);
    locationHistory = nextHistory;
    queuePreference(preferenceKeys.history, serializeLocations(locationHistory));
  }

  type JumpUiContext =
    | { kind: 'jump'; panelGeneration: number }
    | { kind: 'toc'; panelGeneration: number }
    | { kind: 'chrome'; chromeGeneration: number };

  function captureJumpUiContext(): JumpUiContext | null {
    if (jumpVisible) return { kind: 'jump', panelGeneration: jumpPanelGeneration };
    if (tocVisible) return { kind: 'toc', panelGeneration: tocPanelGeneration };
    if (controlsVisible && !hasOpenReaderPanel()) {
      return { kind: 'chrome', chromeGeneration };
    }
    return null;
  }

  function ownsJumpUiCompletion(
    reader: ReaderSession,
    navGen: number,
    opGen: number,
    context: JumpUiContext | null,
  ): boolean {
    if (
      destroyed ||
      session !== reader ||
      navigationGeneration !== navGen ||
      jumpOperationGeneration !== opGen ||
      hasTopLevelAlert() ||
      context === null
    ) {
      return false;
    }
    if (context.kind === 'jump') {
      return jumpVisible && jumpPanelGeneration === context.panelGeneration;
    }
    if (context.kind === 'toc') {
      return tocVisible && tocPanelGeneration === context.panelGeneration;
    }
    return (
      controlsVisible && chromeGeneration === context.chromeGeneration && !hasOpenReaderPanel()
    );
  }

  async function jumpToBookPercentage(
    percentValue: number,
    closePanels = false,
    retryOnResize = false,
  ): Promise<void> {
    const reader = session;
    if (!reader || !Number.isFinite(percentValue)) return;
    awaitingPostDisplayRelocation = false;
    flushPendingAppearance();
    linkReturnRevision += 1;
    const opGen = ++jumpOperationGeneration;
    const context = captureJumpUiContext();
    const navGen = ++navigationGeneration;
    const clamped = Math.max(0, Math.min(100, percentValue));
    const previous = location;
    const wasUnreadAtStart =
      !hasCommittedPosition &&
      returnStack.length === 0 &&
      previous !== null &&
      previous.percentage <= 0;
    let moved: boolean;
    try {
      moved = await (retryOnResize
        ? reader.jumpToPercentage(clamped / 100, { retryOnResize: true })
        : reader.jumpToPercentage(clamped / 100));
    } catch {
      moved = false;
    }
    if (!ownsJumpUiCompletion(reader, navGen, opGen, context)) return;
    if (!moved) {
      if (context?.kind === 'jump' || context?.kind === 'toc') {
        jumpError = t('reader.jump.error.positionUnavailable');
      }
      return;
    }
    if (!wasUnreadAtStart) {
      ensurePreJumpHistory(previous);
    }
    jumpError = '';
    if (closePanels) {
      if (context?.kind === 'jump') closeJump();
      else if (context?.kind === 'toc') closeToc();
      showControls();
    } else if (hasOpenReaderPanel()) {
      controlsVisible = true;
      pauseChromeHide();
    } else {
      showControls();
    }
  }

  async function submitPageJump(): Promise<void> {
    const reader = session;
    if (!reader || !location) return;
    flushPendingAppearance();
    const opGen = ++jumpOperationGeneration;
    const maxPage = Math.max(1, location.pageCount);
    const trimmed = String(pageJumpDraft ?? '').trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isInteger(parsed) || parsed < 1 || parsed > maxPage) {
      jumpError = t('reader.jump.error.pageRange', { max: maxPage });
      return;
    }
    awaitingPostDisplayRelocation = false;
    linkReturnRevision += 1;
    const context = captureJumpUiContext();
    const navGen = ++navigationGeneration;
    const previous = location;
    const wasUnreadAtStart =
      !hasCommittedPosition &&
      returnStack.length === 0 &&
      previous !== null &&
      previous.percentage <= 0;
    let moved: boolean;
    try {
      // Typed entry: pressing Go closes the on-screen keyboard and resizes the reader
      // mid-jump, so let the jump retry on the settled layout.
      moved = await reader.jumpToPage(parsed, { retryOnResize: true });
    } catch {
      moved = false;
    }
    if (!ownsJumpUiCompletion(reader, navGen, opGen, context)) return;
    if (!moved) {
      if (context?.kind === 'jump' || context?.kind === 'toc') {
        jumpError = t('reader.jump.error.pageUnavailable');
      }
      return;
    }
    if (!wasUnreadAtStart) {
      ensurePreJumpHistory(previous);
    }
    jumpError = '';
    if (context?.kind === 'jump') closeJump();
    else if (context?.kind === 'toc') closeToc();
    showControls();
  }

  async function submitPercentageJump(): Promise<void> {
    const trimmed = String(percentJumpDraft ?? '').trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
      jumpOperationGeneration += 1;
      jumpError = t('reader.jump.error.percentRange');
      return;
    }
    // Typed entries: pressing Go closes the on-screen keyboard and resizes the reader
    // mid-jump, so let the jump retry on the settled layout.
    await jumpToBookPercentage(parsed, true, true);
  }

  function readFootnoteViewportBounds(): FootnoteViewportBounds {
    const shellRect = readerShell?.getBoundingClientRect();
    const width =
      shellRect && shellRect.width > 0
        ? shellRect.width
        : typeof window !== 'undefined' && window.innerWidth > 0
          ? window.innerWidth
          : 390;
    const height =
      shellRect && shellRect.height > 0
        ? shellRect.height
        : typeof window !== 'undefined' && window.innerHeight > 0
          ? window.innerHeight
          : 700;
    const viewportRect = viewport?.getBoundingClientRect();
    if (
      shellRect &&
      shellRect.width > 0 &&
      shellRect.height > 0 &&
      viewportRect &&
      viewportRect.width > 0 &&
      viewportRect.height > 0
    ) {
      return {
        width,
        height,
        insetTop: Math.max(8, viewportRect.top - shellRect.top),
        insetRight: Math.max(12, shellRect.right - viewportRect.right),
        insetBottom: Math.max(12, shellRect.bottom - viewportRect.bottom),
        insetLeft: Math.max(12, viewportRect.left - shellRect.left),
      };
    }
    return {
      width,
      height,
      insetTop: 8,
      insetRight: 12,
      insetBottom: 12,
      insetLeft: 12,
    };
  }

  const footnoteLayout = $derived.by(() => {
    if (!activeFootnote) return null;
    return computeFootnotePopoverLayout(
      activeFootnote.anchor,
      readFootnoteViewportBounds(),
      footnotePopoverHeight > 0 ? footnotePopoverHeight : undefined,
    );
  });

  function mountSanitizedFootnoteHtml(
    node: HTMLElement,
    html: string,
  ): {
    update: (nextHtml: string) => void;
  } {
    const apply = (markup: string) => {
      const parsed = new DOMParser().parseFromString(markup, 'text/html');
      node.replaceChildren(
        ...Array.from(parsed.body.childNodes, (child) => document.importNode(child, true)),
      );
    };
    apply(html);
    return {
      update(nextHtml: string) {
        apply(nextHtml);
      },
    };
  }

  function handleFootnotePopover(
    popover: ReaderFootnotePopover | null,
    opener: FocusableTarget | null,
  ): void {
    if (!popover) {
      dismissFootnotePopover(false);
      return;
    }
    if (destroyed || hasOpenReaderPanel()) return;
    footnoteOpener = opener;
    footnotePopoverHeight = 0;
    activeFootnote = popover;
    void tick().then(() => {
      if (destroyed || activeFootnote?.id !== popover.id || !footnotePopoverElement) return;
      const measured = footnotePopoverElement.getBoundingClientRect().height;
      if (measured > 0) {
        footnotePopoverHeight = measured;
      }
    });
  }

  function dismissFootnotePopover(restoreFocusToOpener = false): void {
    if (!activeFootnote) return;
    const shouldRestore =
      restoreFocusToOpener && Boolean(footnotePopoverElement?.contains(document.activeElement));
    const opener = footnoteOpener;
    activeFootnote = null;
    footnotePopoverHeight = 0;
    footnoteOpener = null;
    if (shouldRestore) {
      restoreModalFocus(
        opener,
        () =>
          viewport?.querySelector<HTMLElement>('iframe') ??
          (controlsVisible ? readerToolbar : topRevealButton),
      );
    }
  }

  function jumpToActiveFootnote(): void {
    const current = activeFootnote;
    if (!current) return;
    dismissFootnotePopover(false);
    current.jump();
  }

  $effect(() => {
    if (!activeFootnote) return;
    if (hasOpenReaderPanel()) {
      dismissFootnotePopover(false);
      return;
    }
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && footnotePopoverElement?.contains(target)) return;
      dismissFootnotePopover(false);
    };
    const handleViewportScroll = () => {
      dismissFootnotePopover(false);
    };
    const handleWindowResize = () => {
      dismissFootnotePopover(false);
    };
    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('resize', handleWindowResize);
    viewport?.addEventListener('scroll', handleViewportScroll, { capture: true, passive: true });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && footnotePopoverElement
        ? new ResizeObserver(() => {
            if (!footnotePopoverElement) return;
            const measured = footnotePopoverElement.getBoundingClientRect().height;
            if (measured > 0 && Math.abs(measured - footnotePopoverHeight) > 1) {
              footnotePopoverHeight = measured;
            }
          })
        : null;
    if (footnotePopoverElement) {
      resizeObserver?.observe(footnotePopoverElement);
    }
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('resize', handleWindowResize);
      viewport?.removeEventListener('scroll', handleViewportScroll, true);
      resizeObserver?.disconnect();
    };
  });

  async function turn(direction: 'next' | 'previous'): Promise<void> {
    const reader = session;
    if (!reader || Boolean(error)) return;
    dismissFootnotePopover(false);
    linkReturnRevision += 1;
    awaitingPostDisplayRelocation = false;
    if (turnInFlight) {
      queuedTurnDirection = direction;
      queuedTurnGeneration = ++navigationGeneration;
      return;
    }
    turnInFlight = true;
    let nextDirection: 'next' | 'previous' | null = direction;
    const opener = activeElement();
    let activeAttempt = ++navigationGeneration;
    try {
      while (nextDirection && session === reader && !destroyed && !error) {
        awaitingPostDisplayRelocation = false;
        flushPendingAppearance();
        const currentDirection = nextDirection;
        nextDirection = null;
        const turnAnimation = armPageTurnAnimation(currentDirection);
        if (currentDirection === 'next') await reader.next();
        else await reader.previous();
        turnAnimation?.afterTurn();
        if (
          queuedTurnDirection !== null &&
          isCurrentNavigationAttempt(reader, queuedTurnGeneration)
        ) {
          nextDirection = queuedTurnDirection;
          queuedTurnDirection = null;
          activeAttempt = ++navigationGeneration;
        } else {
          queuedTurnDirection = null;
        }
      }
    } catch (cause) {
      if (dragExitedPage) settleViewportAfterTurn(false);
      const hadCurrentQueuedTurn =
        queuedTurnDirection !== null && isCurrentNavigationAttempt(reader, queuedTurnGeneration);
      queuedTurnDirection = null;
      if (!isCurrentNavigationAttempt(reader, activeAttempt) && !hadCurrentQueuedTurn) return;
      openReaderError(formatReaderError(cause, 'reader.error.pageDisplayFailed'), opener);
    } finally {
      turnInFlight = false;
      queuedTurnDirection = null;
    }
  }

  type LiveColumn = {
    container: HTMLElement;
    view: HTMLElement;
    scrollLeft: number;
    width: number;
    canNext: boolean;
    canPrevious: boolean;
  };

  function pageAnimationsEnabled(): boolean {
    const enabled =
      appearance.pageAnimation &&
      appearance.flow === 'paginated' &&
      activeAxis === 'horizontal' &&
      PageTurnAnimator.isAvailable(viewport);
    if (!enabled) {
      pageAnimator?.reset();
      columnAnimator?.animator.reset();
    }
    return enabled;
  }

  function activePageAnimator(): PageTurnAnimator | null {
    if (!pageAnimationsEnabled()) return null;
    pageAnimator ??= new PageTurnAnimator(viewport);
    return pageAnimator;
  }

  /**
   * In paginated flow epub.js lays a chapter out as CSS columns inside one `.epub-view` and turns
   * pages by scrolling `.epub-container`, so the real neighbouring pages already exist beside the
   * visible one. Reads the scroll geometry once per gesture or turn (never per frame).
   */
  function readLiveColumn(): LiveColumn | null {
    if (readingDirection !== 'ltr') return null;
    const container = viewport.querySelector<HTMLElement>('.epub-container');
    if (!container) return null;
    const views = Array.from(container.children).filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.classList.contains('epub-view'),
    );
    if (views.length !== 1) return null;
    const width = container.clientWidth;
    const scrollLeft = container.scrollLeft;
    if (!(width > 0)) return null;
    return {
      container,
      view: views[0]!,
      scrollLeft,
      width,
      canNext: scrollLeft + width < container.scrollWidth - 1,
      canPrevious: scrollLeft > 0,
    };
  }

  function columnAnimatorFor(view: HTMLElement): PageTurnAnimator {
    if (columnAnimator?.view !== view) {
      columnAnimator?.animator.reset();
      columnAnimator = { view, animator: new PageTurnAnimator(view) };
    }
    return columnAnimator.animator;
  }

  function columnAllows(column: LiveColumn | null | undefined, turnDirection: PageTurn): boolean {
    return Boolean(column && (turnDirection === 'next' ? column.canNext : column.canPrevious));
  }

  /** Brings a viewport-level page back, or slides in the next chapter, after a turn settles. */
  function settleViewportAfterTurn(moved: boolean, turnDirection?: PageTurn): void {
    const fromDrag = dragExitedPage;
    dragExitedPage = false;
    const animator = activePageAnimator();
    if (!animator) return;
    if (moved && turnDirection) {
      void animator.enter(pageExitSign(turnDirection, readingDirection), viewport.clientWidth);
    } else if (fromDrag || animator.isDisplaced) {
      void animator.settle();
    }
  }

  /**
   * Prepares the animation for one page turn. Inside a chapter the old page keeps its on-screen
   * position when the container scrolls (handled in the scroll event, before paint) and slides
   * away while the real next column slides in. Across chapters the viewport slides in instead.
   */
  function armPageTurnAnimation(turnDirection: PageTurn): { afterTurn: () => void } | null {
    const dragOffset = pendingColumnTurnOffset;
    pendingColumnTurnOffset = null;
    if (!pageAnimationsEnabled()) {
      dragExitedPage = false;
      return null;
    }
    const beforeCfi = location?.cfi ?? null;
    const column = dragExitedPage ? null : readLiveColumn();
    let played = false;
    let cleanup = () => {};
    if (column && columnAllows(column, turnDirection)) {
      const animator = columnAnimatorFor(column.view);
      const startOffset = dragOffset ?? animator.visualOffset();
      const onScroll = () => {
        const delta = column.container.scrollLeft - column.scrollLeft;
        if (delta === 0) return;
        played = true;
        cleanup();
        if (!column.view.isConnected) return;
        void animator.slideFrom(startOffset + delta, column.width).then(() => {
          if (!destroyed) session?.syncVisibleColumnLinks?.();
        });
      };
      column.container.addEventListener('scroll', onScroll, { passive: true });
      cleanup = () => column.container.removeEventListener('scroll', onScroll);
    }
    return {
      afterTurn: () => {
        // Scroll events run before the next frame's animation callbacks.
        requestAnimationFrame(() => {
          if (played || destroyed) return;
          cleanup();
          if (column && columnAnimator?.view === column.view) {
            const animator = columnAnimator.animator;
            if (animator.isDisplaced) void animator.settle();
          }
          const moved = (location?.cfi ?? null) !== beforeCfi;
          settleViewportAfterTurn(moved, turnDirection);
        });
      },
    };
  }

  /** True on the first page of the book (turning back) or the last page (turning on). */
  function atBookEdge(turnDirection: PageTurn): boolean {
    const current = location;
    if (!current || spineHrefs.length === 0 || current.pageCount <= 0) return false;
    return turnDirection === 'next'
      ? current.spineIndex >= spineHrefs.length - 1 && current.pageIndex >= current.pageCount - 1
      : current.spineIndex <= 0 && current.pageIndex <= 0;
  }

  function handleSwipeDrag(drag: ReaderSwipeDrag, owner: ReaderSession): boolean {
    if (destroyed || session !== owner) return false;
    const blocked =
      hasOpenReaderPanel() || activeFootnote !== null || selectedText !== null || Boolean(error);
    if (blocked || !pageAnimationsEnabled()) {
      dragColumn = undefined;
      if (!dragExitedPage) {
        pageAnimator?.reset();
        columnAnimator?.animator.reset();
      }
      return false;
    }
    const viewportAnimator = activePageAnimator()!;
    if (drag.phase === 'move') {
      if (dragColumn === undefined) dragColumn = readLiveColumn();
      const side: PageTurn = drag.deltaX < 0 ? 'next' : 'previous';
      if (dragColumn && columnAllows(dragColumn, side)) {
        if (viewportAnimator.isDisplaced) viewportAnimator.reset();
        columnAnimatorFor(dragColumn.view).drag(drag.deltaX);
      } else {
        if (dragColumn && columnAnimator?.view === dragColumn.view) {
          columnAnimator.animator.reset();
        }
        viewportAnimator.drag(drag.deltaX);
      }
      return false;
    }
    const column = dragColumn;
    dragColumn = undefined;
    if (drag.phase === 'cancel' || !drag.action) {
      if (column && columnAnimator?.view === column.view) void columnAnimator.animator.settle();
      if (viewportAnimator.isDisplaced) void viewportAnimator.settle();
      return false;
    }
    const action = drag.action;
    if (column && columnAllows(column, action)) {
      // The session turns the page right away; the column slide continues from the finger.
      pendingColumnTurnOffset = drag.deltaX;
      return false;
    }
    if (atBookEdge(action)) {
      // Nothing to turn to: rubber-band back instead of throwing the page off-screen and back.
      if (viewportAnimator.isDisplaced) void viewportAnimator.settle();
      handleReaderTap(action);
      return true;
    }
    dragExitedPage = true;
    void viewportAnimator
      .exit(pageExitSign(action, readingDirection), viewport.clientWidth)
      .then(() => {
        if (destroyed || session !== owner) return;
        handleReaderTap(action);
        if (!turnInFlight && dragExitedPage) settleViewportAfterTurn(false);
      });
    return true;
  }

  function normalizeReaderXPath(xpath: string): string {
    return xpath
      .trim()
      .toLowerCase()
      .replace(/\/{2,}/g, '/')
      .replace(/\/$/, '');
  }

  function hasSyncedLocation(progress: {
    xpath: string | null;
    percentage: number | null;
  }): boolean {
    return (
      Boolean(progress.xpath?.trim()) ||
      (typeof progress.percentage === 'number' &&
        Number.isFinite(progress.percentage) &&
        progress.percentage > 0)
    );
  }

  function hasDivergentSyncLocation(progress: {
    xpath: string | null;
    percentage: number | null;
  }): boolean {
    if (!hasSyncedLocation(progress)) return false;
    if (!location) return true;
    const serverXPath = progress.xpath?.trim();
    const localXPath = location.xpath?.trim();
    if (serverXPath && localXPath) {
      return normalizeReaderXPath(serverXPath) !== normalizeReaderXPath(localXPath);
    }
    if (typeof progress.percentage === 'number' && Number.isFinite(progress.percentage)) {
      return Math.abs(location.percentage - progress.percentage) >= 0.001;
    }
    return true;
  }

  function hasPendingReaderNavigation(reader: ReaderSession): boolean {
    return reader.hasPendingNavigation?.() === true || reader.hasPendingUserNavigation?.() === true;
  }

  async function displaySyncedLocation(
    reader: ReaderSession,
    progress: { xpath: string | null; percentage: number | null },
    attempt: number,
    canContinue: () => boolean = () => true,
  ): Promise<'restored' | 'failed' | 'superseded'> {
    linkReturnRevision += 1;
    const linkRevision = linkReturnRevision;
    awaitingPostDisplayRelocation = false;
    const superseded = () =>
      !canContinue() ||
      !isCurrentNavigationAttempt(reader, attempt) ||
      linkReturnRevision !== linkRevision ||
      hasPendingReaderNavigation(reader);
    if (superseded()) return 'superseded';
    if (progress.xpath) {
      const restored = await reader.displayServerLocation(progress.xpath);
      if (superseded()) return 'superseded';
      if (restored) return 'restored';
    }
    if (superseded()) return 'superseded';
    if (
      typeof progress.percentage === 'number' &&
      Number.isFinite(progress.percentage) &&
      progress.percentage > 0
    ) {
      const restored = await reader.displayServerPercentage(progress.percentage);
      if (superseded()) return 'superseded';
      return restored ? 'restored' : 'failed';
    }
    return 'failed';
  }

  let resolvingSyncStay = $state(false);

  async function staySyncLocation(): Promise<void> {
    const progress = pendingSyncLocation;
    const reader = session;
    const opener = syncConfirmationOpener;
    if (!progress) {
      closeSyncConfirmation();
      return;
    }
    if (returnStack.length > 0) stayAtCurrentLocation();
    if (!progress.stay) {
      closeSyncConfirmation();
      return;
    }
    if (resolvingSyncStay) return;
    resolvingSyncStay = true;
    closeSyncConfirmation(false);
    try {
      await progress.stay();
      if (destroyed || session !== reader) return;
      readerSyncMessage = t('reader.sync.synced');
      showControls();
      restoreModalFocus(opener, () => readerToolbar ?? topRevealButton);
    } catch (cause) {
      if (destroyed || session !== reader) return;
      openReaderError(formatReaderError(cause, 'reader.sync.failed'), opener);
    } finally {
      resolvingSyncStay = false;
    }
  }

  async function confirmSyncLocation(): Promise<void> {
    const progress = pendingSyncLocation;
    const reader = session;
    const opener = syncConfirmationOpener;
    if (!progress || !reader) {
      closeSyncConfirmation();
      return;
    }
    const attempt = ++navigationGeneration;
    const navigationRevisionBeforeRestore = localNavigationRevision;
    const canAdoptSyncLocation = () =>
      isCurrentNavigationAttempt(reader, attempt) &&
      localNavigationRevision === navigationRevisionBeforeRestore &&
      !hasPendingReaderNavigation(reader);
    closeSyncConfirmation(false);
    let rollingBackFailedAccept = false;
    try {
      flushPendingAppearance();
      const priorLocation = location;
      const restored = await displaySyncedLocation(reader, progress, attempt, canAdoptSyncLocation);
      if (!canAdoptSyncLocation() || restored === 'superseded') return;
      if (restored !== 'restored') throw new Error(t('reader.sync.latestOpenFailed'));
      pendingSearchLocation = null;
      const restoreLinkRevision = linkReturnRevision;
      const stillOwnsRestore = () =>
        canAdoptSyncLocation() && linkReturnRevision === restoreLinkRevision;
      try {
        await progress.accept?.(location !== priorLocation ? location?.cfi : undefined);
      } catch (cause) {
        if (!stillOwnsRestore()) return;
        rollingBackFailedAccept = true;
        if (priorLocation) {
          suppressSearchPendingDepth += 1;
          try {
            await reader.displayCfi(priorLocation.cfi, 'search').catch(() => false);
          } finally {
            suppressSearchPendingDepth = Math.max(0, suppressSearchPendingDepth - 1);
          }
        }
        throw cause;
      }
      if (!stillOwnsRestore()) return;
      pendingReturn = null;
      staySupersededReturn = false;
      setReturnStack([]);
      if (hasSyncedLocation(progress)) {
        hasCommittedPosition = true;
        recordSyncedLocationOnRestore = location === priorLocation;
        if (location) recordHistoryLocation(location);
      }
      showControls();
      restoreModalFocus(opener, () => readerToolbar ?? topRevealButton);
    } catch (cause) {
      if (!isCurrentNavigationAttempt(reader, attempt)) return;
      if (!rollingBackFailedAccept && !canAdoptSyncLocation()) return;
      openReaderError(formatReaderError(cause, 'reader.sync.latestOpenFailed'), opener);
    }
  }

  async function syncLatestLocation(showFeedback = true): Promise<void> {
    if (!session || !onSyncLatest || syncingLatest) return;
    if (!showFeedback && (localNavigationDuringSession || hasPendingReaderNavigation(session))) {
      return;
    }
    if (showFeedback) {
      session.flushPendingNavigation?.();
      commitPendingSearchLocation();
      commitPendingJumpExcursion();
    }
    const reader = session;
    const opener = showFeedback ? activeElement() : null;
    if (showFeedback) pauseChromeHide();
    syncingLatest = true;
    readerSyncMessage = '';
    try {
      const progress = await onSyncLatest(showFeedback);
      if (
        destroyed ||
        session !== reader ||
        (!showFeedback && (localNavigationDuringSession || hasPendingReaderNavigation(reader)))
      ) {
        return;
      }
      if (
        progress &&
        showFeedback &&
        (progress.forceConfirm || hasDivergentSyncLocation(progress))
      ) {
        openSyncConfirmation(progress, opener);
        return;
      }
      if (progress && !showFeedback && hasDivergentSyncLocation(progress)) {
        const attempt = ++navigationGeneration;
        const navigationRevisionBeforeRestore = localNavigationRevision;
        const canAdoptSyncLocation = () =>
          isCurrentNavigationAttempt(reader, attempt) &&
          !localNavigationDuringSession &&
          localNavigationRevision === navigationRevisionBeforeRestore &&
          !hasPendingReaderNavigation(reader);
        flushPendingAppearance();
        const priorLocation = location;
        const restored = await displaySyncedLocation(
          reader,
          progress,
          attempt,
          canAdoptSyncLocation,
        );
        if (restored !== 'restored' || !canAdoptSyncLocation()) return;
        pendingSearchLocation = null;
        const restoreLinkRevision = linkReturnRevision;
        const stillOwnsRestore = () =>
          canAdoptSyncLocation() && linkReturnRevision === restoreLinkRevision;
        await progress.accept?.(location !== priorLocation ? location?.cfi : undefined);
        if (!stillOwnsRestore()) return;
        pendingReturn = null;
        staySupersededReturn = false;
        setReturnStack([]);
        if (hasSyncedLocation(progress)) {
          hasCommittedPosition = true;
          recordSyncedLocationOnRestore = location === priorLocation;
          if (location) recordHistoryLocation(location);
        }
      }
      if (showFeedback) {
        readerSyncMessage = t('reader.sync.synced');
        showControls();
      }
    } catch (cause) {
      if (showFeedback && !destroyed && session === reader) {
        readerSyncMessage = formatReaderError(cause, 'reader.sync.failed');
        showControls();
      }
    } finally {
      syncingLatest = false;
      if (!destroyed) {
        resumeChromeHide();
        if (showFeedback && !hasOpenReaderPanel() && opener) {
          void tick().then(() => {
            if (!destroyed && !hasOpenReaderPanel() && document.activeElement === document.body) {
              restoreFocus(opener, readerToolbar ?? topRevealButton);
            }
          });
        }
      }
    }
  }

  function readHardwareButtonDirection(event: Event): 'next' | 'previous' | null {
    const candidate = event as CustomEvent<{ direction?: unknown }> & { direction?: unknown };
    const direction = candidate.detail?.direction ?? candidate.direction;
    return direction === 'next' || direction === 'previous' ? direction : null;
  }

  function handleVolumeButton(event: Event): void {
    if (destroyed || !appearance.volumeButtons || hasOpenReaderPanel()) return;
    const direction = readHardwareButtonDirection(event);
    if (direction) {
      void turn(resolveReaderHardwareAction(direction, appearance.invertHardwareButtons));
    }
  }

  function handleVisibilityChange(): void {
    if (destroyed) return;
    if (document.visibilityState === 'visible') {
      handleSystemUiModeChange(resolveSystemUiMode());
      return;
    }
    if (document.visibilityState !== 'hidden') return;
    flushPendingReaderState();
  }

  const DIALOG_NATIVE_PAGE_KEY_SELECTOR = [
    'input[type]:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="search"]):not([type="text"])',
    'select',
    'textarea',
    '[contenteditable="true"]',
    '[role="slider"]',
    '[role="spinbutton"]',
    '[role="listbox"]',
    '[role="combobox"]',
    '[role="textbox"][aria-multiline="true"]',
  ].join(',');

  function getDialogScrollableMetrics(candidate: HTMLElement): {
    clientHeight: number;
    maxScrollTop: number;
  } {
    if (candidate === tocScrollContainer && tocTypographyDirty) {
      refreshTocRowHeight(false);
    }
    const clientHeight =
      candidate === tocScrollContainer
        ? tocViewportHeight(candidate)
        : candidate.clientHeight > 0
          ? candidate.clientHeight
          : 0;
    let virtualScrollHeight = 0;
    if (candidate === tocScrollContainer && tocVirtualized) {
      virtualScrollHeight = tocListOffsetTop + tocVirtualLayout.totalHeight;
    } else if (candidate === bookmarksScrollContainer && filteredBookmarks.length > 0) {
      virtualScrollHeight = bookmarksListOffsetTop + bookmarkVirtualLayout.totalHeight;
    } else if (candidate === annotationsScrollContainer && filteredAnnotations.length > 0) {
      virtualScrollHeight = annotationsListOffsetTop + annotationVirtualLayout.totalHeight;
    } else if (candidate === searchScrollContainer && virtualSearchItems.length > 0) {
      virtualScrollHeight = searchListOffsetTop + searchVirtualLayout.totalHeight;
    }
    const scrollHeight = Math.max(candidate.scrollHeight, virtualScrollHeight);
    return {
      clientHeight,
      maxScrollTop: Math.max(0, scrollHeight - clientHeight),
    };
  }

  function scrollOpenReaderDialog(direction: 'next' | 'previous'): void {
    const panel = activeReaderModal()?.panel;
    if (!panel || !panel.isConnected) return;
    const active =
      typeof document !== 'undefined' &&
      document.activeElement instanceof Element &&
      panel.contains(document.activeElement)
        ? document.activeElement
        : null;
    if (active?.closest(DIALOG_NATIVE_PAGE_KEY_SELECTOR)) return;

    if (activeIllustration && panel === imageViewerDialog) {
      const caption = panel.querySelector<HTMLElement>('#reader-image-viewer-caption');
      if (!caption) return;
      const metrics = getDialogScrollableMetrics(caption);
      if (metrics.maxScrollTop <= 0) return;
      scrollElementByPage(caption, direction, metrics);
      return;
    }

    let scrollContainer: HTMLElement | null = null;
    let scrollMetrics: { clientHeight: number; maxScrollTop: number } | null = null;

    for (
      let current: HTMLElement | null = active instanceof HTMLElement ? active : panel;
      current;
      current = current === panel ? null : current.parentElement
    ) {
      const metrics = getDialogScrollableMetrics(current);
      if (metrics.maxScrollTop > 0) {
        scrollContainer = current;
        scrollMetrics = metrics;
        break;
      }
    }

    const panelBodyContainer =
      panel === tocPanel
        ? tocScrollContainer
        : panel === bookmarksPanel
          ? bookmarksScrollContainer
          : panel === annotationsPanel
            ? annotationsScrollContainer
            : panel === searchPanel
              ? searchScrollContainer
              : null;
    if (!scrollContainer && panelBodyContainer) {
      const metrics = getDialogScrollableMetrics(panelBodyContainer);
      if (metrics.maxScrollTop > 0) {
        scrollContainer = panelBodyContainer;
        scrollMetrics = metrics;
      }
    }

    if (!scrollContainer) {
      for (const candidate of panel.querySelectorAll<HTMLElement>(
        '.overflow-auto, .overflow-y-auto, .viewer-caption',
      )) {
        const metrics = getDialogScrollableMetrics(candidate);
        if (metrics.maxScrollTop > 0) {
          scrollContainer = candidate;
          scrollMetrics = metrics;
          break;
        }
      }
    }

    if (!scrollContainer || !scrollMetrics) return;
    if (scrollElementByPage(scrollContainer, direction, scrollMetrics)) {
      if (scrollContainer === tocScrollContainer) {
        scheduleTocVirtualWindow();
      } else if (scrollContainer === bookmarksScrollContainer) {
        syncBookmarksVirtualMetrics(false);
      } else if (scrollContainer === annotationsScrollContainer) {
        syncAnnotationsVirtualMetrics(false);
      } else if (scrollContainer === searchScrollContainer) {
        syncSearchVirtualMetrics(false);
      }
    }
  }

  function handlePageButton(event: Event): void {
    if (destroyed) return;
    const direction = readHardwareButtonDirection(event);
    if (!direction) return;
    if (hasOpenReaderPanel()) {
      scrollOpenReaderDialog(direction);
      return;
    }
    if (hasInteractiveReaderFocus(null, viewport)) return;
    void turn(resolveReaderHardwareAction(direction, appearance.invertHardwareButtons));
  }

  function activeReaderModal(): { panel: HTMLElement | null; close: () => void } | null {
    if (error) return { panel: errorPanel, close: handleErrorDialogClose };
    if (pendingSyncLocation) {
      return { panel: syncConfirmationPanel, close: () => closeSyncConfirmation() };
    }
    if (readerConfirm) return { panel: readerConfirmPanel, close: cancelReaderConfirm };
    if (activeIllustration) return { panel: imageViewerDialog, close: closeImageViewer };
    if (settingsVisible) return { panel: settingsPanel, close: closeSettings };
    if (tocVisible) return { panel: tocPanel, close: closeToc };
    if (bookmarksVisible) return { panel: bookmarksPanel, close: closeBookmarks };
    if (annotationsVisible) return { panel: annotationsPanel, close: closeAnnotations };
    if (searchVisible) return { panel: searchPanel, close: closeSearch };
    if (jumpVisible) return { panel: jumpPanel, close: closeJump };
    return null;
  }

  function closeActiveReaderLayer(): boolean {
    if (hasTopLevelAlert()) {
      const alertModal = activeReaderModal();
      if (alertModal) {
        alertModal.close();
        return true;
      }
    }
    if (bookmarksVisible && editingBookmarkId !== null) {
      cancelActiveBookmarkEdit();
      return true;
    }
    if (annotationsVisible && editingAnnotationId !== null) {
      cancelActiveAnnotationEdit();
      return true;
    }
    const modal = activeReaderModal();
    if (modal) {
      modal.close();
      return true;
    }
    if (activeFootnote !== null) {
      dismissFootnotePopover(true);
      return true;
    }
    if (selectedText !== null) {
      const restoreFrameFocus = selectedTextGroup?.contains(document.activeElement) ?? false;
      session?.clearTextSelection();
      if (!hasSelectionDraft()) selectedText = null;
      if (restoreFrameFocus) restoreViewportFrameFocus();
      return true;
    }
    if (controlsVisible || footerVisible) {
      const opener = document.activeElement;
      const shouldRestoreFocus =
        readerToolbar?.contains(opener) || opener?.closest('.reader-bottom');
      hideControls();
      footerVisible = false;
      pauseChromeHide();
      if (shouldRestoreFocus) {
        void tick().then(() => {
          if (
            !destroyed &&
            !hasOpenReaderPanel() &&
            !controlsVisible &&
            (document.activeElement === document.body || document.activeElement === opener)
          ) {
            topRevealButton?.focus({ preventScroll: true });
          }
        });
      }
      return true;
    }
    if (searchMatchBarVisible) {
      closeSearchMatchBar();
      return true;
    }
    if (returnStack.length > 0) {
      void returnFromExcursion();
      return true;
    }
    return false;
  }

  function handleKeyboardNavigation(event: KeyboardEvent): void {
    if (destroyed || event.defaultPrevented || event.isComposing) return;
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === 'Escape'
    ) {
      if (closeActiveReaderLayer()) event.preventDefault();
      return;
    }
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key === 'Tab' &&
      hasOpenReaderPanel()
    ) {
      const modal = activeReaderModal();
      if (modal?.panel && !modal.panel.contains(document.activeElement)) {
        if (
          modal.panel === tocPanel &&
          event.shiftKey &&
          tocRows.length > 0 &&
          tocScrollContainer
        ) {
          event.preventDefault();
          const targetIndex = firstTargetTocIndex(tocScrollContainer);
          if (targetIndex >= 0) void focusTocRow(targetIndex);
          return;
        }
        if (
          modal.panel === bookmarksPanel &&
          event.shiftKey &&
          filteredBookmarks.length > 0 &&
          locationHistory.length === 0
        ) {
          event.preventDefault();
          void focusBookmarkCardBoundaryControl(filteredBookmarks.length - 1, 'last');
          return;
        }
        if (modal.panel === annotationsPanel && event.shiftKey && filteredAnnotations.length > 0) {
          event.preventDefault();
          void focusAnnotationCardBoundaryControl(filteredAnnotations.length - 1, 'last');
          return;
        }
        if (modal.panel === searchPanel && event.shiftKey && searchResults.length > 0) {
          event.preventDefault();
          void focusSearchCardBoundaryControl(searchResults.length - 1, 'last');
          return;
        }
        trapModalKeydown(event, modal.panel, modal.close);
      }
      return;
    }
    const action = resolveReaderKeyboardAction(event, {
      hasOpenPanel: hasOpenReaderPanel(),
      hasSelection: selectedText !== null,
      direction: activeDirection,
      axis: activeAxis,
      flow: appearance.flow,
      container: viewport,
    });
    if (!action) return;
    event.preventDefault();
    if (action === 'clear-selection') return;
    if (
      action === 'scroll-line-down' ||
      action === 'scroll-line-up' ||
      action === 'scroll-page-down' ||
      action === 'scroll-page-up' ||
      action === 'scroll-start' ||
      action === 'scroll-end'
    ) {
      const scrolled = session?.scrollContinuous?.(action, { repeat: event.repeat }) ?? false;
      if (scrolled || event.repeat) return;
      if (action === 'scroll-line-down' || action === 'scroll-page-down') {
        void turn('next');
      } else if (action === 'scroll-line-up' || action === 'scroll-page-up') {
        void turn('previous');
      }
      return;
    }
    if (event.repeat) return;
    void turn(action);
  }

  function handleBackButton(): boolean {
    if (!closeActiveReaderLayer()) requestBack();
    return true;
  }

  function handleReaderTap(zone: ReaderTapZone): void {
    if (destroyed || hasOpenReaderPanel()) return;
    if (activeFootnote !== null) {
      dismissFootnotePopover(false);
      return;
    }
    if (zone === 'center') {
      if (controlsVisible) hideControls();
      else showControls();
    } else {
      void turn(zone);
    }
  }

  function trackMarginPointer(event: PointerEvent): void {
    if (!event.isPrimary) {
      if (marginPointer) marginPointer.dragged = true;
      return;
    }
    if (event.target === readerShell || event.target === readerStage) {
      marginPointer = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false };
    } else {
      marginPointer = null;
    }
  }

  function trackMarginDrag(event: PointerEvent): void {
    if (
      marginPointer?.id === event.pointerId &&
      (event.type === 'pointercancel' ||
        Math.hypot(event.clientX - marginPointer.x, event.clientY - marginPointer.y) > 10)
    ) {
      marginPointer.dragged = true;
    }
  }

  function handleMarginClick(event: MouseEvent): void {
    const dragged = marginPointer?.dragged;
    marginPointer = null;
    if (
      dragged ||
      (event.target !== readerShell && event.target !== readerStage) ||
      event.defaultPrevented ||
      event.button !== 0 ||
      hasOpenReaderPanel()
    )
      return;

    const shell = readerShell.getBoundingClientRect();
    const page = viewport.getBoundingClientRect();
    if (
      !shell.width ||
      !shell.height ||
      !page.width ||
      event.clientY < page.top ||
      event.clientY >= page.bottom ||
      (event.clientX >= page.left && event.clientX < page.right)
    )
      return;

    if (selectedText && !hasSelectionDraft()) {
      session?.clearTextSelection();
      selectedText = null;
      return;
    }
    if (appearance.flow === 'scrolled') {
      handleReaderTap('center');
      return;
    }
    handleReaderTap(
      resolveReaderTapZone(
        (event.clientX - shell.left) / shell.width,
        (event.clientY - shell.top) / shell.height,
        currentReadingDirection(),
        appearance.tapZones,
      ),
    );
  }

  function currentReadingDirection(): ReaderReadingDirection {
    if (location?.direction === 'rtl') return 'rtl';
    const sessionDir = session?.readingDirection?.();
    if (sessionDir === 'rtl' || activeDirection === 'rtl') return 'rtl';
    return location?.direction ?? sessionDir ?? readingDirection;
  }

  function revealSwipeElapsed(state: RevealSwipeState, endTimeStamp?: number): number {
    const wallElapsed = Math.max(0, Date.now() - state.startWallTime);
    const eventElapsed =
      state.startEventTime !== null &&
      typeof endTimeStamp === 'number' &&
      Number.isFinite(endTimeStamp) &&
      endTimeStamp >= state.startEventTime
        ? endTimeStamp - state.startEventTime
        : 0;
    return Math.max(wallElapsed, eventElapsed);
  }

  function createRevealSwipeState(
    id: number | null,
    pointerType: string,
    x: number,
    y: number,
    timeStamp?: number,
  ): RevealSwipeState {
    return {
      id,
      pointerType,
      x,
      y,
      maxTravel: 0,
      startWallTime: Date.now(),
      startEventTime:
        typeof timeStamp === 'number' && Number.isFinite(timeStamp) ? timeStamp : null,
      aborted: false,
    };
  }

  function handleBottomSwipeStart(event: PointerEvent): void {
    if (hasOpenReaderPanel()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    handledBottomTouchViaPointer = false;
    bottomPointerSwipe = createRevealSwipeState(
      event.pointerId,
      event.pointerType ?? '',
      event.clientX,
      event.clientY,
      event.timeStamp,
    );
  }

  function handleBottomSwipeMove(event: PointerEvent): void {
    if (!bottomPointerSwipe || bottomPointerSwipe.id !== event.pointerId) return;
    const deltaX = event.clientX - bottomPointerSwipe.x;
    const deltaY = event.clientY - bottomPointerSwipe.y;
    const travel = Math.hypot(deltaX, deltaY);
    if (travel > bottomPointerSwipe.maxTravel) bottomPointerSwipe.maxTravel = travel;
    if (deltaY < -24 && Math.abs(deltaY) > Math.abs(deltaX)) {
      bottomPointerSwipe = null;
      bottomTouchSwipe = null;
      showFooter();
    }
  }

  function handleBottomSwipeEnd(event: PointerEvent): void {
    if (!bottomPointerSwipe || bottomPointerSwipe.id !== event.pointerId) return;
    const state = bottomPointerSwipe;
    bottomPointerSwipe = null;
    if (event.type === 'pointercancel' || state.aborted || hasOpenReaderPanel()) return;
    if (state.pointerType === 'mouse' || selectedText !== null) return;
    if (appearance.flow === 'scrolled') return;
    const deltaX = event.clientX - state.x;
    const deltaY = event.clientY - state.y;
    const action = resolveReaderSwipeAction(
      deltaX,
      deltaY,
      revealSwipeElapsed(state, event.timeStamp),
      currentReadingDirection(),
    );
    if (action) {
      if (state.pointerType === 'touch') handledBottomTouchViaPointer = true;
      void turn(action);
    }
  }

  function handleBottomTouchStart(event: TouchEvent): void {
    handledBottomTouchViaPointer = false;
    if (hasOpenReaderPanel() || event.touches.length !== 1) {
      bottomTouchSwipe = null;
      return;
    }
    const touch = event.touches[0]!;
    bottomTouchSwipe = createRevealSwipeState(
      typeof touch.identifier === 'number' ? touch.identifier : null,
      'touch',
      touch.clientX,
      touch.clientY,
      event.timeStamp,
    );
  }

  function handleBottomTouchMove(event: TouchEvent): void {
    if (!bottomTouchSwipe) return;
    if (event.touches.length !== 1) {
      bottomTouchSwipe.aborted = true;
      return;
    }
    const touch = event.touches[0]!;
    const deltaX = touch.clientX - bottomTouchSwipe.x;
    const deltaY = touch.clientY - bottomTouchSwipe.y;
    const travel = Math.hypot(deltaX, deltaY);
    if (travel > bottomTouchSwipe.maxTravel) bottomTouchSwipe.maxTravel = travel;
    if (deltaY < -24 && Math.abs(deltaY) > Math.abs(deltaX)) {
      bottomTouchSwipe = null;
      bottomPointerSwipe = null;
      showFooter();
    }
  }

  function handleBottomTouchEnd(event: TouchEvent): void {
    if (handledBottomTouchViaPointer) {
      handledBottomTouchViaPointer = false;
      bottomTouchSwipe = null;
      return;
    }
    const state = bottomTouchSwipe;
    if (!state) return;
    if ((event.touches?.length ?? 0) > 0) {
      state.aborted = true;
      return;
    }
    bottomTouchSwipe = null;
    if (
      event.type === 'touchcancel' ||
      state.aborted ||
      hasOpenReaderPanel() ||
      selectedText !== null ||
      appearance.flow === 'scrolled'
    ) {
      return;
    }
    const touch = event.changedTouches?.[0];
    if (!touch) return;
    const action = resolveReaderSwipeAction(
      touch.clientX - state.x,
      touch.clientY - state.y,
      revealSwipeElapsed(state, event.timeStamp),
      currentReadingDirection(),
    );
    if (action) void turn(action);
  }

  function handleTopSwipeStart(event: PointerEvent): void {
    if (hasOpenReaderPanel()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    suppressTopRevealClickUntil = 0;
    handledTopTouchViaPointer = false;
    topPointerSwipe = createRevealSwipeState(
      event.pointerId,
      event.pointerType ?? '',
      event.clientX,
      event.clientY,
      event.timeStamp,
    );
  }

  function handleTopSwipeMove(event: PointerEvent): void {
    if (!topPointerSwipe || topPointerSwipe.id !== event.pointerId) return;
    const travel = Math.hypot(event.clientX - topPointerSwipe.x, event.clientY - topPointerSwipe.y);
    if (travel > topPointerSwipe.maxTravel) topPointerSwipe.maxTravel = travel;
  }

  function handleTopSwipeEnd(event: PointerEvent): void {
    if (!topPointerSwipe || topPointerSwipe.id !== event.pointerId) return;
    const state = topPointerSwipe;
    topPointerSwipe = null;
    const deltaX = event.clientX - state.x;
    const deltaY = event.clientY - state.y;
    const maxTravel = Math.max(state.maxTravel, Math.hypot(deltaX, deltaY));
    if (event.type === 'pointercancel' || maxTravel > 10 || state.aborted) {
      suppressTopRevealClickUntil = Date.now() + 400;
    }
    if (event.type === 'pointercancel' || state.aborted || hasOpenReaderPanel()) return;
    if (state.pointerType === 'mouse' || selectedText !== null) return;
    if (appearance.flow === 'scrolled') return;
    const action = resolveReaderSwipeAction(
      deltaX,
      deltaY,
      revealSwipeElapsed(state, event.timeStamp),
      currentReadingDirection(),
      activeAxis,
    );
    if (action) {
      suppressTopRevealClickUntil = Date.now() + 400;
      if (state.pointerType === 'touch') handledTopTouchViaPointer = true;
      void turn(action);
    }
  }

  function handleTopTouchStart(event: TouchEvent): void {
    handledTopTouchViaPointer = false;
    suppressTopRevealClickUntil = 0;
    if (hasOpenReaderPanel() || event.touches.length !== 1) {
      topTouchSwipe = null;
      if ((event.touches?.length ?? 0) > 1) suppressTopRevealClickUntil = Date.now() + 400;
      return;
    }
    const touch = event.touches[0]!;
    topTouchSwipe = createRevealSwipeState(
      typeof touch.identifier === 'number' ? touch.identifier : null,
      'touch',
      touch.clientX,
      touch.clientY,
      event.timeStamp,
    );
  }

  function handleTopTouchMove(event: TouchEvent): void {
    if (!topTouchSwipe) return;
    if (event.touches.length !== 1) {
      topTouchSwipe.aborted = true;
      suppressTopRevealClickUntil = Date.now() + 400;
      return;
    }
    const touch = event.touches[0]!;
    const travel = Math.hypot(touch.clientX - topTouchSwipe.x, touch.clientY - topTouchSwipe.y);
    if (travel > topTouchSwipe.maxTravel) topTouchSwipe.maxTravel = travel;
  }

  function handleTopTouchEnd(event: TouchEvent): void {
    if (handledTopTouchViaPointer) {
      handledTopTouchViaPointer = false;
      topTouchSwipe = null;
      return;
    }
    const state = topTouchSwipe;
    if (!state) return;
    if ((event.touches?.length ?? 0) > 0) {
      state.aborted = true;
      suppressTopRevealClickUntil = Date.now() + 400;
      return;
    }
    topTouchSwipe = null;
    const touch = event.changedTouches?.[0];
    const deltaX = touch ? touch.clientX - state.x : 0;
    const deltaY = touch ? touch.clientY - state.y : 0;
    const maxTravel = Math.max(state.maxTravel, Math.hypot(deltaX, deltaY));
    if (event.type === 'touchcancel' || maxTravel > 10 || state.aborted) {
      suppressTopRevealClickUntil = Date.now() + 400;
    }
    if (
      !touch ||
      event.type === 'touchcancel' ||
      state.aborted ||
      hasOpenReaderPanel() ||
      selectedText !== null ||
      appearance.flow === 'scrolled'
    ) {
      return;
    }
    const action = resolveReaderSwipeAction(
      deltaX,
      deltaY,
      revealSwipeElapsed(state, event.timeStamp),
      currentReadingDirection(),
      activeAxis,
    );
    if (action) {
      suppressTopRevealClickUntil = Date.now() + 400;
      void turn(action);
    }
  }

  function handleTopRevealClick(event: MouseEvent): void {
    if (Date.now() < suppressTopRevealClickUntil) {
      suppressTopRevealClickUntil = 0;
      return;
    }
    if (hasOpenReaderPanel()) return;
    showControls(
      event.detail === 0 &&
        (event.isTrusted ||
          document.activeElement === topRevealButton ||
          Boolean(viewport?.contains(document.activeElement))),
    );
  }
</script>

<main
  bind:this={readerShell}
  class="reader-shell"
  tabindex="-1"
  data-view-focus
  use:focusViewEntry
  data-reader-shell-tap="managed"
  data-mode={resolvedReadingMode}
  data-flow={appearance.flow}
  data-direction={activeDirection}
  data-axis={activeAxis}
  data-search-docked={searchMatchBarVisible ? 'true' : undefined}
  data-dimmed={appearance.dimming > 0 ? 'true' : undefined}
  style:color-scheme={readingColorScheme(resolvedReadingMode)}
  style:--reader-dimming-brightness={appearance.dimming > 0
    ? String(Number((1 - appearance.dimming).toFixed(3)))
    : undefined}
  style:--reader-font-size={`${readerFontSize}px`}
  style:--reader-margin={`${appearance.margin}px`}
  aria-describedby={hasOpenReaderPanel() ? undefined : 'reader-keyboard-help'}
>
  <h1 class="sr-only" inert={hasOpenReaderPanel()}>{title}</h1>
  <div bind:this={readerStage} class="reader-stage">
    <div class="reader-viewport" bind:this={viewport} inert={hasOpenReaderPanel()}></div>

    {#if appearance.dimming > 0}
      <div
        class="reader-dimming-overlay pointer-events-none"
        data-reader-dimming-overlay
        aria-hidden="true"
        style:background-color={`rgba(0, 0, 0, ${appearance.dimming})`}
      ></div>
    {/if}

    <p class="sr-only" role="status" inert={hasOpenReaderPanel()}>{selectionMessage}</p>
    <p class="sr-only" aria-live="polite" aria-atomic="true" inert={hasOpenReaderPanel()}>
      {#if location}
        {t('reader.liveLocation', {
          section: activeSectionLabel,
          page: location.pageIndex + 1,
          total: location.pageCount,
          progress: currentProgressLabel(),
        })}
      {/if}
    </p>

    <p id="reader-keyboard-help" class="sr-only" inert={hasOpenReaderPanel()}>
      {keyboardHelpText}
    </p>

    <nav
      class="tap-zones"
      data-tap-zones={appearance.tapZones}
      aria-label={t('reader.pageNavigationAriaLabel')}
      inert={hasOpenReaderPanel()}
    >
      {#if appearance.tapZones === 'disabled'}
        <button
          type="button"
          aria-label={controlsVisible ? t('reader.hideControls') : t('reader.showControls')}
          aria-keyshortcuts="Escape"
          onclick={() => (controlsVisible ? hideControls() : showControls())}
        ></button>
      {:else}
        <button
          type="button"
          aria-label={firstTapZoneAction === 'next'
            ? t('reader.nextPage')
            : t('reader.previousPage')}
          aria-keyshortcuts={firstTapZoneAction === 'next'
            ? nextPageShortcuts
            : previousPageShortcuts}
          onclick={() => turn(firstTapZoneAction)}
        ></button>
        <button
          type="button"
          aria-label={controlsVisible ? t('reader.hideControls') : t('reader.showControls')}
          aria-keyshortcuts="Escape"
          onclick={() => (controlsVisible ? hideControls() : showControls())}
        ></button>
        <button
          type="button"
          aria-label={lastTapZoneAction === 'next'
            ? t('reader.nextPage')
            : t('reader.previousPage')}
          aria-keyshortcuts={lastTapZoneAction === 'next'
            ? nextPageShortcuts
            : previousPageShortcuts}
          onclick={() => turn(lastTapZoneAction)}
        ></button>
      {/if}
    </nav>

    {#if appearance.progressBar}
      <div
        class="reader-progress"
        dir={activeDirection}
        role="progressbar"
        inert={hasOpenReaderPanel()}
        aria-label={t('reader.bookProgressAriaLabel')}
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={Math.round((location?.percentage ?? 0) * 100)}
        aria-valuetext={t('library.percentComplete', {
          percent: Math.round((location?.percentage ?? 0) * 100),
        })}
      >
        <div class="reader-progress-track">
          <div
            class="reader-progress-fill"
            style:width={`${Math.round((location?.percentage ?? 0) * 100)}%`}
          ></div>
        </div>
      </div>
    {/if}

    {#if !controlsVisible}
      <button
        type="button"
        class="reader-top-reveal"
        bind:this={topRevealButton}
        inert={hasOpenReaderPanel()}
        aria-label={t('reader.showControls')}
        onmousedown={(event) => event.preventDefault()}
        onpointerdown={handleTopSwipeStart}
        onpointermove={handleTopSwipeMove}
        onpointerup={handleTopSwipeEnd}
        onpointercancel={handleTopSwipeEnd}
        ontouchstart={handleTopTouchStart}
        ontouchmove={handleTopTouchMove}
        ontouchend={handleTopTouchEnd}
        ontouchcancel={handleTopTouchEnd}
        onclick={handleTopRevealClick}
      ></button>
    {/if}

    {#if appearance.readingShortcuts}
      <button
        bind:this={cornerBookmarkButton}
        type="button"
        class="reader-bookmark-corner"
        class:controls-open={controlsVisible}
        class:is-bookmarked={pageBookmarked}
        data-pressed-indicator
        data-bookmarked={pageBookmarked ? 'true' : undefined}
        inert={hasOpenReaderPanel()}
        disabled={!location}
        aria-pressed={pageBookmarked}
        aria-label={t('reader.bookmarks.addCurrent')}
        title={pageBookmarked
          ? t('reader.bookmarks.removeCurrent')
          : t('reader.bookmarks.addCurrent')}
        onclick={toggleCurrentBookmark}
      >
        {#if pageBookmarked}
          <svg class="reader-bookmark-corner-icon" aria-hidden="true" viewBox="0 0 24 24">
            <path
              fill="currentColor"
              fill-rule="evenodd"
              clip-rule="evenodd"
              d="M6 3h12a1 1 0 0 1 1 1v17l-7-3.5L5 21V4a1 1 0 0 1 1-1Zm4.5 10.8L7.7 11l1.4-1.4 1.4 1.4 3.8-3.8 1.4 1.4-5.2 5.2Z"
            />
          </svg>
        {:else}
          <svg class="reader-bookmark-corner-icon" aria-hidden="true" viewBox="0 0 24 24">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="1.75"
              stroke-linejoin="round"
              d="M6 3.75h12c.41 0 .75.34.75.75v15.65L12 16.75l-6.75 3.4V4.5c0-.41.34-.75.75-.75Z"
            />
          </svg>
        {/if}
      </button>
    {/if}

    {#if controlsVisible}
      <div
        class="reader-overlay"
        class:reader-overlay-modal={hasOpenReaderPanel()}
        data-controls
        inert={hasTopLevelAlert()}
        transition:motionFade={{ duration: 120 }}
        onoutroend={syncInteractiveReaderFocus}
      >
        <header
          bind:this={readerToolbar}
          class="reader-bar reader-top"
          inert={hasOpenReaderPanel()}
          transition:motionFly={{ y: -8, duration: 140 }}
        >
          <div class="reader-toolbar">
            <div class="reader-toolbar-actions">
              <button
                class="btn preset-tonal-surface min-h-12"
                type="button"
                onclick={requestBack}
                aria-label={t('reader.toolbar.backAriaLabel')}
                title={t('reader.toolbar.backAriaLabel')}
              >
                <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z"
                  />
                </svg>
                <span class="reader-toolbar-label">{t('common.back')}</span>
              </button>
              <button
                class="btn preset-tonal-surface min-h-12"
                type="button"
                onclick={() => (tocVisible ? closeToc() : openToc())}
                aria-label={t('reader.toolbar.contents')}
                aria-expanded={tocVisible}
                aria-controls="reader-contents"
                title={t('reader.toolbar.contents')}
              >
                <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                  <path fill="currentColor" d="M4 6h16v2H4V6Zm0 5h16v2H4v-2Zm0 5h16v2H4v-2Z" />
                </svg>
                <span class="reader-toolbar-label">{t('reader.toolbar.contents')}</span>
              </button>
              <button
                class="btn preset-tonal-surface min-h-12"
                type="button"
                onclick={() => (settingsVisible ? closeSettings() : openSettings())}
                aria-label={t('reader.toolbar.textAriaLabel')}
                aria-expanded={settingsVisible}
                aria-controls="reader-appearance"
                title={t('reader.toolbar.textTitle')}
              >
                <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                  <path fill="currentColor" d="M5 4h14v2h-6v14h-2V6H5V4Z" />
                </svg>
                <span class="reader-toolbar-label">{t('reader.toolbar.text')}</span>
              </button>
              <button
                class:active-mode={pageBookmarked}
                class:reader-toolbar-marks-active={pageBookmarked}
                class="btn preset-tonal-surface min-h-12"
                type="button"
                data-bookmarked={pageBookmarked ? 'true' : undefined}
                onclick={() => (bookmarksVisible ? closeBookmarks() : openBookmarks())}
                aria-label={pageBookmarked
                  ? t('reader.toolbar.marksActiveAriaLabel')
                  : t('reader.toolbar.marksAriaLabel')}
                aria-expanded={bookmarksVisible}
                aria-controls="reader-bookmarks"
                title={pageBookmarked
                  ? t('reader.toolbar.marksActiveAriaLabel')
                  : t('reader.toolbar.marksTitle')}
              >
                {#if pageBookmarked}
                  <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                    <path
                      fill="currentColor"
                      d="m12 3 2.78 5.63 6.22.9-4.5 4.38 1.06 6.2L12 17.18l-5.56 2.93 1.06-6.2L3 9.53l6.22-.9L12 3Z"
                    />
                  </svg>
                {:else}
                  <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                    <path
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.75"
                      stroke-linejoin="round"
                      d="m12 3.5 2.55 5.17 5.7.83-4.12 4.02.97 5.68L12 16.52 6.9 19.2l.97-5.68L3.75 9.5l5.7-.83L12 3.5Z"
                    />
                  </svg>
                {/if}
                <span class="reader-toolbar-label">{t('reader.toolbar.marks')}</span>
              </button>
              <button
                class="btn preset-tonal-surface min-h-12"
                type="button"
                onclick={() => (annotationsVisible ? closeAnnotations() : openAnnotations())}
                aria-label={t('reader.toolbar.notesAriaLabel')}
                aria-expanded={annotationsVisible}
                aria-controls="reader-annotations"
                title={t('reader.toolbar.notesTitle')}
              >
                <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="m4 17.25 9.67-9.67 2.75 2.75L6.75 20H4v-2.75ZM17.12 6.13l.75-.75a1.5 1.5 0 0 1 2.12 0l.63.63a1.5 1.5 0 0 1 0 2.12l-.75.75-2.75-2.75Z"
                  />
                </svg>
                <span class="reader-toolbar-label">{t('reader.toolbar.notes')}</span>
              </button>
              <button
                class="btn preset-tonal-surface min-h-12"
                type="button"
                onclick={() => (searchVisible ? closeSearch() : openSearch())}
                aria-label={t('reader.toolbar.searchTitle')}
                aria-expanded={searchVisible}
                aria-controls="reader-search"
                title={t('reader.toolbar.searchTitle')}
              >
                <svg class="reader-toolbar-icon" aria-hidden="true" viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="m15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5ZM9.5 14A4.5 4.5 0 1 1 9.5 5a4.5 4.5 0 0 1 0 9Z"
                  />
                </svg>
                <span class="reader-toolbar-label">{t('reader.toolbar.search')}</span>
              </button>
              <button
                class="btn preset-tonal-surface min-h-12"
                type="button"
                data-reader-focus="sync-latest"
                onclick={() => syncLatestLocation()}
                aria-label={syncProgress
                  ? t('reader.toolbar.syncTitle')
                  : t('reader.toolbar.syncLocalOnlyTitle')}
                title={syncProgress
                  ? t('reader.toolbar.syncTitle')
                  : t('reader.toolbar.syncLocalOnlyTitle')}
                disabled={syncingLatest || !onSyncLatest || !syncProgress}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  class:animate-spin={syncingLatest}
                  class="reader-toolbar-icon reader-toolbar-icon-always"
                >
                  <path
                    fill="currentColor"
                    d="M17.7 6.3A8 8 0 0 0 4.3 10H2l3.5 3.5L9 10H6.4a5.8 5.8 0 0 1 9.8-2.2l1.5-1.5ZM18.5 10.5 15 14h2.6a5.8 5.8 0 0 1-9.8 2.2l-1.5 1.5A8 8 0 0 0 19.7 14H22l-3.5-3.5Z"
                  />
                </svg>
                <span class="reader-toolbar-label">{t('reader.toolbar.sync')}</span>
              </button>
            </div>
            <p class="reader-toolbar-title rounded-md preset-filled-surface-50-950 px-3 py-1.5">
              {title}
            </p>
          </div>
        </header>

        {#snippet progressScrubber(ariaLabel: string, closePanels: boolean, inputId?: string)}
          <input
            id={inputId}
            class="range reader-scrubber-range"
            dir={activeDirection}
            type="range"
            min="0"
            max="100"
            step="1"
            value={displayedProgressPercent()}
            aria-label={ariaLabel}
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={displayedProgressPercent()}
            aria-valuetext={t('library.percentComplete', {
              percent: displayedProgressPercent(),
            })}
            disabled={!location}
            onpointerdown={(event) => {
              scrubbingPointerActive = true;
              scrubbingPointerMoved = false;
              scrubPointerStartPercent = Number(event.currentTarget.value);
              pendingPointerReleasePercent = null;
              lastInputCommittedPercent = null;
              if (!closePanels) pauseChromeHide();
            }}
            onpointerup={(event) => {
              if (!scrubbingPointerActive) return;
              const nextPercent = Number(event.currentTarget.value);
              const hadPointerInput =
                scrubbingPointerMoved ||
                (scrubPointerStartPercent !== null && nextPercent !== scrubPointerStartPercent);
              scrubbingPointerActive = false;
              scrubbingPointerMoved = false;
              scrubPointerStartPercent = null;
              if (hadPointerInput) {
                scrubPreviewPercent = null;
                pendingPointerReleasePercent = nextPercent;
                lastInputCommittedPercent = nextPercent;
                if (!closePanels) resumeChromeHide();
                void jumpToBookPercentage(nextPercent, closePanels);
              } else if (!closePanels) {
                resumeChromeHide();
              }
            }}
            onpointercancel={() => {
              scrubbingPointerActive = false;
              scrubbingPointerMoved = false;
              scrubPointerStartPercent = null;
              pendingPointerReleasePercent = null;
              scrubPreviewPercent = null;
              if (!closePanels) resumeChromeHide();
            }}
            onblur={() => {
              if (!scrubbingPointerActive) {
                scrubPreviewPercent = null;
              }
            }}
            onkeydown={(event) => {
              pendingPointerReleasePercent = null;
              if (
                closePanels &&
                event.key === 'Enter' &&
                !event.defaultPrevented &&
                !event.isComposing &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey
              ) {
                event.preventDefault();
                percentJumpDraft = event.currentTarget.value;
                void submitPercentageJump();
              }
            }}
            oninput={(event) => {
              const nextPercent = Number(event.currentTarget.value);
              if (!scrubbingPointerActive && pendingPointerReleasePercent === nextPercent) {
                return;
              }
              pendingPointerReleasePercent = null;
              scrubPreviewPercent = nextPercent;
              percentJumpDraft = String(nextPercent);
              if (scrubbingPointerActive) {
                scrubbingPointerMoved = true;
              } else {
                lastInputCommittedPercent = nextPercent;
                void jumpToBookPercentage(nextPercent, false);
              }
            }}
            onchange={(event) => {
              const nextPercent = Number(event.currentTarget.value);
              if (!scrubbingPointerActive && pendingPointerReleasePercent === nextPercent) {
                pendingPointerReleasePercent = null;
                scrubPreviewPercent = null;
                lastInputCommittedPercent = null;
                return;
              }
              pendingPointerReleasePercent = null;
              const pointerCommit =
                scrubbingPointerActive &&
                (scrubbingPointerMoved ||
                  (scrubPointerStartPercent !== null && nextPercent !== scrubPointerStartPercent));
              const shouldCommit =
                pointerCommit ||
                (!scrubbingPointerActive && lastInputCommittedPercent !== nextPercent);
              scrubbingPointerActive = false;
              scrubbingPointerMoved = false;
              scrubPointerStartPercent = null;
              lastInputCommittedPercent = null;
              if (pointerCommit || !hasFocusedProgressScrubber()) {
                scrubPreviewPercent = null;
              } else if (shouldCommit) {
                scrubPreviewPercent = nextPercent;
                percentJumpDraft = String(nextPercent);
              }
              if (shouldCommit) {
                void jumpToBookPercentage(nextPercent, pointerCommit ? closePanels : false);
              }
            }}
          />
        {/snippet}

        <footer
          class="reader-bar reader-bottom reader-controls-bottom"
          inert={hasOpenReaderPanel()}
          transition:motionFly={{ y: 8, duration: 140 }}
        >
          <div class="reader-scrubber-panel">
            <div class="reader-scrubber-meta">
              <span
                class="reader-scrubber-chapter min-w-0 flex-1 truncate text-xs font-medium"
                dir="auto"
              >
                {activeSectionLabel}
              </span>
              <button
                class="btn btn-sm preset-tonal-surface min-h-11 min-w-11 shrink-0 px-3 text-xs tabular-nums"
                type="button"
                onclick={() => (jumpVisible ? closeJump() : openJump())}
                aria-label={location
                  ? t('reader.jump.openWithLocationAriaLabel', {
                      page: location.pageIndex + 1,
                      total: location.pageCount,
                      percent: displayedProgressPercent(),
                    })
                  : t('reader.jump.title')}
                aria-expanded={jumpVisible}
                aria-controls="reader-jump"
                disabled={!location}
              >
                <span dir="ltr">
                  {#if location}
                    {t('reader.pageOfProgress', {
                      page: location.pageIndex + 1,
                      total: location.pageCount,
                      progress: `${displayedProgressPercent()}%`,
                    })}
                  {:else}
                    {displayedProgressPercent()}%
                  {/if}
                </span>
              </button>
            </div>
            {@render progressScrubber(t('reader.scrubBookProgressAriaLabel'), false)}
          </div>
        </footer>

        {#snippet jumpPromptControls(idPrefix: string)}
          <div class="mt-3 grid gap-3">
            {#if location}
              {@const summary = t('reader.jump.locationSummary', {
                section: activeSectionLabel,
                page: location.pageIndex + 1,
                total: location.pageCount,
                percent: displayedProgressPercent(),
              })}
              {@const parts = splitBdiToken(summary, activeSectionLabel)}
              <p class="reader-jump-location text-xs tabular-nums">
                <span dir="ltr">
                  {#if parts}
                    {parts.prefix}<bdi>{parts.token}</bdi>{parts.suffix}
                  {:else}
                    {summary}
                  {/if}
                </span>
              </p>
            {/if}
            <label class="label">
              <span class="reader-jump-progress-header label-text text-sm">
                <span dir="ltr">
                  {t('reader.jump.bookProgressLabel')}
                  <span class="tabular-nums">{displayedProgressPercent()}%</span>
                </span>
              </span>
              {@render progressScrubber(
                t('reader.jump.bookProgressAriaLabel'),
                true,
                `${idPrefix}-scrub`,
              )}
            </label>
            <form
              class="grid gap-1.5"
              onsubmit={(event) => {
                event.preventDefault();
                void submitPageJump();
              }}
            >
              <label class="label-text text-sm" for={`${idPrefix}-page-input`}>
                {t('reader.jump.chapterPageLabel', {
                  max: Math.max(1, location?.pageCount ?? 1),
                })}
              </label>
              <div class="responsive-input-row">
                <input
                  id={`${idPrefix}-page-input`}
                  class="input min-h-11 min-w-11 flex-1 tabular-nums"
                  type="number"
                  min="1"
                  max={Math.max(1, location?.pageCount ?? 1)}
                  step="1"
                  inputmode="numeric"
                  bind:value={pageJumpDraft}
                  disabled={!location}
                />
                <button
                  class="btn btn-multiline preset-tonal-surface active-mode min-h-11 min-w-11 shrink-0"
                  type="submit"
                  disabled={!location}
                >
                  {t('reader.jump.goToPage')}
                </button>
              </div>
            </form>
            <form
              class="grid gap-1.5"
              onsubmit={(event) => {
                event.preventDefault();
                void submitPercentageJump();
              }}
            >
              <label class="label-text text-sm" for={`${idPrefix}-percent-input`}>
                {t('reader.jump.bookPercentLabel')}
              </label>
              <div class="responsive-input-row">
                <input
                  id={`${idPrefix}-percent-input`}
                  class="input min-h-11 min-w-11 flex-1 tabular-nums"
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  inputmode="numeric"
                  bind:value={percentJumpDraft}
                  disabled={!location}
                />
                <button
                  class="btn btn-multiline preset-tonal-surface preset-outlined-surface-300-700 min-h-11 min-w-11 shrink-0"
                  type="submit"
                  disabled={!location}
                >
                  {t('reader.jump.goToPercent')}
                </button>
              </div>
            </form>
            {#if jumpError}
              <p
                class="break-words rounded-md preset-tonal-surface preset-outlined-surface-300-700 px-3 py-2 text-sm font-medium"
                role="alert"
              >
                {jumpError}
              </p>
            {/if}
          </div>
        {/snippet}

        {#snippet readerPanelHeader(
          titleId: string,
          heading: string,
          closeLabel: string,
          onClose: () => void,
        )}
          <div class="flex items-start justify-between gap-3">
            <h2
              id={titleId}
              class="min-w-0 flex-1 [overflow-wrap:anywhere] font-serif text-xl leading-snug"
            >
              {heading}
            </h2>
            <button
              class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 p-0"
              type="button"
              onclick={onClose}
              aria-label={closeLabel}
              title={t('common.close')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                <path
                  fill="currentColor"
                  d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
                />
              </svg>
            </button>
          </div>
        {/snippet}

        {#if settingsVisible}
          <DialogShell
            id="reader-appearance"
            variant="reader-sheet"
            bind:dialogElement={settingsPanel}
            labelledBy="reader-appearance-title"
            onClose={closeSettings}
            onOutroEnd={syncInteractiveReaderFocus}
          >
            {#snippet header()}
              {@render readerPanelHeader(
                'reader-appearance-title',
                t('reader.appearance.title'),
                t('reader.appearance.closeAriaLabel'),
                closeSettings,
              )}
            {/snippet}
            <div
              class="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,6rem),1fr))] gap-2"
              role="group"
              aria-label={t('reader.appearance.colorModeAriaLabel')}
            >
              {#each READING_MODES as mode (mode)}
                <button
                  class:active-mode={appearance.mode === mode}
                  class="btn btn-multiline capitalize {appearance.mode === mode
                    ? 'preset-filled-primary-700-300'
                    : 'preset-tonal-surface preset-outlined-surface-300-700'}"
                  type="button"
                  aria-pressed={appearance.mode === mode}
                  onclick={() => updateAppearance({ mode })}
                >
                  {readingModeLabel(mode)}
                </button>
              {/each}
            </div>
            <div class="mt-4 space-y-2 border-b border-[var(--control-border)] pb-4">
              <div class="flex items-center justify-between gap-2">
                <label class="label-text" for="reader-dimming-slider">
                  {t('reader.appearance.screenDimming')}:
                  <span class="tabular-nums" aria-hidden="true">
                    {t('reader.appearance.percent', { value: dimmingPercent })}
                  </span>
                </label>
                <button
                  class="btn preset-tonal-surface min-h-11 shrink-0 px-3"
                  type="button"
                  disabled={appearance.dimming === 0}
                  aria-label={t('reader.appearance.resetDimmingAriaLabel')}
                  onclick={() => updateAppearance({ dimming: 0 })}
                >
                  {t('reader.appearance.resetDimming')}
                </button>
              </div>
              <input
                id="reader-dimming-slider"
                class="range"
                type="range"
                aria-label={t('reader.appearance.screenDimming')}
                aria-valuetext={t('reader.appearance.percent', { value: dimmingPercent })}
                min="0"
                max={Math.round(MAX_SCREEN_DIMMING * 100)}
                step="5"
                value={dimmingPercent}
                oninput={(event) =>
                  updateAppearance({ dimming: Number(event.currentTarget.value) / 100 }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ dimming: Number(event.currentTarget.value) / 100 })}
              />
              <p class="text-xs opacity-75">{t('reader.appearance.screenDimmingHint')}</p>
            </div>
            <label class="label mt-4">
              <span class="label-text">{t('reader.appearance.font')}</span>
              <select
                class="select"
                value={appearance.fontFamily}
                onchange={(event) =>
                  updateAppearance({
                    fontFamily: event.currentTarget.value as Appearance['fontFamily'],
                  })}
              >
                <option value="book">{t('reader.appearance.fontBook')}</option>
                <option value="sans">{t('reader.appearance.fontSans')}</option>
                <option value="accessible">{t('reader.appearance.fontAccessible')}</option>
                <option value="dyslexic">{t('reader.appearance.fontDyslexic')}</option>
                <option value="publisher">{t('reader.appearance.fontPublisher')}</option>
              </select>
            </label>
            <label class="label mt-5">
              <span class="label-text">
                {t('reader.appearance.textSize')}:
                <span aria-hidden="true">
                  {t('reader.appearance.pixels', { value: readerFontSize })}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.textSize')}
                aria-valuetext={t('reader.appearance.pixels', { value: readerFontSize })}
                min="14"
                max="34"
                value={readerFontSize}
                oninput={(event) =>
                  updateAppearance({ fontSize: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ fontSize: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.lineHeight')}:
                <span aria-hidden="true">{decimalFormatter.format(appearance.lineHeight)}</span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.lineHeight')}
                aria-valuetext={decimalFormatter.format(appearance.lineHeight)}
                min="1.2"
                max="2"
                step="0.1"
                value={appearance.lineHeight}
                oninput={(event) =>
                  updateAppearance({ lineHeight: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ lineHeight: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.pageMargins')}:
                <span aria-hidden="true">
                  {t('reader.appearance.pixels', { value: appearance.margin })}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.pageMargins')}
                aria-valuetext={t('reader.appearance.pixels', { value: appearance.margin })}
                min={MIN_PAGE_MARGIN}
                max={MAX_PAGE_MARGIN}
                value={appearance.margin}
                oninput={(event) =>
                  updateAppearance({ margin: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ margin: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.bottomMargin')}:
                <span aria-hidden="true">
                  {t('reader.appearance.pixels', { value: appearance.bottomMargin })}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.bottomMargin')}
                aria-valuetext={t('reader.appearance.pixels', { value: appearance.bottomMargin })}
                min="0"
                max="64"
                step="2"
                value={appearance.bottomMargin}
                oninput={(event) =>
                  updateAppearance({ bottomMargin: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ bottomMargin: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.paragraphSpacing')}:
                <span aria-hidden="true">
                  {decimalFormatter.format(appearance.paragraphSpacing)}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.paragraphSpacing')}
                aria-valuetext={t('reader.appearance.em', {
                  value: decimalFormatter.format(appearance.paragraphSpacing),
                })}
                min="0"
                max="2"
                step="0.1"
                value={appearance.paragraphSpacing}
                oninput={(event) =>
                  updateAppearance({ paragraphSpacing: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ paragraphSpacing: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.textIndent')}:
                <span aria-hidden="true">
                  {decimalFormatter.format(appearance.textIndent)}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.textIndent')}
                aria-valuetext={t('reader.appearance.em', {
                  value: decimalFormatter.format(appearance.textIndent),
                })}
                min="0"
                max="2"
                step="0.1"
                value={appearance.textIndent}
                oninput={(event) =>
                  updateAppearance({ textIndent: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ textIndent: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.letterSpacing')}:
                <span aria-hidden="true">
                  {spacingFormatter.format(appearance.letterSpacing)}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.letterSpacing')}
                aria-valuetext={t('reader.appearance.em', {
                  value: spacingFormatter.format(appearance.letterSpacing),
                })}
                min="0"
                max="0.2"
                step="0.01"
                value={appearance.letterSpacing}
                oninput={(event) =>
                  updateAppearance({ letterSpacing: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ letterSpacing: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">
                {t('reader.appearance.wordSpacing')}:
                <span aria-hidden="true">
                  {spacingFormatter.format(appearance.wordSpacing)}
                </span>
              </span>
              <input
                class="range"
                type="range"
                aria-label={t('reader.appearance.wordSpacing')}
                aria-valuetext={t('reader.appearance.em', {
                  value: spacingFormatter.format(appearance.wordSpacing),
                })}
                min="0"
                max="0.25"
                step="0.01"
                value={appearance.wordSpacing}
                oninput={(event) =>
                  updateAppearance({ wordSpacing: Number(event.currentTarget.value) }, true)}
                onchange={(event) =>
                  commitSliderAppearance({ wordSpacing: Number(event.currentTarget.value) })}
              />
            </label>
            <label class="label mt-4">
              <span class="label-text">{t('reader.appearance.alignment')}</span>
              <select
                class="select"
                value={appearance.alignment}
                onchange={(event) =>
                  updateAppearance({
                    alignment: event.currentTarget.value as Appearance['alignment'],
                  })}
              >
                <option value="start">{t('reader.appearance.alignmentNatural')}</option>
                <option value="justify">{t('reader.appearance.alignmentJustified')}</option>
              </select>
            </label>
            <label class="label mt-4">
              <span class="label-text">{t('reader.appearance.readingMode')}</span>
              <select
                class="select"
                value={appearance.flow}
                onchange={(event) =>
                  updateAppearance({
                    flow: event.currentTarget.value as Appearance['flow'],
                  })}
              >
                <option value="paginated">{t('reader.appearance.readingModePaginated')}</option>
                <option value="scrolled">{t('reader.appearance.readingModeScrolled')}</option>
              </select>
            </label>
            {#if appearance.flow === 'paginated'}
              <label class="label mt-4">
                <span class="label-text">{t('reader.appearance.columns')}</span>
                <select
                  class="select"
                  value={appearance.columns}
                  onchange={(event) =>
                    updateAppearance({
                      columns: event.currentTarget.value as Appearance['columns'],
                    })}
                >
                  <option value="auto">{t('reader.appearance.columnsAuto')}</option>
                  <option value="single">{t('reader.appearance.columnsSingle')}</option>
                  <option value="two">{t('reader.appearance.columnsTwo')}</option>
                </select>
              </label>
              <label class="label mt-4">
                <span class="label-text">{t('reader.appearance.tapZones')}</span>
                <select
                  class="select"
                  value={appearance.tapZones}
                  onchange={(event) =>
                    updateAppearance({
                      tapZones: event.currentTarget.value as Appearance['tapZones'],
                    })}
                >
                  <option value="right-handed">
                    {t('reader.appearance.tapZonesRightHanded')}
                  </option>
                  <option value="left-handed">
                    {t('reader.appearance.tapZonesLeftHanded')}
                  </option>
                  <option value="top-bottom">
                    {t('reader.appearance.tapZonesTopBottom')}
                  </option>
                  <option value="left-right">
                    {t('reader.appearance.tapZonesLeftRight')}
                  </option>
                  <option value="disabled">
                    {t('reader.appearance.tapZonesDisabled')}
                  </option>
                </select>
              </label>
              <div
                class="tap-zones-preview mt-3"
                dir="ltr"
                role="img"
                data-tap-zones-preview={appearance.tapZones}
                aria-label={tapZonesPreviewAriaLabel}
              >
                {#if appearance.tapZones === 'disabled'}
                  <div class="tap-zones-preview-disabled">
                    <span class="tap-zones-preview-label">
                      {t('reader.tapZones.menu')}
                    </span>
                    <span class="tap-zones-preview-hint">
                      {t('reader.tapZones.swipeHint')}
                    </span>
                  </div>
                {:else if appearance.tapZones === 'top-bottom'}
                  <div class="tap-zones-preview-vertical">
                    <div class="tap-zones-preview-band is-previous">
                      <span class="tap-zones-preview-label">
                        {t('reader.search.previousMatch')}
                      </span>
                    </div>
                    <div class="tap-zones-preview-band is-menu">
                      <span class="tap-zones-preview-label">
                        {t('reader.tapZones.menu')}
                      </span>
                    </div>
                    <div class="tap-zones-preview-band is-next">
                      <span class="tap-zones-preview-label">
                        {t('reader.search.nextMatch')}
                      </span>
                    </div>
                  </div>
                {:else if appearance.tapZones === 'left-right'}
                  <div class="tap-zones-preview-columns">
                    <div
                      class="tap-zones-preview-band"
                      class:is-previous={firstTapZoneAction === 'previous'}
                      class:is-next={firstTapZoneAction === 'next'}
                    >
                      <span class="tap-zones-preview-label">
                        {firstTapZoneAction === 'next'
                          ? t('reader.search.nextMatch')
                          : t('reader.search.previousMatch')}
                      </span>
                    </div>
                    <div class="tap-zones-preview-band is-menu">
                      <span class="tap-zones-preview-label">
                        {t('reader.tapZones.menu')}
                      </span>
                    </div>
                    <div
                      class="tap-zones-preview-band"
                      class:is-previous={lastTapZoneAction === 'previous'}
                      class:is-next={lastTapZoneAction === 'next'}
                    >
                      <span class="tap-zones-preview-label">
                        {lastTapZoneAction === 'next'
                          ? t('reader.search.nextMatch')
                          : t('reader.search.previousMatch')}
                      </span>
                    </div>
                  </div>
                {:else}
                  <div class="tap-zones-preview-horizontal" class:is-mirrored={tapZonesMirrored}>
                    <div class="tap-zones-preview-prev-strip">
                      <span class="tap-zones-preview-label">
                        {t('reader.search.previousMatch')}
                      </span>
                    </div>
                    <div class="tap-zones-preview-next-region">
                      <div class="tap-zones-preview-menu-cutout">
                        <span class="tap-zones-preview-label">
                          {t('reader.tapZones.menu')}
                        </span>
                      </div>
                      <span class="tap-zones-preview-label tap-zones-preview-next-label">
                        {t('reader.search.nextMatch')}
                      </span>
                    </div>
                  </div>
                {/if}
              </div>
            {/if}
            <label class="mt-4 flex min-h-12 items-center gap-3">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                checked={appearance.publisherStyles}
                onchange={(event) =>
                  updateAppearance({ publisherStyles: event.currentTarget.checked })}
              />
              {t('reader.appearance.publisherStyles')}
            </label>
            <label class="mt-4 flex min-h-12 items-center gap-3">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                checked={appearance.hyphenation}
                onchange={(event) => updateAppearance({ hyphenation: event.currentTarget.checked })}
              />
              {t('reader.appearance.hyphenation')}
            </label>
            <label class="mt-4 flex min-h-12 items-center gap-3">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                checked={appearance.progressBar}
                onchange={(event) => updateAppearance({ progressBar: event.currentTarget.checked })}
              />
              {t('reader.appearance.progressBar')}
            </label>
            {#if appearance.flow === 'paginated'}
              <label class="mt-4 flex min-h-12 items-center gap-3">
                <input
                  class="checkbox shrink-0"
                  type="checkbox"
                  checked={appearance.pageAnimation}
                  onchange={(event) =>
                    updateAppearance({ pageAnimation: event.currentTarget.checked })}
                />
                {t('reader.appearance.pageAnimation')}
              </label>
            {/if}
            <label class="mt-4 flex min-h-12 items-center gap-3">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                checked={appearance.readingShortcuts}
                onchange={(event) =>
                  updateAppearance({ readingShortcuts: event.currentTarget.checked })}
              />
              {t('reader.appearance.readingShortcuts')}
            </label>
            <label class="mt-4 flex min-h-12 items-center gap-3">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                checked={appearance.showClock}
                onchange={(event) => updateAppearance({ showClock: event.currentTarget.checked })}
              />
              {t('reader.appearance.showClock')}
            </label>
            <label class="label mt-4">
              <span class="label-text">{t('reader.appearance.footerStyle')}</span>
              <select
                class="select"
                value={appearance.footerStyle}
                onchange={(event) =>
                  updateAppearance({
                    footerStyle: event.currentTarget.value as Appearance['footerStyle'],
                  })}
              >
                <option value="bar">{t('reader.appearance.footerStyleBar')}</option>
                <option value="subtle">{t('reader.appearance.footerStyleSubtle')}</option>
              </select>
            </label>
            {#if appearance.footerStyle === 'subtle'}
              <label class="label mt-4">
                <span class="label-text">{t('reader.appearance.footerVisibility')}</span>
                <select
                  class="select"
                  value={appearance.footerVisibility}
                  onchange={(event) =>
                    updateAppearance({
                      footerVisibility: event.currentTarget.value as Appearance['footerVisibility'],
                    })}
                >
                  <option value="tapped">{t('reader.appearance.footerVisibilityTapped')}</option>
                  <option value="always">{t('reader.appearance.footerVisibilityAlways')}</option>
                </select>
              </label>
            {/if}
            <label class="mt-4 flex min-h-12 items-center gap-3">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                checked={appearance.keepAwake}
                onchange={(event) => updateAppearance({ keepAwake: event.currentTarget.checked })}
              />
              {t('reader.appearance.keepAwake')}
            </label>
            {#if androidReader}
              <label class="label mt-4">
                <span class="label-text">{t('reader.appearance.orientation')}</span>
                <select
                  class="select"
                  value={appearance.orientation}
                  onchange={(event) =>
                    updateAppearance({
                      orientation: event.currentTarget.value as Appearance['orientation'],
                    })}
                >
                  <option value="auto">{t('reader.appearance.orientationAuto')}</option>
                  <option value="portrait">{t('reader.appearance.orientationPortrait')}</option>
                  <option value="landscape">{t('reader.appearance.orientationLandscape')}</option>
                </select>
              </label>
            {/if}
            {#if nativeReader}
              <label class="mt-4 flex min-h-12 items-center gap-3">
                <input
                  class="checkbox shrink-0"
                  type="checkbox"
                  checked={appearance.volumeButtons}
                  onchange={(event) =>
                    updateAppearance({ volumeButtons: event.currentTarget.checked })}
                />
                {t('reader.appearance.volumeButtons')}
              </label>
              <label class="mt-4 flex min-h-12 items-center gap-3">
                <input
                  class="checkbox shrink-0"
                  type="checkbox"
                  checked={appearance.invertHardwareButtons}
                  onchange={(event) =>
                    updateAppearance({ invertHardwareButtons: event.currentTarget.checked })}
                />
                {t('reader.appearance.invertHardwareButtons')}
              </label>
            {/if}
            <ReaderDictionarySettings />
          </DialogShell>
        {/if}

        {#snippet contentsList(items: readonly IndexedTocNode[], nested = false)}
          <ul
            class="{nested ? '' : 'mt-1 '}grid min-w-0 grid-cols-1 list-none gap-1 p-0"
            dir={nested ? undefined : activeDirection}
            role={nested ? 'group' : 'tree'}
            aria-labelledby={nested ? undefined : 'reader-contents-title'}
            onfocusin={nested ? undefined : handleTocFocusIn}
            onfocusout={nested ? undefined : handleTocFocusOut}
          >
            {#each items as item (item.index)}
              {@const isCurrent = item.index === activeTocIndex}
              <li class="min-w-0" role="none">
                <!-- svelte-ignore a11y_role_has_required_aria_props -->
                <button
                  class:active-mode={isCurrent}
                  class="btn btn-multiline preset-tonal-surface min-h-11 min-w-0 w-full justify-start whitespace-normal [overflow-wrap:anywhere] text-start"
                  role="treeitem"
                  aria-level={item.level}
                  aria-setsize={item.setSize}
                  aria-posinset={item.posInSet}
                  aria-current={isCurrent ? 'location' : undefined}
                  tabindex={item.index === effectiveRovingTocIndex ? 0 : -1}
                  data-toc-index={item.index}
                  type="button"
                  onkeydown={(event) => void handleTocItemKeydown(event, item.index)}
                  onclick={(event) =>
                    void selectTocItem(item.href, item.index, event.currentTarget)}
                >
                  {item.displayLabel}
                </button>
                {#if item.children.length > 0}
                  <div
                    class="ms-3 mt-1 min-w-0 border-s border-[var(--control-border)] ps-2"
                    role="none"
                  >
                    {@render contentsList(item.children, true)}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/snippet}

        {#if tocVisible}
          <DialogShell
            id="reader-contents"
            variant="reader-sheet"
            bind:dialogElement={tocPanel}
            bind:bodyElement={tocScrollContainer}
            labelledBy="reader-contents-title"
            scrollableBodyFocus={false}
            onClose={closeToc}
            onDialogKeydown={handleTocDialogKeydown}
            onBodyScroll={scheduleTocVirtualWindow}
            onOutroEnd={syncInteractiveReaderFocus}
          >
            {#snippet header()}
              {@render readerPanelHeader(
                'reader-contents-title',
                t('reader.toc.title'),
                t('reader.toc.closeAriaLabel'),
                closeToc,
              )}
            {/snippet}
            {#if tocRows.length > 0}
              {#if tocVirtualized}
                <ul
                  bind:this={tocListElement}
                  class="m-0 grid min-w-0 grid-cols-1 list-none p-0"
                  dir={activeDirection}
                  role="tree"
                  aria-labelledby="reader-contents-title"
                  onfocusin={handleTocFocusIn}
                  onfocusout={handleTocFocusOut}
                >
                  {#each tocSegments as segment (segment.key)}
                    {#if segment.kind === 'spacer'}
                      <li
                        aria-hidden="true"
                        data-virtual-spacer="toc"
                        style:height={`${segment.height}px`}
                      ></li>
                    {:else}
                      {@const row = segment.item}
                      {@const isCurrent = row.index === activeTocIndex}
                      {@const visualDepth = Math.min(row.depth, MAX_TOC_VISUAL_DEPTH)}
                      <li
                        use:observeTocRow={row.id}
                        class="min-w-0 py-0.5"
                        role="none"
                        style:min-height={`${tocRowHeight}px`}
                      >
                        <div
                          class="min-w-0 {visualDepth > 0
                            ? 'border-s border-[var(--control-border)] ps-2'
                            : ''}"
                          role="none"
                          style:margin-inline-start={visualDepth > 0
                            ? `min(${visualDepth}rem, 30%)`
                            : undefined}
                        >
                          <!-- svelte-ignore a11y_role_has_required_aria_props -->
                          <button
                            class:active-mode={isCurrent}
                            class="btn btn-multiline preset-tonal-surface min-h-11 min-w-0 w-full justify-start whitespace-normal [overflow-wrap:anywhere] text-start"
                            role="treeitem"
                            aria-level={row.level}
                            aria-setsize={row.setSize}
                            aria-posinset={row.posInSet}
                            aria-current={isCurrent ? 'location' : undefined}
                            tabindex={row.index === effectiveRovingTocIndex ? 0 : -1}
                            data-toc-index={row.index}
                            type="button"
                            onkeydown={(event) => void handleTocItemKeydown(event, row.index)}
                            onclick={(event) =>
                              void selectTocItem(row.href, row.index, event.currentTarget)}
                          >
                            {row.displayLabel}
                          </button>
                        </div>
                      </li>
                    {/if}
                  {/each}
                </ul>
              {:else}
                {@render contentsList(tocIndex.tree)}
              {/if}
            {:else}
              <p class="py-3 text-sm">
                {t('reader.toc.empty')}
              </p>
              {@render jumpPromptControls('reader-empty-toc')}
            {/if}
          </DialogShell>
        {/if}

        {#if jumpVisible}
          <DialogShell
            id="reader-jump"
            variant="reader-sheet"
            bind:dialogElement={jumpPanel}
            labelledBy="reader-jump-title"
            onClose={closeJump}
            onOutroEnd={syncInteractiveReaderFocus}
          >
            {#snippet header()}
              {@render readerPanelHeader(
                'reader-jump-title',
                t('reader.jump.title'),
                t('reader.jump.closeAriaLabel'),
                closeJump,
              )}
            {/snippet}
            {@render jumpPromptControls('reader-jump')}
          </DialogShell>
        {/if}

        {#if searchVisible}
          <DialogShell
            id="reader-search"
            variant="reader-sheet"
            bind:dialogElement={searchPanel}
            bind:bodyElement={searchScrollContainer}
            labelledBy="reader-search-title"
            scrollableBodyFocus={false}
            onClose={closeSearch}
            onBodyScroll={() => syncSearchVirtualMetrics(false)}
            onDialogFocusIn={handleSearchPanelFocusIn}
            onDialogKeydown={(event) => void continueSearchTabbing(event)}
            onOutroEnd={syncInteractiveReaderFocus}
          >
            {#snippet header()}
              {@render readerPanelHeader(
                'reader-search-title',
                t('reader.search.title'),
                t('reader.search.closeAriaLabel'),
                closeSearch,
              )}
            {/snippet}
            <form
              class="responsive-input-row mt-1"
              onsubmit={(event) => {
                event.preventDefault();
                void runIncrementalSearch();
              }}
            >
              <label class="sr-only" for="reader-search-query">{t('reader.search.title')}</label>
              <input
                id="reader-search-query"
                class="input min-w-[10rem] flex-1"
                type="search"
                bind:value={searchQuery}
                placeholder={t('reader.search.placeholder')}
                autocomplete="off"
              />
              <button
                class="btn btn-multiline preset-tonal-surface active-mode"
                type="submit"
                disabled={searching}
              >
                {searching && searchStepping
                  ? t('reader.search.searching')
                  : t('reader.search.submit')}
              </button>
              <button
                class="btn btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                type="button"
                data-search-find-all
                disabled={searching}
                aria-label={t('reader.search.allResultsAriaLabel')}
                onclick={() => void runFullBookSearch()}
              >
                {searching && !searchStepping
                  ? t('reader.search.searching')
                  : t('reader.search.findAll')}
              </button>
            </form>
            {#if searchError}
              <p
                class="mt-3 break-words rounded-md preset-tonal-surface preset-outlined-surface-300-700 px-3 py-2 text-sm font-medium"
                role="alert"
              >
                {searchError}
              </p>
            {/if}
            <p class="mt-3 text-sm" role="status" aria-live="polite">
              {#if searching && !searchStepping && !searchError}
                {#if searchTotalChapters > 0}
                  {searchResults.length > 0
                    ? t('reader.search.scanningProgressWithMatches', {
                        current: Math.max(1, searchScannedChapters),
                        total: searchTotalChapters,
                        count: searchResults.length,
                      })
                    : t('reader.search.scanningProgress', {
                        current: Math.max(1, searchScannedChapters),
                        total: searchTotalChapters,
                      })}
                {:else}
                  {t('reader.search.searching')}
                {/if}
              {:else if searched && !searching && !searchError}
                {searchResults.length === 0
                  ? t('reader.search.noMatches')
                  : t(
                      searchResults.length === 1
                        ? 'reader.search.matchesOne'
                        : 'reader.search.matchesOther',
                      { count: searchResults.length },
                    )}
              {/if}
            </p>
            {#if searchTruncated && !searchError}
              <p
                class="reader-search-limit-warning mt-3 break-words rounded-md preset-tonal-warning preset-outlined-warning-300-700 px-3 py-2 text-sm font-medium"
                role="status"
              >
                {t('reader.search.limitWarning', {
                  max: new Intl.NumberFormat(getResolvedLocale()).format(MAX_READER_SEARCH_RESULTS),
                })}
              </p>
              {#if searchNextCursor && searchNextCursor.query === normalizeReaderSearchQuery(searchQuery)}
                <button
                  class="btn btn-multiline preset-tonal-surface preset-outlined-surface-300-700 mt-2"
                  type="button"
                  disabled={searching}
                  onclick={continueFullBookSearch}
                >
                  {searching ? t('reader.search.searching') : t('reader.search.continueResults')}
                </button>
              {/if}
            {/if}
            {#if searchResults.length > 0}
              <ol
                bind:this={searchListElement}
                class="mt-4 grid min-w-0 grid-cols-1 list-none gap-2 p-0"
                aria-label={t('reader.search.resultsAriaLabel')}
                onfocusout={handleSearchFocusOut}
              >
                {#each searchResultSegments as segment (segment.key)}
                  {#if segment.kind === 'spacer'}
                    <li
                      aria-hidden="true"
                      data-virtual-spacer="search"
                      style:height={`${segment.height}px`}
                    ></li>
                  {:else}
                    {@const result = segment.item.result}
                    {@const index = segment.index}
                    <li
                      use:observeSearchCard={segment.item.id}
                      class="min-w-0"
                      aria-setsize={searchResults.length}
                      aria-posinset={index + 1}
                      data-search-result-index={index}
                    >
                      <button
                        class="btn btn-multiline preset-tonal-surface preset-outlined-surface-300-700 min-w-0 w-full items-start justify-start whitespace-normal text-left"
                        type="button"
                        onclick={() => void openSearchResult(result)}
                      >
                        <span class="mr-2 shrink-0 text-xs">{index + 1}</span>
                        <span class="min-w-0 flex-1">
                          <span class="mb-1 block break-words text-xs">
                            {searchResultSectionLabel(result)}
                          </span>
                          <span class="line-clamp-3 whitespace-normal break-words">
                            {#each resultExcerptSegments(result) as excerptSegment, segIndex (segIndex)}{#if excerptSegment.match}<mark
                                  class="reader-search-mark"
                                >
                                  {excerptSegment.text}
                                </mark>{:else}{excerptSegment.text}{/if}{/each}
                          </span>
                        </span>
                      </button>
                    </li>
                  {/if}
                {/each}
              </ol>
            {/if}
          </DialogShell>
        {/if}

        {#if bookmarksVisible}
          <DialogShell
            id="reader-bookmarks"
            variant="reader-sheet"
            bind:dialogElement={bookmarksPanel}
            bind:bodyElement={bookmarksScrollContainer}
            labelledBy="reader-bookmarks-title"
            scrollableBodyFocus={bookmarks.length === 0}
            onClose={closeBookmarks}
            onBodyScroll={() => syncBookmarksVirtualMetrics(false)}
            onDialogFocusIn={handleBookmarksPanelFocusIn}
            onDialogKeydown={(event) => void continueBookmarkTabbing(event)}
            onOutroEnd={syncInteractiveReaderFocus}
          >
            {#snippet header()}
              {@render readerPanelHeader(
                'reader-bookmarks-title',
                t('reader.bookmarks.title'),
                t('reader.bookmarks.closeAriaLabel'),
                closeBookmarks,
              )}
            {/snippet}
            <p class="text-sm">
              {t('reader.bookmarks.description')}
            </p>
            {#if location}
              <button
                class="btn btn-multiline mt-4 min-w-0 w-full whitespace-normal preset-tonal-surface active-mode"
                type="button"
                data-reader-focus="bookmark-current"
                onclick={toggleCurrentBookmark}
              >
                {pageBookmarked
                  ? t('reader.bookmarks.removeCurrent')
                  : t('reader.bookmarks.addCurrent')}
              </button>
            {/if}
            {#if bookmarkLimitMessage}
              <p
                class="mt-3 rounded-md preset-tonal-surface preset-outlined-surface-300-700 px-3 py-2 text-sm font-medium"
                role="alert"
              >
                {bookmarkLimitMessage}
              </p>
            {/if}
            <p class="sr-only" role="status">{bookmarkMessage}</p>

            <section class="mt-5" aria-labelledby="reader-bookmark-list-title">
              <div class="flex flex-wrap items-center gap-2">
                <h3
                  id="reader-bookmark-list-title"
                  class="text-sm font-semibold uppercase tracking-wide"
                >
                  {t('reader.bookmarks.listTitle')}
                </h3>
                <button
                  class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                  type="button"
                  onclick={() => void exportBookmarks()}
                  disabled={filteredBookmarks.length === 0 || exporting}
                >
                  {bookmarkFiltersActive
                    ? t('reader.annotations.exportFilteredMarkdown', {
                        count: filteredBookmarks.length,
                      })
                    : t('reader.annotations.exportMarkdown')}
                </button>
                <button
                  class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                  type="button"
                  onclick={() => void exportBookmarks(true)}
                  disabled={filteredBookmarks.length === 0 || exporting}
                >
                  {bookmarkFiltersActive
                    ? t('reader.annotations.copyFilteredMarkdown', {
                        count: filteredBookmarks.length,
                      })
                    : t('reader.annotations.copyMarkdown')}
                </button>
              </div>
              <p class="break-words text-sm" role="status">{bookmarkExportMessage}</p>
              {#if bookmarkExportFallback}
                <label class="label mt-2">
                  <span class="label-text">{t('reader.annotations.exportedMarkdown')}</span>
                  <textarea class="textarea min-h-24" readonly value={bookmarkExportFallback}
                  ></textarea>
                </label>
              {/if}
              {#if bookmarks.length === 0}
                <p class="mt-2 text-sm">{t('reader.bookmarks.empty')}</p>
              {:else}
                <div class="mt-3 grid min-w-0 gap-2">
                  <label class="sr-only" for="reader-bookmarks-search">
                    {t('reader.bookmarks.searchLabel')}
                  </label>
                  <input
                    id="reader-bookmarks-search"
                    class="input min-h-11 w-full"
                    type="search"
                    data-reader-focus="bookmark-search"
                    bind:value={bookmarkSearchQuery}
                    oninput={resetBookmarksListScroll}
                    placeholder={t('reader.bookmarks.searchPlaceholder')}
                    autocomplete="off"
                  />
                  <div class="reader-bookmarks-filters">
                    <label class="label">
                      <span class="label-text text-xs">{t('reader.annotations.sortLabel')}</span>
                      <select
                        class="select min-h-11"
                        aria-label={t('reader.annotations.sortLabel')}
                        value={bookmarkSortOrder}
                        onchange={(event) => {
                          bookmarkSortOrder = event.currentTarget.value as AnnotationSortOrder;
                          resetBookmarksListScroll();
                        }}
                      >
                        <option value="reading">{t('reader.annotations.sortReadingOrder')}</option>
                        <option value="newest">{t('reader.annotations.sortNewest')}</option>
                      </select>
                    </label>
                    <label class="label">
                      <span class="label-text text-xs">
                        {t('reader.annotations.chapterFilterLabel')}
                      </span>
                      <select
                        class="select min-h-11"
                        aria-label={t('reader.annotations.chapterFilterLabel')}
                        value={activeBookmarkChapterFilter}
                        onchange={(event) => {
                          bookmarkChapterFilter = event.currentTarget.value;
                          resetBookmarksListScroll();
                        }}
                      >
                        <option value="">{t('reader.annotations.allChapters')}</option>
                        {#each bookmarkChapterOptions as chapterOption (chapterOption)}
                          <option value={chapterOption}>{chapterOption}</option>
                        {/each}
                      </select>
                    </label>
                  </div>
                  <div
                    class={bookmarkFiltersActive
                      ? 'flex flex-wrap items-center justify-between gap-2'
                      : 'contents'}
                  >
                    <p
                      class={bookmarkFiltersActive ? 'break-words text-xs' : 'sr-only'}
                      role="status"
                      aria-live="polite"
                    >
                      {#if bookmarkFiltersActive}
                        {t('reader.annotations.filteredCount', {
                          visible: filteredBookmarks.length,
                          total: bookmarks.length,
                        })}
                        {#if filteredBookmarks.length === 0}
                          <span class="sr-only">{` ${t('reader.bookmarks.noMatches')}`}</span>
                        {/if}
                      {:else if bookmarkFilterStatusActive}
                        {t('reader.annotations.filteredCount', {
                          visible: bookmarks.length,
                          total: bookmarks.length,
                        })}
                      {/if}
                    </p>
                    {#if bookmarkFiltersActive}
                      <button
                        class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                        type="button"
                        onclick={() => clearBookmarkFilters(true)}
                      >
                        {t('reader.annotations.clearFilters')}
                      </button>
                    {/if}
                  </div>
                </div>
                {#if filteredBookmarks.length === 0}
                  <p class="mt-3 text-sm">{t('reader.bookmarks.noMatches')}</p>
                {:else}
                  <ul
                    bind:this={bookmarksListElement}
                    class="mt-3 grid min-w-0 grid-cols-1 list-none gap-2.5 p-0"
                    onfocusout={handleBookmarksFocusOut}
                  >
                    {#each bookmarkSegments as segment (segment.key)}
                      {#if segment.kind === 'spacer'}
                        <li
                          aria-hidden="true"
                          data-virtual-spacer="bookmarks"
                          style:height={`${segment.height}px`}
                        ></li>
                      {:else}
                        {@const bookmark = segment.item}
                        {@const index = segment.index}
                        {@const isCurrentPageBookmark = visibleBookmarks.some(
                          (entry) => entry.id === bookmark.id,
                        )}
                        {@const isCustomName = hasCustomBookmarkLabel(
                          bookmark,
                          t('reader.bookmarks.currentPage'),
                        )}
                        <li
                          use:observeBookmarkCard={bookmark.id}
                          class="min-w-0 rounded-lg preset-tonal-surface p-2.5 {isCurrentPageBookmark
                            ? 'active-mode'
                            : 'preset-outlined-surface-300-700'}"
                          aria-setsize={filteredBookmarks.length}
                          aria-posinset={index + 1}
                          data-bookmark-index={index}
                        >
                          {#if editingBookmarkId === bookmark.id}
                            <form
                              class="responsive-input-row"
                              onsubmit={(event) => {
                                event.preventDefault();
                                saveBookmarkName(bookmark);
                              }}
                            >
                              <input
                                class="input min-w-[min(100%,8rem)] flex-1"
                                aria-label={t('reader.bookmarks.nameAriaLabel')}
                                data-reader-focus="bookmark-editor"
                                data-reader-focus-id={bookmark.id}
                                bind:value={bookmarkDraft}
                              />
                              <div class="flex flex-wrap gap-2">
                                <button
                                  class="btn btn-sm btn-multiline preset-tonal-surface active-mode"
                                  type="submit"
                                >
                                  {t('common.save')}
                                </button>
                                <button
                                  class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                                  type="button"
                                  onclick={() => cancelBookmarkEdit(bookmark)}
                                >
                                  {t('common.cancel')}
                                </button>
                              </div>
                            </form>
                          {:else}
                            <div class="flex items-start gap-2">
                              <button
                                class="btn btn-multiline preset-tonal-surface min-w-0 flex-1 flex-col items-stretch justify-start gap-1 whitespace-normal [overflow-wrap:anywhere] px-2 py-1.5 text-left"
                                type="button"
                                aria-current={isCurrentPageBookmark ? 'location' : undefined}
                                data-reader-focus="bookmark-location"
                                data-reader-focus-id={bookmark.id}
                                onclick={() => void returnToLocation(bookmark)}
                              >
                                <span
                                  class="flex w-full items-baseline justify-between gap-2 text-sm font-semibold"
                                >
                                  <span class="min-w-0 break-words">
                                    {bookmarkCardHeading(bookmark)}
                                  </span>
                                  <span
                                    class="shrink-0 text-xs font-medium tabular-nums opacity-80"
                                  >
                                    {formatBookmarkPercentage(bookmark.percentage)}
                                  </span>
                                </span>
                                {#if isCustomName && bookmark.chapter}
                                  <span class="block w-full break-words text-sm font-bold">
                                    {bookmark.label}
                                  </span>
                                {/if}
                                {#if bookmark.excerpt}
                                  <span
                                    class="line-clamp-2 w-full break-words text-sm font-normal italic opacity-85"
                                  >
                                    “{bookmark.excerpt}”
                                  </span>
                                {/if}
                              </button>
                              <div class="flex shrink-0 items-center gap-1.5 pt-0.5">
                                <button
                                  class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 h-11 w-11 shrink-0 p-0"
                                  type="button"
                                  aria-label={t('reader.bookmarks.renameAriaLabel', {
                                    label: bookmark.label,
                                  })}
                                  data-reader-focus="bookmark-rename"
                                  data-reader-focus-id={bookmark.id}
                                  onclick={() => startBookmarkEdit(bookmark)}
                                >
                                  <span aria-hidden="true">✎</span>
                                </button>
                                <button
                                  class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 h-11 w-11 shrink-0 p-0"
                                  type="button"
                                  aria-label={t('reader.bookmarks.deleteAriaLabel', {
                                    label: bookmark.label,
                                  })}
                                  data-reader-focus="bookmark-delete"
                                  data-reader-focus-id={bookmark.id}
                                  onclick={() => deleteBookmark(bookmark)}
                                >
                                  <span aria-hidden="true">×</span>
                                </button>
                              </div>
                            </div>
                          {/if}
                        </li>
                      {/if}
                    {/each}
                  </ul>
                {/if}
              {/if}
            </section>

            <section class="mt-5" aria-labelledby="reader-history-list-title">
              <h3
                id="reader-history-list-title"
                class="text-sm font-semibold uppercase tracking-wide"
              >
                {t('reader.bookmarks.recentTitle')}
              </h3>
              {#if locationHistory.length === 0}
                <p class="mt-2 text-sm">{t('reader.bookmarks.recentEmpty')}</p>
              {:else}
                <ul class="mt-2 grid min-w-0 grid-cols-1 list-none gap-1.5 p-0">
                  {#each locationHistory as entry (entry.id + entry.savedAt)}
                    <li class="min-w-0">
                      <button
                        class="btn btn-multiline preset-tonal-surface preset-outlined-surface-300-700 min-w-0 w-full justify-start whitespace-normal text-left text-sm tabular-nums"
                        type="button"
                        onclick={() => void returnToLocation(entry)}
                      >
                        {recentLocationDisplayLabel(entry)}
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
            </section>
          </DialogShell>
        {/if}

        {#if annotationsVisible}
          <DialogShell
            id="reader-annotations"
            variant="reader-sheet"
            bind:dialogElement={annotationsPanel}
            bind:bodyElement={annotationsScrollContainer}
            labelledBy="reader-annotations-title"
            scrollableBodyFocus={annotations.length === 0}
            onClose={closeAnnotations}
            onBodyScroll={() => syncAnnotationsVirtualMetrics(false)}
            onDialogFocusIn={handleAnnotationsPanelFocusIn}
            onDialogKeydown={(event) => void continueAnnotationTabbing(event)}
            onOutroEnd={syncInteractiveReaderFocus}
          >
            {#snippet header()}
              {@render readerPanelHeader(
                'reader-annotations-title',
                t('reader.annotations.title'),
                t('reader.annotations.closeAriaLabel'),
                closeAnnotations,
              )}
            {/snippet}
            <p class="text-sm">
              {t('reader.annotations.description')}
            </p>
            {#if annotationLimitMessage}
              <p
                class="mt-3 rounded-md preset-tonal-surface preset-outlined-surface-300-700 px-3 py-2 text-sm font-medium"
                role="alert"
              >
                {annotationLimitMessage}
              </p>
            {/if}

            {#if selectedText}
              <form
                class="mt-4 rounded-lg preset-tonal-surface preset-outlined-surface-300-700 p-3"
                onsubmit={(event) => {
                  event.preventDefault();
                  if (saveAnnotation()) {
                    selectionMessage = annotationMessage;
                  }
                }}
              >
                <p class="break-words text-sm italic">“{selectedText.text}”</p>
                <label class="label mt-3">
                  <span class="label-text">{t('reader.annotations.noteOptional')}</span>
                  <textarea class="textarea min-h-20" bind:value={annotationDraft}></textarea>
                </label>
                <div class="mt-3 flex flex-wrap gap-2">
                  <button
                    class="btn btn-multiline preset-tonal-surface active-mode flex-1"
                    type="submit"
                  >
                    {t('reader.annotations.saveHighlight')}
                  </button>
                  <button
                    class="btn btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                    type="button"
                    onclick={() => {
                      selectedText = null;
                      selectedPassage =
                        visiblePassages[selectedPassageIndex] ?? visiblePassages[0] ?? null;
                      annotationDraft = '';
                      annotationLimitMessage = '';
                      if (visiblePassagesStale) refreshVisiblePassages();
                      focusReaderTarget(() => annotationsPanel, 'passage-select');
                    }}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              </form>
            {:else if visiblePassages.length > 0}
              {@const activePassage =
                visiblePassages[selectedPassageIndex] ?? visiblePassages[0] ?? null}
              <form
                class="mt-4 rounded-lg preset-tonal-surface preset-outlined-surface-300-700 p-3"
                onsubmit={(event) => {
                  event.preventDefault();
                  saveAnnotation(activePassage);
                }}
              >
                <label class="label">
                  <span class="label-text">{t('reader.annotations.passageOnPage')}</span>
                  <select
                    class="select"
                    aria-label={t('reader.annotations.passageOnPage')}
                    data-reader-focus="passage-select"
                    value={String(selectedPassageIndex)}
                    onchange={(event) => {
                      const nextIndex = Number(event.currentTarget.value);
                      selectedPassageIndex = nextIndex;
                      selectedPassage = visiblePassages[nextIndex] ?? visiblePassages[0] ?? null;
                      annotationMessage = '';
                      annotationLimitMessage = '';
                    }}
                  >
                    {#each visiblePassages as passage, index (`${passage.cfi}-${index}`)}
                      <option value={String(index)}>
                        {clipPassageOptionLabel(passage.text, index)}
                      </option>
                    {/each}
                  </select>
                </label>
                {#if activePassage}
                  <p class="mt-2 line-clamp-4 break-words text-sm italic">“{activePassage.text}”</p>
                {/if}
                <label class="label mt-3">
                  <span class="label-text">{t('reader.annotations.noteOptional')}</span>
                  <textarea
                    class="textarea min-h-20"
                    bind:value={annotationDraft}
                    oninput={() => {
                      selectedPassage = activePassage;
                    }}></textarea>
                </label>
                <div class="mt-3 flex flex-wrap gap-2">
                  <button
                    class="btn btn-multiline preset-tonal-surface active-mode flex-1"
                    type="submit"
                  >
                    {t('reader.annotations.saveHighlight')}
                  </button>
                </div>
              </form>
            {/if}
            <p class="mt-2 text-sm" role="status">{annotationMessage}</p>

            <div class="mt-4 flex flex-wrap items-center gap-2">
              <h3
                class="text-sm font-semibold uppercase tracking-wide"
                tabindex="-1"
                data-reader-focus="annotations-heading"
              >
                {t('reader.annotations.savedTitle')}
              </h3>
              <button
                class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                type="button"
                onclick={() => void exportAnnotations()}
                disabled={!canExportAnnotations}
              >
                {annotationFiltersActive
                  ? t('reader.annotations.exportFilteredMarkdown', {
                      count: filteredAnnotations.length,
                    })
                  : t('reader.annotations.exportMarkdown')}
              </button>
              <button
                class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                type="button"
                onclick={() => void exportAnnotations(true)}
                disabled={!canExportAnnotations}
              >
                {annotationFiltersActive
                  ? t('reader.annotations.copyFilteredMarkdown', {
                      count: filteredAnnotations.length,
                    })
                  : t('reader.annotations.copyMarkdown')}
              </button>
              {#if bookmarks.length > 0}
                <button
                  class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                  type="button"
                  aria-pressed={includeBookmarksInExport}
                  onclick={() => {
                    includeBookmarksInExport = !includeBookmarksInExport;
                  }}
                >
                  {t('reader.annotations.includeBookmarks', { count: bookmarks.length })}
                </button>
              {/if}
            </div>
            <p class="break-words text-sm" role="status">{exportMessage}</p>
            {#if exportFallback}
              <label class="label mt-2">
                <span class="label-text">{t('reader.annotations.exportedMarkdown')}</span>
                <textarea class="textarea min-h-24" readonly value={exportFallback}></textarea>
              </label>
            {/if}
            {#if annotations.length === 0}
              <p class="mt-2 text-sm">{t('reader.annotations.empty')}</p>
            {:else}
              <div class="mt-3 grid min-w-0 gap-2">
                <label class="sr-only" for="reader-annotations-search">
                  {t('reader.annotations.searchLabel')}
                </label>
                <input
                  id="reader-annotations-search"
                  class="input min-h-11 w-full"
                  type="search"
                  data-reader-focus="annotation-search"
                  bind:value={annotationSearchQuery}
                  oninput={resetAnnotationsListScroll}
                  placeholder={t('reader.annotations.searchPlaceholder')}
                  autocomplete="off"
                />
                <div class="reader-annotations-filters">
                  <label class="label">
                    <span class="label-text text-xs">{t('reader.annotations.sortLabel')}</span>
                    <select
                      class="select min-h-11"
                      aria-label={t('reader.annotations.sortLabel')}
                      value={annotationSortOrder}
                      onchange={(event) => {
                        annotationSortOrder = event.currentTarget.value as AnnotationSortOrder;
                        resetAnnotationsListScroll();
                      }}
                    >
                      <option value="reading">{t('reader.annotations.sortReadingOrder')}</option>
                      <option value="newest">{t('reader.annotations.sortNewest')}</option>
                    </select>
                  </label>
                  <label class="label">
                    <span class="label-text text-xs">
                      {t('reader.annotations.chapterFilterLabel')}
                    </span>
                    <select
                      class="select min-h-11"
                      aria-label={t('reader.annotations.chapterFilterLabel')}
                      value={activeAnnotationChapterFilter}
                      onchange={(event) => {
                        annotationChapterFilter = event.currentTarget.value;
                        resetAnnotationsListScroll();
                      }}
                    >
                      <option value="">{t('reader.annotations.allChapters')}</option>
                      {#each annotationChapterOptions as chapterOption (chapterOption)}
                        <option value={chapterOption}>{chapterOption}</option>
                      {/each}
                    </select>
                  </label>
                  <label class="label">
                    <span class="label-text text-xs">
                      {t('reader.annotations.noteFilterLabel')}
                    </span>
                    <select
                      class="select min-h-11"
                      aria-label={t('reader.annotations.noteFilterLabel')}
                      value={annotationNoteFilter}
                      onchange={(event) => {
                        annotationNoteFilter = event.currentTarget.value as AnnotationNoteFilter;
                        resetAnnotationsListScroll();
                      }}
                    >
                      <option value="all">{t('reader.annotations.filterAll')}</option>
                      <option value="with-notes">{t('reader.annotations.filterWithNotes')}</option>
                      <option value="without-notes">
                        {t('reader.annotations.filterWithoutNotes')}
                      </option>
                    </select>
                  </label>
                </div>
                <div
                  class={annotationFiltersActive
                    ? 'flex flex-wrap items-center justify-between gap-2'
                    : 'contents'}
                >
                  <p
                    class={annotationFiltersActive ? 'break-words text-xs' : 'sr-only'}
                    role="status"
                    aria-live="polite"
                  >
                    {#if annotationFiltersActive}
                      {t('reader.annotations.filteredCount', {
                        visible: filteredAnnotations.length,
                        total: annotations.length,
                      })}
                      {#if filteredAnnotations.length === 0}
                        <span class="sr-only">{` ${t('reader.annotations.noMatches')}`}</span>
                      {/if}
                    {:else if annotationFilterStatusActive}
                      {t('reader.annotations.filteredCount', {
                        visible: annotations.length,
                        total: annotations.length,
                      })}
                    {/if}
                  </p>
                  {#if annotationFiltersActive}
                    <button
                      class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                      type="button"
                      onclick={() => clearAnnotationFilters(true)}
                    >
                      {t('reader.annotations.clearFilters')}
                    </button>
                  {/if}
                </div>
              </div>
              {#if filteredAnnotations.length === 0}
                <p class="mt-3 break-words text-sm">
                  {t('reader.annotations.noMatches')}
                </p>
              {:else}
                <ul
                  bind:this={annotationsListElement}
                  class="mt-2 grid min-w-0 grid-cols-1 list-none gap-2 p-0"
                  onfocusout={handleAnnotationsFocusOut}
                >
                  {#each annotationSegments as segment (segment.key)}
                    {#if segment.kind === 'spacer'}
                      <li
                        aria-hidden="true"
                        data-virtual-spacer="annotations"
                        style:height={`${segment.height}px`}
                      ></li>
                    {:else}
                      {@const annotation = segment.item}
                      {@const index = segment.index}
                      {@const clippedExcerpt = clipAnnotationAriaExcerpt(annotation.excerpt)}
                      {@const chapterLabel = annotation.chapter?.trim() ?? ''}
                      {@const progressLabel = formatAnnotationPercentage(annotation.percentage)}
                      <li
                        use:observeAnnotationCard={annotation.id}
                        class="min-w-0"
                        aria-setsize={filteredAnnotations.length}
                        aria-posinset={index + 1}
                        data-annotation-index={index}
                      >
                        <article
                          class="min-w-0 rounded-lg preset-tonal-surface preset-outlined-surface-300-700 p-3"
                        >
                          <button
                            class="btn btn-multiline preset-tonal-surface min-h-11 min-w-0 w-full flex-col items-stretch justify-start whitespace-normal [overflow-wrap:anywhere] break-words text-left"
                            type="button"
                            data-reader-focus="annotation-jump"
                            data-reader-focus-id={annotation.id}
                            onclick={() => void openAnnotationLocation(annotation)}
                          >
                            {#if chapterLabel || progressLabel}
                              <span
                                class="mb-1 flex w-full flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs font-normal not-italic"
                              >
                                {#if chapterLabel}
                                  <span class="min-w-0 break-words font-medium">
                                    {chapterLabel}
                                  </span>
                                {/if}
                                {#if progressLabel}
                                  <span class="shrink-0 tabular-nums">{progressLabel}</span>
                                {/if}
                              </span>
                            {/if}
                            <span class="block w-full break-words text-sm italic">
                              “{annotation.excerpt}”
                            </span>
                          </button>
                          {#if editingAnnotationId === annotation.id}
                            <form
                              class="mt-2 grid min-w-0 gap-2"
                              onsubmit={(event) => {
                                event.preventDefault();
                                editAnnotation(annotation);
                              }}
                            >
                              <label class="label">
                                <span class="label-text">{t('reader.annotations.note')}</span>
                                <textarea
                                  class="textarea min-h-20"
                                  data-reader-focus="annotation-editor"
                                  data-reader-focus-id={annotation.id}
                                  value={annotationDrafts.get(annotation.id) ?? annotation.note}
                                  oninput={(event) =>
                                    annotationDrafts.set(annotation.id, event.currentTarget.value)}
                                ></textarea>
                              </label>
                              <div class="flex flex-wrap gap-2">
                                <button
                                  class="btn btn-sm btn-multiline preset-tonal-surface active-mode"
                                  type="submit"
                                >
                                  {t('common.save')}
                                </button>
                                <button
                                  class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                                  type="button"
                                  onclick={() => cancelAnnotationEdit(annotation)}
                                >
                                  {t('common.cancel')}
                                </button>
                              </div>
                            </form>
                          {:else}
                            {#if annotation.note}
                              <p
                                class="mt-2 whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]"
                              >
                                {annotation.note}
                              </p>
                            {/if}
                            <div class="mt-2 flex flex-wrap justify-end gap-2">
                              <button
                                class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                                type="button"
                                aria-label={t('reader.annotations.editNoteAriaLabel', {
                                  excerpt: clippedExcerpt,
                                })}
                                data-reader-focus="annotation-edit"
                                data-reader-focus-id={annotation.id}
                                onclick={() => startAnnotationEdit(annotation)}
                              >
                                {t('reader.annotations.editNote')}
                              </button>
                              <button
                                class="btn btn-sm btn-multiline preset-tonal-surface preset-outlined-surface-300-700"
                                type="button"
                                aria-label={t('reader.annotations.deleteHighlightAriaLabel', {
                                  excerpt: clippedExcerpt,
                                })}
                                onclick={() => deleteAnnotation(annotation)}
                              >
                                {t('common.delete')}
                              </button>
                            </div>
                          {/if}
                        </article>
                      </li>
                    {/if}
                  {/each}
                </ul>
              {/if}
            {/if}
          </DialogShell>
        {/if}
      </div>
    {/if}

    <div
      class="reader-bottom-overlays"
      class:reader-bottom-overlays-with-controls={controlsVisible}
      inert={hasOpenReaderPanel()}
    >
      {#if localProgressErrorMessage}
        <p
          class="reader-banner z-30 mx-auto w-fit rounded-md preset-tonal-warning px-3 py-2 text-sm shadow"
          data-banner="reader-local-progress-error"
          role="status"
        >
          {localProgressErrorMessage}
        </p>
      {/if}
      {#if readerSyncMessage && controlsVisible}
        <p
          class="reader-banner reader-sync-banner z-30 mx-auto w-fit rounded-md preset-filled-surface-50-950 preset-outlined-surface-300-700 px-3 py-2 text-sm shadow"
          role="status"
        >
          {readerSyncMessage}
        </p>
      {/if}
      {#if selectedText && !hasOpenReaderPanel()}
        <div
          bind:this={selectedTextGroup}
          class="reader-banner reader-selection-banner z-30 mx-auto flex w-fit flex-wrap justify-center gap-1 rounded-lg preset-filled-surface-50-950 preset-outlined-surface-300-700 p-2 shadow-lg"
          role="group"
          aria-label={t('reader.selectedTextAriaLabel')}
        >
          <button
            class="btn btn-sm preset-tonal-surface active-mode min-h-11"
            type="button"
            onpointerdown={(event) => event.preventDefault()}
            onclick={highlightSelection}
          >
            {t('reader.highlight')}
          </button>
          <button
            class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11"
            type="button"
            onpointerdown={(event) => event.preventDefault()}
            onclick={startSelectionNote}
          >
            {t('reader.addNote')}
          </button>
          <button
            class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11"
            type="button"
            onpointerdown={(event) => event.preventDefault()}
            onclick={() => void copySelection()}
          >
            {t('reader.copyText')}
          </button>
          {#if selectedLookupTerm}
            <button
              class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11"
              type="button"
              data-reader-define
              onpointerdown={(event) => event.preventDefault()}
              onclick={defineSelection}
            >
              {t('reader.define')}
            </button>
          {/if}
        </div>
      {/if}
      {#if returnStack.length > 0 && !hasOpenReaderPanel() && !selectedText}
        <div
          bind:this={excursionControls}
          class="reader-link-return z-30 flex items-center gap-2 rounded-xl preset-filled-surface-50-950 preset-outlined-surface-300-700 p-1.5 shadow-lg"
          role="group"
          aria-label={t('reader.excursionControlsAriaLabel')}
        >
          <button
            bind:this={returnExcursionButton}
            class="btn min-h-11 min-w-11 whitespace-nowrap preset-tonal-surface active-mode"
            type="button"
            aria-label={excursionReturnAriaLabel()}
            onclick={() => void returnFromExcursion()}
          >
            <span dir="ltr">{excursionReturnLabel()}</span>
          </button>
          <button
            class="btn min-h-11 min-w-11 whitespace-nowrap preset-tonal-surface preset-outlined-surface-300-700"
            type="button"
            aria-label={t('reader.excursionStayAriaLabel')}
            onclick={stayAtCurrentLocation}
          >
            <span dir="ltr">{t('reader.excursionStay')}</span>
          </button>
        </div>
      {/if}
      {#if footerShown && !controlsVisible}
        <footer
          class="reader-bar reader-bottom"
          class:reader-bottom-subtle={appearance.footerStyle === 'subtle'}
          class:reader-bottom-beside-reveal={appearance.readingShortcuts}
          data-footer-style={appearance.footerStyle}
          data-footer-visibility={footerAlwaysShown ? 'always' : 'tapped'}
          transition:motionFly={{ y: 8, duration: 140 }}
        >
          {#if appearance.showClock}
            {@const showingClock = appearance.footerLeft === 'clock' && clockLabel !== ''}
            <button
              class="reader-footer-item reader-footer-left"
              type="button"
              aria-label={showingClock
                ? t('reader.footer.clockAriaLabel', { time: clockLabel })
                : t('reader.footer.chapterAriaLabel', { chapter: activeSectionLabel })}
              onclick={toggleFooterLeft}
            >
              {#if showingClock}
                <time class="reader-footer-clock">{clockLabel}</time>
              {:else}
                <span class="reader-footer-text" dir="auto">{activeSectionLabel}</span>
              {/if}
            </button>
          {:else}
            <span class="reader-footer-item reader-footer-left">
              <span class="reader-footer-text" dir="auto">{activeSectionLabel}</span>
            </span>
          {/if}
          <button
            class="reader-footer-item reader-footer-right reader-progress-detail"
            type="button"
            aria-label={t('reader.timeLeft.cycleAriaLabel', {
              current: progressDetailLabel ?? currentProgressLabel(),
            })}
            onclick={cycleProgressDisplay}
          >
            {#if progressDetailLabel}
              {progressDetailLabel}
            {:else if location}
              <span dir="ltr">
                {t('reader.pageOfProgress', {
                  page: location.pageIndex + 1,
                  total: location.pageCount,
                  progress: currentProgressLabel(),
                })}
              </span>
            {:else}
              <span dir="ltr">{currentProgressLabel()}</span>
            {/if}
          </button>
        </footer>
      {/if}
    </div>

    {#if appearance.readingShortcuts}
      <button
        bind:this={progressRevealButton}
        class="reader-progress-reveal"
        class:opacity-0={controlsVisible}
        class:pointer-events-none={controlsVisible}
        type="button"
        inert={controlsVisible || hasOpenReaderPanel()}
        aria-label={footerAlwaysShown
          ? t('reader.showControls')
          : footerVisible
            ? t('reader.hideReadingDetailsAriaLabel', { progress: currentProgressLabel() })
            : t('reader.showReadingDetailsAriaLabel', { progress: currentProgressLabel() })}
        aria-pressed={footerAlwaysShown ? undefined : footerVisible}
        title={footerAlwaysShown
          ? t('reader.showControls')
          : footerVisible
            ? t('reader.hideReadingDetails')
            : t('reader.showReadingDetails')}
        onclick={handleProgressReveal}
      >
        <span dir="ltr">{currentProgressLabel()}</span>
      </button>
    {/if}

    <div
      class="reader-bottom-reveal"
      aria-hidden="true"
      inert={hasOpenReaderPanel()}
      onpointerdown={handleBottomSwipeStart}
      onpointermove={handleBottomSwipeMove}
      onpointerup={handleBottomSwipeEnd}
      onpointercancel={handleBottomSwipeEnd}
      ontouchstart={handleBottomTouchStart}
      ontouchmove={handleBottomTouchMove}
      ontouchend={handleBottomTouchEnd}
      ontouchcancel={handleBottomTouchEnd}
    ></div>
  </div>

  {#if searchMatchBarVisible}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={searchMatchBar}
      id="reader-search-match-bar"
      class="reader-search-bar z-30 preset-filled-surface-50-950"
      inert={hasOpenReaderPanel()}
      role="region"
      aria-label={t('reader.search.matchBarAriaLabel')}
      use:observeScrollableRegion={{
        ariaLabel: t('reader.search.matchBarAriaLabel'),
        preserveRegion: true,
      }}
      onkeydown={(event) => {
        if (searchMatchBar) {
          forwardDialogScrollKey(event, searchMatchBar);
        }
      }}
      onfocusin={(event) => {
        if (
          searchMatchBar &&
          event.target instanceof HTMLElement &&
          event.target !== searchMatchBar &&
          searchMatchBar.contains(event.target)
        ) {
          alignNonCardControlInContainer(searchMatchBar, event.target);
        }
      }}
    >
      <div class="reader-search-bar-inner">
        <div class="reader-search-bar-status">
          <span class="reader-search-bar-query" dir="auto">{activeSearchQuery}</span>
          {#if activeSearchMatch}
            {@const summary = formatActiveSearchSummary(activeSearchMatch, activeSearchStep)}
            {@const parts = splitBdiToken(summary, searchResultSectionLabel(activeSearchMatch))}
            <span class="reader-search-bar-meta" dir="ltr">
              {#if parts}
                {parts.prefix}<bdi>{parts.token}</bdi>{parts.suffix}
              {:else}
                {summary}
              {/if}
            </span>
          {/if}
        </div>
        <p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {searchStatusAnnouncement}
        </p>
        <div class="reader-search-bar-actions">
          <button
            class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11 min-w-11"
            type="button"
            disabled={searchStepping}
            aria-label={t('reader.search.previousMatchAriaLabel')}
            title={t('reader.search.previousMatchAriaLabel')}
            onclick={() => void stepActiveSearch('prev')}
          >
            <span dir="ltr">{t('reader.search.previousMatch')}</span>
          </button>
          <button
            class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11 min-w-11"
            type="button"
            aria-label={t('reader.search.allResultsAriaLabel')}
            title={t('reader.search.allResultsAriaLabel')}
            aria-controls="reader-search"
            onclick={openAllSearchResults}
          >
            <span dir="ltr">{t('reader.search.findAll')}</span>
          </button>
          <button
            bind:this={nextMatchButton}
            class="btn btn-sm preset-tonal-surface active-mode min-h-11 min-w-11"
            type="button"
            disabled={searchStepping}
            aria-label={t('reader.search.nextMatchAriaLabel')}
            title={t('reader.search.nextMatchAriaLabel')}
            onclick={() => void stepActiveSearch('next')}
          >
            <span dir="ltr">{t('reader.search.nextMatch')}</span>
          </button>
          <button
            class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11 min-w-11"
            type="button"
            disabled={!searchReturnTarget}
            aria-label={t('reader.search.returnBeforeSearchAriaLabel')}
            title={t('reader.search.returnBeforeSearchAriaLabel')}
            onclick={() => void returnBeforeSearch()}
          >
            <span dir="ltr">{t('reader.search.returnBeforeSearch')}</span>
          </button>
          <button
            class="btn btn-sm preset-tonal-surface preset-outlined-surface-300-700 min-h-11 min-w-11"
            type="button"
            aria-label={t('reader.search.closeMatchBarAriaLabel')}
            title={t('reader.search.closeMatchBarAriaLabel')}
            onclick={closeSearchMatchBar}
          >
            <span dir="ltr">{t('reader.search.closeMatchBar')}</span>
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if activeFootnote && footnoteLayout}
    <aside
      bind:this={footnotePopoverElement}
      class="reader-footnote-popover"
      class:reader-footnote-popover-above={footnoteLayout.placement === 'above'}
      data-placement={footnoteLayout.placement}
      role="note"
      aria-label={activeFootnote.label
        ? t('reader.footnote.ariaLabel', { label: activeFootnote.label })
        : t('reader.footnote.ariaLabelDefault')}
      tabindex="-1"
      style:left={`${footnoteLayout.left}px`}
      style:top={`${footnoteLayout.top}px`}
      style:width={`${footnoteLayout.width}px`}
      style:max-height={`${footnoteLayout.maxHeight}px`}
      style:--footnote-caret-left={`${footnoteLayout.caretLeft}px`}
      transition:motionFade={{ duration: 120 }}
    >
      <div class="reader-footnote-caret" aria-hidden="true"></div>
      <div class="reader-footnote-body" use:mountSanitizedFootnoteHtml={activeFootnote.html}></div>
      <div class="reader-footnote-footer">
        <button
          type="button"
          class="reader-footnote-action reader-footnote-jump"
          onclick={jumpToActiveFootnote}
        >
          {t('reader.footnote.jumpToNote')}
        </button>
        <button
          type="button"
          class="reader-footnote-action reader-footnote-close"
          onclick={() => dismissFootnotePopover(true)}
        >
          {t('reader.footnote.close')}
        </button>
      </div>
    </aside>
  {/if}

  {#if activeIllustration}
    <ReaderImageViewer
      illustration={activeIllustration}
      inert={Boolean(error || pendingSyncLocation || readerConfirm)}
      onClose={closeImageViewer}
      onOutroEnd={syncInteractiveReaderFocus}
      bind:dialogElement={imageViewerDialog}
    />
  {/if}

  {#if pendingSyncLocation}
    <div
      class="reader-alert-backdrop fixed inset-0 z-40 grid place-items-center bg-black/55"
      role="presentation"
      inert={Boolean(error)}
      transition:motionFade={{ duration: 120 }}
      onoutroend={syncInteractiveReaderFocus}
      onclick={(event) => event.target === event.currentTarget && closeSyncConfirmation()}
    >
      <div
        bind:this={syncConfirmationPanel}
        class="reader-alert-card card preset-filled-surface-50-950 preset-outlined-surface-300-700 flex max-h-full min-w-0 w-full max-w-sm flex-col overflow-hidden shadow-xl"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="reader-sync-confirm-title"
        aria-describedby="reader-sync-confirm-description"
        tabindex="-1"
        onkeydown={(event) => {
          trapModalKeydown(event, syncConfirmationPanel!, () => closeSyncConfirmation());
          forwardDialogScrollKey(event, syncConfirmationBody);
        }}
        transition:motionFly={{ y: 12, duration: 150 }}
      >
        <div class="reader-alert-header shrink-0">
          <h2
            id="reader-sync-confirm-title"
            class="min-w-0 font-serif text-xl [overflow-wrap:anywhere]"
          >
            {t('reader.sync.confirmTitle')}
          </h2>
        </div>
        <div
          bind:this={syncConfirmationBody}
          class="reader-alert-body relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
          use:observeScrollableRegion={{ labelledBy: 'reader-sync-confirm-title' }}
        >
          <div class="reader-alert-content min-w-0">
            <p
              id="reader-sync-confirm-description"
              class="min-w-0 text-sm text-surface-700-300 [overflow-wrap:anywhere]"
            >
              {t('reader.sync.confirmDescription')}
            </p>
          </div>
          <div
            class="reader-alert-footer preset-filled-surface-50-950 flex flex-wrap justify-end gap-2"
          >
            <button
              class="btn btn-multiline min-h-11 preset-tonal-surface"
              type="button"
              disabled={resolvingSyncStay}
              onclick={() => void staySyncLocation()}
            >
              {t('reader.sync.stayHere')}
            </button>
            <button
              class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
              type="button"
              onclick={() => void confirmSyncLocation()}
            >
              {t('reader.sync.goToLatest')}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  {#if readerConfirm}
    {#if readerConfirm.kind === 'delete-annotation'}
      {@const targetAnnotation = readerConfirm.annotation}
      <ConfirmDialog
        bind:dialogElement={readerConfirmPanel}
        title={targetAnnotation.note
          ? t('reader.annotations.deleteHighlightAndNoteTitle')
          : t('reader.annotations.deleteHighlightTitle')}
        description={targetAnnotation.note
          ? t('reader.annotations.deleteHighlightAndNoteBody')
          : t('reader.annotations.deleteHighlightBody')}
        confirmLabel={t('reader.annotations.deleteHighlightConfirm')}
        inert={Boolean(error)}
        zIndexClass="z-40"
        opener={readerConfirm.opener}
        fallbackFocus={() => annotationsPanel ?? readerToolbar ?? topRevealButton}
        onCancel={cancelReaderConfirm}
        onConfirm={() => confirmDeleteAnnotation(targetAnnotation)}
      >
        <blockquote
          class="rounded-md preset-tonal-surface p-2.5 text-xs italic text-surface-950-50"
        >
          {t('reader.annotations.previewExcerpt', {
            excerpt: previewText(targetAnnotation.excerpt, 180),
          })}
        </blockquote>
        {#if targetAnnotation.note}
          <p class="rounded-md preset-tonal-surface p-2.5 text-xs text-surface-800-200">
            {t('reader.annotations.previewNote', {
              note: previewText(targetAnnotation.note, 220),
            })}
          </p>
        {/if}
      </ConfirmDialog>
    {:else if readerConfirm.kind === 'define-word'}
      <ReaderDictionaryDialog
        bind:dialogElement={readerConfirmPanel}
        term={readerConfirm.term}
        define={lookUpDefinition}
        allowOnline={allowOnlineDictionary}
        inert={Boolean(error)}
        opener={readerConfirm.opener}
        fallbackFocus={() => readerToolbar ?? topRevealButton}
        onClose={cancelReaderConfirm}
      />
    {:else if readerConfirm.kind === 'open-external-link'}
      {@const targetLink = readerConfirm}
      <ConfirmDialog
        bind:dialogElement={readerConfirmPanel}
        title={t('reader.externalLink.title')}
        description={t('reader.externalLink.body', { host: targetLink.host })}
        confirmLabel={t('reader.externalLink.confirm')}
        inert={Boolean(error)}
        zIndexClass="z-40"
        opener={targetLink.opener}
        fallbackFocus={() => readerToolbar ?? topRevealButton}
        onCancel={cancelReaderConfirm}
        onConfirm={() => confirmExternalLink(targetLink.url)}
      >
        <p
          class="rounded-md preset-tonal-surface p-2.5 text-xs break-all text-surface-800-200"
          dir="ltr"
        >
          {targetLink.url}
        </p>
      </ConfirmDialog>
    {:else}
      {@const targetBookmark = readerConfirm.bookmark}
      {@const targetSource = readerConfirm.source}
      {@const targetOpener = readerConfirm.opener}
      <ConfirmDialog
        bind:dialogElement={readerConfirmPanel}
        title={t('reader.bookmarks.deleteConfirmTitle')}
        description={t('reader.bookmarks.deleteConfirmBody', {
          label: previewText(targetBookmark.label, 120),
        })}
        confirmLabel={t('reader.bookmarks.deleteConfirmAction')}
        inert={Boolean(error)}
        zIndexClass="z-40"
        opener={targetOpener}
        fallbackFocus={() =>
          bookmarksPanel ?? cornerBookmarkButton ?? readerToolbar ?? topRevealButton}
        onCancel={cancelReaderConfirm}
        onConfirm={() => confirmDeleteBookmark(targetBookmark, targetSource, targetOpener)}
      />
    {/if}
  {/if}

  {#if error}
    <div
      class="reader-alert-backdrop fixed inset-0 z-40 grid place-items-center bg-black/55"
      role="presentation"
      transition:motionFade={{ duration: 120 }}
      onoutroend={syncInteractiveReaderFocus}
      onclick={(event) => {
        if (event.target === event.currentTarget && canDismissError()) dismissError();
      }}
    >
      <div
        bind:this={errorPanel}
        class="reader-alert-card card preset-tonal-error flex max-h-full min-w-0 w-full max-w-sm flex-col overflow-hidden text-center shadow-xl"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="reader-error-title"
        aria-describedby="reader-error-description"
        tabindex="-1"
        onkeydown={(event) => {
          trapModalKeydown(event, errorPanel!, handleErrorDialogClose);
          forwardDialogScrollKey(event, errorPanelBody);
        }}
        transition:motionFly={{ y: 12, duration: 150 }}
      >
        <div class="reader-alert-header shrink-0">
          <h2 id="reader-error-title" class="min-w-0 font-serif text-xl [overflow-wrap:anywhere]">
            {startupOpenFailed ? t('reader.error.unableToOpen') : t('reader.error.readerProblem')}
          </h2>
        </div>
        <div
          bind:this={errorPanelBody}
          class="reader-alert-body relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
          use:observeScrollableRegion={{ labelledBy: 'reader-error-title' }}
        >
          <div class="reader-alert-content min-w-0">
            <p
              id="reader-error-description"
              class="min-w-0 text-sm [overflow-wrap:anywhere]"
              aria-live="polite"
              aria-atomic="true"
            >
              {error}
            </p>
          </div>
          <div class="reader-alert-footer preset-tonal-error flex flex-wrap justify-center gap-3">
            {#if canDismissError()}
              <button
                class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
                type="button"
                onclick={dismissError}
              >
                {t('common.dismiss')}
              </button>
            {/if}
            {#if startupOpenFailed && onRetryDownload}
              <button
                class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
                type="button"
                disabled={retryingReader}
                onclick={() => void retryReaderOpen()}
              >
                {retryingReader
                  ? t('reader.error.retryingDownload')
                  : t('reader.error.retryDownload')}
              </button>
            {/if}
            <button
              class="btn btn-multiline min-h-11 preset-filled-error-500"
              type="button"
              onclick={requestBack}
            >
              {t('common.back')}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}
</main>

<style>
  .reader-shell {
    position: fixed;
    inset: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--reader-background);
    color: var(--reader-text);
    color-scheme: light;
    touch-action: pan-y;
    user-select: none;
    --reader-background: var(--color-surface-50);
    --reader-text: var(--color-surface-950);
    --reader-bar-bg: var(--color-surface-50);
    --reader-overlay-top: color-mix(in oklab, var(--reader-background) 92%, transparent);
    --reader-overlay-bottom: color-mix(in oklab, var(--reader-background) 92%, transparent);
    --reader-bar-text: color-mix(in oklab, var(--color-surface-950) 50%, oklch(0 0 0));
    --reader-inset-top: max(env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
    --reader-inset-right: max(env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    --reader-inset-bottom: max(
      env(safe-area-inset-bottom, 0px),
      var(--safe-area-inset-bottom, 0px)
    );
    --reader-inset-left: max(env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
    --reader-safe-top: max(0.5rem, var(--reader-inset-top));
    --reader-safe-right: max(1rem, var(--reader-inset-right));
    --reader-safe-bottom: max(1rem, var(--reader-inset-bottom));
    --reader-safe-left: max(1rem, var(--reader-inset-left));
    --reader-bottom-gutter: 3rem;
    --reader-progress-height: 0.375rem;
  }

  .reader-shell[data-axis='vertical']:not([data-flow='scrolled']),
  .reader-shell[data-axis='vertical']:not([data-flow='scrolled']) .reader-top-reveal {
    touch-action: pan-x;
  }

  .reader-stage {
    position: relative;
    flex: 1 1 0%;
    min-height: 0;
    width: 100%;
  }

  .reader-dimming-overlay {
    position: absolute;
    inset: 0;
    z-index: 15;
    pointer-events: none;
  }

  /*
   * Reading chrome stacked above the dimming overlay (the reading-details footer,
   * progress bar, corner chips and the link-excursion return pill, which stays up for
   * the whole excursion) dims by the same amount: brightness(1 - a) matches
   * compositing a rgba(0, 0, 0, a) layer over it, including whatever the dimmed page
   * shows through translucent backgrounds. Filters do not change hit testing, so taps
   * still land. Reader controls, panels and banners stay undimmed.
   */
  .reader-shell[data-dimmed='true']
    :is(
      footer.reader-bottom:not(.reader-controls-bottom),
      .reader-progress,
      .reader-bookmark-corner,
      .reader-progress-reveal,
      .reader-link-return
    ) {
    filter: brightness(var(--reader-dimming-brightness, 1));
  }

  .reader-shell[data-search-docked='true'] .reader-stage {
    --reader-safe-bottom: 4px;
    --reader-bottom-gutter: 48px;
  }

  .reader-viewport {
    position: absolute;
    /* Pinned while the status bar is revealed with the controls (see status-bar-reveal.ts). */
    top: var(--reader-viewport-top, var(--reader-safe-top));
    right: var(--reader-inset-right);
    bottom: calc(var(--reader-safe-bottom) + var(--reader-bottom-gutter));
    left: var(--reader-inset-left);
    display: flex;
    justify-content: center;
    overflow: hidden;
    width: auto;
    height: auto;
    min-width: 0;
    max-width: none;
    contain: layout paint;
    background: var(--reader-background);
  }

  .reader-viewport :global(.epub-container) {
    position: relative !important;
    flex: 0 0 auto;
    margin-inline: auto;
    height: 100% !important;
    max-width: 100% !important;
    overflow: hidden !important;
  }

  .reader-shell[data-flow='scrolled'] .reader-viewport :global(.epub-container) {
    overflow-x: hidden !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior-y: contain;
  }

  .reader-shell[data-flow='scrolled'] .reader-viewport :global(.epub-view + .epub-view) {
    border-top: 1px solid color-mix(in oklab, var(--reader-text) 14%, transparent);
    margin-top: 1.5rem;
    padding-top: 1.5rem;
  }

  .reader-viewport :global(.epub-view > svg) {
    z-index: 0;
  }

  .reader-viewport :global(.epub-view > iframe) {
    position: relative;
    z-index: 1;
    background: transparent !important;
  }

  .reader-viewport :global(iframe) {
    display: block;
    border: 0 !important;
  }

  /* Mirrors SEPIA_READER_TOKENS and SEPIA_CHROME_TOKENS in src/lib/reader/color-contrast.ts.
     The surface ramp makes every surface preset inside the reader warm, whatever the app theme. */
  .reader-shell[data-mode='sepia'] {
    --reader-background: #fbf0dc;
    --reader-text: #5b4636;
    --reader-bar-bg: #fbf0dc;
    --reader-bar-text: #5b4636;
    --color-surface-50: #efe2c8;
    --color-surface-100: #e9dabd;
    --color-surface-200: #e6d5b5;
    --color-surface-300: #d9c4a0;
    --color-surface-400: #c4aa83;
    --color-surface-500: #a68b68;
    --color-surface-600: #8f7a63;
    --color-surface-700: #76604b;
    --color-surface-800: #6a5442;
    --color-surface-900: #614c3b;
    --color-surface-950: #5b4636;
    --control-border: color-mix(in oklab, #5b4636 55%, transparent);
  }

  .reader-shell[data-mode='dark'] {
    color-scheme: dark;
    --reader-background: var(--color-surface-950);
    --reader-text: var(--color-surface-50);
    --reader-bar-bg: var(--color-surface-950);
    --reader-overlay-top: color-mix(in oklab, var(--reader-background) 92%, transparent);
    --reader-overlay-bottom: color-mix(in oklab, var(--reader-background) 92%, transparent);
    --reader-bar-text: color-mix(in oklab, var(--color-surface-50) 50%, oklch(1 0 0));
  }

  .reader-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(
      to bottom,
      var(--reader-overlay-top),
      transparent 18%,
      transparent 78%,
      var(--reader-overlay-bottom)
    );
  }

  .reader-overlay-modal {
    position: fixed;
    inset: 0;
  }

  :global([data-theme='eink']) .reader-overlay {
    background: none;
  }

  .tap-zones {
    position: absolute;
    z-index: 10;
    inset: var(--reader-safe-top) 0 var(--reader-safe-bottom) 0;
    display: grid;
    grid-template-columns: 25fr 33fr 42fr;
    pointer-events: none;
  }

  .reader-shell[data-direction='rtl'] .tap-zones[data-tap-zones='right-handed'],
  .reader-shell:not([data-direction='rtl']) .tap-zones[data-tap-zones='left-handed'] {
    grid-template-columns: 42fr 33fr 25fr;
  }

  .tap-zones[data-tap-zones='top-bottom'] {
    grid-template-columns: 1fr;
    grid-template-rows: 30fr 40fr 30fr;
  }

  .tap-zones[data-tap-zones='left-right'] {
    grid-template-columns: 35fr 30fr 35fr;
  }

  .tap-zones[data-tap-zones='disabled'] {
    grid-template-columns: 1fr;
  }

  .tap-zones button:nth-child(2) {
    height: 65%;
    align-self: start;
  }

  .tap-zones[data-tap-zones='top-bottom'] button:nth-child(2),
  .tap-zones[data-tap-zones='left-right'] button:nth-child(2) {
    height: auto;
    align-self: stretch;
  }

  .tap-zones-preview {
    position: relative;
    height: 7.5rem;
    width: 100%;
    overflow: hidden;
    border-radius: var(--radius-container, 0.75rem);
    border: 1px solid var(--control-border);
    background: var(--color-surface-50-950);
    pointer-events: none;
    user-select: none;
  }

  .tap-zones-preview-label {
    font-size: 0.75rem;
    font-weight: 500;
    line-height: 1rem;
    letter-spacing: 0.01em;
  }

  .tap-zones-preview-hint {
    font-size: 0.75rem;
    line-height: 1rem;
    color: var(--color-surface-600-400);
  }

  .tap-zones-preview-disabled {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    height: 100%;
    width: 100%;
    background: var(--color-surface-100-900);
    color: var(--color-surface-800-200);
  }

  .tap-zones-preview-vertical {
    display: grid;
    grid-template-rows: 30fr 40fr 30fr;
    height: 100%;
    width: 100%;
  }

  .tap-zones-preview-band {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .tap-zones-preview-band.is-previous {
    background: color-mix(in oklab, var(--color-tertiary-500) 14%, var(--color-surface-50-950));
    color: var(--color-tertiary-800-200);
    border-bottom: 1px solid var(--control-border);
  }

  .tap-zones-preview-band.is-menu {
    background: var(--color-surface-100-900);
    color: var(--color-surface-800-200);
    border-bottom: 1px solid var(--control-border);
  }

  .tap-zones-preview-band.is-next {
    background: color-mix(in oklab, var(--color-primary-500) 14%, var(--color-surface-50-950));
    color: var(--color-primary-800-200);
  }

  .tap-zones-preview-columns {
    display: grid;
    grid-template-columns: 35fr 30fr 35fr;
    height: 100%;
    width: 100%;
  }

  .tap-zones-preview-columns > .tap-zones-preview-band {
    border-bottom: 0;
  }

  .tap-zones-preview-columns > .tap-zones-preview-band:not(:last-child) {
    border-right: 1px solid var(--control-border);
  }

  .tap-zones-preview-horizontal {
    display: flex;
    height: 100%;
    width: 100%;
  }

  .tap-zones-preview-horizontal.is-mirrored {
    flex-direction: row-reverse;
  }

  .tap-zones-preview-prev-strip {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28%;
    height: 100%;
    background: color-mix(in oklab, var(--color-tertiary-500) 14%, var(--color-surface-50-950));
    color: var(--color-tertiary-800-200);
    border-right: 1px solid var(--control-border);
  }

  .tap-zones-preview-horizontal.is-mirrored .tap-zones-preview-prev-strip {
    border-right: 0;
    border-left: 1px solid var(--control-border);
  }

  .tap-zones-preview-next-region {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 72%;
    height: 100%;
    background: color-mix(in oklab, var(--color-primary-500) 14%, var(--color-surface-50-950));
    color: var(--color-primary-800-200);
  }

  .tap-zones-preview-menu-cutout {
    position: absolute;
    top: 0;
    left: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 46%;
    height: 45%;
    background: var(--color-surface-100-900);
    color: var(--color-surface-800-200);
    border-right: 1px solid var(--control-border);
    border-bottom: 1px solid var(--control-border);
    border-bottom-right-radius: 0.5rem;
  }

  .tap-zones-preview-horizontal.is-mirrored .tap-zones-preview-menu-cutout {
    left: auto;
    right: 0;
    border-right: 0;
    border-left: 1px solid var(--control-border);
    border-bottom-right-radius: 0;
    border-bottom-left-radius: 0.5rem;
  }

  .tap-zones-preview-next-label {
    margin-top: 1.25rem;
    margin-left: 1.5rem;
  }

  .tap-zones-preview-horizontal.is-mirrored .tap-zones-preview-next-label {
    margin-left: 0;
    margin-right: 1.5rem;
  }

  .reader-top-reveal {
    position: absolute;
    z-index: 11;
    top: 0;
    left: 0;
    right: 0;
    height: var(--reader-safe-top);
    min-height: 0;
    padding: 0;
    border: 0;
    background: transparent;
    pointer-events: auto;
    -webkit-tap-highlight-color: transparent;
    touch-action: pan-y;
  }

  .reader-top-reveal:focus-visible {
    outline: none;
    box-shadow: none;
  }

  .reader-top-reveal:focus-visible::after {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: max(var(--reader-safe-top), 2.75rem);
    pointer-events: none;
    outline: 3px solid var(--focus-ring-outer, currentColor);
    outline-offset: -5px;
    box-shadow: inset 0 0 0 2px var(--focus-ring-inner, transparent);
  }

  .reader-bookmark-corner {
    position: absolute;
    top: var(--reader-safe-top);
    inset-inline-end: max(0.75rem, var(--reader-inset-right));
    z-index: 19;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 3rem;
    min-height: 3rem;
    padding: 0.5rem;
    border-radius: var(--radius-base, 0.5rem);
    border: 1px solid var(--control-border);
    background: color-mix(in oklab, var(--reader-background) 86%, transparent);
    color: var(--reader-text);
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    transition:
      top 140ms ease,
      background-color 120ms ease,
      border-color 120ms ease;
  }

  .reader-bookmark-corner:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .reader-bookmark-corner.controls-open {
    top: calc(var(--reader-safe-top) + 3.5rem);
  }

  @media (max-width: 22.75rem) {
    .reader-bookmark-corner.controls-open {
      top: calc(var(--reader-safe-top) + 6.75rem);
    }
  }

  .reader-bookmark-corner.is-bookmarked {
    border: 2px solid var(--reader-text);
    background: var(--reader-text);
    color: var(--reader-background);
    --tw-inset-ring-shadow: inset 0 0 0 2px var(--reader-background);
    box-shadow:
      var(--tw-inset-ring-shadow),
      0 2px 6px hsl(0 0% 0% / 0.18);
  }

  .reader-bookmark-corner-icon {
    width: 1.375rem;
    height: 1.375rem;
    flex: 0 0 auto;
  }

  .reader-toolbar-marks-active .reader-toolbar-label {
    font-weight: 700;
    text-decoration: underline;
    text-underline-offset: 0.18em;
  }

  .reader-bottom-reveal {
    position: absolute;
    z-index: 11;
    left: 0;
    right: 0;
    bottom: 0;
    height: max(2.5rem, calc(var(--reader-inset-bottom) + 1.5rem));
    border: 0;
    background: transparent;
    -webkit-tap-highlight-color: transparent;
    touch-action: none;
  }

  .tap-zones button {
    border: 0;
    background: transparent;
    -webkit-tap-highlight-color: transparent;
  }

  .tap-zones button:focus-visible {
    outline-offset: -5px;
    box-shadow: inset 0 0 0 2px var(--focus-ring-inner, transparent);
  }

  .reader-overlay {
    z-index: 20;
  }

  .reader-bar {
    pointer-events: auto;
  }

  .reader-bar {
    position: absolute;
    left: 0;
    right: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding-inline-start: var(--reader-safe-left);
    padding-inline-end: var(--reader-safe-right);
    background: var(--reader-bar-bg);
    color: var(--reader-bar-text);
  }

  .reader-top {
    top: 0;
    padding-top: max(0.375rem, var(--reader-inset-top));
    padding-bottom: 0.375rem;
    border-bottom: 1px solid var(--control-border);
  }

  .reader-scrubber-panel {
    display: grid;
    width: 100%;
    min-width: 0;
    gap: 0.25rem;
  }

  .reader-scrubber-meta {
    display: flex;
    min-width: 0;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .reader-shell[data-direction='rtl'] .reader-scrubber-meta {
    flex-direction: row-reverse;
  }

  .reader-shell[data-direction='rtl'] .reader-scrubber-chapter {
    text-align: right;
  }

  .reader-jump-location {
    display: flex;
    align-items: baseline;
    justify-content: flex-start;
    text-align: left;
  }

  .reader-jump-progress-header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: flex-start;
    gap: 0.25rem;
    width: 100%;
  }

  .reader-shell[data-direction='rtl'] .reader-jump-location,
  .reader-shell[data-direction='rtl'] .reader-jump-progress-header {
    justify-content: flex-end;
    text-align: right;
  }

  .reader-scrubber-meta button,
  .reader-link-return {
    min-width: 2.75rem;
    min-height: 2.75rem;
  }

  .reader-scrubber-meta button {
    min-width: min(100%, 2.75rem);
    max-width: 100%;
    flex-shrink: 1;
    height: auto;
    white-space: normal;
  }

  .reader-scrubber-range {
    width: 100%;
    min-width: 2.75rem;
    min-height: 2.75rem;
    touch-action: pan-x;
    cursor: pointer;
  }

  .reader-toolbar {
    container-type: inline-size;
    display: block;
    min-width: 0;
    width: 100%;
  }

  .reader-toolbar-actions {
    display: grid;
    min-width: 0;
    width: 100%;
    grid-template-columns: repeat(auto-fit, minmax(44px, 1fr));
    grid-template-columns: repeat(auto-fit, minmax(min(100%, max(44px, 2.75rem)), 1fr));
    gap: 0.25rem;
  }

  .reader-toolbar-actions :global(button) {
    min-width: 44px;
    min-width: min(100%, max(44px, 2.75rem));
    min-height: 44px;
    min-height: max(44px, 2.75rem);
    width: 100%;
    padding-inline: 0.5rem;
    overflow: hidden;
  }

  .reader-toolbar-label {
    display: none;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reader-toolbar-icon {
    display: block;
    width: 1.25rem;
    height: 1.25rem;
    flex: 0 0 auto;
    margin-inline: auto;
  }

  .reader-toolbar-icon-always {
    display: block;
  }

  .reader-toolbar-title {
    display: none;
    min-width: 0;
    max-width: 14rem;
    flex: 0 1 14rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: center;
    font-size: 0.875rem;
    font-weight: 700;
    color: var(--reader-bar-text);
  }

  @media (max-height: 28rem) {
    .reader-toolbar-actions {
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 48px), 1fr));
    }

    .reader-toolbar-actions :global(button) {
      min-width: min(100%, 48px);
      min-height: 48px;
      padding-block: 0.25rem;
    }

    .reader-shell[data-search-docked='true'] .reader-stage {
      --reader-safe-bottom: 2px;
      --reader-bottom-gutter: 50px;
    }

    .reader-shell[data-search-docked='true'] .reader-progress-reveal {
      bottom: 2px;
      min-width: 48px;
      min-height: 48px;
    }
  }

  @container (min-width: 64rem) {
    .reader-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem 0.75rem;
    }

    .reader-toolbar-actions {
      flex: 1 1 36rem;
      grid-template-columns: repeat(auto-fit, minmax(6rem, 1fr));
      gap: 0.5rem;
    }

    .reader-toolbar-actions :global(button) {
      padding-inline: 0.75rem;
    }

    .reader-toolbar-label {
      display: inline;
    }

    .reader-toolbar-icon:not(.reader-toolbar-icon-always) {
      display: none;
    }

    .reader-toolbar-icon-always {
      margin-inline: 0;
    }

    .reader-toolbar-title {
      display: block;
    }
  }

  .reader-bottom-overlays {
    position: absolute;
    inset-inline: 0;
    bottom: calc(var(--reader-progress-height) + max(3rem, var(--reader-inset-bottom) + 2.75rem));
    z-index: 30;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    pointer-events: none;
  }

  .reader-bottom-overlays-with-controls {
    bottom: calc(
      var(--reader-progress-height) + max(0.375rem, var(--reader-inset-bottom)) + 6.75rem
    );
  }

  .reader-bottom-overlays > * {
    pointer-events: auto;
  }

  .reader-bottom-overlays[inert] {
    visibility: hidden;
  }

  .reader-bottom {
    position: relative;
    width: 100%;
    justify-content: space-between;
    padding-block: 0.25rem;
    border-top: 1px solid var(--control-border);
  }

  /* Reading-details footer: plain text in the reading mode's own colors (no pills). */
  .reader-footer-item {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    min-height: 2.75rem;
    padding-inline: 0.5rem;
    border: 0;
    border-radius: 0.375rem;
    background: transparent;
    color: var(--reader-bar-text);
    font: inherit;
    font-size: 0.75rem;
    line-height: 1rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .reader-footer-left {
    flex: 1 1 auto;
    justify-content: flex-start;
    margin-inline-start: -0.5rem;
    text-align: start;
  }

  .reader-footer-right {
    flex: 0 0 auto;
    margin-inline-end: -0.5rem;
  }

  .reader-footer-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  button.reader-footer-item {
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  @media (hover: hover) {
    button.reader-footer-item:hover {
      background: color-mix(in oklab, var(--reader-bar-text) 10%, transparent);
    }
  }

  button.reader-footer-item:focus-visible {
    outline: 2px solid var(--reader-bar-text);
    outline-offset: -2px;
  }

  .reader-shell[data-direction='rtl'] .reader-bottom:not(.reader-controls-bottom) {
    flex-direction: row-reverse;
  }

  /*
   * Subtle reading details: small muted text in the bottom margin under the page, with
   * no band. It hangs below the overlay stack (whose bottom edge sits under the page
   * viewport) on the same row as the progress-reveal chip, above the safe-area inset
   * and the progress bar, so it never covers page text.
   */
  .reader-bottom-subtle {
    position: absolute;
    top: 100%;
    padding-block: 0;
    border-top: 0;
    background: transparent;
    box-shadow: none;
    /* Let taps reach the progress-reveal chip beneath the empty part of the row. */
    pointer-events: none;
  }

  .reader-bottom-subtle .reader-footer-item {
    pointer-events: auto;
    /* Washed out against the bar footer, but still AA on the page background in every
       theme and in sepia (see the subtle-footer check in themes/contrast.test.ts). */
    color: color-mix(in oklab, var(--reader-bar-text) 85%, transparent);
    font-size: min(0.75rem, calc(var(--reader-font-size, 1rem) * 0.8));
  }

  .reader-bottom-subtle.reader-bottom-beside-reveal {
    padding-right: calc(var(--reader-safe-right) + 4.75rem);
  }

  .reader-shell[data-direction='rtl'] .reader-bottom-subtle.reader-bottom-beside-reveal {
    padding-right: var(--reader-safe-right);
    padding-left: calc(var(--reader-safe-left) + 4.75rem);
  }

  .reader-controls-bottom {
    position: absolute;
    width: auto;
    bottom: calc(var(--reader-progress-height) + max(0.375rem, var(--reader-inset-bottom)));
    padding-block: 0.5rem;
  }

  .reader-link-return {
    align-self: flex-end;
    margin-inline-end: var(--reader-safe-right);
    max-width: calc(100% - var(--reader-safe-left) - var(--reader-safe-right));
  }

  .reader-shell[data-direction='rtl'] .reader-link-return {
    align-self: flex-start;
    margin-inline-start: var(--reader-safe-left);
    margin-inline-end: 0;
    flex-direction: row-reverse;
  }

  .reader-search-bar {
    flex: 0 0 auto;
    width: 100%;
    max-height: min(38vh, 156px);
    max-height: min(38dvh, 156px);
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scroll-padding-block: 6px;
    border-top: 1px solid var(--control-border);
    background: var(--reader-bar-bg);
    color: var(--reader-text);
    padding: 6px max(12px, var(--reader-inset-right)) max(6px, var(--reader-inset-bottom))
      max(12px, var(--reader-inset-left));
  }

  .reader-search-bar[inert] {
    visibility: hidden;
  }

  .reader-search-bar-inner {
    width: min(44rem, 100%);
    min-width: 0;
    margin-inline: auto;
  }

  .reader-search-bar-status {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 2px 12px;
    margin-bottom: 4px;
    padding-inline: 2px;
    font-size: min(0.75rem, 15px);
    line-height: 1.25;
  }

  .reader-shell[data-direction='rtl'] .reader-search-bar-status {
    flex-direction: row-reverse;
  }

  .reader-search-bar-query {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 700;
  }

  .reader-search-bar-meta {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.85;
  }

  .reader-search-bar-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: stretch;
    justify-content: center;
    min-width: 0;
    gap: 4px;
  }

  .reader-shell[data-direction='rtl'] .reader-search-bar-actions {
    flex-direction: row-reverse;
  }

  .reader-search-bar-actions > button {
    flex: 1 1 auto;
    min-width: 44px;
    max-width: 100%;
    min-height: 44px;
    height: auto;
    padding: 4px 8px;
    font-size: min(0.8125rem, 16px);
    line-height: 1.2;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  @media (max-height: 28rem) {
    .reader-search-bar {
      max-height: min(45vh, 136px);
      max-height: min(45dvh, 136px);
      padding-top: 4px;
      padding-bottom: max(4px, var(--reader-inset-bottom));
    }

    .reader-search-bar-actions > button {
      flex: 1 1 0;
      min-width: 48px;
      min-height: 48px;
      padding: 4px 6px;
    }
  }

  .reader-search-mark {
    border-radius: 0.1875rem;
    padding-inline: 0.125rem;
    font-weight: 700;
    background: color-mix(in oklab, var(--color-warning-500) 28%, transparent);
    color: inherit;
    box-shadow: inset 0 -2px 0 0 var(--color-warning-600-400, currentColor);
  }

  .reader-banner {
    max-width: calc(100% - var(--reader-safe-left) - var(--reader-safe-right));
  }

  .reader-alert-backdrop {
    grid-template-rows: minmax(0, 1fr);
    padding: max(16px, var(--reader-inset-top)) max(16px, var(--reader-inset-right))
      max(16px, var(--reader-inset-bottom)) max(16px, var(--reader-inset-left));
  }

  .reader-alert-card {
    max-height: 88vh;
    max-height: 88dvh;
  }

  .reader-alert-header {
    padding: 20px 20px 12px;
  }

  .reader-alert-body {
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scroll-padding-block: 8px;
    border-bottom-left-radius: inherit;
    border-bottom-right-radius: inherit;
  }

  .reader-alert-content {
    padding: 0 20px 12px;
  }

  .reader-alert-footer {
    position: sticky;
    bottom: 0;
    padding: 12px 20px 20px;
  }

  .reader-alert-body:global([data-scroll-fade-bottom='true']) .reader-alert-footer {
    box-shadow: 0 -10px 10px -8px var(--scrollable-region-fade-color);
  }

  @media (max-width: 25rem) {
    .reader-alert-backdrop {
      padding-inline-start: max(12px, var(--reader-inset-left));
      padding-inline-end: max(12px, var(--reader-inset-right));
    }

    .reader-alert-header {
      padding: 16px 16px 10px;
    }

    .reader-alert-content {
      padding: 0 16px 10px;
    }

    .reader-alert-footer {
      position: static;
      padding: 10px 16px 16px;
      box-shadow: none;
    }
  }

  @media (max-height: 30rem) {
    .reader-alert-backdrop {
      padding: max(6px, var(--reader-inset-top)) max(12px, var(--reader-inset-right))
        max(6px, var(--reader-inset-bottom)) max(12px, var(--reader-inset-left));
    }

    .reader-alert-card {
      max-height: 100%;
    }

    .reader-alert-header {
      padding: 8px 16px;
    }

    .reader-alert-header :global(h2) {
      font-size: 1.25rem;
      line-height: 1.25;
    }

    .reader-alert-content {
      padding: 0 16px 8px;
    }

    .reader-alert-footer {
      padding: 8px 16px 12px;
    }
  }

  @media (max-height: 24rem) {
    .reader-alert-backdrop {
      padding: max(4px, var(--reader-inset-top)) max(8px, var(--reader-inset-right))
        max(4px, var(--reader-inset-bottom)) max(8px, var(--reader-inset-left));
    }

    .reader-alert-card {
      max-height: 100%;
    }

    .reader-alert-header {
      padding: 6px 12px;
    }

    .reader-alert-content {
      padding: 0 12px 8px;
    }

    .reader-alert-footer {
      position: static;
      padding: 8px 12px 12px;
      box-shadow: none;
    }
  }

  .reader-progress {
    position: absolute;
    left: var(--reader-inset-left);
    right: var(--reader-inset-right);
    bottom: 0;
    z-index: 18;
    pointer-events: none;
  }

  .reader-progress-track {
    box-sizing: border-box;
    height: var(--reader-progress-height);
    overflow: hidden;
    border-radius: 9999px;
    border: 1px solid var(--control-border);
    background: var(--progress-track-bg);
  }

  .reader-progress-fill {
    height: 100%;
    border-radius: inherit;
    background: var(--progress-fill-bg);
    transition: width 120ms linear;
  }

  .reader-progress[dir='rtl'] .reader-progress-fill {
    margin-left: auto;
  }

  /* Same reading-mode outline treatment as .reader-bookmark-corner. */
  .reader-progress-reveal {
    position: absolute;
    right: var(--reader-safe-right);
    bottom: max(0.25rem, var(--reader-inset-bottom));
    z-index: 19;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    min-width: 3rem;
    min-height: max(44px, 2.75rem);
    padding: 0.25rem 0.75rem;
    border-radius: var(--radius-base, 0.5rem);
    border: 1px solid var(--control-border);
    background: color-mix(in oklab, var(--reader-background) 86%, transparent);
    color: var(--reader-text);
    font: inherit;
    font-size: 0.875rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    transition:
      opacity 120ms ease,
      background-color 120ms ease,
      border-color 120ms ease;
  }

  .reader-shell[data-direction='rtl'] .reader-progress-reveal {
    right: auto;
    left: var(--reader-safe-left);
  }

  .reader-shell[data-search-docked='true'] .reader-progress-reveal {
    bottom: 4px;
    min-width: 44px;
    min-height: 44px;
    padding: 4px 10px;
    font-size: min(0.875rem, 16px);
  }

  .active-mode {
    border: 2px solid currentColor;
    font-weight: 600;
  }

  .reader-annotations-filters,
  .reader-bookmarks-filters {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9.5rem), 1fr));
  }

  #reader-annotations :global(.label),
  #reader-bookmarks :global(.label) {
    min-width: 0;
  }

  .reader-footnote-popover {
    position: absolute;
    z-index: 35;
    display: flex;
    flex-direction: column;
    border-radius: 0.75rem;
    border: 1px solid color-mix(in oklab, var(--reader-text) 20%, transparent);
    background: color-mix(in oklab, var(--reader-bar-bg) 94%, var(--reader-text) 6%);
    color: var(--reader-text);
    box-shadow: 0 12px 32px color-mix(in oklab, oklch(0 0 0) 28%, transparent);
    user-select: text;
    -webkit-user-select: text;
  }

  .reader-shell[data-mode='dark'] .reader-footnote-popover {
    background: color-mix(in oklab, var(--reader-bar-bg) 90%, var(--reader-text) 10%);
    border-color: color-mix(in oklab, var(--reader-text) 24%, transparent);
    box-shadow: 0 16px 36px color-mix(in oklab, oklch(0 0 0) 65%, transparent);
  }

  :global([data-theme='eink']) .reader-footnote-popover {
    background: var(--reader-background);
    border-color: var(--reader-text);
    box-shadow: none;
  }

  .reader-footnote-caret {
    position: absolute;
    left: calc(var(--footnote-caret-left, 24px) - 6px);
    top: -7px;
    width: 12px;
    height: 12px;
    background: inherit;
    border-left: 1px solid color-mix(in oklab, var(--reader-text) 20%, transparent);
    border-top: 1px solid color-mix(in oklab, var(--reader-text) 20%, transparent);
    transform: rotate(45deg);
    pointer-events: none;
  }

  .reader-shell[data-mode='dark'] .reader-footnote-caret {
    border-left-color: color-mix(in oklab, var(--reader-text) 24%, transparent);
    border-top-color: color-mix(in oklab, var(--reader-text) 24%, transparent);
  }

  :global([data-theme='eink']) .reader-footnote-caret {
    border-left-color: var(--reader-text);
    border-top-color: var(--reader-text);
  }

  .reader-footnote-popover-above .reader-footnote-caret {
    top: auto;
    bottom: -7px;
    border-left: 0;
    border-top: 0;
    border-right: 1px solid color-mix(in oklab, var(--reader-text) 20%, transparent);
    border-bottom: 1px solid color-mix(in oklab, var(--reader-text) 20%, transparent);
  }

  .reader-shell[data-mode='dark'] .reader-footnote-popover-above .reader-footnote-caret {
    border-right-color: color-mix(in oklab, var(--reader-text) 24%, transparent);
    border-bottom-color: color-mix(in oklab, var(--reader-text) 24%, transparent);
  }

  :global([data-theme='eink']) .reader-footnote-popover-above .reader-footnote-caret {
    border-right-color: var(--reader-text);
    border-bottom-color: var(--reader-text);
  }

  .reader-footnote-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    padding: 0.875rem 1rem 0.75rem;
    font-family: 'Literata Variable', Georgia, Cambria, 'Times New Roman', serif;
    font-size: 0.9375rem;
    line-height: 1.5;
    word-break: break-word;
  }

  .reader-footnote-body :global(p) {
    margin: 0;
  }

  .reader-footnote-body :global(p + p) {
    margin-top: 0.5rem;
  }

  .reader-footnote-body :global(.reader-footnote-inline-ref) {
    text-decoration: underline;
    text-decoration-style: dotted;
    text-underline-offset: 2px;
  }

  .reader-footnote-footer {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.5rem 1rem 0.625rem;
    border-top: 1px solid color-mix(in oklab, var(--reader-text) 14%, transparent);
  }

  .reader-footnote-action {
    appearance: none;
    background: transparent;
    border: 0;
    padding: 0.25rem 0.125rem;
    min-height: 2rem;
    font-size: 0.8125rem;
    font-weight: 500;
    letter-spacing: 0.01em;
    cursor: pointer;
    border-radius: 0.25rem;
    transition: opacity 120ms ease;
  }

  .reader-footnote-action:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 2px;
  }

  .reader-footnote-jump {
    color: var(--color-primary-600, currentColor);
  }

  .reader-shell[data-mode='dark'] .reader-footnote-jump {
    color: var(--color-primary-400, currentColor);
  }

  :global([data-theme='eink']) .reader-footnote-jump {
    color: var(--reader-text);
    text-decoration: underline;
  }

  .reader-footnote-close {
    color: color-mix(in oklab, var(--reader-text) 72%, transparent);
  }

  .reader-footnote-close:hover {
    color: var(--reader-text);
  }

  #reader-annotations :global(.select),
  #reader-annotations :global(.input),
  #reader-annotations :global(.textarea),
  #reader-bookmarks :global(.select),
  #reader-bookmarks :global(.input),
  #reader-bookmarks :global(.textarea) {
    width: 100%;
    min-width: 0;
    max-width: 100%;
  }
</style>
