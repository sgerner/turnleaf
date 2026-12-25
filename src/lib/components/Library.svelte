<script module lang="ts">
  import type * as DownloadSessionModule from '../downloads/download-session';
  import type * as EpubValidationModule from '../downloads/epub-validation';
  import type * as DocumentExportModule from '../native/document-export';
  import type * as NotesBackupModule from '../reader/notes-backup';
  import type * as BookOpenModule from './book-open';

  let cachedDownloadSession: typeof DownloadSessionModule | null = null;
  let cachedEpubValidation: typeof EpubValidationModule | null = null;
  let cachedBookOpen: typeof BookOpenModule | null = null;
  let downloadSessionPromise: Promise<typeof DownloadSessionModule> | null = null;
  let epubValidationPromise: Promise<typeof EpubValidationModule> | null = null;
  let bookOpenPromise: Promise<typeof BookOpenModule> | null = null;
  let notesBackupPromise: Promise<typeof NotesBackupModule> | null = null;
  let documentExportPromise: Promise<typeof DocumentExportModule> | null = null;

  function preloadDownloadSession(): Promise<typeof DownloadSessionModule> {
    if (!downloadSessionPromise) {
      const loading = import('../downloads/download-session')
        .then((module) => {
          cachedDownloadSession = module;
          return module;
        })
        .catch((error: unknown) => {
          if (downloadSessionPromise === loading) downloadSessionPromise = null;
          throw error;
        });
      downloadSessionPromise = loading;
    }
    return downloadSessionPromise;
  }

  function preloadEpubValidation(): Promise<typeof EpubValidationModule> {
    if (!epubValidationPromise) {
      const loading = import('../downloads/epub-validation')
        .then((module) => {
          cachedEpubValidation = module;
          return module;
        })
        .catch((error: unknown) => {
          if (epubValidationPromise === loading) epubValidationPromise = null;
          throw error;
        });
      epubValidationPromise = loading;
    }
    return epubValidationPromise;
  }

  function preloadBookOpen(): Promise<typeof BookOpenModule> {
    if (!bookOpenPromise) {
      const loading = import('./book-open')
        .then((module) => {
          cachedBookOpen = module;
          return module;
        })
        .catch((error: unknown) => {
          if (bookOpenPromise === loading) bookOpenPromise = null;
          throw error;
        });
      bookOpenPromise = loading;
    }
    return bookOpenPromise;
  }

  function preloadNotesBackup(): Promise<typeof NotesBackupModule> {
    if (!notesBackupPromise) {
      const loading = import('../reader/notes-backup').catch((error: unknown) => {
        if (notesBackupPromise === loading) notesBackupPromise = null;
        throw error;
      });
      notesBackupPromise = loading;
    }
    return notesBackupPromise;
  }

  function preloadDocumentExport(): Promise<typeof DocumentExportModule> {
    if (!documentExportPromise) {
      const loading = import('../native/document-export').catch((error: unknown) => {
        if (documentExportPromise === loading) documentExportPromise = null;
        throw error;
      });
      documentExportPromise = loading;
    }
    return documentExportPromise;
  }
</script>

<script lang="ts">
  import BookReadingListNeighbors from './BookReadingListNeighbors.svelte';
  import FilterCombobox from './FilterCombobox.svelte';
  import { sanitizeSynopsisToPlainText } from './book-synopsis';
  import { resolveContinueReading } from '../library/continue-reading';
  import { deriveReadingListNeighbors } from '../library/reading-list-neighbors';
  import {
    LAST_OPEN_BOOK_PREFERENCE_KEY,
    REOPEN_LAST_BOOK_PREFERENCE_KEY,
    claimLaunchReopen,
    parseLastOpenBook,
    parseReopenLastBookSetting,
    resolveReopenBook,
    serializeLastOpenBook,
  } from '../library/reopen-last-book';
  import {
    DEFAULT_READING_STATUS_FILTER,
    hasReadingProgress,
    hidesCompletedBooks,
    LEGACY_HIDE_COMPLETED_PREFERENCE_KEY,
    matchesReadingStatusFilter,
    READING_STATUS_FILTER_OPTIONS,
    READING_STATUS_PREFERENCE_KEY,
    resolveReadingStatusPreference,
    type ReadingStatusFilter,
  } from '../library/reading-status';
  import { normalizeLibrarySearch } from './library-search';
  import {
    calculateVariableVirtualWindow,
    countHighlightsInPreferences,
    estimateHighlightCardHeight,
    filterLibraryHighlights,
    flattenReadingNotesHighlights,
    groupHighlightsForMarkdownExport,
    highlightBookOptions,
    HIGHLIGHT_CARD_GAP_PX,
    type LibraryHighlightItem,
  } from './library-highlights';
  import { formatAnnotationDate } from '../reader/annotation-records';
  import LanguageSelect from './LanguageSelect.svelte';
  import { App } from '@capacitor/app';
  import { Capacitor } from '@capacitor/core';
  import { AppPrivateTransfer } from '../native/private-transfer';
  import {
    subscribeRestoredTransfer,
    type RestoredTransferEvent,
  } from '../native/restored-transfer';
  import { Network, type ConnectionStatus } from '@capacitor/network';
  import { tick, onDestroy, onMount, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { isReducedMotionActive, motionFade, motionFly } from '../a11y/motion';
  import {
    deleteSeriesFingerprint,
    getBookById,
    getBookNoteMetadata,
    getBooks,
    getReadingState,
    getReadingStatesForServer,
    getPreferences,
    getPreferencesByPrefix,
    getSeriesSyncState,
    getServer,
    getStagedReadingNotes,
    getSyncStatus,
    restoreReadingNotesBackupForCatalog,
    acceptRemoteProgress,
    acknowledgeConflictBaseline,
    bootstrapReadingBaseline,
    isBookDownloadOutdated,
    markDownloaded,
    markBookCompleted,
    removeDownload,
    removeDownloads,
    removeServer,
    reconcileBooks,
    reconcileSeriesBooks,
    saveLocalProgress,
    saveRemoteProgress,
    saveServer,
    ServerCasMismatchError,
    setPreference,
    updateSeriesTaxonomy,
    type BookRecord,
    type HeldSyncConflict,
    type RestoredBackupBookSummary,
    type SeriesFingerprint,
    type ServerConfig,
    type SyncStatus,
    type StoredReadingState,
  } from '../database/database';
  import { createTokenizedBookFileId, isServerBookDownloadPath } from '../downloads/book-paths';
  import {
    deriveShelfCatalog,
    emptyServerShelves,
    getServerShelves,
    saveServerShelves,
    updateWantToReadSeries,
    writersOfBook,
    type ServerShelvesSnapshot,
    type ServerShelvesUpdate,
    type StoredCollectionShelf,
    type StoredReadingListShelf,
  } from '../database/shelves';
  import {
    bookDownloadPath,
    cacheCover,
    clearCoverCache,
    clearDownloadedBooks,
    cleanupInterruptedEpubDownloads,
    deleteDownloadedEpub,
    deleteDownloadedEpubs,
    EPUB_DOWNLOAD_ENDPOINT,
    EpubTransferError,
    getCoverCacheStorageBytes,
    listDownloadedEpubs,
    resolveCoverCacheKey,
    verifyDownloadedEpub,
    type DownloadedBookFile,
    type DownloadedSiblingBookFile,
    type LocalBookFile,
    type SiblingEpubDownloadTarget,
  } from '../downloads/native-download';
  import { formatBookFileSize } from '../library/book-size';
  import type { EpubDownloadSession } from '../downloads/download-session';
  import {
    ANNOTATIONS_PREFERENCE_PREFIX,
    NOTE_META_PREFERENCE_PREFIX,
    READING_NOTE_PREFERENCE_PREFIXES,
    READING_NOTES_BACKUP_PLACEHOLDER,
    readingNotePreferencePrefixesForServer,
    type BookNoteMetadata,
  } from '../reader/note-meta';
  import type {
    BackupPreferences,
    ReadingNotesBackup,
    ReadingNotesBookBackup,
    ReadingNotesServerBinding,
  } from '../reader/notes-backup';
  import {
    createSharedCoverLoader,
    loadCoversWithConcurrency,
    OFFLINE_COVER_MISS,
    type KeyedCoverLoadItem,
  } from '../downloads/cover-loader';
  import { hasKnownShelfItemCount, KavitaClient, KavitaError } from '../kavita/client';
  import {
    classifyConnectionError,
    cleanupPendingNamespaceFiles,
    cleanupStaleCredentials,
    createEmptyPendingCleanupJournal,
    createLibraryFingerprint,
    createRotatedServerId,
    doesCatalogMatchSavedServer,
    evaluateServerContinuity,
    formatAccountIdentityKey,
    formatServerOrigin,
    hasIncompatibleLibraries,
    hasIncompatibleLibraryFingerprint,
    hasOnlyLibraryRenamesOrAdditions,
    hasPendingCleanupWork,
    normalizePendingCleanupJournal,
    parsePendingCleanupJournal,
    parsePendingServerIdentityGate,
    parseServerIdentityBinding,
    parseStaleCredentialRefs,
    PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
    PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
    probeKavitaAccountIdentity,
    rotateServerConnection,
    savePendingCleanupJournal,
    saveStaleCredentialRefs,
    serializePendingCleanupJournal,
    serializeServerIdentityBinding,
    SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
    serverUrlErrorMessageKey,
    STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
    verifyKavitaConnection,
    type ContinuityReason,
    type ContinuitySaveOptions,
    type InvalidConnectionField,
    type PendingCleanupJournal,
    type PendingServerIdentityGate,
    type ServerIdentityBinding,
  } from '../kavita/connection';
  import {
    applyKavitaFailure,
    applyKavitaSuccess,
    applyNetworkStatusChange,
    canAttemptKavitaRequest,
    createReachabilityState,
    didReachabilityTransportChange,
    hasActiveTransport,
    isKavitaNetworkFailure,
    isOutageBannerCause,
    isStickyBannerCause,
    readMonotonicTimeMs,
    type BannerCause,
    type ReachabilityState,
    type StartupNetworkHandoff,
  } from '../kavita/reachability';
  import {
    bookCoverKey,
    createCatalogSweepTracker,
    hasCompleteSeriesSummary,
    indexCoverKeysBySlot,
    mapSeriesToBooks,
    mergeBooksBatch,
    partitionSeriesDelta,
    remapCatalogBooksToServer,
    seriesDetailNeedsMetadata,
    toSeriesFingerprint,
  } from '../kavita/mapper';
  import { normalizeKavitaUtcTimestamp } from '../kavita/normalization';
  import { sortLibraryBooks, type LibrarySortOrder } from '../library/series-metadata';
  import {
    RATING_BADGES_PREFERENCE_KEY,
    SERIES_RATINGS_PREFERENCE_KEY,
    emptySeriesRatings,
    formatRating,
    parseRatingBadgesSetting,
    parseSeriesRatings,
    ratingsFromSeries,
    reviewsFromList,
    sameSeriesRatings,
    serializeSeriesRatings,
    type SeriesRatings,
  } from '../library/series-ratings';
  import type {
    KavitaAccountIdentity,
    KavitaChapter,
    KavitaLibrary,
    KavitaProgress,
    KavitaSeries,
    KavitaSeriesDetail,
    KavitaSeriesMetadata,
  } from '../kavita/types';
  import { extractPastedOpdsUrl, normalizeServerUrl, ServerUrlError } from '../kavita/url';
  import { returnStackPreferenceKey } from '../reader/bookmarks';
  import type { ReaderLocation } from '../reader/session';
  import {
    createBackButtonStack,
    handleLibraryBack,
    type RegisterBackHandler,
  } from '../native/back-button';
  import { removeApiKey } from '../native/credentials';
  import {
    forwardNativeNetworkStatusEvent,
    getSettledNativeTransportGeneration,
    isNativeNetworkConnected,
    isNativeNetworkTrackingActive,
    isNativeTransportSettling,
    notifyNativeWebViewOffline,
    probeNativeNetworkStatus,
    requestNativeNetworkSettle,
    seedDisconnectedNativeNetworkStatus,
    seedNativeNetworkStatus,
    subscribeNativeNetworkTransitions,
    type NativeNetworkSnapshot,
  } from '../native/network';
  import {
    clearDiagnostics,
    recordDiagnostic,
    subscribeDiagnostics,
    type DiagnosticDetail,
  } from '../diagnostics/log';
  import {
    checkLatestGithubRelease,
    GITHUB_RELEASES_PAGE_URL,
    type ReleaseCheckErrorReason,
    type ReleaseCheckResult,
  } from '../github/releases';
  import {
    defaultAppearance,
    parseAppearance,
    serializeAppearance,
    type Appearance,
  } from '../reader/appearance';
  import {
    deriveLocatorSpineIndex,
    parseKavitaXPath,
    scopeKavitaXPath,
  } from '../reader/kavita-xpath';
  import { chooseOpenProgress, shouldPreferFurthest, toKavitaPageNumber } from '../sync/conflict';
  import { cancelProgressFlush, flushProgress } from '../sync/sync';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import DialogShell from './DialogShell.svelte';
  import type ReaderComponent from './Reader.svelte';
  import TurnleafLogo from './TurnleafLogo.svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import ContinuitySummary from './ContinuitySummary.svelte';
  import type { DownloadedBookResult, OpenProgressCheckResult } from './book-open';
  import {
    calculateVirtualWindow,
    columnsForLibraryWidth,
    GRID_GAP_PX,
    GRID_ROW_GAP_PX,
    LIST_ROW_GAP_PX,
    readTypographyMetrics,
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
    type UiModePreference,
  } from '../themes/themes';
  import {
    bookActionsLabel,
    continueReadingDescription,
    distinctBookSeries,
    downloadProgressLabel,
    downloadProgressValueText,
    openBookLabel,
  } from '../a11y/book-labels';
  import {
    getLocalePreference,
    getResolvedLocale,
    hasMessageDescriptor,
    isMessageKey,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    t,
    translateDescriptor,
    type MessageKey,
  } from '../i18n/index.svelte';
  import {
    activeElement,
    focusFirstElement,
    focusModal,
    focusViewEntry,
    restoreFocus,
    restoreModalFocus,
  } from '../a11y/modal-focus';

  class SettingsMessageError extends Error {
    readonly key: MessageKey;
    readonly detail?: (() => string) | undefined;

    constructor(key: MessageKey, options?: ErrorOptions & { detail?: () => string }) {
      super(key, options);
      this.name = 'SettingsMessageError';
      this.key = key;
      this.detail = options?.detail;
    }
  }

  function formatKavitaError(cause: KavitaError): string {
    if (hasMessageDescriptor(cause)) {
      return translateDescriptor(cause.descriptor);
    }
    switch (cause.kind) {
      case 'authentication':
        return t('kavita.error.authRejected');
      case 'network':
        return t('kavita.error.network');
      case 'server':
        return cause.status !== undefined
          ? t('kavita.error.serverStatus', { status: cause.status })
          : t('kavita.error.server');
      case 'invalid-response':
        return t('kavita.error.invalidResponse');
    }
  }

  function formatSyncError(cause: unknown): string {
    if (cause instanceof ServerUrlError) {
      return t(serverUrlErrorMessageKey(cause));
    }
    if (cause instanceof KavitaError) {
      return formatKavitaError(cause);
    }
    if (hasMessageDescriptor(cause)) {
      return translateDescriptor(cause.descriptor);
    }
    return t('kavita.error.network');
  }

  function formatConnectionUpdateError(
    cause: unknown,
    offlineKey: MessageKey,
    fallbackKey: MessageKey,
  ): string {
    if (cause instanceof SettingsMessageError) {
      return cause.detail ? t(cause.key, { detail: cause.detail() }) : t(cause.key);
    }
    if (hasMessageDescriptor(cause)) {
      return translateDescriptor(cause.descriptor);
    }
    if (cause instanceof Error && isMessageKey(cause.message)) {
      return t(cause.message);
    }
    if (cause instanceof ServerUrlError) {
      return t(serverUrlErrorMessageKey(cause));
    }
    if (cause instanceof KavitaError) {
      return cause.transportDenied ? t(offlineKey) : formatKavitaError(cause);
    }
    return t(fallbackKey);
  }

  let {
    server,
    apiKey,
    savedCredentialUnreadable = false,
    onRetrySavedCredential,
    onEnterSavedCredential,
    theme,
    mode,
    initialBooks,
    initialPreferences,
    initialShelves,
    initialNetworkStatus,
    initialNetworkHandoff,
    onThemeChange,
    onModeChange,
    onApiKeyChange,
    onServerChange,
    onServerDeleted,
    onReaderOpenChange,
    initialStaleCredentialRefs,
    initialPendingCleanupJournal,
    initialCleanupWarning,
    initialVerifyServerIdentity,
    onServerIdentityVerified,
    onStaleCredentialRefsChange,
    onPendingCleanupJournalChange,
    registerBackHandler,
    onOverlayActiveChange,
    onCheckForUpdates,
  }: {
    server: ServerConfig;
    apiKey: string;
    savedCredentialUnreadable?: boolean;
    onRetrySavedCredential?: () => void;
    onEnterSavedCredential?: () => void;
    theme: string;
    mode: UiModePreference;
    initialBooks?: BookRecord[] | undefined;
    initialPreferences?: ReadonlyMap<string, string> | undefined;
    initialShelves?: ServerShelvesSnapshot | undefined;
    initialNetworkStatus?: ConnectionStatus | null | undefined;
    initialNetworkHandoff?: StartupNetworkHandoff | undefined;
    onThemeChange: (theme: SkeletonTheme) => void;
    onModeChange: (mode: UiModePreference) => void;
    onApiKeyChange: (apiKey: string) => void;
    onServerChange: (server: ServerConfig, apiKey: string) => void;
    onServerDeleted: () => void;
    onReaderOpenChange?: ((open: boolean) => void) | undefined;
    initialStaleCredentialRefs?: readonly string[] | undefined;
    initialPendingCleanupJournal?: PendingCleanupJournal | undefined;
    initialCleanupWarning?: string | null | undefined;
    initialVerifyServerIdentity?: boolean | undefined;
    onServerIdentityVerified?: (() => void) | undefined;
    onStaleCredentialRefsChange?: ((refs: string[]) => void) | undefined;
    onPendingCleanupJournalChange?: ((journal: PendingCleanupJournal) => void) | undefined;
    registerBackHandler?: RegisterBackHandler | undefined;
    onOverlayActiveChange?: (active: boolean) => void;
    onCheckForUpdates?: (() => Promise<ReleaseCheckResult | null>) | undefined;
  } = $props();
  type ReaderModule = { default: typeof ReaderComponent };
  let readerPromise: Promise<ReaderModule> | null = null;
  let readerModuleReady = false;

  function preloadReader(): Promise<ReaderModule> {
    if (!readerPromise) {
      const loading = import('./Reader.svelte')
        .then((mod) => {
          if (readerPromise === loading) readerModuleReady = true;
          return mod;
        })
        .catch((error: unknown) => {
          if (readerPromise === loading) {
            readerPromise = null;
            readerModuleReady = false;
          }
          throw error;
        });
      readerPromise = loading;
    }
    return readerPromise;
  }

  let pendingBookOpenPreloadBookIds = $state<string[]>([]);

  function isEpubValidationError(error: unknown): boolean {
    return error instanceof Error && error.name === 'EpubValidationError';
  }

  let activeServer = $derived(server);
  const preloadedStartup = untrack(
    () =>
      initialBooks !== undefined &&
      initialPreferences !== undefined &&
      (initialNetworkHandoff !== undefined || initialNetworkStatus !== undefined),
  );
  const initialReachability = untrack(() =>
    preloadedStartup
      ? createReachabilityState(initialNetworkStatus, transportOptions())
      : createReachabilityState(
          { connected: true, connectionType: 'unknown' },
          { native: false, browserOnline: true },
        ),
  );
  let activeApiKey = $derived(apiKey);
  let connectionGeneration = $state(0);
  let transitioningConnection = $state(false);
  let startupStateReadFailed = false;
  let localProgressWriteWork: Promise<void> | null = null;
  let activeLocalProgressWrites = 0;
  let relocatedWork: Promise<void> | null = null;
  let drainingRelocated = false;
  type QueuedRelocation = {
    book: BookRecord;
    location: ReaderLocation;
    expectedGeneration: number;
    expectedServerId: string;
    expectedCredentialRef: string;
    expectedReaderGeneration: number;
  };
  const pendingRelocations: Record<string, QueuedRelocation> = {};
  let lastPersistedSpine: { readerGeneration: number; bookId: string; spineIndex: number } | null =
    null;
  const failedRelocationErrors: Record<string, unknown> = {};
  let localProgressWriteErrorMessage = $state('');
  type RemoveAllDownloadsSnapshot = {
    count: number;
    unavailableCount: number;
    items: readonly string[];
    paths: readonly string[];
  };

  type LibraryConfirmation =
    | {
        id: number;
        kind: 'mark-done';
        book: BookRecord;
        opener: HTMLElement | null;
        menuSessionId: number;
        error?: string | undefined;
      }
    | {
        id: number;
        kind: 'remove-book';
        book: BookRecord;
        opener: HTMLElement | null;
        menuSessionId: number;
        error?: string | undefined;
      }
    | {
        id: number;
        kind: 'remove-all-downloads';
        snapshot: RemoveAllDownloadsSnapshot;
        opener: HTMLElement | null;
        settingsSessionId: number;
        error?: string | undefined;
      }
    | {
        id: number;
        kind: 'delete-server';
        opener: HTMLElement | null;
        settingsSessionId: number;
        hasSavedNotes?: boolean | undefined;
        backupMessage?: string | undefined;
        error?: string | undefined;
      }
    | {
        id: number;
        kind: 'settings-continuity';
        source: 'address' | 'api-key';
        confirmation: 'keep-or-reset' | 'reset';
        reason: ContinuityReason;
        serverSnapshot: ServerConfig;
        nextBaseUrl: string;
        candidateKey: string;
        keyChanged: boolean;
        version: string | null;
        bookLibraries: KavitaLibrary[];
        nextAccountIdentity: KavitaAccountIdentity | null;
        savedBookCount: number;
        localDownloadCount: number;
        pendingSyncCount: number;
        opener: HTMLElement | null;
        settingsSessionId: number;
        step?: 'initial' | 'confirm-reset' | undefined;
        error?: string | undefined;
      }
    | {
        id: number;
        kind: 'gate-continuity';
        confirmation: 'keep-or-reset' | 'reset';
        reason: ContinuityReason;
        generation: number;
        serverId: string;
        credentialRef: string;
        baseUrl: string;
        apiKey: string;
        probedAccountKey: string | null;
        probedAccountUsername: string | null;
        verifiedLibraries: KavitaLibrary[];
        savedBookCount: number;
        localDownloadCount: number;
        pendingSyncCount: number;
        mapped: BookRecord[];
        snapshotStartedAt: string;
        opener: HTMLElement | null;
        step?: 'initial' | 'confirm-reset' | undefined;
        error?: string | undefined;
      }
    | {
        id: number;
        kind: 'notes-backup-mismatch';
        backup: ReadingNotesBackup;
        session: NotesBackupSettingsSession;
        fromPaste: boolean;
        opener: HTMLElement | null;
        error?: string | undefined;
      };

  let libraryConfirm = $state<LibraryConfirmation | null>(null);
  let pendingGateConfirm = $state<Extract<LibraryConfirmation, { kind: 'gate-continuity' }> | null>(
    null,
  );
  let gateConfirmDismissed = $state(false);
  let reviewConnectionButton = $state<HTMLButtonElement | null>(null);
  let pendingServerIdentityVerification = $state(
    untrack(() => Boolean(initialVerifyServerIdentity)),
  );
  const localAccessBlocked = $derived(transitioningConnection);
  const showContinuityGateBanner = $derived(
    gateConfirmDismissed &&
      pendingGateConfirm !== null &&
      libraryConfirm?.kind !== 'gate-continuity' &&
      !localAccessBlocked,
  );
  const pendingContinuityChoice = $derived(
    libraryConfirm?.kind === 'settings-continuity' ||
      libraryConfirm?.kind === 'gate-continuity' ||
      pendingGateConfirm !== null,
  );
  const credentialMissing = $derived(!activeApiKey.trim());
  const serverTransferBlocked = $derived(
    credentialMissing ||
      pendingServerIdentityVerification ||
      transitioningConnection ||
      pendingContinuityChoice,
  );
  const client = $derived(
    new KavitaClient(activeServer.baseUrl, activeApiKey, ensureClientTransport),
  );
  const serverOrigin = $derived(new URL(activeServer.baseUrl).origin);
  const COVER_LOAD_CONCURRENCY = 6;
  function currentCoverKeyForSlot(slotPrefix: string): string | null {
    return untrack(() => coverKeysBySlot.get(slotPrefix) ?? null);
  }
  const sharedCoverLoader = createSharedCoverLoader<string | Blob, string>(
    async (coverKey, signal) => {
      const coverGeneration = connectionGeneration;
      const coverServerId = activeServer.id;
      const coverCredentialRef = activeServer.credentialRef;
      const isCurrent = () =>
        isCurrentConnection(coverGeneration, coverServerId, coverCredentialRef);
      const coverTransportGuard = createTransportGenerationGuard({ manual: false });
      const allowCoverDownload = async (): Promise<boolean> =>
        !destroyed &&
        !initialRefreshPending &&
        !serverTransferBlocked &&
        isCurrent() &&
        (await coverTransportGuard(signal)) &&
        !destroyed &&
        !initialRefreshPending &&
        !serverTransferBlocked &&
        isCurrent();
      if (Capacitor.isNativePlatform()) {
        try {
          return await cacheCover(
            client.coverUrls(coverKey),
            activeApiKey,
            coverKey,
            signal,
            coverServerId,
            allowCoverDownload,
            serverOrigin,
            {
              offlineFallback:
                !canAttemptKavitaRequest(reachability, { manual: false }) ||
                (!initialRefreshPending && isNativeTransportUnsettled()),
              beforeTransfer: async (transferSignal) =>
                !destroyed &&
                !transferSignal?.aborted &&
                !initialRefreshPending &&
                !serverTransferBlocked &&
                isCurrent() &&
                (await coverTransportGuard(transferSignal)) &&
                !destroyed &&
                !initialRefreshPending &&
                !serverTransferBlocked &&
                isCurrent(),
            },
            currentCoverKeyForSlot,
          );
        } catch (error) {
          if (!signal.aborted && isCurrent() && isKavitaNetworkFailure(error)) {
            markKavitaUnreachable();
          } else if (
            !signal.aborted &&
            isCurrent() &&
            Capacitor.isNativePlatform() &&
            !reachability.offline &&
            isNativeTransportUnsettled()
          ) {
            pendingSettledCoverReload = true;
          }
          throw error;
        }
      }
      if (!(await allowCoverDownload())) throw new Error('Offline');
      try {
        const blob = await client.getCover(coverKey, signal);
        if (signal.aborted || !isCurrent()) throw new DOMException('Aborted', 'AbortError');
        return blob;
      } catch (error) {
        if (!signal.aborted && isCurrent() && isKavitaNetworkFailure(error)) {
          markKavitaUnreachable();
        }
        throw error;
      }
    },
    {
      concurrency: COVER_LOAD_CONCURRENCY,
      readCached: (coverKey, signal) => {
        if (!Capacitor.isNativePlatform() || localAccessBlocked) return null;
        const coverGeneration = connectionGeneration;
        const coverServerId = activeServer.id;
        const coverCredentialRef = activeServer.credentialRef;
        if (!isCurrentConnection(coverGeneration, coverServerId, coverCredentialRef)) return null;
        return (async () => {
          const offlineFallback =
            !canAttemptKavitaRequest(reachability, { manual: false }) ||
            (!initialRefreshPending && isNativeTransportUnsettled());
          try {
            return await cacheCover(
              client.coverUrls(coverKey),
              activeApiKey,
              coverKey,
              signal,
              coverServerId,
              false,
              serverOrigin,
              {
                offlineFallback,
              },
              currentCoverKeyForSlot,
            );
          } catch (error) {
            if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
              throw error;
            }
            if (!isCurrentConnection(coverGeneration, coverServerId, coverCredentialRef)) {
              return OFFLINE_COVER_MISS;
            }
            if (!reachability.offline && isNativeTransportUnsettled()) {
              pendingSettledCoverReload = true;
            }
            if (
              offlineFallback ||
              destroyed ||
              initialRefreshPending ||
              serverTransferBlocked ||
              isNativeTransportUnsettled()
            ) {
              return OFFLINE_COVER_MISS;
            }
            return null;
          }
        })();
      },
    },
  );
  let books = $state.raw<BookRecord[]>([]);
  let structuralBooks = $state.raw<BookRecord[]>([]);
  let sortCatalogVersion = $state(0);
  let patchedBooksById = $state.raw<Record<string, BookRecord> | null>(null);
  function isBookDisplayable(book: BookRecord): boolean {
    return (
      book.remoteAvailable !== false || Boolean(book.downloadPath) || Boolean(book.hasLocalData)
    );
  }
  function bookShelfStructureChanged(previous: BookRecord, next: BookRecord): boolean {
    return (
      previous.id !== next.id ||
      previous.libraryId !== next.libraryId ||
      previous.seriesId !== next.seriesId ||
      previous.chapterId !== next.chapterId ||
      isBookDisplayable(previous) !== isBookDisplayable(next)
    );
  }
  function bookSortKeysChanged(previous: BookRecord, next: BookRecord): boolean {
    if (
      previous.title !== next.title ||
      previous.series !== next.series ||
      previous.volumeNumber !== next.volumeNumber ||
      previous.sortOrder !== next.sortOrder ||
      previous.minNumber !== next.minNumber ||
      previous.chapterEpubIndex !== next.chapterEpubIndex ||
      previous.fileId !== next.fileId
    ) {
      return true;
    }
    if (sortOrder === 'recent') {
      return (previous.lastReadAt ?? '') !== (next.lastReadAt ?? '');
    }
    if (sortOrder === 'size') {
      return (
        previous.downloadedBytes !== next.downloadedBytes ||
        previous.fileSize !== next.fileSize ||
        previous.remoteFileSize !== next.remoteFileSize
      );
    }
    if (sortOrder === 'added') {
      return (previous.createdAt ?? '') !== (next.createdAt ?? '');
    }
    if (sortOrder === 'author') {
      return (previous.author ?? '') !== (next.author ?? '');
    }
    return false;
  }
  function setCatalogBooks(nextBooks: BookRecord[]): void {
    books = nextBooks;
    structuralBooks = nextBooks;
    patchedBooksById = null;
    sortCatalogVersion += 1;
  }
  const coverKeysBySlot = $derived.by(() => {
    const items = books;
    return untrack(() => indexCoverKeysBySlot(items));
  });
  let seededBooks = $state.raw<BookRecord[]>([]);
  let shelvesSnapshot = $state<ServerShelvesSnapshot>(emptyServerShelves());
  let shelvesLoaded = $state(false);
  let shelvesSnapshotSynced = false;
  const effectiveShelves = $derived(localAccessBlocked ? emptyServerShelves() : shelvesSnapshot);
  const wantToReadSeriesIds = $derived(new SvelteSet(effectiveShelves.wantToReadSeriesIds));
  const structuralDisplayableBooks = $derived(
    localAccessBlocked ? [] : structuralBooks.filter(isBookDisplayable),
  );
  let displayableBooks = $derived(localAccessBlocked ? [] : books.filter(isBookDisplayable));
  type OfflineBannerState =
    | { readonly kind: 'disconnected'; readonly hasSavedBooks: boolean }
    | { readonly kind: 'incomplete-details' }
    | { readonly kind: 'refresh-error'; readonly cause: unknown; readonly hasSavedBooks: boolean };
  let query = $state('');
  let offlineState = $state<OfflineBannerState | null>(null);
  let offlineMessage = $derived.by(() => {
    if (!offlineState) return '';
    if (offlineState.kind === 'disconnected') {
      return offlineState.hasSavedBooks
        ? t('library.msg.offlineShowingSaved')
        : t('library.msg.offlineConnectToLoad');
    }
    if (offlineState.kind === 'incomplete-details') {
      return t('library.msg.incompleteDetails');
    }
    const savedBooks = offlineState.hasSavedBooks
      ? t('library.msg.showingSaved')
      : t('library.msg.noSavedBooksYet');
    const { cause } = offlineState;
    if (cause instanceof ServerUrlError) {
      return t('library.msg.refreshInvalidUrl', { savedBooks });
    }
    if (cause instanceof KavitaError) {
      switch (cause.kind) {
        case 'authentication':
          return t('library.msg.refreshAuthRejected', { savedBooks });
        case 'invalid-response':
          return t('library.msg.refreshInvalidResponse', { savedBooks });
        case 'network':
          return t('library.msg.refreshNetworkFailed', { savedBooks });
        case 'server':
          if (hasMessageDescriptor(cause)) {
            return `${translateDescriptor(cause.descriptor)} ${savedBooks}`;
          }
          return cause.status !== undefined
            ? t('library.msg.refreshHttpStatus', { status: cause.status, savedBooks })
            : t('library.msg.refreshFailed', { savedBooks });
      }
    }
    if (hasMessageDescriptor(cause)) {
      return `${translateDescriptor(cause.descriptor)} ${savedBooks}`;
    }
    return t('library.msg.refreshFailed', { savedBooks });
  });
  let downloadedOnly = $state(false);
  let readingStatus = $state<ReadingStatusFilter>(DEFAULT_READING_STATUS_FILTER);
  let activeShelf = $state('all');
  let queryTerms = $derived(normalizeLibrarySearch(query).split(' ').filter(Boolean));
  let sortOrder = $state<LibrarySortOrder>('title');
  let authorFilter = $state('');
  let seriesFilter = $state('');
  let genreFilter = $state('');
  let tagFilter = $state('');
  let filtersVisible = $state(false);
  let openCombobox = $state<'author' | 'series' | 'genre' | 'tag' | null>(null);
  let viewMode = $state<LibraryViewMode>('grid');
  let isReadingListShelf = $derived(activeShelf.startsWith('reading-list:'));
  let isHighlightsShelf = $derived(activeShelf === 'highlights');
  let savedHighlightCount = $state(0);
  let highlightsItems = $state<LibraryHighlightItem[]>([]);
  let highlightsLoading = $state(false);
  let highlightsError = $state('');
  let highlightBookFilter = $state('');
  let highlightsWithNotesOnly = $state(false);
  let exportingHighlightsMarkdown = $state(false);
  let previousBookShelf = 'all';
  let savedBookQuery = '';
  let savedHighlightQuery = '';
  let previousFiltersVisible = false;
  let highlightsCache: { cacheKey: string; items: LibraryHighlightItem[] } | null = null;
  let highlightsLoadSeq = 0;
  let highlightsCountSeq = 0;
  let highlightsScrollOffset = $state(0);
  let highlightsViewportHeight = $state(800);
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive measured card heights for highlight virtualization
  const measuredHighlightHeights = new Map<string, number>();
  let measuredHighlightRevision = $state(0);
  let highlightCardResizeObserver: ResizeObserver | null = null;
  let highlightFiltersActive = $derived(
    Boolean(query.trim()) || Boolean(highlightBookFilter) || highlightsWithNotesOnly,
  );
  let defaultSort = $derived<LibrarySortOrder>(isReadingListShelf ? 'sequence' : 'title');
  let advancedFiltersActive = $derived(
    sortOrder !== defaultSort ||
      Boolean(authorFilter) ||
      Boolean(seriesFilter) ||
      Boolean(genreFilter) ||
      Boolean(tagFilter),
  );
  let libraryFiltersActive = $derived(
    Boolean(query.trim()) ||
      activeShelf !== 'all' ||
      downloadedOnly ||
      readingStatus !== 'all' ||
      advancedFiltersActive,
  );
  const MAX_INLINE_SHELVES = 5;
  const shelfCatalog = $derived(deriveShelfCatalog(effectiveShelves, structuralDisplayableBooks));
  const shelfCountFormatter = $derived(
    new Intl.NumberFormat(getResolvedLocale(), {
      notation: 'compact',
      maximumFractionDigits: 1,
    }),
  );
  const shelfOptions = $derived.by(() => {
    const options: Array<{ key: string; label: string; count?: number }> = [
      { key: 'all', label: t('library.shelfAll') },
    ];
    if (shelfCatalog.wantToReadBookCount > 0) {
      options.push({
        key: 'want-to-read',
        label: t('library.shelfWantToRead'),
        count: shelfCatalog.wantToReadBookCount,
      });
    }
    const knownLibraryIds = new Set(effectiveShelves.libraries.map((library) => library.id));
    for (const library of effectiveShelves.libraries) {
      const count = shelfCatalog.bookCountByLibraryId.get(library.id) ?? 0;
      if (count <= 0) continue;
      options.push({ key: `library:${library.id}`, label: library.name, count });
    }
    if (shelfCatalog.distinctBookLibraryIds.length > 1) {
      for (const libraryId of shelfCatalog.distinctBookLibraryIds) {
        if (knownLibraryIds.has(libraryId)) continue;
        const count = shelfCatalog.bookCountByLibraryId.get(libraryId) ?? 0;
        if (count <= 0) continue;
        options.push({
          key: `library:${libraryId}`,
          label: t('library.fallbackLibraryName', { id: libraryId }),
          count,
        });
      }
    }
    for (const list of effectiveShelves.readingLists) {
      const count = shelfCatalog.readingListMemberships.get(list.id)?.size ?? 0;
      if (count <= 0) continue;
      options.push({
        key: `reading-list:${list.id}`,
        label: t('library.shelfReadingListLabel', { title: list.title }),
        count,
      });
    }
    for (const collection of effectiveShelves.collections) {
      const count = shelfCatalog.collectionBookCounts.get(collection.id) ?? 0;
      if (count <= 0) continue;
      options.push({
        key: `collection:${collection.id}`,
        label: t('library.shelfCollectionLabel', { title: collection.title }),
        count,
      });
    }
    return options;
  });
  const inlineShelfOptions = $derived.by(() => {
    const base = shelfOptions.slice(0, MAX_INLINE_SHELVES);
    if (savedHighlightCount > 0 || activeShelf === 'highlights') {
      return [
        ...base,
        {
          key: 'highlights',
          label: t('library.shelfHighlights'),
          count: savedHighlightCount,
        },
      ];
    }
    return base;
  });
  const overflowShelfOptions = $derived(shelfOptions.slice(MAX_INLINE_SHELVES));
  const overflowShelfActive = $derived(
    overflowShelfOptions.some((option) => option.key === activeShelf),
  );
  const activeShelfLabel = $derived.by(() => {
    if (activeShelf === 'highlights') return t('library.shelfHighlights');
    const matched = shelfOptions.find((option) => option.key === activeShelf)?.label;
    if (matched) return matched;
    if (activeShelf.startsWith('library:')) {
      const libraryId = Number(activeShelf.slice('library:'.length));
      const known = effectiveShelves.libraries.find((entry) => entry.id === libraryId);
      if (known) return known.name;
    } else if (activeShelf.startsWith('reading-list:')) {
      const listId = Number(activeShelf.slice('reading-list:'.length));
      const known = effectiveShelves.readingLists.find((entry) => entry.id === listId);
      if (known) return t('library.shelfReadingListLabel', { title: known.title });
    } else if (activeShelf.startsWith('collection:')) {
      const collectionId = Number(activeShelf.slice('collection:'.length));
      const known = effectiveShelves.collections.find((entry) => entry.id === collectionId);
      if (known) return t('library.shelfCollectionLabel', { title: known.title });
    }
    return fallbackShelfLabel(activeShelf);
  });
  const readingListMembership = $derived.by(() => {
    if (!activeShelf.startsWith('reading-list:')) return null;
    const listId = Number(activeShelf.slice('reading-list:'.length));
    return shelfCatalog.readingListMemberships.get(listId) ?? new Map<string, number>();
  });
  function filterBooksForShelf(
    items: readonly BookRecord[],
    shelfKey: string,
    shelves: ServerShelvesSnapshot,
    membership: ReadonlyMap<string, number> | null,
  ): readonly BookRecord[] {
    if (shelfKey === 'all') return items;
    if (shelfKey === 'want-to-read') {
      const seriesSet = new Set(shelves.wantToReadSeriesIds);
      return items.filter((book) => seriesSet.has(book.seriesId));
    }
    if (shelfKey.startsWith('library:')) {
      const libraryId = Number(shelfKey.slice('library:'.length));
      return items.filter((book) => book.libraryId === libraryId);
    }
    if (shelfKey.startsWith('reading-list:') && membership) {
      return items.filter((book) => membership.has(book.id));
    }
    if (shelfKey.startsWith('collection:')) {
      const collectionId = Number(shelfKey.slice('collection:'.length));
      const collection = shelves.collections.find((entry) => entry.id === collectionId);
      if (!collection) return [];
      const seriesSet = new Set(collection.seriesIds);
      return items.filter((book) => seriesSet.has(book.seriesId));
    }
    return items;
  }
  const shelfBooks = $derived(
    filterBooksForShelf(displayableBooks, activeShelf, effectiveShelves, readingListMembership),
  );
  const libraryCollator = $derived(new Intl.Collator(getResolvedLocale()));
  const bookWritersCache = new WeakMap<BookRecord, readonly string[]>();
  const bookGenresCache = new WeakMap<BookRecord, readonly string[]>();
  const bookTagsCache = new WeakMap<BookRecord, readonly string[]>();
  const bookSearchTextCache = new WeakMap<BookRecord, string>();
  function writersForBook(book: BookRecord): readonly string[] {
    let cached = bookWritersCache.get(book);
    if (!cached) {
      cached = writersOfBook(book);
      bookWritersCache.set(book, cached);
    }
    return cached;
  }
  function genresForBook(book: BookRecord): readonly string[] {
    let cached = bookGenresCache.get(book);
    if (!cached) {
      cached = (book.genres ?? []).map((genre) => genre.trim()).filter(Boolean);
      bookGenresCache.set(book, cached);
    }
    return cached;
  }
  function tagsForBook(book: BookRecord): readonly string[] {
    let cached = bookTagsCache.get(book);
    if (!cached) {
      cached = (book.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
      bookTagsCache.set(book, cached);
    }
    return cached;
  }
  function searchTextForBook(book: BookRecord): string {
    let cached = bookSearchTextCache.get(book);
    if (cached === undefined) {
      const writers = writersForBook(book);
      const genres = genresForBook(book);
      const tags = tagsForBook(book);
      cached = normalizeLibrarySearch(
        `${book.title} ${book.author ?? ''} ${writers.join(' ')} ${book.series ?? ''} ${genres.join(' ')} ${tags.join(' ')}`,
      );
      bookSearchTextCache.set(book, cached);
    }
    return cached;
  }
  const sortedBaseCatalog = $derived.by(() => {
    void sortCatalogVersion;
    const blocked = localAccessBlocked;
    const shelfKey = activeShelf;
    const shelves = effectiveShelves;
    const membership = readingListMembership;
    const order = sortOrder;
    const ratings = order === 'rating' ? (activeSeriesRatings?.ratings ?? null) : null;
    const locale = getResolvedLocale();
    if (blocked) return [];
    const currentDisplayable = untrack(() => displayableBooks);
    const scopedBooks = filterBooksForShelf(currentDisplayable, shelfKey, shelves, membership);
    return sortLibraryBooks(scopedBooks, order, locale, membership, ratings);
  });
  const sortedCatalog = $derived.by(() => {
    const base = sortedBaseCatalog;
    const patches = patchedBooksById;
    if (!patches) return base;
    return base.map((book) => patches[book.id] ?? book);
  });
  const matchingBooks = $derived(
    sortedCatalog.filter((book) => {
      return (
        (queryTerms.length === 0 ||
          queryTerms.every((term) => searchTextForBook(book).includes(term))) &&
        (!downloadedOnly || Boolean(book.downloadPath)) &&
        matchesReadingStatusFilter(book, readingStatus)
      );
    }),
  );
  const authors = $derived.by(() => {
    const options = matchingBooks
      .filter(
        (book) =>
          (!seriesFilter || book.series?.trim() === seriesFilter) &&
          (!genreFilter || genresForBook(book).includes(genreFilter)) &&
          (!tagFilter || tagsForBook(book).includes(tagFilter)),
      )
      .flatMap((book) => writersForBook(book));
    if (authorFilter) options.push(authorFilter);
    return [...new Set(options)].sort(libraryCollator.compare);
  });
  const seriesNames = $derived.by(() => {
    const options = matchingBooks
      .filter(
        (book) =>
          (!authorFilter || writersForBook(book).includes(authorFilter)) &&
          (!genreFilter || genresForBook(book).includes(genreFilter)) &&
          (!tagFilter || tagsForBook(book).includes(tagFilter)),
      )
      .map((book) => book.series?.trim())
      .filter((series): series is string => Boolean(series));
    if (seriesFilter) options.push(seriesFilter);
    return [...new Set(options)].sort(libraryCollator.compare);
  });
  const genreNames = $derived.by(() => {
    const options = matchingBooks
      .filter(
        (book) =>
          (!authorFilter || writersForBook(book).includes(authorFilter)) &&
          (!seriesFilter || book.series?.trim() === seriesFilter) &&
          (!tagFilter || tagsForBook(book).includes(tagFilter)),
      )
      .flatMap((book) => genresForBook(book));
    if (genreFilter) options.push(genreFilter);
    return [...new Set(options)].sort(libraryCollator.compare);
  });
  const tagNames = $derived.by(() => {
    const options = matchingBooks
      .filter(
        (book) =>
          (!authorFilter || writersForBook(book).includes(authorFilter)) &&
          (!seriesFilter || book.series?.trim() === seriesFilter) &&
          (!genreFilter || genresForBook(book).includes(genreFilter)),
      )
      .flatMap((book) => tagsForBook(book));
    if (tagFilter) options.push(tagFilter);
    return [...new Set(options)].sort(libraryCollator.compare);
  });
  const displayableBooksById = $derived.by(() => {
    const items = displayableBooks;
    return untrack(() => new Map(items.map((book) => [book.id, book])));
  });
  const highlightBookFilterOptions = $derived(
    highlightBookOptions(highlightsItems, libraryCollator),
  );
  const visibleHighlights = $derived(
    filterLibraryHighlights(highlightsItems, {
      queryTerms,
      bookId: highlightBookFilter,
      withNotesOnly: highlightsWithNotesOnly,
    }),
  );
  const highlightsVirtualWindow = $derived.by(() => {
    void measuredHighlightRevision;
    const isOfflineUnavailable = offline || serverTransferBlocked;
    const heights = visibleHighlights.map((item) => {
      const measured = measuredHighlightHeights.get(item.key);
      if (measured && measured > 0) return measured;
      const book = displayableBooksById.get(item.bookId);
      const hasNotice =
        !book?.downloadPath && (isOfflineUnavailable || !book || book.remoteAvailable === false);
      return estimateHighlightCardHeight(item, hasNotice);
    });
    return calculateVariableVirtualWindow(
      heights,
      highlightsScrollOffset,
      highlightsViewportHeight,
      3,
      HIGHLIGHT_CARD_GAP_PX,
    );
  });
  const renderedHighlights = $derived(
    visibleHighlights.slice(highlightsVirtualWindow.startIndex, highlightsVirtualWindow.endIndex),
  );
  const visibleBooks = $derived(
    !authorFilter && !seriesFilter && !genreFilter && !tagFilter
      ? matchingBooks
      : matchingBooks.filter(
          (book) =>
            (!authorFilter || writersForBook(book).includes(authorFilter)) &&
            (!seriesFilter || book.series?.trim() === seriesFilter) &&
            (!genreFilter || genresForBook(book).includes(genreFilter)) &&
            (!tagFilter || tagsForBook(book).includes(tagFilter)),
        ),
  );
  const activeChips = $derived.by(() => {
    const chips: Array<{
      id: 'shelf' | 'sort' | 'author' | 'series' | 'genre' | 'tag';
      label: string;
      removeLabel: string;
      onRemove: (chipIndex: number) => void;
    }> = [];
    if (!filtersVisible && activeShelf !== 'all') {
      chips.push({
        id: 'shelf',
        label: t('library.chipShelf', { shelf: activeShelfLabel }),
        removeLabel: t('library.removeShelfFilter', { shelf: activeShelfLabel }),
        onRemove: (chipIndex) => dismissFilterChip('shelf', chipIndex),
      });
    }
    if (!filtersVisible && sortOrder !== defaultSort) {
      const label = sortLabelFor(sortOrder);
      chips.push({
        id: 'sort',
        label: t('library.chipSort', { sort: label }),
        removeLabel: t('library.removeSortFilter', { sort: label }),
        onRemove: (chipIndex) => dismissFilterChip('sort', chipIndex),
      });
    }
    if (authorFilter) {
      chips.push({
        id: 'author',
        label: t('library.chipAuthor', { author: authorFilter }),
        removeLabel: t('library.clearAuthorChipAriaLabel', { author: authorFilter }),
        onRemove: (chipIndex) => dismissFilterChip('author', chipIndex),
      });
    }
    if (seriesFilter) {
      chips.push({
        id: 'series',
        label: t('library.chipSeries', { series: seriesFilter }),
        removeLabel: t('library.clearSeriesChipAriaLabel', { series: seriesFilter }),
        onRemove: (chipIndex) => dismissFilterChip('series', chipIndex),
      });
    }
    if (genreFilter) {
      chips.push({
        id: 'genre',
        label: t('library.chipGenre', { genre: genreFilter }),
        removeLabel: t('library.clearGenreChipAriaLabel', { genre: genreFilter }),
        onRemove: (chipIndex) => dismissFilterChip('genre', chipIndex),
      });
    }
    if (tagFilter) {
      chips.push({
        id: 'tag',
        label: t('library.chipTag', { tag: tagFilter }),
        removeLabel: t('library.clearTagChipAriaLabel', { tag: tagFilter }),
        onRemove: (chipIndex) => dismissFilterChip('tag', chipIndex),
      });
    }
    return chips;
  });
  const activeFilterCount = $derived(
    (activeShelf !== 'all' ? 1 : 0) +
      (sortOrder !== defaultSort ? 1 : 0) +
      (authorFilter ? 1 : 0) +
      (seriesFilter ? 1 : 0) +
      (genreFilter ? 1 : 0) +
      (tagFilter ? 1 : 0) +
      (downloadedOnly ? 1 : 0) +
      (readingStatus !== 'all' ? 1 : 0),
  );
  function readingStatusLabelFor(filter: ReadingStatusFilter): string {
    switch (filter) {
      case 'not-completed':
        return t('library.readingStatusNotCompleted');
      case 'all':
        return t('library.readingStatusAll');
      case 'unread':
        return t('library.readingStatusUnread');
      case 'in-progress':
        return t('library.readingStatusInProgress');
      case 'completed':
        return t('library.readingStatusCompleted');
    }
  }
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
    if (genreFilter) {
      names.push(t('library.chipGenre', { genre: genreFilter }));
    }
    if (tagFilter) {
      names.push(t('library.chipTag', { tag: tagFilter }));
    }
    if (downloadedOnly) {
      names.push(t('library.downloadedOnly'));
    }
    if (readingStatus !== 'all') {
      names.push(t('library.chipReadingStatus', { status: readingStatusLabelFor(readingStatus) }));
    }
    return names;
  });
  type InitialRemoteAdoption = {
    fallback: {
      cfi: string | null;
      xpath: string | null;
      percentage: number | null;
    } | null;
    accept: (resolvedCfi?: string) => Promise<boolean>;
    abort?: () => void;
  };
  let reading = $state<{
    book: BookRecord;
    url: string;
    cfi: string | null;
    xpath: string | null;
    percentage: number | null;
    remoteAdoption?: InitialRemoteAdoption | null;
    suppressCloseSync?: boolean;
    launchSource?: 'continue-banner' | 'catalog' | 'highlights' | undefined;
  } | null>(null);
  let conflict = $state<{
    book: BookRecord;
    url: string | null;
    local: StoredReadingState;
    remote: KavitaProgress;
    launchSource?: 'continue-banner' | 'catalog' | 'highlights' | undefined;
    remoteChapterLabel?: string | null;
  } | null>(null);
  let conflictRemoteUpdatedAt = $derived(
    conflict ? normalizeKavitaUtcTimestamp(conflict.remote.lastModifiedUtc) : null,
  );
  let conflictError = $state('');
  const covers = new SvelteMap<string, string>();
  let coverReloadRequest = $state(0);
  let loading = $state(true);
  let refreshing = $state(false);
  let refreshWork: Promise<boolean> | null = null;
  let refreshController: AbortController | null = null;
  let taxonomyBackfillController: AbortController | null = null;
  let taxonomyBackfillWork: Promise<void> | null = null;
  let activeRefreshForcedFull = false;
  let pendingForceFullRefresh: {
    preserveMessage: boolean;
    requestedRevision: number;
    requestedMessage: string;
    generation: number;
    serverId: string;
    credentialRef: string;
  } | null = null;
  let readerSyncControllers: AbortController[] = [];
  let seriesRecoveryControllers: AbortController[] = [];
  let seriesRecoveryWork: Promise<void> = Promise.resolve();
  const recoveringSeriesIds = new SvelteSet<number>();
  let apiKeyTestController: AbortController | null = null;
  let downloadingBookId = $state<string | null>(null);
  let downloadProbeBookIds = $state<string[]>([]);
  let downloadActive = $derived(Boolean(downloadingBookId) || downloadProbeBookIds.length > 0);
  let downloadPercent = $state<number | null>(null);
  let cleanupInProgress = $state(false);
  let cleanupRevision = 0;
  let localEpubFiles = $state<LocalBookFile[] | null>(null);
  let localReconcileWork: Promise<void> = Promise.resolve();
  let catalogMutationWork: Promise<void> = Promise.resolve();
  let downloadedStorageBytes = $derived(
    localAccessBlocked
      ? 0
      : localEpubFiles !== null
        ? localEpubFiles.reduce((sum, file) => sum + file.size, 0)
        : books.reduce((sum, book) => sum + (book.downloadPath ? (book.fileSize ?? 0) : 0), 0),
  );
  let coverCacheStorageBytes = $state(0);
  let coverCacheStorageSequence = 0;
  let totalStorageBytes = $derived(
    localAccessBlocked ? 0 : downloadedStorageBytes + coverCacheStorageBytes,
  );
  let removableDownloadCount = $derived.by(() => {
    if (localAccessBlocked) return 0;
    const catalogBooks = books.length > 0 ? books : seededBooks;
    const candidates = catalogBooks.filter((book) => Boolean(book.downloadPath));
    if (localEpubFiles === null) return candidates.length;
    const trackedPaths = new Set(
      candidates.map((book) => book.downloadPath).filter((path): path is string => Boolean(path)),
    );
    const unmatched = localEpubFiles.filter((file) => !trackedPaths.has(file.relativePath)).length;
    return candidates.length + unmatched;
  });
  let downloadFailureBook = $state<BookRecord | null>(null);
  let downloadFailureMessage = $state('');
  let downloadFailureStorageFull = $state(false);
  const activeDownloadBook = $derived(books.find((book) => book.id === downloadingBookId));
  let failedDownloadCleanupPath = $state<string | null>(null);
  let downloadNeedsRefresh = $state(false);
  const RECONNECT_FAST_POLL_CHECKS = 30;
  const MAX_RECONNECT_SETTLE_CHECKS = 84;
  let reachability = $state<ReachabilityState>(initialReachability);
  const offline = $derived(reachability.offline);
  const continueSelection = $derived(
    resolveContinueReading(shelfBooks, offline, {
      locale: getResolvedLocale(),
      readingListMembership,
    }),
  );
  const continueBook = $derived(continueSelection?.book ?? null);
  let bannerCause: BannerCause = null;
  let pendingSettledCoverReload = false;
  let initialRefreshPending = false;
  let lastKnownNativeStatus: ConnectionStatus | null = null;
  let reconnectSettleTimer: number | null = null;
  let reconnectSettleChecks = 0;
  type ProgressSyncOptions = {
    manual?: boolean;
    showFeedback?: boolean;
    recoveryProbe?: boolean;
    retryTimerProbe?: boolean;
  };

  type ProgressSyncOutcome =
    | { status: 'completed'; uploadedCount: number }
    | { status: 'unavailable' }
    | { status: 'abortedByDisconnect'; uploadedCount: number }
    | { status: 'skipped' }
    | { status: 'failed'; error: unknown; uploadedCount: number };

  const RESUME_PROBE_COOLDOWN_MS = 5_000;
  let reconnectBringUpActive = false;
  let reconnectRefreshNeeded = false;
  let reconnectSyncRetryTimer: number | null = null;
  let reconnectSyncRetryCount = 0;
  let appBackgroundSequence = 0;
  let handledResumeSequence = 0;
  let lastResumeProbeAtMs: number | null = null;
  let activeResumeProbe: Promise<void> | null = null;
  let message = $state('');
  let messageRevision = 0;
  function normalizeSyncStatus(status: SyncStatus): SyncStatus {
    const conflicts = Array.isArray(status.conflicts) ? status.conflicts : [];
    const conflictCount =
      typeof status.conflictCount === 'number' ? status.conflictCount : conflicts.length;
    return {
      ...status,
      conflictCount,
      conflicts,
    };
  }

  let syncStatus = $state<SyncStatus>({
    pendingCount: 0,
    failedCount: 0,
    conflictCount: 0,
    conflicts: [],
    lastError: null,
    lastUpdatedAt: null,
  });
  let nonConflictPendingCount = $derived(
    Math.max(0, syncStatus.pendingCount - (syncStatus.conflictCount ?? 0)),
  );
  let conflictBookIds = $derived(
    new Set((syncStatus.conflicts ?? []).map((entry) => entry.bookId)),
  );
  let primaryConflict = $derived((syncStatus.conflicts ?? [])[0] ?? null);
  function heldConflictForBook(bookId: string): HeldSyncConflict | null {
    return (syncStatus.conflicts ?? []).find((entry) => entry.bookId === bookId) ?? null;
  }
  let lastSyncError = $state<unknown>(null);
  let syncing = $state(false);
  let syncWork: Promise<void> | null = null;
  let syncAttempt: Promise<ProgressSyncOutcome> | null = null;
  let syncAttemptAllowedProbe = false;
  let syncAttemptShowFeedback = false;
  let pendingReconnectSync = false;
  let activeSyncDisconnectRevision: number | null = null;
  let deferredSync: { showFeedback: boolean } | null = null;
  let activeSyncStartRevision: number | null = null;
  let resolvingOpenProgress = $state(false);
  let openProgressProbe = $state.raw<AbortController | null>(null);
  let activeOpenController: AbortController | null = null;
  let activeDownloadController: AbortController | null = null;
  let activeDownloadSession = $state.raw<EpubDownloadSession | null>(null);
  let downloadCardCancellable = $state(false);
  let downloadCommitting = $state(false);
  let openWork: Promise<void> | null = null;
  let downloadWork: Promise<void> | null = null;
  let openingBookId = $state<string | null>(null);
  let openingBookStartedDownloaded = $state(false);
  const showOpeningBanner = $derived(
    resolvingOpenProgress && (openingBookStartedDownloaded || !downloadActive),
  );
  let openGeneration = $state(0);
  let localProgressWriteGeneration = 0;
  let readingSessionSeq = 0;
  let readerRetryCount = 0;
  let acceptingRemoteProgress = $state(false);
  let savingConflictChoice = $state<'local' | 'remote' | null>(null);
  let reviewingConflictBookId = $state<string | null>(null);
  let reviewingConflictFromMenu = $state(false);
  let conflictReviewError = $state('');
  const conflictBusy = $derived(acceptingRemoteProgress || savingConflictChoice !== null);
  const DISMISSED_RELEASE_PREFERENCE_KEY = 'dismissedReleaseVersion';
  const platform = Capacitor.getPlatform();
  const isAndroid = platform === 'android';
  const nativePlatform = Capacitor.isNativePlatform() || isAndroid || platform === 'ios';
  const displayAppVersion = __APP_VERSION__.split('+', 1)[0] ?? __APP_VERSION__;
  type UpdateCheckState =
    | { kind: 'offline' }
    | { kind: 'up_to_date' }
    | { kind: 'error'; reason: ReleaseCheckErrorReason; httpStatus?: number | undefined }
    | null;
  let settingsVisible = $state(false);
  let notesBackupBusy = $state(false);
  let includeNotesInBackup = $state(true);
  let includePreferencesInBackup = $state(true);
  let notesBackupMessage = $state('');
  let notesBackupError = $state('');
  let restoredExportError = $state('');
  let notesBackupFallback = $state('');
  type NotesBackupRestoreSummary = {
    matchedBookCount: number;
    stagedBookCount: number;
    skippedBookCount: number;
    restoredPositionCount: number;
    restoredBooks: RestoredBackupBookSummary[];
    restoredPreferences?: boolean;
  };
  let lastRestoreSummary = $state<NotesBackupRestoreSummary | null>(null);
  let pasteRestoreText = $state('');
  let showPasteRestore = $state(false);
  let notesBackupSection = $state<HTMLElement | null>(null);
  let notesBackupAlertElement = $state<HTMLParagraphElement | null>(null);
  let notesBackupFileInput = $state<HTMLInputElement | null>(null);
  let restoreFileBackupButton = $state<HTMLButtonElement | null>(null);
  let pasteRestoreToggleButton = $state<HTMLButtonElement | null>(null);
  let pasteRestoreButton = $state<HTMLButtonElement | null>(null);
  const pendingRestoredTransferEvents: RestoredTransferEvent[] = [];
  let pendingRestoredTransferCount = $state(0);
  let drainingRestoredTransferEvents = false;
  type NotesBackupSettingsSession = {
    sequence: number;
    serverId: string;
    baseUrl: string;
    credentialRef: string;
  };
  let checkingForUpdates = $state(false);
  let updateCheckState = $state<UpdateCheckState>(null);
  let updateCheckSequence = 0;
  let checkForUpdatesButton = $state<HTMLButtonElement | null>(null);
  function formatUpdateCheckError(
    reason: ReleaseCheckErrorReason,
    httpStatus?: number | undefined,
  ): string {
    switch (reason) {
      case 'rate_limited':
        return t('settings.updatesErrorRateLimited');
      case 'timeout':
        return t('settings.updatesErrorTimeout');
      case 'http_error':
        return httpStatus !== undefined && httpStatus >= 400
          ? t('settings.updatesErrorHttpStatus', { status: httpStatus })
          : t('settings.updatesErrorHttp');
      case 'network_error':
        return t('settings.updatesErrorNetwork');
    }
  }
  const updateCheckStatus = $derived(
    offline
      ? t('settings.updatesOffline')
      : updateCheckState === null
        ? ''
        : updateCheckState.kind === 'offline'
          ? t('settings.updatesOffline')
          : updateCheckState.kind === 'up_to_date'
            ? t('settings.noUpdatesFound', { version: displayAppVersion })
            : formatUpdateCheckError(updateCheckState.reason, updateCheckState.httpStatus),
  );
  let pendingTheme = $derived<SkeletonTheme>(isSkeletonTheme(theme) ? theme : DEFAULT_THEME);
  let pendingMode = $derived<UiModePreference>(mode);
  let pendingAutoSync = $state(false);
  let reopenLastBookEnabled = $state(true);
  let ratingBadgesEnabled = $state(true);
  let volumeButtonsEnabled = $state(false);
  let invertHardwareButtonsEnabled = $state(false);
  let hardwareButtonsSequence = 0;
  let hardwareButtonsWriteQueue: Promise<void> = Promise.resolve();
  let seriesRatings = $state.raw<SeriesRatings>(emptySeriesRatings(''));
  const activeSeriesRatings = $derived(
    seriesRatings.serverId === activeServer.id ? seriesRatings : null,
  );
  let recordedOpenBookId: string | null = null;
  let replacementApiKey = $state('');
  let showReplacementKey = $state(false);
  let appearanceError = $state('');
  let settingsErrorCause = $state<unknown>(null);
  let settingsError = $derived(
    settingsErrorCause
      ? formatConnectionUpdateError(
          settingsErrorCause,
          'settings.error.updateApiKeyOffline',
          'settings.error.updateApiKeyFailed',
        )
      : '',
  );
  const downloadedMegabytesFormatter = $derived(
    new Intl.NumberFormat(getResolvedLocale(), {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }),
  );
  let themeSwitchSequence = 0;
  let localeSwitchSequence = 0;

  let editingServerAddress = $state(false);
  let addressEditInitialKey = '';
  let nextServerUrl = $state('');
  let allowInsecureServerUrl = $state(false);
  let savingServerAddress = $state(false);
  let addressErrorCause = $state<unknown>(null);
  let addressError = $derived(
    addressErrorCause
      ? formatConnectionUpdateError(
          addressErrorCause,
          'library.msg.offlineConnectToLoad',
          'settings.error.updateAddressFailed',
        )
      : '',
  );
  let addressInvalidField = $state<InvalidConnectionField>(null);
  let addressStatusMessage = $state('');
  let staleCredentialRefs = $state<string[]>(
    untrack(() =>
      [...new Set(initialStaleCredentialRefs ?? [])].filter(
        (ref) => Boolean(ref) && ref !== activeServer.credentialRef,
      ),
    ),
  );
  let pendingCleanupJournal = $state<PendingCleanupJournal>(
    untrack(() =>
      normalizePendingCleanupJournal(initialPendingCleanupJournal, {
        activeServerId: activeServer.id,
        activeCredentialRef: activeServer.credentialRef,
      }),
    ),
  );
  const hasPendingCleanup = $derived(
    staleCredentialRefs.length > 0 || hasPendingCleanupWork(pendingCleanupJournal),
  );
  let currentIdentityBinding: ServerIdentityBinding | null = null;
  let currentPendingGate: PendingServerIdentityGate | null = null;
  let lastVerifiedLibraries: KavitaLibrary[] | null = null;
  let credentialCleanupWarning = $state(
    untrack(
      () =>
        initialCleanupWarning ||
        (staleCredentialRefs.length > 0 || hasPendingCleanupWork(pendingCleanupJournal)
          ? t('settings.warning.staleCredentialCleanup')
          : ''),
    ),
  );
  let retryingCredentialCleanup = $state(false);
  let replacingApiKey = $state(false);
  let deletingServer = $state(false);
  let confirmSubmitting = $state(false);
  let markingDone = $state(false);
  let removingBook = $state(false);
  let updatingWantToRead = $state(false);
  let wantToReadPendingAction = $state<'add' | 'remove' | null>(null);
  let actionMenuError = $state('');
  let libraryConfirmDialog = $state<HTMLElement | null>(null);
  let libraryConfirmRef = $state<{ requestCancel: () => void } | null>(null);
  let libraryConfirmSequence = 0;
  let actionMenuSequence = 0;
  let settingsSequence = 0;
  const actionMenuBusy = $derived(
    markingDone || removingBook || updatingWantToRead || reviewingConflictFromMenu,
  );
  const libraryConfirmBusy = $derived(
    confirmSubmitting ||
      markingDone ||
      removingBook ||
      deletingServer ||
      (cleanupInProgress && libraryConfirm?.kind === 'remove-all-downloads') ||
      (notesBackupBusy && libraryConfirm?.kind === 'notes-backup-mismatch'),
  );
  const settingsDismissBusy = $derived(
    libraryConfirmBusy ||
      savingServerAddress ||
      replacingApiKey ||
      deletingServer ||
      retryingCredentialCleanup ||
      notesBackupBusy,
  );
  let credentialCleanupComplete = false;
  let actionMenuBook = $state<BookRecord | null>(null);
  let actionMenuSynopsis = $state('');
  let actionMenuSynopsisExpanded = $state(false);
  let actionMenuSynopsisEl = $state<HTMLParagraphElement | null>(null);
  let actionMenuSynopsisOverflows = $state(false);
  const actionMenuSynopsisCollapsible = $derived.by(() => {
    const trimmed = actionMenuSynopsis.trim();
    if (!trimmed) return false;
    if (actionMenuSynopsisOverflows) return true;
    if (trimmed.split(/\r?\n/).length > 4) return true;
    const wordCount = trimmed.split(/\s+/).length;
    return wordCount > 36 || trimmed.length > 220;
  });
  let actionMenuDialog = $state<HTMLElement | null>(null);
  const actionMenuReadingLists = $derived(
    actionMenuBook
      ? deriveReadingListNeighbors(
          actionMenuBook.id,
          effectiveShelves.readingLists,
          shelfCatalog.readingListMemberships,
          displayableBooksById,
          getResolvedLocale(),
        )
      : [],
  );

  $effect(() => {
    const el = actionMenuSynopsisEl;
    const text = actionMenuSynopsis;
    const expanded = actionMenuSynopsisExpanded;
    if (!el || !text.trim()) {
      actionMenuSynopsisOverflows = false;
      return;
    }
    if (expanded) return;
    const measure = (): void => {
      if (!actionMenuSynopsisExpanded && el.clientHeight > 0) {
        actionMenuSynopsisOverflows = el.scrollHeight > el.clientHeight + 1;
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  });
  let conflictDialog = $state<HTMLElement | null>(null);
  let pendingMenuCloseFilterFocus: 'shelf' | 'series' | 'author' | 'genre' | 'tag' | null = null;
  let pendingChipDismissFocusIndex: number | null = null;
  let cardFocusedBeforeResultsUpdate = false;
  let settingsDialog = $state<HTMLElement | null>(null);
  let actionMenuOpener: HTMLElement | null = null;
  let conflictOpener: HTMLElement | null = null;
  let serverAddressEditor = $state<HTMLElement | null>(null);
  let changeServerAddressButton = $state<HTMLButtonElement | null>(null);
  let deleteServerButton = $state<HTMLButtonElement | null>(null);
  let settingsTriggerButton = $state<HTMLButtonElement | null>(null);
  let settingsOpener: HTMLElement | null = null;
  let libraryMain = $state<HTMLElement | null>(null);
  let libraryChrome = $state<HTMLElement | null>(null);
  let virtualGrid = $state<HTMLElement | null>(null);
  let gridColumns = $state(2);
  let rowHeight = $state(400);
  let virtualWindow = $state<VirtualWindow>(calculateVirtualWindow(0, 2, 400, 0, 0));
  let focusedRow = $state(-1);
  let measuredListCardHeight = 0;
  let measuredGridMetaHeight = 0;
  let measuredListCardWidth = 0;
  let measuredGridCardWidth = 0;
  let batchListCardHeight = 0;
  let batchGridMetaHeight = 0;
  let batchLayoutKey = '';
  let observedLayoutKey = '';
  let hasMeasuredLayout = false;
  let virtualizedBookCount = 0;
  let measuredTypographyKey = '';
  let cardResizeObserver: ResizeObserver | null = null;
  const mountedCards: HTMLElement[] = [];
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
    const keys = [
      ...new Set(
        booksToCover.map((book) => bookCoverKey(book)).filter((key): key is string => Boolean(key)),
      ),
    ];
    return `${coverReloadRequest}:${keys.join(',')}`;
  });
  let scrollContainer: HTMLElement | null = null;
  let scrollTarget: HTMLElement | Window | null = null;
  let cachedGridWidth = 400;
  let cachedListTop = 0;
  let cachedViewportHeight = 0;
  let cachedStageWidth = 0;
  let cachedStageHeight = 0;
  let cachedChromeWidth = 0;
  let cachedChromeHeight = 0;
  let cachedRootFontPx = 16;
  let cachedTextScaling = 1;
  let typographyMetricsDirty = true;
  let layoutMetricsDirty = true;
  let observedTheme = untrack(() => theme);
  let virtualizationFrame: number | null = null;
  let syncTimer: number | null = null;
  let pendingReaderClose: Promise<void> | null = null;
  let closingReaderGeneration: number | null = null;
  const fallbackBackStack = untrack(() =>
    registerBackHandler
      ? null
      : createBackButtonStack({
          exitApp: () => {
            void Promise.resolve()
              .then(() => App.exitApp())
              .catch(() => {});
          },
        }),
  );
  const effectiveRegisterBackHandler: RegisterBackHandler = (handler) =>
    registerBackHandler ? registerBackHandler(handler) : fallbackBackStack!.register(handler);
  let removeBackHandler: (() => void) | null = null;
  let flushReaderBeforeSync: (() => void) | null = null;
  function registerReaderBeforeFlush(flush: () => void): () => void {
    flushReaderBeforeSync = flush;
    return () => {
      if (flushReaderBeforeSync === flush) {
        flushReaderBeforeSync = null;
      }
    };
  }
  const cleanups: Array<() => Promise<void>> = [];
  const SERIES_DETAIL_BATCH_SIZE = 8;
  const PROGRESSIVE_COMMIT_SERIES_INTERVAL = 250;
  const SYNOPSIS_CACHE_LIMIT = 64;
  const SHELF_ITEM_CONCURRENCY = 4;
  const VIRTUALIZATION_OVERSCAN_ROWS = 2;
  const OFFSCREEN_COVER_LIMIT = 48;
  let destroyed = false;
  let coverLoadController: AbortController | null = null;
  let coverLoadGeneration = 0;
  let actionMenuSynopsisController: AbortController | null = null;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive LRU cache for lazy menu synopses
  const cachedBookSynopses = new Map<string, string>();

  function hasBookReadingProgress(book: BookRecord): boolean {
    return hasReadingProgress(book);
  }

  function progressOf(book: BookRecord): number {
    if (book.pages <= 0) return 0;
    if (book.pages === 1) {
      if (book.hasActiveLocator) {
        return typeof book.localPercentage === 'number' && book.localPercentage > 0
          ? Math.min(99, Math.max(0, book.localPercentage * 100))
          : 0;
      }
      if (book.pagesRead >= 1) return 100;
      return typeof book.localPercentage === 'number' && book.localPercentage > 0
        ? Math.min(100, Math.max(0, book.localPercentage * 100))
        : 0;
    }
    if (book.hasActiveLocator && typeof book.localPercentage === 'number') {
      return Math.min(99, Math.max(0, book.localPercentage * 100));
    }
    if (book.pagesRead > 0) {
      return Math.min(100, (book.pagesRead / book.pages) * 100);
    }
    if (typeof book.localPercentage === 'number' && book.localPercentage > 0) {
      return Math.min(99, Math.max(0, book.localPercentage * 100));
    }
    return 0;
  }

  function fallbackShelfLabel(shelfKey: string): string {
    if (shelfKey === 'highlights') return t('library.shelfHighlights');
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
      case 'size':
        return t('library.sortSize');
      case 'rating':
        return t('library.sortRating');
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
    if (
      value === 'author' ||
      value === 'recent' ||
      value === 'added' ||
      value === 'size' ||
      value === 'rating' ||
      value === 'title'
    ) {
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

  function hasAnyStoredShelves(snapshot: ServerShelvesSnapshot): boolean {
    return (
      snapshot.libraries.length > 0 ||
      snapshot.wantToReadSynced ||
      snapshot.readingLists.length > 0 ||
      snapshot.collections.length > 0
    );
  }

  function clearUnavailableFacets(options: { includeShelf?: boolean } = {}): void {
    const { includeShelf = true } = options;
    if (
      authorFilter &&
      !displayableBooks.some((book) => writersForBook(book).includes(authorFilter))
    ) {
      authorFilter = '';
      void setPreference('libraryAuthor', '');
    }
    if (seriesFilter && !displayableBooks.some((book) => book.series?.trim() === seriesFilter)) {
      seriesFilter = '';
      void setPreference('librarySeries', '');
    }
    if (
      genreFilter &&
      !displayableBooks.some((book) => genresForBook(book).includes(genreFilter))
    ) {
      genreFilter = '';
      void setPreference('libraryGenre', '');
    }
    if (tagFilter && !displayableBooks.some((book) => tagsForBook(book).includes(tagFilter))) {
      tagFilter = '';
      void setPreference('libraryTag', '');
    }
    if (
      includeShelf &&
      shelvesLoaded &&
      !localAccessBlocked &&
      activeShelf !== 'all' &&
      activeShelf !== 'highlights' &&
      !shelfOptions.some((option) => option.key === activeShelf)
    ) {
      activeShelf = 'all';
      void setPreference('libraryShelf', 'all');
      if (sortOrder === 'sequence') {
        sortOrder = 'title';
        void setPreference('librarySort', 'title');
      } else if (sortOrder === 'title') {
        void setPreference('librarySort', 'title');
      }
      resetResultsScroll();
    }
  }

  function dismissFilterChip(
    kind: 'shelf' | 'sort' | 'author' | 'series' | 'genre' | 'tag',
    chipIndex = 0,
  ): void {
    pendingChipDismissFocusIndex = chipIndex;
    if (kind === 'shelf') {
      selectShelf('all');
    } else if (kind === 'sort') {
      setSortOrder(defaultSort);
    } else if (kind === 'series') {
      selectSeriesFilter('');
    } else if (kind === 'genre') {
      selectGenreFilter('');
    } else if (kind === 'tag') {
      selectTagFilter('');
    } else {
      selectAuthorFilter('');
    }
  }

  function handleFilterPanelKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    openCombobox = null;
    filtersVisible = false;
    libraryMain
      ?.querySelector<HTMLButtonElement>('button[aria-controls="library-filter-panel"]')
      ?.focus({ preventScroll: true });
  }

  function pivotFromMenuBySeries(series: string): void {
    if (actionMenuBusy) return;
    const trimmed = series.trim();
    if (!trimmed) return;
    pendingMenuCloseFilterFocus = 'series';
    selectSeriesFilter(trimmed);
    closeMenu();
  }

  function pivotFromMenuByAuthor(author: string): void {
    if (actionMenuBusy) return;
    const trimmed = author.trim();
    if (!trimmed) return;
    pendingMenuCloseFilterFocus = 'author';
    selectAuthorFilter(trimmed);
    closeMenu();
  }

  function pivotFromMenuByGenre(genre: string): void {
    if (actionMenuBusy) return;
    const trimmed = genre.trim();
    if (!trimmed) return;
    pendingMenuCloseFilterFocus = 'genre';
    selectGenreFilter(trimmed);
    closeMenu();
  }

  function pivotFromMenuByReadingList(listId: number): void {
    if (actionMenuBusy) return;
    pendingMenuCloseFilterFocus = 'shelf';
    selectShelf(`reading-list:${listId}`);
    closeMenu();
  }

  function openMenuFromReadingList(book: BookRecord): void {
    if (actionMenuBusy) return;
    const opener = actionMenuOpener;
    openMenu(book);
    actionMenuOpener = opener;
    const body = actionMenuDialog?.querySelector<HTMLElement>('.dialog-body');
    if (body) body.scrollTop = 0;
  }

  function pivotFromMenuByTag(tag: string): void {
    if (actionMenuBusy) return;
    const trimmed = tag.trim();
    if (!trimmed) return;
    pendingMenuCloseFilterFocus = 'tag';
    selectTagFilter(trimmed);
    closeMenu();
  }

  function resetResultsScroll(): void {
    focusedRow = -1;
    const container = resolveScrollContainer();
    if (container) {
      if (container.scrollTop !== 0) {
        container.scrollTop = 0;
      }
    } else if (typeof window !== 'undefined' && window.scrollY > 0) {
      try {
        writeRawScrollTop(0);
      } catch {
        try {
          window.scrollTo({ top: 0, behavior: 'instant' });
        } catch {
          // Ignore unimplemented window scroll APIs in non-browser environments.
        }
      }
    }
    layoutMetricsDirty = true;
    scheduleVirtualWindow();
  }

  function handleSearchInput(event: Event): void {
    query = (event.currentTarget as HTMLInputElement).value;
    resetResultsScroll();
  }

  function clearSearch(event: MouseEvent): void {
    if (document.activeElement === event.currentTarget) {
      libraryMain?.querySelector<HTMLElement>('#library-search')?.focus({ preventScroll: true });
    }
    query = '';
    syncVirtualWindow();
  }

  function highlightsConnectionKey(): string {
    return `${connectionGeneration}:${activeServer.id}:${activeServer.credentialRef}`;
  }

  function invalidateHighlightsCache(options: { resetState?: boolean } = {}): void {
    highlightsCache = null;
    measuredHighlightHeights.clear();
    if (options.resetState) {
      highlightsItems = [];
      highlightsError = '';
      highlightsLoading = false;
      highlightBookFilter = '';
      highlightsWithNotesOnly = false;
      savedHighlightQuery = '';
      savedHighlightCount = 0;
      if (activeShelf === 'highlights') {
        activeShelf = parseShelfPreference(previousBookShelf);
        query = savedBookQuery;
        filtersVisible = previousFiltersVisible;
      }
    }
  }

  async function refreshSavedHighlightCount(): Promise<void> {
    if (destroyed || localAccessBlocked) return;
    const expectedGeneration = connectionGeneration;
    const expectedServerId = activeServer.id;
    const expectedCredentialRef = activeServer.credentialRef;
    const seq = ++highlightsCountSeq;
    try {
      const prefixes = readingNotePreferencePrefixesForServer(expectedServerId, [
        ANNOTATIONS_PREFERENCE_PREFIX,
      ]);
      const preferences = await getPreferencesByPrefix(prefixes);
      if (
        destroyed ||
        seq !== highlightsCountSeq ||
        !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
      ) {
        return;
      }
      savedHighlightCount = countHighlightsInPreferences(preferences, expectedServerId);
    } catch {
      // Ignore background count failures; full load surfaces errors on demand.
    }
  }

  async function ensureHighlightsLoaded(forceReload = false): Promise<void> {
    if (destroyed || localAccessBlocked) return;
    const cacheKey = highlightsConnectionKey();
    if (!forceReload && highlightsCache?.cacheKey === cacheKey) {
      highlightsItems = highlightsCache.items;
      savedHighlightCount = highlightsCache.items.length;
      highlightsError = '';
      highlightsLoading = false;
      return;
    }
    const expectedGeneration = connectionGeneration;
    const expectedServerId = activeServer.id;
    const expectedCredentialRef = activeServer.credentialRef;
    const seq = ++highlightsLoadSeq;
    highlightsLoading = true;
    highlightsError = '';
    try {
      const { candidateReadingNoteBookIds, collectLibraryReadingNotes } =
        await preloadNotesBackup();
      if (
        destroyed ||
        seq !== highlightsLoadSeq ||
        !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
      ) {
        return;
      }
      const preferences = await getPreferencesByPrefix(
        readingNotePreferencePrefixesForServer(expectedServerId, [
          ANNOTATIONS_PREFERENCE_PREFIX,
          NOTE_META_PREFERENCE_PREFIX,
        ]),
      );
      if (
        destroyed ||
        seq !== highlightsLoadSeq ||
        !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
      ) {
        return;
      }
      const candidateIds = new SvelteSet<string>(
        candidateReadingNoteBookIds(preferences, expectedServerId),
      );
      const hydratedById = new SvelteMap<string, BookNoteMetadata>();
      if (!localAccessBlocked) {
        for (const source of [seededBooks, books]) {
          for (const book of source) {
            if (book.serverId === expectedServerId && candidateIds.has(book.id)) {
              hydratedById.set(book.id, book);
            }
          }
        }
      }
      const missingIds = [...candidateIds].filter((bookId) => !hydratedById.has(bookId));
      if (missingIds.length > 0) {
        const fetchedMetadata = await getBookNoteMetadata(expectedServerId, missingIds);
        if (
          destroyed ||
          seq !== highlightsLoadSeq ||
          !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
        ) {
          return;
        }
        for (const book of fetchedMetadata) {
          hydratedById.set(book.id, book);
        }
      }
      const backups = collectLibraryReadingNotes(
        preferences,
        [...hydratedById.values()],
        expectedServerId,
      );
      const flattened = flattenReadingNotesHighlights(backups);
      highlightsCache = { cacheKey, items: flattened };
      highlightsItems = flattened;
      savedHighlightCount = flattened.length;
      if (highlightBookFilter && !flattened.some((item) => item.bookId === highlightBookFilter)) {
        highlightBookFilter = '';
      }
      highlightsError = '';
    } catch {
      if (
        !destroyed &&
        seq === highlightsLoadSeq &&
        isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
      ) {
        highlightsError = t('library.highlightsLoadFailed');
      }
    } finally {
      if (seq === highlightsLoadSeq) {
        highlightsLoading = false;
      }
    }
  }

  function observeHighlightCard(node: HTMLElement, key: string) {
    let currentKey = key;
    if (typeof ResizeObserver !== 'undefined') {
      if (!highlightCardResizeObserver) {
        highlightCardResizeObserver = new ResizeObserver((entries) => {
          let changed = false;
          for (const entry of entries) {
            const target = entry.target as HTMLElement;
            const itemKey = target.dataset.highlightId;
            if (!itemKey) continue;
            const height = Math.ceil(entry.contentRect.height || target.offsetHeight);
            if (height > 0 && measuredHighlightHeights.get(itemKey) !== height) {
              measuredHighlightHeights.set(itemKey, height);
              changed = true;
            }
          }
          if (changed) {
            measuredHighlightRevision += 1;
          }
        });
      }
      highlightCardResizeObserver.observe(node);
    }
    return {
      update(nextKey: string) {
        currentKey = nextKey;
      },
      destroy() {
        highlightCardResizeObserver?.unobserve(node);
        void currentKey;
      },
    };
  }

  function clearHighlightFilters(event?: MouseEvent): void {
    const hadFocus = Boolean(event && document.activeElement === event.currentTarget);
    query = '';
    highlightBookFilter = '';
    highlightsWithNotesOnly = false;
    resetResultsScroll();
    focusResultsAfterClear(hadFocus);
  }

  async function exportFilteredHighlightsMarkdown(): Promise<void> {
    if (exportingHighlightsMarkdown || visibleHighlights.length === 0) return;
    exportingHighlightsMarkdown = true;
    const snapshot = [...visibleHighlights];
    try {
      const [
        { copyTextWithExecFallback, createNotesExportFileName, libraryReadingNotesMarkdown },
        { exportTextDocument },
      ] = await Promise.all([preloadNotesBackup(), preloadDocumentExport()]);
      const grouped = groupHighlightsForMarkdownExport(snapshot);
      if (grouped.length === 0) {
        message = t('notesBackup.emptyLibrary');
        return;
      }
      const content = libraryReadingNotesMarkdown(grouped, {
        locale: getResolvedLocale(),
        heading: t('notesBackup.markdownHeading'),
        bookmarksHeading: t('reader.bookmarks.title'),
        defaultChapter: t('reader.annotations.savedTitle'),
      });
      try {
        const outcome = await exportTextDocument({
          fileName: createNotesExportFileName('md'),
          content,
          mimeType: 'text/markdown',
        });
        if (outcome.kind === 'saved') {
          message = t('notesBackup.savedMarkdown', { filename: outcome.fileName });
        } else if (outcome.kind === 'downloaded') {
          message = t('notesBackup.downloadedMarkdown');
        }
      } catch {
        const copied = await copyTextWithExecFallback(content);
        message = copied ? t('notesBackup.markdownCopied') : t('notesBackup.readFailed');
      }
    } catch {
      message = t('notesBackup.readFailed');
    } finally {
      exportingHighlightsMarkdown = false;
    }
  }

  function selectShelf(nextShelf: string, event?: MouseEvent): void {
    const hadFocus = Boolean(event && document.activeElement === event.currentTarget);
    if (nextShelf === 'highlights') {
      if (activeShelf !== 'highlights') {
        previousBookShelf = activeShelf;
        savedBookQuery = query;
        previousFiltersVisible = filtersVisible;
        filtersVisible = false;
        openCombobox = null;
        query = savedHighlightQuery;
        activeShelf = 'highlights';
      }
      void ensureHighlightsLoaded();
      resetResultsScroll();
      focusResultsAfterClear(hadFocus);
      return;
    }
    if (activeShelf === 'highlights') {
      savedHighlightQuery = query;
      query = savedBookQuery;
      filtersVisible = previousFiltersVisible;
    }
    const parsed = parseShelfPreference(nextShelf);
    activeShelf = parsed;
    previousBookShelf = parsed;
    void setPreference('libraryShelf', parsed);
    if (parsed.startsWith('reading-list:')) {
      sortOrder = 'sequence';
      void setPreference('librarySort', 'sequence');
    } else if (sortOrder === 'sequence') {
      sortOrder = 'title';
      void setPreference('librarySort', 'title');
    }
    resetResultsScroll();
    focusResultsAfterClear(hadFocus);
  }

  function toggleDownloadedOnly(): void {
    downloadedOnly = !downloadedOnly;
    void setPreference('libraryDownloadedOnly', String(downloadedOnly));
    resetResultsScroll();
  }

  function selectReadingStatus(next: ReadingStatusFilter): void {
    readingStatus = next;
    void setPreference(READING_STATUS_PREFERENCE_KEY, readingStatus);
    resetResultsScroll();
  }

  function handleReadingStatusChange(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value;
    selectReadingStatus(resolveReadingStatusPreference(value).filter);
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

  function selectGenreFilter(next: string): void {
    genreFilter = next;
    void setPreference('libraryGenre', genreFilter);
    resetResultsScroll();
  }

  function selectTagFilter(next: string): void {
    tagFilter = next;
    void setPreference('libraryTag', tagFilter);
    resetResultsScroll();
  }

  function handleViewModeChange(next: LibraryViewMode): void {
    viewMode = next;
    void setPreference('libraryView', next);
    syncVirtualWindow();
  }

  function focusResultsAfterClear(hadFocus: boolean): void {
    if (!hadFocus) return;
    void tick().then(() => {
      if (!activeElement() || activeElement() === document.body) {
        libraryMain?.querySelector<HTMLElement>('#library-results')?.focus({ preventScroll: true });
      }
    });
  }

  function clearNarrowingFilters(event?: MouseEvent): void {
    const hadFocus = Boolean(event && document.activeElement === event.currentTarget);
    downloadedOnly = false;
    readingStatus = 'all';
    authorFilter = '';
    seriesFilter = '';
    genreFilter = '';
    tagFilter = '';
    openCombobox = null;
    void setPreference('libraryDownloadedOnly', 'false');
    void setPreference(READING_STATUS_PREFERENCE_KEY, 'all');
    void setPreference('libraryAuthor', '');
    void setPreference('librarySeries', '');
    void setPreference('libraryGenre', '');
    void setPreference('libraryTag', '');
    resetResultsScroll();
    focusResultsAfterClear(hadFocus);
  }

  function clearFilters(event?: MouseEvent): void {
    const hadFocus = Boolean(event && document.activeElement === event.currentTarget);
    query = '';
    activeShelf = 'all';
    downloadedOnly = false;
    readingStatus = 'all';
    authorFilter = '';
    seriesFilter = '';
    genreFilter = '';
    tagFilter = '';
    sortOrder = 'title';
    openCombobox = null;
    void setPreference('libraryShelf', 'all');
    void setPreference('libraryDownloadedOnly', 'false');
    void setPreference(READING_STATUS_PREFERENCE_KEY, 'all');
    void setPreference('librarySort', sortOrder);
    void setPreference('libraryAuthor', authorFilter);
    void setPreference('librarySeries', seriesFilter);
    void setPreference('libraryGenre', genreFilter);
    void setPreference('libraryTag', tagFilter);
    resetResultsScroll();
    focusResultsAfterClear(hadFocus);
  }

  function insecureServer(): boolean {
    return activeServer.baseUrl.toLowerCase().startsWith('http://');
  }

  function isMissingNativeFile(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === 'OS-PLUG-FILE-0008';
  }

  function gridCoverHeight(width: number, columns: number): number {
    const safeWidth = Number.isFinite(width) ? Math.max(0, width) : 0;
    const safeColumns = Math.max(1, Math.floor(Number.isFinite(columns) ? columns : 1));
    const cardWidth = Math.max(0, (safeWidth - (safeColumns - 1) * GRID_GAP_PX) / safeColumns);
    return cardWidth * 1.5;
  }

  function measuredRowHeightFor(width: number, columns: number, mode: LibraryViewMode): number {
    if (mode === 'list') {
      return measuredListCardHeight > 0 ? Math.ceil(measuredListCardHeight) + LIST_ROW_GAP_PX : 0;
    }
    if (measuredGridMetaHeight <= 0) return 0;
    return (
      Math.ceil(gridCoverHeight(width, columns) + measuredGridMetaHeight - 1e-9) + GRID_ROW_GAP_PX
    );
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

  function readEntryContentSize(entry: ResizeObserverEntry): { width: number; height: number } {
    const contentBox = entry.contentBoxSize?.[0];
    if (
      contentBox &&
      typeof contentBox.inlineSize === 'number' &&
      typeof contentBox.blockSize === 'number'
    ) {
      return {
        width: Math.round(contentBox.inlineSize),
        height: Math.round(contentBox.blockSize),
      };
    }
    const borderBox = entry.borderBoxSize?.[0];
    if (
      borderBox &&
      typeof borderBox.inlineSize === 'number' &&
      typeof borderBox.blockSize === 'number'
    ) {
      return {
        width: Math.round(borderBox.inlineSize),
        height: Math.round(borderBox.blockSize),
      };
    }
    return {
      width: Math.round(entry.contentRect.width),
      height: Math.round(entry.contentRect.height),
    };
  }

  function reobserveMountedCards(): void {
    for (const card of mountedCards) {
      cardResizeObserver?.unobserve(card);
      cardResizeObserver?.observe(card);
    }
  }

  function observeBookCard(node: HTMLElement): { destroy: () => void } {
    mountedCards.push(node);
    cardResizeObserver?.observe(node);
    return {
      destroy() {
        const index = mountedCards.indexOf(node);
        if (index >= 0) mountedCards.splice(index, 1);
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
    const metrics = readTypographyMetrics();
    cachedRootFontPx = metrics.rootFontPx;
    cachedTextScaling = metrics.textScaling;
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
      if (container.clientWidth > 0 || container.clientHeight > 0) {
        cachedStageWidth = container.clientWidth;
        cachedStageHeight = container.clientHeight;
      }
    } else if (typeof window !== 'undefined') {
      const width = grid.clientWidth || window.innerWidth;
      if (width > 0) cachedGridWidth = width;
      cachedListTop = gridRect.top + window.scrollY;
      cachedViewportHeight = window.innerHeight;
    }
    const chrome = libraryChrome;
    if (chrome && (chrome.clientWidth > 0 || chrome.clientHeight > 0)) {
      cachedChromeWidth = chrome.clientWidth;
      cachedChromeHeight = chrome.clientHeight;
    }
    hasMeasuredLayout = true;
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
    if (nextFocused < 0 || cachedViewportHeight <= 0 || pointerFocusingResults) return;

    const scrollTop = readRawScrollTop();
    if (scrollTop === null) return;
    const rowTop = cachedListTop + nextFocused * rowHeight;
    const bottomAligned = rowTop + rowHeight - cachedViewportHeight;
    const nextScrollTop = Math.max(0, Math.min(rowTop, Math.max(scrollTop, bottomAligned)));
    if (nextScrollTop !== scrollTop) {
      writeRawScrollTop(nextScrollTop);
      updateVirtualWindow();
    }
  }

  let pointerFocusingResults = false;

  function handleResultsPointerDown(): void {
    pointerFocusingResults = true;
    window.requestAnimationFrame(() => {
      pointerFocusingResults = false;
    });
  }

  function handleResultsFocusOut(event: FocusEvent): void {
    const index = bookIndexFromNode(event.relatedTarget);
    const nextFocused = index >= 0 ? Math.floor(index / gridColumns) : -1;
    if (focusedRow !== nextFocused) focusedRow = nextFocused;
  }

  function readRawScrollTop(): number | null {
    if (scrollContainer) return scrollContainer.scrollTop;
    if (typeof window !== 'undefined') return window.scrollY;
    return null;
  }

  function writeRawScrollTop(nextScrollTop: number): void {
    const target = Math.max(0, nextScrollTop);
    if (scrollContainer) {
      if (scrollContainer.scrollTop !== target) {
        scrollContainer.scrollTop = target;
      }
    } else if (typeof window !== 'undefined') {
      const delta = target - window.scrollY;
      if (delta !== 0) {
        window.scrollBy({ top: delta, behavior: 'instant' });
      }
    }
  }

  function cancelScheduledVirtualWindow(): void {
    if (
      virtualizationFrame !== null &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(virtualizationFrame);
    }
    virtualizationFrame = null;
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

  function syncVirtualWindow(): void {
    cancelScheduledVirtualWindow();
    updateVirtualWindow(true);
  }

  function updateVirtualWindow(clampScroll = false): void {
    if (destroyed) return;
    if (!virtualGrid && !hasMeasuredLayout && visibleBooks.length === 0) return;

    const rawScrollBefore = readRawScrollTop();
    if (rawScrollBefore === null) return;

    const prevListTop = cachedListTop;
    const prevColumns = gridColumns;
    const prevRowHeight = rowHeight;
    const prevBookCount = virtualizedBookCount;
    const hadMeasuredLayout = hasMeasuredLayout;

    if (typographyMetricsDirty) refreshTypographyMetrics();
    if (layoutMetricsDirty && virtualGrid) refreshLayoutMetrics();

    const effectiveWidth =
      hasMeasuredLayout || virtualGrid
        ? cachedGridWidth
        : scrollContainer?.clientWidth ||
          (typeof window !== 'undefined' ? window.innerWidth : cachedGridWidth) ||
          cachedGridWidth;
    const effectiveViewportHeight =
      hasMeasuredLayout || virtualGrid
        ? cachedViewportHeight
        : scrollContainer?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0);

    const nextColumns = columnsForLibraryWidth(
      effectiveWidth,
      viewMode,
      cachedRootFontPx,
      GRID_GAP_PX,
    );
    const typographyKey = `${cachedRootFontPx}:${cachedTextScaling}`;
    if (typographyKey !== measuredTypographyKey) {
      measuredTypographyKey = typographyKey;
      measuredListCardHeight = 0;
      measuredGridMetaHeight = 0;
      measuredListCardWidth = 0;
      measuredGridCardWidth = 0;
      batchListCardHeight = 0;
      batchGridMetaHeight = 0;
      batchLayoutKey = '';
    }
    const layoutKey = `${viewMode}:${nextColumns}:${effectiveWidth}:${typographyKey}`;
    const layoutKeyChanged = layoutKey !== observedLayoutKey;
    if (layoutKeyChanged) {
      observedLayoutKey = layoutKey;
      batchLayoutKey = '';
      reobserveMountedCards();
    }

    const estimatedRowHeight = rowHeightFor(
      effectiveWidth,
      nextColumns,
      viewMode,
      cachedRootFontPx,
      cachedTextScaling,
    );
    const measuredRowHeight = measuredRowHeightFor(effectiveWidth, nextColumns, viewMode);
    const nextRowHeight = Math.max(estimatedRowHeight, measuredRowHeight);
    const columnsChanged = prevColumns !== nextColumns;
    const rowHeightChanged = prevRowHeight !== nextRowHeight;
    if (columnsChanged) gridColumns = nextColumns;
    if (rowHeightChanged) rowHeight = nextRowHeight;

    const nextBookCount = visibleBooks.length;
    virtualizedBookCount = nextBookCount;
    if ((columnsChanged || clampScroll) && focusedRow >= 0) {
      syncFocusedRow(nextColumns);
    }

    const nextTotalRows = Math.ceil(nextBookCount / nextColumns);
    const nextTotalHeight = nextTotalRows * nextRowHeight;
    const containerHeight = resultsContainerHeight(nextTotalHeight, viewMode);
    const maxScrollTop =
      nextBookCount === 0
        ? effectiveViewportHeight > 0
          ? Math.max(0, cachedListTop - effectiveViewportHeight)
          : 0
        : effectiveViewportHeight > 0
          ? Math.max(0, cachedListTop + containerHeight - effectiveViewportHeight)
          : cachedListTop + containerHeight;

    let effectiveRawScrollTop = rawScrollBefore;
    const prevScrollOffset = rawScrollBefore - prevListTop;
    const shouldAnchor =
      hadMeasuredLayout &&
      prevBookCount > 0 &&
      nextBookCount > 0 &&
      prevScrollOffset > 0 &&
      (columnsChanged || rowHeightChanged);

    if (shouldAnchor) {
      const prevTotalRows = Math.ceil(prevBookCount / prevColumns);
      const prevRow = Math.min(prevTotalRows - 1, Math.floor(prevScrollOffset / prevRowHeight));
      const withinRow = Math.max(0, prevScrollOffset - prevRow * prevRowHeight);
      const anchorBookIndex = Math.min(nextBookCount - 1, prevRow * prevColumns);
      const nextRow = Math.floor(anchorBookIndex / nextColumns);
      let nextWithinRow = 0;
      if (!columnsChanged) {
        if (layoutKeyChanged) {
          const fraction =
            prevRowHeight > 0 ? Math.min(withinRow, prevRowHeight - 1) / prevRowHeight : 0;
          nextWithinRow = Math.min(nextRowHeight - 1, Math.round(fraction * nextRowHeight));
        } else {
          nextWithinRow = Math.min(withinRow, nextRowHeight - 1);
        }
      }
      effectiveRawScrollTop = Math.min(
        maxScrollTop,
        cachedListTop + nextRow * nextRowHeight + nextWithinRow,
      );
      if (virtualGrid) {
        const nextHeightPx = `${containerHeight}px`;
        if (virtualGrid.style.height !== nextHeightPx) {
          virtualGrid.style.height = nextHeightPx;
        }
      }
      writeRawScrollTop(effectiveRawScrollTop);
    } else if (clampScroll && effectiveRawScrollTop > maxScrollTop) {
      effectiveRawScrollTop = maxScrollTop;
      if (virtualGrid) {
        const nextHeightPx = `${containerHeight}px`;
        if (virtualGrid.style.height !== nextHeightPx) {
          virtualGrid.style.height = nextHeightPx;
        }
      }
      writeRawScrollTop(effectiveRawScrollTop);
    }

    const scrollOffset = effectiveRawScrollTop - cachedListTop;
    if (isHighlightsShelf) {
      highlightsScrollOffset = Math.max(0, scrollOffset);
      if (effectiveViewportHeight > 0) {
        highlightsViewportHeight = effectiveViewportHeight;
      }
    }
    const nextWindow = calculateVirtualWindow(
      nextBookCount,
      nextColumns,
      nextRowHeight,
      scrollOffset,
      effectiveViewportHeight,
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
    control: 'open' | 'conflict' | 'transfer' | 'actions',
  ): Promise<void> {
    if (event.key !== 'Tab' || event.defaultPrevented || !virtualGrid) return;
    const backwards = event.shiftKey;
    const nextIndex = index + (backwards ? -1 : 1);
    if (nextIndex < 0 || nextIndex >= visibleBooks.length) return;
    const currentBook = visibleBooks[index];
    const openDisabled =
      currentBook?.id === downloadingBookId ||
      (!currentBook?.downloadPath &&
        ((currentBook ? pendingBookOpenPreloadBookIds.includes(currentBook.id) : false) ||
          offline ||
          serverTransferBlocked ||
          currentBook?.remoteAvailable === false));
    const hasConflictControl = Boolean(
      currentBook &&
      conflictBookIds.has(currentBook.id) &&
      reviewingConflictBookId === null &&
      !acceptingRemoteProgress,
    );
    const hasTransferControl = Boolean(
      currentBook &&
      ((currentBook.id === downloadingBookId && !downloadCommitting && downloadCardCancellable) ||
        (downloadFailureBook?.id === currentBook.id &&
          !failedDownloadCleanupPath &&
          !downloadNeedsRefresh &&
          !(
            Boolean(downloadingBookId) ||
            offline ||
            serverTransferBlocked ||
            currentBook.remoteAvailable === false
          ))),
    );
    const crossesCard =
      viewMode === 'list'
        ? backwards
          ? control === 'open' ||
            (control === 'conflict' && openDisabled) ||
            (control === 'transfer' && openDisabled && !hasConflictControl) ||
            (control === 'actions' && openDisabled && !hasConflictControl && !hasTransferControl)
          : control === 'actions'
        : backwards
          ? control === 'open' ||
            (control === 'transfer' && openDisabled) ||
            (control === 'actions' && openDisabled && !hasTransferControl) ||
            (control === 'conflict' && openDisabled && !hasTransferControl)
          : hasConflictControl
            ? control === 'conflict'
            : control === 'actions';
    if (!crossesCard) return;
    const nextIsVisible =
      nextIndex >= virtualWindow.startIndex && nextIndex < virtualWindow.endIndex;
    if (nextIsVisible || Math.floor(nextIndex / gridColumns) === focusedRow) return;

    event.preventDefault();
    const nextBook = await scrollToBook(nextIndex);
    const target = backwards
      ? viewMode === 'grid'
        ? (nextBook?.querySelector<HTMLButtonElement>(
            '[data-book-conflict-badge]:not(:disabled)',
          ) ?? nextBook?.querySelector<HTMLButtonElement>('[data-book-actions]'))
        : nextBook?.querySelector<HTMLButtonElement>('[data-book-actions]')
      : nextBook?.querySelector<HTMLButtonElement>(
          '[data-book-open]:not(:disabled), [data-book-conflict-badge]:not(:disabled), [data-download-cancel]:not(:disabled), [data-download-retry]:not(:disabled), [data-book-actions]',
        );
    target?.focus();
  }

  $effect(() => {
    const connKey = highlightsConnectionKey();
    untrack(() => {
      if (highlightsCache && highlightsCache.cacheKey !== connKey) {
        invalidateHighlightsCache({ resetState: true });
        void refreshSavedHighlightCount();
      }
    });
  });

  $effect.pre(() => {
    if (reading) return;
    void visibleBooks;
    void activeShelf;
    void sortOrder;
    void authorFilter;
    void seriesFilter;
    void genreFilter;
    void tagFilter;
    untrack(() => {
      const currentActive = activeElement();
      cardFocusedBeforeResultsUpdate = Boolean(
        (virtualGrid && currentActive && virtualGrid.contains(currentActive)) || focusedRow >= 0,
      );
    });
  });

  $effect(() => {
    if (reading) {
      untrack(() => {
        if (focusedRow !== -1) focusedRow = -1;
      });
      return;
    }
    const currentBooks = visibleBooks;
    void activeShelf;
    void sortOrder;
    void authorFilter;
    void seriesFilter;
    void genreFilter;
    void tagFilter;
    untrack(() => {
      const restoreChipIndex = pendingChipDismissFocusIndex;
      pendingChipDismissFocusIndex = null;
      const hadCardFocus = cardFocusedBeforeResultsUpdate;
      cardFocusedBeforeResultsUpdate = false;

      if (currentBooks.length > 0) {
        if (focusedRow >= 0) syncFocusedRow();
        syncVirtualWindow();
      } else {
        if (focusedRow !== -1) focusedRow = -1;
        syncVirtualWindow();
      }

      const currentActive = activeElement();
      const focusLostOutsideLibrary =
        !currentActive ||
        !libraryMain?.contains(currentActive) ||
        currentActive.matches('[data-view-focus]');
      if (restoreChipIndex !== null || (hadCardFocus && focusLostOutsideLibrary)) {
        focusRemainingChipOrResults(restoreChipIndex ?? 0);
      }
    });
  });

  $effect(() => {
    const overlayActive = Boolean(
      reading || actionMenuBook || conflict || settingsVisible || libraryConfirm,
    );
    onOverlayActiveChange?.(overlayActive);
    return () => onOverlayActiveChange?.(false);
  });

  $effect(() => {
    const [, ids] = visibleCoverKey.split(':');
    if (loading || localAccessBlocked) return;
    const items = ids ? ids.split(',').map((coverKey) => ({ coverKey })) : [];
    untrack(() => void loadCovers(items));
  });

  $effect(() => {
    if (
      !reading &&
      !settingsVisible &&
      !actionMenuBook &&
      !conflict &&
      !libraryConfirm &&
      pendingGateConfirm &&
      !gateConfirmDismissed
    ) {
      const queued = pendingGateConfirm;
      untrack(() => {
        if (isCurrentConnection(queued.generation, queued.serverId, queued.credentialRef)) {
          libraryConfirm = {
            ...queued,
            id: ++libraryConfirmSequence,
            step: 'initial',
            error: undefined,
            opener: activeElement(),
          };
        } else {
          pendingGateConfirm = null;
          gateConfirmDismissed = false;
        }
      });
    }
  });

  $effect(() => {
    if (viewMode === 'grid' || viewMode === 'list') {
      untrack(() => syncVirtualWindow());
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

  let observedStickyBannerKey = '';
  $effect(() => {
    const nextKey = `${showOpeningBanner ? '1' : '0'}:${downloadingBookId ? '1' : '0'}`;
    if (nextKey === observedStickyBannerKey) return;
    const hadKey = observedStickyBannerKey !== '';
    observedStickyBannerKey = nextKey;
    if (hadKey) {
      untrack(() => {
        layoutMetricsDirty = true;
        scheduleVirtualWindow();
      });
    }
  });

  $effect(() => {
    const grid = virtualGrid;
    const chrome = libraryChrome;
    if (!grid) return;

    return untrack(() => {
      if (typographyMetricsDirty) refreshTypographyMetrics();
      if (layoutMetricsDirty) refreshLayoutMetrics();
      updateVirtualWindow();
      const container = resolveScrollContainer();

      const resizeObserver =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver((entries) => {
              let geometryChanged = false;
              let viewportHeightChanged = false;
              for (const entry of entries) {
                const { width, height } = readEntryContentSize(entry);
                if (entry.target === container) {
                  if (width !== cachedStageWidth) geometryChanged = true;
                  if (height !== cachedStageHeight && height > 0) {
                    cachedViewportHeight = height;
                    viewportHeightChanged = true;
                  }
                  cachedStageWidth = width;
                  cachedStageHeight = height;
                } else if (entry.target === chrome) {
                  if (width !== cachedChromeWidth || height !== cachedChromeHeight) {
                    geometryChanged = true;
                  }
                  cachedChromeWidth = width;
                  cachedChromeHeight = height;
                }
              }
              if (geometryChanged) {
                typographyMetricsDirty = true;
                layoutMetricsDirty = true;
                scheduleVirtualWindow();
              } else if (viewportHeightChanged) {
                updateVirtualWindow();
              }
            })
          : null;
      if (container) resizeObserver?.observe(container);
      if (chrome) resizeObserver?.observe(chrome);

      const cardsObserver =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver((entries) => {
              const activeColumns = columnsForLibraryWidth(
                cachedGridWidth,
                viewMode,
                cachedRootFontPx,
                GRID_GAP_PX,
              );
              const currentCardWidth =
                viewMode === 'list'
                  ? cachedGridWidth
                  : Math.max(
                      0,
                      (cachedGridWidth - (activeColumns - 1) * GRID_GAP_PX) / activeColumns,
                    );
              const currentKey = `${viewMode}:${activeColumns}:${cachedGridWidth}:${cachedRootFontPx}:${cachedTextScaling}`;
              if (currentKey !== batchLayoutKey) {
                batchLayoutKey = currentKey;
                batchListCardHeight =
                  measuredListCardWidth > 0 && currentCardWidth <= measuredListCardWidth
                    ? measuredListCardHeight
                    : 0;
                batchGridMetaHeight =
                  measuredGridCardWidth > 0 && currentCardWidth <= measuredGridCardWidth
                    ? measuredGridMetaHeight
                    : 0;
              }
              let measuredAny = false;
              for (const entry of entries) {
                const rawCardHeight = readEntryBorderBoxHeight(entry);
                if (rawCardHeight <= 0) continue;
                measuredAny = true;
                if (viewMode === 'list') {
                  const cardHeight = Math.ceil(rawCardHeight);
                  if (cardHeight > batchListCardHeight) {
                    batchListCardHeight = cardHeight;
                  }
                } else {
                  const metaHeight = Math.max(
                    0,
                    rawCardHeight - gridCoverHeight(cachedGridWidth, activeColumns),
                  );
                  if (metaHeight > batchGridMetaHeight) {
                    batchGridMetaHeight = metaHeight;
                  }
                }
              }
              if (!measuredAny) return;
              if (viewMode === 'list') {
                measuredListCardHeight = batchListCardHeight;
                measuredListCardWidth = currentCardWidth;
              } else {
                measuredGridMetaHeight = batchGridMetaHeight;
                measuredGridCardWidth = currentCardWidth;
              }
              const estimatedRowHeight = rowHeightFor(
                cachedGridWidth,
                activeColumns,
                viewMode,
                cachedRootFontPx,
                cachedTextScaling,
              );
              const nextRowHeight = Math.max(
                estimatedRowHeight,
                measuredRowHeightFor(cachedGridWidth, activeColumns, viewMode),
              );
              if (nextRowHeight !== rowHeight) {
                syncVirtualWindow();
              }
            })
          : null;
      cardResizeObserver = cardsObserver;
      for (const card of mountedCards) cardsObserver?.observe(card);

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
      if (chrome) mutationObserver?.observe(chrome, { childList: true });
      if (container) mutationObserver?.observe(container, { childList: true });

      return () => {
        typographyMetricsDirty = true;
        layoutMetricsDirty = true;
        if (reading) hasMeasuredLayout = false;
        if (cardResizeObserver === cardsObserver) cardResizeObserver = null;
        cardsObserver?.disconnect();
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
      };
    });
  });

  function handleBackButton(): boolean {
    if (destroyed) return false;
    return handleLibraryBack(
      {
        hasLibraryConfirm: libraryConfirm !== null,
        libraryConfirmBusy,
        hasConflict: Boolean(conflict),
        acceptingRemoteProgress: conflictBusy,
        hasActionMenu: Boolean(actionMenuBook),
        actionMenuBusy,
        hasOpenReader: Boolean(reading),
        resolvingOpenProgress,
        editingServerAddress,
        savingServerAddress,
        settingsBusy: settingsDismissBusy,
        retryingCredentialCleanup,
        settingsVisible,
        hasOpenCombobox: openCombobox !== null,
        filtersVisible,
      },
      {
        cancelLibraryConfirm: () => {
          if (libraryConfirmRef) libraryConfirmRef.requestCancel();
          else cancelLibraryConfirm();
        },
        closeConflict,
        closeMenu,
        closeReader: () => void closeReader(),
        cancelOpenProgress: cancelOpenProgressFromBack,
        cancelServerAddressEdit,
        closeSettings,
        closeCombobox: () => {
          openCombobox = null;
        },
        hideFilters: () => {
          openCombobox = null;
          filtersVisible = false;
        },
      },
    );
  }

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
    const claimedPaths = new SvelteSet<string>();
    for (const item of nextBooks) {
      if (item.downloadPath) claimedPaths.add(item.downloadPath);
    }
    const currentById = new Map(
      books
        .filter((item) => Boolean(item.downloadPath))
        .map((item) => [remapped?.get(item.id) ?? item.id, item]),
    );
    return nextBooks.map((item) => {
      if (item.downloadPath) return item;
      const live = currentById.get(item.id);
      if (!live?.downloadPath || claimedPaths.has(live.downloadPath)) return item;
      claimedPaths.add(live.downloadPath);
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

  function enqueueCatalogMutationWork<T>(task: () => Promise<T>): Promise<T> {
    const run = catalogMutationWork.then(task);
    catalogMutationWork = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function buildRemoveAllDownloadsSnapshot(
    catalogBooks: BookRecord[],
    diskFiles: LocalBookFile[] | null,
  ): RemoveAllDownloadsSnapshot {
    const availableDiskPaths: ReadonlySet<string> | null =
      diskFiles !== null ? new Set(diskFiles.map((file) => file.relativePath)) : null;
    const explicitClaimedPaths: ReadonlySet<string> = new Set(
      catalogBooks.map((book) => book.downloadPath).filter((path): path is string => Boolean(path)),
    );
    const candidateBooks = catalogBooks.filter((book) => {
      if (book.downloadPath) return true;
      if (!availableDiskPaths) return false;
      const expectedPath = bookDownloadPath(book.id, explicitClaimedPaths);
      return Boolean(
        expectedPath &&
        !explicitClaimedPaths.has(expectedPath) &&
        availableDiskPaths.has(expectedPath),
      );
    });
    const bookItems = candidateBooks.map(
      (book) => `book:${book.id}:${book.remoteAvailable === false ? 'unavailable' : 'available'}`,
    );
    const unavailableCount = candidateBooks.filter((book) => book.remoteAvailable === false).length;
    const paths = [
      ...new Set([
        ...candidateBooks.flatMap((book) => (book.downloadPath ? [book.downloadPath] : [])),
        ...(diskFiles ?? []).map((file) => file.relativePath),
      ]),
    ].sort();
    if (diskFiles === null) {
      return {
        count: bookItems.length,
        unavailableCount,
        items: [...bookItems].sort(),
        paths,
      };
    }
    const claimedPaths: ReadonlySet<string> = new Set([
      ...explicitClaimedPaths,
      ...candidateBooks.flatMap((book) => {
        if (book.downloadPath) return [book.downloadPath];
        const expectedPath = bookDownloadPath(book.id, explicitClaimedPaths);
        return expectedPath && !explicitClaimedPaths.has(expectedPath) ? [expectedPath] : [];
      }),
    ]);
    const orphanFileItems = diskFiles
      .filter((file) => !claimedPaths.has(file.relativePath))
      .map((file) => `file:${file.relativePath}`);
    const items = [...bookItems, ...orphanFileItems].sort();
    return {
      count: items.length,
      unavailableCount,
      items,
      paths,
    };
  }

  function isSameRemoveAllSnapshot(
    left: RemoveAllDownloadsSnapshot,
    right: RemoveAllDownloadsSnapshot,
  ): boolean {
    if (left.count !== right.count || left.unavailableCount !== right.unavailableCount) {
      return false;
    }
    if (left.items.length !== right.items.length) return false;
    return (
      left.items.every((item, index) => item === right.items[index]) &&
      left.paths.length === right.paths.length &&
      left.paths.every((path, index) => path === right.paths[index])
    );
  }

  async function collectCleanupCandidates(): Promise<BookRecord[]> {
    const persistedBooks = await getBooks(activeServer.id, { includeDescription: false });
    const persistedDownloaded = persistedBooks.filter((item) => item.downloadPath);
    const seenIds: ReadonlySet<string> = new Set(persistedDownloaded.map((item) => item.id));
    const seenPaths: ReadonlySet<string> = new Set(
      persistedDownloaded
        .map((item) => item.downloadPath)
        .filter((path): path is string => Boolean(path)),
    );
    return [
      ...persistedDownloaded,
      ...books.filter(
        (item) =>
          Boolean(item.downloadPath) &&
          !seenIds.has(item.id) &&
          (!item.downloadPath || !seenPaths.has(item.downloadPath)),
      ),
    ];
  }

  function isCurrentConnection(
    generation: number,
    expectedServerId: string = activeServer.id,
    expectedCredentialRef: string = activeServer.credentialRef,
  ): boolean {
    return (
      !destroyed &&
      !transitioningConnection &&
      connectionGeneration === generation &&
      activeServer.id === expectedServerId &&
      activeServer.credentialRef === expectedCredentialRef
    );
  }

  function trackLocalProgressWrite<T>(operation: () => Promise<T>): Promise<T> {
    activeLocalProgressWrites += 1;
    const previous = localProgressWriteWork;
    const run = previous ? previous.then(operation) : operation();
    const tracked = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        activeLocalProgressWrites = Math.max(0, activeLocalProgressWrites - 1);
        if (localProgressWriteWork === tracked) localProgressWriteWork = null;
      });
    localProgressWriteWork = tracked;
    return run;
  }

  async function readLocalContinuitySnapshot(serverId: string): Promise<{
    localStateReadFailed: boolean;
    preferencesReadFailed: boolean;
    existingBooks: BookRecord[];
    trackedPaths: string[];
    pendingSyncCount: number;
    localDownloadCount: number;
    hasLocalDownloads: boolean;
    previousBinding: ServerIdentityBinding | null;
    previousPendingGate: PendingServerIdentityGate | null;
    loadedCleanupJournal: PendingCleanupJournal;
  }> {
    const inMemoryPaths = books
      .filter(
        (item) =>
          item.serverId === serverId &&
          Boolean(item.downloadPath) &&
          isServerBookDownloadPath(item.downloadPath as string, serverId),
      )
      .map((item) => item.downloadPath as string);

    let localStateReadFailed = false;
    let preferencesReadFailed = false;
    let existingBooks: BookRecord[] = [];
    let trackedPaths: string[] = [...new Set(inMemoryPaths)];
    let pendingSyncCount = 0;
    let localDownloadCount: number;
    let hasLocalDownloads: boolean;
    let previousBinding: ServerIdentityBinding | null = null;
    let previousPendingGate: PendingServerIdentityGate | null = null;
    let loadedCleanupJournal: PendingCleanupJournal = pendingCleanupJournal;

    const [booksResult, statusResult, prefsResult, filesResult] = await Promise.allSettled([
      getBooks(serverId, { includeDescription: false }),
      getSyncStatus(serverId),
      getPreferences([
        SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
        PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
        PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
      ]),
      listDownloadedEpubs(),
    ]);

    if (booksResult.status === 'fulfilled' && Array.isArray(booksResult.value)) {
      existingBooks = booksResult.value;
      trackedPaths = [
        ...new Set([
          ...booksResult.value
            .map((item) => item.downloadPath)
            .filter(
              (path): path is string =>
                typeof path === 'string' &&
                Boolean(path) &&
                isServerBookDownloadPath(path, serverId),
            ),
          ...inMemoryPaths,
        ]),
      ];
    } else {
      localStateReadFailed = true;
    }

    if (
      statusResult.status === 'fulfilled' &&
      statusResult.value &&
      typeof statusResult.value.pendingCount === 'number'
    ) {
      pendingSyncCount = statusResult.value.pendingCount + (statusResult.value.failedCount ?? 0);
    } else {
      localStateReadFailed = true;
    }

    if (filesResult.status === 'fulfilled') {
      const observedFiles = filesResult.value ?? localEpubFiles;
      const serverFilePaths = (observedFiles ?? [])
        .map((file) => file.relativePath)
        .filter((path) => isServerBookDownloadPath(path, serverId));
      localDownloadCount = new Set([...trackedPaths, ...serverFilePaths]).size;
      hasLocalDownloads = localDownloadCount > 0;
    } else {
      localDownloadCount = trackedPaths.length;
      hasLocalDownloads = trackedPaths.length > 0;
      localStateReadFailed = true;
    }

    if (prefsResult.status === 'fulfilled' && prefsResult.value instanceof Map) {
      const prefs = prefsResult.value;
      previousBinding =
        parseServerIdentityBinding(prefs.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY), serverId) ??
        (currentIdentityBinding?.serverId === serverId ? currentIdentityBinding : null);
      previousPendingGate =
        parsePendingServerIdentityGate(
          prefs.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
          serverId,
        ) ?? (currentPendingGate?.serverId === serverId ? currentPendingGate : null);
      const storedJournal = parsePendingCleanupJournal(
        prefs.get(PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY),
      );
      loadedCleanupJournal = normalizePendingCleanupJournal({
        credentialRefs: [...pendingCleanupJournal.credentialRefs, ...storedJournal.credentialRefs],
        rotatedNamespaces: [
          ...pendingCleanupJournal.rotatedNamespaces,
          ...storedJournal.rotatedNamespaces,
        ],
      });
    } else {
      preferencesReadFailed = true;
      localStateReadFailed = true;
    }

    return {
      localStateReadFailed,
      preferencesReadFailed,
      existingBooks,
      trackedPaths,
      pendingSyncCount,
      localDownloadCount,
      hasLocalDownloads,
      previousBinding,
      previousPendingGate,
      loadedCleanupJournal,
    };
  }

  async function isDownloadPathClaimedByAnotherBook(
    targetPath: string,
    ownerBookId: string,
    serverId: string = activeServer.id,
  ): Promise<boolean> {
    if (books.some((item) => item.id !== ownerBookId && item.downloadPath === targetPath)) {
      return true;
    }
    const persistedBooks = await getBooks(serverId, { includeDescription: false }).catch(
      () => null,
    );
    if (!Array.isArray(persistedBooks)) return false;
    return persistedBooks.some(
      (item) => item.id !== ownerBookId && item.downloadPath === targetPath,
    );
  }

  function reconcileLocalDownloads(currentBooks: BookRecord[]): Promise<BookRecord[]> {
    const requestedCleanupRevision = cleanupRevision;
    const requestedGeneration = connectionGeneration;
    const requestedServerId = activeServer.id;
    return enqueueLocalReconcileWork(async () => {
      let baseBooks = currentBooks;
      if (
        destroyed ||
        localAccessBlocked ||
        connectionGeneration !== requestedGeneration ||
        activeServer.id !== requestedServerId
      ) {
        return baseBooks;
      }
      if (cleanupRevision !== requestedCleanupRevision) {
        if (destroyed) return baseBooks;
        baseBooks = await getBooks(requestedServerId, { includeDescription: false });
      }
      if (
        destroyed ||
        cleanupInProgress ||
        removingBook ||
        deletingServer ||
        localAccessBlocked ||
        connectionGeneration !== requestedGeneration ||
        activeServer.id !== requestedServerId
      ) {
        return baseBooks;
      }
      await cleanupInterruptedEpubDownloads();
      if (
        destroyed ||
        cleanupInProgress ||
        removingBook ||
        deletingServer ||
        localAccessBlocked ||
        connectionGeneration !== requestedGeneration ||
        activeServer.id !== requestedServerId
      ) {
        return baseBooks;
      }
      const files = await listDownloadedEpubs().catch(() => null);
      if (
        files === null ||
        destroyed ||
        cleanupInProgress ||
        removingBook ||
        deletingServer ||
        localAccessBlocked ||
        connectionGeneration !== requestedGeneration ||
        activeServer.id !== requestedServerId
      ) {
        return baseBooks;
      }
      localEpubFiles = files;
      if (files.length === 0) return baseBooks;

      const claimedPaths = new SvelteSet<string>();
      for (const item of baseBooks) {
        if (item.downloadPath) claimedPaths.add(item.downloadPath);
      }
      for (const item of books) {
        if (item.downloadPath) claimedPaths.add(item.downloadPath);
      }

      const availablePaths: ReadonlySet<string> = new Set(files.map((file) => file.relativePath));
      let nextFiles = files;
      let nextBooks = baseBooks;
      let deletedInvalidFile = false;

      const isDownloadPathActive = (candidatePath: string): boolean => {
        if (activeDownloadSession?.targetPath === candidatePath) return true;
        if (downloadingBookId && bookDownloadPath(downloadingBookId) === candidatePath) return true;
        return downloadProbeBookIds.some((id) => bookDownloadPath(id) === candidatePath);
      };

      for (const book of baseBooks) {
        if (
          destroyed ||
          cleanupInProgress ||
          removingBook ||
          deletingServer ||
          localAccessBlocked ||
          connectionGeneration !== requestedGeneration ||
          activeServer.id !== requestedServerId
        ) {
          break;
        }
        if (book.downloadPath) continue;
        if (downloadingBookId === book.id || downloadProbeBookIds.includes(book.id)) continue;
        const candidatePath = bookDownloadPath(book.id, claimedPaths);
        if (
          !candidatePath ||
          claimedPaths.has(candidatePath) ||
          !availablePaths.has(candidatePath)
        ) {
          continue;
        }
        if (isDownloadPathActive(candidatePath)) continue;

        let verified: Awaited<ReturnType<typeof verifyDownloadedEpub>>;
        try {
          verified = await verifyDownloadedEpub(candidatePath);
        } catch {
          // Transient read error: keep the file on disk so a future scan can retry.
          continue;
        }
        if (
          destroyed ||
          cleanupInProgress ||
          removingBook ||
          deletingServer ||
          localAccessBlocked ||
          connectionGeneration !== requestedGeneration ||
          activeServer.id !== requestedServerId
        ) {
          break;
        }
        if (
          downloadingBookId === book.id ||
          downloadProbeBookIds.includes(book.id) ||
          claimedPaths.has(candidatePath) ||
          books.some((item) => item.id !== book.id && item.downloadPath === candidatePath) ||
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
          await markDownloaded(book.id, verified.relativePath, verified.size, {
            downloadedBytes: verified.size,
            downloadedPages: verified.spineCount,
            preserveCatalogBaseline: true,
          });
        } catch {
          continue;
        }
        claimedPaths.add(verified.relativePath);
        nextFiles = nextFiles.map((entry) =>
          entry.relativePath === verified.relativePath
            ? { relativePath: verified.relativePath, size: verified.size }
            : entry,
        );
        const downloadedPages =
          verified.spineCount != null && verified.spineCount > 0
            ? verified.spineCount
            : book.pages > 0
              ? book.pages
              : null;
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
        if (
          destroyed ||
          cleanupInProgress ||
          removingBook ||
          deletingServer ||
          localAccessBlocked ||
          connectionGeneration !== requestedGeneration ||
          activeServer.id !== requestedServerId
        ) {
          break;
        }
      }

      if (
        !destroyed &&
        !cleanupInProgress &&
        !removingBook &&
        !deletingServer &&
        !localAccessBlocked &&
        connectionGeneration === requestedGeneration &&
        activeServer.id === requestedServerId
      ) {
        const refreshedFiles = deletedInvalidFile
          ? await listDownloadedEpubs().catch(() => null)
          : null;
        if (
          !destroyed &&
          !cleanupInProgress &&
          !removingBook &&
          !deletingServer &&
          !localAccessBlocked &&
          connectionGeneration === requestedGeneration &&
          activeServer.id === requestedServerId
        ) {
          localEpubFiles = refreshedFiles ?? nextFiles;
        }
      }
      return nextBooks;
    });
  }

  onMount(async () => {
    removeBackHandler = effectiveRegisterBackHandler(handleBackButton);
    void cleanupInterruptedEpubDownloads();
    const container = libraryMain?.closest<HTMLElement>('.app-stage') ?? null;
    scrollContainer = container;
    scrollTarget = container ?? window;
    scrollTarget.addEventListener('scroll', scheduleVirtualWindow, { passive: true });
    window.addEventListener('resize', handleWindowResize);
    scheduleVirtualWindow();

    const mountGeneration = connectionGeneration;
    const mountServerId = activeServer.id;
    const mountCredentialRef = activeServer.credentialRef;
    const initialCleanupRevision = cleanupRevision;
    let preferences: ReadonlyMap<string, string> = new Map<string, string>();
    let savedBooks: BookRecord[] = [];
    let preferencesLoaded = false;
    let didLoadShelves = false;
    try {
      const [loadedPreferences, loadedBooks, loadedShelves] = preloadedStartup
        ? [
            initialPreferences!,
            initialBooks!,
            initialShelves !== undefined
              ? ((didLoadShelves = true), initialShelves)
              : await getServerShelves(mountServerId).then(
                  (res) => {
                    didLoadShelves = true;
                    return res;
                  },
                  () => emptyServerShelves(),
                ),
          ]
        : await Promise.all([
            getPreferences([
              'syncFurthest',
              'libraryShelf',
              'librarySort',
              'libraryAuthor',
              'librarySeries',
              'libraryGenre',
              'libraryTag',
              'libraryView',
              'libraryDownloadedOnly',
              READING_STATUS_PREFERENCE_KEY,
              LEGACY_HIDE_COMPLETED_PREFERENCE_KEY,
              STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
              PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
              SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
              PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
              LAST_OPEN_BOOK_PREFERENCE_KEY,
              REOPEN_LAST_BOOK_PREFERENCE_KEY,
              RATING_BADGES_PREFERENCE_KEY,
              SERIES_RATINGS_PREFERENCE_KEY,
            ]),
            getBooks(mountServerId, { includeDescription: false }),
            getServerShelves(mountServerId).then(
              (res) => {
                didLoadShelves = true;
                return res;
              },
              () => emptyServerShelves(),
            ),
          ]);
      if (!(loadedPreferences instanceof Map) || !Array.isArray(loadedBooks)) {
        throw new Error('Invalid local startup state response');
      }
      preferences = loadedPreferences;
      preferencesLoaded = true;
      savedBooks = loadedBooks;
      shelvesSnapshot = loadedShelves;
      shelvesLoaded = didLoadShelves;
      shelvesSnapshotSynced = didLoadShelves;
      currentIdentityBinding = parseServerIdentityBinding(
        preferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
        mountServerId,
      );
      if (
        !currentIdentityBinding?.corrupted &&
        currentIdentityBinding?.libraries.length &&
        !lastVerifiedLibraries
      ) {
        lastVerifiedLibraries = [...currentIdentityBinding.libraries];
      }
      const persistedGate = parsePendingServerIdentityGate(
        preferences.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
        mountServerId,
      );
      currentPendingGate = persistedGate;
      if (persistedGate !== null || currentIdentityBinding?.corrupted) {
        pendingServerIdentityVerification = true;
      }
    } catch {
      // Fail closed on startup read error, but keep state retryable rather than destructively rotating.
      startupStateReadFailed = true;
      pendingServerIdentityVerification = true;
    }
    if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
      initialNetworkHandoff?.dispose();
      return;
    }
    if (preferencesLoaded) {
      const savedStaleRefs = parseStaleCredentialRefs(
        preferences.get(STALE_CREDENTIAL_REFS_PREFERENCE_KEY),
        mountCredentialRef,
      );
      const savedJournal = parsePendingCleanupJournal(
        preferences.get(PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY),
        { activeServerId: mountServerId, activeCredentialRef: mountCredentialRef },
      );
      const mergedJournal = normalizePendingCleanupJournal(
        {
          credentialRefs: [...savedJournal.credentialRefs, ...pendingCleanupJournal.credentialRefs],
          rotatedNamespaces: [
            ...savedJournal.rotatedNamespaces,
            ...pendingCleanupJournal.rotatedNamespaces,
          ],
        },
        { activeServerId: mountServerId, activeCredentialRef: mountCredentialRef },
      );
      const mergedStaleRefs = [
        ...new Set([...savedStaleRefs, ...staleCredentialRefs, ...mergedJournal.credentialRefs]),
      ].filter((ref) => Boolean(ref) && ref !== mountCredentialRef);

      // If Library was mounted directly with journaled cleanup work (or orphaned pre-save credentials),
      // execute recoverable cleanup before reconciling downloads.
      if (mergedJournal.credentialRefs.length > 0 || mergedJournal.rotatedNamespaces.length > 0) {
        let nextStaleRefs = mergedStaleRefs;
        if (mergedStaleRefs.length > 0) {
          const remainingRefs = await cleanupStaleCredentials(mergedStaleRefs, mountCredentialRef);
          const persistedRefs = await saveStaleCredentialRefs(remainingRefs, {
            previousRefs: savedStaleRefs,
            activeCredentialRef: mountCredentialRef,
          });
          nextStaleRefs = persistedRefs.refs;
          if (remainingRefs.length > 0) {
            credentialCleanupWarning = persistedRefs.persisted
              ? t('settings.warning.staleCredentialCleanup')
              : t('settings.warning.staleCredentialPersistFailed');
          } else if (!persistedRefs.persisted) {
            credentialCleanupWarning = t('settings.warning.staleCredentialStatusPersistFailed');
          }
        }
        staleCredentialRefs = nextStaleRefs;
        onStaleCredentialRefsChange?.([...nextStaleRefs]);

        await enqueueLocalReconcileWork(async () => {
          const remainingNamespaces = await cleanupPendingNamespaceFiles(
            mergedJournal.rotatedNamespaces,
            mountServerId,
          );
          const persistedJournal = await savePendingCleanupJournal(
            { credentialRefs: [], rotatedNamespaces: remainingNamespaces },
            {
              previousJournal: savedJournal,
              activeServerId: mountServerId,
              activeCredentialRef: mountCredentialRef,
            },
          );
          pendingCleanupJournal = persistedJournal.journal;
          onPendingCleanupJournalChange?.(persistedJournal.journal);
          if (remainingNamespaces.length > 0) {
            credentialCleanupWarning =
              credentialCleanupWarning ||
              (persistedJournal.persisted
                ? t('settings.warning.staleCredentialCleanup')
                : t('settings.warning.staleCredentialPersistFailed'));
          } else if (!persistedJournal.persisted) {
            credentialCleanupWarning =
              credentialCleanupWarning || t('settings.warning.staleCredentialStatusPersistFailed');
          }
        });
      } else if (mergedStaleRefs.length > 0) {
        staleCredentialRefs = mergedStaleRefs;
        credentialCleanupWarning =
          credentialCleanupWarning || t('settings.warning.staleCredentialCleanup');
        onStaleCredentialRefsChange?.([...mergedStaleRefs]);
        if (mergedStaleRefs.length !== savedStaleRefs.length) {
          const persistedState = await saveStaleCredentialRefs(mergedStaleRefs, {
            previousRefs: savedStaleRefs,
            activeCredentialRef: mountCredentialRef,
          });
          if (!persistedState.persisted) {
            credentialCleanupWarning = t('settings.warning.staleCredentialPersistFailed');
          }
        }
      }
    }
    if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
      initialNetworkHandoff?.dispose();
      return;
    }
    if (!localAccessBlocked) {
      seededBooks = savedBooks;
    }
    let reconciledBooks = await reconcileLocalDownloads(savedBooks);
    if (destroyed) {
      initialNetworkHandoff?.dispose();
      return;
    }
    pendingAutoSync = (preferences.get('syncFurthest') ?? 'true') === 'true';
    downloadedOnly = parseBooleanPreference(preferences.get('libraryDownloadedOnly'), false);
    const resolvedReadingStatus = resolveReadingStatusPreference(
      preferences.get(READING_STATUS_PREFERENCE_KEY),
      preferences.get(LEGACY_HIDE_COMPLETED_PREFERENCE_KEY),
    );
    readingStatus = resolvedReadingStatus.filter;
    if (resolvedReadingStatus.migrated) {
      void setPreference(READING_STATUS_PREFERENCE_KEY, resolvedReadingStatus.filter);
    }
    activeShelf = parseShelfPreference(preferences.get('libraryShelf'));
    sortOrder = parseSortOrder(preferences.get('librarySort') ?? null, activeShelf);
    authorFilter = preferences.get('libraryAuthor')?.trim() ?? '';
    seriesFilter = preferences.get('librarySeries')?.trim() ?? '';
    genreFilter = preferences.get('libraryGenre')?.trim() ?? '';
    tagFilter = preferences.get('libraryTag')?.trim() ?? '';
    viewMode = parseViewMode(preferences.get('libraryView') ?? null);
    ratingBadgesEnabled = parseRatingBadgesSetting(preferences.get(RATING_BADGES_PREFERENCE_KEY));
    seriesRatings = parseSeriesRatings(
      preferences.get(SERIES_RATINGS_PREFERENCE_KEY),
      mountServerId,
    );
    let mountConnectivityReady = false;
    let preloadedHandoffUnsettled = false;
    if (preloadedStartup) {
      const status = initialNetworkHandoff
        ? await initialNetworkHandoff.consumeForLibrary(handleForwardedNetworkStatus)
        : (initialNetworkStatus ?? null);
      preloadedHandoffUnsettled =
        Capacitor.isNativePlatform() &&
        Boolean(initialNetworkHandoff?.hasUnsettledNativeDisconnect?.());
      if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
        initialNetworkHandoff?.dispose();
        return;
      }
      if (preloadedHandoffUnsettled) {
        lastKnownNativeStatus = { connected: false, connectionType: 'none' };
        seedDisconnectedNativeNetworkStatus({ settle: true });
      } else {
        if (lastKnownNativeStatus === null) {
          lastKnownNativeStatus = status;
        }
        if (Capacitor.isNativePlatform() && !hasNativeOsTransport(lastKnownNativeStatus)) {
          seedDisconnectedNativeNetworkStatus();
        }
      }
    } else if (Capacitor.isNativePlatform()) {
      const nativeSub = await subscribeNativeNetworkTransitions((snapshot) => {
        if (destroyed) return;
        lastKnownNativeStatus = toConnectionStatus(snapshot);
        if (!mountConnectivityReady) return;
        applyAcceptedNetworkStatus(lastKnownNativeStatus);
      }, mountDestroyController.signal);
      cleanups.push(await registerListener(nativeSub));
      if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
        return;
      }
      const seeded = await seedNativeNetworkStatus();
      if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
        return;
      }
      if (lastKnownNativeStatus === null) {
        lastKnownNativeStatus = toConnectionStatus(seeded);
      }
    } else {
      const status = await Network.getStatus().catch(() => null);
      if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
        return;
      }
      lastKnownNativeStatus = status;
    }
    if (cleanupRevision !== initialCleanupRevision) {
      await localReconcileWork;
      if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
        initialNetworkHandoff?.dispose();
        return;
      }
      reconciledBooks = await getBooks(mountServerId, { includeDescription: false });
      if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
        initialNetworkHandoff?.dispose();
        return;
      }
    }
    setCatalogBooks(mergeConcurrentDownloads(reconciledBooks));
    seededBooks = [];
    retainCoversFor(books);
    reachability = createReachabilityState(lastKnownNativeStatus, transportOptions());
    const canValidateStartupShelf =
      shelvesLoaded && (reachability.offline || hasAnyStoredShelves(shelvesSnapshot));
    if (books.length > 0 || (shelvesLoaded && reachability.offline)) {
      clearUnavailableFacets({ includeShelf: canValidateStartupShelf });
    }
    if (hasNativeOsTransport(lastKnownNativeStatus) && reachability.offline) {
      scheduleWebViewOnlineCheck();
    }
    initialRefreshPending = !reachability.offline;
    if (!reachability.offline) {
      refreshing = true;
    }
    loading = false;
    void refreshSyncStatus();
    void refreshSavedHighlightCount();
    if (reachability.offline) {
      bannerCause = 'offline';
      offlineState = disconnectedLibraryState();
    } else {
      bannerCause = null;
      offlineState = null;
    }
    if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
      initialRefreshPending = false;
      if (!refreshWork) refreshing = false;
      initialNetworkHandoff?.dispose();
      return;
    }
    const restoredTransferSubscription = subscribeRestoredTransfer(handleRestoredTransferEvent);
    cleanups.push(async () => {
      restoredTransferSubscription();
      pendingRestoredTransferEvents.length = 0;
      pendingRestoredTransferCount = 0;
    });
    await restoredTransferSubscription.drained.catch(() => undefined);
    if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
      initialRefreshPending = false;
      if (!refreshWork) refreshing = false;
      initialNetworkHandoff?.dispose();
      return;
    }
    mountConnectivityReady = true;
    window.addEventListener('online', handleWindowConnectivityEvent);
    window.addEventListener('offline', handleWindowConnectivityEvent);
    if (Capacitor.isNativePlatform()) {
      if (preloadedStartup) {
        const nativeSub = await subscribeNativeNetworkTransitions((snapshot) => {
          if (destroyed) return;
          lastKnownNativeStatus = toConnectionStatus(snapshot);
          applyAcceptedNetworkStatus(lastKnownNativeStatus);
        }, mountDestroyController.signal);
        initialNetworkHandoff?.dispose();
        cleanups.push(await registerListener(nativeSub));
        if (destroyed || !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)) {
          return;
        }
        if (preloadedHandoffUnsettled) {
          requestNativeNetworkSettle();
        } else {
          const seeded = await seedNativeNetworkStatus();
          if (
            destroyed ||
            !isCurrentConnection(mountGeneration, mountServerId, mountCredentialRef)
          ) {
            return;
          }
          lastKnownNativeStatus = toConnectionStatus(seeded);
          applyAcceptedNetworkStatus(lastKnownNativeStatus);
        }
      }
    } else {
      const networkListenerHandle = await Network.addListener(
        'networkStatusChange',
        handleDirectWebNetworkStatus,
      );
      initialNetworkHandoff?.dispose();
      cleanups.push(await registerListener(networkListenerHandle));
    }
    cleanups.push(
      await registerListener(await App.addListener('appStateChange', handleAppStateChange)),
    );
    if (fallbackBackStack) {
      cleanups.push(
        await registerListener(
          await App.addListener('backButton', () => {
            if (!destroyed) fallbackBackStack.dispatch();
          }),
        ),
      );
    }
    void reopenLastBookOnLaunch(preferences, mountGeneration, mountServerId, mountCredentialRef);
    if (!destroyed && !reachability.offline) {
      if (!mountSyncTriggeredByListener) {
        await syncAndRefresh();
      }
    } else {
      initialRefreshPending = false;
      if (!refreshWork) refreshing = false;
    }
  });

  // A book still recorded as open at launch means the app was closed or killed mid-book.
  $effect(() => {
    const openBookId = reading?.book.id ?? null;
    const serverId = activeServer.id;
    untrack(() => {
      if (openBookId && openBookId !== recordedOpenBookId) {
        recordedOpenBookId = openBookId;
        void setPreference(
          LAST_OPEN_BOOK_PREFERENCE_KEY,
          serializeLastOpenBook({ serverId, bookId: openBookId }),
        ).catch(() => undefined);
      } else if (!openBookId && recordedOpenBookId) {
        recordedOpenBookId = null;
        void setPreference(LAST_OPEN_BOOK_PREFERENCE_KEY, '').catch(() => undefined);
      }
    });
  });

  async function reopenLastBookOnLaunch(
    values: ReadonlyMap<string, string>,
    mountGeneration: number,
    serverId: string,
    credentialRef: string,
  ): Promise<void> {
    // Only the first library mount of a launch may reopen.
    const launchReopenClaimed = claimLaunchReopen();
    if (destroyed) return;
    reopenLastBookEnabled = parseReopenLastBookSetting(values.get(REOPEN_LAST_BOOK_PREFERENCE_KEY));
    const record = parseLastOpenBook(values.get(LAST_OPEN_BOOK_PREFERENCE_KEY));
    if (!launchReopenClaimed || !record) return;
    if (!reopenLastBookEnabled) {
      // This launch does not reopen it, so a later launch must not either.
      if (!reading) void setPreference(LAST_OPEN_BOOK_PREFERENCE_KEY, '').catch(() => undefined);
      return;
    }
    if (reading || conflict || !isCurrentConnection(mountGeneration, serverId, credentialRef)) {
      return;
    }
    const book = resolveReopenBook(record, books, { serverId, offline: reachability.offline });
    if (!book) {
      const waitingForConnection =
        reachability.offline &&
        record.serverId === serverId &&
        books.some(
          (candidate) => candidate.id === record.bookId && candidate.remoteAvailable !== false,
        );
      if (!waitingForConnection) {
        void setPreference(LAST_OPEN_BOOK_PREFERENCE_KEY, '').catch(() => undefined);
      }
      return;
    }
    await open(book);
  }

  async function updateReopenLastBook(next: boolean): Promise<void> {
    reopenLastBookEnabled = next;
    await setPreference(REOPEN_LAST_BOOK_PREFERENCE_KEY, String(next));
  }

  async function updateRatingBadges(next: boolean): Promise<void> {
    ratingBadgesEnabled = next;
    await setPreference(RATING_BADGES_PREFERENCE_KEY, String(next));
  }

  async function refreshHardwareButtonSettings(): Promise<void> {
    if (!nativePlatform) return;
    const requestId = ++hardwareButtonsSequence;
    try {
      const prefs = await getPreferences(['appearance']);
      if (destroyed || requestId !== hardwareButtonsSequence) return;
      const saved = prefs.get('appearance');
      const parsed = saved ? parseAppearance(saved) : defaultAppearance;
      volumeButtonsEnabled = parsed.volumeButtons;
      invertHardwareButtonsEnabled = parsed.invertHardwareButtons;
    } catch {
      // Keep current hardware button toggle state if preference read fails.
    }
  }

  function updateHardwareButtons(
    patch: Partial<Pick<Appearance, 'volumeButtons' | 'invertHardwareButtons'>>,
  ): Promise<void> {
    const requestId = ++hardwareButtonsSequence;
    if (patch.volumeButtons !== undefined) volumeButtonsEnabled = patch.volumeButtons;
    if (patch.invertHardwareButtons !== undefined) {
      invertHardwareButtonsEnabled = patch.invertHardwareButtons;
    }
    const desiredVolumeButtons = volumeButtonsEnabled;
    const desiredInvertHardwareButtons = invertHardwareButtonsEnabled;
    const write = hardwareButtonsWriteQueue
      .catch(() => undefined)
      .then(async () => {
        if (destroyed || requestId !== hardwareButtonsSequence) return;
        const prefs = await getPreferences(['appearance']);
        if (destroyed || requestId !== hardwareButtonsSequence) return;
        const saved = prefs.get('appearance');
        const base = saved ? parseAppearance(saved) : { ...defaultAppearance, mode: pendingMode };
        const next: Appearance = {
          ...base,
          volumeButtons: desiredVolumeButtons,
          invertHardwareButtons: desiredInvertHardwareButtons,
        };
        await setPreference('appearance', serializeAppearance(next));
      });
    hardwareButtonsWriteQueue = write.catch(() => undefined);
    return write;
  }

  function storeSeriesRatings(next: SeriesRatings): void {
    if (sameSeriesRatings(seriesRatings, next)) return;
    seriesRatings = next;
    void setPreference(SERIES_RATINGS_PREFERENCE_KEY, serializeSeriesRatings(next)).catch(
      () => undefined,
    );
  }

  /**
   * Keeps the user's own Kavita ratings from a full series list, then fetches the review text
   * in the background. A failed review request keeps the reviews already saved.
   */
  function applyRemoteSeriesRatings(
    refreshClient: KavitaClient,
    remoteSeries: readonly KavitaSeries[],
    serverId: string,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): void {
    const ratings = ratingsFromSeries(remoteSeries);
    const previous = seriesRatings.serverId === serverId ? seriesRatings.reviews : new Map();
    storeSeriesRatings({ serverId, ratings, reviews: previous });
    if (
      typeof refreshClient.getUserSeriesReviews !== 'function' ||
      typeof refreshClient.getAccountIdentity !== 'function'
    ) {
      return;
    }
    void (async () => {
      const identity = await refreshClient.getAccountIdentity(signal);
      if (!identity?.userId || signal.aborted || !isCurrent()) return;
      const reviews = await refreshClient.getUserSeriesReviews(identity.userId, signal);
      if (signal.aborted || !isCurrent() || seriesRatings.serverId !== serverId) return;
      const plain = reviews
        .map((review) => ({ ...review, body: sanitizeSynopsisToPlainText(review.body) }))
        .filter((review) => remoteSeries.some((series) => series.id === review.seriesId));
      storeSeriesRatings({ ...seriesRatings, reviews: reviewsFromList(plain) });
    })().catch(() => undefined);
  }

  async function registerListener(handle: {
    remove: () => Promise<void>;
  }): Promise<() => Promise<void>> {
    if (destroyed) {
      await handle.remove();
      return async () => {};
    }
    return handle.remove;
  }

  function handleAppStateChange({ isActive }: { isActive: boolean }): void {
    if (destroyed) return;
    if (!isActive) {
      flushReaderBeforeSync?.();
      appBackgroundSequence += 1;
      void waitForPendingLocalProgress()
        .then(() => {
          if (!destroyed && !offline && !isNativeTransportUnsettled()) {
            void syncProgress(false);
          }
        })
        .catch(() => {
          if (!destroyed) message = t('library.msg.storageError');
        });
      return;
    }
    if (handledResumeSequence >= appBackgroundSequence) {
      return;
    }
    handledResumeSequence = appBackgroundSequence;
    if (
      !reachability.kavitaUnreachable ||
      reachability.offline ||
      transitioningConnection ||
      pendingContinuityChoice ||
      isNativeTransportUnsettled() ||
      activeResumeProbe !== null
    ) {
      return;
    }
    const now = readMonotonicTimeMs();
    if (lastResumeProbeAtMs !== null && now - lastResumeProbeAtMs < RESUME_PROBE_COOLDOWN_MS) {
      return;
    }
    lastResumeProbeAtMs = lastResumeProbeAtMs === null ? now : Math.max(lastResumeProbeAtMs, now);
    const probe = (async () => {
      await waitForPendingLocalProgress();
      if (
        destroyed ||
        !reachability.kavitaUnreachable ||
        reachability.offline ||
        transitioningConnection ||
        pendingContinuityChoice ||
        isNativeTransportUnsettled()
      ) {
        return;
      }
      await syncAndRefresh(false, { recoveryProbe: true });
    })()
      .catch(() => {})
      .finally(() => {
        if (activeResumeProbe === probe) {
          activeResumeProbe = null;
        }
      });
    activeResumeProbe = probe;
  }

  function isBrowserOnline(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  function transportOptions() {
    return {
      native: Capacitor.isNativePlatform(),
      browserOnline: isBrowserOnline(),
    };
  }

  function isNativeWebViewOffline(): boolean {
    return Capacitor.isNativePlatform() && !isBrowserOnline();
  }

  function isNativeTransportUnsettled(): boolean {
    return (
      Capacitor.isNativePlatform() &&
      (isNativeWebViewOffline() ||
        isNativeTransportSettling() ||
        (isNativeNetworkTrackingActive() && getSettledNativeTransportGeneration() === null))
    );
  }

  function hasNativeOsTransport(status: ConnectionStatus | null | undefined): boolean {
    return (
      Capacitor.isNativePlatform() &&
      hasActiveTransport(status, { native: true, browserOnline: true })
    );
  }

  function toConnectionStatus(snapshot: NativeNetworkSnapshot): ConnectionStatus {
    return {
      connected: snapshot.connected,
      connectionType: snapshot.connectionType,
    };
  }

  function clearProgressSyncTimer(): void {
    if (syncTimer !== null) {
      window.clearTimeout(syncTimer);
      syncTimer = null;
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

  function disconnectedLibraryState(): OfflineBannerState {
    return {
      kind: 'disconnected',
      hasSavedBooks: displayableBooks.length > 0,
    };
  }

  function abortActiveNetworkProbes(): void {
    refreshController?.abort();
    taxonomyBackfillController?.abort();
    openProgressProbe?.abort();
    abortReaderSyncControllers();
    abortSeriesRecoveryControllers();
    apiKeyTestController?.abort();
    cancelCoverLoading();
    sharedCoverLoader.cancel();
  }

  function abortReaderSyncControllers(): void {
    const controllers = readerSyncControllers;
    readerSyncControllers = [];
    for (const controller of controllers) controller.abort();
  }

  function abortSeriesRecoveryControllers(): void {
    const controllers = seriesRecoveryControllers;
    seriesRecoveryControllers = [];
    for (const controller of controllers) controller.abort();
  }

  const mountDestroyController = new AbortController();
  let disconnectRevision = 0;
  let mountSyncTriggeredByListener = false;
  let forwardedWebStatusInTurn: ConnectionStatus | null = null;

  function handleForwardedNetworkStatus(nextStatus: ConnectionStatus): void {
    if (destroyed) return;
    if (Capacitor.isNativePlatform()) {
      if (nextStatus.connectionType === 'none') {
        lastKnownNativeStatus = nextStatus;
      }
      forwardNativeNetworkStatusEvent(nextStatus);
      return;
    }
    forwardedWebStatusInTurn = nextStatus;
    queueMicrotask(() => {
      if (forwardedWebStatusInTurn === nextStatus) {
        forwardedWebStatusInTurn = null;
      }
    });
    applyAcceptedNetworkStatus(nextStatus);
  }

  function handleDirectWebNetworkStatus(nextStatus: ConnectionStatus): void {
    if (destroyed) return;
    if (forwardedWebStatusInTurn === nextStatus) {
      forwardedWebStatusInTurn = null;
      return;
    }
    applyAcceptedNetworkStatus(nextStatus);
  }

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
        requestNativeNetworkSettle();
        if (!isNativeTransportUnsettled()) {
          applyAcceptedNetworkStatus(lastKnownNativeStatus);
        }
      } else {
        scheduleWebViewOnlineCheck();
      }
    }, delayMs);
  }

  async function flushQueuedProgressOnTransportChange(): Promise<void> {
    if (
      destroyed ||
      serverTransferBlocked ||
      reachability.offline ||
      isNativeTransportUnsettled() ||
      !canAttemptKavitaRequest(reachability)
    ) {
      return;
    }
    if (syncStatus.pendingCount > syncStatus.conflictCount) {
      void syncProgress(false);
      return;
    }
    const expectedGeneration = connectionGeneration;
    const expectedServerId = activeServer.id;
    const expectedCredentialRef = activeServer.credentialRef;
    const current = await getSyncStatus(expectedServerId).catch(() => null);
    if (
      !destroyed &&
      current &&
      !serverTransferBlocked &&
      isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      const normalized = normalizeSyncStatus(current);
      syncStatus = normalized;
      if (
        normalized.pendingCount > normalized.conflictCount &&
        !isNativeTransportUnsettled() &&
        canAttemptKavitaRequest(reachability)
      ) {
        void syncProgress(false);
      }
    }
  }

  function handleWindowConnectivityEvent(): void {
    if (!Capacitor.isNativePlatform() || destroyed) return;
    if (isNativeWebViewOffline()) {
      notifyNativeWebViewOffline();
      applyAcceptedNetworkStatus(lastKnownNativeStatus);
      return;
    }
    if (isNativeTransportSettling()) {
      return;
    }
    if (!hasNativeOsTransport(lastKnownNativeStatus)) {
      void probeNativeNetworkStatus();
      return;
    }
    requestNativeNetworkSettle();
    if (isNativeTransportUnsettled()) {
      return;
    }
    applyAcceptedNetworkStatus(lastKnownNativeStatus);
  }

  function applyDisconnectedState(state: ReachabilityState): void {
    const wasOffline = reachability.offline;
    if (!wasOffline) {
      disconnectRevision += 1;
    }
    clearProgressSyncTimer();
    pendingReconnectSync = false;
    pendingSettledCoverReload = false;
    reconnectBringUpActive = false;
    reconnectRefreshNeeded = false;
    clearReconnectSyncRetryTimer();
    reconnectSyncRetryCount = 0;
    updateCheckSequence += 1;
    checkingForUpdates = false;
    updateCheckState = null;
    reachability = state;
    initialRefreshPending = false;
    if (!wasOffline) {
      abortActiveNetworkProbes();
    }
    if (!refreshWork) refreshing = false;
    if (!isStickyBannerCause(bannerCause)) {
      bannerCause = 'offline';
      offlineState = disconnectedLibraryState();
    }
  }

  function launchReconnectSyncAndRefresh(): void {
    mountSyncTriggeredByListener = true;
    if (syncWork) {
      pendingReconnectSync = true;
      if (
        !Capacitor.isNativePlatform() &&
        activeSyncDisconnectRevision !== null &&
        activeSyncDisconnectRevision !== disconnectRevision
      ) {
        cancelProgressFlush(activeServer.id);
      }
    }
    void syncAndRefresh().catch(() => {});
  }

  function applyAcceptedNetworkStatus(status: ConnectionStatus | null): void {
    const previous = reachability;
    const transition = applyNetworkStatusChange(previous, status, transportOptions());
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
    const recoveringFromOffline = previous.offline;
    const transportChanged = didReachabilityTransportChange(previous, transition.state);
    reachability = transition.state;
    if (transition.shouldReconnect) {
      pendingSettledCoverReload = false;
      clearReconnectSyncRetryTimer();
      reconnectSyncRetryCount = 0;
      reconnectBringUpActive = Capacitor.isNativePlatform() && recoveringFromOffline;
      reconnectRefreshNeeded = reconnectBringUpActive;
      initialRefreshPending = true;
      if (!isStickyBannerCause(bannerCause)) {
        bannerCause = null;
        offlineState = null;
      }
      launchReconnectSyncAndRefresh();
    } else {
      if (pendingSettledCoverReload && !reachability.kavitaUnreachable && !loading) {
        pendingSettledCoverReload = false;
        if (!initialRefreshPending) {
          evictFallbackCovers();
        }
        coverReloadRequest += 1;
      }
      if (transportChanged && !isNativeTransportUnsettled()) {
        if (syncWork) {
          pendingReconnectSync = true;
        } else {
          void flushQueuedProgressOnTransportChange();
        }
      }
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
    const hadOutageBanner = isOutageBannerCause(bannerCause);
    reachability = applyKavitaSuccess(reachability);
    if (wasUnreachable || hadOutageBanner) {
      if (hadOutageBanner) {
        bannerCause = null;
      }
      if (!isStickyBannerCause(bannerCause)) {
        offlineState = null;
      }
      if (!initialRefreshPending) {
        evictFallbackCovers();
      }
      coverReloadRequest += 1;
    }
  }

  function webNetworkAvailable(options: { manual?: boolean } = {}): boolean {
    if (destroyed || !canAttemptKavitaRequest(reachability, options)) return false;
    if (!transportOptions().browserOnline) {
      applyAcceptedNetworkStatus({ connected: false, connectionType: 'none' });
      return false;
    }
    return canAttemptKavitaRequest(reachability, options);
  }

  async function networkAvailable(options: { manual?: boolean } = {}): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return webNetworkAvailable(options);
    if (destroyed || !canAttemptKavitaRequest(reachability, options)) return false;
    if (isNativeWebViewOffline()) {
      notifyNativeWebViewOffline();
      applyAcceptedNetworkStatus(lastKnownNativeStatus);
      return false;
    }
    if (isNativeTransportUnsettled()) {
      return false;
    }
    const disconnectAtStart = disconnectRevision;
    const connected = await isNativeNetworkConnected();
    if (destroyed || disconnectRevision !== disconnectAtStart) return false;
    if (!connected || isNativeTransportUnsettled()) {
      if (!connected && !reachability.offline && isNativeWebViewOffline()) {
        applyAcceptedNetworkStatus(lastKnownNativeStatus);
      }
      return false;
    }
    return !destroyed && canAttemptKavitaRequest(reachability, options);
  }

  function createTransportGenerationGuard(options: {
    manual: boolean;
  }): (signal?: AbortSignal) => Promise<boolean> {
    const startDisconnect = disconnectRevision;
    let lockedGeneration: number | null = isNativeNetworkTrackingActive()
      ? getSettledNativeTransportGeneration()
      : null;
    return async (signal?: AbortSignal): Promise<boolean> => {
      if (destroyed || signal?.aborted || disconnectRevision !== startDisconnect) {
        return false;
      }
      const available = await networkAvailable(options);
      if (!available || destroyed || signal?.aborted || disconnectRevision !== startDisconnect) {
        return false;
      }
      if (Capacitor.isNativePlatform() && isNativeNetworkTrackingActive()) {
        const currentGeneration = getSettledNativeTransportGeneration();
        if (currentGeneration === null) {
          return false;
        }
        if (lockedGeneration === null) {
          lockedGeneration = currentGeneration;
        } else if (currentGeneration !== lockedGeneration) {
          return false;
        }
      }
      return true;
    };
  }

  async function probeDownloadTransport(): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return webNetworkAvailable({ manual: true });
    if (destroyed || !canAttemptKavitaRequest(reachability, { manual: true })) return false;
    if (isNativeWebViewOffline()) {
      notifyNativeWebViewOffline();
      applyAcceptedNetworkStatus(lastKnownNativeStatus);
      return false;
    }
    if (isNativeTransportUnsettled()) {
      return false;
    }
    const disconnectAtStart = disconnectRevision;
    const snapshot = await probeNativeNetworkStatus();
    if (destroyed || snapshot === null || disconnectRevision !== disconnectAtStart) {
      return false;
    }
    if (!snapshot.active || isNativeTransportUnsettled()) {
      return false;
    }
    return canAttemptKavitaRequest(reachability, { manual: true });
  }

  async function ensureClientTransport(signal?: AbortSignal): Promise<boolean> {
    if (destroyed || signal?.aborted || isNativeTransportUnsettled()) return false;
    const available = await networkAvailable({ manual: true });
    return available && !destroyed && !signal?.aborted && !isNativeTransportUnsettled();
  }

  async function refreshSyncStatus(): Promise<void> {
    const expectedGeneration = connectionGeneration;
    const expectedServerId = activeServer.id;
    try {
      const status = await getSyncStatus(expectedServerId);
      if (
        !destroyed &&
        connectionGeneration === expectedGeneration &&
        activeServer.id === expectedServerId
      ) {
        const normalizedStatus = normalizeSyncStatus(status);
        syncStatus = normalizedStatus;
        if (normalizedStatus.conflictCount === 0) {
          conflictReviewError = '';
        }
        if (!status.lastError) {
          lastSyncError = null;
        }
      }
    } catch {
      // A status read must not block opening the saved library.
    }
  }

  function isOpenBlockingSync(): boolean {
    return (
      Boolean(reading?.remoteAdoption) ||
      (resolvingOpenProgress &&
        (openingBookStartedDownloaded ||
          downloadProbeBookIds.length === 0 ||
          openProgressProbe !== null ||
          downloadingBookId !== null))
    );
  }

  function isNotesBackupBlockingSync(): boolean {
    return notesBackupBusy || libraryConfirm?.kind === 'notes-backup-mismatch';
  }

  function replayDeferredSync(): void {
    if (
      !deferredSync ||
      destroyed ||
      serverTransferBlocked ||
      syncWork ||
      conflict ||
      isOpenBlockingSync() ||
      conflictBusy ||
      isNotesBackupBlockingSync()
    ) {
      return;
    }
    const { showFeedback } = deferredSync;
    deferredSync = null;
    void syncProgress(showFeedback);
  }

  async function executeJournaledNamespaceCleanup(
    journalToRun: PendingCleanupJournal,
    currentServerId: string,
    currentCredentialRef: string,
  ): Promise<void> {
    if (journalToRun.rotatedNamespaces.length === 0) return;
    await enqueueLocalReconcileWork(async () => {
      try {
        await sharedCoverLoader.waitForIdle();
        const remainingNamespaces = await cleanupPendingNamespaceFiles(
          journalToRun.rotatedNamespaces,
          currentServerId,
        );
        const persistedJournal = await savePendingCleanupJournal(
          { credentialRefs: [], rotatedNamespaces: remainingNamespaces },
          {
            previousJournal: journalToRun,
            activeServerId: currentServerId,
            activeCredentialRef: currentCredentialRef,
          },
        );
        pendingCleanupJournal = persistedJournal.journal;
        onPendingCleanupJournalChange?.(persistedJournal.journal);
        if (remainingNamespaces.length > 0) {
          credentialCleanupWarning =
            credentialCleanupWarning ||
            (persistedJournal.persisted
              ? t('settings.warning.staleCredentialCleanup')
              : t('settings.warning.staleCredentialPersistFailed'));
        } else if (!persistedJournal.persisted) {
          credentialCleanupWarning =
            credentialCleanupWarning || t('settings.warning.staleCredentialStatusPersistFailed');
        }
      } finally {
        cleanupRevision += 1;
      }
    });
  }

  async function resetStateForRotatedServer(
    previousServerId: string,
    trackedPaths: readonly string[] = [],
  ): Promise<void> {
    const scopedPaths = trackedPaths.filter((path) =>
      isServerBookDownloadPath(path, previousServerId),
    );
    const trackedSet = new Set(scopedPaths);
    deferredSync = null;
    for (const bookId of Object.keys(failedRelocationErrors)) {
      delete failedRelocationErrors[bookId];
    }
    localProgressWriteErrorMessage = '';
    lastResumeProbeAtMs = null;
    activeResumeProbe = null;
    cancelProgressFlush(previousServerId);
    setCatalogBooks([]);
    seededBooks = [];
    shelvesSnapshot = emptyServerShelves();
    shelvesLoaded = false;
    shelvesSnapshotSynced = false;
    if (activeShelf !== 'all') {
      activeShelf = 'all';
      void setPreference('libraryShelf', 'all');
      if (sortOrder === 'sequence') {
        sortOrder = 'title';
        void setPreference('librarySort', 'title');
      }
    }
    reading = null;
    conflict = null;
    conflictError = '';
    conflictReviewError = '';
    reviewingConflictBookId = null;
    reviewingConflictFromMenu = false;
    savingConflictChoice = null;
    actionMenuBook = null;
    actionMenuError = '';
    if (!deletingServer) libraryConfirm = null;
    downloadFailureBook = null;
    downloadFailureStorageFull = false;
    failedDownloadCleanupPath = null;
    downloadNeedsRefresh = false;
    if (localEpubFiles !== null) {
      localEpubFiles = localEpubFiles.filter(
        (file) =>
          !trackedSet.has(file.relativePath) &&
          !isServerBookDownloadPath(file.relativePath, previousServerId),
      );
    }
    syncStatus = {
      pendingCount: 0,
      failedCount: 0,
      conflictCount: 0,
      conflicts: [],
      lastError: null,
      lastUpdatedAt: null,
    };
    cancelCoverLoading();
    sharedCoverLoader.retain(new Set());
    clearCovers();
    coverReloadRequest += 1;
    cleanupRevision += 1;
    const journalWithRotated = normalizePendingCleanupJournal(
      {
        credentialRefs: pendingCleanupJournal.credentialRefs,
        rotatedNamespaces: [
          ...pendingCleanupJournal.rotatedNamespaces,
          { serverId: previousServerId, trackedPaths: scopedPaths },
        ],
      },
      { activeServerId: activeServer.id, activeCredentialRef: activeServer.credentialRef },
    );
    pendingCleanupJournal = journalWithRotated;
    onPendingCleanupJournalChange?.(journalWithRotated);
    await executeJournaledNamespaceCleanup(
      journalWithRotated,
      activeServer.id,
      activeServer.credentialRef,
    );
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

    if (destroyed) {
      return Promise.resolve({ status: 'skipped' });
    }
    if (
      (!showFeedback && isNativeTransportUnsettled()) ||
      (!allowUnreachableProbe && !canAttemptKavitaRequest(reachability, { manual: false }))
    ) {
      return Promise.resolve({ status: 'unavailable' });
    }
    if (serverTransferBlocked) {
      return Promise.resolve({ status: 'skipped' });
    }
    if (conflict || isOpenBlockingSync() || conflictBusy || isNotesBackupBlockingSync()) {
      deferredSync = { showFeedback: Boolean(deferredSync?.showFeedback || showFeedback) };
      return Promise.resolve({ status: 'skipped' });
    }

    deferredSync = null;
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
        if (pendingReconnectSync && !destroyed && !isNativeTransportUnsettled()) {
          pendingReconnectSync = false;
          void syncProgress({
            showFeedback: false,
            recoveryProbe: reconnectBringUpActive,
          });
        } else {
          replayDeferredSync();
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
    const retryTimerProbe = options.retryTimerProbe ?? false;
    const allowUnreachableProbe = manual || recoveryProbe;

    if (syncAttempt) {
      const inFlightAttempt = syncAttempt;
      const inFlightWork = syncWork;
      const inFlightAllowedProbe = syncAttemptAllowedProbe;
      const inFlightShowFeedback = syncAttemptShowFeedback;
      const outcome = await inFlightAttempt;
      if (inFlightWork) await inFlightWork;
      if (
        !destroyed &&
        !reachability.offline &&
        !isNativeTransportUnsettled() &&
        ((outcome.status === 'unavailable' && !inFlightAllowedProbe && allowUnreachableProbe) ||
          (retryTimerProbe &&
            (outcome.status === 'failed' || outcome.status === 'abortedByDisconnect')))
      ) {
        return startSingleProgressSync({ manual, showFeedback, recoveryProbe });
      }
      if (showFeedback && !inFlightShowFeedback && !destroyed) {
        if (
          outcome.status === 'completed' &&
          syncStatus.pendingCount === 0 &&
          syncStatus.conflictCount === 0 &&
          (outcome.uploadedCount > 0 || !reachability.kavitaUnreachable)
        ) {
          setMessage(t('library.msg.progressSynced'));
        } else if (outcome.status === 'failed' && !hasSyncAuthFailure(outcome.error)) {
          setMessage(t('library.msg.syncWaiting'));
        } else if (
          outcome.status === 'unavailable' ||
          (outcome.status === 'abortedByDisconnect' &&
            syncStatus.pendingCount > syncStatus.conflictCount)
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
    const generation = connectionGeneration;
    const timer = window.setTimeout(() => {
      const retry = async () => {
        while (reconnectSyncRetryTimer === timer && (syncWork || refreshWork)) {
          await Promise.allSettled([syncWork, refreshWork]);
        }
        if (reconnectSyncRetryTimer !== timer) return;
        reconnectSyncRetryTimer = null;
        if (destroyed || offline || !reconnectBringUpActive || connectionGeneration !== generation)
          return;
        if (reconnectRefreshNeeded) {
          await syncAndRefresh(false, { recoveryProbe: true });
        } else {
          await syncProgress({ showFeedback: false, recoveryProbe: true, retryTimerProbe: true });
        }
      };
      void retry().catch(() => {});
    }, delayMs);
    reconnectSyncRetryTimer = timer;
  }

  async function runProgressSync(options: {
    showFeedback: boolean;
    allowUnreachableProbe: boolean;
  }): Promise<ProgressSyncOutcome> {
    const { showFeedback, allowUnreachableProbe } = options;
    const syncGeneration = connectionGeneration;
    const flushServerId = activeServer.id;
    const flushCredentialRef = activeServer.credentialRef;
    const flushBaseUrl = activeServer.baseUrl;
    const flushApiKey = activeApiKey;
    syncing = true;
    activeSyncStartRevision = messageRevision;
    let disconnectAtFlushStart = disconnectRevision;
    activeSyncDisconnectRevision = disconnectAtFlushStart;
    let uploadedCount = 0;
    let stoppedByTransport = false;
    try {
      if (
        destroyed ||
        serverTransferBlocked ||
        !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
      ) {
        return { status: 'skipped' };
      }
      const available = Capacitor.isNativePlatform()
        ? await networkAvailable({ manual: allowUnreachableProbe })
        : webNetworkAvailable({ manual: allowUnreachableProbe });
      if (destroyed || deletingServer) {
        return { status: 'skipped' };
      }
      if (!available) {
        if (!isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)) {
          return { status: 'skipped' };
        }
        if (showFeedback) setMessage(t('library.msg.syncOffline'));
        if (reconnectBringUpActive && Capacitor.isNativePlatform() && !offline && !destroyed) {
          requestNativeNetworkSettle();
          scheduleReconnectSyncRetry(true);
        }
        return { status: 'unavailable' };
      }
      if (
        serverTransferBlocked ||
        !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
      ) {
        return { status: 'skipped' };
      }
      disconnectAtFlushStart = disconnectRevision;
      activeSyncDisconnectRevision = disconnectAtFlushStart;
      if (hasPendingLocalProgress()) {
        await waitForPendingLocalProgress();
      }
      if (
        destroyed ||
        deletingServer ||
        serverTransferBlocked ||
        !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
      ) {
        return { status: 'skipped' };
      }
      const flushTransportGuard = createTransportGenerationGuard({ manual: true });
      const baseFlushClient = new KavitaClient(
        flushBaseUrl,
        flushApiKey,
        async (signal) =>
          !destroyed &&
          disconnectRevision === disconnectAtFlushStart &&
          !serverTransferBlocked &&
          isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef) &&
          (await flushTransportGuard(signal)),
      );
      const flushClient = Object.create(baseFlushClient, {
        getProgress: {
          value: async (chapterId: number, signal?: AbortSignal) => {
            if (
              destroyed ||
              serverTransferBlocked ||
              !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
            ) {
              stoppedByTransport = true;
              throw new KavitaError('No network connection.', 'network', undefined, true);
            }
            if (
              !Capacitor.isNativePlatform() &&
              (disconnectRevision !== disconnectAtFlushStart ||
                !webNetworkAvailable({ manual: true }))
            ) {
              stoppedByTransport = true;
              throw new KavitaError('No network connection.', 'network', undefined, true);
            }
            try {
              const progress = await baseFlushClient.getProgress(chapterId, signal);
              uploadedCount += 1;
              return progress;
            } catch (cause) {
              if (cause instanceof KavitaError && cause.transportDenied) {
                stoppedByTransport = true;
              }
              throw cause;
            }
          },
        },
        saveProgress: {
          value: async (progress: KavitaProgress, signal?: AbortSignal) => {
            if (
              destroyed ||
              serverTransferBlocked ||
              !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
            ) {
              stoppedByTransport = true;
              throw new KavitaError('No network connection.', 'network', undefined, true);
            }
            if (
              !Capacitor.isNativePlatform() &&
              (disconnectRevision !== disconnectAtFlushStart ||
                !webNetworkAvailable({ manual: true }))
            ) {
              stoppedByTransport = true;
              throw new KavitaError('No network connection.', 'network', undefined, true);
            }
            try {
              await baseFlushClient.saveProgress(progress, signal);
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
      await flushProgress(flushClient, flushServerId);
      if (
        destroyed ||
        deletingServer ||
        !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
      ) {
        return { status: 'skipped' };
      }
      const remaining = await getSyncStatus(flushServerId).catch(() => null);
      if (!destroyed && isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)) {
        if (remaining) {
          syncStatus = normalizeSyncStatus(remaining);
          if (!remaining.lastError) {
            lastSyncError = null;
          }
        } else {
          lastSyncError = null;
        }
      }
      const remainingNonConflictPending = Math.max(
        0,
        (remaining?.pendingCount ?? 0) - (remaining?.conflictCount ?? 0),
      );
      if (
        isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef) &&
        disconnectRevision === disconnectAtFlushStart &&
        !stoppedByTransport &&
        !reachability.offline
      ) {
        if (remainingNonConflictPending > 0) {
          if (showFeedback) setMessage(t('library.msg.syncOffline'));
          if (
            reconnectBringUpActive &&
            Capacitor.isNativePlatform() &&
            !pendingReconnectSync &&
            !destroyed
          ) {
            requestNativeNetworkSettle();
            scheduleReconnectSyncRetry(true);
          }
          return { status: 'abortedByDisconnect', uploadedCount };
        }
        if (uploadedCount > 0) {
          markKavitaReachable();
        }
        if (
          !reachability.kavitaUnreachable &&
          !refreshWork &&
          !reconnectRefreshNeeded &&
          remainingNonConflictPending === 0
        ) {
          clearReconnectSyncRetryTimer();
          reconnectSyncRetryCount = 0;
          reconnectBringUpActive = false;
        }
        if (
          showFeedback &&
          remainingNonConflictPending === 0 &&
          (uploadedCount > 0 || !reachability.kavitaUnreachable)
        ) {
          setMessage(
            (remaining?.conflictCount ?? 0) > 0
              ? t('library.msg.syncConflictPaused')
              : t('library.msg.progressSynced'),
          );
        }
        return { status: 'completed', uploadedCount };
      }
      if (
        isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef) &&
        showFeedback &&
        remainingNonConflictPending > 0
      ) {
        setMessage(t('library.msg.syncOffline'));
      }
      return { status: 'abortedByDisconnect', uploadedCount };
    } catch (error) {
      if (
        destroyed ||
        deletingServer ||
        !isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)
      ) {
        return { status: 'skipped' };
      }
      lastSyncError =
        error instanceof AggregateError && error.errors.length > 0 ? error.errors[0] : error;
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
      activeSyncDisconnectRevision = null;
      if (isCurrentConnection(syncGeneration, flushServerId, flushCredentialRef)) {
        await refreshSyncStatus();
      }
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

  function hasUncommittedOpenDownload(excludingBookId?: string): boolean {
    if (!resolvingOpenProgress || !openingBookId) return false;
    if (excludingBookId !== undefined && openingBookId === excludingBookId) return false;
    const openWaitingOnDownloadProbe =
      !openingBookStartedDownloaded &&
      !downloadingBookId &&
      (downloadProbeBookIds.length > 0 || pendingBookOpenPreloadBookIds.length > 0);
    if (openWaitingOnDownloadProbe) return true;
    return (
      downloadingBookId !== null &&
      openingBookId === downloadingBookId &&
      !downloadCommitting &&
      !activeDownloadSession?.committed
    );
  }

  function cancelOpenProgressFromBack(): void {
    if (hasUncommittedOpenDownload()) {
      const targetBookId = downloadingBookId ?? openingBookId;
      const cancelledTitle =
        activeDownloadBook?.title ??
        (targetBookId ? books.find((item) => item.id === targetBookId)?.title : undefined);
      activeDownloadController?.abort();
      cancelActiveOpen();
      if (cancelledTitle) {
        message = t('library.msg.downloadCancelled', { title: cancelledTitle });
      }
      replayDeferredSync();
      return;
    }
    cancelActiveOpen();
    replayDeferredSync();
  }

  onDestroy(() => {
    destroyed = true;
    deferredSync = null;
    activeResumeProbe = null;
    pendingReconnectSync = false;
    mountDestroyController.abort();
    initialNetworkHandoff?.dispose();
    activeDownloadController?.abort();
    activeDownloadController = null;
    actionMenuSynopsisController?.abort();
    actionMenuSynopsisController = null;
    cancelActiveOpen();
    abortReaderSyncControllers();
    apiKeyTestController?.abort();
    while (activeFocusHandoffs.length > 0) {
      activeFocusHandoffs.pop()?.();
    }
    removeBackHandler?.();
    removeBackHandler = null;
    onReaderOpenChange?.(false);
    clearProgressSyncTimer();
    clearReconnectSettleTimer();
    clearReconnectSyncRetryTimer();
    if (virtualizationFrame !== null) window.cancelAnimationFrame(virtualizationFrame);
    highlightCardResizeObserver?.disconnect();
    highlightCardResizeObserver = null;
    scrollTarget?.removeEventListener('scroll', scheduleVirtualWindow);
    window.removeEventListener('resize', handleWindowResize);
    window.removeEventListener('online', handleWindowConnectivityEvent);
    window.removeEventListener('offline', handleWindowConnectivityEvent);
    refreshController?.abort();
    taxonomyBackfillController?.abort();
    abortSeriesRecoveryControllers();
    cancelProgressFlush(activeServer.id);
    cancelCoverLoading();
    clearCovers();
    sharedCoverLoader.cancel();
    cleanups.forEach((remove) => void remove());
  });

  async function syncAndRefresh(
    preserveMessage = false,
    options: { recoveryProbe?: boolean } = {},
  ): Promise<void> {
    const startGeneration = connectionGeneration;
    const recoveryProbe = options.recoveryProbe ?? false;
    const baselineRevision = activeSyncStartRevision ?? messageRevision;
    const baselineMessage = activeSyncStartRevision !== null ? '' : message;
    await Promise.all([
      syncProgress({
        showFeedback: false,
        recoveryProbe: recoveryProbe || reconnectBringUpActive,
        retryTimerProbe: recoveryProbe,
      }),
      startRefresh(preserveMessage, baselineRevision, baselineMessage),
    ]);
    if (
      destroyed ||
      transitioningConnection ||
      connectionGeneration !== startGeneration ||
      offline ||
      reachability.kavitaUnreachable ||
      (reconnectRefreshNeeded && reconnectSyncRetryTimer !== null)
    ) {
      return;
    }
    await syncProgress(false);
    if (
      connectionGeneration === startGeneration &&
      reconnectSyncRetryTimer === null &&
      !offline &&
      !reachability.kavitaUnreachable
    ) {
      reconnectBringUpActive = false;
      reconnectRefreshNeeded = false;
      reconnectSyncRetryCount = 0;
    }
  }

  async function refresh(): Promise<void> {
    await startRefresh(false, messageRevision, message, { forceFull: true });
  }

  async function refreshConnectionBeforeSync(): Promise<void> {
    const generation = connectionGeneration;
    const reconciled = await startRefresh(true);
    if (reconciled && generation === connectionGeneration && !destroyed && !serverTransferBlocked) {
      await syncProgress(false);
    }
  }

  function startRefresh(
    preserveMessage: boolean,
    requestedRevision = messageRevision,
    requestedMessage = message,
    options: { forceFull?: boolean } = {},
  ): Promise<boolean> {
    const forceFull = options.forceFull === true;
    const callerGeneration = connectionGeneration;
    const callerServerId = activeServer.id;
    const callerCredentialRef = activeServer.credentialRef;
    if (credentialMissing) {
      initialRefreshPending = false;
      if (!refreshWork) refreshing = false;
      return Promise.resolve(false);
    }
    if (destroyed || transitioningConnection || offline) {
      if (!refreshWork) refreshing = false;
      return Promise.resolve(false);
    }
    if (refreshWork && refreshController?.signal.aborted) {
      return refreshWork.then(() =>
        isCurrentConnection(callerGeneration, callerServerId, callerCredentialRef)
          ? startRefresh(preserveMessage, requestedRevision, requestedMessage, options)
          : false,
      );
    }
    if (refreshWork) {
      if (forceFull && !activeRefreshForcedFull) {
        pendingForceFullRefresh = {
          preserveMessage: pendingForceFullRefresh
            ? pendingForceFullRefresh.preserveMessage && preserveMessage
            : preserveMessage,
          requestedRevision,
          requestedMessage,
          generation: callerGeneration,
          serverId: callerServerId,
          credentialRef: callerCredentialRef,
        };
      }
      return refreshWork;
    }
    activeRefreshForcedFull = forceFull;
    const work = (async () => {
      let result = await refreshCatalog(preserveMessage, requestedRevision, requestedMessage, {
        forceFull,
      });
      while (pendingForceFullRefresh !== null) {
        const next = pendingForceFullRefresh;
        pendingForceFullRefresh = null;
        if (
          destroyed ||
          transitioningConnection ||
          offline ||
          credentialMissing ||
          refreshController?.signal.aborted ||
          !isCurrentConnection(next.generation, next.serverId, next.credentialRef)
        ) {
          result = false;
          break;
        }
        activeRefreshForcedFull = true;
        result = await refreshCatalog(
          next.preserveMessage,
          next.requestedRevision,
          next.requestedMessage,
          { forceFull: true },
        );
      }
      return result;
    })().finally(() => {
      if (refreshWork === work) {
        initialRefreshPending = false;
        refreshController = null;
        refreshWork = null;
        activeRefreshForcedFull = false;
        pendingForceFullRefresh = null;
        refreshing = false;
      }
    });
    refreshWork = work;
    return refreshWork;
  }

  function recordRefreshDiagnostic(endpoint: string, cause: unknown): void {
    recordDiagnostic({
      category:
        cause instanceof KavitaError
          ? cause.kind === 'invalid-response'
            ? 'response'
            : 'request'
          : 'mapping',
      endpoint,
      ...(cause instanceof KavitaError && cause.status ? { status: cause.status } : {}),
      actualType: cause instanceof Error ? 'object' : typeof cause,
      detail: cause instanceof KavitaError ? cause.kind : 'library-refresh-failed',
    });
  }

  async function refreshCatalog(
    preserveMessage: boolean,
    initialRevision: number,
    initialMessage: string,
    options: { forceFull?: boolean } = {},
  ): Promise<boolean> {
    const forceFull = options.forceFull === true;
    let refreshGeneration = connectionGeneration;
    let targetServerId = activeServer.id;
    const refreshCredentialRef = activeServer.credentialRef;
    const refreshBaseUrl = activeServer.baseUrl;
    const refreshApiKey = activeApiKey;
    refreshing = true;
    const controller = new AbortController();
    refreshController = controller;
    taxonomyBackfillController?.abort();
    const snapshotStartedAt = new Date().toISOString();
    let gateCatalogApplied = false;
    let diagnosticEndpoint = '/api/unknown';
    if (!preserveMessage && messageRevision === initialRevision && message === initialMessage) {
      message = '';
    }
    const refreshTransportGuard = createTransportGenerationGuard({ manual: true });
    const ensureRefreshTransport = async (signal?: AbortSignal): Promise<boolean> =>
      !controller.signal.aborted &&
      isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef) &&
      (await refreshTransportGuard(signal));
    const refreshClient = new KavitaClient(refreshBaseUrl, refreshApiKey, ensureRefreshTransport);
    const shelfController = new AbortController();
    const forwardShelfAbort = () => shelfController.abort(controller.signal.reason);
    if (controller.signal.aborted) {
      shelfController.abort(controller.signal.reason);
    } else {
      controller.signal.addEventListener('abort', forwardShelfAbort, { once: true });
    }
    let abortDetailRequests: (() => void) | null = null;
    let shelfFetchPromise: Promise<ServerShelvesUpdate | null> | null = null;
    const startOptionalShelfFetch = (unchangedCatalogFlag: boolean): void => {
      if (
        shelfFetchPromise !== null ||
        shelfController.signal.aborted ||
        pendingServerIdentityVerification ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return;
      }
      shelfFetchPromise = fetchOptionalShelves(
        shelfController.signal,
        refreshClient,
        refreshGeneration,
        targetServerId,
        refreshCredentialRef,
        unchangedCatalogFlag,
      );
    };
    try {
      if (
        !(await refreshTransportGuard(controller.signal)) ||
        controller.signal.aborted ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
      diagnosticEndpoint = '/api/Series/v2';
      const gateActiveAtStart = pendingServerIdentityVerification;
      const skipDeltaCache = gateActiveAtStart || forceFull;
      const [remoteSeries, syncState] = await Promise.all([
        refreshClient.getBookSeries(controller.signal),
        gateActiveAtStart
          ? Promise.resolve({
              fingerprints: new Map<number, SeriesFingerprint>(),
              seriesIdsWithBooks: new Set<number>(),
            })
          : getSeriesSyncState(targetServerId),
      ]);
      if (
        controller.signal.aborted ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
      if (!gateActiveAtStart && !pendingServerIdentityVerification) {
        applyRemoteSeriesRatings(
          refreshClient,
          remoteSeries,
          targetServerId,
          () => isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef),
          controller.signal,
        );
      }

      const remoteSeriesIds = new Set(remoteSeries.map((item) => item.id));
      const summaryDelta = gateActiveAtStart ? null : partitionSeriesDelta(remoteSeries, syncState);
      const shelfCatalogUnchanged = Boolean(
        summaryDelta &&
        summaryDelta.allLocalSeriesUnchanged &&
        summaryDelta.unchangedSeriesIds.size > 0,
      );
      const { unchangedSeriesIds, seriesToFetch, allLocalSeriesUnchanged } =
        skipDeltaCache || !summaryDelta
          ? {
              unchangedSeriesIds: new Set<number>(),
              seriesToFetch: [...remoteSeries],
              allLocalSeriesUnchanged: false,
            }
          : summaryDelta;
      if (!gateActiveAtStart && !pendingServerIdentityVerification) {
        startOptionalShelfFetch(shelfCatalogUnchanged);
      }
      const progressiveRemapped = new SvelteMap<string, string>();
      const progressivelyReconciledSeriesIds = new SvelteSet<number>();
      const allFetchedBooks: BookRecord[] = [];
      const allFetchedFingerprints: SeriesFingerprint[] = [];
      const unpersistedBooks: BookRecord[] = [];
      const unpersistedFingerprints: SeriesFingerprint[] = [];
      const unpersistedReconciledSeriesIds = new SvelteSet<number>();
      const unpersistedMissingSeriesIds = new SvelteSet<number>();
      const pendingBatchBooks: BookRecord[] = [];
      const pendingBatchFingerprints: SeriesFingerprint[] = [];
      const pendingBatchReconciledSeriesIds = new SvelteSet<number>();
      const pendingBatchMissingSeriesIds = new SvelteSet<number>();
      let seriesProcessedSinceCommit = 0;
      const sweep = createCatalogSweepTracker();
      let incomplete = false;
      if (seriesToFetch.length > 0) {
        cachedBookSynopses.clear();
      }

      const fetchSeriesDetail = async (item: KavitaSeries, batchController: AbortController) => {
        let detail: KavitaSeriesDetail;
        try {
          detail = await refreshClient.getSeriesDetail(item.id, batchController.signal);
        } catch (cause) {
          if (
            controller.signal.aborted ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            return { kind: 'aborted' as const };
          }
          if (cause instanceof KavitaError && cause.transportDenied) {
            batchController.abort();
            throw cause;
          }
          if (batchController.signal.aborted) {
            return { kind: 'aborted' as const };
          }
          if (
            gateActiveAtStart ||
            pendingServerIdentityVerification ||
            (cause instanceof KavitaError && cause.kind === 'authentication')
          ) {
            batchController.abort();
            throw cause;
          }
          if (cause instanceof KavitaError && cause.status === 404) {
            recordRefreshDiagnostic('/api/Series/series-detail', cause);
            return { kind: 'missing' as const, seriesId: item.id };
          }
          if (
            !(await refreshTransportGuard(batchController.signal)) ||
            controller.signal.aborted ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            if (
              !controller.signal.aborted &&
              !batchController.signal.aborted &&
              isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
            ) {
              batchController.abort();
              throw new KavitaError('No network connection.', 'network', undefined, true);
            }
            return { kind: 'aborted' as const };
          }
          recordRefreshDiagnostic('/api/Series/series-detail', cause);
          return { kind: 'failed' as const, seriesId: item.id };
        }

        let metadata: KavitaSeriesMetadata | null = null;
        let metadataFailed = false;
        if (seriesDetailNeedsMetadata(detail)) {
          try {
            metadata = await refreshClient.getSeriesMetadata(item.id, batchController.signal);
          } catch (metadataCause) {
            metadataFailed = true;
            if (
              controller.signal.aborted ||
              !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
            ) {
              return { kind: 'aborted' as const };
            }
            if (metadataCause instanceof KavitaError && metadataCause.transportDenied) {
              batchController.abort();
              throw metadataCause;
            }
            if (batchController.signal.aborted) {
              return { kind: 'aborted' as const };
            }
            if (
              !(await refreshTransportGuard(batchController.signal)) ||
              controller.signal.aborted ||
              !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
            ) {
              if (
                !controller.signal.aborted &&
                !batchController.signal.aborted &&
                isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
              ) {
                batchController.abort();
                throw new KavitaError('No network connection.', 'network', undefined, true);
              }
              return { kind: 'aborted' as const };
            }
            if (!(
              metadataCause instanceof KavitaError && metadataCause.kind === 'authentication'
            )) {
              recordRefreshDiagnostic('/api/Series/metadata', metadataCause);
            }
          }
        }

        const mappedBooks = mapSeriesToBooks(targetServerId, item, detail, metadata);
        if (!Capacitor.isNativePlatform()) {
          for (const mappedBook of mappedBooks) {
            const synopsis = sanitizeSynopsisToPlainText(mappedBook.descriptionHtml);
            if (synopsis || !metadataFailed) {
              setCachedBookSynopsis(
                `${mappedBook.serverId}:${mappedBook.seriesId}:${mappedBook.chapterId}`,
                synopsis,
              );
            }
          }
        }
        return {
          kind: 'ok' as const,
          item,
          incomplete: Boolean(detail.incomplete),
          books: mappedBooks,
        };
      };
      let activeDetailRequests = 0;
      const waitingDetailRequests: Array<() => void> = [];
      const startDetailBatch = (start: number) => {
        const batchController = new AbortController();
        const forwardAbort = () => batchController.abort();
        if (controller.signal.aborted) {
          batchController.abort();
        } else {
          controller.signal.addEventListener('abort', forwardAbort, { once: true });
        }
        const results = Promise.all(
          seriesToFetch.slice(start, start + SERIES_DETAIL_BATCH_SIZE).map(async (item) => {
            if (activeDetailRequests >= SERIES_DETAIL_BATCH_SIZE) {
              await new Promise<void>((resolve) => waitingDetailRequests.push(resolve));
            } else {
              activeDetailRequests += 1;
            }
            try {
              return await fetchSeriesDetail(item, batchController);
            } finally {
              const startNext = waitingDetailRequests.shift();
              if (startNext) startNext();
              else activeDetailRequests -= 1;
            }
          }),
        ).finally(() => controller.signal.removeEventListener('abort', forwardAbort));
        // A lookahead failure is reported when its batch is awaited.
        results.catch(() => {});
        return { results, abort: forwardAbort };
      };
      let lookaheadBatch: ReturnType<typeof startDetailBatch> | null = null;
      abortDetailRequests = () => lookaheadBatch?.abort();

      for (let index = 0; index < seriesToFetch.length; index += SERIES_DETAIL_BATCH_SIZE) {
        if (
          controller.signal.aborted ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }
        if (!(await refreshTransportGuard(controller.signal))) {
          throw new KavitaError('No network connection.', 'network', undefined, true);
        }
        const batch = seriesToFetch.slice(index, index + SERIES_DETAIL_BATCH_SIZE);
        diagnosticEndpoint = '/api/Series/series-detail';

        const detailBatch: ReturnType<typeof startDetailBatch> =
          lookaheadBatch ?? startDetailBatch(index);
        // The first batch runs alone so its books are saved and shown as early as possible.
        lookaheadBatch =
          index > 0 && index + SERIES_DETAIL_BATCH_SIZE < seriesToFetch.length
            ? startDetailBatch(index + SERIES_DETAIL_BATCH_SIZE)
            : null;

        const batchBooks: BookRecord[] = [];
        const batchFingerprints: SeriesFingerprint[] = [];
        const batchReconciledSeriesIds = new SvelteSet<number>();
        const batchMissingSeriesIds = new SvelteSet<number>();

        const batchResults = await detailBatch.results;

        if (
          controller.signal.aborted ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }

        for (const result of batchResults) {
          if (result.kind === 'aborted') return false;
          if (result.kind === 'missing') {
            sweep.missingSeriesIds.add(result.seriesId);
            batchMissingSeriesIds.add(result.seriesId);
            continue;
          }
          if (result.kind === 'failed') {
            sweep.failedSeriesIds.add(result.seriesId);
            continue;
          }
          if (result.incomplete) {
            incomplete = true;
            continue;
          }
          batchReconciledSeriesIds.add(result.item.id);
          sweep.reconciledSeriesIds.add(result.item.id);
          if (result.books.length > 0 && hasCompleteSeriesSummary(result.item)) {
            const fingerprint = toSeriesFingerprint(result.item);
            batchFingerprints.push(fingerprint);
            allFetchedFingerprints.push(fingerprint);
            sweep.keptFingerprintSeriesIds.add(result.item.id);
          }
          for (const book of result.books) {
            batchBooks.push(book);
            allFetchedBooks.push(book);
            sweep.fetchedBookIds.add(book.id);
          }
        }

        if (
          controller.signal.aborted ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }

        const hasMoreBatches = index + SERIES_DETAIL_BATCH_SIZE < seriesToFetch.length;
        if (gateActiveAtStart || pendingServerIdentityVerification) {
          unpersistedBooks.push(...batchBooks);
          unpersistedFingerprints.push(...batchFingerprints);
          for (const seriesId of batchReconciledSeriesIds) {
            unpersistedReconciledSeriesIds.add(seriesId);
          }
          for (const seriesId of batchMissingSeriesIds) {
            unpersistedMissingSeriesIds.add(seriesId);
          }
          continue;
        }

        pendingBatchBooks.push(...batchBooks);
        pendingBatchFingerprints.push(...batchFingerprints);
        for (const seriesId of batchReconciledSeriesIds) {
          pendingBatchReconciledSeriesIds.add(seriesId);
        }
        for (const seriesId of batchMissingSeriesIds) {
          pendingBatchMissingSeriesIds.add(seriesId);
        }
        seriesProcessedSinceCommit += batch.length;

        const isFirstBatch = index === 0;
        const reachedCoalescedInterval =
          seriesProcessedSinceCommit >= PROGRESSIVE_COMMIT_SERIES_INTERVAL;
        const shouldFlushPendingBatch = hasMoreBatches
          ? isFirstBatch || reachedCoalescedInterval
          : incomplete || sweep.failedSeriesIds.size > 0;
        if (!hasMoreBatches && !shouldFlushPendingBatch) {
          unpersistedBooks.push(...pendingBatchBooks);
          unpersistedFingerprints.push(...pendingBatchFingerprints);
          for (const seriesId of pendingBatchReconciledSeriesIds) {
            unpersistedReconciledSeriesIds.add(seriesId);
          }
          for (const seriesId of pendingBatchMissingSeriesIds) {
            unpersistedMissingSeriesIds.add(seriesId);
          }
          pendingBatchBooks.length = 0;
          pendingBatchFingerprints.length = 0;
          pendingBatchReconciledSeriesIds.clear();
          pendingBatchMissingSeriesIds.clear();
          seriesProcessedSinceCommit = 0;
        } else if (
          shouldFlushPendingBatch &&
          (pendingBatchBooks.length > 0 ||
            pendingBatchFingerprints.length > 0 ||
            pendingBatchReconciledSeriesIds.size > 0 ||
            pendingBatchMissingSeriesIds.size > 0)
        ) {
          const commitBooks = pendingBatchBooks.splice(0, pendingBatchBooks.length);
          const commitFingerprints = pendingBatchFingerprints.splice(
            0,
            pendingBatchFingerprints.length,
          );
          const commitReconciledSeriesIds = new Set(pendingBatchReconciledSeriesIds);
          const commitMissingSeriesIds = new Set(pendingBatchMissingSeriesIds);
          pendingBatchReconciledSeriesIds.clear();
          pendingBatchMissingSeriesIds.clear();
          seriesProcessedSinceCommit = 0;
          diagnosticEndpoint = '/api/unknown';
          let skippedBatchReconcile = false;
          const batchFingerprintsCovered =
            commitFingerprints.length > 0 &&
            commitFingerprints.every((fp) => commitReconciledSeriesIds.has(fp.seriesId));
          const batchRemapped = await enqueueCatalogMutationWork(async () => {
            if (
              controller.signal.aborted ||
              destroyed ||
              !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
            ) {
              skippedBatchReconcile = true;
              return undefined;
            }
            return reconcileBooks(targetServerId, commitBooks, {
              preserveMissing: true,
              snapshotStartedAt,
              ...(commitReconciledSeriesIds.size > 0
                ? {
                    reconciledSeriesIds: commitReconciledSeriesIds,
                    remoteSeriesIds,
                  }
                : {}),
              ...(batchFingerprintsCovered ? { seriesFingerprints: commitFingerprints } : {}),
              ...(commitMissingSeriesIds.size > 0
                ? { missingSeriesIds: commitMissingSeriesIds }
                : {}),
            });
          });
          if (
            skippedBatchReconcile ||
            controller.signal.aborted ||
            destroyed ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            return false;
          }
          for (const seriesId of commitReconciledSeriesIds) {
            progressivelyReconciledSeriesIds.add(seriesId);
          }
          if (batchRemapped) {
            for (const [oldId, newId] of batchRemapped) {
              progressiveRemapped.set(oldId, newId);
            }
          }
          const batchAffectedSeriesIds = new Set<number>([
            ...commitReconciledSeriesIds,
            ...commitMissingSeriesIds,
          ]);
          if (batchAffectedSeriesIds.size > 0) {
            const persistedBatch = await getBooks(targetServerId, {
              includeDescription: false,
              seriesIds: [...batchAffectedSeriesIds],
            });
            if (
              controller.signal.aborted ||
              destroyed ||
              !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
            ) {
              return false;
            }
            if (commitBooks.length > 0 || commitReconciledSeriesIds.size > 0) {
              initialRefreshPending = false;
              reachability = applyKavitaSuccess(reachability);
              bannerCause = null;
              offlineState = null;
            }
            const mergedBatch = mergeConcurrentDownloads(persistedBatch, batchRemapped);
            const priorBooks = books.filter(
              (item) =>
                !batchAffectedSeriesIds.has(item.seriesId) &&
                !(batchRemapped && batchRemapped.has(item.id)),
            );
            setCatalogBooks(mergeBooksBatch(priorBooks, mergedBatch));
            if (batchRemapped && batchRemapped.size > 0) {
              const resolveBatchBook = (id: string) => {
                const targetId = batchRemapped.get(id);
                if (!targetId) return null;
                return books.find((item) => item.id === targetId) ?? null;
              };
              if (openingBookId) {
                openingBookId = batchRemapped.get(openingBookId) ?? openingBookId;
              }
              if (reading) {
                const nextReading = resolveBatchBook(reading.book.id);
                if (nextReading) reading = { ...reading, book: nextReading };
              }
              if (conflict) {
                const nextConflict = resolveBatchBook(conflict.book.id);
                if (nextConflict) conflict = { ...conflict, book: nextConflict };
              }
              if (actionMenuBook) {
                const nextActionBook = resolveBatchBook(actionMenuBook.id);
                if (nextActionBook) actionMenuBook = nextActionBook;
              }
            }
            retainCoversFor(books);
          }
        }
      }

      if (
        controller.signal.aborted ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }

      diagnosticEndpoint = '/api/unknown';
      if (pendingServerIdentityVerification) {
        if (
          controller.signal.aborted ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }
        let identityTransportProbed = false;
        const ensureIdentityGateTransport = async (signal?: AbortSignal): Promise<boolean> => {
          if (
            controller.signal.aborted ||
            signal?.aborted ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            return false;
          }
          if (!identityTransportProbed) {
            identityTransportProbed = true;
            if (!(await probeDownloadTransport())) {
              return false;
            }
          }
          return ensureRefreshTransport(signal);
        };
        const probedAccount = await probeKavitaAccountIdentity(
          refreshBaseUrl,
          refreshApiKey,
          controller.signal,
          ensureIdentityGateTransport,
        );
        if (
          controller.signal.aborted ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }
        const probedAccountKey = formatAccountIdentityKey(probedAccount);

        let persistedBooks: BookRecord[] = [];
        let gatePrefs: Map<string, string> | null = null;
        try {
          const [loadedBooks, loadedPrefs] = await Promise.all([
            getBooks(targetServerId, { includeDescription: false }),
            getPreferences([
              PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
              SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
            ]),
          ]);
          if (!Array.isArray(loadedBooks) || !(loadedPrefs instanceof Map)) {
            throw new Error('Invalid local gate state');
          }
          persistedBooks = loadedBooks;
          gatePrefs = loadedPrefs;
        } catch {
          // Transient local read failure: retain local namespace and retry later.
          if (isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)) {
            initialRefreshPending = false;
            bannerCause = 'refresh-error';
            offlineState = {
              kind: 'refresh-error',
              cause: new Error('refresh-failed'),
              hasSavedBooks: displayableBooks.length > 0,
            };
          }
          return false;
        }
        if (
          controller.signal.aborted ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }

        const storedGate = gatePrefs.has(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY)
          ? parsePendingServerIdentityGate(
              gatePrefs.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
              targetServerId,
            )
          : currentPendingGate?.serverId === targetServerId
            ? currentPendingGate
            : null;
        const storedBinding = gatePrefs.has(SERVER_IDENTITY_BINDING_PREFERENCE_KEY)
          ? parseServerIdentityBinding(
              gatePrefs.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
              targetServerId,
            )
          : currentIdentityBinding?.serverId === targetServerId
            ? currentIdentityBinding
            : null;
        let verifiedLibraries: KavitaLibrary[] =
          refreshClient.getLastBookLibraries?.() ??
          lastVerifiedLibraries ??
          (!storedBinding?.corrupted && storedBinding?.libraries.length
            ? storedBinding.libraries
            : []);
        if (verifiedLibraries.length === 0) {
          const serverCheck = await refreshClient
            .testConnection(controller.signal)
            .catch(() => null);
          if (
            controller.signal.aborted ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            return false;
          }
          if (serverCheck) {
            verifiedLibraries = serverCheck.bookLibraries;
          }
        }

        const baselineLibraries =
          !storedBinding?.corrupted && storedBinding?.libraries.length
            ? storedBinding.libraries
            : lastVerifiedLibraries;
        const activeSavedBooks = persistedBooks.filter((item) => item.remoteAvailable !== false);
        const librariesIncompatible =
          hasIncompatibleLibraries(persistedBooks, verifiedLibraries, baselineLibraries) ||
          (verifiedLibraries.length > 0 &&
            activeSavedBooks.length === 0 &&
            (!baselineLibraries || baselineLibraries.length === 0) &&
            Boolean(storedGate && !storedGate.corrupted && storedGate.libraryFingerprint) &&
            hasIncompatibleLibraryFingerprint(verifiedLibraries, storedGate!.libraryFingerprint));

        const gateIncomplete =
          incomplete || sweep.failedSeriesIds.size > 0 || sweep.missingSeriesIds.size > 0;
        type GateResolution = 'verified' | 'mismatch' | 'indeterminate';
        let resolution: GateResolution = 'indeterminate';
        let gateReason: ContinuityReason = 'unverified-account';
        let verifiedAccountKey: string | null = null;
        let skipBindingPersist = false;

        const gateOrBindingCorrupted = Boolean(
          storedBinding?.corrupted ||
          storedGate?.corrupted ||
          storedGate?.reason === 'corrupted-state',
        );
        const expectedAccountKey = !gateOrBindingCorrupted
          ? storedGate
            ? storedGate.reason === 'unbound-legacy'
              ? null
              : storedGate.reason === 'recover-binding'
                ? (storedBinding?.accountKey ?? null)
                : (storedGate.expectedAccountKey ?? storedBinding?.accountKey ?? null)
            : (storedBinding?.accountKey ?? null)
          : null;
        const userConfirmedKeepGate =
          storedGate?.reason === 'verify-catalog' ||
          (storedGate === null &&
            !preloadedStartup &&
            !startupStateReadFailed &&
            !gateOrBindingCorrupted);
        const catalogMatchesSavedBooks = !gateIncomplete
          ? doesCatalogMatchSavedServer(persistedBooks, allFetchedBooks, {
              verifiedSameAccount: true,
            })
          : false;

        if (gateOrBindingCorrupted) {
          resolution = 'indeterminate';
          gateReason = 'corrupted-state';
        } else if (
          expectedAccountKey !== null &&
          probedAccountKey !== null &&
          probedAccountKey !== expectedAccountKey
        ) {
          resolution = 'mismatch';
          gateReason = 'different-account';
        } else if (librariesIncompatible) {
          resolution = 'mismatch';
          gateReason = 'incompatible-libraries';
        } else if (
          userConfirmedKeepGate ||
          (expectedAccountKey !== null && probedAccountKey !== null)
        ) {
          if (gateIncomplete) {
            resolution = 'indeterminate';
            gateReason = 'unverified-account';
          } else if (!catalogMatchesSavedBooks) {
            resolution = 'mismatch';
            gateReason = 'incompatible-libraries';
          } else {
            resolution = 'verified';
            verifiedAccountKey = probedAccountKey ?? expectedAccountKey;
          }
        } else if (storedGate === null && startupStateReadFailed && expectedAccountKey === null) {
          if (!gateIncomplete && catalogMatchesSavedBooks) {
            resolution = 'verified';
            verifiedAccountKey = probedAccountKey;
            skipBindingPersist = probedAccountKey === null && storedBinding === null;
          } else {
            resolution = 'indeterminate';
            gateReason = 'unbound-legacy';
          }
        } else {
          if (!gateIncomplete && !catalogMatchesSavedBooks) {
            resolution = 'mismatch';
            gateReason = 'incompatible-libraries';
          } else {
            resolution = 'indeterminate';
            gateReason =
              storedGate?.reason === 'unbound-legacy' || expectedAccountKey === null
                ? 'unbound-legacy'
                : 'unverified-account';
          }
        }

        if (resolution === 'indeterminate' || resolution === 'mismatch') {
          if (resolution === 'indeterminate' && gateIncomplete) {
            initialRefreshPending = false;
            bannerCause = 'refresh-error';
            offlineState = { kind: 'incomplete-details' };
            return false;
          }
          const [statusResult, filesResult] = await Promise.allSettled([
            getSyncStatus(targetServerId),
            listDownloadedEpubs(),
          ]);
          if (
            controller.signal.aborted ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            return false;
          }
          const trackedGatePaths = persistedBooks
            .map((item) => item.downloadPath)
            .filter(
              (path): path is string =>
                typeof path === 'string' &&
                Boolean(path) &&
                isServerBookDownloadPath(path, targetServerId),
            );
          const observedGateFiles =
            filesResult.status === 'fulfilled'
              ? (filesResult.value ?? localEpubFiles)
              : localEpubFiles;
          const gateLocalDownloadCount = new Set([
            ...trackedGatePaths,
            ...(observedGateFiles ?? [])
              .map((file) => file.relativePath)
              .filter((path) => isServerBookDownloadPath(path, targetServerId)),
          ]).size;
          const gatePendingSyncCount =
            statusResult.status === 'fulfilled' &&
            statusResult.value &&
            typeof statusResult.value.pendingCount === 'number'
              ? statusResult.value.pendingCount + (statusResult.value.failedCount ?? 0)
              : 0;
          initialRefreshPending = false;
          bannerCause = null;
          offlineState = null;
          const confirmPayload: Extract<LibraryConfirmation, { kind: 'gate-continuity' }> = {
            id: ++libraryConfirmSequence,
            kind: 'gate-continuity',
            confirmation: resolution === 'mismatch' ? 'reset' : 'keep-or-reset',
            reason: gateReason,
            generation: refreshGeneration,
            serverId: targetServerId,
            credentialRef: refreshCredentialRef,
            baseUrl: refreshBaseUrl,
            apiKey: refreshApiKey,
            probedAccountKey,
            probedAccountUsername: probedAccount?.username ?? null,
            verifiedLibraries: [...verifiedLibraries],
            savedBookCount: persistedBooks.length,
            localDownloadCount: gateLocalDownloadCount,
            pendingSyncCount: gatePendingSyncCount,
            mapped: allFetchedBooks,
            snapshotStartedAt,
            opener: activeElement(),
          };
          pendingGateConfirm = confirmPayload;
          gateConfirmDismissed = false;
          if (!reading && !settingsVisible && !actionMenuBook && !conflict && !libraryConfirm) {
            libraryConfirm = confirmPayload;
          } else if (
            !reading &&
            !settingsVisible &&
            !actionMenuBook &&
            !conflict &&
            libraryConfirm?.kind === 'gate-continuity'
          ) {
            libraryConfirm = confirmPayload;
          }
          return false;
        }

        gateCatalogApplied = await applyFetchedCatalog({
          refreshGeneration,
          targetServerId,
          refreshCredentialRef,
          mapped: allFetchedBooks,
          incomplete: gateIncomplete,
          snapshotStartedAt,
          signal: controller.signal,
          deferShelfCleanup: true,
          reconcileRun: () => {
            const gateFingerprintsCovered =
              allFetchedFingerprints.length > 0 &&
              (!gateIncomplete ||
                allFetchedFingerprints.every((fp) => sweep.reconciledSeriesIds.has(fp.seriesId)));
            return reconcileBooks(targetServerId, allFetchedBooks, {
              preserveMissing: gateIncomplete,
              snapshotStartedAt,
              ...(gateIncomplete && sweep.reconciledSeriesIds.size > 0
                ? {
                    reconciledSeriesIds: sweep.reconciledSeriesIds,
                    remoteSeriesIds,
                  }
                : {}),
              ...(gateFingerprintsCovered ? { seriesFingerprints: allFetchedFingerprints } : {}),
              ...(!gateIncomplete
                ? { keptFingerprintSeriesIds: sweep.keptFingerprintSeriesIds }
                : sweep.missingSeriesIds.size > 0
                  ? { missingSeriesIds: sweep.missingSeriesIds }
                  : {}),
            });
          },
        });
        if (!gateCatalogApplied) return false;

        if (!skipBindingPersist) {
          const verifiedBindingRaw = serializeServerIdentityBinding({
            serverId: targetServerId,
            accountKey: verifiedAccountKey,
            libraryFingerprint: createLibraryFingerprint(verifiedLibraries),
            libraries: verifiedLibraries,
            verifiedAt: new Date().toISOString(),
          });
          try {
            await saveServer(activeServer, {
              serverIdentityBinding: verifiedBindingRaw,
              pendingIdentityGate: null,
              expectedCurrentServerId: targetServerId,
              expectedCurrentCredentialRef: refreshCredentialRef,
            });
          } catch (saveError) {
            if (saveError instanceof ServerCasMismatchError) return false;
            throw saveError;
          }
          if (
            controller.signal.aborted ||
            !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            return false;
          }
          currentIdentityBinding = parseServerIdentityBinding(verifiedBindingRaw, targetServerId);
          if (verifiedLibraries.length > 0) {
            lastVerifiedLibraries = [...verifiedLibraries];
          }
        } else {
          currentIdentityBinding = storedBinding;
        }
        currentPendingGate = null;
        startupStateReadFailed = false;
        pendingServerIdentityVerification = false;
        pendingGateConfirm = null;
        gateConfirmDismissed = false;
        coverReloadRequest += 1;
        onServerIdentityVerified?.();
        startOptionalShelfFetch(false);
        await syncProgress({ showFeedback: false, recoveryProbe: true });
      }
      if (
        controller.signal.aborted ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }

      const completeSweep = !incomplete && sweep.failedSeriesIds.size === 0;
      const unchangedCatalog =
        !gateActiveAtStart &&
        !forceFull &&
        completeSweep &&
        allLocalSeriesUnchanged &&
        unchangedSeriesIds.size > 0;

      // Automatically record missing serverIdentityBinding or refresh library metadata on
      // complete catalog refreshes when saved books match the fetched library structure
      // and chapter identity without conflicts.
      const refreshedLibraries =
        refreshClient.getLastBookLibraries?.() ??
        lastVerifiedLibraries ??
        (!currentIdentityBinding?.corrupted ? (currentIdentityBinding?.libraries ?? []) : []);
      if (refreshedLibraries.length > 0) {
        lastVerifiedLibraries = [...refreshedLibraries];
      }
      const refreshedLibraryFingerprint =
        refreshedLibraries.length > 0 ? createLibraryFingerprint(refreshedLibraries) : '';
      const needsBindingBackfill =
        currentIdentityBinding === null ||
        (!currentIdentityBinding.corrupted &&
          currentIdentityBinding.serverId === targetServerId &&
          currentIdentityBinding.accountKey === null);
      const needsBindingMetadataRefresh =
        currentIdentityBinding !== null &&
        !currentIdentityBinding.corrupted &&
        currentIdentityBinding.serverId === targetServerId &&
        currentIdentityBinding.accountKey !== null &&
        refreshedLibraries.length > 0 &&
        refreshedLibraryFingerprint !== currentIdentityBinding.libraryFingerprint &&
        hasOnlyLibraryRenamesOrAdditions(currentIdentityBinding.libraries, refreshedLibraries);
      let allowAutomaticBindingBackfill = false;
      if (
        !pendingServerIdentityVerification &&
        completeSweep &&
        (needsBindingBackfill || needsBindingMetadataRefresh)
      ) {
        const preBooks = await getBooks(targetServerId, { includeDescription: false }).catch(
          () => null,
        );
        const baselineLibraries =
          currentIdentityBinding && !currentIdentityBinding.corrupted
            ? currentIdentityBinding.libraries
            : null;
        const effectiveCatalogBooks = Array.isArray(preBooks)
          ? [
              ...preBooks.filter(
                (item) => unchangedSeriesIds.has(item.seriesId) && item.remoteAvailable !== false,
              ),
              ...allFetchedBooks,
            ]
          : allFetchedBooks;
        allowAutomaticBindingBackfill =
          Array.isArray(preBooks) &&
          refreshedLibraries.length > 0 &&
          !hasIncompatibleLibraries(preBooks, refreshedLibraries, baselineLibraries) &&
          doesCatalogMatchSavedServer(preBooks, effectiveCatalogBooks, {
            verifiedSameAccount: true,
          });
      }
      if (
        controller.signal.aborted ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }

      if (syncWork) {
        await syncWork;
      }
      if (
        controller.signal.aborted ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }

      const applied =
        gateCatalogApplied ||
        (await applyFetchedCatalog({
          refreshGeneration,
          targetServerId,
          refreshCredentialRef,
          mapped: allFetchedBooks,
          incomplete: !completeSweep,
          unchangedCatalog,
          snapshotStartedAt,
          signal: controller.signal,
          priorRemapped: progressiveRemapped,
          deferShelfCleanup: true,
          reconcileRun: async () => {
            if (completeSweep && !unchangedCatalog) {
              const finalRetainedSeriesIds = unchangedSeriesIds;
              return reconcileBooks(targetServerId, allFetchedBooks, {
                preserveMissing: false,
                snapshotStartedAt,
                ...(allFetchedFingerprints.length > 0
                  ? { seriesFingerprints: allFetchedFingerprints }
                  : {}),
                ...(!forceFull ? { retainedSeriesIds: finalRetainedSeriesIds } : {}),
                keptFingerprintSeriesIds: sweep.activeFingerprintSeriesIds(unchangedSeriesIds),
              });
            }
            if (
              !completeSweep &&
              (unpersistedBooks.length > 0 ||
                unpersistedReconciledSeriesIds.size > 0 ||
                unpersistedMissingSeriesIds.size > 0)
            ) {
              const unpersistedFingerprintsCovered =
                unpersistedFingerprints.length > 0 &&
                unpersistedFingerprints.every((fp) =>
                  unpersistedReconciledSeriesIds.has(fp.seriesId),
                );
              return reconcileBooks(targetServerId, unpersistedBooks, {
                preserveMissing: true,
                snapshotStartedAt,
                ...(unpersistedReconciledSeriesIds.size > 0
                  ? {
                      reconciledSeriesIds: unpersistedReconciledSeriesIds,
                      remoteSeriesIds,
                    }
                  : {}),
                ...(unpersistedFingerprintsCovered
                  ? { seriesFingerprints: unpersistedFingerprints }
                  : {}),
                ...(unpersistedMissingSeriesIds.size > 0
                  ? { missingSeriesIds: unpersistedMissingSeriesIds }
                  : {}),
              });
            }
            return undefined;
          },
        }));
      if (!applied) return false;

      const stillNeedsBindingBackfill =
        currentIdentityBinding === null ||
        (!currentIdentityBinding.corrupted &&
          currentIdentityBinding.serverId === targetServerId &&
          currentIdentityBinding.accountKey === null);
      const stillNeedsBindingMetadataRefresh =
        currentIdentityBinding !== null &&
        !currentIdentityBinding.corrupted &&
        currentIdentityBinding.serverId === targetServerId &&
        currentIdentityBinding.accountKey !== null &&
        refreshedLibraries.length > 0 &&
        refreshedLibraryFingerprint !== currentIdentityBinding.libraryFingerprint &&
        hasOnlyLibraryRenamesOrAdditions(currentIdentityBinding.libraries, refreshedLibraries);
      if (
        allowAutomaticBindingBackfill &&
        !localAccessBlocked &&
        !pendingServerIdentityVerification &&
        (stillNeedsBindingBackfill || stillNeedsBindingMetadataRefresh) &&
        !controller.signal.aborted
      ) {
        const accountKeyToBind = stillNeedsBindingBackfill
          ? formatAccountIdentityKey(
              await probeKavitaAccountIdentity(
                refreshBaseUrl,
                refreshApiKey,
                controller.signal,
                ensureRefreshTransport,
              ),
            )
          : currentIdentityBinding!.accountKey;
        if (
          !destroyed &&
          !controller.signal.aborted &&
          !localAccessBlocked &&
          !pendingServerIdentityVerification &&
          isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef) &&
          accountKeyToBind !== null
        ) {
          const librariesToBind =
            refreshedLibraries.length > 0
              ? refreshedLibraries
              : (lastVerifiedLibraries ??
                (!currentIdentityBinding?.corrupted
                  ? (currentIdentityBinding?.libraries ?? [])
                  : []));
          const bindingRaw = serializeServerIdentityBinding({
            serverId: targetServerId,
            accountKey: accountKeyToBind,
            libraryFingerprint: createLibraryFingerprint(librariesToBind),
            libraries: librariesToBind,
            verifiedAt: new Date().toISOString(),
          });
          let committedBinding = false;
          try {
            if (stillNeedsBindingMetadataRefresh) {
              await saveServer(activeServer, {
                serverIdentityBinding: bindingRaw,
                expectedCurrentServerId: targetServerId,
                expectedCurrentCredentialRef: refreshCredentialRef,
              });
              committedBinding = true;
            } else {
              const persistedServer = await getServer().catch(() => null);
              if (
                !destroyed &&
                !controller.signal.aborted &&
                !localAccessBlocked &&
                !pendingServerIdentityVerification &&
                isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef) &&
                (persistedServer === null ||
                  (persistedServer.id === targetServerId &&
                    persistedServer.credentialRef === refreshCredentialRef))
              ) {
                await setPreference(SERVER_IDENTITY_BINDING_PREFERENCE_KEY, bindingRaw);
                committedBinding = true;
              }
            }
          } catch {
            // Keep refreshed library usable if opportunistic binding persistence fails or CAS mismatches.
          }
          if (
            committedBinding &&
            isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
          ) {
            currentIdentityBinding = parseServerIdentityBinding(bindingRaw, targetServerId);
          }
        }
      }
      if (incomplete) {
        message = t('library.msg.incompleteDetails');
      } else if (sweep.failedSeriesIds.size > 0 && !message) {
        message = t('library.msg.incompleteDetails');
      }
      await syncOptionalShelves(
        shelfController.signal,
        refreshClient,
        refreshGeneration,
        targetServerId,
        refreshCredentialRef,
        !gateActiveAtStart && completeSweep && shelfCatalogUnchanged,
        shelfFetchPromise,
      );
      if (
        completeSweep &&
        !controller.signal.aborted &&
        !destroyed &&
        isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        shelvesLoaded = true;
        clearUnavailableFacets();
      }
      if (
        !pendingServerIdentityVerification &&
        !controller.signal.aborted &&
        !destroyed &&
        isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        const fetchedSeriesIds = new SvelteSet(seriesToFetch.map((item) => item.id));
        const seriesIdsNeedingTaxonomy = [
          ...new SvelteSet(
            books
              .filter(
                (book) =>
                  book.serverId === targetServerId &&
                  book.remoteAvailable !== false &&
                  book.taxonomySynced !== true &&
                  remoteSeriesIds.has(book.seriesId) &&
                  !fetchedSeriesIds.has(book.seriesId),
              )
              .map((book) => book.seriesId),
          ),
        ];
        if (seriesIdsNeedingTaxonomy.length > 0) {
          taxonomyBackfillController?.abort();
          const backfillController = new AbortController();
          taxonomyBackfillController = backfillController;
          const isStillCurrent = (): boolean =>
            !destroyed &&
            isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef);
          let work: Promise<void> | null = null;
          work = (async () => {
            try {
              await new Promise<void>((resolve) => {
                if (backfillController.signal.aborted) {
                  resolve();
                  return;
                }
                const timer = setTimeout(() => {
                  backfillController.signal.removeEventListener('abort', onAbort);
                  resolve();
                }, 25);
                const onAbort = () => {
                  clearTimeout(timer);
                  resolve();
                };
                backfillController.signal.addEventListener('abort', onAbort, { once: true });
              });
              if (backfillController.signal.aborted || !isStillCurrent()) return;
              const { applyTaxonomyUpdatesToBooks, runTaxonomyBackfill } =
                await import('../kavita/taxonomy-backfill');
              if (backfillController.signal.aborted || !isStillCurrent()) return;
              await runTaxonomyBackfill({
                seriesIds: seriesIdsNeedingTaxonomy,
                batchSize: SERIES_DETAIL_BATCH_SIZE,
                refreshClient,
                signal: backfillController.signal,
                isCurrent: isStillCurrent,
                ensureTransport: refreshTransportGuard,
                persistBatch: async (batchUpdates) => {
                  let skipped = false;
                  await enqueueCatalogMutationWork(async () => {
                    if (backfillController.signal.aborted || !isStillCurrent()) {
                      skipped = true;
                      return;
                    }
                    await updateSeriesTaxonomy(targetServerId, batchUpdates);
                  });
                  return !skipped;
                },
                applyBatchToState: (batchUpdates) => {
                  const nextBooks = applyTaxonomyUpdatesToBooks(
                    books,
                    targetServerId,
                    batchUpdates,
                  );
                  if (nextBooks !== books) {
                    const nextPatched: Record<string, BookRecord> = Object.assign(
                      Object.create(null) as Record<string, BookRecord>,
                      patchedBooksById,
                    );
                    for (let index = 0; index < nextBooks.length; index += 1) {
                      const updatedBook = nextBooks[index];
                      if (updatedBook && updatedBook !== books[index]) {
                        nextPatched[updatedBook.id] = updatedBook;
                      }
                    }
                    books = nextBooks;
                    patchedBooksById = nextPatched;
                  }
                  if (actionMenuBook && actionMenuBook.serverId === targetServerId) {
                    const updatedActionBook = books.find((item) => item.id === actionMenuBook?.id);
                    if (updatedActionBook) actionMenuBook = updatedActionBook;
                  }
                },
                recordDiagnostic: recordRefreshDiagnostic,
              });
            } catch {
              // Taxonomy backfill is best-effort and will resume on the next refresh.
            } finally {
              if (taxonomyBackfillController === backfillController) {
                taxonomyBackfillController = null;
              }
              if (taxonomyBackfillWork === work) {
                taxonomyBackfillWork = null;
              }
            }
          })();
          taxonomyBackfillWork = work;
          void work;
        }
      }
      return completeSweep;
    } catch (cause) {
      if (
        controller.signal.aborted ||
        destroyed ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
      if (cause instanceof KavitaError && cause.transportDenied) {
        if (
          reconnectBringUpActive &&
          Capacitor.isNativePlatform() &&
          !offline &&
          reconnectSyncRetryTimer === null
        ) {
          requestNativeNetworkSettle();
          scheduleReconnectSyncRetry(true);
        }
        return false;
      }
      initialRefreshPending = false;
      recordRefreshDiagnostic(diagnosticEndpoint, cause);
      offlineState = {
        kind: 'refresh-error',
        cause,
        hasSavedBooks: displayableBooks.length > 0,
      };
      if (cause instanceof KavitaError) {
        bannerCause = cause.kind;
        if (cause.kind === 'invalid-response' || cause.kind === 'server') {
          evictFallbackCovers();
          coverReloadRequest += 1;
        } else if (cause.kind === 'network') {
          markKavitaUnreachable();
          if (reconnectBringUpActive && reconnectSyncRetryTimer === null) {
            scheduleReconnectSyncRetry(true);
          }
        }
      } else {
        bannerCause = 'refresh-error';
      }
    } finally {
      controller.signal.removeEventListener('abort', forwardShelfAbort);
      abortDetailRequests?.();
      shelfController.abort();
      if (shelfFetchPromise) {
        await shelfFetchPromise.catch(() => null);
      }
    }
    return false;
  }

  async function applyFetchedCatalog(params: {
    refreshGeneration: number;
    targetServerId: string;
    refreshCredentialRef: string;
    mapped: BookRecord[];
    incomplete: boolean;
    unchangedCatalog?: boolean | undefined;
    snapshotStartedAt: string;
    signal?: AbortSignal | undefined;
    priorRemapped?: ReadonlyMap<string, string> | undefined;
    deferShelfCleanup?: boolean | undefined;
    reconcileRun?: (() => Promise<Map<string, string> | undefined>) | undefined;
    revalidatedSeriesId?: number | undefined;
  }): Promise<boolean> {
    const {
      refreshGeneration,
      targetServerId,
      refreshCredentialRef,
      mapped,
      incomplete,
      unchangedCatalog,
      snapshotStartedAt,
      signal,
      priorRemapped,
      deferShelfCleanup = false,
      reconcileRun,
      revalidatedSeriesId,
    } = params;
    let skippedReconcile = false;
    const finalRemapped = await enqueueCatalogMutationWork(async () => {
      if (
        signal?.aborted ||
        destroyed ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        skippedReconcile = true;
        return undefined;
      }
      if (reconcileRun) {
        return reconcileRun();
      }
      return reconcileBooks(targetServerId, mapped, {
        preserveMissing: incomplete,
        snapshotStartedAt,
      });
    });
    if (
      skippedReconcile ||
      signal?.aborted ||
      destroyed ||
      !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
    ) {
      return false;
    }
    const remapped: ReadonlyMap<string, string> | undefined = (() => {
      if (!priorRemapped || priorRemapped.size === 0) return finalRemapped;
      const combined = new SvelteMap<string, string>();
      for (const [oldId, midId] of priorRemapped) {
        combined.set(oldId, finalRemapped?.get(midId) ?? midId);
      }
      if (finalRemapped) {
        for (const [oldId, newId] of finalRemapped) {
          if (!combined.has(oldId)) combined.set(oldId, newId);
        }
      }
      return combined;
    })();
    const refreshCleanupRevision = cleanupRevision;
    const skipUnchangedBooksReload =
      Boolean(unchangedCatalog) && (!remapped || remapped.size === 0) && !downloadNeedsRefresh;
    if (!skipUnchangedBooksReload) {
      const savedBooks = await getBooks(targetServerId, { includeDescription: false });
      if (
        destroyed ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
      let reconciledBooks = await reconcileLocalDownloads(savedBooks);
      if (
        destroyed ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
      if (cleanupRevision !== refreshCleanupRevision) {
        await localReconcileWork;
        if (
          destroyed ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }
        reconciledBooks = await getBooks(targetServerId, { includeDescription: false });
        if (
          destroyed ||
          !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
        ) {
          return false;
        }
      }
      const cleanedDuringRefresh = cleanupRevision !== refreshCleanupRevision;
      setCatalogBooks(
        cleanedDuringRefresh
          ? reconciledBooks
          : mergeConcurrentDownloads(reconciledBooks, remapped),
      );
    } else if (cleanupRevision !== refreshCleanupRevision) {
      await localReconcileWork;
      if (
        destroyed ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
      setCatalogBooks(await getBooks(targetServerId, { includeDescription: false }));
      if (
        destroyed ||
        !isCurrentConnection(refreshGeneration, targetServerId, refreshCredentialRef)
      ) {
        return false;
      }
    }
    if (!incomplete || revalidatedSeriesId !== undefined) {
      clearUnavailableFacets({ includeShelf: !deferShelfCleanup });
    }
    sharedCoverLoader.clearMissing();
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
    if (
      libraryConfirm &&
      (libraryConfirm.kind === 'mark-done' || libraryConfirm.kind === 'remove-book')
    ) {
      const refreshedConfirmBook = resolveRefreshedBook(libraryConfirm.book.id);
      if (refreshedConfirmBook) {
        libraryConfirm = { ...libraryConfirm, book: refreshedConfirmBook };
      }
    }
    retainCoversFor(books);
    if (revalidatedSeriesId === undefined) {
      initialRefreshPending = false;
      pendingSettledCoverReload = false;
      reconnectRefreshNeeded = false;
      bannerCause = null;
      offlineState = null;
    }
    reachability = applyKavitaSuccess(reachability);
    evictFallbackCovers();
    coverReloadRequest += 1;
    if (revalidatedSeriesId === undefined && !syncWork && reconnectSyncRetryTimer === null) {
      reconnectBringUpActive = false;
      reconnectSyncRetryCount = 0;
    }
    void refreshSyncStatus();
    const revalidatedFailureSeries =
      !incomplete ||
      (revalidatedSeriesId !== undefined && downloadFailureBook?.seriesId === revalidatedSeriesId);
    if (downloadNeedsRefresh && downloadFailureBook && revalidatedSeriesId === undefined) {
      const refreshedFailure = resolveRefreshedBook(downloadFailureBook.id);
      downloadNeedsRefresh = false;
      if (refreshedFailure?.downloadPath) {
        downloadFailureBook = null;
        downloadFailureStorageFull = false;
        message = t('library.msg.bookReadyOffline', { title: refreshedFailure.title });
      } else {
        if (refreshedFailure) {
          downloadFailureBook = refreshedFailure;
        } else if (revalidatedFailureSeries && downloadFailureBook.remoteAvailable !== false) {
          downloadFailureBook = { ...downloadFailureBook, remoteAvailable: false };
        }
        downloadFailureMessage = t('library.msg.refreshedCanRetry');
      }
    } else if (downloadFailureBook) {
      const refreshedFailure = resolveRefreshedBook(downloadFailureBook.id);
      if (refreshedFailure) {
        downloadFailureBook = refreshedFailure;
      } else if (revalidatedFailureSeries && downloadFailureBook.remoteAvailable !== false) {
        downloadFailureBook = { ...downloadFailureBook, remoteAvailable: false };
      }
    }
    return true;
  }

  function revalidateSeriesAfterDownloadError(params: {
    book: BookRecord;
    expectedGeneration: number;
    targetServerId: string;
    expectedCredentialRef: string;
    baseUrl: string;
    apiKey: string;
  }): Promise<void> {
    const { book, expectedGeneration, targetServerId, expectedCredentialRef, baseUrl, apiKey } =
      params;
    if (
      destroyed ||
      transitioningConnection ||
      offline ||
      pendingServerIdentityVerification ||
      serverTransferBlocked ||
      !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef) ||
      recoveringSeriesIds.has(book.seriesId)
    ) {
      return Promise.resolve();
    }
    recoveringSeriesIds.add(book.seriesId);
    const controller = new AbortController();
    seriesRecoveryControllers.push(controller);
    const snapshotStartedAt = new Date().toISOString();
    const transportGuard = createTransportGenerationGuard({ manual: true });
    const ensureRecoveryTransport = async (signal?: AbortSignal): Promise<boolean> =>
      !controller.signal.aborted &&
      isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef) &&
      (await transportGuard(signal));
    const recoveryClient = new KavitaClient(baseUrl, apiKey, ensureRecoveryTransport);

    const run = seriesRecoveryWork.then(async () => {
      try {
        if (
          controller.signal.aborted ||
          destroyed ||
          transitioningConnection ||
          offline ||
          pendingServerIdentityVerification ||
          serverTransferBlocked ||
          !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
        ) {
          return;
        }
        const priorSyncState = await getSeriesSyncState(targetServerId).catch(() => null);
        const priorFingerprint = priorSyncState?.fingerprints.get(book.seriesId);
        await enqueueCatalogMutationWork(async () => {
          if (
            controller.signal.aborted ||
            destroyed ||
            !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
          ) {
            return;
          }
          await deleteSeriesFingerprint(targetServerId, book.seriesId);
        });
        if (
          controller.signal.aborted ||
          destroyed ||
          transitioningConnection ||
          offline ||
          pendingServerIdentityVerification ||
          serverTransferBlocked ||
          !(await ensureRecoveryTransport(controller.signal)) ||
          controller.signal.aborted ||
          !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
        ) {
          return;
        }
        try {
          const detail = await recoveryClient.getSeriesDetail(book.seriesId, controller.signal);
          if (
            controller.signal.aborted ||
            destroyed ||
            !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
          ) {
            return;
          }
          let metadata: KavitaSeriesMetadata | null = null;
          let metadataFailed = false;
          if (seriesDetailNeedsMetadata(detail)) {
            try {
              metadata = await recoveryClient.getSeriesMetadata(book.seriesId, controller.signal);
            } catch (metadataCause) {
              metadataFailed = true;
              if (
                controller.signal.aborted ||
                destroyed ||
                !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
              ) {
                return;
              }
              if (
                !(metadataCause instanceof KavitaError && metadataCause.transportDenied) &&
                !(
                  metadataCause instanceof KavitaError && metadataCause.kind === 'authentication'
                ) &&
                (await ensureRecoveryTransport(controller.signal)) &&
                !controller.signal.aborted &&
                !destroyed &&
                isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
              ) {
                recordRefreshDiagnostic('/api/Series/metadata', metadataCause);
              }
            }
          }
          if (
            controller.signal.aborted ||
            destroyed ||
            !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
          ) {
            return;
          }
          const seriesPeers = books.filter((item) => item.seriesId === book.seriesId);
          const inferredSeriesName =
            priorFingerprint?.name ??
            book.series ??
            seriesPeers.find((item) => item.series)?.series ??
            (seriesPeers.length === 1 ? book.title : null);
          const allPeersCoverless =
            seriesPeers.length > 0 && seriesPeers.every((item) => item.hasCoverImage === false);
          const seriesSummary: KavitaSeries = {
            id: book.seriesId,
            libraryId: priorFingerprint?.libraryId ?? book.libraryId,
            name: inferredSeriesName,
            format: priorFingerprint?.format ?? 3,
            pages: priorFingerprint?.pages ?? book.pages,
            created: priorFingerprint?.created || book.createdAt,
            latestReadDate: priorFingerprint?.latestReadDate ?? '',
            ...(priorFingerprint?.lastChapterAddedUtc
              ? { lastChapterAddedUtc: priorFingerprint.lastChapterAddedUtc }
              : {}),
            ...(priorFingerprint?.pagesRead != null
              ? { pagesRead: priorFingerprint.pagesRead }
              : {}),
            ...(allPeersCoverless ? { hasCoverImage: false } : {}),
          };
          const mappedBooks = mapSeriesToBooks(targetServerId, seriesSummary, detail, metadata);
          if (!Capacitor.isNativePlatform()) {
            for (const mappedBook of mappedBooks) {
              const synopsis = sanitizeSynopsisToPlainText(mappedBook.descriptionHtml);
              if (synopsis || !metadataFailed) {
                setCachedBookSynopsis(
                  `${mappedBook.serverId}:${mappedBook.seriesId}:${mappedBook.chapterId}`,
                  synopsis,
                );
              }
            }
          }
          if (detail.incomplete) {
            if (mappedBooks.length > 0) {
              await applyFetchedCatalog({
                refreshGeneration: expectedGeneration,
                targetServerId,
                refreshCredentialRef: expectedCredentialRef,
                mapped: mappedBooks,
                incomplete: true,
                snapshotStartedAt,
                signal: controller.signal,
              });
            }
            return;
          }
          await applyFetchedCatalog({
            refreshGeneration: expectedGeneration,
            targetServerId,
            refreshCredentialRef: expectedCredentialRef,
            mapped: mappedBooks,
            incomplete: true,
            snapshotStartedAt,
            signal: controller.signal,
            revalidatedSeriesId: book.seriesId,
            reconcileRun: () =>
              reconcileSeriesBooks(targetServerId, book.seriesId, mappedBooks, {
                snapshotStartedAt,
              }),
          });
        } catch (cause) {
          if (
            controller.signal.aborted ||
            destroyed ||
            !isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef)
          ) {
            return;
          }
          if (cause instanceof KavitaError && cause.status === 404) {
            recordRefreshDiagnostic('/api/Series/series-detail', cause);
            await applyFetchedCatalog({
              refreshGeneration: expectedGeneration,
              targetServerId,
              refreshCredentialRef: expectedCredentialRef,
              mapped: [],
              incomplete: true,
              snapshotStartedAt,
              signal: controller.signal,
              revalidatedSeriesId: book.seriesId,
              reconcileRun: () =>
                reconcileBooks(targetServerId, [], {
                  preserveMissing: true,
                  snapshotStartedAt,
                  missingSeriesIds: new Set([book.seriesId]),
                }),
            });
            return;
          }
          recordRefreshDiagnostic('/api/Series/series-detail', cause);
        }
      } catch {
        // Leave the existing download alert visible when background series recovery fails.
      } finally {
        recoveringSeriesIds.delete(book.seriesId);
        seriesRecoveryControllers = seriesRecoveryControllers.filter((item) => item !== controller);
      }
    });
    seriesRecoveryWork = run.then(
      () => undefined,
      () => undefined,
    );
    return seriesRecoveryWork;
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

  async function populateShelvesWithPool<T, R>(
    items: readonly T[],
    signal: AbortSignal,
    isCurrent: () => boolean,
    resolveImmediate: (item: T) => R | undefined,
    fetchItem: (item: T, workerSignal: AbortSignal) => Promise<R>,
  ): Promise<R[] | undefined> {
    if (items.length === 0) return [];
    const populated = new Array<R>(items.length);
    const indicesToFetch: number[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const immediate = resolveImmediate(items[index]!);
      if (immediate !== undefined) {
        populated[index] = immediate;
      } else {
        indicesToFetch.push(index);
      }
    }
    if (indicesToFetch.length === 0) {
      return isCurrent() ? populated : undefined;
    }

    const sectionController = new AbortController();
    const forwardAbort = () => sectionController.abort(signal.reason);
    if (signal.aborted) {
      sectionController.abort(signal.reason);
    } else {
      signal.addEventListener('abort', forwardAbort, { once: true });
    }

    let nextCursor = 0;
    let firstError: unknown;
    let failed = false;
    const workerCount = Math.min(SHELF_ITEM_CONCURRENCY, indicesToFetch.length);
    try {
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!sectionController.signal.aborted && isCurrent()) {
            const cursor = nextCursor;
            if (cursor >= indicesToFetch.length) break;
            nextCursor += 1;
            const targetIndex = indicesToFetch[cursor]!;
            try {
              populated[targetIndex] = await fetchItem(
                items[targetIndex]!,
                sectionController.signal,
              );
            } catch (cause) {
              if (!failed && !signal.aborted) {
                failed = true;
                firstError = cause;
              }
              sectionController.abort();
              throw firstError ?? cause;
            }
          }
        }),
      );
    } finally {
      signal.removeEventListener('abort', forwardAbort);
    }
    if (failed) throw firstError;
    return isCurrent() ? populated : undefined;
  }

  async function fetchOptionalShelves(
    signal: AbortSignal,
    shelfClient: KavitaClient,
    expectedGeneration: number,
    targetServerId: string,
    expectedCredentialRef: string,
    unchangedCatalog = false,
    verifiedLibraries?: readonly KavitaLibrary[],
  ): Promise<ServerShelvesUpdate | null> {
    const isCurrent = () =>
      !signal.aborted &&
      !destroyed &&
      isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef) &&
      !pendingServerIdentityVerification;
    if (!isCurrent() || !(await networkAvailable({ manual: true }))) return null;
    if (!isCurrent()) return null;

    const existingShelves = unchangedCatalog
      ? shelvesSnapshotSynced && activeServer.id === targetServerId
        ? shelvesSnapshot
        : await getServerShelves(targetServerId).catch(() => emptyServerShelves())
      : null;
    if (!isCurrent()) return null;
    const existingReadingLists = new Map(
      (existingShelves?.readingLists ?? []).map((list) => [list.id, list]),
    );
    const existingCollections = new Map(
      (existingShelves?.collections ?? []).map((collection) => [collection.id, collection]),
    );

    let libraries: ServerShelvesUpdate['libraries'];
    let bookLibraryIds: number[] | undefined;
    try {
      const cachedLibraries =
        verifiedLibraries && verifiedLibraries.length > 0
          ? [...verifiedLibraries]
          : typeof shelfClient.getLastBookLibraries === 'function'
            ? shelfClient.getLastBookLibraries()
            : null;
      const resolvedLibraries =
        cachedLibraries ??
        (typeof shelfClient.getBookLibraries === 'function'
          ? await shelfClient.getBookLibraries(signal)
          : null);
      if (resolvedLibraries && isCurrent()) {
        libraries = resolvedLibraries;
        bookLibraryIds = resolvedLibraries.map((library) => library.id);
      }
    } catch (cause) {
      recordOptionalShelfFailure('/api/Library/libraries', cause, signal);
    }
    if (!isCurrent()) return null;

    const [wantToReadSeriesIds, readingLists, collections] = await Promise.all([
      (async () => {
        if (typeof shelfClient.getWantToReadSeriesIds !== 'function') return undefined;
        const seriesIds = await shelfClient.getWantToReadSeriesIds(signal, bookLibraryIds);
        return isCurrent() ? seriesIds : undefined;
      })().catch((cause) => {
        recordOptionalShelfFailure('/api/want-to-read/v2', cause, signal);
        return undefined;
      }),
      (async () => {
        if (typeof shelfClient.getReadingLists !== 'function') return undefined;
        const lists = await shelfClient.getReadingLists(signal);
        if (!isCurrent()) return undefined;
        return populateShelvesWithPool(
          lists,
          signal,
          isCurrent,
          (list): StoredReadingListShelf | undefined => {
            const countKnown = hasKnownShelfItemCount(list);
            if (countKnown && list.itemCount === 0) {
              return {
                id: list.id,
                title: list.title,
                promoted: list.promoted,
                remoteItemCount: 0,
                items: [],
              };
            }
            const existing = unchangedCatalog ? existingReadingLists.get(list.id) : undefined;
            if (
              existing &&
              existing.title === list.title &&
              existing.promoted === list.promoted &&
              (countKnown
                ? (existing.remoteItemCount ?? existing.items.length) === list.itemCount
                : existing.remoteItemCount === undefined)
            ) {
              const reused: StoredReadingListShelf = {
                id: list.id,
                title: list.title,
                promoted: list.promoted,
                items: existing.items,
              };
              if (countKnown) reused.remoteItemCount = list.itemCount;
              else if (existing.remoteItemCount !== undefined) {
                reused.remoteItemCount = existing.remoteItemCount;
              }
              return reused;
            }
            return undefined;
          },
          async (list, workerSignal): Promise<StoredReadingListShelf> => {
            const countKnown = hasKnownShelfItemCount(list);
            const fetchedItems = (await shelfClient.getReadingListItems(list.id, workerSignal)).map(
              (item) => ({
                order: item.order,
                seriesId: item.seriesId,
                chapterId: item.chapterId,
              }),
            );
            const nextList: StoredReadingListShelf = {
              id: list.id,
              title: list.title,
              promoted: list.promoted,
              items: fetchedItems,
            };
            if (countKnown) nextList.remoteItemCount = list.itemCount;
            return nextList;
          },
        );
      })().catch((cause) => {
        recordOptionalShelfFailure('/api/ReadingList/lists', cause, signal);
        return undefined;
      }),
      (async () => {
        if (typeof shelfClient.getCollections !== 'function') return undefined;
        const fetchedCollections = await shelfClient.getCollections(signal);
        if (!isCurrent()) return undefined;
        return populateShelvesWithPool(
          fetchedCollections,
          signal,
          isCurrent,
          (collection): StoredCollectionShelf | undefined => {
            const countKnown = hasKnownShelfItemCount(collection);
            if (countKnown && collection.itemCount === 0) {
              return {
                id: collection.id,
                title: collection.title,
                promoted: collection.promoted,
                remoteItemCount: 0,
                seriesIds: [],
              };
            }
            const existing = unchangedCatalog ? existingCollections.get(collection.id) : undefined;
            if (
              existing &&
              existing.title === collection.title &&
              existing.promoted === collection.promoted &&
              (countKnown
                ? (existing.remoteItemCount ?? existing.seriesIds.length) === collection.itemCount
                : existing.remoteItemCount === undefined)
            ) {
              const reused: StoredCollectionShelf = {
                id: collection.id,
                title: collection.title,
                promoted: collection.promoted,
                seriesIds: existing.seriesIds,
              };
              if (countKnown) reused.remoteItemCount = collection.itemCount;
              else if (existing.remoteItemCount !== undefined) {
                reused.remoteItemCount = existing.remoteItemCount;
              }
              return reused;
            }
            return undefined;
          },
          async (collection, workerSignal): Promise<StoredCollectionShelf> => {
            const countKnown = hasKnownShelfItemCount(collection);
            const seriesIds = await shelfClient.getCollectionSeriesIds(
              collection.id,
              workerSignal,
              bookLibraryIds,
            );
            const nextCollection: StoredCollectionShelf = {
              id: collection.id,
              title: collection.title,
              promoted: collection.promoted,
              seriesIds,
            };
            if (countKnown) nextCollection.remoteItemCount = collection.itemCount;
            return nextCollection;
          },
        );
      })().catch((cause) => {
        recordOptionalShelfFailure('/api/Collection', cause, signal);
        return undefined;
      }),
    ]);

    if (!isCurrent()) return null;
    if (
      libraries === undefined &&
      wantToReadSeriesIds === undefined &&
      readingLists === undefined &&
      collections === undefined
    ) {
      return null;
    }
    return {
      libraries,
      wantToReadSeriesIds,
      readingLists,
      collections,
    };
  }

  async function syncOptionalShelves(
    signal: AbortSignal,
    shelfClient: KavitaClient,
    expectedGeneration: number,
    targetServerId: string,
    expectedCredentialRef: string,
    unchangedCatalog = false,
    prefetched?: Promise<ServerShelvesUpdate | null> | null,
    verifiedLibraries?: readonly KavitaLibrary[],
  ): Promise<void> {
    const isCurrent = () =>
      !signal.aborted &&
      !destroyed &&
      isCurrentConnection(expectedGeneration, targetServerId, expectedCredentialRef) &&
      !pendingServerIdentityVerification;
    const fetched = await (prefetched ??
      fetchOptionalShelves(
        signal,
        shelfClient,
        expectedGeneration,
        targetServerId,
        expectedCredentialRef,
        unchangedCatalog,
        verifiedLibraries,
      ));
    if (!fetched || !isCurrent()) return;
    try {
      const completeUpdate =
        fetched.libraries !== undefined &&
        fetched.wantToReadSeriesIds !== undefined &&
        fetched.readingLists !== undefined &&
        fetched.collections !== undefined;
      const baseline =
        shelvesSnapshotSynced && activeServer.id === targetServerId
          ? shelvesSnapshot
          : completeUpdate
            ? null
            : await getServerShelves(targetServerId).catch(() => null);
      if (!isCurrent()) return;
      const { snapshot, changed } = await saveServerShelves(targetServerId, fetched, baseline);
      if (!isCurrent()) return;
      if (baseline !== null || completeUpdate) {
        if (changed || shelvesSnapshot !== snapshot) {
          shelvesSnapshot = snapshot;
        }
        shelvesLoaded = true;
        shelvesSnapshotSynced = true;
      } else {
        const reloaded = await getServerShelves(targetServerId).catch(() => null);
        if (!reloaded || !isCurrent()) return;
        shelvesSnapshot = reloaded;
        shelvesLoaded = true;
        shelvesSnapshotSynced = true;
      }
    } catch (cause) {
      recordOptionalShelfFailure('/api/Library/libraries', cause, signal);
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
    sharedCoverLoader.clearMissing();
    for (const cover of covers.values()) revokeBrowserCover(cover);
    covers.clear();
  }

  function evictFallbackCovers(): void {
    if (!Capacitor.isNativePlatform()) return;
    for (const [key, cover] of covers) {
      try {
        const expectedFile = resolveCoverCacheKey(key).fileName;
        if (!cover.endsWith(`/${expectedFile}`)) covers.delete(key);
      } catch {
        covers.delete(key);
      }
    }
  }

  function retainCoversFor(items: BookRecord[]): void {
    const activeKeys = new Set(
      items.map((item) => bookCoverKey(item)).filter((key): key is string => Boolean(key)),
    );
    for (const [coverKey, cover] of covers) {
      if (activeKeys.has(coverKey)) continue;
      revokeBrowserCover(cover);
      covers.delete(coverKey);
    }
  }

  async function loadCovers(items: KeyedCoverLoadItem<string>[]): Promise<void> {
    if (destroyed || localAccessBlocked) return;
    const loadServerGeneration = connectionGeneration;
    const visibleCoverKeys = new Set(items.map((item) => item.coverKey));
    const offscreen = [...covers.keys()].filter((coverKey) => !visibleCoverKeys.has(coverKey));
    for (const coverKey of offscreen.slice(
      0,
      Math.max(0, offscreen.length - OFFSCREEN_COVER_LIMIT),
    )) {
      const cover = covers.get(coverKey);
      if (cover) revokeBrowserCover(cover);
      covers.delete(coverKey);
    }
    cancelCoverLoading();
    sharedCoverLoader.retain(visibleCoverKeys);
    const controller = new AbortController();
    const generation = coverLoadGeneration;
    coverLoadController = controller;
    try {
      await loadCoversWithConcurrency(items, {
        signal: controller.signal,
        concurrency: Math.max(COVER_LOAD_CONCURRENCY, items.length),
        hasCover: (coverKey) =>
          Boolean(covers.get(coverKey)) || sharedCoverLoader.hasMissing(coverKey),
        load: (coverKey) => sharedCoverLoader.load(coverKey),
        onLoaded: (coverKey, cover) => {
          if (
            destroyed ||
            localAccessBlocked ||
            connectionGeneration !== loadServerGeneration ||
            controller.signal.aborted ||
            generation !== coverLoadGeneration
          ) {
            return;
          }
          const displayCover = typeof cover === 'string' ? cover : URL.createObjectURL(cover);
          const previous = covers.get(coverKey);
          if (previous && previous !== displayCover) revokeBrowserCover(previous);
          covers.set(coverKey, displayCover);
        },
      });
    } finally {
      if (coverLoadController === controller) coverLoadController = null;
    }
  }

  async function downloadBookFile(
    book: BookRecord,
    openSignal?: AbortSignal,
  ): Promise<DownloadedBookResult | null> {
    const downloadController = new AbortController();
    const onOpenAbort = () => downloadController.abort();
    if (openSignal) {
      if (openSignal.aborted) {
        downloadController.abort();
      } else {
        openSignal.addEventListener('abort', onOpenAbort, { once: true });
      }
    }
    const task = downloadBookFileCore(book, openSignal, downloadController);
    const trackedWork = task
      .then(() => undefined)
      .finally(() => {
        openSignal?.removeEventListener('abort', onOpenAbort);
        if (activeDownloadController === downloadController) {
          activeDownloadController = null;
        }
        if (downloadWork === trackedWork) {
          downloadWork = null;
        }
      });
    activeDownloadController = downloadController;
    downloadWork = trackedWork;
    return task;
  }

  async function downloadBookFileCore(
    book: BookRecord,
    openSignal: AbortSignal | undefined,
    downloadController: AbortController,
  ): Promise<DownloadedBookResult | null> {
    const downloadGeneration = connectionGeneration;
    const downloadServerId = activeServer.id;
    const downloadCredentialRef = activeServer.credentialRef;
    const downloadBaseUrl = activeServer.baseUrl;
    const downloadApiKey = activeApiKey;
    const downloadOrigin = serverOrigin;
    let downloadSession: EpubDownloadSession | null = null;
    const isCancelled = () =>
      destroyed ||
      downloadController.signal.aborted ||
      Boolean(openSignal?.aborted) ||
      serverTransferBlocked ||
      !isCurrentConnection(downloadGeneration, downloadServerId, downloadCredentialRef) ||
      book.serverId !== downloadServerId;
    if (isCancelled()) return null;
    const isActiveOpenDownload = Boolean(
      openSignal && activeOpenController && openSignal === activeOpenController.signal,
    );
    const openOwnsBusySlot =
      resolvingOpenProgress &&
      !isActiveOpenDownload &&
      (openingBookStartedDownloaded ||
        Boolean(downloadingBookId) ||
        (downloadProbeBookIds.length === 0 && pendingBookOpenPreloadBookIds.length === 0));
    if (
      downloadingBookId ||
      cleanupInProgress ||
      removingBook ||
      deletingServer ||
      openOwnsBusySlot
    ) {
      message = t('library.msg.downloadBusy');
      return null;
    }
    downloadProbeBookIds = [...downloadProbeBookIds, book.id];
    let available: boolean;
    let downloadSessionMod = cachedDownloadSession;
    let epubValidationMod = cachedEpubValidation;
    try {
      if (Capacitor.isNativePlatform()) {
        if (!downloadSessionMod || !epubValidationMod) {
          [available, downloadSessionMod, epubValidationMod] = await Promise.all([
            probeDownloadTransport(),
            preloadDownloadSession(),
            preloadEpubValidation(),
          ]);
        } else {
          available = await probeDownloadTransport();
        }
      } else {
        available = webNetworkAvailable({ manual: true });
      }
    } finally {
      if (connectionGeneration === downloadGeneration) {
        const probeIndex = downloadProbeBookIds.indexOf(book.id);
        if (probeIndex >= 0) {
          downloadProbeBookIds = downloadProbeBookIds.filter((_, index) => index !== probeIndex);
        }
      }
    }
    if (isCancelled()) return null;
    if (
      downloadingBookId ||
      cleanupInProgress ||
      removingBook ||
      deletingServer ||
      (resolvingOpenProgress && !isActiveOpenDownload && openingBookStartedDownloaded)
    ) {
      message = t('library.msg.downloadBusy');
      return null;
    }
    if (!available) {
      message = t('library.msg.downloadOffline');
      return null;
    }
    if (resolvingOpenProgress && !isActiveOpenDownload) {
      cancelActiveOpen();
    }
    downloadingBookId = book.id;
    downloadPercent = null;
    activeDownloadSession = null;
    downloadCardCancellable = !reading;
    downloadCommitting = false;
    downloadFailureBook = null;
    downloadFailureStorageFull = false;
    failedDownloadCleanupPath = null;
    downloadNeedsRefresh = false;
    const downloadingMessage = t('library.msg.downloadingBook', { title: book.title });
    message = '';
    const downloadDisconnectRevision = disconnectRevision;
    const downloadTransportGuard = createTransportGenerationGuard({ manual: true });
    const clearCancelledMessage = () => {
      if (
        !destroyed &&
        isCurrentConnection(downloadGeneration, downloadServerId, downloadCredentialRef) &&
        message === downloadingMessage
      ) {
        message = '';
      }
    };
    const previousPath = book.downloadPath;
    interface PreviousBookDownloadState {
      downloadPath: string;
      downloadStatus: string;
      fileSize: number | null;
      remoteFileSize: number | null;
      pages: number;
      downloadedBytes: number | null;
      downloadedPages: number | null;
    }
    const capturePreviousBookDownloadState = (
      targetBook: Pick<
        BookRecord,
        | 'downloadPath'
        | 'downloadStatus'
        | 'fileSize'
        | 'remoteFileSize'
        | 'pages'
        | 'downloadedBytes'
        | 'downloadedPages'
      >,
    ): PreviousBookDownloadState | null => {
      if (!targetBook.downloadPath) return null;
      if (
        localEpubFiles !== null &&
        !localEpubFiles.some((entry) => entry.relativePath === targetBook.downloadPath)
      ) {
        return null;
      }
      return {
        downloadPath: targetBook.downloadPath,
        downloadStatus: targetBook.downloadStatus,
        fileSize: targetBook.fileSize,
        remoteFileSize: targetBook.remoteFileSize ?? null,
        pages: targetBook.pages,
        downloadedBytes: targetBook.downloadedBytes ?? null,
        downloadedPages: targetBook.downloadedPages ?? null,
      };
    };
    const previousDownload = capturePreviousBookDownloadState(book);
    interface SiblingCandidateMeta {
      bookId: string;
      previousPath: string | null;
      previousDownload: PreviousBookDownloadState | null;
      pages: number;
      target: SiblingEpubDownloadTarget;
    }
    const siblingCandidateMap = new SvelteMap<string, SiblingCandidateMeta>();
    const cleanupCancelledPersistedDownload = async (
      persistedPath: string,
      persistedBookId: string,
      priorPath: string | null = previousPath,
      priorDownload: PreviousBookDownloadState | null = previousDownload,
    ): Promise<void> => {
      const sameServerActive = activeServer.id === downloadServerId;
      if (priorDownload) {
        if (priorDownload.downloadPath === persistedPath) return;
        if (sameServerActive) {
          const restored = await markDownloaded(
            persistedBookId,
            priorDownload.downloadPath,
            priorDownload.fileSize ?? 0,
            {
              fileSize: priorDownload.fileSize,
              downloadStatus: priorDownload.downloadStatus,
              remoteFileSize: priorDownload.remoteFileSize,
              pages: priorDownload.pages,
              downloadedBytes: priorDownload.downloadedBytes,
              downloadedPages: priorDownload.downloadedPages,
              preserveCatalogBaseline: true,
            },
          ).then(
            () => true,
            () => false,
          );
          if (!restored) return;
          if (!destroyed && priorDownload.fileSize != null) {
            upsertLocalEpubFile(priorDownload.downloadPath, priorDownload.fileSize);
          }
          if (!destroyed) {
            const restoredBook = replaceBookById(persistedBookId, (current) =>
              current.downloadPath !== persistedPath
                ? current
                : {
                    ...current,
                    downloadPath: priorDownload.downloadPath,
                    downloadStatus: priorDownload.downloadStatus,
                    fileSize: priorDownload.fileSize,
                    pages: priorDownload.pages,
                    remoteFileSize: priorDownload.remoteFileSize,
                    downloadedBytes: priorDownload.downloadedBytes,
                    downloadedPages: priorDownload.downloadedPages,
                    downloadOutdated: isBookDownloadOutdated({
                      downloadPath: priorDownload.downloadPath,
                      downloadStatus: priorDownload.downloadStatus,
                      pages: priorDownload.pages,
                      remoteFileSize: priorDownload.remoteFileSize,
                      downloadedBytes: priorDownload.downloadedBytes,
                      downloadedPages: priorDownload.downloadedPages,
                    }),
                  },
            );
            if (restoredBook && actionMenuBook?.id === persistedBookId) {
              actionMenuBook = restoredBook;
            }
            if (restoredBook && reading?.book.id === persistedBookId) {
              reading = { ...reading, book: restoredBook };
            }
          }
        }
        if (
          isServerBookDownloadPath(persistedPath, book.serverId) &&
          !(await isDownloadPathClaimedByAnotherBook(
            persistedPath,
            persistedBookId,
            downloadServerId,
          ))
        ) {
          const deleted = await deleteDownloadedEpub(persistedPath).then(
            () => true,
            (err) => isMissingNativeFile(err),
          );
          if (deleted && !destroyed && sameServerActive) {
            forgetLocalEpubFile(persistedPath);
          }
        }
        return;
      }
      if (priorPath !== persistedPath && isServerBookDownloadPath(persistedPath, book.serverId)) {
        const claimedByOther = await isDownloadPathClaimedByAnotherBook(
          persistedPath,
          persistedBookId,
          downloadServerId,
        );
        if (claimedByOther) {
          if (sameServerActive) {
            await removeDownload(persistedBookId).catch(() => {});
          }
          return;
        }
        const deleted = await deleteDownloadedEpub(persistedPath).then(
          () => true,
          (err) => isMissingNativeFile(err),
        );
        if (deleted) {
          if (!destroyed && sameServerActive) forgetLocalEpubFile(persistedPath);
          if (sameServerActive) {
            await removeDownload(persistedBookId).catch(() => {});
          }
        }
      }
    };
    let pendingSiblingFiles: DownloadedSiblingBookFile[] = [];
    const persistedSiblings: Array<{
      bookId: string;
      relativePath: string;
      previousPath: string | null;
      previousDownload: PreviousBookDownloadState | null;
    }> = [];
    const cleanupUnpersistedSiblingFile = async (
      relativePath: string,
      siblingBookId: string,
      priorPath: string | null,
    ): Promise<void> => {
      if (
        priorPath !== relativePath &&
        isServerBookDownloadPath(relativePath, book.serverId) &&
        !(await isDownloadPathClaimedByAnotherBook(relativePath, siblingBookId, downloadServerId))
      ) {
        const deleted = await deleteDownloadedEpub(relativePath).then(
          () => true,
          (err) => isMissingNativeFile(err),
        );
        if (deleted && !destroyed && activeServer.id === downloadServerId) {
          forgetLocalEpubFile(relativePath);
        }
      }
    };
    const rollbackAllSiblings = async (): Promise<void> => {
      const unpersisted = pendingSiblingFiles.splice(0, pendingSiblingFiles.length);
      for (const siblingFile of unpersisted) {
        const meta = siblingCandidateMap.get(siblingFile.key);
        await cleanupUnpersistedSiblingFile(
          siblingFile.relativePath,
          meta?.bookId ?? siblingFile.key,
          meta?.previousPath ?? null,
        );
      }
      const persisted = persistedSiblings.splice(0, persistedSiblings.length);
      for (const entry of persisted) {
        await cleanupCancelledPersistedDownload(
          entry.relativePath,
          entry.bookId,
          entry.previousPath,
          entry.previousDownload,
        );
      }
    };
    const deleteSupersededDownloadFile = async (
      oldPath: string | null,
      newPath: string,
      ownerBookId: string,
    ): Promise<void> => {
      if (
        !oldPath ||
        oldPath === newPath ||
        (await isDownloadPathClaimedByAnotherBook(oldPath, ownerBookId, downloadServerId))
      ) {
        return;
      }
      const deletedPrevious = await deleteDownloadedEpub(oldPath).then(
        () => true,
        (err) => isMissingNativeFile(err),
      );
      if (deletedPrevious && !destroyed && activeServer.id === downloadServerId) {
        forgetLocalEpubFile(oldPath);
      }
    };
    let downloadedFile: DownloadedBookFile | null = null;
    let persistedPrimaryPath: string | null = null;
    const ensureDownloadTransport = async (signal?: AbortSignal): Promise<boolean> =>
      !isCancelled() && (await downloadTransportGuard(signal));
    const downloadClient = new KavitaClient(
      downloadBaseUrl,
      downloadApiKey,
      ensureDownloadTransport,
    );
    try {
      if (!downloadSessionMod || !epubValidationMod) {
        [downloadSessionMod, epubValidationMod] = await Promise.all([
          preloadDownloadSession(),
          preloadEpubValidation(),
        ]);
        if (isCancelled()) {
          clearCancelledMessage();
          return null;
        }
      }
      const { beginEpubDownloadSession } = downloadSessionMod;
      const { buildBookArchiveTarget } = epubValidationMod;
      const remoteAvailableBooks = books.filter((item) => item.remoteAvailable !== false);
      const primaryArchiveTarget = buildBookArchiveTarget(book, remoteAvailableBooks);
      if (!primaryArchiveTarget.ambiguous) {
        for (const candidate of remoteAvailableBooks) {
          if (
            candidate.serverId !== downloadServerId ||
            candidate.chapterId !== book.chapterId ||
            candidate.id === book.id
          ) {
            continue;
          }
          const hasUpToDateLocalFile =
            Boolean(candidate.downloadPath) &&
            candidate.downloadStatus === 'available' &&
            !candidate.downloadOutdated &&
            (localEpubFiles === null ||
              localEpubFiles.some((entry) => entry.relativePath === candidate.downloadPath));
          if (hasUpToDateLocalFile) continue;
          const candidateArchiveTarget = buildBookArchiveTarget(candidate, remoteAvailableBooks);
          if (candidateArchiveTarget.ambiguous) continue;
          siblingCandidateMap.set(candidate.id, {
            bookId: candidate.id,
            previousPath: candidate.downloadPath,
            previousDownload: capturePreviousBookDownloadState(candidate),
            pages: candidate.pages,
            target: {
              key: candidate.id,
              bookId: createTokenizedBookFileId(candidate.id),
              archiveTarget: candidateArchiveTarget,
            },
          });
        }
      }
      const siblingTargets =
        siblingCandidateMap.size > 0
          ? [...siblingCandidateMap.values()].map((entry) => entry.target)
          : undefined;
      const session = beginEpubDownloadSession({
        downloadUrl: downloadClient.downloadUrl(book.chapterId),
        apiKey: downloadApiKey,
        bookId: createTokenizedBookFileId(book.id),
        onProgress: (percent) => {
          if (!isCancelled() && downloadingBookId === book.id) downloadPercent = percent;
        },
        serverOrigin: downloadOrigin,
        archiveTarget: primaryArchiveTarget,
        ...(siblingTargets ? { siblingTargets } : {}),
        beforeTransfer: ensureDownloadTransport,
        signal: downloadController.signal,
        onCommit: () => {
          if (downloadingBookId === book.id && !isCancelled()) downloadCommitting = true;
        },
      });
      downloadSession = session;
      activeDownloadSession = session;
      const file = await session.result;
      pendingSiblingFiles = [...(file.siblings ?? [])];
      if (isCancelled()) {
        clearCancelledMessage();
        if (
          previousPath !== file.relativePath &&
          isServerBookDownloadPath(file.relativePath, book.serverId) &&
          !(await isDownloadPathClaimedByAnotherBook(file.relativePath, book.id, downloadServerId))
        ) {
          const deleted = await deleteDownloadedEpub(file.relativePath).then(
            () => true,
            (err) => isMissingNativeFile(err),
          );
          if (deleted && !destroyed && activeServer.id === downloadServerId) {
            forgetLocalEpubFile(file.relativePath);
          }
        }
        await rollbackAllSiblings();
        return null;
      }
      const downloadedBytes = file.transferredSize ?? file.size;
      const downloadedPages =
        file.spineCount != null && file.spineCount > 0
          ? file.spineCount
          : book.pages > 0
            ? book.pages
            : null;
      downloadedFile = file;
      upsertLocalEpubFile(file.relativePath, file.size);
      await markDownloaded(book.id, file.relativePath, file.size, {
        downloadedBytes,
        downloadedPages,
      });
      downloadedFile = null;
      persistedPrimaryPath = file.relativePath;
      if (isCancelled()) {
        clearCancelledMessage();
        persistedPrimaryPath = null;
        await cleanupCancelledPersistedDownload(file.relativePath, openingBookId ?? book.id);
        await rollbackAllSiblings();
        return null;
      }
      const finalizedSiblings: Array<{
        bookId: string;
        previousPath: string | null;
        file: DownloadedSiblingBookFile;
        downloadedBytes: number;
        downloadedPages: number | null;
      }> = [];
      const cleanupSupersededBatchDownloads = async (
        committedPrimaryBookId: string,
      ): Promise<void> => {
        await deleteSupersededDownloadFile(previousPath, file.relativePath, committedPrimaryBookId);
        for (const sibling of finalizedSiblings) {
          await deleteSupersededDownloadFile(
            sibling.previousPath,
            sibling.file.relativePath,
            sibling.bookId,
          );
        }
      };
      while (pendingSiblingFiles.length > 0) {
        const siblingFile = pendingSiblingFiles.shift()!;
        const meta = siblingCandidateMap.get(siblingFile.key);
        if (!meta) {
          await cleanupUnpersistedSiblingFile(siblingFile.relativePath, siblingFile.key, null);
          continue;
        }
        if (isCancelled()) {
          await cleanupUnpersistedSiblingFile(
            siblingFile.relativePath,
            meta.bookId,
            meta.previousPath,
          );
          clearCancelledMessage();
          persistedPrimaryPath = null;
          await cleanupCancelledPersistedDownload(file.relativePath, openingBookId ?? book.id);
          await rollbackAllSiblings();
          return null;
        }
        const liveSibling = books.find((item) => item.id === meta.bookId);
        const siblingPriorPath = liveSibling ? liveSibling.downloadPath : meta.previousPath;
        const siblingPriorDownload = liveSibling
          ? capturePreviousBookDownloadState(liveSibling)
          : meta.previousDownload;
        const fallbackPages = liveSibling?.pages ?? meta.pages;
        const siblingDownloadedBytes = siblingFile.transferredSize ?? siblingFile.size;
        const siblingDownloadedPages =
          siblingFile.spineCount != null && siblingFile.spineCount > 0
            ? siblingFile.spineCount
            : fallbackPages > 0
              ? fallbackPages
              : null;
        try {
          await markDownloaded(meta.bookId, siblingFile.relativePath, siblingFile.size, {
            downloadedBytes: siblingDownloadedBytes,
            downloadedPages: siblingDownloadedPages,
          });
          upsertLocalEpubFile(siblingFile.relativePath, siblingFile.size);
          persistedSiblings.push({
            bookId: meta.bookId,
            relativePath: siblingFile.relativePath,
            previousPath: siblingPriorPath,
            previousDownload: siblingPriorDownload,
          });
          finalizedSiblings.push({
            bookId: meta.bookId,
            previousPath: siblingPriorPath,
            file: siblingFile,
            downloadedBytes: siblingDownloadedBytes,
            downloadedPages: siblingDownloadedPages,
          });
        } catch {
          await cleanupCancelledPersistedDownload(
            siblingFile.relativePath,
            meta.bookId,
            siblingPriorPath,
            siblingPriorDownload,
          );
        }
      }
      if (isCancelled()) {
        clearCancelledMessage();
        persistedPrimaryPath = null;
        await cleanupCancelledPersistedDownload(file.relativePath, openingBookId ?? book.id);
        await rollbackAllSiblings();
        return null;
      }
      if (!books.some((item) => item.id === book.id)) {
        const savedBooks = await getBooks(downloadServerId, { includeDescription: false }).catch(
          () => null,
        );
        if (isCancelled()) {
          clearCancelledMessage();
          persistedPrimaryPath = null;
          const remappedPersisted = Array.isArray(savedBooks)
            ? (savedBooks.find((item) => item.downloadPath === file.relativePath) ?? null)
            : null;
          await cleanupCancelledPersistedDownload(
            file.relativePath,
            remappedPersisted?.id ?? openingBookId ?? book.id,
          );
          await rollbackAllSiblings();
          return null;
        }
        if (Array.isArray(savedBooks)) {
          setCatalogBooks(savedBooks);
          const persisted =
            savedBooks.find((item) => item.downloadPath === file.relativePath) ?? null;
          if (persisted) {
            persistedPrimaryPath = null;
            persistedSiblings.length = 0;
            if (disconnectRevision === downloadDisconnectRevision) {
              markKavitaReachable();
            }
            if (openingBookId === book.id) {
              openingBookId = persisted.id;
            }
            for (const sibling of finalizedSiblings) {
              const refreshedSibling =
                savedBooks.find((item) => item.downloadPath === sibling.file.relativePath) ?? null;
              if (
                refreshedSibling &&
                (actionMenuBook?.id === sibling.bookId ||
                  actionMenuBook?.id === refreshedSibling.id)
              ) {
                actionMenuBook = refreshedSibling;
              }
            }
            if (actionMenuBook?.id === book.id || actionMenuBook?.id === persisted.id) {
              actionMenuBook = persisted;
            }
            if (reading?.book.id === book.id || reading?.book.id === persisted.id) {
              reading = { ...reading, book: persisted };
            }
            await cleanupSupersededBatchDownloads(persisted.id);
            message = t('library.msg.bookReadyOffline', { title: persisted.title });
            return { book: persisted, file };
          }
        }
      }
      if (isCancelled()) {
        clearCancelledMessage();
        persistedPrimaryPath = null;
        await cleanupCancelledPersistedDownload(file.relativePath, openingBookId ?? book.id);
        await rollbackAllSiblings();
        return null;
      }
      persistedPrimaryPath = null;
      persistedSiblings.length = 0;
      if (disconnectRevision === downloadDisconnectRevision) {
        markKavitaReachable();
      }
      for (const sibling of finalizedSiblings) {
        const refreshedSibling = replaceBookById(sibling.bookId, (savedSibling) => ({
          ...savedSibling,
          downloadPath: sibling.file.relativePath,
          downloadStatus: 'available',
          fileSize: sibling.file.size,
          pages: sibling.downloadedPages ?? savedSibling.pages,
          remoteFileSize: sibling.downloadedBytes,
          downloadedBytes: sibling.downloadedBytes,
          downloadedPages: sibling.downloadedPages,
          downloadOutdated: false,
          hasLocalData: true,
        }));
        if (refreshedSibling && actionMenuBook?.id === sibling.bookId) {
          actionMenuBook = refreshedSibling;
        }
      }
      const refreshed: BookRecord = replaceBookById(book.id, (savedBook) => ({
        ...savedBook,
        downloadPath: file.relativePath,
        downloadStatus: 'available',
        fileSize: file.size,
        pages: downloadedPages ?? savedBook.pages,
        remoteFileSize: downloadedBytes,
        downloadedBytes,
        downloadedPages,
        downloadOutdated: false,
        hasLocalData: true,
      })) ?? {
        ...book,
        downloadPath: file.relativePath,
        downloadStatus: 'available',
        fileSize: file.size,
        pages: downloadedPages ?? book.pages,
        remoteFileSize: downloadedBytes,
        downloadedBytes,
        downloadedPages,
        downloadOutdated: false,
        hasLocalData: true,
      };
      if (actionMenuBook?.id === book.id) actionMenuBook = refreshed;
      if (reading?.book.id === book.id) reading = { ...reading, book: refreshed };
      await cleanupSupersededBatchDownloads(book.id);
      message = t('library.msg.bookReadyOffline', { title: book.title });
      return { book: refreshed, file };
    } catch (error) {
      if (persistedPrimaryPath) {
        await cleanupCancelledPersistedDownload(persistedPrimaryPath, openingBookId ?? book.id);
      }
      if (pendingSiblingFiles.length > 0 || persistedSiblings.length > 0) {
        await rollbackAllSiblings();
      }
      if (
        !destroyed &&
        (serverTransferBlocked ||
          connectionGeneration !== downloadGeneration ||
          activeServer.id !== downloadServerId ||
          activeServer.credentialRef !== downloadCredentialRef)
      ) {
        if (
          downloadedFile &&
          isServerBookDownloadPath(downloadedFile.relativePath, book.serverId) &&
          !(await isDownloadPathClaimedByAnotherBook(
            downloadedFile.relativePath,
            book.id,
            downloadServerId,
          ))
        ) {
          await deleteDownloadedEpub(downloadedFile.relativePath).catch(() => {});
        }
        return null;
      }
      let detail: DiagnosticDetail = 'download-storage';
      let status: number | undefined;
      let cleanupFailed = false;
      if (downloadedFile) {
        const downloadedPath = downloadedFile.relativePath;
        const lookupBookId = openingBookId ?? book.id;
        let lookup = await getBookById(lookupBookId, { includeDescription: false }).then(
          (savedBook) => ({ ok: true as const, savedBook }),
          () => ({ ok: false as const, savedBook: null }),
        );
        if (lookup.ok && !lookup.savedBook) {
          lookup = await getBooks(downloadServerId, { includeDescription: false }).then(
            (savedBooks) => ({
              ok: true as const,
              savedBook: savedBooks.find((item) => item.downloadPath === downloadedPath) ?? null,
            }),
            () => ({ ok: false as const, savedBook: null }),
          );
        }
        const persistedBook =
          lookup.ok && lookup.savedBook?.downloadPath === downloadedPath ? lookup.savedBook : null;
        if (isCancelled()) {
          clearCancelledMessage();
          if (persistedBook) {
            await cleanupCancelledPersistedDownload(downloadedPath, persistedBook.id);
          } else if (
            lookup.ok &&
            previousPath !== downloadedPath &&
            isServerBookDownloadPath(downloadedPath, book.serverId) &&
            !(await isDownloadPathClaimedByAnotherBook(
              downloadedPath,
              lookupBookId,
              downloadServerId,
            ))
          ) {
            const deleted = await deleteDownloadedEpub(downloadedPath).then(
              () => true,
              (err) => isMissingNativeFile(err),
            );
            if (deleted && !destroyed && activeServer.id === downloadServerId) {
              forgetLocalEpubFile(downloadedPath);
            }
          }
          return null;
        }
        if (persistedBook) {
          if (isCancelled()) {
            clearCancelledMessage();
            await cleanupCancelledPersistedDownload(downloadedPath, persistedBook.id);
            return null;
          }
          await deleteSupersededDownloadFile(previousPath, downloadedPath, persistedBook.id);
          if (disconnectRevision === downloadDisconnectRevision) {
            markKavitaReachable();
          }
          if (openingBookId === book.id) {
            openingBookId = persistedBook.id;
          }
          setCatalogBooks(
            books.some((item) => item.id === persistedBook.id)
              ? books.map((item) => (item.id === persistedBook.id ? persistedBook : item))
              : [...books, persistedBook],
          );
          if (actionMenuBook?.id === book.id || actionMenuBook?.id === persistedBook.id) {
            actionMenuBook = persistedBook;
          }
          if (reading?.book.id === book.id || reading?.book.id === persistedBook.id) {
            reading = { ...reading, book: persistedBook };
          }
          message = t('library.msg.bookReadyOffline', { title: book.title });
          return { book: persistedBook, file: downloadedFile };
        }
        if (lookup.ok) {
          try {
            await deleteDownloadedEpub(downloadedPath);
            if (!destroyed && activeServer.id === downloadServerId) {
              forgetLocalEpubFile(downloadedPath);
            }
            downloadedFile = null;
          } catch {
            cleanupFailed = true;
            if (!destroyed && activeServer.id === downloadServerId) {
              failedDownloadCleanupPath = downloadedPath;
            }
          }
        } else if (!destroyed && activeServer.id === downloadServerId) {
          downloadNeedsRefresh = true;
        }
      }
      if (isCancelled()) {
        clearCancelledMessage();
        return null;
      }

      let storageFullFailure = false;
      if (error instanceof EpubTransferError) {
        status = error.status;
        detail = error.storageFull
          ? 'download-storage'
          : error.invalidUrl
            ? 'download-invalid-url'
            : error.connectionFailed
              ? 'download-connection'
              : 'download-transfer';
        if (disconnectRevision === downloadDisconnectRevision && isKavitaNetworkFailure(error)) {
          markKavitaUnreachable();
        }
        if (error.storageFull) {
          storageFullFailure = true;
          message = t('library.msg.downloadStorageFull');
        } else if (error.invalidUrl) {
          message = t('library.msg.downloadInvalidUrl');
        } else if (status === 401) {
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
      } else if (error instanceof ServerUrlError) {
        detail = 'download-invalid-url';
        message = t('library.msg.downloadInvalidUrl');
      } else if (error instanceof KavitaError) {
        status = error.status;
        detail = error.kind === 'network' ? 'download-connection' : 'download-transfer';
        if (disconnectRevision === downloadDisconnectRevision && isKavitaNetworkFailure(error)) {
          markKavitaUnreachable();
        }
        switch (error.kind) {
          case 'authentication':
            message =
              status === 403
                ? t('library.msg.downloadDenied')
                : t('library.msg.downloadAuthRejected');
            break;
          case 'network':
            message = t('library.msg.downloadConnectionFailed');
            break;
          case 'server':
            message = hasMessageDescriptor(error)
              ? translateDescriptor(error.descriptor)
              : status !== undefined
                ? t('library.msg.downloadHttpStatus', { status })
                : t('library.msg.downloadTransferFailed');
            break;
          case 'invalid-response':
            message = t('library.msg.downloadInvalidResponse');
            break;
        }
      } else if (isEpubValidationError(error)) {
        detail = 'download-validation';
        message = t('library.msg.downloadValidationFailed');
      } else if (hasMessageDescriptor(error)) {
        detail = 'download-transfer';
        message = translateDescriptor(error.descriptor);
      } else {
        message = t('library.msg.downloadSaveFailed');
      }
      if (cleanupFailed) {
        storageFullFailure = false;
        detail = 'download-storage-cleanup';
        message = t('library.msg.downloadCleanupFailed');
      } else if (downloadNeedsRefresh) {
        storageFullFailure = false;
        detail = 'download-status-unconfirmed';
        message = t('library.msg.downloadStatusUnconfirmed');
      }
      recordDiagnostic({ category: 'download', endpoint: EPUB_DOWNLOAD_ENDPOINT, status, detail });
      message += ` ${t('library.msg.openSettingsForDiagnostics')}`;
      downloadFailureStorageFull = storageFullFailure;
      downloadFailureMessage = message;
      message = '';
      downloadFailureBook = book;
      if (
        !cleanupFailed &&
        !downloadNeedsRefresh &&
        (status === 400 || status === 404) &&
        isCurrentConnection(downloadGeneration, downloadServerId, downloadCredentialRef)
      ) {
        void revalidateSeriesAfterDownloadError({
          book,
          expectedGeneration: downloadGeneration,
          targetServerId: downloadServerId,
          expectedCredentialRef: downloadCredentialRef,
          baseUrl: downloadBaseUrl,
          apiKey: downloadApiKey,
        });
      }
      return null;
    } finally {
      if (activeDownloadSession === downloadSession) activeDownloadSession = null;
      downloadCardCancellable = false;
      downloadCommitting = false;
      if (downloadingBookId === book.id && connectionGeneration === downloadGeneration) {
        downloadingBookId = null;
        downloadPercent = null;
      }
    }
  }

  async function download(book: BookRecord): Promise<BookRecord | null> {
    const downloaded = await downloadBookFile(book);
    return downloaded?.book ?? null;
  }

  function cancelActiveDownload(title: string): void {
    if (
      !downloadCardCancellable ||
      downloadCommitting ||
      !activeDownloadSession ||
      activeDownloadSession.committed
    ) {
      return;
    }
    const cancellingOpenDownload =
      downloadingBookId !== null && openingBookId === downloadingBookId;
    activeDownloadController?.abort();
    if (cancellingOpenDownload) {
      cancelActiveOpen();
      replayDeferredSync();
    }
    message = t('library.msg.downloadCancelled', { title });
  }

  async function retryDownloadCleanup(): Promise<void> {
    const path = failedDownloadCleanupPath;
    if (!path || downloadingBookId || cleanupInProgress || removingBook || deletingServer) return;
    cleanupInProgress = true;
    downloadFailureMessage = t('library.msg.removingLeftover');
    try {
      await deleteDownloadedEpub(path);
      forgetLocalEpubFile(path);
      failedDownloadCleanupPath = null;
      downloadFailureMessage = t('library.msg.leftoverRemoved');
    } catch {
      downloadFailureMessage = t('library.msg.leftoverRemoveFailed');
    } finally {
      cleanupInProgress = false;
    }
  }

  function cancelLibraryConfirm(): void {
    if (libraryConfirmBusy) {
      return;
    }
    const cancelled = libraryConfirm;
    if (!cancelled) return;
    if (
      (cancelled.kind === 'settings-continuity' || cancelled.kind === 'gate-continuity') &&
      cancelled.step === 'confirm-reset'
    ) {
      libraryConfirm = {
        ...cancelled,
        step: 'initial',
        error: undefined,
      };
      return;
    }
    libraryConfirm = null;
    if (cancelled.kind === 'notes-backup-mismatch') {
      replayDeferredSync();
      return;
    }
    if (cancelled.kind === 'gate-continuity') {
      if (isCurrentConnection(cancelled.generation, cancelled.serverId, cancelled.credentialRef)) {
        pendingGateConfirm = {
          ...(pendingGateConfirm ?? cancelled),
          step: 'initial',
          error: undefined,
        };
        gateConfirmDismissed = true;
      } else {
        pendingGateConfirm = null;
        gateConfirmDismissed = false;
      }
      return;
    }
    if (cancelled.kind === 'settings-continuity') {
      if (cancelled.source === 'address') {
        editingServerAddress = false;
        nextServerUrl = activeServer.baseUrl;
        allowInsecureServerUrl = false;
        replacementApiKey = addressEditInitialKey;
        addressErrorCause = null;
        addressInvalidField = null;
      }
      coverReloadRequest += 1;
    }
  }

  function reopenGateContinuity(): void {
    if (
      !pendingGateConfirm ||
      libraryConfirm ||
      reading ||
      localAccessBlocked ||
      libraryConfirmBusy ||
      savingServerAddress ||
      replacingApiKey ||
      transitioningConnection
    ) {
      return;
    }
    if (
      !isCurrentConnection(
        pendingGateConfirm.generation,
        pendingGateConfirm.serverId,
        pendingGateConfirm.credentialRef,
      )
    ) {
      pendingGateConfirm = null;
      gateConfirmDismissed = false;
      return;
    }
    gateConfirmDismissed = false;
    libraryConfirm = {
      ...pendingGateConfirm,
      id: ++libraryConfirmSequence,
      step: 'initial',
      error: undefined,
      opener: activeElement(),
    };
  }

  function promptContinuityResetStep(
    activeConfirm: Extract<
      LibraryConfirmation,
      { kind: 'settings-continuity' | 'gate-continuity' }
    >,
  ): boolean {
    libraryConfirm = {
      ...activeConfirm,
      step: 'confirm-reset',
      error: undefined,
    };
    return true;
  }

  function settingsKeepOrResetBody(
    activeConfirm: Extract<LibraryConfirmation, { kind: 'settings-continuity' }>,
  ): string {
    const username = activeConfirm.nextAccountIdentity?.username.trim();
    if (activeConfirm.reason === 'cross-origin-verified' && username) {
      return t('continuity.crossOriginVerified.body', {
        username,
        previousOrigin: formatServerOrigin(activeConfirm.serverSnapshot.baseUrl),
        nextOrigin: formatServerOrigin(activeConfirm.nextBaseUrl),
      });
    }
    return t('continuity.unverified.body');
  }

  function markDoneDescription(book: BookRecord): string {
    const currentPercent = Math.round(progressOf(book));
    const localOnly = book.syncProgress === false;
    const willHideCompleted = hidesCompletedBooks(readingStatus);
    if (currentPercent > 0 && currentPercent < 100) {
      if (localOnly) {
        return t(
          willHideCompleted
            ? 'library.confirm.markDoneLocalReplaceProgressHideOn'
            : 'library.confirm.markDoneLocalReplaceProgressHideOff',
          { percent: currentPercent },
        );
      }
      return t(
        willHideCompleted
          ? 'library.confirm.markDoneReplaceProgressHideOn'
          : 'library.confirm.markDoneReplaceProgressHideOff',
        { percent: currentPercent },
      );
    }
    if (localOnly) {
      return t(
        willHideCompleted
          ? 'library.confirm.markDoneLocalOverwriteProgressHideOn'
          : 'library.confirm.markDoneLocalOverwriteProgressHideOff',
      );
    }
    return t(
      willHideCompleted
        ? 'library.confirm.markDoneOverwriteProgressHideOn'
        : 'library.confirm.markDoneOverwriteProgressHideOff',
    );
  }

  function removeAllDownloadsDescription(totalCount: number, missingOnServer: number): string {
    if (missingOnServer > 0) {
      if (totalCount === 1) {
        return t('library.confirm.removeAllMissingOneOfOne', {
          count: totalCount,
          missing: missingOnServer,
        });
      }
      return t(
        missingOnServer === 1
          ? 'library.confirm.removeAllMissingOneOfOther'
          : 'library.confirm.removeAllMissingOtherOfOther',
        { count: totalCount, missing: missingOnServer },
      );
    }
    return t(
      totalCount === 1 ? 'library.confirm.removeAllBodyOne' : 'library.confirm.removeAllBodyOther',
      { count: totalCount },
    );
  }

  type BookRemovalOutcome =
    | { ok: true }
    | { ok: false; retryMessage: string }
    | { ok: false; requireConfirmation: BookRecord };

  async function executeBookRemoval(
    book: BookRecord,
    options: { confirmed?: boolean; allowDuringCleanup?: boolean } = {},
  ): Promise<BookRemovalOutcome> {
    const { confirmed = false, allowDuringCleanup = false } = options;
    if (
      downloadActive ||
      (!allowDuringCleanup &&
        (cleanupInProgress || removingBook || markingDone || deletingServer || localAccessBlocked))
    ) {
      const busyMessage = t('library.msg.removeBusy');
      message = busyMessage;
      return { ok: false, retryMessage: busyMessage };
    }
    const trackSingleRemoval = !allowDuringCleanup;
    if (trackSingleRemoval) {
      removingBook = true;
      cleanupRevision += 1;
    }
    try {
      const performRemoval = async (): Promise<BookRemovalOutcome> => {
        if (!confirmed && !allowDuringCleanup) {
          const persisted = await getBooks(activeServer.id, { includeDescription: false }).catch(
            () => null,
          );
          const latestBook =
            persisted?.find((item) => item.id === book.id) ??
            books.find((item) => item.id === book.id) ??
            null;
          if (latestBook?.remoteAvailable === false) {
            return { ok: false, requireConfirmation: latestBook };
          }
        }
        if (openingBookId === book.id) {
          cancelActiveOpen();
        }
        let fileCleared = false;
        try {
          await waitForPendingLocalProgress();
          if (book.downloadPath) {
            const claimedByAnotherBook = await isDownloadPathClaimedByAnotherBook(
              book.downloadPath,
              book.id,
              activeServer.id,
            );
            if (!claimedByAnotherBook) {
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
          }
          await removeDownload(book.id);
        } catch (error) {
          const detail =
            getResolvedLocale() === 'en' && error instanceof Error && error.message
              ? error.message
              : t('library.msg.storageError');
          if (fileCleared) {
            const statusFailedMessage = t('library.msg.removeStatusFailed', { title: book.title });
            message = statusFailedMessage;
            return { ok: false, retryMessage: statusFailedMessage };
          }
          message = t('library.msg.removeFailed', { title: book.title, detail });
          return {
            ok: false,
            retryMessage: t('library.confirm.removeFailedRetry', { title: book.title, detail }),
          };
        }
        const savedBooks =
          book.remoteAvailable === false
            ? await getBooks(activeServer.id, { includeDescription: false }).catch(() => null)
            : null;
        if (Array.isArray(savedBooks)) {
          setCatalogBooks(savedBooks);
        } else {
          setCatalogBooks(
            books.flatMap((item) => {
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
            }),
          );
        }
        if (!refreshWork) clearUnavailableFacets();
        if (reachability.offline && bannerCause === 'offline') {
          offlineState = disconnectedLibraryState();
        }
        return { ok: true };
      };
      return allowDuringCleanup
        ? await performRemoval()
        : await enqueueCatalogMutationWork(performRemoval);
    } finally {
      if (trackSingleRemoval) {
        cleanupRevision += 1;
        removingBook = false;
      }
    }
  }

  async function remove(
    book: BookRecord,
    options: { confirmed?: boolean; allowDuringCleanup?: boolean } = {},
  ): Promise<boolean> {
    const { confirmed = false, allowDuringCleanup = false } = options;
    if (
      downloadActive ||
      (!allowDuringCleanup &&
        (cleanupInProgress || removingBook || markingDone || deletingServer || localAccessBlocked))
    ) {
      message = t('library.msg.removeBusy');
      return false;
    }
    if (book.remoteAvailable === false && !confirmed) {
      if (libraryConfirmBusy) return false;
      libraryConfirm = {
        id: ++libraryConfirmSequence,
        kind: 'remove-book',
        book,
        opener: activeElement(),
        menuSessionId: actionMenuSequence,
      };
      return false;
    }
    const outcome = await executeBookRemoval(book, { confirmed, allowDuringCleanup });
    return outcome.ok;
  }

  async function removeFromMenu(book: BookRecord): Promise<void> {
    if (removingBook || markingDone) return;
    if (book.remoteAvailable === false) {
      void remove(book);
      return;
    }
    const trigger = activeElement();
    const initiatingMenuId = actionMenuSequence;
    actionMenuError = '';
    const outcome = await executeBookRemoval(book);
    if (!outcome.ok) {
      if (!destroyed && actionMenuBook && actionMenuSequence === initiatingMenuId) {
        if ('requireConfirmation' in outcome) {
          actionMenuBook = outcome.requireConfirmation;
          if (!libraryConfirmBusy) {
            libraryConfirm = {
              id: ++libraryConfirmSequence,
              kind: 'remove-book',
              book: outcome.requireConfirmation,
              opener: trigger,
              menuSessionId: initiatingMenuId,
            };
          }
          return;
        }
        actionMenuError = outcome.retryMessage;
        await tick();
        if (
          trigger?.isConnected &&
          !(trigger instanceof HTMLButtonElement && trigger.disabled) &&
          !libraryConfirm
        ) {
          trigger.focus();
        }
      }
      return;
    }
    if (
      actionMenuBook?.id === book.id &&
      actionMenuSequence === initiatingMenuId &&
      libraryConfirm === null
    ) {
      closeMenu(true);
    }
  }

  async function confirmRemoveBook(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'remove-book' }>,
  ): Promise<boolean> {
    if (removingBook || markingDone) return false;
    const activeConfirm =
      libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'remove-book'
        ? libraryConfirm
        : initiatingConfirm;
    if (libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.error) {
      libraryConfirm = { ...libraryConfirm, error: undefined };
    }
    const outcome = await executeBookRemoval(activeConfirm.book, { confirmed: true });
    if (!outcome.ok) {
      if (!destroyed && libraryConfirm?.id === initiatingConfirm.id && 'retryMessage' in outcome) {
        libraryConfirm = { ...libraryConfirm, error: outcome.retryMessage };
      }
      return false;
    }
    if (libraryConfirm?.id === initiatingConfirm.id) {
      libraryConfirm = null;
    }
    if (
      actionMenuBook &&
      actionMenuSequence === initiatingConfirm.menuSessionId &&
      libraryConfirm === null
    ) {
      closeMenu(true);
    }
    return true;
  }

  async function checkOpenProgress(
    book: BookRecord,
    force?: boolean,
    probe = new AbortController(),
    localVerified?: Promise<boolean>,
    openSignal?: AbortSignal,
    expectedGeneration = connectionGeneration,
    expectedServerId = activeServer.id,
    expectedCredentialRef = activeServer.credentialRef,
  ): Promise<OpenProgressCheckResult & { probeSucceeded: boolean }> {
    const isCancelled = () =>
      destroyed ||
      Boolean(openSignal?.aborted) ||
      localAccessBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef) ||
      book.serverId !== expectedServerId;
    if (isCancelled()) {
      return { ok: true as const, local: null, remote: null, probeSucceeded: false };
    }
    try {
      await waitForPendingLocalProgress();
      if (isCancelled()) {
        return { ok: true as const, local: null, remote: null, probeSucceeded: false };
      }
      let remote: KavitaProgress | null = null;
      let probeSucceeded = false;
      if (
        !probe.signal.aborted &&
        !serverTransferBlocked &&
        book.syncProgress !== false &&
        book.remoteAvailable !== false &&
        canAttemptKavitaRequest(reachability, { manual: Boolean(force) })
      ) {
        const probeGeneration = disconnectRevision;
        let timedOut = false;
        let timer: number | undefined;
        let probeSettled = false;
        openProgressProbe = probe;
        const abort = new Promise<null>((resolve) => {
          if (probe.signal.aborted) {
            resolve(null);
            return;
          }
          probe.signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        if (localVerified) {
          void localVerified.then((verified) => {
            if (
              !verified ||
              probeSettled ||
              probe.signal.aborted ||
              isCancelled() ||
              disconnectRevision !== probeGeneration
            ) {
              return;
            }
            timer = window.setTimeout(() => {
              timedOut = true;
              probe.abort();
            }, 1_500);
          });
        }
        const upload = syncWork;
        try {
          remote = await Promise.race([
            abort,
            (async () => {
              // Compare revisions only after any previous upload has settled.
              await upload?.catch(() => {});
              if (isCancelled() || probe.signal.aborted || disconnectRevision !== probeGeneration) {
                return null;
              }
              const openTransportGuard = createTransportGenerationGuard({
                manual: Boolean(force),
              });
              if (
                !(await openTransportGuard(probe.signal)) ||
                isCancelled() ||
                probe.signal.aborted
              ) {
                return null;
              }
              if (disconnectRevision !== probeGeneration) return null;
              const openProbeClient = new KavitaClient(
                activeServer.baseUrl,
                activeApiKey,
                async (signal) =>
                  !probe.signal.aborted && !isCancelled() && (await openTransportGuard(signal)),
              );
              try {
                const progress = await openProbeClient.getProgress(book.chapterId, probe.signal);
                if (
                  !isCancelled() &&
                  !probe.signal.aborted &&
                  disconnectRevision === probeGeneration
                ) {
                  probeSucceeded = true;
                  markKavitaReachable();
                }
                return progress;
              } catch (cause) {
                if (
                  downloadingBookId !== book.id &&
                  !isCancelled() &&
                  !probe.signal.aborted &&
                  disconnectRevision === probeGeneration &&
                  isKavitaNetworkFailure(cause)
                ) {
                  markKavitaUnreachable();
                }
                return null;
              }
            })(),
          ]);
          if (
            timedOut &&
            downloadingBookId !== book.id &&
            !isCancelled() &&
            disconnectRevision === probeGeneration
          ) {
            markKavitaUnreachable();
          }
        } finally {
          probeSettled = true;
          if (timer !== undefined) {
            window.clearTimeout(timer);
          }
          if (openProgressProbe === probe) {
            openProgressProbe = null;
          }
        }
      }
      if (isCancelled()) {
        return { ok: true as const, local: null, remote: null, probeSucceeded: false };
      }
      await waitForPendingLocalProgress();
      if (isCancelled()) {
        return { ok: true as const, local: null, remote: null, probeSucceeded: false };
      }
      const local = await getReadingState(book.id);
      if (isCancelled()) {
        return { ok: true as const, local: null, remote: null, probeSucceeded: false };
      }
      return { ok: true as const, local, remote, probeSucceeded };
    } catch (error) {
      return { ok: false as const, error, probeSucceeded: false };
    }
  }

  async function open(
    book: BookRecord,
    options: {
      preferFurthest?: boolean;
      handoff?: FocusHandoff;
      launchSource?: 'continue-banner' | 'catalog' | 'highlights';
      initialCfi?: string | null;
    } = {},
  ): Promise<void> {
    const previousWork = openWork;
    const currentWork = openBookCore(book, options);
    const trackedWork = (
      previousWork
        ? Promise.allSettled([previousWork, currentWork]).then(() => undefined)
        : currentWork
    ).finally(() => {
      if (openWork === trackedWork) {
        openWork = null;
      }
    });
    openWork = trackedWork;
    await currentWork;
  }

  async function openBookCore(
    book: BookRecord,
    options: {
      preferFurthest?: boolean;
      handoff?: FocusHandoff;
      launchSource?: 'continue-banner' | 'catalog' | 'highlights';
      initialCfi?: string | null;
    } = {},
  ): Promise<void> {
    const hasDialogHandoff = Boolean(options.handoff);
    const initialActive = activeElement();
    const handoff =
      options.handoff ??
      beginFocusHandoff(initialActive && initialActive !== document.body ? initialActive : null);
    const launchSource: 'continue-banner' | 'catalog' | 'highlights' =
      options.launchSource === 'highlights'
        ? 'highlights'
        : options.launchSource === 'continue-banner' ||
            Boolean(
              (options.handoff?.opener ?? initialActive)?.closest?.('[data-continue-reading]'),
            )
          ? 'continue-banner'
          : 'catalog';
    let handedOffToConflict = false;
    let delegatedHandoff = false;
    let openController: AbortController | null = null;
    let currentOpenGeneration = 0;
    let probeSucceeded = false;
    const openConnGeneration = connectionGeneration;
    const openServerId = activeServer.id;
    const openCredentialRef = activeServer.credentialRef;
    try {
      const canPreemptUncommittedOpenDownload = () =>
        Boolean(book.downloadPath) && hasUncommittedOpenDownload(book.id);
      const canPreemptStalledDownloadedOpen = () =>
        Boolean(book.downloadPath) &&
        resolvingOpenProgress &&
        openingBookStartedDownloaded &&
        openingBookId !== book.id;
      const canEnterOpen = () => {
        const openWaitingOnDownloadProbe =
          resolvingOpenProgress &&
          !openingBookStartedDownloaded &&
          !downloadingBookId &&
          (downloadProbeBookIds.length > 0 || pendingBookOpenPreloadBookIds.length > 0);
        return !(
          destroyed ||
          reading ||
          conflict ||
          (resolvingOpenProgress &&
            !canPreemptUncommittedOpenDownload() &&
            !canPreemptStalledDownloadedOpen() &&
            (Boolean(book.downloadPath) || !openWaitingOnDownloadProbe)) ||
          deletingServer ||
          localAccessBlocked ||
          !isCurrentConnection(openConnGeneration, openServerId, openCredentialRef) ||
          book.serverId !== openServerId
        );
      };
      if (!canEnterOpen()) {
        return;
      }
      if (!book.downloadPath) {
        if (book.remoteAvailable === false) {
          message = t('library.msg.removedNotesRetained', { title: book.title });
          return;
        }
        if (downloadActive || cleanupInProgress || pendingBookOpenPreloadBookIds.length > 0) {
          if (pendingBookOpenPreloadBookIds.length > 0 && !cachedBookOpen) {
            pendingBookOpenPreloadBookIds = [...pendingBookOpenPreloadBookIds, book.id];
            try {
              await preloadBookOpen().catch(() => {});
            } finally {
              const pendingIndex = pendingBookOpenPreloadBookIds.indexOf(book.id);
              if (pendingIndex >= 0) {
                pendingBookOpenPreloadBookIds = pendingBookOpenPreloadBookIds.filter(
                  (_, index) => index !== pendingIndex,
                );
              }
            }
            if (!canEnterOpen()) {
              return;
            }
          }
          const refreshed = await download(book);
          if (refreshed) {
            delegatedHandoff = true;
            if (!hasDialogHandoff && !handoff.opener) {
              handoff.dispose();
              await openBookCore(refreshed, options);
            } else {
              await openBookCore(refreshed, { ...options, handoff });
            }
          }
          return;
        }
      } else if (cleanupInProgress) {
        return;
      }
      if (canPreemptUncommittedOpenDownload()) {
        activeDownloadController?.abort();
        cancelActiveOpen();
      } else if (canPreemptStalledDownloadedOpen()) {
        cancelActiveOpen();
      }
      const controller = new AbortController();
      openController = controller;
      currentOpenGeneration = ++openGeneration;
      const openLocalProgressGeneration = localProgressWriteGeneration;
      activeOpenController = controller;
      openingBookId = book.id;
      openingBookStartedDownloaded = Boolean(book.downloadPath);
      void preloadReader().catch(() => {});
      resolvingOpenProgress = true;
      const isOpenCancelled = () =>
        destroyed ||
        controller.signal.aborted ||
        currentOpenGeneration !== openGeneration ||
        localAccessBlocked ||
        !isCurrentConnection(openConnGeneration, openServerId, openCredentialRef);
      let bookOpenMod = cachedBookOpen;
      if (!bookOpenMod) {
        if (book.downloadPath && !cachedEpubValidation) {
          void preloadEpubValidation().catch(() => {});
        }
        if (!book.downloadPath) {
          pendingBookOpenPreloadBookIds = [...pendingBookOpenPreloadBookIds, book.id];
        }
        try {
          bookOpenMod = await preloadBookOpen();
        } finally {
          if (!book.downloadPath) {
            const pendingIndex = pendingBookOpenPreloadBookIds.indexOf(book.id);
            if (pendingIndex >= 0) {
              pendingBookOpenPreloadBookIds = pendingBookOpenPreloadBookIds.filter(
                (_, index) => index !== pendingIndex,
              );
            }
          }
        }
        if (isOpenCancelled() || reading || conflict || deletingServer || cleanupInProgress) {
          return;
        }
      }
      const prepared = await bookOpenMod.prepareBookOpen(book, {
        preferFurthest: options.preferFurthest,
        signal: controller.signal,
        downloadBook: (targetBook, signal) => downloadBookFile(targetBook, signal),
        verifyDownloadedEpub,
        checkOpenProgress: async (targetBook, force, probe, localVerified) => {
          probeSucceeded = false;
          const result = await checkOpenProgress(
            targetBook,
            force,
            probe,
            localVerified,
            controller.signal,
            openConnGeneration,
            openServerId,
            openCredentialRef,
          );
          if (result.ok) {
            probeSucceeded = result.probeSucceeded;
          }
          return result;
        },
        clearMissingDownload: async (missingBook) => {
          if (isOpenCancelled()) return null;
          const targetId = openingBookId ?? missingBook.id;
          forgetLocalEpubFile(missingBook.downloadPath);
          await removeDownload(targetId);
          openingBookStartedDownloaded = false;
          if (isOpenCancelled()) return null;
          message = t('library.msg.downloadedFileMissing');
          let refreshed = await getBookById(targetId, { includeDescription: false });
          if (!refreshed && missingBook.remoteAvailable !== false) {
            const savedBooks = await getBooks(openServerId, { includeDescription: false }).catch(
              () => null,
            );
            refreshed =
              savedBooks?.find((item) => {
                if (missingBook.fileId != null) return item.fileId === missingBook.fileId;
                return (
                  !missingBook.multiFileChapter &&
                  !item.multiFileChapter &&
                  item.chapterId === missingBook.chapterId &&
                  item.seriesId === missingBook.seriesId
                );
              }) ?? null;
          }
          if (isOpenCancelled()) return null;
          if (refreshed && openingBookId) {
            openingBookId = refreshed.id;
          }
          setCatalogBooks(
            refreshed
              ? books.some((item) => item.id === refreshed.id || item.id === missingBook.id)
                ? books.map((item) =>
                    item.id === refreshed.id || item.id === missingBook.id ? refreshed : item,
                  )
                : [...books, refreshed]
              : books.filter((item) => item.id !== targetId && item.id !== missingBook.id),
          );
          if (actionMenuBook?.id === missingBook.id || actionMenuBook?.id === targetId) {
            actionMenuBook = refreshed;
          }
          if (refreshed?.remoteAvailable === false) {
            message = t('library.msg.removedNotesRetained', { title: refreshed.title });
            return null;
          }
          if (offline && refreshed) {
            message = '';
            downloadFailureBook = refreshed;
            downloadFailureMessage = t('library.msg.downloadedFileMissingOffline');
            return null;
          }
          return refreshed;
        },
        isDestroyed: isOpenCancelled,
      });
      if (isOpenCancelled()) return;
      if (prepared.status !== 'ready') {
        if (prepared.status === 'read-failed') {
          message = t('library.msg.openReadFailed');
        } else if (prepared.status === 'progress-failed') {
          message = t('library.msg.openProgressFailed');
        }
        return;
      }
      const { file, remote } = prepared;
      openingBookStartedDownloaded = true;
      const targetBookId = openingBookId ?? prepared.book.id;
      const latestInLibrary = books.find((item) => item.id === targetBookId) ?? null;
      const resolvedBook = latestInLibrary?.downloadPath ? latestInLibrary : prepared.book;
      openingBookId = resolvedBook.id;
      let local = prepared.local;
      if (
        resolvedBook.id !== book.id ||
        localProgressWriteGeneration !== openLocalProgressGeneration
      ) {
        await waitForPendingLocalProgress();
        if (isOpenCancelled() || reading || conflict || deletingServer) return;
        local = await getReadingState(resolvedBook.id);
      }
      if (isOpenCancelled() || reading || conflict || deletingServer) return;
      if (options.initialCfi) {
        readingSessionSeq += 1;
        reading = {
          book: resolvedBook,
          url: file.webViewUrl,
          cfi: options.initialCfi,
          xpath: null,
          percentage: null,
          launchSource,
        };
        if (activeOpenController === controller) {
          activeOpenController = null;
          openingBookId = null;
          openingBookStartedDownloaded = false;
        }
        resolvingOpenProgress = false;
        return;
      }
      const preferFurthest = shouldPreferFurthest(pendingAutoSync, options.preferFurthest);
      const openProgress = chooseOpenProgress(
        local,
        remote,
        resolvedBook.pages,
        preferFurthest,
        localDownloadedPagesForBook(resolvedBook),
      );
      if (openProgress === 'remote' && remote) {
        if (isOpenCancelled() || reading || conflict || deletingServer) return;
        const expectedReaderSession = readingSessionSeq + 1;
        const localFallback = local
          ? buildLocalReading(resolvedBook, file.webViewUrl, local)
          : null;
        const remoteAdoption: InitialRemoteAdoption = {
          fallback: localFallback
            ? {
                cfi: localFallback.cfi,
                xpath: localFallback.xpath,
                percentage: localFallback.percentage,
              }
            : null,
          accept: async (resolvedCfi) => {
            try {
              const savedRemote = await trackLocalProgressWrite(async () => {
                if (
                  localAccessBlocked ||
                  deletingServer ||
                  !isCurrentConnection(openConnGeneration, openServerId, openCredentialRef)
                ) {
                  return null;
                }
                return resolvedCfi !== undefined
                  ? await saveRemoteProgress(resolvedBook, remote, local, resolvedCfi)
                  : await saveRemoteProgress(resolvedBook, remote, local);
              });
              if (savedRemote === null) return false;
              if (!savedRemote) {
                if (
                  !destroyed &&
                  isCurrentConnection(openConnGeneration, openServerId, openCredentialRef)
                ) {
                  message = t('library.msg.savedPositionChangedReopen');
                }
                return false;
              }
              if (
                !destroyed &&
                isCurrentConnection(openConnGeneration, openServerId, openCredentialRef)
              ) {
                const updatedBook = updateRemoteBookProgress(resolvedBook, remote);
                if (
                  readingSessionSeq === expectedReaderSession &&
                  reading?.book.id === updatedBook.id
                ) {
                  reading = {
                    ...reading,
                    book: updatedBook,
                    remoteAdoption: null,
                    suppressCloseSync: false,
                  };
                }
                void refreshSyncStatus();
                replayDeferredSync();
              }
              return true;
            } catch {
              if (
                !destroyed &&
                isCurrentConnection(openConnGeneration, openServerId, openCredentialRef)
              ) {
                message = t('library.msg.saveRemotePositionFailed');
              }
              return false;
            }
          },
          abort: () => {
            if (
              readingSessionSeq === expectedReaderSession &&
              reading?.book.id === resolvedBook.id
            ) {
              reading = { ...reading, remoteAdoption: null };
            }
            replayDeferredSync();
          },
        };
        readingSessionSeq = expectedReaderSession;
        reading = {
          ...buildRemoteReading(resolvedBook, file.webViewUrl, remote),
          remoteAdoption,
          launchSource,
        };
        return;
      }
      if (openProgress === 'local') {
        if (
          local &&
          !local.pendingSync &&
          local.serverPageNum == null &&
          remote &&
          localMatchesRemoteBaseline(resolvedBook, local, remote)
        ) {
          await bootstrapReadingBaseline(resolvedBook, remote, local).catch(() => false);
          if (isOpenCancelled() || reading || conflict || deletingServer) return;
        }
        readingSessionSeq += 1;
        reading = {
          ...buildLocalReading(resolvedBook, file.webViewUrl, local),
          launchSource,
        };
        if (activeOpenController === controller) {
          activeOpenController = null;
          openingBookId = null;
          openingBookStartedDownloaded = false;
        }
        resolvingOpenProgress = false;
        if (
          (local?.pendingSync || preferFurthest) &&
          probeSucceeded &&
          !offline &&
          !isNativeTransportUnsettled() &&
          currentOpenGeneration === openGeneration &&
          isCurrentConnection(openConnGeneration, openServerId, openCredentialRef) &&
          canAttemptKavitaRequest(reachability, { manual: false })
        ) {
          void syncProgress(false);
        }
        return;
      }
      if (openProgress === 'conflict' && local && remote) {
        const remoteChapterLabel = await resolveConflictRemoteChapterLabel(
          resolvedBook,
          file,
          remote,
        );
        if (isOpenCancelled() || reading || conflict || deletingServer) return;
        const nextOpener = handoff.ownsFocus() ? handoff.opener : activeElement();
        handedOffToConflict = true;
        openConflict(
          {
            book: resolvedBook,
            url: file.webViewUrl,
            local,
            remote,
            remoteChapterLabel,
            launchSource,
          },
          nextOpener,
        );
        return;
      }
      readingSessionSeq += 1;
      reading = {
        book: resolvedBook,
        url: file.webViewUrl,
        cfi: local?.cfi ?? null,
        xpath:
          local || hasOutdatedLocalCopy(resolvedBook)
            ? null
            : scopeKavitaXPath(remote?.bookScrollId, remote?.pageNum, resolvedBook.pages),
        percentage:
          !local && remote
            ? pageRatio(resolvedBook, remote.pageNum)
            : !local
              ? pageRatio(resolvedBook, resolvedBook.pagesRead)
              : null,
        launchSource,
      };
    } catch {
      if (
        !destroyed &&
        !openController?.signal.aborted &&
        currentOpenGeneration !== 0 &&
        currentOpenGeneration === openGeneration &&
        !localAccessBlocked &&
        isCurrentConnection(openConnGeneration, openServerId, openCredentialRef)
      ) {
        message = t('library.msg.openProgressFailed');
      }
    } finally {
      if (openController && activeOpenController === openController) {
        activeOpenController = null;
        openingBookId = null;
        openingBookStartedDownloaded = false;
      }
      if (currentOpenGeneration !== 0 && currentOpenGeneration === openGeneration) {
        resolvingOpenProgress = false;
      }
      replayDeferredSync();
      if (!delegatedHandoff) {
        const shouldRestoreFocus = hasDialogHandoff || Boolean(handoff.opener);
        const supersededByAnotherOpen =
          currentOpenGeneration !== 0 &&
          (currentOpenGeneration !== openGeneration || resolvingOpenProgress);
        if (
          !handedOffToConflict &&
          shouldRestoreFocus &&
          !supersededByAnotherOpen &&
          canRestoreLibraryOverlayFocus() &&
          handoff.ownsFocus()
        ) {
          restoreOverlayFocusAfterTick(handoff);
        } else {
          handoff.dispose();
        }
      }
    }
  }

  async function retryReaderDownload(
    expectedBook = reading?.book,
    expectedGeneration = connectionGeneration,
    expectedServerId = activeServer.id,
    expectedCredentialRef = activeServer.credentialRef,
  ): Promise<void> {
    const current = reading;
    const readerSession = readingSessionSeq;
    if (
      !current ||
      !expectedBook ||
      current.book.id !== expectedBook.id ||
      serverTransferBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef) ||
      current.book.remoteAvailable === false
    ) {
      throw new Error(t('library.msg.bookUnavailableFromKavita'));
    }
    if (offline || !(await networkAvailable({ manual: true }))) {
      throw new Error(t('library.msg.downloadOffline'));
    }
    if (
      destroyed ||
      serverTransferBlocked ||
      readingSessionSeq !== readerSession ||
      !reading ||
      reading.book.id !== current.book.id ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      return;
    }
    const downloaded = await downloadBookFile(current.book);
    if (
      destroyed ||
      serverTransferBlocked ||
      readingSessionSeq !== readerSession ||
      !reading ||
      reading.book.id !== current.book.id ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    )
      return;
    if (!downloaded) throw new Error(message || t('library.msg.couldNotDownloadBook'));
    const url = new URL(downloaded.file.webViewUrl, window.location.href);
    if (Capacitor.isNativePlatform()) url.searchParams.set('retry', String(++readerRetryCount));
    reading = { ...reading, book: downloaded.book, url: url.href };
  }

  function localDownloadedPagesForBook(book: BookRecord): number | null {
    return book.downloadPath || book.downloadStatus === 'available'
      ? (book.downloadedPages ?? null)
      : null;
  }

  function localMatchesRemoteBaseline(
    book: BookRecord,
    local: StoredReadingState,
    remote: KavitaProgress,
  ): boolean {
    const outdated = hasOutdatedLocalCopy(book);
    const rawLocalXPath = local.xpath?.trim().replace(/\/+$/, '') || null;
    const rawRemoteXPath = remote.bookScrollId?.trim().replace(/\/+$/, '') || null;
    if (!rawRemoteXPath && remote.pageNum <= 0) return false;
    if (
      local.percentage >= 1 &&
      book.pages > 0 &&
      remote.pageNum >= book.pages &&
      (!outdated || (!rawLocalXPath && !rawRemoteXPath))
    ) {
      return true;
    }

    const downloadedPages = localDownloadedPagesForBook(book);
    const derivedSpineIndex = deriveLocatorSpineIndex(local.xpath, local.cfi);
    const parsedInitialLocal = rawLocalXPath ? parseKavitaXPath(rawLocalXPath) : null;
    const localSpineIndex = derivedSpineIndex ?? parsedInitialLocal?.spineIndex;
    const localPageForScope =
      local.serverPageNum ??
      (book.pages > 0
        ? toKavitaPageNumber(
            local.percentage,
            book.pages,
            localSpineIndex,
            downloadedPages,
            !outdated && local.percentage >= 1,
          )
        : null);
    const localXPath =
      (!outdated && book.pages > 0
        ? scopeKavitaXPath(rawLocalXPath, localPageForScope, book.pages)
        : rawLocalXPath
      )
        ?.trim()
        .replace(/\/+$/, '') || null;
    const remoteXPath =
      (!outdated && book.pages > 0
        ? scopeKavitaXPath(rawRemoteXPath, remote.pageNum, book.pages)
        : rawRemoteXPath
      )
        ?.trim()
        .replace(/\/+$/, '') || null;
    if (localXPath !== remoteXPath || book.pages <= 0) return false;

    const parsedLocal = localXPath ? parseKavitaXPath(localXPath) : null;
    const pageSpineIndex = parsedLocal?.spineIndex ?? derivedSpineIndex;
    const spinePageNum =
      pageSpineIndex !== undefined
        ? toKavitaPageNumber(local.percentage, book.pages, pageSpineIndex, downloadedPages)
        : null;
    const percentPageNum = toKavitaPageNumber(
      local.percentage,
      book.pages,
      undefined,
      downloadedPages,
    );
    const legacySpinePageNum =
      pageSpineIndex !== undefined && book.pages > 1
        ? Math.min(Math.max(0, book.pages - 1), pageSpineIndex + 1)
        : null;
    return (
      spinePageNum === remote.pageNum ||
      legacySpinePageNum === remote.pageNum ||
      percentPageNum === remote.pageNum
    );
  }

  function hasOutdatedLocalCopy(book: BookRecord): boolean {
    const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
    if (!hasDownload) return false;
    if (book.downloadOutdated) return true;
    const sizeMismatch =
      book.remoteFileSize != null &&
      book.remoteFileSize > 0 &&
      book.downloadedBytes != null &&
      book.downloadedBytes > 0 &&
      book.remoteFileSize !== book.downloadedBytes;
    const pagesMismatch =
      book.downloadedPages != null &&
      book.downloadedPages > 0 &&
      book.pages > 0 &&
      book.downloadedPages !== book.pages;
    return sizeMismatch || pagesMismatch;
  }

  function pageRatio(book: BookRecord, page: number): number | null {
    if (!book.pages || page <= 0) return null;
    return Math.max(0, Math.min(0.999, page / book.pages));
  }

  function formatConflictLocalPosition(book: BookRecord, local: StoredReadingState): string {
    const percent = Math.round(Math.max(0, Math.min(1, local.percentage)) * 100);
    const chapter = local.chapterLabel?.trim() || '';
    if (chapter) {
      return t('conflict.percentWithChapter', { percent, chapter });
    }
    const parsed = local.xpath ? parseKavitaXPath(local.xpath) : null;
    if (parsed) {
      const rawSection = Math.max(1, parsed.spineIndex + 1);
      if (book.pages > 0) {
        return t('conflict.percentSectionOf', {
          percent,
          section: Math.min(book.pages, rawSection),
          total: book.pages,
        });
      }
      return t('conflict.percentSection', { percent, section: rawSection });
    }
    return t('conflict.percentOnly', { percent });
  }

  function resolveConflictRemoteSpineIndex(
    book: BookRecord,
    remote: KavitaProgress,
  ): number | null {
    if (hasOutdatedLocalCopy(book)) return null;
    const scopedRemoteXPath =
      book.pages > 0
        ? scopeKavitaXPath(remote.bookScrollId, remote.pageNum, book.pages)
        : (remote.bookScrollId ?? null);
    const parsed = scopedRemoteXPath ? parseKavitaXPath(scopedRemoteXPath) : null;
    if (parsed) {
      return Math.max(0, parsed.spineIndex);
    }
    if (!Number.isFinite(remote.pageNum) || remote.pageNum < 0) return null;
    return Math.trunc(remote.pageNum);
  }

  async function resolveConflictRemoteChapterLabel(
    book: BookRecord,
    file: DownloadedBookFile,
    remote: KavitaProgress,
  ): Promise<string | null> {
    const spineIndex = resolveConflictRemoteSpineIndex(book, remote);
    if (spineIndex === null) {
      return null;
    }
    try {
      const { resolveDownloadedEpubChapterLabel } = await import('../downloads/epub-toc');
      return await resolveDownloadedEpubChapterLabel(file, spineIndex);
    } catch {
      return null;
    }
  }

  function formatConflictRemotePosition(
    book: BookRecord,
    remote: KavitaProgress,
    remoteChapterLabel?: string | null,
  ): string {
    const chapter = remoteChapterLabel?.trim() || '';
    const scopedRemoteXPath =
      !hasOutdatedLocalCopy(book) && book.pages > 0
        ? scopeKavitaXPath(remote.bookScrollId, remote.pageNum, book.pages)
        : (remote.bookScrollId ?? null);
    const parsed = scopedRemoteXPath ? parseKavitaXPath(scopedRemoteXPath) : null;
    const rawSection = parsed
      ? Math.max(1, parsed.spineIndex + 1)
      : Math.max(1, Math.trunc(remote.pageNum) + 1);
    if (book.pages > 0) {
      const ratio = pageRatio(book, remote.pageNum) ?? 0;
      const percent = Math.round(ratio * 100);
      if (chapter) {
        return t('conflict.percentWithChapter', { percent, chapter });
      }
      const section = Math.min(book.pages, rawSection);
      return t('conflict.percentSectionOf', {
        percent,
        section,
        total: book.pages,
      });
    }
    if (chapter) return chapter;
    return t('conflict.section', { section: rawSection });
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
      xpath: hasOutdatedLocalCopy(book)
        ? null
        : scopeKavitaXPath(remote.bookScrollId, remote.pageNum, book.pages),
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
      xpath: hasOutdatedLocalCopy(book)
        ? (local?.xpath ?? null)
        : scopeKavitaXPath(local?.xpath, local?.serverPageNum, book.pages),
      percentage: local?.percentage ?? null,
    };
  }

  async function relocated(
    book: BookRecord,
    location: ReaderLocation,
    expectedGeneration = connectionGeneration,
    expectedServerId = activeServer.id,
    expectedCredentialRef = activeServer.credentialRef,
    expectedReaderGeneration = openGeneration,
  ): Promise<void> {
    if (
      deletingServer ||
      localAccessBlocked ||
      cleanupInProgress ||
      book.serverId !== expectedServerId ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      return;
    }
    const activeBook =
      books.find((item) => item.id === book.id) ??
      (reading?.book.id === book.id ? reading.book : undefined) ??
      book;
    if (activeBook.serverId !== expectedServerId) return;
    const saved = await trackLocalProgressWrite(async () => {
      if (
        deletingServer ||
        localAccessBlocked ||
        cleanupInProgress ||
        !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef) ||
        activeBook.serverId !== activeServer.id
      ) {
        return false;
      }
      const completed = Boolean(location.atLinearEnd);
      await saveLocalProgress(
        activeBook,
        location.cfi,
        location.xpath,
        location.percentage,
        location.spineIndex,
        location.chapterLabel,
        completed,
      );
      return true;
    });
    localProgressWriteGeneration += 1;
    if (
      !saved ||
      destroyed ||
      deletingServer ||
      localAccessBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      return;
    }
    void refreshSyncStatus();
    const pagesRead = toKavitaPageNumber(
      location.percentage,
      activeBook.pages,
      location.spineIndex,
      activeBook.downloadPath ? activeBook.downloadedPages : null,
      Boolean(location.atLinearEnd),
    );
    const lastReadAt = new Date().toISOString();
    const localPercentage = location.percentage;
    const hasActiveLocator =
      location.percentage < 1 && Boolean(location.cfi.trim() || location.xpath?.trim());
    replaceBookById(activeBook.id, (savedBook) => ({
      ...savedBook,
      pagesRead,
      lastReadAt,
      hasLocalData: true,
      localPercentage,
      hasActiveLocator,
    }));
    if (reading?.book.id === activeBook.id && expectedReaderGeneration === openGeneration) {
      reading = {
        ...reading,
        book: {
          ...reading.book,
          pagesRead,
          lastReadAt,
          hasLocalData: true,
          localPercentage,
          hasActiveLocator,
        },
      };
    }
    if (destroyed) return;
    const chapterChanged =
      lastPersistedSpine?.readerGeneration === expectedReaderGeneration &&
      lastPersistedSpine.bookId === activeBook.id &&
      lastPersistedSpine.spineIndex !== location.spineIndex;
    lastPersistedSpine = {
      readerGeneration: expectedReaderGeneration,
      bookId: activeBook.id,
      spineIndex: location.spineIndex,
    };
    clearProgressSyncTimer();
    if (offline || serverTransferBlocked) return;

    const flushRelocatedProgress = () => {
      void waitForPendingLocalProgress()
        .then(() => {
          if (
            destroyed ||
            serverTransferBlocked ||
            offline ||
            isNativeTransportUnsettled() ||
            !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
          ) {
            return;
          }
          void syncProgress(false);
        })
        .catch(() => {
          if (!destroyed) message = t('library.msg.storageError');
        });
    };
    if (chapterChanged) {
      flushRelocatedProgress();
      return;
    }
    syncTimer = window.setTimeout(() => {
      syncTimer = null;
      flushRelocatedProgress();
    }, 2_500);
  }

  async function drainRelocated(): Promise<void> {
    try {
      const failedThisDrain: Record<string, QueuedRelocation> = {};
      while (true) {
        const next = Object.entries(pendingRelocations).find(
          ([bookId, queued]) => failedThisDrain[bookId] !== queued,
        );
        if (!next) break;
        const [bookId, queued] = next;
        try {
          await relocated(
            queued.book,
            queued.location,
            queued.expectedGeneration,
            queued.expectedServerId,
            queued.expectedCredentialRef,
            queued.expectedReaderGeneration,
          );
          if (pendingRelocations[bookId] === queued) {
            delete pendingRelocations[bookId];
          }
          delete failedRelocationErrors[bookId];
          if (Object.keys(failedRelocationErrors).length === 0) {
            localProgressWriteErrorMessage = '';
            if (message === t('library.msg.storageError')) message = '';
          }
        } catch (error) {
          if (pendingRelocations[bookId] !== queued) continue;
          if (
            isCurrentConnection(
              queued.expectedGeneration,
              queued.expectedServerId,
              queued.expectedCredentialRef,
            )
          ) {
            failedRelocationErrors[bookId] = error;
            localProgressWriteErrorMessage = t('library.msg.storageError');
            failedThisDrain[bookId] = queued;
          } else {
            delete pendingRelocations[bookId];
            delete failedRelocationErrors[bookId];
          }
        }
      }
    } finally {
      drainingRelocated = false;
      relocatedWork = null;
    }
  }

  function enqueueRelocated(
    book: BookRecord,
    location: ReaderLocation,
    expectedGeneration: number,
    expectedServerId: string,
    expectedCredentialRef: string,
    expectedReaderGeneration: number,
  ): void {
    if (
      localAccessBlocked ||
      (reading
        ? expectedReaderGeneration !== openGeneration
        : expectedReaderGeneration !== closingReaderGeneration) ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      return;
    }
    if (reading?.book.id === book.id && reading.suppressCloseSync) {
      reading = { ...reading, suppressCloseSync: false };
    }
    localProgressWriteGeneration += 1;
    pendingRelocations[book.id] = {
      book,
      location,
      expectedGeneration,
      expectedServerId,
      expectedCredentialRef,
      expectedReaderGeneration,
    };
    delete failedRelocationErrors[book.id];
    if (relocatedWork || drainingRelocated) return;
    drainingRelocated = true;
    relocatedWork = drainRelocated();
  }

  function hasPendingLocalProgress(): boolean {
    return (
      pendingReaderClose !== null ||
      relocatedWork !== null ||
      Object.keys(pendingRelocations).length > 0 ||
      activeLocalProgressWrites > 0
    );
  }

  async function flushLocalProgressWrites(): Promise<void> {
    const startDrain = (): void => {
      if (relocatedWork !== null || Object.keys(pendingRelocations).length === 0) return;
      for (const bookId of Object.keys(pendingRelocations)) {
        delete failedRelocationErrors[bookId];
      }
      drainingRelocated = true;
      relocatedWork = drainRelocated();
    };
    const waitForDrain = async (): Promise<void> => {
      while (relocatedWork !== null || activeLocalProgressWrites > 0) {
        const pendingRelocated = relocatedWork;
        const pendingWrite = localProgressWriteWork;
        await Promise.all([pendingRelocated, pendingWrite]);
        if (relocatedWork === pendingRelocated && localProgressWriteWork === pendingWrite) {
          break;
        }
      }
    };

    startDrain();
    await waitForDrain();
    if (Object.keys(pendingRelocations).length > 0) {
      startDrain();
      await waitForDrain();
    }
    const failedBook = Object.keys(pendingRelocations).find((bookId) =>
      Object.prototype.hasOwnProperty.call(failedRelocationErrors, bookId),
    );
    if (failedBook !== undefined) {
      throw new Error(t('library.msg.storageError'), {
        cause: failedRelocationErrors[failedBook],
      });
    }
  }

  async function waitForPendingLocalProgress(): Promise<void> {
    while (pendingReaderClose) {
      await pendingReaderClose;
    }
    await flushLocalProgressWrites();
  }

  async function syncLatestForReader(
    book: BookRecord,
    manual: boolean,
    expectedGeneration = connectionGeneration,
    expectedServerId = activeServer.id,
    expectedCredentialRef = activeServer.credentialRef,
  ): Promise<{
    xpath: string | null;
    percentage: number | null;
    accept?: (resolvedCfi?: string) => Promise<void>;
    stay?: () => Promise<void>;
    forceConfirm?: boolean;
  } | null> {
    const expectedReaderSession = readingSessionSeq;
    flushReaderBeforeSync?.();
    if (book.syncProgress === false) return null;
    if (!manual && !pendingAutoSync) return null;
    if (!manual && activeResumeProbe) {
      await activeResumeProbe;
    }
    if (destroyed || (!manual && readingSessionSeq !== expectedReaderSession)) {
      if (manual && destroyed) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      return null;
    }
    const targetBook =
      readingSessionSeq === expectedReaderSession &&
      reading &&
      reading.book.serverId === expectedServerId
        ? reading.book
        : book;
    if (targetBook.syncProgress === false) return null;
    if (!manual && !pendingAutoSync) return null;
    if (targetBook.remoteAvailable === false || targetBook.serverId !== expectedServerId) {
      if (manual) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      return null;
    }
    if (
      serverTransferBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      if (manual) throw new Error(t('library.msg.progressWaitingToUpload'));
      return null;
    }
    if (!manual && !(await networkAvailable({ manual: false }))) {
      return null;
    }
    if (!manual && initialRefreshPending && syncWork) {
      await syncWork;
      if (
        destroyed ||
        readingSessionSeq !== expectedReaderSession ||
        serverTransferBlocked ||
        !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef) ||
        !(await networkAvailable({ manual: false }))
      ) {
        return null;
      }
    }
    flushReaderBeforeSync?.();
    await waitForPendingLocalProgress();
    if (
      serverTransferBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      if (manual) throw new Error(t('library.msg.progressWaitingToUpload'));
      return null;
    }
    const readerSyncGeneration = disconnectRevision;
    if (manual) {
      const syncOutcome = await runSharedProgressSync({
        manual: true,
        showFeedback: false,
      });
      if (!isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)) {
        throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      }
      if (syncOutcome.status === 'failed') {
        throw new Error(t('library.msg.progressWaitingToUpload'), {
          cause: syncOutcome.error,
        });
      }
      if (syncOutcome.status === 'unavailable' || (syncOutcome.status === 'skipped' && destroyed)) {
        throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      }
      if (syncOutcome.status === 'skipped' && serverTransferBlocked) {
        throw new Error(t('library.msg.progressWaitingToUpload'));
      }
      if (syncOutcome.status === 'abortedByDisconnect') {
        if (reachability.offline) {
          throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
        }
        throw new Error(t('library.msg.progressWaitingToUpload'));
      }
    }
    await waitForPendingLocalProgress();
    if (
      serverTransferBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      if (manual) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      return null;
    }
    const local = await getReadingState(targetBook.id);
    if (
      serverTransferBlocked ||
      !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
    ) {
      if (manual) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
      return null;
    }
    let heldConflictForBook = false;
    if (local?.pendingSync) {
      if (manual) {
        const currentStatus = await getSyncStatus(expectedServerId).catch(() => null);
        if (
          serverTransferBlocked ||
          !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
        ) {
          throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
        }
        const normalizedStatus = currentStatus ? normalizeSyncStatus(currentStatus) : null;
        if (normalizedStatus) {
          syncStatus = normalizedStatus;
        }
        heldConflictForBook = Boolean(
          (normalizedStatus ?? syncStatus).conflicts.some(
            (entry) => entry.bookId === targetBook.id,
          ),
        );
      }
      if (!heldConflictForBook) {
        if (manual) {
          throw new Error(
            t(
              offline
                ? 'library.msg.kavitaUnavailableSavedHere'
                : 'library.msg.newerPositionSavedHere',
            ),
          );
        }
        return null;
      }
    }
    const readerClientGuard = createTransportGenerationGuard({ manual });
    const readerClient = new KavitaClient(
      activeServer.baseUrl,
      activeApiKey,
      async (signal) =>
        !serverTransferBlocked &&
        isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef) &&
        (await readerClientGuard(signal)),
    );
    let remote: KavitaProgress;
    const readerSyncController = new AbortController();
    readerSyncControllers.push(readerSyncController);
    try {
      remote = await readerClient.getProgress(targetBook.chapterId, readerSyncController.signal);
      if (readerSyncController.signal.aborted) {
        if (manual && reachability.offline) {
          throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
        }
        return null;
      }
      if (!isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)) {
        if (manual) throw new Error(t('library.msg.kavitaUnavailableSavedHere'));
        return null;
      }
      if (!readerSyncController.signal.aborted && disconnectRevision === readerSyncGeneration) {
        markKavitaReachable();
      }
    } catch (cause) {
      if (
        !readerSyncController.signal.aborted &&
        disconnectRevision === readerSyncGeneration &&
        isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef) &&
        isKavitaNetworkFailure(cause)
      ) {
        markKavitaUnreachable();
      }
      if (readerSyncController.signal.aborted) {
        if (manual && reachability.offline) {
          throw new Error(t('library.msg.kavitaUnavailableSavedHere'), { cause });
        }
        return null;
      }
      if (cause instanceof KavitaError) {
        if (
          cause.transportDenied &&
          (reachability.offline ||
            serverTransferBlocked ||
            !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef))
        ) {
          throw new Error(t('library.msg.kavitaUnavailableSavedHere'), { cause });
        }
        throw new Error(formatKavitaError(cause), { cause });
      }
      if (cause instanceof ServerUrlError) {
        throw new Error(t(serverUrlErrorMessageKey(cause)), { cause });
      }
      throw new Error(t('kavita.error.network'), { cause });
    } finally {
      readerSyncControllers = readerSyncControllers.filter(
        (controller) => controller !== readerSyncController,
      );
    }
    if (
      !manual &&
      chooseOpenProgress(
        local,
        remote,
        targetBook.pages,
        true,
        localDownloadedPagesForBook(targetBook),
      ) !== 'remote'
    ) {
      if (
        local &&
        !local.pendingSync &&
        local.serverPageNum == null &&
        localMatchesRemoteBaseline(targetBook, local, remote)
      ) {
        await bootstrapReadingBaseline(targetBook, remote, local).catch(() => false);
      }
      return null;
    }
    return {
      xpath: hasOutdatedLocalCopy(targetBook)
        ? null
        : scopeKavitaXPath(remote.bookScrollId, remote.pageNum, targetBook.pages),
      percentage: pageRatio(targetBook, remote.pageNum),
      ...(heldConflictForBook ? { forceConfirm: true } : {}),
      ...(heldConflictForBook && local
        ? {
            stay: async () => {
              await waitForPendingLocalProgress();
              await syncWork;
              const acknowledged = await trackLocalProgressWrite(async () => {
                if (
                  localAccessBlocked ||
                  !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
                ) {
                  return false;
                }
                return await acknowledgeConflictBaseline(targetBook, remote, local);
              });
              if (!acknowledged) throw new Error(t('library.msg.savedPositionChangedResync'));
              if (
                isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
              ) {
                await refreshSyncStatus();
                void syncProgress(false);
              }
            },
          }
        : {}),
      accept: async (resolvedCfi) => {
        acceptingRemoteProgress = true;
        try {
          await waitForPendingLocalProgress();
          // An upload cannot race with deletion of the exact revision it is sending.
          await syncWork;
          const accepted = await trackLocalProgressWrite(async () => {
            if (
              localAccessBlocked ||
              !isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)
            ) {
              return false;
            }
            if (heldConflictForBook && local && local.syncRevision != null) {
              return resolvedCfi !== undefined
                ? await acceptRemoteProgress(
                    targetBook,
                    remote,
                    local.syncRevision,
                    local.localUpdatedAt,
                    resolvedCfi,
                  )
                : await acceptRemoteProgress(
                    targetBook,
                    remote,
                    local.syncRevision,
                    local.localUpdatedAt,
                  );
            }
            return await saveRemoteProgress(targetBook, remote, local, resolvedCfi);
          });
          if (!accepted) throw new Error(t('library.msg.savedPositionChangedResync'));
          if (isCurrentConnection(expectedGeneration, expectedServerId, expectedCredentialRef)) {
            const updatedBook = updateRemoteBookProgress(targetBook, remote);
            if (
              readingSessionSeq === expectedReaderSession &&
              reading?.book.id === updatedBook.id
            ) {
              reading = { ...reading, book: updatedBook };
            }
            void refreshSyncStatus();
          }
        } finally {
          acceptingRemoteProgress = false;
          replayDeferredSync();
        }
      },
    };
  }

  function replaceBookById(
    bookId: string,
    update: (savedBook: BookRecord) => BookRecord,
  ): BookRecord | null {
    if (!bookId) return null;
    const index = books.findIndex((item) => item.id === bookId);
    const savedBook = books[index];
    if (!savedBook) return null;
    const updatedBook = update(savedBook);
    const updatedBooks = books.slice();
    updatedBooks[index] = updatedBook;
    books = updatedBooks;
    if (bookShelfStructureChanged(savedBook, updatedBook)) {
      structuralBooks = updatedBooks;
      patchedBooksById = null;
      sortCatalogVersion += 1;
    } else if (bookSortKeysChanged(savedBook, updatedBook)) {
      patchedBooksById = null;
      sortCatalogVersion += 1;
    } else {
      const nextPatched: Record<string, BookRecord> = Object.assign(
        Object.create(null) as Record<string, BookRecord>,
        patchedBooksById,
      );
      nextPatched[updatedBook.id] = updatedBook;
      patchedBooksById = nextPatched;
    }
    return updatedBook;
  }

  function updateRemoteBookProgress(book: BookRecord, remote: KavitaProgress): BookRecord {
    const hasRemoteProgress = remote.pageNum > 0 || Boolean(remote.bookScrollId);
    const pagesRead = Math.max(0, Math.min(book.pages, remote.pageNum));
    const lastReadAt =
      normalizeKavitaUtcTimestamp(remote.lastModifiedUtc) ??
      (hasRemoteProgress ? new Date().toISOString() : null);
    const hasRemoteLocator = Boolean(remote.bookScrollId?.trim()) && !hasOutdatedLocalCopy(book);
    const remoteCompleted =
      book.pages > 1
        ? pagesRead >= book.pages
        : book.pages === 1 && pagesRead >= 1 && !remote.bookScrollId?.trim();
    const hasActiveLocator = !remoteCompleted && hasRemoteLocator;
    const localPercentage: number | null =
      book.pages > 0
        ? remoteCompleted
          ? 0.999
          : book.pages === 1 && hasRemoteLocator
            ? null
            : Math.min(0.999, pagesRead / book.pages)
        : 0;
    return (
      replaceBookById(book.id, (savedBook) => ({
        ...savedBook,
        pagesRead,
        lastReadAt,
        localPercentage,
        hasActiveLocator,
      })) ?? {
        ...book,
        pagesRead,
        lastReadAt,
        localPercentage,
        hasActiveLocator,
      }
    );
  }

  function requestMarkDone(book: BookRecord): void {
    if (libraryConfirmBusy || actionMenuBusy || localAccessBlocked) return;
    actionMenuError = '';
    libraryConfirm = {
      id: ++libraryConfirmSequence,
      kind: 'mark-done',
      book,
      opener: activeElement(),
      menuSessionId: actionMenuSequence,
    };
  }

  async function confirmMarkDone(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'mark-done' }>,
  ): Promise<boolean> {
    if (markingDone || removingBook) return false;
    const activeConfirm =
      libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'mark-done'
        ? libraryConfirm
        : initiatingConfirm;
    const targetBook = activeConfirm.book;
    const doneGeneration = connectionGeneration;
    const doneServerId = activeServer.id;
    const doneCredentialRef = activeServer.credentialRef;
    if (
      localAccessBlocked ||
      targetBook.serverId !== doneServerId ||
      !isCurrentConnection(doneGeneration, doneServerId, doneCredentialRef)
    ) {
      return false;
    }
    if (libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.error) {
      libraryConfirm = { ...libraryConfirm, error: undefined };
    }
    markingDone = true;
    try {
      if (openingBookId === targetBook.id && !downloadActive) {
        cancelActiveOpen();
      }
      await waitForPendingLocalProgress();
      localProgressWriteGeneration += 1;
      const completed = await trackLocalProgressWrite(async () => {
        if (
          localAccessBlocked ||
          !isCurrentConnection(doneGeneration, doneServerId, doneCredentialRef)
        ) {
          return false;
        }
        await markBookCompleted(targetBook);
        return true;
      });
      if (
        !completed ||
        destroyed ||
        localAccessBlocked ||
        !isCurrentConnection(doneGeneration, doneServerId, doneCredentialRef)
      ) {
        return false;
      }
      await setPreference(returnStackPreferenceKey(targetBook.id), '[]');
      if (
        destroyed ||
        localAccessBlocked ||
        !isCurrentConnection(doneGeneration, doneServerId, doneCredentialRef)
      ) {
        return false;
      }
      void refreshSyncStatus();
      const lastReadAt = new Date().toISOString();
      replaceBookById(targetBook.id, (savedBook) => ({
        ...savedBook,
        pagesRead: targetBook.pages,
        lastReadAt,
        localPercentage: 1,
        hasActiveLocator: false,
      }));
      void syncProgress(false);
      message = t('library.msg.markedAsRead', { title: targetBook.title });
      if (libraryConfirm?.id === initiatingConfirm.id) {
        libraryConfirm = null;
      }
      if (
        actionMenuBook &&
        actionMenuSequence === initiatingConfirm.menuSessionId &&
        libraryConfirm === null
      ) {
        closeMenu(true);
      }
      return true;
    } finally {
      markingDone = false;
    }
  }

  async function syncFurthest(book: BookRecord): Promise<void> {
    if (book.syncProgress === false) return;
    if (actionMenuBusy) return;
    const handoff = dismissMenuForHandoff();
    await open(book, { preferFurthest: true, handoff });
  }

  async function toggleWantToReadFromMenu(book: BookRecord): Promise<void> {
    if (
      actionMenuBusy ||
      offline ||
      serverTransferBlocked ||
      localAccessBlocked ||
      book.remoteAvailable === false
    ) {
      return;
    }
    const initiatingGeneration = connectionGeneration;
    const targetServerId = activeServer.id;
    const targetCredentialRef = activeServer.credentialRef;
    if (book.serverId !== targetServerId) return;
    const trigger = activeElement();
    const initiatingMenuId = actionMenuSequence;
    const nextInWantToRead = !wantToReadSeriesIds.has(book.seriesId);
    const isMultiBookSeries = (shelfCatalog.bookCountBySeriesId.get(book.seriesId) ?? 0) > 1;
    const seriesLabel = book.series?.trim() || book.title;
    actionMenuError = '';
    updatingWantToRead = true;
    wantToReadPendingAction = nextInWantToRead ? 'add' : 'remove';

    const restoreTriggerFocus = async (): Promise<void> => {
      await tick();
      if (
        trigger?.isConnected &&
        !(trigger instanceof HTMLButtonElement && trigger.disabled) &&
        !libraryConfirm
      ) {
        trigger.focus();
      }
    };

    try {
      const wtrClient = new KavitaClient(activeServer.baseUrl, activeApiKey, ensureClientTransport);
      if (nextInWantToRead) {
        await wtrClient.addSeriesToWantToRead(book.seriesId, mountDestroyController.signal);
      } else {
        await wtrClient.removeSeriesFromWantToRead(book.seriesId, mountDestroyController.signal);
      }
    } catch (cause) {
      if (
        destroyed ||
        localAccessBlocked ||
        !isCurrentConnection(initiatingGeneration, targetServerId, targetCredentialRef)
      ) {
        return;
      }
      if (actionMenuBook && actionMenuSequence === initiatingMenuId) {
        actionMenuError = formatConnectionUpdateError(
          cause,
          'bookActions.wantToReadOffline',
          'bookActions.wantToReadFailed',
        );
        await restoreTriggerFocus();
      }
      return;
    } finally {
      updatingWantToRead = false;
      wantToReadPendingAction = null;
    }

    if (
      destroyed ||
      localAccessBlocked ||
      !isCurrentConnection(initiatingGeneration, targetServerId, targetCredentialRef)
    ) {
      return;
    }

    let savedSnapshot: ServerShelvesSnapshot;
    try {
      const baseline =
        shelvesSnapshotSynced && activeServer.id === targetServerId
          ? shelvesSnapshot
          : await getServerShelves(targetServerId).catch(() => null);
      if (
        destroyed ||
        localAccessBlocked ||
        !isCurrentConnection(initiatingGeneration, targetServerId, targetCredentialRef)
      ) {
        return;
      }
      const saved = await updateWantToReadSeries(
        targetServerId,
        book.seriesId,
        nextInWantToRead,
        baseline,
      );
      savedSnapshot = saved.snapshot;
    } catch {
      if (
        destroyed ||
        localAccessBlocked ||
        !isCurrentConnection(initiatingGeneration, targetServerId, targetCredentialRef)
      ) {
        return;
      }
      if (actionMenuBook && actionMenuSequence === initiatingMenuId) {
        actionMenuError = t('library.msg.storageError');
        await restoreTriggerFocus();
      }
      return;
    }

    if (
      destroyed ||
      localAccessBlocked ||
      !isCurrentConnection(initiatingGeneration, targetServerId, targetCredentialRef)
    ) {
      return;
    }

    shelvesSnapshot = savedSnapshot;
    shelvesLoaded = true;
    shelvesSnapshotSynced = true;

    if (
      !nextInWantToRead &&
      activeShelf === 'want-to-read' &&
      deriveShelfCatalog(savedSnapshot, displayableBooks).wantToReadBookCount === 0
    ) {
      activeShelf = 'all';
      void setPreference('libraryShelf', 'all');
      resetResultsScroll();
    }

    const statusTarget = isMultiBookSeries ? seriesLabel : book.title;
    message = nextInWantToRead
      ? t('library.msg.addedToWantToRead', { title: statusTarget })
      : t('library.msg.removedFromWantToRead', { title: statusTarget });

    if (
      actionMenuBook?.id === book.id &&
      actionMenuSequence === initiatingMenuId &&
      libraryConfirm === null
    ) {
      closeMenu(true);
    }
  }

  async function closeReader(): Promise<void> {
    if (!reading) return;
    abortReaderSyncControllers();
    const closingSession = readingSessionSeq;
    const readerOpenGen = openGeneration;
    const closingConnectionGen = connectionGeneration;
    const closingServerId = activeServer.id;
    const closingCredentialRef = activeServer.credentialRef;
    const closingBook = reading.book;
    const closingFromContinueBanner = reading.launchSource === 'continue-banner';
    const skipCloseSync =
      !readerModuleReady || Boolean(reading.remoteAdoption || reading.suppressCloseSync);
    const previousClose = pendingReaderClose;
    const closeWork = (async (): Promise<string | null> => {
      if (previousClose) await previousClose;
      if (!reading || readingSessionSeq !== closingSession) return null;
      flushReaderBeforeSync?.();
      while (
        relocatedWork !== null ||
        Object.keys(pendingRelocations).length > 0 ||
        activeLocalProgressWrites > 0
      ) {
        try {
          await flushLocalProgressWrites();
        } catch {
          message = t('library.msg.storageError');
          return null;
        }
        if (!reading || readingSessionSeq !== closingSession) return null;
      }
      const currentBookId = reading.book.id;
      closingReaderGeneration = readerOpenGen;
      readingSessionSeq += 1;
      try {
        reading = null;
        await tick();
      } finally {
        if (closingReaderGeneration === readerOpenGen) {
          closingReaderGeneration = null;
        }
      }
      try {
        await flushLocalProgressWrites();
      } catch {
        message = t('library.msg.storageError');
      }
      clearProgressSyncTimer();
      return currentBookId;
    })();
    const trackedClose = closeWork
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (pendingReaderClose === trackedClose) {
          pendingReaderClose = null;
        }
      });
    pendingReaderClose = trackedClose;
    const bookId = await closeWork;
    if (!skipCloseSync) {
      replayDeferredSync();
    }
    invalidateHighlightsCache();
    if (!destroyed && !localAccessBlocked) {
      if (activeShelf === 'highlights') {
        void ensureHighlightsLoaded(true);
      } else {
        void refreshSavedHighlightCount();
      }
    }
    if (
      bookId &&
      !skipCloseSync &&
      !destroyed &&
      !deletingServer &&
      !localAccessBlocked &&
      !offline &&
      !isNativeTransportUnsettled() &&
      readerOpenGen === openGeneration &&
      !resolvingOpenProgress &&
      !conflict &&
      closingBook.syncProgress !== false &&
      closingBook.remoteAvailable !== false &&
      isCurrentConnection(closingConnectionGen, closingServerId, closingCredentialRef) &&
      canAttemptKavitaRequest(reachability, { manual: false })
    ) {
      void syncProgress(false);
    }
    if (!bookId || reading || resolvingOpenProgress || !libraryMain) return;

    if (closingFromContinueBanner) {
      const continueControl =
        libraryMain.querySelector<HTMLElement>('[data-continue-reading]:not(:disabled)') ??
        libraryMain.querySelector<HTMLElement>('[data-continue-book-actions]');
      if (continueControl) {
        continueControl.focus({ preventScroll: true });
        return;
      }
    }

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

  type FocusHandoff = {
    opener: HTMLElement | null;
    ownsFocus: () => boolean;
    dispose: () => void;
  };
  const activeFocusHandoffs: Array<() => void> = [];

  function canRestoreLibraryOverlayFocus(): boolean {
    return (
      !destroyed && !reading && !actionMenuBook && !conflict && !settingsVisible && !libraryConfirm
    );
  }

  function libraryResultsFallback(): HTMLElement | null {
    return libraryMain?.querySelector<HTMLElement>('#library-results') ?? null;
  }

  function beginFocusHandoff(
    opener: HTMLElement | null,
    ...closingContainers: Array<HTMLElement | null>
  ): FocusHandoff {
    let movedAway = false;
    const isOwnedTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return true;
      if (target === document.body || target === document.documentElement || !target.isConnected) {
        return true;
      }
      if (target === opener || target.matches('[data-view-focus]')) return true;
      if (closingContainers.some((container) => container?.contains(target))) return true;
      return false;
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isOwnedTarget(event.target)) {
        movedAway = true;
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('focusin', onFocusIn, true);
    }
    const dispose = () => {
      const index = activeFocusHandoffs.indexOf(dispose);
      if (index >= 0) activeFocusHandoffs.splice(index, 1);
      if (typeof document !== 'undefined') {
        document.removeEventListener('focusin', onFocusIn, true);
      }
    };
    activeFocusHandoffs.push(dispose);
    return {
      opener,
      ownsFocus: () => !movedAway && isOwnedTarget(activeElement()),
      dispose,
    };
  }

  function restoreOverlayFocusAfterTick(
    handoff: FocusHandoff,
    fallbackBookId: string | null = null,
  ): void {
    void tick().then(() => {
      try {
        if (!canRestoreLibraryOverlayFocus() || !handoff.ownsFocus()) return;
        restoreFocus(handoff.opener);
        if (
          libraryMain &&
          (!libraryMain.contains(document.activeElement) ||
            document.activeElement?.matches('[data-view-focus]'))
        ) {
          const fallbackCardActions = fallbackBookId
            ? libraryMain.querySelector<HTMLButtonElement>(
                `article[data-book-id="${CSS.escape(fallbackBookId)}"] [data-book-actions]`,
              )
            : null;
          if (fallbackCardActions) {
            fallbackCardActions.focus({ preventScroll: true });
          } else {
            libraryResultsFallback()?.focus();
          }
        }
      } finally {
        handoff.dispose();
      }
    });
  }

  function setCachedBookSynopsis(key: string, synopsis: string): void {
    if (cachedBookSynopses.has(key)) {
      cachedBookSynopses.delete(key);
    } else if (cachedBookSynopses.size >= SYNOPSIS_CACHE_LIMIT) {
      const oldestKey = cachedBookSynopses.keys().next().value;
      if (oldestKey !== undefined) cachedBookSynopses.delete(oldestKey);
    }
    cachedBookSynopses.set(key, synopsis);
  }

  function collectSeriesDetailChapters(detail: KavitaSeriesDetail): KavitaChapter[] {
    const seen = new SvelteSet<number>();
    const collected: KavitaChapter[] = [];
    const appendChapters = (chapters: readonly KavitaChapter[] | undefined) => {
      if (!chapters) return;
      for (const chapter of chapters) {
        if (seen.has(chapter.id)) continue;
        seen.add(chapter.id);
        collected.push(chapter);
      }
    };
    appendChapters(detail.chapters);
    appendChapters(detail.specials);
    appendChapters(detail.storylineChapters);
    for (const volume of detail.volumes ?? []) {
      appendChapters(volume.chapters);
    }
    return collected;
  }

  function openMenu(book: BookRecord): void {
    actionMenuSynopsisController?.abort();
    actionMenuSynopsisController = null;
    const sequence = ++actionMenuSequence;
    pendingMenuCloseFilterFocus = null;
    actionMenuError = '';
    actionMenuSynopsis = '';
    actionMenuSynopsisExpanded = false;
    actionMenuSynopsisOverflows = false;
    actionMenuOpener = activeElement();
    actionMenuBook = book;
    focusModal(() => actionMenuDialog);
    void getBookById(book.id)
      .then(async (saved) => {
        if (destroyed || actionMenuSequence !== sequence || actionMenuBook?.id !== book.id) return;
        const savedSynopsis = sanitizeSynopsisToPlainText(saved?.descriptionHtml);
        if (savedSynopsis) {
          actionMenuSynopsis = savedSynopsis;
          return;
        }
        const cacheKey = `${book.serverId}:${book.seriesId}:${book.chapterId}`;
        const cached = cachedBookSynopses.get(cacheKey);
        if (cached !== undefined) {
          actionMenuSynopsis = cached;
          return;
        }
        if (
          Capacitor.isNativePlatform() ||
          book.remoteAvailable === false ||
          offline ||
          localAccessBlocked ||
          pendingServerIdentityVerification ||
          book.serverId !== activeServer.id ||
          !activeApiKey.trim() ||
          !canAttemptKavitaRequest(reachability)
        ) {
          return;
        }
        const controller = new AbortController();
        actionMenuSynopsisController = controller;
        try {
          const detail = await client.getSeriesDetail(book.seriesId, controller.signal);
          if (
            destroyed ||
            controller.signal.aborted ||
            actionMenuSequence !== sequence ||
            actionMenuBook?.id !== book.id
          ) {
            return;
          }
          const chapters = collectSeriesDetailChapters(detail);
          let metadata: KavitaSeriesMetadata | null = null;
          let metadataFailed = false;
          if (chapters.some((chapter) => chapter.summary.trim().length === 0)) {
            try {
              metadata = await client.getSeriesMetadata(book.seriesId, controller.signal);
            } catch {
              metadataFailed = true;
            }
            if (
              destroyed ||
              controller.signal.aborted ||
              actionMenuSequence !== sequence ||
              actionMenuBook?.id !== book.id
            ) {
              return;
            }
          }
          const seriesSynopsis = sanitizeSynopsisToPlainText(metadata?.summary);
          for (const chapter of chapters) {
            const chapterSynopsis = sanitizeSynopsisToPlainText(chapter.summary);
            const resolvedSynopsis = chapterSynopsis || seriesSynopsis;
            if (resolvedSynopsis || !metadataFailed) {
              setCachedBookSynopsis(
                `${book.serverId}:${book.seriesId}:${chapter.id}`,
                resolvedSynopsis,
              );
            }
          }
          actionMenuSynopsis =
            cachedBookSynopses.get(cacheKey) ??
            (chapters.some((chapter) => chapter.id === book.chapterId) ? seriesSynopsis : '');
        } finally {
          if (actionMenuSynopsisController === controller) {
            actionMenuSynopsisController = null;
          }
        }
      })
      .catch(() => {});
  }

  function dismissMenuForHandoff(): FocusHandoff {
    actionMenuSynopsisController?.abort();
    actionMenuSynopsisController = null;
    const handoff = beginFocusHandoff(actionMenuOpener, actionMenuDialog, libraryConfirmDialog);
    actionMenuSequence += 1;
    actionMenuError = '';
    actionMenuSynopsis = '';
    actionMenuSynopsisExpanded = false;
    actionMenuSynopsisOverflows = false;
    actionMenuBook = null;
    actionMenuOpener = null;
    return handoff;
  }

  function closeMenu(force = false): void {
    if ((actionMenuBusy || libraryConfirmBusy) && !force) return;
    if (!actionMenuBook && !actionMenuOpener) return;
    const closedBookId = actionMenuBook?.id ?? null;
    const handoff = dismissMenuForHandoff();
    if (pendingMenuCloseFilterFocus) {
      void tick().then(() => {
        try {
          if (handoff.ownsFocus()) ensureLibraryFocusAfterMenuClose();
          else pendingMenuCloseFilterFocus = null;
        } finally {
          handoff.dispose();
        }
      });
    } else {
      restoreOverlayFocusAfterTick(handoff, closedBookId);
    }
  }

  function focusRemainingChipOrResults(preferredIndex = 0): void {
    if (reading || actionMenuBook || conflict || settingsVisible || libraryConfirm || !libraryMain)
      return;
    const remainingChips = [...libraryMain.querySelectorAll<HTMLElement>('[data-filter-chip]')];
    if (remainingChips.length > 0) {
      const targetIndex = Math.min(Math.max(0, preferredIndex), remainingChips.length - 1);
      remainingChips[targetIndex]?.focus({ preventScroll: true });
      return;
    }
    libraryMain.querySelector<HTMLElement>('#library-results')?.focus({ preventScroll: true });
  }

  function ensureLibraryFocusAfterMenuClose(): void {
    const requestedChip = pendingMenuCloseFilterFocus;
    pendingMenuCloseFilterFocus = null;
    if (reading || actionMenuBook || conflict || settingsVisible || libraryConfirm || !libraryMain)
      return;
    if (requestedChip) {
      const container = resolveScrollContainer();
      if (container && container.scrollTop !== 0) {
        container.scrollTop = 0;
      }
      const chip = libraryMain.querySelector<HTMLElement>(`[data-filter-chip="${requestedChip}"]`);
      if (chip) {
        chip.focus({ preventScroll: true });
        return;
      }
      focusRemainingChipOrResults();
      return;
    }
    const currentActive = activeElement();
    if (
      !currentActive ||
      !libraryMain.contains(currentActive) ||
      currentActive.matches('[data-view-focus]')
    ) {
      focusRemainingChipOrResults();
    }
  }

  function openConflict(
    next: NonNullable<typeof conflict>,
    opener: HTMLElement | null = activeElement(),
  ): void {
    conflictOpener = opener;
    conflictError = '';
    conflict = next;
    focusModal(() => conflictDialog);
  }

  function showConflictError(next: string): void {
    conflictError = next;
    void tick().then(() => {
      if (
        !destroyed &&
        conflict &&
        conflictDialog?.isConnected &&
        !conflictDialog.contains(activeElement())
      ) {
        conflictDialog.focus({ preventScroll: true });
      }
    });
  }

  function closeConflict(): void {
    if (conflictBusy) return;
    dismissConflict();
  }

  function dismissConflictForHandoff(): FocusHandoff {
    const handoff = beginFocusHandoff(conflictOpener, conflictDialog);
    conflict = null;
    conflictError = '';
    conflictOpener = null;
    replayDeferredSync();
    return handoff;
  }

  function dismissConflict(
    options: { restoreFocus?: boolean; fallbackBookId?: string | null } = {},
  ): void {
    if (!conflict && !conflictOpener) return;
    const closedBookId = conflict?.book.id ?? null;
    const handoff = dismissConflictForHandoff();
    if (options.restoreFocus === false) {
      handoff.dispose();
      return;
    }
    restoreOverlayFocusAfterTick(handoff, options.fallbackBookId ?? closedBookId);
  }

  function heldConflictDetailText(entry: HeldSyncConflict): string {
    const localPercent =
      entry.localPercentage != null && Number.isFinite(entry.localPercentage)
        ? Math.max(0, Math.min(100, Math.round(entry.localPercentage * 100)))
        : null;
    const remoteRatio =
      entry.remote && entry.pages > 0
        ? Math.max(0, Math.min(1, entry.remote.pageNum / entry.pages))
        : null;
    const remotePercent = remoteRatio !== null ? Math.round(remoteRatio * 100) : null;
    if (localPercent !== null && remotePercent !== null) {
      return t('library.conflictPositions', { localPercent, remotePercent });
    }
    return t('library.conflictChooseWhere');
  }

  function hasBlockingModalForConflictReview(
    allowedActionMenuBookId: string | null = null,
  ): boolean {
    return Boolean(
      conflict ||
      reading ||
      settingsVisible ||
      libraryConfirm ||
      (actionMenuBook && actionMenuBook.id !== allowedActionMenuBookId),
    );
  }

  async function reviewHeldConflict(
    held: HeldSyncConflict,
    opener: HTMLElement | null = activeElement(),
    options: { fromMenu?: boolean } = {},
  ): Promise<void> {
    const fromMenu = Boolean(options.fromMenu);
    const allowedActionMenuBookId = fromMenu ? held.bookId : null;
    if (
      destroyed ||
      deletingServer ||
      localAccessBlocked ||
      conflictBusy ||
      reviewingConflictBookId !== null ||
      hasBlockingModalForConflictReview(allowedActionMenuBookId)
    ) {
      return;
    }
    const reviewGeneration = connectionGeneration;
    const reviewServerId = activeServer.id;
    const reviewCredentialRef = activeServer.credentialRef;
    const reportReviewError = (errorText: string) => {
      if (fromMenu && actionMenuBook?.id === held.bookId) {
        actionMenuError = errorText;
      } else {
        conflictReviewError = errorText;
      }
    };

    reviewingConflictBookId = held.bookId;
    if (fromMenu) {
      reviewingConflictFromMenu = true;
      actionMenuError = '';
    } else {
      conflictReviewError = '';
    }
    try {
      let targetBook = books.find((item) => item.id === held.bookId) ?? null;
      if (!targetBook) {
        const storedBooks = await getBooks(reviewServerId).catch(() => []);
        targetBook = storedBooks.find((item) => item.id === held.bookId) ?? null;
      }
      if (
        destroyed ||
        deletingServer ||
        localAccessBlocked ||
        conflictBusy ||
        hasBlockingModalForConflictReview(allowedActionMenuBookId) ||
        !isCurrentConnection(reviewGeneration, reviewServerId, reviewCredentialRef)
      ) {
        return;
      }
      if (!targetBook) {
        reportReviewError(t('library.msg.conflictReviewFailed'));
        void refreshSyncStatus();
        return;
      }
      const local = await getReadingState(targetBook.id).catch(() => null);
      if (
        destroyed ||
        deletingServer ||
        localAccessBlocked ||
        conflictBusy ||
        hasBlockingModalForConflictReview(allowedActionMenuBookId) ||
        !isCurrentConnection(reviewGeneration, reviewServerId, reviewCredentialRef)
      ) {
        return;
      }
      if (!local) {
        reportReviewError(t('library.msg.conflictReviewFailed'));
        void refreshSyncStatus();
        return;
      }
      if (!local.pendingSync || local.syncRevision == null) {
        await refreshSyncStatus();
        return;
      }
      let remote = held.remote;
      if (!remote) {
        if (offline || serverTransferBlocked) {
          reportReviewError(t('library.msg.conflictReviewOffline'));
          return;
        }
        const reviewGuard = createTransportGenerationGuard({ manual: true });
        const reviewClient = new KavitaClient(
          activeServer.baseUrl,
          activeApiKey,
          async (signal) =>
            !destroyed &&
            !serverTransferBlocked &&
            isCurrentConnection(reviewGeneration, reviewServerId, reviewCredentialRef) &&
            (await reviewGuard(signal)),
        );
        remote = await reviewClient.getProgress(targetBook.chapterId).catch(() => null);
        if (
          destroyed ||
          deletingServer ||
          localAccessBlocked ||
          conflictBusy ||
          hasBlockingModalForConflictReview(allowedActionMenuBookId) ||
          !isCurrentConnection(reviewGeneration, reviewServerId, reviewCredentialRef)
        ) {
          return;
        }
        if (!remote) {
          reportReviewError(t('library.msg.conflictReviewFailed'));
          return;
        }
      }

      let remoteChapterLabel: string | null = null;
      if (targetBook.downloadPath) {
        const verifiedFile = await verifyDownloadedEpub(targetBook.downloadPath).catch(() => null);
        if (
          destroyed ||
          deletingServer ||
          localAccessBlocked ||
          conflictBusy ||
          hasBlockingModalForConflictReview(allowedActionMenuBookId) ||
          !isCurrentConnection(reviewGeneration, reviewServerId, reviewCredentialRef)
        ) {
          return;
        }
        if (verifiedFile) {
          remoteChapterLabel = await resolveConflictRemoteChapterLabel(
            targetBook,
            verifiedFile,
            remote,
          );
          if (
            destroyed ||
            deletingServer ||
            localAccessBlocked ||
            conflictBusy ||
            hasBlockingModalForConflictReview(allowedActionMenuBookId) ||
            !isCurrentConnection(reviewGeneration, reviewServerId, reviewCredentialRef)
          ) {
            return;
          }
        }
      }

      conflictReviewError = '';
      if (fromMenu && actionMenuBook?.id === held.bookId) {
        reviewingConflictFromMenu = false;
        const handoff = dismissMenuForHandoff();
        const nextOpener = handoff.ownsFocus() ? handoff.opener : opener;
        handoff.dispose();
        openConflict(
          {
            book: targetBook,
            url: null,
            local,
            remote,
            remoteChapterLabel,
          },
          nextOpener,
        );
        return;
      }
      openConflict(
        {
          book: targetBook,
          url: null,
          local,
          remote,
          remoteChapterLabel,
        },
        opener,
      );
    } finally {
      if (reviewingConflictBookId === held.bookId) {
        reviewingConflictBookId = null;
      }
      if (fromMenu) {
        reviewingConflictFromMenu = false;
      }
    }
  }

  async function continueFromLocal(): Promise<void> {
    const current = conflict;
    const conflictGeneration = connectionGeneration;
    const conflictServerId = activeServer.id;
    const conflictCredentialRef = activeServer.credentialRef;
    if (
      !current ||
      conflictBusy ||
      localAccessBlocked ||
      current.book.serverId !== conflictServerId ||
      !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
    ) {
      return;
    }
    if (current.url === null) {
      conflictDialog?.focus({ preventScroll: true });
      conflictError = '';
      acceptingRemoteProgress = true;
      savingConflictChoice = 'local';
      try {
        await waitForPendingLocalProgress();
        if (
          destroyed ||
          deletingServer ||
          localAccessBlocked ||
          cleanupInProgress ||
          !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef) ||
          current.book.serverId !== activeServer.id
        ) {
          return;
        }
        const acknowledged = await trackLocalProgressWrite(async () => {
          if (
            destroyed ||
            deletingServer ||
            localAccessBlocked ||
            cleanupInProgress ||
            !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef) ||
            current.book.serverId !== activeServer.id
          ) {
            return false;
          }
          return await acknowledgeConflictBaseline(current.book, current.remote, current.local);
        });
        if (!acknowledged) {
          if (
            !destroyed &&
            isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
          ) {
            showConflictError(t('conflict.localChanged'));
          }
          return;
        }
        if (
          !destroyed &&
          !deletingServer &&
          !localAccessBlocked &&
          !cleanupInProgress &&
          isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
        ) {
          await refreshSyncStatus();
          if (
            destroyed ||
            deletingServer ||
            localAccessBlocked ||
            cleanupInProgress ||
            !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
          ) {
            return;
          }
          acceptingRemoteProgress = false;
          savingConflictChoice = null;
          dismissConflict({ restoreFocus: true, fallbackBookId: current.book.id });
          void syncProgress(false);
        }
      } catch {
        if (
          !destroyed &&
          isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
        ) {
          showConflictError(t('conflict.confirmFailed'));
        }
      } finally {
        acceptingRemoteProgress = false;
        savingConflictChoice = null;
        replayDeferredSync();
      }
      return;
    }
    const baselineUpdate = trackLocalProgressWrite(async () => {
      if (
        destroyed ||
        deletingServer ||
        localAccessBlocked ||
        cleanupInProgress ||
        !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef) ||
        current.book.serverId !== activeServer.id
      ) {
        return false;
      }
      return await acknowledgeConflictBaseline(current.book, current.remote, current.local);
    }).catch(() => false);
    readingSessionSeq += 1;
    reading = {
      ...buildLocalReading(current.book, current.url, current.local),
      launchSource: current.launchSource,
    };
    dismissConflict({ restoreFocus: false });
    void baselineUpdate.then(() => {
      if (
        destroyed ||
        deletingServer ||
        localAccessBlocked ||
        cleanupInProgress ||
        !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
      ) {
        return;
      }
      void syncProgress(false);
    });
  }

  async function continueFromKavita(): Promise<void> {
    const current = conflict;
    const conflictGeneration = connectionGeneration;
    const conflictServerId = activeServer.id;
    const conflictCredentialRef = activeServer.credentialRef;
    if (
      !current ||
      conflictBusy ||
      localAccessBlocked ||
      current.book.serverId !== conflictServerId ||
      !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
    ) {
      return;
    }
    const { local } = current;
    if (!local.pendingSync || local.syncRevision == null) {
      showConflictError(t('conflict.localChanged'));
      return;
    }

    conflictDialog?.focus({ preventScroll: true });
    conflictError = '';
    acceptingRemoteProgress = true;
    savingConflictChoice = 'remote';
    try {
      await waitForPendingLocalProgress();
      if (
        destroyed ||
        localAccessBlocked ||
        deletingServer ||
        !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
      ) {
        return;
      }
      const latestLocal = await getReadingState(current.book.id);
      if (
        destroyed ||
        localAccessBlocked ||
        deletingServer ||
        !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
      ) {
        return;
      }
      if (
        !latestLocal ||
        !latestLocal.pendingSync ||
        latestLocal.syncRevision !== local.syncRevision ||
        latestLocal.localUpdatedAt !== local.localUpdatedAt
      ) {
        if (current.url === null) {
          showConflictError(t('conflict.localChanged'));
          return;
        }
        const handoff = dismissConflictForHandoff();
        await open(current.book, { handoff });
        return;
      }

      if (current.url === null) {
        const accepted = await trackLocalProgressWrite(async () => {
          if (
            localAccessBlocked ||
            deletingServer ||
            !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
          ) {
            return false;
          }
          return await acceptRemoteProgress(
            current.book,
            current.remote,
            local.syncRevision!,
            local.localUpdatedAt,
          );
        });
        if (!accepted) {
          showConflictError(t('conflict.localChanged'));
          return;
        }
        if (
          !destroyed &&
          isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
        ) {
          updateRemoteBookProgress(current.book, current.remote);
          await refreshSyncStatus();
          dismissConflict({ restoreFocus: true, fallbackBookId: current.book.id });
        }
        return;
      }

      const expectedReaderSession = readingSessionSeq + 1;
      const localFallback = buildLocalReading(current.book, current.url, latestLocal);
      const remoteAdoption: InitialRemoteAdoption = {
        fallback: {
          cfi: localFallback.cfi,
          xpath: localFallback.xpath,
          percentage: localFallback.percentage,
        },
        accept: async (resolvedCfi) => {
          acceptingRemoteProgress = true;
          try {
            await waitForPendingLocalProgress();
            const accepted = await trackLocalProgressWrite(async () => {
              if (
                localAccessBlocked ||
                deletingServer ||
                !isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
              ) {
                return null;
              }
              return resolvedCfi !== undefined
                ? await acceptRemoteProgress(
                    current.book,
                    current.remote,
                    local.syncRevision!,
                    local.localUpdatedAt,
                    resolvedCfi,
                  )
                : await acceptRemoteProgress(
                    current.book,
                    current.remote,
                    local.syncRevision!,
                    local.localUpdatedAt,
                  );
            });
            if (accepted === null || !accepted) return false;
            if (
              !destroyed &&
              isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
            ) {
              const updatedBook = updateRemoteBookProgress(current.book, current.remote);
              if (
                readingSessionSeq === expectedReaderSession &&
                reading?.book.id === updatedBook.id
              ) {
                reading = {
                  ...reading,
                  book: updatedBook,
                  remoteAdoption: null,
                  suppressCloseSync: false,
                };
              }
              void refreshSyncStatus();
            }
            return true;
          } catch {
            if (
              !destroyed &&
              isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)
            ) {
              message = t('conflict.confirmFailed');
            }
            return false;
          } finally {
            acceptingRemoteProgress = false;
            replayDeferredSync();
          }
        },
        abort: () => {
          if (readingSessionSeq === expectedReaderSession && reading?.book.id === current.book.id) {
            reading = { ...reading, remoteAdoption: null };
          }
        },
      };

      readingSessionSeq = expectedReaderSession;
      reading = {
        ...buildRemoteReading(current.book, current.url, current.remote),
        remoteAdoption,
        suppressCloseSync: true,
        launchSource: current.launchSource,
      };
      dismissConflict({ restoreFocus: false });
    } catch {
      if (isCurrentConnection(conflictGeneration, conflictServerId, conflictCredentialRef)) {
        showConflictError(t('conflict.confirmFailed'));
      }
    } finally {
      acceptingRemoteProgress = false;
      savingConflictChoice = null;
      replayDeferredSync();
    }
  }

  async function refreshCoverCacheStorageBytes(): Promise<void> {
    const requestId = ++coverCacheStorageSequence;
    const serverId = activeServer.id;
    const generation = connectionGeneration;
    if (localAccessBlocked) {
      coverCacheStorageBytes = 0;
      return;
    }
    try {
      const bytes = await getCoverCacheStorageBytes(serverId);
      if (
        destroyed ||
        requestId !== coverCacheStorageSequence ||
        generation !== connectionGeneration ||
        activeServer.id !== serverId ||
        localAccessBlocked
      ) {
        return;
      }
      coverCacheStorageBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    } catch {
      if (
        destroyed ||
        requestId !== coverCacheStorageSequence ||
        generation !== connectionGeneration ||
        activeServer.id !== serverId
      ) {
        return;
      }
      coverCacheStorageBytes = 0;
    }
  }

  function openSettings(focusTargetSelector?: string, opener?: HTMLElement | null): void {
    settingsSequence += 1;
    restoredExportError = '';
    const active = opener ?? activeElement();
    settingsOpener = active && active !== document.body ? active : settingsTriggerButton;
    settingsVisible = true;
    void refreshCoverCacheStorageBytes();
    void refreshHardwareButtonSettings();
    if (focusTargetSelector) {
      focusModal(
        () => settingsDialog,
        (container) => {
          const target = container.querySelector<HTMLElement>(focusTargetSelector);
          if (!target) return null;
          target.scrollIntoView?.({ block: 'start' });
          return target;
        },
      );
      return;
    }
    focusModal(() => settingsDialog);
  }

  function closeSettings(force = false): void {
    if (settingsDismissBusy && !force) return;
    if (!settingsVisible && !settingsOpener) return;
    const handoff = beginFocusHandoff(
      settingsOpener ?? settingsTriggerButton,
      settingsDialog,
      libraryConfirmDialog,
    );
    if (
      libraryConfirm?.kind === 'delete-server' ||
      libraryConfirm?.kind === 'remove-all-downloads' ||
      libraryConfirm?.kind === 'settings-continuity' ||
      libraryConfirm?.kind === 'notes-backup-mismatch'
    ) {
      const wasSettingsContinuity = libraryConfirm.kind === 'settings-continuity';
      const wasNotesBackupMismatch = libraryConfirm.kind === 'notes-backup-mismatch';
      if (libraryConfirm.kind === 'settings-continuity' && libraryConfirm.source === 'address') {
        replacementApiKey = addressEditInitialKey;
      }
      libraryConfirm = null;
      if (wasSettingsContinuity) {
        coverReloadRequest += 1;
      }
      if (wasNotesBackupMismatch) {
        replayDeferredSync();
      }
    }
    if (editingServerAddress) {
      replacementApiKey = addressEditInitialKey;
    }
    addressEditInitialKey = '';
    settingsVisible = false;
    notesBackupMessage = '';
    notesBackupError = '';
    notesBackupFallback = '';
    lastRestoreSummary = null;
    pasteRestoreText = '';
    showPasteRestore = false;
    editingServerAddress = false;
    nextServerUrl = '';
    allowInsecureServerUrl = false;
    addressErrorCause = null;
    addressInvalidField = null;
    addressStatusMessage = '';
    showReplacementKey = false;
    settingsErrorCause = null;
    updateCheckSequence += 1;
    checkingForUpdates = false;
    updateCheckState = null;
    settingsOpener = null;
    restoreOverlayFocusAfterTick(handoff);
  }

  async function checkForUpdates(): Promise<void> {
    if (!isAndroid || checkingForUpdates || destroyed) return;
    const sessionSeq = settingsSequence;
    const checkId = ++updateCheckSequence;
    const hadButtonFocus =
      typeof document !== 'undefined' && document.activeElement === checkForUpdatesButton;
    checkingForUpdates = true;
    updateCheckState = null;
    if (hadButtonFocus) settingsDialog?.focus();
    try {
      const online = await networkAvailable({ manual: true });
      if (!online) {
        if (
          !destroyed &&
          settingsVisible &&
          sessionSeq === settingsSequence &&
          checkId === updateCheckSequence
        ) {
          updateCheckState = { kind: 'offline' };
        }
        return;
      }
      await setPreference(DISMISSED_RELEASE_PREFERENCE_KEY, '');
      if (
        destroyed ||
        offline ||
        isNativeTransportUnsettled() ||
        !settingsVisible ||
        sessionSeq !== settingsSequence ||
        checkId !== updateCheckSequence
      ) {
        return;
      }
      const result = onCheckForUpdates
        ? await onCheckForUpdates()
        : await checkLatestGithubRelease(__APP_VERSION__);
      if (
        destroyed ||
        offline ||
        isNativeTransportUnsettled() ||
        !settingsVisible ||
        sessionSeq !== settingsSequence ||
        checkId !== updateCheckSequence ||
        !result
      ) {
        return;
      }
      if (result.status === 'update_available') {
        closeSettings();
        return;
      }
      if (result.status === 'up_to_date') {
        updateCheckState = { kind: 'up_to_date' };
        return;
      }
      updateCheckState = {
        kind: 'error',
        reason: result.reason,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
      };
    } catch {
      if (
        !destroyed &&
        !offline &&
        settingsVisible &&
        sessionSeq === settingsSequence &&
        checkId === updateCheckSequence
      ) {
        updateCheckState = { kind: 'error', reason: 'network_error' };
      }
    } finally {
      if (checkId === updateCheckSequence) {
        checkingForUpdates = false;
      }
      if (
        hadButtonFocus &&
        settingsVisible &&
        sessionSeq === settingsSequence &&
        !offline &&
        !destroyed
      ) {
        void tick().then(() => {
          if (
            settingsVisible &&
            sessionSeq === settingsSequence &&
            !offline &&
            !checkingForUpdates &&
            !destroyed
          ) {
            checkForUpdatesButton?.focus();
          }
        });
      }
    }
  }

  function openServerAddressEdit(): void {
    if (libraryConfirmBusy) return;
    if (
      libraryConfirm?.kind === 'delete-server' ||
      libraryConfirm?.kind === 'remove-all-downloads' ||
      libraryConfirm?.kind === 'settings-continuity'
    ) {
      libraryConfirm = null;
    }
    addressErrorCause = null;
    addressInvalidField = null;
    addressStatusMessage = '';
    settingsErrorCause = null;
    addressEditInitialKey = replacementApiKey;
    nextServerUrl = activeServer.baseUrl;
    allowInsecureServerUrl = false;
    editingServerAddress = true;
    void tick().then(() => focusFirstElement(serverAddressEditor));
  }

  function cancelServerAddressEdit(): void {
    if (savingServerAddress) return;
    editingServerAddress = false;
    nextServerUrl = activeServer.baseUrl;
    allowInsecureServerUrl = false;
    replacementApiKey = addressEditInitialKey;
    addressEditInitialKey = '';
    addressErrorCause = null;
    addressInvalidField = null;
    void tick().then(() => restoreFocus(changeServerAddressButton));
  }

  function handleSettingsServerUrlPaste(event: ClipboardEvent): void {
    const pasted =
      event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || '';
    const extracted = extractPastedOpdsUrl(pasted);
    if (!extracted) return;
    event.preventDefault();
    nextServerUrl = extracted.baseUrl;
    if (!replacementApiKey.trim()) replacementApiKey = extracted.apiKey;
    addressErrorCause = null;
    addressInvalidField = null;
  }

  async function fenceAndDrainActiveConnection(options?: {
    preserveConfirm?: boolean;
  }): Promise<void> {
    if (flushReaderBeforeSync) {
      flushReaderBeforeSync();
      if (hasPendingLocalProgress()) {
        await waitForPendingLocalProgress();
      }
    }
    connectionGeneration += 1;
    transitioningConnection = true;
    activeDownloadController?.abort();
    cancelActiveOpen();
    downloadingBookId = null;
    downloadPercent = null;
    downloadProbeBookIds = [];
    seededBooks = [];
    reading = null;
    conflict = null;
    conflictError = '';
    conflictReviewError = '';
    reviewingConflictBookId = null;
    reviewingConflictFromMenu = false;
    savingConflictChoice = null;
    actionMenuBook = null;
    actionMenuError = '';
    pendingGateConfirm = null;
    gateConfirmDismissed = false;
    if (!deletingServer && !options?.preserveConfirm) libraryConfirm = null;
    clearProgressSyncTimer();
    reconnectBringUpActive = false;
    reconnectRefreshNeeded = false;
    deferredSync = null;
    pendingReconnectSync = false;
    clearReconnectSyncRetryTimer();
    reconnectSyncRetryCount = 0;
    abortActiveNetworkProbes();
    clearCovers();
    coverReloadRequest += 1;
    while (openWork) {
      cancelActiveOpen();
      await openWork;
    }
    while (downloadWork) {
      activeDownloadController?.abort();
      await downloadWork;
    }
    while (syncWork) {
      pendingReconnectSync = false;
      await syncWork;
    }
    while (refreshWork) {
      refreshController?.abort();
      await refreshWork;
    }
    taxonomyBackfillController?.abort();
    await taxonomyBackfillWork;
    abortSeriesRecoveryControllers();
    await seriesRecoveryWork;
    await waitForPendingLocalProgress();
    await localReconcileWork;
    await sharedCoverLoader.waitForIdle();
  }

  type LocalContinuitySnapshot = Awaited<ReturnType<typeof readLocalContinuitySnapshot>>;

  function isStartingCredentialActive(startingCredentialRef: string): boolean {
    return !destroyed && !deletingServer && activeServer.credentialRef === startingCredentialRef;
  }

  function createManualConnectionProbeGuard(
    startingCredentialRef: string,
  ): (signal?: AbortSignal) => Promise<boolean> {
    const verifyTransportGuard = createTransportGenerationGuard({ manual: true });
    return async (signal?: AbortSignal): Promise<boolean> =>
      isStartingCredentialActive(startingCredentialRef) && (await verifyTransportGuard(signal));
  }

  async function readAndEvaluateServerContinuity(options: {
    currentServer: ServerConfig;
    nextBaseUrl: string;
    keyChanged: boolean;
    bookLibraries: readonly KavitaLibrary[];
    nextAccountIdentity: KavitaAccountIdentity | null;
  }): Promise<{
    snapshot: LocalContinuitySnapshot;
    continuity: ReturnType<typeof evaluateServerContinuity>;
  }> {
    const snapshot = await readLocalContinuitySnapshot(options.currentServer.id);
    const continuity = evaluateServerContinuity({
      savedServerId: options.currentServer.id,
      previousBaseUrl: options.currentServer.baseUrl,
      nextBaseUrl: options.nextBaseUrl,
      keyChanged: options.keyChanged,
      localStateReadFailed: snapshot.localStateReadFailed,
      preferencesReadFailed: snapshot.preferencesReadFailed,
      existingBooks: snapshot.existingBooks,
      pendingSyncCount: snapshot.pendingSyncCount,
      hasLocalDownloads: snapshot.hasLocalDownloads,
      bookLibraries: options.bookLibraries,
      lastVerifiedLibraries,
      previousBinding: snapshot.previousBinding,
      previousPendingGate: snapshot.previousPendingGate,
      nextAccountIdentity: options.nextAccountIdentity,
    });
    return { snapshot, continuity };
  }

  async function fenceAndPrepareSettingsRotation(options: {
    startingCredentialRef: string;
    source: 'address' | 'api-key';
    nextBaseUrl?: string | undefined;
    candidateKey: string;
    keyChanged: boolean;
    version: string | null;
    bookLibraries: readonly KavitaLibrary[];
    nextAccountIdentity: KavitaAccountIdentity | null;
  }): Promise<{
    currentServer: ServerConfig;
    nextBaseUrl: string;
    snapshot: LocalContinuitySnapshot;
    continuity: ReturnType<typeof evaluateServerContinuity>;
  } | null> {
    if (!isStartingCredentialActive(options.startingCredentialRef)) {
      return null;
    }

    // Close local access and drain all in-flight sync, refresh, reader, and download work
    // BEFORE reading the authoritative continuity snapshot or persisting credentials.
    await fenceAndDrainActiveConnection();
    if (!isStartingCredentialActive(options.startingCredentialRef)) {
      return null;
    }

    const currentServer = activeServer;
    const resolvedNextBaseUrl = options.nextBaseUrl ?? currentServer.baseUrl;
    const { snapshot, continuity } = await readAndEvaluateServerContinuity({
      currentServer,
      nextBaseUrl: resolvedNextBaseUrl,
      keyChanged: options.keyChanged,
      bookLibraries: options.bookLibraries,
      nextAccountIdentity: options.nextAccountIdentity,
    });

    if (continuity.confirmation !== null) {
      libraryConfirm = {
        id: ++libraryConfirmSequence,
        kind: 'settings-continuity',
        source: options.source,
        confirmation: continuity.confirmation,
        reason: continuity.reason,
        serverSnapshot: currentServer,
        nextBaseUrl: resolvedNextBaseUrl,
        candidateKey: options.candidateKey,
        keyChanged: options.keyChanged,
        version: options.version,
        bookLibraries: [...options.bookLibraries],
        nextAccountIdentity: options.nextAccountIdentity,
        savedBookCount: snapshot.existingBooks.length,
        localDownloadCount: snapshot.localDownloadCount,
        pendingSyncCount: snapshot.pendingSyncCount,
        opener: activeElement(),
        settingsSessionId: settingsSequence,
      };
      transitioningConnection = false;
      return null;
    }

    return { currentServer, nextBaseUrl: resolvedNextBaseUrl, snapshot, continuity };
  }

  async function persistVerifiedServerShelves(
    serverId: string,
    bookLibraries: readonly KavitaLibrary[],
  ): Promise<void> {
    const baselineShelves =
      shelvesSnapshotSynced && activeServer.id === serverId
        ? shelvesSnapshot
        : await getServerShelves(serverId).catch(() => null);
    const savedLibraries = await saveServerShelves(
      serverId,
      { libraries: [...bookLibraries] },
      baselineShelves,
    ).catch(() => null);
    if (
      savedLibraries &&
      !destroyed &&
      activeServer.id === serverId &&
      !pendingServerIdentityVerification
    ) {
      if (baselineShelves !== null) {
        shelvesSnapshot = savedLibraries.snapshot;
        shelvesLoaded = true;
        shelvesSnapshotSynced = true;
      } else {
        const nextShelves = await getServerShelves(serverId).catch(() => null);
        if (
          nextShelves &&
          !destroyed &&
          activeServer.id === serverId &&
          !pendingServerIdentityVerification
        ) {
          shelvesSnapshot = nextShelves;
          shelvesLoaded = true;
          shelvesSnapshotSynced = true;
        }
      }
    }
  }

  async function completeSettingsServerRotation(options: {
    currentServer: ServerConfig;
    nextBaseUrl: string;
    candidateKey: string;
    keyChanged: boolean;
    version: string | null;
    bookLibraries: readonly KavitaLibrary[];
    snapshot: LocalContinuitySnapshot;
    rotateIdentity: boolean;
    identitySaveOptions: (targetServerId: string) => ContinuitySaveOptions;
    requiresCatalogGate: boolean;
    source: 'address' | 'api-key';
    commitVerifiedLibrariesBeforeSave?: boolean | undefined;
    suppressNoticeOnCleanupWarning: boolean;
    saveFailureHandling:
      | { kind: 'throw'; fallbackKey: MessageKey }
      | {
          kind: 'confirm-dialog';
          activeConfirm: Extract<LibraryConfirmation, { kind: 'settings-continuity' }>;
          fallbackKey: MessageKey;
        };
  }): Promise<number | null> {
    if (options.commitVerifiedLibrariesBeforeSave) {
      lastVerifiedLibraries = [...options.bookLibraries];
      startupStateReadFailed = false;
    }

    const previousServerId = options.currentServer.id;
    let rotation: Awaited<ReturnType<typeof rotateServerConnection>>;
    try {
      rotation = await rotateServerConnection(
        options.currentServer,
        options.nextBaseUrl,
        options.candidateKey,
        options.version,
        {
          saveFailed: 'onboarding.error.reconnectSaveFailed',
          cleanupFailed: 'onboarding.error.reconnectCleanupFailed',
        },
        staleCredentialRefs,
        {
          rotateIdentity: options.rotateIdentity,
          identitySaveOptions: options.identitySaveOptions,
          previousCleanupJournal: options.snapshot.loadedCleanupJournal,
          trackedPaths: options.snapshot.trackedPaths,
          enforceCurrentServerCas: true,
        },
      );
    } catch (saveErr) {
      const resolvedKey: MessageKey =
        saveErr instanceof Error && isMessageKey(saveErr.message)
          ? saveErr.message
          : options.saveFailureHandling.fallbackKey;
      if (options.saveFailureHandling.kind === 'confirm-dialog') {
        transitioningConnection = false;
        const { activeConfirm } = options.saveFailureHandling;
        if (!destroyed && libraryConfirm?.id === activeConfirm.id) {
          libraryConfirm = { ...activeConfirm, error: t(resolvedKey) };
        }
        return null;
      }
      throw new SettingsMessageError(resolvedKey, { cause: saveErr });
    }

    const updatedServer = rotation.server;
    const savedIdentityOptions = options.identitySaveOptions(updatedServer.id);
    if (!options.commitVerifiedLibrariesBeforeSave) {
      lastVerifiedLibraries = [...options.bookLibraries];
      startupStateReadFailed = false;
    }

    staleCredentialRefs = rotation.staleCredentialRefs;
    pendingCleanupJournal = rotation.pendingCleanupJournal;
    credentialCleanupWarning = rotation.cleanupWarning ?? '';
    onStaleCredentialRefsChange?.([...rotation.staleCredentialRefs]);
    onPendingCleanupJournalChange?.(rotation.pendingCleanupJournal);

    if (savedIdentityOptions.serverIdentityBinding !== undefined) {
      currentIdentityBinding = parseServerIdentityBinding(
        savedIdentityOptions.serverIdentityBinding ?? undefined,
        updatedServer.id,
      );
    }
    if (savedIdentityOptions.pendingIdentityGate !== undefined) {
      currentPendingGate = parsePendingServerIdentityGate(
        savedIdentityOptions.pendingIdentityGate ?? undefined,
        updatedServer.id,
      );
    }
    pendingServerIdentityVerification = options.requiresCatalogGate;
    connectionGeneration += 1;
    const postRotateGeneration = connectionGeneration;
    activeServer = updatedServer;
    activeApiKey = options.candidateKey;
    transitioningConnection = false;
    if (
      options.saveFailureHandling.kind === 'confirm-dialog' &&
      libraryConfirm?.id === options.saveFailureHandling.activeConfirm.id
    ) {
      libraryConfirm = null;
    }
    if (!pendingServerIdentityVerification) {
      onServerIdentityVerified?.();
    }

    if (updatedServer.id !== previousServerId) {
      await resetStateForRotatedServer(previousServerId, options.snapshot.trackedPaths);
    } else if (hasPendingCleanupWork(rotation.pendingCleanupJournal)) {
      await executeJournaledNamespaceCleanup(
        rotation.pendingCleanupJournal,
        updatedServer.id,
        updatedServer.credentialRef,
      );
    }
    if (!pendingServerIdentityVerification) {
      await persistVerifiedServerShelves(updatedServer.id, options.bookLibraries);
    }

    onServerChange(updatedServer, options.candidateKey);
    if (options.keyChanged) onApiKeyChange(options.candidateKey);
    bannerCause = null;
    offlineState = null;
    markKavitaReachable();

    if (options.source === 'address') {
      nextServerUrl = options.nextBaseUrl;
      replacementApiKey = '';
      editingServerAddress = false;
      allowInsecureServerUrl = false;
    } else {
      replacementApiKey = '';
    }

    const successMessageKey: MessageKey =
      options.source === 'address'
        ? 'library.msg.serverAddressUpdated'
        : 'library.msg.apiKeyUpdated';
    if (options.suppressNoticeOnCleanupWarning) {
      if (credentialCleanupWarning || rotation.cleanupWarning) {
        credentialCleanupWarning = credentialCleanupWarning || rotation.cleanupWarning || '';
        addressStatusMessage = '';
        setMessage('');
      } else {
        credentialCleanupWarning = '';
        const updatedMessage = t(successMessageKey);
        addressStatusMessage = updatedMessage;
        setMessage(updatedMessage);
      }
    } else {
      setMessage(t(successMessageKey));
    }

    if (options.source === 'address') {
      if (options.saveFailureHandling.kind === 'confirm-dialog') {
        await tick();
        if (settingsVisible) {
          restoreFocus(changeServerAddressButton);
        }
      }
    } else if (options.saveFailureHandling.kind === 'confirm-dialog') {
      if (
        settingsVisible &&
        settingsSequence === options.saveFailureHandling.activeConfirm.settingsSessionId
      ) {
        closeSettings(true);
      }
    } else {
      closeSettings(true);
    }

    return postRotateGeneration;
  }

  async function refreshAfterServerRotation(
    postRotateGeneration: number,
    options?: {
      refreshMode?: 'sync-when-gated' | 'reconcile-before-sync' | 'reset-catalog' | undefined;
      restoreAddressTriggerFocus?: boolean | undefined;
    },
  ): Promise<void> {
    if (options?.restoreAddressTriggerFocus) {
      await tick();
      restoreFocus(changeServerAddressButton);
    }
    if (!offline && connectionGeneration === postRotateGeneration && !destroyed) {
      const refreshMode = options?.refreshMode ?? 'sync-when-gated';
      if (refreshMode === 'reset-catalog') {
        await startRefresh(true);
      } else if (refreshMode === 'sync-when-gated' && pendingServerIdentityVerification) {
        await syncAndRefresh(true);
      } else {
        await refreshConnectionBeforeSync();
      }
    }
  }

  async function updateServerAddress(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (
      savingServerAddress ||
      replacingApiKey ||
      transitioningConnection ||
      removingBook ||
      deletingServer ||
      retryingCredentialCleanup
    ) {
      return;
    }
    addressErrorCause = null;
    addressInvalidField = null;
    addressStatusMessage = '';
    settingsErrorCause = null;
    savingServerAddress = true;
    const startingServer = activeServer;
    const startingApiKey = activeApiKey;
    let eventsRecorded = -1;
    const unsubscribe = subscribeDiagnostics(() => {
      eventsRecorded += 1;
    });
    let postRotateGeneration: number | null = null;
    try {
      const normalized = normalizeServerUrl(nextServerUrl);
      if (normalized.apiKey) {
        nextServerUrl = normalized.baseUrl;
        if (!replacementApiKey.trim()) replacementApiKey = normalized.apiKey;
      }
      if (normalized.insecure && !allowInsecureServerUrl) {
        addressInvalidField = 'address';
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'insecure-http-blocked',
        });
        throw new SettingsMessageError('onboarding.error.acceptHttp');
      }
      const explicitKey = replacementApiKey.trim() || normalized.apiKey || '';
      const candidateKey = explicitKey || startingApiKey.trim();
      if (!candidateKey) {
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'missing-auth-key',
        });
        throw new SettingsMessageError('onboarding.error.missingAuthKey');
      }
      if (!(await networkAvailable({ manual: true }))) {
        throw new KavitaError(
          { key: 'library.msg.offlineConnectToLoad' },
          'network',
          undefined,
          true,
        );
      }

      const verifyTransport = createManualConnectionProbeGuard(startingServer.credentialRef);

      const result = await verifyKavitaConnection(
        normalized.baseUrl,
        candidateKey,
        undefined,
        'onboarding.error.noBookLibraries',
        verifyTransport,
      );
      const nextAccountIdentity = await probeKavitaAccountIdentity(
        normalized.baseUrl,
        candidateKey,
        undefined,
        verifyTransport,
      );
      const keyChanged = candidateKey !== startingApiKey;
      const prepared = await fenceAndPrepareSettingsRotation({
        startingCredentialRef: startingServer.credentialRef,
        source: 'address',
        nextBaseUrl: normalized.baseUrl,
        candidateKey,
        keyChanged,
        version: result.version,
        bookLibraries: result.bookLibraries,
        nextAccountIdentity,
      });
      if (!prepared) {
        return;
      }

      postRotateGeneration = await completeSettingsServerRotation({
        currentServer: prepared.currentServer,
        nextBaseUrl: prepared.nextBaseUrl,
        candidateKey,
        keyChanged,
        version: result.version,
        bookLibraries: result.bookLibraries,
        snapshot: prepared.snapshot,
        rotateIdentity: prepared.continuity.rotateIdentity,
        identitySaveOptions: prepared.continuity.buildSaveOptions,
        requiresCatalogGate: prepared.continuity.requiresCatalogGate,
        source: 'address',
        suppressNoticeOnCleanupWarning: true,
        saveFailureHandling: {
          kind: 'throw',
          fallbackKey: 'onboarding.error.credentialSaveFailed',
        },
      });
    } catch (cause) {
      if (postRotateGeneration === null) {
        transitioningConnection = false;
      }
      if (isKavitaNetworkFailure(cause)) markKavitaUnreachable();
      if (cause instanceof ServerUrlError) {
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'invalid-server-url',
        });
      } else if (eventsRecorded === 0) {
        if (cause instanceof KavitaError && cause.transportDenied) {
          // Local offline transport gate denied the probe before sending a request.
        } else if (cause instanceof KavitaError) {
          recordDiagnostic({
            category: cause.kind === 'invalid-response' ? 'response' : 'request',
            endpoint: '/api/Library/libraries',
            ...(cause.status !== undefined ? { status: cause.status } : {}),
            detail: cause.kind,
          });
        } else {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/setup',
            detail: 'setup-failed',
          });
        }
      }
      const classified = classifyConnectionError(cause, t('settings.error.updateAddressFailed'));
      if (!addressInvalidField && classified.invalidField === 'address') {
        addressInvalidField = 'address';
      }
      addressErrorCause = cause;
    } finally {
      unsubscribe();
      savingServerAddress = false;
    }
    if (postRotateGeneration !== null) {
      await refreshAfterServerRotation(postRotateGeneration, {
        restoreAddressTriggerFocus: true,
      });
    }
  }

  async function retryCredentialCleanup(): Promise<void> {
    if (!hasPendingCleanup || retryingCredentialCleanup) return;
    retryingCredentialCleanup = true;
    try {
      const currentServerId = activeServer.id;
      const currentCredentialRef = activeServer.credentialRef;
      const previousRefs = [
        ...new Set([...staleCredentialRefs, ...pendingCleanupJournal.credentialRefs]),
      ].filter((ref) => Boolean(ref) && ref !== currentCredentialRef);

      let remainingRefs: string[] = [];
      let refsPersisted = true;
      if (previousRefs.length > 0) {
        remainingRefs = await cleanupStaleCredentials(previousRefs, currentCredentialRef);
        const persistedState = await saveStaleCredentialRefs(remainingRefs, {
          previousRefs: staleCredentialRefs,
          activeCredentialRef: currentCredentialRef,
        });
        refsPersisted = persistedState.persisted;
        staleCredentialRefs = persistedState.refs;
        onStaleCredentialRefsChange?.([...persistedState.refs]);
      }

      let remainingNamespaces = pendingCleanupJournal.rotatedNamespaces;
      let journalPersisted = true;
      if (hasPendingCleanupWork(pendingCleanupJournal)) {
        await enqueueLocalReconcileWork(async () => {
          try {
            await sharedCoverLoader.waitForIdle();
            remainingNamespaces = await cleanupPendingNamespaceFiles(
              pendingCleanupJournal.rotatedNamespaces,
              currentServerId,
            );
            const persistedJournal = await savePendingCleanupJournal(
              { credentialRefs: [], rotatedNamespaces: remainingNamespaces },
              {
                previousJournal: pendingCleanupJournal,
                activeServerId: currentServerId,
                activeCredentialRef: currentCredentialRef,
              },
            );
            journalPersisted = persistedJournal.persisted;
            pendingCleanupJournal = persistedJournal.journal;
            onPendingCleanupJournalChange?.(persistedJournal.journal);
          } finally {
            cleanupRevision += 1;
          }
        });
      }

      const persisted = refsPersisted && journalPersisted;
      if (remainingRefs.length > 0 || remainingNamespaces.length > 0) {
        credentialCleanupWarning = persisted
          ? t('settings.warning.staleCredentialRetryFailed')
          : t('settings.warning.staleCredentialRetryPersistFailed');
      } else if (!persisted) {
        credentialCleanupWarning = t('settings.warning.staleCredentialStatusPersistFailed');
      } else {
        credentialCleanupWarning = '';
        if (settingsVisible) {
          addressStatusMessage = t('library.msg.previousAuthKeyRemoved');
        }
        setMessage(t('library.msg.previousAuthKeyRemoved'));
        await tick();
        if (settingsVisible) {
          if (!settingsDialog?.contains(document.activeElement)) {
            restoreFocus(changeServerAddressButton);
          }
        } else if (libraryMain && !libraryMain.contains(document.activeElement)) {
          restoreFocus(settingsTriggerButton);
        }
      }
    } finally {
      retryingCredentialCleanup = false;
    }
  }

  function requestRemoveAllDownloads(): void {
    if (
      downloadActive ||
      cleanupInProgress ||
      removingBook ||
      deletingServer ||
      localAccessBlocked ||
      savingServerAddress ||
      replacingApiKey ||
      retryingCredentialCleanup ||
      libraryConfirmBusy
    ) {
      return;
    }
    const snapshot = buildRemoveAllDownloadsSnapshot(
      books.length > 0 ? books : seededBooks,
      localEpubFiles,
    );
    if (snapshot.count === 0) return;
    libraryConfirm = {
      id: ++libraryConfirmSequence,
      kind: 'remove-all-downloads',
      snapshot,
      opener: activeElement(),
      settingsSessionId: settingsSequence,
    };
  }

  async function removeAllDownloads(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'remove-all-downloads' }>,
  ): Promise<boolean | void> {
    if (
      downloadActive ||
      cleanupInProgress ||
      removingBook ||
      deletingServer ||
      localAccessBlocked ||
      savingServerAddress ||
      replacingApiKey ||
      retryingCredentialCleanup
    ) {
      return false;
    }
    if (libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.error) {
      libraryConfirm = { ...libraryConfirm, error: undefined };
    }
    const cleanupGeneration = connectionGeneration;
    const cleanupServerId = activeServer.id;
    const cleanupCredentialRef = activeServer.credentialRef;
    const isCurrentCleanup = () =>
      !localAccessBlocked &&
      isCurrentConnection(cleanupGeneration, cleanupServerId, cleanupCredentialRef);
    cleanupInProgress = true;
    cleanupRevision += 1;
    let outcome: boolean | void = undefined;
    let revalidationTriggered = false;
    cancelActiveOpen();
    try {
      await enqueueLocalReconcileWork(async () => {
        try {
          const listedDiskFiles = await listDownloadedEpubs().catch(() => null);
          if (!isCurrentCleanup()) return;
          if (Capacitor.isNativePlatform() && listedDiskFiles === null) {
            if (libraryConfirm?.id === initiatingConfirm.id) {
              libraryConfirm = {
                ...initiatingConfirm,
                error: t('library.msg.removeAllCleanupFailed', {
                  detail: t('library.msg.storageError'),
                }),
              };
            }
            outcome = false;
            return;
          }
          const currentDiskFiles = listedDiskFiles;
          if (currentDiskFiles !== null && !destroyed) {
            localEpubFiles = currentDiskFiles;
          }
          await enqueueCatalogMutationWork(async () => {
            if (!isCurrentCleanup()) return;
            let persistedBooks: BookRecord[];
            try {
              persistedBooks = await getBooks(cleanupServerId, { includeDescription: false });
            } catch (error) {
              await refreshDownloadedStorage();
              const detail =
                getResolvedLocale() === 'en' && error instanceof Error && error.message
                  ? error.message
                  : t('library.msg.storageError');
              message = t('library.msg.removeAllCleanupFailed', { detail });
              if (libraryConfirm?.id === initiatingConfirm.id) libraryConfirm = null;
              if (
                settingsVisible &&
                settingsSequence === initiatingConfirm.settingsSessionId &&
                libraryConfirm === null
              ) {
                closeSettings(true);
              }
              return;
            }
            if (!isCurrentCleanup()) return;
            const mergedPersisted = mergeConcurrentDownloads(persistedBooks);
            const seenPersistedIds: ReadonlySet<string> = new Set(
              mergedPersisted.map((item) => item.id),
            );
            const seenPersistedPaths: ReadonlySet<string> = new Set(
              mergedPersisted
                .map((item) => item.downloadPath)
                .filter((path): path is string => Boolean(path)),
            );
            const mergedCatalog = [
              ...mergedPersisted,
              ...books.filter(
                (item) =>
                  Boolean(item.downloadPath) &&
                  !seenPersistedIds.has(item.id) &&
                  (!item.downloadPath || !seenPersistedPaths.has(item.downloadPath)),
              ),
            ];
            const freshSnapshot = buildRemoveAllDownloadsSnapshot(mergedCatalog, currentDiskFiles);
            if (freshSnapshot.count === 0) {
              if (!destroyed) setCatalogBooks(mergedCatalog);
              if (libraryConfirm?.id === initiatingConfirm.id) libraryConfirm = null;
              if (
                settingsVisible &&
                settingsSequence === initiatingConfirm.settingsSessionId &&
                libraryConfirm === null
              ) {
                closeSettings(true);
              }
              return;
            }
            if (!isSameRemoveAllSnapshot(initiatingConfirm.snapshot, freshSnapshot)) {
              if (!destroyed) {
                setCatalogBooks(mergedCatalog);
                if (libraryConfirm?.id === initiatingConfirm.id) {
                  libraryConfirm = {
                    ...initiatingConfirm,
                    snapshot: freshSnapshot,
                    error: t('library.confirm.removeAllChanged'),
                  };
                  revalidationTriggered = true;
                }
              }
              outcome = false;
              return;
            }
            const candidates = mergedCatalog.filter(
              (book): book is BookRecord & { downloadPath: string } => Boolean(book.downloadPath),
            );
            const { removedPaths, failedPaths } = await deleteDownloadedEpubs(freshSnapshot.paths);
            if (!isCurrentCleanup()) return;
            const removed = new Set(removedPaths);
            for (const path of removed) forgetLocalEpubFile(path);
            if (failedDownloadCleanupPath && removed.has(failedDownloadCleanupPath)) {
              failedDownloadCleanupPath = null;
            }
            try {
              await removeDownloads(
                candidates.filter((book) => removed.has(book.downloadPath)).map((book) => book.id),
              );
              const latestBooks = await getBooks(cleanupServerId, { includeDescription: false });
              if (!destroyed && isCurrentCleanup()) {
                setCatalogBooks(latestBooks);
                if (!refreshWork) clearUnavailableFacets();
                if (reachability.offline && bannerCause === 'offline') {
                  offlineState = disconnectedLibraryState();
                }
              }
              if (failedPaths.length === 0) {
                const removedCount = freshSnapshot.count;
                message = t(
                  removedCount === 1 ? 'library.msg.removedAllOne' : 'library.msg.removedAllOther',
                  { count: removedCount },
                );
              } else {
                const titlesByPath = new Map(
                  candidates.map((book) => [book.downloadPath, book.title]),
                );
                const names = failedPaths.slice(0, 2).map((path) => titlesByPath.get(path) ?? path);
                const succeeded = Math.max(0, freshSnapshot.count - failedPaths.length);
                message = t(
                  succeeded === 1
                    ? 'library.msg.removedPartialOne'
                    : 'library.msg.removedPartialOther',
                  {
                    succeeded,
                    failed: failedPaths.length,
                    names: `${names.join(', ')}${failedPaths.length > 2 ? ', …' : ''}`,
                  },
                );
              }
            } catch (error) {
              await refreshDownloadedStorage();
              const detail =
                getResolvedLocale() === 'en' && error instanceof Error && error.message
                  ? error.message
                  : t('library.msg.storageError');
              message = t('library.msg.removeAllCleanupFailed', { detail });
            }
            if (libraryConfirm?.id === initiatingConfirm.id) libraryConfirm = null;
            if (
              settingsVisible &&
              settingsSequence === initiatingConfirm.settingsSessionId &&
              libraryConfirm === null
            ) {
              closeSettings(true);
            }
          });
        } finally {
          cleanupRevision += 1;
        }
      });
    } finally {
      cleanupInProgress = false;
    }
    if (revalidationTriggered) {
      void Promise.resolve()
        .then(() => tick())
        .then(() => {
          if (!destroyed && libraryConfirm?.id === initiatingConfirm.id) {
            focusFirstElement(libraryConfirmDialog);
          }
        });
    }
    return outcome;
  }

  function captureNotesBackupSettingsSession(): NotesBackupSettingsSession {
    return {
      sequence: settingsSequence,
      serverId: activeServer.id,
      baseUrl: activeServer.baseUrl,
      credentialRef: activeServer.credentialRef,
    };
  }

  function isCurrentNotesBackupSettingsSession(session: NotesBackupSettingsSession): boolean {
    return (
      settingsVisible &&
      !destroyed &&
      settingsSequence === session.sequence &&
      activeServer.id === session.serverId &&
      activeServer.baseUrl === session.baseUrl &&
      activeServer.credentialRef === session.credentialRef
    );
  }

  async function getNotesBackupServerContext(session: NotesBackupSettingsSession): Promise<{
    binding: ReadingNotesServerBinding;
    identity: { accountKey?: string | null; libraryFingerprint: string } | undefined;
  } | null> {
    if (!isCurrentNotesBackupSettingsSession(session)) return null;
    const preferences = await getPreferences([SERVER_IDENTITY_BINDING_PREFERENCE_KEY]);
    if (!isCurrentNotesBackupSettingsSession(session)) return null;
    const binding = parseServerIdentityBinding(
      preferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
      session.serverId,
    );
    if (binding?.corrupted) {
      throw new Error(t('notesBackup.error.serverIdentityUnavailable'));
    }
    const identity =
      binding && (binding.accountKey || binding.libraryFingerprint.trim())
        ? { accountKey: binding.accountKey, libraryFingerprint: binding.libraryFingerprint }
        : undefined;
    const { createReadingNotesServerBinding } = await preloadNotesBackup();
    if (!isCurrentNotesBackupSettingsSession(session)) return null;
    const serverBinding = await createReadingNotesServerBinding(session.baseUrl, identity);
    return isCurrentNotesBackupSettingsSession(session)
      ? { binding: serverBinding, identity }
      : null;
  }

  async function loadLibraryNotesBackupItems(
    session: NotesBackupSettingsSession,
  ): Promise<ReadingNotesBookBackup[] | null> {
    if (!isCurrentNotesBackupSettingsSession(session)) return null;
    const { candidateReadingNoteBookIds, collectLibraryReadingNotes } = await preloadNotesBackup();
    if (!isCurrentNotesBackupSettingsSession(session)) return null;
    const [preferences, readingStates, stagedNotes] = await Promise.all([
      getPreferencesByPrefix(
        readingNotePreferencePrefixesForServer(session.serverId, READING_NOTE_PREFERENCE_PREFIXES),
      ),
      getReadingStatesForServer(session.serverId).catch(() => new SvelteMap<string, never>()),
      getStagedReadingNotes(session.serverId).catch(() => []),
    ]);
    if (!isCurrentNotesBackupSettingsSession(session)) return null;
    const candidateIds = new SvelteSet<string>(
      candidateReadingNoteBookIds(preferences, session.serverId),
    );
    for (const bookId of readingStates.keys()) {
      candidateIds.add(bookId);
    }
    if (candidateIds.size === 0 && stagedNotes.length === 0) return [];
    const hydratedById = new SvelteMap<string, BookNoteMetadata>();
    if (!localAccessBlocked) {
      for (const source of [seededBooks, books]) {
        for (const book of source) {
          if (book.serverId === session.serverId && candidateIds.has(book.id)) {
            hydratedById.set(book.id, book);
          }
        }
      }
    }
    const missingIds = [...candidateIds].filter((bookId) => !hydratedById.has(bookId));
    if (missingIds.length > 0) {
      const fetchedMetadata = await getBookNoteMetadata(session.serverId, missingIds);
      if (!isCurrentNotesBackupSettingsSession(session)) return null;
      for (const book of fetchedMetadata) {
        hydratedById.set(book.id, book);
      }
    }
    return collectLibraryReadingNotes(
      preferences,
      [...hydratedById.values()],
      session.serverId,
      readingStates,
      stagedNotes,
    );
  }

  async function hydrateDeleteServerConfirmSavedNotes(
    confirmId: number,
    session: NotesBackupSettingsSession,
  ): Promise<void> {
    try {
      const [preferences, readingStates, stagedNotes] = await Promise.all([
        getPreferencesByPrefix(
          readingNotePreferencePrefixesForServer(
            session.serverId,
            READING_NOTE_PREFERENCE_PREFIXES,
          ),
        ),
        getReadingStatesForServer(session.serverId).catch(() => new SvelteMap()),
        getStagedReadingNotes(session.serverId).catch(() => []),
      ]);
      if (
        destroyed ||
        libraryConfirm?.id !== confirmId ||
        libraryConfirm.kind !== 'delete-server' ||
        (preferences.size === 0 && readingStates.size === 0 && stagedNotes.length === 0)
      ) {
        return;
      }
      let hasSavedNotes = readingStates.size > 0 || stagedNotes.length > 0;
      if (!hasSavedNotes) {
        const { bookIdsWithSavedNotes } = await preloadNotesBackup();
        if (
          destroyed ||
          libraryConfirm?.id !== confirmId ||
          libraryConfirm.kind !== 'delete-server'
        ) {
          return;
        }
        const savedBookIds = bookIdsWithSavedNotes(preferences, session.serverId);
        hasSavedNotes = savedBookIds.size > 0;
      }
      if (hasSavedNotes) {
        libraryConfirm = {
          ...libraryConfirm,
          hasSavedNotes: true,
        };
      }
    } catch {
      // Ignore background note check failures so delete confirmation remains usable.
    }
  }

  async function loadLibraryBackupPreferences(
    collectBackupPreferencesFn: typeof NotesBackupModule.collectBackupPreferences,
  ): Promise<BackupPreferences> {
    const { PORTABLE_STORAGE_PREFERENCE_KEYS } = await preloadNotesBackup();
    const stored = await getPreferences(PORTABLE_STORAGE_PREFERENCE_KEYS).catch(
      () => new SvelteMap<string, string>(),
    );
    return collectBackupPreferencesFn(stored, {
      uiTheme: pendingTheme,
      uiMode: pendingMode,
      locale: getLocalePreference(),
      syncFurthest: String(pendingAutoSync),
      libraryShelf: activeShelf,
      librarySort: sortOrder,
      libraryRatingBadges: String(ratingBadgesEnabled),
      libraryAuthor: authorFilter,
      librarySeries: seriesFilter,
      libraryView: viewMode,
      libraryDownloadedOnly: String(downloadedOnly),
      libraryReadingStatus: readingStatus,
      libraryHideCompleted: String(hidesCompletedBooks(readingStatus)),
    });
  }

  async function applyRestoredAppPreferences(
    preferences: BackupPreferences | undefined,
  ): Promise<void> {
    if (preferences?.reader) {
      hardwareButtonsSequence += 1;
      volumeButtonsEnabled = preferences.reader.volumeButtons;
      invertHardwareButtonsEnabled = preferences.reader.invertHardwareButtons;
    }
    const app = preferences?.app;
    if (!app) return;
    if (typeof app.uiTheme === 'string' && isSkeletonTheme(app.uiTheme)) {
      const nextTheme = app.uiTheme;
      const requestId = ++themeSwitchSequence;
      try {
        const loaded = await loadTheme(nextTheme);
        if (loaded && requestId === themeSwitchSequence && !destroyed) {
          appearanceError = '';
          pendingTheme = nextTheme;
          onThemeChange(nextTheme);
        }
      } catch {
        // Leave current theme active if stylesheet chunk fails to load.
      }
    }
    if (destroyed) return;
    if (app.uiMode === 'light' || app.uiMode === 'dark') {
      pendingMode = app.uiMode;
      onModeChange(app.uiMode);
    }
    if (typeof app.locale === 'string') {
      const requestId = ++localeSwitchSequence;
      const nextLocale = normalizeLocalePreference(app.locale);
      await setLocalePreference(nextLocale).catch(() => false);
      if (requestId !== localeSwitchSequence || destroyed) return;
    }
    if (typeof app.reopenLastBook === 'string') {
      reopenLastBookEnabled = parseReopenLastBookSetting(app.reopenLastBook);
    }
    if (typeof app.libraryRatingBadges === 'string') {
      ratingBadgesEnabled = parseRatingBadgesSetting(app.libraryRatingBadges);
    }
    if (typeof app.syncFurthest === 'string') {
      pendingAutoSync = app.syncFurthest === 'true';
    }
    if (typeof app.libraryShelf === 'string') {
      activeShelf = parseShelfPreference(app.libraryShelf);
    }
    if (typeof app.librarySort === 'string') {
      sortOrder = parseSortOrder(app.librarySort, activeShelf);
    }
    if (typeof app.libraryAuthor === 'string') {
      authorFilter = app.libraryAuthor.trim();
    }
    if (typeof app.librarySeries === 'string') {
      seriesFilter = app.librarySeries.trim();
    }
    if (typeof app.libraryView === 'string') {
      viewMode = parseViewMode(app.libraryView);
    }
    if (typeof app.libraryDownloadedOnly === 'string') {
      downloadedOnly = parseBooleanPreference(app.libraryDownloadedOnly, false);
    }
    if (
      typeof app.libraryReadingStatus === 'string' ||
      typeof app.libraryHideCompleted === 'string'
    ) {
      readingStatus = resolveReadingStatusPreference(
        app.libraryReadingStatus,
        app.libraryHideCompleted,
      ).filter;
    }
    if (
      !loading &&
      (typeof app.libraryShelf === 'string' ||
        typeof app.libraryAuthor === 'string' ||
        typeof app.librarySeries === 'string')
    ) {
      // Validate restored catalog choices the way launch does, so a shelf or filter that does
      // not exist in this library cannot hide every book. A refresh in flight validates them
      // when it ends.
      clearUnavailableFacets({ includeShelf: !refreshing });
    }
  }

  async function exportBackupFromDeleteServerConfirm(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'delete-server' }>,
  ): Promise<boolean> {
    const session = captureNotesBackupSettingsSession();
    if (libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'delete-server') {
      libraryConfirm = {
        ...libraryConfirm,
        error: undefined,
        backupMessage: undefined,
      };
    }
    try {
      const [
        {
          collectBackupPreferences,
          copyTextWithExecFallback,
          createNotesExportFileName,
          serializeReadingNotesBackup,
        },
        { exportTextDocument },
      ] = await Promise.all([preloadNotesBackup(), preloadDocumentExport()]);
      const [items, backupPreferences] = await Promise.all([
        loadLibraryNotesBackupItems(session),
        loadLibraryBackupPreferences(collectBackupPreferences),
      ]);
      if (!items || (items.length === 0 && !backupPreferences)) {
        if (
          libraryConfirm?.id === initiatingConfirm.id &&
          libraryConfirm.kind === 'delete-server'
        ) {
          libraryConfirm = {
            ...libraryConfirm,
            backupMessage: t('notesBackup.emptyLibrary'),
          };
        }
        return false;
      }
      const context = await getNotesBackupServerContext(session);
      if (!context) return false;
      const content = serializeReadingNotesBackup(
        items,
        context.binding,
        undefined,
        backupPreferences,
      );
      let statusMessage = '';
      try {
        const outcome = await exportTextDocument({
          fileName: createNotesExportFileName('json'),
          content,
          mimeType: 'application/json',
        });
        if (outcome.kind === 'saved') {
          statusMessage = t('notesBackup.savedJson', { filename: outcome.fileName });
        } else if (outcome.kind === 'downloaded') {
          statusMessage = t('notesBackup.downloaded');
        }
      } catch {
        const copied = await copyTextWithExecFallback(content);
        if (copied) {
          statusMessage = t('notesBackup.copied');
        } else {
          notesBackupFallback = content;
          statusMessage = t('notesBackup.copyFallback');
        }
      }
      if (
        statusMessage &&
        libraryConfirm?.id === initiatingConfirm.id &&
        libraryConfirm.kind === 'delete-server'
      ) {
        notesBackupMessage = statusMessage;
        libraryConfirm = {
          ...libraryConfirm,
          backupMessage: statusMessage,
        };
      }
    } catch (cause) {
      if (libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'delete-server') {
        libraryConfirm = {
          ...libraryConfirm,
          error:
            cause instanceof Error &&
            (cause.message === t('notesBackup.error.tooLarge') ||
              cause.message === t('notesBackup.error.serverIdentityUnavailable'))
              ? cause.message
              : t('notesBackup.readFailed'),
        };
      }
    }
    return false;
  }

  async function runNotesBackupAction(
    options: {
      opener: HTMLElement | null;
      fallbackFocus: () => HTMLElement | null;
    },
    action: () => Promise<void>,
  ): Promise<void> {
    if (notesBackupBusy) return;
    const session = captureNotesBackupSettingsSession();
    const hadSettingsFocus =
      typeof document !== 'undefined' &&
      Boolean(
        settingsDialog && document.activeElement && settingsDialog.contains(document.activeElement),
      );
    if (hadSettingsFocus) {
      settingsDialog?.focus();
    }
    notesBackupBusy = true;
    try {
      await action();
    } finally {
      notesBackupBusy = false;
      replayDeferredSync();
      if (
        !destroyed &&
        settingsVisible &&
        settingsSequence === session.sequence &&
        libraryConfirm === null
      ) {
        restoreModalFocus(options.opener, () => options.fallbackFocus() ?? settingsDialog);
      }
    }
  }

  async function exportLibraryNotesBackup(
    copy = false,
    opener: HTMLElement | null = activeElement(),
  ): Promise<void> {
    if (!includeNotesInBackup && !includePreferencesInBackup) return;
    await runNotesBackupAction(
      {
        opener: opener ?? activeElement(),
        fallbackFocus: () => settingsDialog,
      },
      async () => {
        const session = captureNotesBackupSettingsSession();
        const exportNotes = includeNotesInBackup;
        const exportPreferences = includePreferencesInBackup;
        notesBackupMessage = '';
        notesBackupError = '';
        notesBackupFallback = '';
        lastRestoreSummary = null;
        if (libraryConfirm?.kind === 'notes-backup-mismatch') {
          libraryConfirm = null;
        }
        try {
          const [
            {
              collectBackupPreferences,
              copyTextWithExecFallback,
              createNotesExportFileName,
              serializeReadingNotesBackup,
            },
            documentExportMod,
          ] = await Promise.all([
            preloadNotesBackup(),
            copy ? Promise.resolve(null) : preloadDocumentExport(),
          ]);
          if (!isCurrentNotesBackupSettingsSession(session)) return;
          const [items, backupPreferences] = await Promise.all([
            exportNotes ? loadLibraryNotesBackupItems(session) : Promise.resolve([]),
            exportPreferences
              ? loadLibraryBackupPreferences(collectBackupPreferences)
              : Promise.resolve(undefined),
          ]);
          if (!items || !isCurrentNotesBackupSettingsSession(session)) return;
          if (items.length === 0 && !backupPreferences) {
            notesBackupMessage = t('notesBackup.emptyLibrary');
            return;
          }
          const context = await getNotesBackupServerContext(session);
          if (!context || !isCurrentNotesBackupSettingsSession(session)) return;
          const content = serializeReadingNotesBackup(
            items,
            context.binding,
            undefined,
            backupPreferences,
          );
          if (copy) {
            const copied = await copyTextWithExecFallback(content);
            if (!isCurrentNotesBackupSettingsSession(session)) return;
            if (copied) {
              notesBackupMessage = t('notesBackup.copied');
            } else {
              notesBackupMessage = t('notesBackup.copyFallback');
              notesBackupFallback = content;
            }
            return;
          }
          try {
            const outcome = await documentExportMod!.exportTextDocument({
              fileName: createNotesExportFileName('json'),
              content,
              mimeType: 'application/json',
            });
            if (!isCurrentNotesBackupSettingsSession(session)) return;
            if (outcome.kind === 'saved') {
              notesBackupMessage = t('notesBackup.savedJson', { filename: outcome.fileName });
            } else if (outcome.kind === 'downloaded') {
              notesBackupMessage = t('notesBackup.downloaded');
            }
          } catch {
            const copied = await copyTextWithExecFallback(content);
            if (!isCurrentNotesBackupSettingsSession(session)) return;
            if (copied) {
              notesBackupMessage = t('notesBackup.copied');
            } else {
              notesBackupMessage = t('notesBackup.copyFallback');
              notesBackupFallback = content;
            }
          }
        } catch (cause) {
          if (isCurrentNotesBackupSettingsSession(session)) {
            notesBackupError =
              cause instanceof Error &&
              (cause.message === t('notesBackup.error.tooLarge') ||
                cause.message === t('notesBackup.error.serverIdentityUnavailable'))
                ? cause.message
                : t('notesBackup.readFailed');
          }
        }
      },
    );
  }

  async function exportLibraryNotesMarkdown(
    opener: HTMLElement | null = activeElement(),
  ): Promise<void> {
    await runNotesBackupAction(
      {
        opener: opener ?? activeElement(),
        fallbackFocus: () => settingsDialog,
      },
      async () => {
        const session = captureNotesBackupSettingsSession();
        notesBackupMessage = '';
        notesBackupError = '';
        notesBackupFallback = '';
        lastRestoreSummary = null;
        if (libraryConfirm?.kind === 'notes-backup-mismatch') {
          libraryConfirm = null;
        }
        try {
          const [
            { copyTextWithExecFallback, createNotesExportFileName, libraryReadingNotesMarkdown },
            { exportTextDocument },
          ] = await Promise.all([preloadNotesBackup(), preloadDocumentExport()]);
          if (!isCurrentNotesBackupSettingsSession(session)) return;
          const items = await loadLibraryNotesBackupItems(session);
          if (!items || !isCurrentNotesBackupSettingsSession(session)) return;
          const markdownItems = items.filter(
            (item) => item.bookmarks.length > 0 || item.annotations.length > 0,
          );
          if (markdownItems.length === 0) {
            notesBackupMessage = t('notesBackup.emptyLibrary');
            return;
          }
          const content = libraryReadingNotesMarkdown(markdownItems, {
            locale: getResolvedLocale(),
            heading: t('notesBackup.markdownHeading'),
            bookmarksHeading: t('reader.bookmarks.title'),
            defaultChapter: t('reader.annotations.savedTitle'),
          });
          try {
            const outcome = await exportTextDocument({
              fileName: createNotesExportFileName('md'),
              content,
              mimeType: 'text/markdown',
            });
            if (!isCurrentNotesBackupSettingsSession(session)) return;
            if (outcome.kind === 'saved') {
              notesBackupMessage = t('notesBackup.savedMarkdown', { filename: outcome.fileName });
            } else if (outcome.kind === 'downloaded') {
              notesBackupMessage = t('notesBackup.downloadedMarkdown');
            }
          } catch {
            const copied = await copyTextWithExecFallback(content);
            if (!isCurrentNotesBackupSettingsSession(session)) return;
            if (copied) {
              notesBackupMessage = t('notesBackup.markdownCopied');
            } else {
              notesBackupMessage = t('notesBackup.copyFallback');
              notesBackupFallback = content;
            }
          }
        } catch {
          if (isCurrentNotesBackupSettingsSession(session)) {
            notesBackupError = t('notesBackup.readFailed');
          }
        }
      },
    );
  }

  function selectNotesBackupOutput(): void {
    const field = document.querySelector<HTMLTextAreaElement>('#turnleaf-notes-backup-output');
    field?.focus();
    field?.select();
  }

  const MAX_RESTORE_SUMMARY_ITEMS = 10;

  function formatRestoreSummaryHeading(
    bookCount: number,
    positionCount: number,
    restoredPreferences = false,
  ): string {
    if (bookCount === 0 && restoredPreferences) {
      return t('notesBackup.summaryPreferencesOnlyHeading');
    }
    if (positionCount <= 0) {
      return bookCount === 1
        ? t('notesBackup.summaryHeadingBooksOnlyOne', { count: bookCount })
        : t('notesBackup.summaryHeadingBooksOnlyOther', { count: bookCount });
    }
    if (bookCount === 1) {
      return positionCount === 1
        ? t('notesBackup.summaryHeadingWithPositionsOneBookOnePos', {
            books: bookCount,
            positions: positionCount,
          })
        : t('notesBackup.summaryHeadingWithPositionsOneBookOtherPos', {
            books: bookCount,
            positions: positionCount,
          });
    }
    return positionCount === 1
      ? t('notesBackup.summaryHeadingWithPositionsOtherBookOnePos', {
          books: bookCount,
          positions: positionCount,
        })
      : t('notesBackup.summaryHeadingWithPositionsOtherBookOtherPos', {
          books: bookCount,
          positions: positionCount,
        });
  }

  function formatRestoreSummaryBookTitle(book: RestoredBackupBookSummary): string {
    if (book.series && (!book.fileName || book.title !== book.fileName)) {
      return `${book.series} · ${book.title}`;
    }
    return book.title;
  }

  function formatRestoreSummaryBookSubtitle(book: RestoredBackupBookSummary): string {
    const parts: string[] = [];
    if (book.series && book.fileName && book.title === book.fileName) {
      parts.push(book.series);
    }
    if (book.author) {
      parts.push(book.author);
    }
    if (book.noteCount > 0) {
      parts.push(
        book.noteCount === 1
          ? t('notesBackup.summaryNoteCountOne', { count: 1 })
          : t('notesBackup.summaryNoteCountOther', { count: book.noteCount }),
      );
    }
    if (book.restoredPosition && book.chapterLabel) {
      parts.push(book.chapterLabel);
    }
    if (book.restoredPosition && typeof book.readingPercentage === 'number') {
      parts.push(`${Math.round(book.readingPercentage * 100)}%`);
    }
    return parts.join(' · ');
  }

  function formatNotesBackupRestoredMessage(
    count: number,
    skipped: number,
    restoredPreferences = false,
  ): string {
    if (restoredPreferences) {
      if (count === 0) {
        return t('notesBackup.restoredPreferencesOnly');
      }
      if (skipped > 0) {
        return count === 1
          ? t('notesBackup.restoredBooksAndPreferencesWithSkippedOne', { count, skipped })
          : t('notesBackup.restoredBooksAndPreferencesWithSkippedOther', { count, skipped });
      }
      return count === 1
        ? t('notesBackup.restoredBooksAndPreferencesOne', { count })
        : t('notesBackup.restoredBooksAndPreferencesOther', { count });
    }
    if (skipped > 0) {
      return count === 1
        ? t('notesBackup.restoredWithSkippedOne', { count, skipped })
        : t('notesBackup.restoredWithSkippedOther', { count, skipped });
    }
    return count === 1
      ? t('notesBackup.restoredOne', { count })
      : t('notesBackup.restoredOther', { count });
  }

  async function refreshBooksAfterNotesBackupRestore(
    session: NotesBackupSettingsSession,
    matchedBookIds: readonly string[],
    restoredBooks: readonly RestoredBackupBookSummary[],
  ): Promise<boolean> {
    if (matchedBookIds.length === 0) return true;
    const matchedIdSet = new SvelteSet(matchedBookIds);
    const restoredById = new SvelteMap<string, RestoredBackupBookSummary>();
    for (const entry of restoredBooks) {
      restoredById.set(entry.bookId, entry);
    }
    const presentIds = new SvelteSet<string>();
    let changedInMemory = false;
    const nextBooks = books.map((item) => {
      presentIds.add(item.id);
      if (!matchedIdSet.has(item.id)) return item;
      const restored = restoredById.get(item.id);
      const nextPercentage =
        restored?.restoredPosition && typeof restored.readingPercentage === 'number'
          ? restored.readingPercentage
          : item.localPercentage;
      const nextActiveLocator =
        restored?.restoredPosition && typeof restored.readingPercentage === 'number'
          ? restored.readingPercentage < 1
          : item.hasActiveLocator;
      if (
        !item.hasLocalData ||
        nextPercentage !== item.localPercentage ||
        nextActiveLocator !== item.hasActiveLocator
      ) {
        changedInMemory = true;
        return {
          ...item,
          hasLocalData: true,
          ...(nextPercentage !== undefined ? { localPercentage: nextPercentage } : {}),
          ...(nextActiveLocator !== undefined ? { hasActiveLocator: nextActiveLocator } : {}),
        };
      }
      return item;
    });
    if (changedInMemory) {
      setCatalogBooks(nextBooks);
    }
    const missingIds = matchedBookIds.filter((id) => !presentIds.has(id));
    if (missingIds.length === 0) return true;
    const fetchedBooks = await getBooks(session.serverId, {
      ids: missingIds,
      includeDescription: false,
    });
    if (!isCurrentNotesBackupSettingsSession(session)) return false;
    if (fetchedBooks.length === 0) return true;
    const existingDescriptions = new SvelteMap<string, string | null>();
    for (const item of books) {
      if (item.descriptionHtml !== null) {
        existingDescriptions.set(item.id, item.descriptionHtml);
      }
    }
    const fetchedById = new SvelteMap<string, BookRecord>();
    for (const item of fetchedBooks) {
      const cachedDescription = existingDescriptions.get(item.id);
      fetchedById.set(
        item.id,
        cachedDescription !== undefined && item.descriptionHtml === null
          ? { ...item, descriptionHtml: cachedDescription }
          : item,
      );
    }
    const merged: BookRecord[] = books.map((item) => fetchedById.get(item.id) ?? item);
    const mergedIds = new SvelteSet(merged.map((item) => item.id));
    for (const item of fetchedById.values()) {
      if (!mergedIds.has(item.id)) {
        merged.push(item);
      }
    }
    setCatalogBooks(mergeConcurrentDownloads(merged));
    return true;
  }

  async function applyNotesBackupRestore(
    backup: ReadingNotesBackup,
    session: NotesBackupSettingsSession,
    options: {
      stageUnmatchedBooks: boolean;
      allowLocalCoordinateFallback?: boolean;
      restoreNotes?: boolean;
      restorePreferences?: boolean;
    },
  ): Promise<void> {
    const { hasBackupPreferences, hasPotentialServerNotesBooks } = await preloadNotesBackup();
    if (!isCurrentNotesBackupSettingsSession(session)) return;
    const wantNotes = (options.restoreNotes ?? includeNotesInBackup) && backup.books.length > 0;
    const wantPreferences =
      (options.restorePreferences ?? includePreferencesInBackup) &&
      hasBackupPreferences(backup.preferences);
    if (!wantNotes && !wantPreferences) {
      notesBackupMessage = t('notesBackup.emptyBackup');
      return;
    }
    const effectiveBackup: ReadingNotesBackup = {
      ...backup,
      books: wantNotes ? backup.books : [],
      ...(wantPreferences && backup.preferences ? { preferences: backup.preferences } : {}),
    };
    if (
      wantNotes &&
      options.stageUnmatchedBooks &&
      !hasPotentialServerNotesBooks(effectiveBackup, session.serverId) &&
      !wantPreferences
    ) {
      notesBackupError = t('notesBackup.error.noMatchingBooks');
      return;
    }
    while (syncWork) {
      cancelProgressFlush(session.serverId);
      await syncWork;
    }
    if (!isCurrentNotesBackupSettingsSession(session)) return;
    let matchedBookIds: readonly string[] = [];
    const {
      matchedBookCount,
      stagedBookCount,
      skippedBookCount,
      restoredPositionCount = 0,
      restoredBooks = [],
      restoredPreferences = false,
    } = await restoreReadingNotesBackupForCatalog(
      effectiveBackup,
      session.serverId,
      () => isCurrentNotesBackupSettingsSession(session),
      {
        stageUnmatchedBooks: options.stageUnmatchedBooks,
        includeSummary: true,
        restorePreferences: wantPreferences,
        ...(options.allowLocalCoordinateFallback ? { allowLocalCoordinateFallback: true } : {}),
        onMatchedBookIds: (bookIds) => {
          matchedBookIds = bookIds;
        },
      },
    );
    if (!isCurrentNotesBackupSettingsSession(session)) return;
    const restoredBookCount = matchedBookCount + stagedBookCount;
    if (restoredBookCount === 0 && !restoredPreferences) {
      notesBackupError =
        options.stageUnmatchedBooks && skippedBookCount > 0
          ? t('notesBackup.error.noSyncedMatchingBooks', { skipped: skippedBookCount })
          : t('notesBackup.error.noMatchingBooks');
      return;
    }
    if (restoredPreferences) {
      await applyRestoredAppPreferences(effectiveBackup.preferences);
      if (!isCurrentNotesBackupSettingsSession(session)) return;
    }
    if (matchedBookCount > 0 && !localAccessBlocked) {
      const refreshed = await refreshBooksAfterNotesBackupRestore(
        session,
        matchedBookIds,
        restoredBooks,
      );
      if (!refreshed) return;
    }
    if ((matchedBookCount > 0 || restoredPositionCount > 0) && !localAccessBlocked) {
      await refreshSyncStatus();
      if (!isCurrentNotesBackupSettingsSession(session)) return;
    }
    notesBackupMessage = formatNotesBackupRestoredMessage(
      restoredBookCount,
      skippedBookCount,
      restoredPreferences,
    );
    lastRestoreSummary = {
      matchedBookCount,
      stagedBookCount,
      skippedBookCount,
      restoredPositionCount,
      restoredBooks,
      ...(restoredPreferences ? { restoredPreferences: true } : {}),
    };
    invalidateHighlightsCache();
    if (activeShelf === 'highlights') {
      void ensureHighlightsLoaded(true);
    } else {
      void refreshSavedHighlightCount();
    }
    pasteRestoreText = '';
    showPasteRestore = false;
  }

  async function confirmPendingNotesBackupRestore(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'notes-backup-mismatch' }>,
  ): Promise<boolean> {
    if (notesBackupBusy) return false;
    const activeConfirm =
      libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'notes-backup-mismatch'
        ? libraryConfirm
        : initiatingConfirm;
    if (!isCurrentNotesBackupSettingsSession(activeConfirm.session)) {
      if (libraryConfirm?.id === activeConfirm.id) {
        libraryConfirm = null;
      }
      replayDeferredSync();
      return false;
    }
    notesBackupBusy = true;
    notesBackupMessage = '';
    notesBackupError = '';
    lastRestoreSummary = null;
    try {
      const { isStartupRecoveryReadingNotesBackup } = await preloadNotesBackup();
      if (!isCurrentNotesBackupSettingsSession(activeConfirm.session)) return false;
      const allowLocalCoordinateFallback = await isStartupRecoveryReadingNotesBackup(
        activeConfirm.backup,
      );
      if (!isCurrentNotesBackupSettingsSession(activeConfirm.session)) return false;
      await applyNotesBackupRestore(activeConfirm.backup, activeConfirm.session, {
        stageUnmatchedBooks: false,
        allowLocalCoordinateFallback,
      });
    } catch (cause) {
      if (isCurrentNotesBackupSettingsSession(activeConfirm.session)) {
        notesBackupError = cause instanceof Error ? cause.message : t('notesBackup.restoreFailed');
      }
    } finally {
      notesBackupBusy = false;
      if (libraryConfirm?.id === activeConfirm.id) {
        libraryConfirm = null;
      }
      replayDeferredSync();
      if (settingsVisible) {
        restoreModalFocus(
          activeConfirm.opener,
          () =>
            (activeConfirm.fromPaste ? pasteRestoreToggleButton : restoreFileBackupButton) ??
            settingsDialog,
        );
      }
    }
    return true;
  }

  async function restoreNotesFromRawJsonLocked(
    raw: string,
    session: NotesBackupSettingsSession,
    fromPaste: boolean,
    restoreOpener: HTMLElement | null,
  ): Promise<void> {
    if (!isCurrentNotesBackupSettingsSession(session)) return;
    notesBackupMessage = '';
    notesBackupError = '';
    lastRestoreSummary = null;
    if (libraryConfirm?.kind === 'notes-backup-mismatch') {
      libraryConfirm = null;
    }
    try {
      const {
        hasBackupPreferences,
        isCompatibleReadingNotesBackupServer,
        parseReadingNotesBackup,
      } = await preloadNotesBackup();
      if (!isCurrentNotesBackupSettingsSession(session)) return;
      const backup = parseReadingNotesBackup(raw);
      const wantNotes = includeNotesInBackup && backup.books.length > 0;
      const wantPreferences =
        includePreferencesInBackup && hasBackupPreferences(backup.preferences);
      if (!wantNotes && !wantPreferences) {
        notesBackupMessage = t('notesBackup.emptyBackup');
        return;
      }
      if (!wantNotes && wantPreferences) {
        await applyNotesBackupRestore(backup, session, {
          stageUnmatchedBooks: false,
          restoreNotes: false,
          restorePreferences: true,
        });
        return;
      }
      const context = await getNotesBackupServerContext(session);
      if (!context || !isCurrentNotesBackupSettingsSession(session)) return;
      const compatible = await isCompatibleReadingNotesBackupServer(
        backup,
        session.baseUrl,
        context.identity,
      );
      if (!isCurrentNotesBackupSettingsSession(session)) return;
      if (!compatible) {
        libraryConfirm = {
          id: ++libraryConfirmSequence,
          kind: 'notes-backup-mismatch',
          backup,
          session,
          fromPaste,
          opener: restoreOpener,
        };
        return;
      }
      await applyNotesBackupRestore(backup, session, {
        stageUnmatchedBooks: true,
        restoreNotes: wantNotes,
        restorePreferences: wantPreferences,
      });
    } catch (cause) {
      if (isCurrentNotesBackupSettingsSession(session)) {
        notesBackupError = cause instanceof Error ? cause.message : t('notesBackup.restoreFailed');
      }
    }
  }

  async function restoreNotesFromRawJson(
    raw: string,
    session = captureNotesBackupSettingsSession(),
    fromPaste = false,
    opener: HTMLElement | null = activeElement(),
  ): Promise<void> {
    if (!isCurrentNotesBackupSettingsSession(session)) return;
    const restoreOpener = opener ?? activeElement();
    await runNotesBackupAction(
      {
        opener: restoreOpener,
        fallbackFocus: () =>
          (fromPaste ? pasteRestoreToggleButton : restoreFileBackupButton) ?? settingsDialog,
      },
      async () => {
        await restoreNotesFromRawJsonLocked(raw, session, fromPaste, restoreOpener);
      },
    );
  }

  function formatAndroidNotesImportError(messageText: string): string {
    return /5\s*MiB|too large/i.test(messageText)
      ? t('notesBackup.error.tooLarge')
      : t('notesBackup.fileReadFailed');
  }

  function dismissRestoredExportError(event: MouseEvent): void {
    const currentActive = activeElement();
    const shouldRestoreFocus =
      !currentActive || currentActive === document.body || currentActive === event.currentTarget;
    restoredExportError = '';
    if (shouldRestoreFocus) {
      void tick().then(() => {
        if (destroyed) return;
        const entry = libraryMain?.querySelector<HTMLElement>('[data-view-focus]');
        if (entry) focusViewEntry(entry);
      });
    }
  }

  function requiresSettingsForRestoredTransfer(event: RestoredTransferEvent): boolean {
    if (event.methodName === 'importJsonDocument') {
      return !event.success || (event.data.imported && typeof event.data.content === 'string');
    }
    return !event.success && event.methodName !== 'exportText';
  }

  function hasRestoredTransferOverlayConflict(): boolean {
    return Boolean(reading || actionMenuBook || conflict || libraryConfirm);
  }

  function scrollNotesBackupIntoView(includeAlert = false): void {
    const behavior: ScrollBehavior = isReducedMotionActive() ? 'auto' : 'smooth';
    notesBackupSection?.scrollIntoView?.({ behavior, block: 'nearest' });
    if (includeAlert) {
      notesBackupAlertElement?.scrollIntoView?.({ behavior, block: 'nearest' });
    }
  }

  async function applyRestoredTransferEvent(event: RestoredTransferEvent): Promise<void> {
    if (destroyed) return;

    if (event.methodName === 'importJsonDocument') {
      if (event.success) {
        if (!event.data.imported || typeof event.data.content !== 'string') {
          return;
        }
        const openedSettings = !settingsVisible;
        if (openedSettings) {
          openSettings();
        }
        const session = captureNotesBackupSettingsSession();
        if (openedSettings) {
          await tick();
          if (destroyed || !isCurrentNotesBackupSettingsSession(session)) return;
        }
        scrollNotesBackupIntoView(false);
        const opener = restoreFileBackupButton ?? settingsDialog ?? activeElement();
        await restoreNotesFromRawJson(event.data.content, session, false, opener);
        if (
          !destroyed &&
          isCurrentNotesBackupSettingsSession(session) &&
          libraryConfirm === null &&
          (notesBackupError || notesBackupMessage)
        ) {
          await tick();
          if (destroyed || !isCurrentNotesBackupSettingsSession(session)) return;
          scrollNotesBackupIntoView(Boolean(notesBackupError));
        }
        return;
      }

      const openedSettings = !settingsVisible;
      if (openedSettings) {
        openSettings();
      }
      const session = captureNotesBackupSettingsSession();
      if (!openedSettings && notesBackupError) {
        notesBackupError = '';
      }
      await tick();
      if (destroyed || !isCurrentNotesBackupSettingsSession(session)) return;
      notesBackupMessage = '';
      lastRestoreSummary = null;
      notesBackupError = formatAndroidNotesImportError(event.errorMessage);
      await tick();
      if (destroyed || !isCurrentNotesBackupSettingsSession(session)) return;
      scrollNotesBackupIntoView(true);
      if (libraryConfirm === null && restoreFileBackupButton && !restoreFileBackupButton.disabled) {
        restoreFileBackupButton.focus({ preventScroll: true });
      }
      return;
    }

    if (event.success) {
      if (!event.data.exported) {
        return;
      }
      restoredExportError = '';
      let status: string;
      if (event.methodName === 'exportText') {
        const filename = event.data.fileName || 'turnleaf-diagnostics.txt';
        status = t('diagnostics.savedToDocuments', { filename });
      } else if (
        event.methodName === 'exportMarkdown' ||
        (event.data.fileName && /\.md$/i.test(event.data.fileName))
      ) {
        const filename = event.data.fileName || 'turnleaf-notes.md';
        status = t('notesBackup.savedMarkdown', { filename });
      } else {
        const filename = event.data.fileName || 'turnleaf-notes-backup.json';
        status = t('notesBackup.savedJson', { filename });
      }
      setMessage(status);
      if (settingsVisible && event.methodName !== 'exportText') {
        notesBackupError = '';
        notesBackupMessage = status;
      }
      return;
    }

    if (event.methodName === 'exportText') {
      restoredExportError = t('diagnostics.exportFailed');
      return;
    }

    const openedSettings = !settingsVisible;
    if (openedSettings) {
      openSettings();
    }
    const session = captureNotesBackupSettingsSession();
    if (!openedSettings && notesBackupError) {
      notesBackupError = '';
    }
    await tick();
    if (destroyed || !isCurrentNotesBackupSettingsSession(session)) return;
    notesBackupMessage = '';
    lastRestoreSummary = null;
    notesBackupError = t('notesBackup.exportFailed');
    await tick();
    if (destroyed || !isCurrentNotesBackupSettingsSession(session)) return;
    scrollNotesBackupIntoView(true);
  }

  async function drainPendingRestoredTransferEvents(): Promise<void> {
    if (destroyed || drainingRestoredTransferEvents) return;
    drainingRestoredTransferEvents = true;
    try {
      while (!destroyed && pendingRestoredTransferEvents.length > 0) {
        const nextEvent = pendingRestoredTransferEvents[0];
        if (!nextEvent) break;
        if (
          requiresSettingsForRestoredTransfer(nextEvent) &&
          hasRestoredTransferOverlayConflict()
        ) {
          break;
        }
        pendingRestoredTransferEvents.shift();
        pendingRestoredTransferCount = pendingRestoredTransferEvents.length;
        await applyRestoredTransferEvent(nextEvent);
      }
    } finally {
      drainingRestoredTransferEvents = false;
      pendingRestoredTransferCount = pendingRestoredTransferEvents.length;
    }
  }

  function handleRestoredTransferEvent(event: RestoredTransferEvent): void | Promise<void> {
    if (destroyed) return;
    pendingRestoredTransferEvents.push(event);
    pendingRestoredTransferCount = pendingRestoredTransferEvents.length;
    if (
      drainingRestoredTransferEvents ||
      (requiresSettingsForRestoredTransfer(event) && hasRestoredTransferOverlayConflict())
    ) {
      return;
    }
    return drainPendingRestoredTransferEvents();
  }

  $effect(() => {
    const blocked = Boolean(reading || actionMenuBook || conflict || libraryConfirm);
    const pendingCount = pendingRestoredTransferCount;
    if (destroyed || blocked || pendingCount === 0) return;
    untrack(() => {
      void drainPendingRestoredTransferEvents();
    });
  });

  function openNotesBackupRestorePicker(opener?: HTMLElement | null): void {
    if (notesBackupBusy) return;
    if (
      Capacitor.isNativePlatform() &&
      Capacitor.getPlatform() === 'android' &&
      typeof AppPrivateTransfer.importJsonDocument === 'function'
    ) {
      void pickAndroidNotesBackupFile(opener ?? restoreFileBackupButton ?? activeElement());
      return;
    }
    notesBackupFileInput?.click();
  }

  async function pickAndroidNotesBackupFile(
    opener: HTMLElement | null = restoreFileBackupButton ?? activeElement(),
  ): Promise<void> {
    const restoreOpener = opener ?? restoreFileBackupButton ?? activeElement();
    await runNotesBackupAction(
      {
        opener: restoreOpener,
        fallbackFocus: () => restoreFileBackupButton ?? settingsDialog,
      },
      async () => {
        const session = captureNotesBackupSettingsSession();
        notesBackupMessage = '';
        notesBackupError = '';
        try {
          const picked = await AppPrivateTransfer.importJsonDocument!();
          if (!isCurrentNotesBackupSettingsSession(session)) return;
          if (!picked.imported || typeof picked.content !== 'string') return;
          await restoreNotesFromRawJsonLocked(picked.content, session, false, restoreOpener);
        } catch (cause) {
          if (isCurrentNotesBackupSettingsSession(session)) {
            const messageText = cause instanceof Error ? cause.message : '';
            notesBackupError = formatAndroidNotesImportError(messageText);
          }
        }
      },
    );
  }

  async function handleNotesBackupFileSelected(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const session = captureNotesBackupSettingsSession();
    const restoreOpener = restoreFileBackupButton ?? activeElement();
    await runNotesBackupAction(
      {
        opener: restoreOpener,
        fallbackFocus: () => restoreFileBackupButton ?? settingsDialog,
      },
      async () => {
        notesBackupMessage = '';
        notesBackupError = '';
        try {
          const raw = await file.text();
          if (!isCurrentNotesBackupSettingsSession(session)) return;
          await restoreNotesFromRawJsonLocked(raw, session, false, restoreOpener);
        } catch {
          if (isCurrentNotesBackupSettingsSession(session)) {
            notesBackupError = t('notesBackup.fileReadFailed');
          }
        }
      },
    );
  }

  async function clearCache(): Promise<void> {
    cancelCoverLoading();
    sharedCoverLoader.retain(new Set());
    await sharedCoverLoader.waitForIdle();
    if (destroyed) return;
    await clearCoverCache();
    if (destroyed) return;
    coverCacheStorageSequence += 1;
    coverCacheStorageBytes = 0;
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

  async function updateMode(next: UiModePreference): Promise<void> {
    pendingMode = next;
    onModeChange(next);
    await setPreference('uiMode', next);
  }

  async function updateLocale(event: Event): Promise<void> {
    const select = event.currentTarget as HTMLSelectElement;
    const requestId = ++localeSwitchSequence;
    const next = normalizeLocalePreference(select.value);
    const applied = await setLocalePreference(next);
    if (requestId !== localeSwitchSequence || destroyed) return;
    if (!applied) {
      select.value = getLocalePreference();
      return;
    }
    await setPreference(LOCALE_PREFERENCE_KEY, next);
  }

  async function updateAutoSync(next: boolean): Promise<void> {
    pendingAutoSync = next;
    await setPreference('syncFurthest', String(next));
  }

  async function updateApiKey(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (
      replacingApiKey ||
      savingServerAddress ||
      transitioningConnection ||
      deletingServer ||
      retryingCredentialCleanup
    ) {
      return;
    }
    settingsErrorCause = null;
    replacingApiKey = true;
    const startingServer = activeServer;
    let postRotateGeneration: number | null = null;
    try {
      const nextKey = replacementApiKey.trim();
      if (!nextKey) throw new SettingsMessageError('settings.error.enterNewKey');
      if (!(await networkAvailable({ manual: true }))) {
        throw new SettingsMessageError('settings.error.updateApiKeyOffline');
      }

      const verifyTransport = createManualConnectionProbeGuard(startingServer.credentialRef);

      const disconnectAtStart = disconnectRevision;
      const testController = new AbortController();
      apiKeyTestController = testController;
      let result: Awaited<ReturnType<typeof verifyKavitaConnection>>;
      let nextAccountIdentity: Awaited<ReturnType<typeof probeKavitaAccountIdentity>>;
      try {
        result = await verifyKavitaConnection(
          startingServer.baseUrl,
          nextKey,
          testController.signal,
          'settings.error.noBookLibraries',
          verifyTransport,
        );
        nextAccountIdentity = await probeKavitaAccountIdentity(
          startingServer.baseUrl,
          nextKey,
          testController.signal,
          verifyTransport,
        );
        if (
          testController.signal.aborted ||
          disconnectRevision !== disconnectAtStart ||
          reachability.offline
        ) {
          throw new SettingsMessageError('settings.error.updateApiKeyOffline');
        }
      } catch (cause) {
        if (
          testController.signal.aborted ||
          disconnectRevision !== disconnectAtStart ||
          reachability.offline
        ) {
          throw new SettingsMessageError('settings.error.updateApiKeyOffline', { cause });
        }
        throw cause;
      } finally {
        if (apiKeyTestController === testController) apiKeyTestController = null;
      }
      const prepared = await fenceAndPrepareSettingsRotation({
        startingCredentialRef: startingServer.credentialRef,
        source: 'api-key',
        candidateKey: nextKey,
        keyChanged: true,
        version: result.version,
        bookLibraries: result.bookLibraries,
        nextAccountIdentity,
      });
      if (!prepared) {
        return;
      }

      postRotateGeneration = await completeSettingsServerRotation({
        currentServer: prepared.currentServer,
        nextBaseUrl: prepared.nextBaseUrl,
        candidateKey: nextKey,
        keyChanged: true,
        version: result.version,
        bookLibraries: result.bookLibraries,
        snapshot: prepared.snapshot,
        rotateIdentity: prepared.continuity.rotateIdentity,
        identitySaveOptions: prepared.continuity.buildSaveOptions,
        requiresCatalogGate: prepared.continuity.requiresCatalogGate,
        source: 'api-key',
        commitVerifiedLibrariesBeforeSave: true,
        suppressNoticeOnCleanupWarning: false,
        saveFailureHandling: {
          kind: 'throw',
          fallbackKey: 'settings.error.credentialSaveFailed',
        },
      });
    } catch (cause) {
      if (postRotateGeneration === null) {
        transitioningConnection = false;
      }
      if (isKavitaNetworkFailure(cause)) markKavitaUnreachable();
      settingsErrorCause = cause;
    } finally {
      replacingApiKey = false;
    }
    if (postRotateGeneration !== null) {
      await refreshAfterServerRotation(postRotateGeneration);
    }
  }

  function settingsContinuityFallbackFocus(
    source: 'address' | 'api-key',
  ): () => HTMLElement | null {
    return () =>
      (source === 'address' ? changeServerAddressButton : null) ??
      settingsDialog ??
      settingsTriggerButton;
  }

  async function confirmSettingsContinuity(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'settings-continuity' }>,
    choice: 'keep' | 'reset',
  ): Promise<boolean> {
    if (
      transitioningConnection ||
      deletingServer ||
      savingServerAddress ||
      replacingApiKey ||
      retryingCredentialCleanup
    ) {
      return false;
    }
    const activeConfirm =
      libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'settings-continuity'
        ? libraryConfirm
        : initiatingConfirm;
    if (
      activeServer.id !== activeConfirm.serverSnapshot.id ||
      activeServer.credentialRef !== activeConfirm.serverSnapshot.credentialRef
    ) {
      if (libraryConfirm?.id === activeConfirm.id) libraryConfirm = null;
      return false;
    }
    if (libraryConfirm?.id === activeConfirm.id && libraryConfirm.error) {
      libraryConfirm = { ...libraryConfirm, error: undefined };
    }

    await fenceAndDrainActiveConnection({ preserveConfirm: true });
    if (
      destroyed ||
      deletingServer ||
      activeServer.id !== activeConfirm.serverSnapshot.id ||
      activeServer.credentialRef !== activeConfirm.serverSnapshot.credentialRef
    ) {
      transitioningConnection = false;
      return false;
    }

    const currentServer = activeServer;
    const { snapshot, continuity: freshContinuity } = await readAndEvaluateServerContinuity({
      currentServer,
      nextBaseUrl: activeConfirm.nextBaseUrl,
      keyChanged: activeConfirm.keyChanged,
      bookLibraries: activeConfirm.bookLibraries,
      nextAccountIdentity: activeConfirm.nextAccountIdentity,
    });
    if (choice === 'keep' && (freshContinuity.rotateIdentity || snapshot.localStateReadFailed)) {
      transitioningConnection = false;
      if (libraryConfirm?.id === activeConfirm.id) {
        libraryConfirm = {
          ...activeConfirm,
          error: t('onboarding.error.reconnectSaveFailed'),
        };
      }
      return false;
    }
    const rotateIdentity = choice === 'reset';
    const saveOptionsBuilder = rotateIdentity
      ? freshContinuity.buildResetSaveOptions
      : freshContinuity.buildKeepSaveOptions;

    const postRotateGeneration = await completeSettingsServerRotation({
      currentServer,
      nextBaseUrl: activeConfirm.nextBaseUrl,
      candidateKey: activeConfirm.candidateKey,
      keyChanged: activeConfirm.keyChanged,
      version: activeConfirm.version,
      bookLibraries: activeConfirm.bookLibraries,
      snapshot,
      rotateIdentity,
      identitySaveOptions: saveOptionsBuilder,
      requiresCatalogGate: choice === 'keep' ? freshContinuity.requiresCatalogGate : false,
      source: activeConfirm.source,
      suppressNoticeOnCleanupWarning: activeConfirm.source === 'address',
      saveFailureHandling: {
        kind: 'confirm-dialog',
        activeConfirm,
        fallbackKey:
          activeConfirm.source === 'api-key'
            ? 'settings.error.credentialSaveFailed'
            : 'onboarding.error.credentialSaveFailed',
      },
    });
    if (postRotateGeneration === null) {
      return false;
    }

    await refreshAfterServerRotation(postRotateGeneration, {
      refreshMode: rotateIdentity ? 'reset-catalog' : 'reconcile-before-sync',
    });
    return true;
  }

  function confirmContinuityKeep(
    target: Extract<LibraryConfirmation, { kind: 'settings-continuity' | 'gate-continuity' }>,
  ): Promise<boolean> {
    return target.kind === 'settings-continuity'
      ? confirmSettingsContinuity(target, 'keep')
      : confirmGateContinuityKeep(target);
  }

  function confirmContinuityReset(
    target: Extract<LibraryConfirmation, { kind: 'settings-continuity' | 'gate-continuity' }>,
  ): Promise<boolean> {
    return target.kind === 'settings-continuity'
      ? confirmSettingsContinuity(target, 'reset')
      : confirmGateContinuityReset(target);
  }

  async function confirmGateContinuityKeep(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'gate-continuity' }>,
  ): Promise<boolean> {
    if (
      transitioningConnection ||
      deletingServer ||
      savingServerAddress ||
      replacingApiKey ||
      retryingCredentialCleanup
    ) {
      return false;
    }
    const activeConfirm =
      libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'gate-continuity'
        ? libraryConfirm
        : initiatingConfirm;
    const targetServerId = activeConfirm.serverId;
    const targetCredentialRef = activeConfirm.credentialRef;
    if (!isCurrentConnection(activeConfirm.generation, targetServerId, targetCredentialRef)) {
      if (libraryConfirm?.id === activeConfirm.id) libraryConfirm = null;
      return false;
    }
    if (libraryConfirm?.id === activeConfirm.id && libraryConfirm.error) {
      libraryConfirm = { ...libraryConfirm, error: undefined };
    }

    const verifiedBindingRaw = serializeServerIdentityBinding({
      serverId: targetServerId,
      accountKey: activeConfirm.probedAccountKey,
      libraryFingerprint: createLibraryFingerprint(activeConfirm.verifiedLibraries),
      libraries: activeConfirm.verifiedLibraries,
      verifiedAt: new Date().toISOString(),
    });
    try {
      const reconciled = await applyFetchedCatalog({
        refreshGeneration: activeConfirm.generation,
        targetServerId,
        refreshCredentialRef: targetCredentialRef,
        mapped: activeConfirm.mapped,
        incomplete: false,
        snapshotStartedAt: activeConfirm.snapshotStartedAt,
      });
      if (!reconciled) return false;
      await saveServer(activeServer, {
        serverIdentityBinding: verifiedBindingRaw,
        pendingIdentityGate: null,
        expectedCurrentServerId: targetServerId,
        expectedCurrentCredentialRef: targetCredentialRef,
      });
    } catch (saveError) {
      if (saveError instanceof ServerCasMismatchError) {
        if (libraryConfirm?.id === activeConfirm.id) libraryConfirm = null;
        return false;
      }
      if (!destroyed && libraryConfirm?.id === activeConfirm.id) {
        libraryConfirm = {
          ...activeConfirm,
          error: t('onboarding.error.reconnectSaveFailed'),
        };
      }
      return false;
    }
    if (
      destroyed ||
      !isCurrentConnection(activeConfirm.generation, targetServerId, targetCredentialRef)
    ) {
      return false;
    }

    currentIdentityBinding = parseServerIdentityBinding(verifiedBindingRaw, targetServerId);
    currentPendingGate = null;
    if (activeConfirm.verifiedLibraries.length > 0) {
      lastVerifiedLibraries = [...activeConfirm.verifiedLibraries];
    }
    startupStateReadFailed = false;
    pendingServerIdentityVerification = false;
    pendingGateConfirm = null;
    gateConfirmDismissed = false;
    coverReloadRequest += 1;
    if (libraryConfirm?.id === activeConfirm.id) {
      libraryConfirm = null;
    }
    onServerIdentityVerified?.();
    restoreModalFocus(
      activeConfirm.opener,
      () => libraryMain?.querySelector<HTMLElement>('#library-results') ?? settingsTriggerButton,
    );

    if (
      destroyed ||
      !isCurrentConnection(activeConfirm.generation, targetServerId, targetCredentialRef)
    ) {
      return true;
    }

    if (
      !destroyed &&
      !offline &&
      isCurrentConnection(activeConfirm.generation, targetServerId, targetCredentialRef)
    ) {
      const gateClient = new KavitaClient(
        activeServer.baseUrl,
        activeConfirm.apiKey,
        ensureClientTransport,
      );
      await syncOptionalShelves(
        mountDestroyController.signal,
        gateClient,
        activeConfirm.generation,
        targetServerId,
        targetCredentialRef,
        false,
        null,
        activeConfirm.verifiedLibraries,
      );
      if (
        !destroyed &&
        !offline &&
        isCurrentConnection(activeConfirm.generation, targetServerId, targetCredentialRef)
      ) {
        await syncProgress(false);
      }
    }
    return true;
  }

  async function confirmGateContinuityReset(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'gate-continuity' }>,
  ): Promise<boolean> {
    if (
      transitioningConnection ||
      deletingServer ||
      savingServerAddress ||
      replacingApiKey ||
      retryingCredentialCleanup
    ) {
      return false;
    }
    const activeConfirm =
      libraryConfirm?.id === initiatingConfirm.id && libraryConfirm.kind === 'gate-continuity'
        ? libraryConfirm
        : initiatingConfirm;
    const previousServerId = activeConfirm.serverId;
    const targetCredentialRef = activeConfirm.credentialRef;
    if (!isCurrentConnection(activeConfirm.generation, previousServerId, targetCredentialRef)) {
      if (libraryConfirm?.id === activeConfirm.id) libraryConfirm = null;
      return false;
    }
    if (libraryConfirm?.id === activeConfirm.id && libraryConfirm.error) {
      libraryConfirm = { ...libraryConfirm, error: undefined };
    }

    await fenceAndDrainActiveConnection({ preserveConfirm: true });
    if (
      destroyed ||
      deletingServer ||
      activeServer.id !== previousServerId ||
      activeServer.credentialRef !== targetCredentialRef
    ) {
      transitioningConnection = false;
      return false;
    }

    const snapshot = await readLocalContinuitySnapshot(previousServerId);
    const nextServerId = createRotatedServerId(previousServerId);
    const rotatedServer: ServerConfig = {
      ...activeServer,
      id: nextServerId,
    };
    const nextBindingRaw = serializeServerIdentityBinding({
      serverId: nextServerId,
      accountKey: activeConfirm.probedAccountKey,
      libraryFingerprint: createLibraryFingerprint(activeConfirm.verifiedLibraries),
      libraries: activeConfirm.verifiedLibraries,
      verifiedAt: new Date().toISOString(),
    });
    const nextJournal = normalizePendingCleanupJournal(
      {
        credentialRefs: snapshot.loadedCleanupJournal.credentialRefs,
        rotatedNamespaces: [
          ...snapshot.loadedCleanupJournal.rotatedNamespaces,
          { serverId: previousServerId, trackedPaths: snapshot.trackedPaths },
        ],
      },
      { activeServerId: nextServerId, activeCredentialRef: targetCredentialRef },
    );

    try {
      await saveServer(rotatedServer, {
        replaceServerId: previousServerId,
        serverIdentityBinding: nextBindingRaw,
        pendingIdentityGate: null,
        pendingCleanupJournal: hasPendingCleanupWork(nextJournal)
          ? serializePendingCleanupJournal(nextJournal)
          : null,
        expectedCurrentServerId: previousServerId,
        expectedCurrentCredentialRef: targetCredentialRef,
      });
    } catch (saveError) {
      transitioningConnection = false;
      if (saveError instanceof ServerCasMismatchError) {
        if (libraryConfirm?.id === activeConfirm.id) libraryConfirm = null;
        return false;
      }
      if (!destroyed && libraryConfirm?.id === activeConfirm.id) {
        libraryConfirm = {
          ...activeConfirm,
          error: t('onboarding.error.reconnectSaveFailed'),
        };
      }
      return false;
    }

    connectionGeneration += 1;
    const nextGeneration = connectionGeneration;
    startupStateReadFailed = false;
    const remappedCatalog = remapCatalogBooksToServer(activeConfirm.mapped, nextServerId);
    pendingCleanupJournal = nextJournal;
    onPendingCleanupJournalChange?.(nextJournal);
    currentIdentityBinding = parseServerIdentityBinding(nextBindingRaw, nextServerId);
    currentPendingGate = null;
    if (activeConfirm.verifiedLibraries.length > 0) {
      lastVerifiedLibraries = [...activeConfirm.verifiedLibraries];
    }
    pendingServerIdentityVerification = false;
    pendingGateConfirm = null;
    gateConfirmDismissed = false;
    activeServer = rotatedServer;
    transitioningConnection = false;
    if (libraryConfirm?.id === activeConfirm.id) {
      libraryConfirm = null;
    }
    await resetStateForRotatedServer(previousServerId, snapshot.trackedPaths);
    onServerChange(rotatedServer, activeConfirm.apiKey);
    onServerIdentityVerified?.();
    restoreModalFocus(
      activeConfirm.opener,
      () => libraryMain?.querySelector<HTMLElement>('#library-results') ?? settingsTriggerButton,
    );

    await applyFetchedCatalog({
      refreshGeneration: nextGeneration,
      targetServerId: nextServerId,
      refreshCredentialRef: rotatedServer.credentialRef,
      mapped: remappedCatalog,
      incomplete: false,
      snapshotStartedAt: activeConfirm.snapshotStartedAt,
    });
    if (
      !destroyed &&
      !offline &&
      isCurrentConnection(nextGeneration, nextServerId, rotatedServer.credentialRef)
    ) {
      const gateClient = new KavitaClient(
        rotatedServer.baseUrl,
        activeConfirm.apiKey,
        ensureClientTransport,
      );
      await syncOptionalShelves(
        mountDestroyController.signal,
        gateClient,
        nextGeneration,
        nextServerId,
        rotatedServer.credentialRef,
        false,
        null,
        activeConfirm.verifiedLibraries,
      );
    }
    return true;
  }

  async function deleteServer(
    initiatingConfirm: Extract<LibraryConfirmation, { kind: 'delete-server' }>,
  ): Promise<void> {
    if (
      downloadActive ||
      cleanupInProgress ||
      removingBook ||
      deletingServer ||
      transitioningConnection ||
      savingServerAddress ||
      replacingApiKey ||
      retryingCredentialCleanup
    ) {
      return;
    }
    const opener = initiatingConfirm.opener;
    settingsErrorCause = null;
    deletingServer = true;
    cleanupInProgress = true;
    cleanupRevision += 1;
    cancelActiveOpen();
    try {
      clearReconnectSettleTimer();
      cancelProgressFlush(activeServer.id);
      await fenceAndDrainActiveConnection();
      await enqueueLocalReconcileWork(async () => {
        try {
          await enqueueCatalogMutationWork(async () => {
            const candidates = await collectCleanupCandidates();
            for (const book of candidates) {
              if (!(await remove(book, { confirmed: true, allowDuringCleanup: true }))) {
                const failedTitle = book.title;
                throw new SettingsMessageError('settings.error.deleteServerDetail', {
                  detail: () =>
                    t('library.msg.removeFailed', {
                      title: failedTitle,
                      detail: t('library.msg.storageError'),
                    }),
                });
              }
            }
            try {
              await clearDownloadedBooks();
            } catch (cleanupError) {
              throw new SettingsMessageError('settings.error.deleteServerDetail', {
                cause: cleanupError,
                detail: () =>
                  t('library.msg.removeAllCleanupFailed', {
                    detail: t('library.msg.storageError'),
                  }),
              });
            }
            failedDownloadCleanupPath = null;
            if (localEpubFiles !== null) localEpubFiles = [];
          });
        } finally {
          cleanupRevision += 1;
        }
      });
      cleanupInProgress = false;
      refreshController?.abort();
      taxonomyBackfillController?.abort();
      abortSeriesRecoveryControllers();
      cancelCoverLoading();
      sharedCoverLoader.retain(new Set());
      await sharedCoverLoader.waitForIdle();
      await clearCoverCache().catch(() => {});
      clearCovers();
      if (!credentialCleanupComplete) {
        const allStaleRefs = [
          ...new Set([...staleCredentialRefs, ...pendingCleanupJournal.credentialRefs]),
        ];
        const hadStaleRefs = staleCredentialRefs.length > 0;
        const hadJournal = hasPendingCleanupWork(pendingCleanupJournal);
        for (const ref of allStaleRefs) {
          if (ref !== activeServer.credentialRef) {
            try {
              await removeApiKey(ref);
            } catch (credentialError) {
              throw new SettingsMessageError('settings.error.deleteServerCredentialFailed', {
                cause: credentialError,
              });
            }
            staleCredentialRefs = staleCredentialRefs.filter((item) => item !== ref);
          }
        }
        if (hadStaleRefs) {
          await setPreference(STALE_CREDENTIAL_REFS_PREFERENCE_KEY, '[]');
        }
        if (hadJournal) {
          const emptyJournal = createEmptyPendingCleanupJournal();
          await setPreference(
            PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
            serializePendingCleanupJournal(emptyJournal),
          );
          pendingCleanupJournal = emptyJournal;
          onPendingCleanupJournalChange?.(emptyJournal);
        }
        credentialCleanupWarning = '';
        onStaleCredentialRefsChange?.([]);
        try {
          await removeApiKey(activeServer.credentialRef);
        } catch (credentialError) {
          throw new SettingsMessageError('settings.error.deleteServerCredentialFailed', {
            cause: credentialError,
          });
        }
        credentialCleanupComplete = true;
      }
      await removeServer(activeServer.id);
      await clearDiagnostics();
      if (libraryConfirm?.id === initiatingConfirm.id) libraryConfirm = null;
      onServerDeleted();
      message = t('library.msg.serverRemoved');
      if (
        settingsVisible &&
        settingsSequence === initiatingConfirm.settingsSessionId &&
        libraryConfirm === null
      ) {
        closeSettings(true);
      }
    } catch (cause) {
      transitioningConnection = false;
      if (!credentialCleanupComplete) {
        const latestBooks = await getBooks(activeServer.id, { includeDescription: false }).catch(
          () => null,
        );
        if (latestBooks && !destroyed) {
          setCatalogBooks(mergeConcurrentDownloads(latestBooks));
        }
      }
      await refreshDownloadedStorage();
      if (credentialCleanupComplete) {
        settingsErrorCause = new SettingsMessageError('settings.error.deleteServerPartial', {
          cause,
        });
      } else if (cause instanceof SettingsMessageError) {
        settingsErrorCause = cause;
      } else {
        settingsErrorCause = new SettingsMessageError('settings.error.deleteServerGeneric', {
          cause,
        });
      }
      if (libraryConfirm?.id === initiatingConfirm.id) libraryConfirm = null;
      restoreModalFocus(opener);
    } finally {
      cleanupInProgress = false;
      deletingServer = false;
    }
  }

  const activeReaderCallbacks = $derived.by(() => {
    if (!reading) return null;
    const readerBook = reading.book;
    const readerGeneration = connectionGeneration;
    const readerServerId = activeServer.id;
    const readerCredentialRef = activeServer.credentialRef;
    const readerOpenGeneration = openGeneration;
    const canSync =
      !offline &&
      !serverTransferBlocked &&
      readerBook.remoteAvailable !== false &&
      readerBook.syncProgress !== false;
    const canRetryDownload =
      !offline && !serverTransferBlocked && readerBook.remoteAvailable !== false;
    return {
      onRelocated: (location: ReaderLocation) =>
        enqueueRelocated(
          readerBook,
          location,
          readerGeneration,
          readerServerId,
          readerCredentialRef,
          readerOpenGeneration,
        ),
      onSyncLatest: canSync
        ? (manual: boolean) =>
            syncLatestForReader(
              readerBook,
              manual,
              readerGeneration,
              readerServerId,
              readerCredentialRef,
            )
        : undefined,
      onRetryDownload: canRetryDownload
        ? () =>
            retryReaderDownload(readerBook, readerGeneration, readerServerId, readerCredentialRef)
        : undefined,
    };
  });
</script>

{#if reading && activeReaderCallbacks && !localAccessBlocked && reading.book.serverId === activeServer.id}
  {#await preloadReader()}
    <p
      class="m-8"
      role="status"
      data-reader-opening
      tabindex="-1"
      data-view-focus
      use:focusViewEntry
    >
      {t('library.openingReader')}
    </p>
  {:then { default: Reader }}
    {#key `${connectionGeneration}:${reading.book.id}`}
      <Reader
        bookUrl={reading.url}
        bookId={reading.book.id}
        title={reading.book.title}
        author={reading.book.author?.trim() || writersOfBook(reading.book).join(', ') || null}
        writers={reading.book.writers}
        series={distinctBookSeries(reading.book)}
        chapterKey={reading.book.chapterKey}
        libraryId={reading.book.libraryId}
        seriesId={reading.book.seriesId}
        chapterId={reading.book.chapterId}
        fileId={reading.book.fileId}
        defaultMode={mode}
        initialCfi={reading.cfi}
        initialXPath={reading.xpath}
        initialPercentage={reading.percentage}
        initialRemoteAdoption={reading.remoteAdoption ?? null}
        onBack={() => void closeReader()}
        localProgressErrorMessage={localProgressWriteErrorMessage}
        onRelocated={activeReaderCallbacks?.onRelocated ?? (() => {})}
        onSyncLatest={activeReaderCallbacks?.onSyncLatest}
        syncProgress={reading.book.syncProgress !== false}
        onRetryDownload={activeReaderCallbacks?.onRetryDownload}
        onMountChange={onReaderOpenChange}
        registerBackHandler={effectiveRegisterBackHandler}
        registerBeforeFlush={registerReaderBeforeFlush}
      />
    {/key}
  {:catch}
    <div class="m-8 grid justify-items-start gap-3">
      <p role="alert" tabindex="-1" data-view-focus use:focusViewEntry>
        {t('library.readerLoadError')}
      </p>
      <button class="btn preset-tonal-surface" type="button" onclick={() => void closeReader()}>
        {t('library.backToLibrary')}
      </button>
    </div>
  {/await}
{:else}
  <main
    bind:this={libraryMain}
    class="mx-auto min-h-full max-w-6xl px-4 pb-[calc(4rem+max(env(safe-area-inset-bottom,0px),var(--safe-area-inset-bottom,0px)))] pt-[max(1.5rem,env(safe-area-inset-top,0px),var(--safe-area-inset-top,0px))] sm:px-6"
    inert={Boolean(actionMenuBook || conflict || settingsVisible || libraryConfirm)}
  >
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

    {#snippet coverBadges(book: BookRecord, badgeClass: string, stackedBadgeClass: string)}
      {@const showWarning =
        book.remoteAvailable === false || Boolean(book.downloadPath && book.downloadOutdated)}
      {@const showDownload = !showWarning && Boolean(book.downloadPath)}
      {#if showWarning}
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
      {:else if showDownload}
        <span aria-hidden="true" class="badge-icon preset-filled-primary-600-400 {badgeClass}">
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
            <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
          </svg>
        </span>
      {/if}
      {#if wantToReadSeriesIds.has(book.seriesId)}
        <span
          class="badge-icon preset-filled-secondary-600-400 {showWarning || showDownload
            ? stackedBadgeClass
            : badgeClass}"
          data-want-to-read-badge
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
            <path fill="currentColor" d="M17 3H7a2 2 0 0 0-2 2v16l7-3 7 3V5a2 2 0 0 0-2-2Z" />
          </svg>
          <span class="sr-only">{t('library.shelfWantToRead')}</span>
        </span>
      {/if}
    {/snippet}

    {#snippet ratingBadge(book: BookRecord, badgeClass: string)}
      {@const rating = ratingBadgesEnabled
        ? activeSeriesRatings?.ratings.get(book.seriesId)
        : undefined}
      {#if rating !== undefined}
        {@const ratingText = formatRating(rating, getResolvedLocale())}
        <span
          class="badge preset-filled-surface-50-950 pointer-events-none gap-0.5 text-xs tabular-nums shadow-md {badgeClass}"
          data-rating-badge
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-3 w-3 text-warning-700-300">
            <path
              fill="currentColor"
              d="M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"
            />
          </svg>
          <span aria-hidden="true">{ratingText}</span>
          <span class="sr-only">{t('library.ratingBadge', { rating: ratingText })}</span>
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

    {#snippet cardOpenButton(book: BookRecord, bookIndex: number, includeProgressInLabel: boolean)}
      {@const openLabel = openBookLabel(book, {
        includeProgress: includeProgressInLabel,
        downloadingBookId,
        downloadPercent,
      })}
      <button
        class="absolute inset-0 z-0 rounded-lg text-left"
        type="button"
        data-book-open
        onclick={() => void open(book)}
        onkeydown={(event) => void continueTabbing(event, bookIndex, 'open')}
        aria-label={openLabel}
        disabled={downloadingBookId === book.id ||
          (!book.downloadPath &&
            (pendingBookOpenPreloadBookIds.includes(book.id) ||
              offline ||
              serverTransferBlocked ||
              book.remoteAvailable === false))}
      >
        <span class="sr-only">{openLabel}</span>
      </button>
    {/snippet}

    {#snippet cardTransferControls(book: BookRecord, bookIndex: number, barClass: string)}
      {@const showDownloadControls = downloadingBookId === book.id && !downloadCommitting}
      {@const showRetryControl =
        downloadFailureBook?.id === book.id && !failedDownloadCleanupPath && !downloadNeedsRefresh}
      {#if showDownloadControls || showRetryControl}
        <div
          class="pointer-events-none flex flex-wrap items-center {barClass}"
          data-card-transfer-bar
        >
          {#if showDownloadControls}
            <span
              class="badge preset-tonal-surface pointer-events-auto h-11 min-w-11 px-2 text-xs tabular-nums shadow-md"
              data-download-progress-text
              aria-hidden="true"
            >
              {downloadPercent === null ? '…' : `${downloadPercent}%`}
            </span>
            {#if downloadCardCancellable}
              <button
                class="btn btn-sm preset-tonal-surface pointer-events-auto h-11 w-11 !p-0 shadow-md"
                type="button"
                data-download-cancel
                onclick={() => cancelActiveDownload(book.title)}
                onkeydown={(event) => void continueTabbing(event, bookIndex, 'transfer')}
                aria-label={t('bookLabels.cancelDownloadFor', { title: book.title })}
                title={t('common.cancel')}
              >
                <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                  <path
                    fill="currentColor"
                    d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 4.3 19.71l-1.41-1.42L9.17 12 2.89 5.71 4.3 4.29l6.29 6.3 6.3-6.3z"
                  />
                </svg>
              </button>
            {/if}
          {/if}
          {#if showRetryControl}
            <button
              class="btn btn-sm preset-tonal-surface pointer-events-auto h-11 w-11 !p-0 shadow-md"
              type="button"
              data-download-retry
              onclick={() => void download(book)}
              onkeydown={(event) => void continueTabbing(event, bookIndex, 'transfer')}
              disabled={Boolean(downloadingBookId) ||
                offline ||
                serverTransferBlocked ||
                book.remoteAvailable === false}
              aria-label={t('library.retryDownload')}
              title={t('library.retryDownload')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
                <path
                  fill="currentColor"
                  d="M12 4V1L8 5l4 4V6a6 6 0 1 1-5.65 4H4.26A8 8 0 1 0 12 4Z"
                />
              </svg>
            </button>
          {/if}
        </div>
      {/if}
    {/snippet}

    {#snippet cardActionsButton(
      book: BookRecord,
      bookIndex: number,
      containerClass = 'absolute right-3 top-3 z-20 flex items-center',
    )}
      <div class={containerClass}>
        <button
          class="btn btn-sm preset-tonal-tertiary h-11 w-11 !p-0 shadow-md"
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
    {/snippet}

    <div bind:this={libraryChrome}>
      <a
        href="#library-search"
        class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:p-3 preset-filled-surface-50-950"
        onclick={(event) => {
          const searchEl =
            libraryMain?.querySelector<HTMLElement>('#library-search') ??
            libraryMain?.querySelector<HTMLElement>('#library-results');
          if (searchEl) {
            event.preventDefault();
            searchEl.focus();
          }
        }}
      >
        {t('library.skipToSearch')}
      </a>
      <a
        href="#library-results"
        class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:p-3 preset-filled-surface-50-950"
        onclick={(event) => {
          const resultsEl = libraryMain?.querySelector<HTMLElement>('#library-results');
          if (resultsEl) {
            event.preventDefault();
            resultsEl.focus();
          }
        }}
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
        {activeFilterCount === 0
          ? t('library.activeFiltersCountNone')
          : t(
              activeFilterCount === 1
                ? 'library.activeFiltersCountOne'
                : 'library.activeFiltersCountOther',
              { count: activeFilterCount },
            )}
      </p>
      <header class="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
        <div class="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <TurnleafLogo size={36} wordmark={false} />
          <div class="min-w-0 leading-tight">
            <h1
              class="break-words font-serif text-2xl text-primary-950-50 sm:text-3xl"
              tabindex="-1"
              data-view-focus
              use:focusViewEntry
            >
              Turnleaf
            </h1>
          </div>
        </div>
        <div class="card preset-tonal-surface flex shrink-0 gap-1 p-1">
          <button
            bind:this={settingsTriggerButton}
            class="btn btn-sm preset-tonal-surface h-11 w-11 !p-0"
            type="button"
            onclick={() => openSettings()}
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

      <div class="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div class="relative min-w-[min(100%,14rem)] flex-1">
          <label class="sr-only" for="library-search">
            {isHighlightsShelf
              ? t('library.highlightsSearchPlaceholder')
              : t('library.searchLabel')}
          </label>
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
            class="input preset-tonal-surface min-h-11 min-w-0 w-full pl-10 {query
              ? 'pr-14'
              : 'pr-3'} text-sm"
            type="search"
            placeholder={isHighlightsShelf
              ? t('library.highlightsSearchPlaceholder')
              : t('library.searchPlaceholder')}
            value={query}
            oninput={handleSearchInput}
          />
          {#if query}
            <button
              type="button"
              class="btn btn-sm absolute right-1 top-1/2 min-h-11 min-w-11 -translate-y-1/2 p-0 preset-filled-surface-200-800"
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
        {#if isHighlightsShelf}
          <div
            class="flex flex-wrap items-stretch gap-1.5"
            role="group"
            aria-label={t('library.highlightsFiltersAriaLabel')}
          >
            <div class="min-w-[8.5rem] max-w-full flex-1 sm:flex-initial">
              <label class="sr-only" for="library-highlights-book-filter">
                {t('library.highlightsBookFilterAriaLabel')}
              </label>
              <select
                id="library-highlights-book-filter"
                data-highlights-book-filter
                class="select preset-tonal-surface min-h-11 min-w-0 max-w-full py-2 pr-9 text-xs sm:max-w-[14rem] sm:text-sm"
                value={highlightBookFilter}
                onchange={(event) => {
                  highlightBookFilter = event.currentTarget.value;
                  resetResultsScroll();
                }}
              >
                <option value="">{t('library.shelfAll')}</option>
                {#each highlightBookFilterOptions as option (option.bookId)}
                  <option value={option.bookId}>{option.title}</option>
                {/each}
              </select>
            </div>
            <button
              class="btn btn-sm btn-multiline min-h-11 shrink-0 px-3 py-1.5 !text-xs sm:!text-sm {highlightsWithNotesOnly
                ? 'preset-filled-primary-700-300'
                : 'preset-filled-tertiary-100-900'}"
              type="button"
              data-pressed-indicator
              data-highlights-with-notes
              aria-pressed={highlightsWithNotesOnly}
              onclick={() => {
                highlightsWithNotesOnly = !highlightsWithNotesOnly;
                resetResultsScroll();
              }}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                {#if highlightsWithNotesOnly}
                  <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                {:else}
                  <path
                    fill="currentColor"
                    d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"
                  />
                {/if}
              </svg>
              <span>{t('library.highlightsWithNotes')}</span>
            </button>
            <button
              class="btn btn-sm btn-multiline min-h-11 shrink-0 px-3 py-1.5 !text-xs sm:!text-sm preset-tonal-surface"
              type="button"
              data-highlights-export-markdown
              disabled={exportingHighlightsMarkdown || visibleHighlights.length === 0}
              onclick={() => void exportFilteredHighlightsMarkdown()}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                <path fill="currentColor" d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
              </svg>
              <span>{t('notesBackup.exportMarkdown')}</span>
            </button>
            {#if highlightFiltersActive}
              <button
                class="btn btn-sm min-h-11 min-w-11 shrink-0 !p-0 preset-tonal-surface"
                type="button"
                onclick={clearHighlightFilters}
                aria-label={t('library.clearHighlightFilters')}
                title={t('library.clearFiltersTooltip')}
              >
                <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
                  <path
                    fill="currentColor"
                    d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
                  />
                </svg>
              </button>
            {/if}
          </div>
        {:else}
          <div
            class="flex flex-wrap items-stretch gap-1.5"
            role="group"
            aria-label={t('library.filtersAriaLabel')}
          >
            <button
              class="btn btn-sm btn-multiline min-h-11 shrink-0 px-3 py-1.5 !text-xs sm:!text-sm {downloadedOnly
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
            <div
              class="flex min-w-[7.5rem] flex-1 basis-0 sm:min-w-0 sm:flex-initial sm:basis-auto"
            >
              <label class="sr-only" for="library-reading-status-filter">
                {t('library.readingStatus')}
              </label>
              <select
                id="library-reading-status-filter"
                data-reading-status-filter
                class="select min-h-11 w-full min-w-0 truncate px-2.5 py-1.5 !text-xs font-medium sm:w-auto sm:px-3 sm:!text-sm {readingStatus !==
                'all'
                  ? 'preset-filled-primary-700-300'
                  : 'preset-filled-tertiary-100-900'}"
                value={readingStatus}
                onchange={handleReadingStatusChange}
              >
                {#each READING_STATUS_FILTER_OPTIONS as option (option)}
                  <option value={option}>
                    {t('library.chipReadingStatus', { status: readingStatusLabelFor(option) })}
                  </option>
                {/each}
              </select>
            </div>
            <button
              class="btn btn-sm min-h-11 min-w-11 shrink-0 !p-0 {filtersVisible ||
              advancedFiltersActive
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
              <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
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
                <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
                  <path
                    fill="currentColor"
                    d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
                  />
                </svg>
              </button>
            {/if}
          </div>
        {/if}
      </div>

      {#if !loading && displayableBooks.length > 0}
        <div
          class="mt-3 flex flex-wrap items-center gap-2"
          role="group"
          aria-label={t('library.shelvesAriaLabel')}
        >
          {#each inlineShelfOptions as shelf (shelf.key)}
            <button
              class="btn btn-sm btn-multiline min-h-11 max-w-full px-3 py-2 text-left text-xs sm:text-sm {activeShelf ===
              shelf.key
                ? 'preset-filled-primary-700-300'
                : 'preset-tonal-surface'}"
              type="button"
              aria-pressed={activeShelf === shelf.key}
              onclick={() => selectShelf(shelf.key)}
            >
              <span>
                {shelf.label}{#if shelf.count !== undefined}
                  <span class="tabular-nums">
                    {` (${shelfCountFormatter.format(shelf.count)})`}
                  </span>
                {/if}
              </span>
            </button>
          {/each}
          {#if overflowShelfOptions.length > 0}
            <div class="min-w-0 max-w-full">
              <label class="sr-only" for="library-shelf-picker">
                {t('library.moreShelvesAriaLabel')}
              </label>
              <select
                id="library-shelf-picker"
                data-shelf-picker
                class="select min-h-11 min-w-0 max-w-full py-2 pr-9 text-xs sm:text-sm {overflowShelfActive
                  ? 'preset-filled-primary-700-300 font-medium'
                  : 'preset-tonal-surface'}"
                value={overflowShelfActive ? activeShelf : ''}
                onchange={(event) => {
                  const nextKey = event.currentTarget.value;
                  if (nextKey) selectShelf(nextKey);
                }}
              >
                <option value="" disabled>
                  {t('library.moreShelvesPlaceholder', { count: overflowShelfOptions.length })}
                </option>
                {#each overflowShelfOptions as shelf (shelf.key)}
                  <option value={shelf.key}>
                    {shelf.count !== undefined
                      ? `${shelf.label} (${shelfCountFormatter.format(shelf.count)})`
                      : shelf.label}
                  </option>
                {/each}
              </select>
            </div>
          {/if}
        </div>
      {/if}
      {#if !isHighlightsShelf && continueBook && continueSelection}
        {@const continueCover = covers.get(bookCoverKey(continueBook) ?? '')}
        {@const continueSeries = distinctBookSeries(continueBook)}
        {@const continueUnavailableOffline =
          !continueBook.downloadPath && (offline || serverTransferBlocked)}
        {@const continueOpenDisabled =
          downloadingBookId === continueBook.id ||
          continueUnavailableOffline ||
          (!continueBook.downloadPath && continueBook.remoteAvailable === false)}
        {@const continueUnread = !hasBookReadingProgress(continueBook)}
        {@const continueEyebrowKey =
          continueSelection.source === 'reading-list' && continueUnread
            ? 'library.continueReadingNextInList'
            : continueSelection.source === 'next-part' && continueUnread
              ? 'library.continueReadingNextPart'
              : continueSelection.source === 'next-volume' && continueUnread
                ? 'library.continueReadingNextVolume'
                : 'library.continueReading'}
        {@const continueDescription = continueReadingDescription(continueBook, {
          unavailableOffline: continueUnavailableOffline,
          downloadToResume: !continueUnavailableOffline && !continueBook.downloadPath,
          downloadingBookId,
          downloadPercent,
        })}
        <div
          class="card preset-tonal-surface mt-4 flex items-start gap-2 p-2 sm:mt-6 sm:gap-3 sm:p-3"
          data-continue-reading-banner
          transition:motionFade
        >
          <button
            class="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-4 rounded-lg p-1 text-left enabled:cursor-pointer disabled:cursor-not-allowed disabled:!opacity-85 sm:gap-5"
            type="button"
            data-continue-reading
            aria-describedby={continueDescription ? 'continue-reading-status' : undefined}
            disabled={continueOpenDisabled}
            onclick={() => {
              if (!continueOpenDisabled) {
                void open(continueBook, { launchSource: 'continue-banner' });
              }
            }}
          >
            {#if continueCover}
              <img
                class="h-24 w-16 shrink-0 rounded-lg object-cover shadow-md sm:h-28 sm:w-20"
                src={continueCover}
                loading="lazy"
                decoding="async"
                alt=""
              />
            {:else}
              <span
                class="block h-24 w-16 shrink-0 rounded-lg shadow-md preset-filled-surface-200-800 sm:h-28 sm:w-20"
                aria-hidden="true"
              ></span>
            {/if}
            <span class="block min-w-[min(100%,10rem)] flex-1">
              <span
                class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs uppercase tracking-wider text-surface-700-300"
              >
                <span>{t(continueEyebrowKey)}</span>
                {#if continueUnavailableOffline}
                  <span
                    class="rounded px-1.5 py-0.5 font-semibold preset-tonal-warning text-[0.7rem]"
                  >
                    {t('library.unavailableOfflineSuffix')}
                  </span>
                {:else if !continueBook.downloadPath}
                  <span>{t('library.downloadToResumeSuffix')}</span>
                {/if}
              </span>
              <span
                data-continue-title
                class="mt-0.5 block line-clamp-2 break-words font-serif text-xl leading-tight text-surface-950-50"
              >
                {continueBook.title}
              </span>
              <span data-continue-author class="mt-0.5 block truncate text-sm text-surface-700-300">
                {continueBook.author?.trim() || t('library.unknownAuthor')}
              </span>
              {#if continueSeries}
                <span
                  data-continue-series
                  class="mt-0.5 block truncate text-xs text-surface-700-300"
                >
                  {continueSeries}
                </span>
              {/if}
              <span class="mt-2 flex items-center gap-2">
                <span
                  class="progress-track block h-2 flex-1 overflow-hidden rounded-full"
                  aria-hidden="true"
                >
                  <span
                    class="progress-fill block h-full"
                    style:width={`${progressOf(continueBook)}%`}
                  ></span>
                </span>
                <span class="text-xs tabular-nums text-surface-700-300">
                  {Math.round(progressOf(continueBook))}%
                </span>
              </span>
            </span>
          </button>
          {#if continueDescription}
            <span id="continue-reading-status" class="sr-only">{continueDescription}</span>
          {/if}
          <button
            class="btn btn-sm preset-tonal-tertiary h-11 w-11 shrink-0 !p-0 shadow-md"
            type="button"
            data-continue-book-actions
            onclick={() => openMenu(continueBook)}
            aria-label={bookActionsLabel(continueBook, { downloadingBookId, downloadPercent })}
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
      {/if}

      {#if !isHighlightsShelf && activeChips.length > 0}
        <div
          class="mt-3 flex flex-wrap items-center gap-2"
          role="region"
          data-active-filter-chips
          aria-label={t('library.activeFiltersAriaLabel')}
        >
          {#each activeChips as chip, chipIndex (chip.id)}
            <button
              class="btn btn-sm preset-tonal-primary min-h-11 h-auto max-w-full gap-1.5 !whitespace-normal break-words px-3 py-2 text-left text-xs sm:text-sm"
              type="button"
              data-filter-chip={chip.id}
              aria-label={chip.removeLabel}
              title={chip.removeLabel}
              onclick={() => chip.onRemove(chipIndex)}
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
      {#if !isHighlightsShelf && filtersVisible}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          id="library-filter-panel"
          class="preset-tonal-surface mt-3 rounded-xl p-4"
          role="region"
          aria-labelledby="library-filter-panel-title"
          onkeydown={handleFilterPanelKeydown}
          transition:motionFly={{ y: -8, duration: 160 }}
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
                <option value="size">{t('library.sortSize')}</option>
                <option value="rating">{t('library.sortRating')}</option>
              </select>
            </label>
            <FilterCombobox
              id="library-author-filter"
              label={t('library.author')}
              allLabel={t('library.allAuthors')}
              options={authors}
              value={authorFilter}
              open={openCombobox === 'author'}
              onOpenChange={(nextOpen) => {
                openCombobox = nextOpen
                  ? 'author'
                  : openCombobox === 'author'
                    ? null
                    : openCombobox;
              }}
              onChange={selectAuthorFilter}
            />
            <FilterCombobox
              id="library-series-filter"
              label={t('library.series')}
              allLabel={t('library.allSeries')}
              options={seriesNames}
              value={seriesFilter}
              open={openCombobox === 'series'}
              onOpenChange={(nextOpen) => {
                openCombobox = nextOpen
                  ? 'series'
                  : openCombobox === 'series'
                    ? null
                    : openCombobox;
              }}
              onChange={selectSeriesFilter}
            />
            <FilterCombobox
              id="library-genre-filter"
              label={t('library.genre')}
              allLabel={t('library.allGenres')}
              options={genreNames}
              value={genreFilter}
              open={openCombobox === 'genre'}
              onOpenChange={(nextOpen) => {
                openCombobox = nextOpen ? 'genre' : openCombobox === 'genre' ? null : openCombobox;
              }}
              onChange={selectGenreFilter}
            />
            <FilterCombobox
              id="library-tag-filter"
              label={t('library.tag')}
              allLabel={t('library.allTags')}
              options={tagNames}
              value={tagFilter}
              open={openCombobox === 'tag'}
              onOpenChange={(nextOpen) => {
                openCombobox = nextOpen ? 'tag' : openCombobox === 'tag' ? null : openCombobox;
              }}
              onChange={selectTagFilter}
            />
          </div>
        </div>
      {/if}

      {#if !loading && displayableBooks.length > 0}
        <div
          class="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-surface-700-300"
        >
          {#if isHighlightsShelf}
            <p data-highlights-count>
              {t('library.highlightsCount', {
                visible: visibleHighlights.length,
                total: highlightsItems.length,
              })}
            </p>
          {:else}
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
          {/if}
        </div>
      {/if}

      {#if credentialMissing}
        <div data-credential-alert class="alert preset-tonal-warning mt-5">
          <p role="status">
            {t(
              savedCredentialUnreadable
                ? 'app.error.credentialReadFailed'
                : 'onboarding.error.missingAuthKey',
            )}
          </p>
          <button
            type="button"
            class="btn btn-sm min-h-11 preset-tonal-primary"
            onclick={() => (onEnterSavedCredential ? onEnterSavedCredential() : openSettings())}
          >
            {t('app.enterAuthKey')}
          </button>
          {#if onRetrySavedCredential}
            <button
              type="button"
              class="btn btn-sm min-h-11 preset-tonal-surface"
              onclick={onRetrySavedCredential}
            >
              {t('common.retry')}
            </button>
          {/if}
        </div>
      {:else if offlineMessage}
        <div class="alert preset-tonal-warning mt-5" transition:motionFade>
          {offlineMessage}
        </div>
      {/if}
      {#if downloadFailureBook}
        <div
          class="alert preset-tonal-surface mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl p-3.5"
          data-banner="download-failure"
          role="alert"
          transition:motionFade
        >
          <p class="min-w-[min(100%,16rem)] flex-1 break-words [overflow-wrap:anywhere]">
            {downloadFailureMessage}
          </p>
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
              disabled={refreshing || offline}
            >
              {t('library.refreshLibraryButton')}
            </button>
          {:else}
            <div class="flex flex-wrap items-center gap-2">
              {#if downloadFailureStorageFull}
                <button
                  class="btn btn-sm btn-multiline preset-filled-primary-700-300 min-h-11 shrink-0"
                  type="button"
                  onclick={(event) =>
                    openSettings('#library-settings-storage-title', event.currentTarget)}
                >
                  {t('library.manageStorage')}
                </button>
              {/if}
              <button
                class="btn btn-sm preset-tonal-surface h-11 shrink-0"
                type="button"
                onclick={() => void download(downloadFailureBook!)}
                disabled={Boolean(downloadingBookId) ||
                  offline ||
                  serverTransferBlocked ||
                  downloadFailureBook.remoteAvailable === false}
              >
                {t('library.retryDownload')}
              </button>
              <button
                class="btn btn-sm preset-tonal-surface h-11 shrink-0"
                type="button"
                onclick={() => {
                  downloadFailureBook = null;
                  downloadFailureStorageFull = false;
                }}
              >
                {t('common.dismiss')}
              </button>
            </div>
          {/if}
        </div>
      {/if}
      {#if showContinuityGateBanner}
        <div
          class="alert preset-tonal-warning mt-4 flex flex-wrap items-center justify-between gap-3 p-3.5"
          data-banner="continuity-gate"
          role="alert"
        >
          <p class="min-w-[min(100%,14rem)] flex-1 break-words [overflow-wrap:anywhere]">
            {t('continuity.gateDismissed.banner')}
          </p>
          <button
            bind:this={reviewConnectionButton}
            class="btn btn-sm btn-multiline preset-tonal-warning min-h-11 shrink-0"
            type="button"
            onclick={reopenGateContinuity}
            disabled={libraryConfirmBusy ||
              savingServerAddress ||
              replacingApiKey ||
              transitioningConnection}
          >
            {t('continuity.gateDismissed.reviewAction')}
          </button>
        </div>
      {/if}
      {#if restoredExportError}
        <div
          class="alert preset-tonal-error mt-4 flex flex-wrap items-center justify-between gap-3"
          data-banner="restored-export-error"
          role="alert"
          transition:motionFade
        >
          <p class="min-w-0 flex-1 break-words">{restoredExportError}</p>
          <button
            class="btn btn-sm preset-tonal-surface min-h-11 shrink-0"
            type="button"
            onclick={dismissRestoredExportError}
          >
            {t('common.dismiss')}
          </button>
        </div>
      {/if}
      {#if message}
        <p
          class="alert preset-tonal-surface mt-4"
          data-banner="status-message"
          role="status"
          transition:motionFade
        >
          {message}
        </p>
      {/if}
      {#if hasPendingCleanup && !settingsVisible}
        <div
          class="alert preset-tonal-warning mt-4 flex flex-wrap items-center justify-between gap-3"
          role="status"
        >
          <p class="min-w-0 flex-1 break-words">
            {credentialCleanupWarning || t('settings.warning.staleCredentialCleanup')}
          </p>
          <button
            class="btn btn-sm btn-multiline preset-tonal-warning min-h-11"
            type="button"
            onclick={() => void retryCredentialCleanup()}
            disabled={retryingCredentialCleanup || savingServerAddress || replacingApiKey}
          >
            {retryingCredentialCleanup ? t('library.cleaningUp') : t('library.retryCleanup')}
          </button>
        </div>
      {/if}
      {#if conflictReviewError && !localAccessBlocked}
        <div
          class="alert preset-tonal-error mt-4 flex flex-wrap items-center justify-between gap-3"
          data-banner="conflict-review-error"
          role="alert"
          transition:motionFade
        >
          <p class="min-w-0 flex-1 break-words">{conflictReviewError}</p>
          <button
            class="btn btn-sm preset-tonal-surface min-h-11 shrink-0"
            type="button"
            onclick={() => {
              conflictReviewError = '';
            }}
          >
            {t('common.dismiss')}
          </button>
        </div>
      {/if}
      {#if syncStatus.conflictCount > 0 && primaryConflict && !localAccessBlocked}
        {@const heldConflicts = syncStatus.conflicts ?? []}
        {#if syncStatus.conflictCount > 1 && heldConflicts.length > 1}
          <div
            class="alert preset-tonal-warning mt-4 flex flex-col gap-3 rounded-2xl border border-warning-500/40 p-4"
            role="alert"
            data-sync-conflict-banner
          >
            <div class="min-w-0 space-y-1">
              <p class="font-medium leading-snug">
                {t('library.conflictPausedOther', { count: syncStatus.conflictCount })}
              </p>
              <p class="text-sm text-surface-700-300">
                {t('library.conflictChooseBook')}
              </p>
            </div>
            <ul
              class="max-h-72 divide-y divide-warning-500/20 overflow-y-auto border-t border-warning-500/20"
              data-sync-conflict-list
            >
              {#each heldConflicts as entry (entry.bookId)}
                <li
                  class="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  data-sync-conflict-item={entry.bookId}
                >
                  <div class="min-w-0 flex-1">
                    <p
                      class="font-serif text-sm font-semibold leading-snug text-surface-950-50 break-words [overflow-wrap:anywhere]"
                    >
                      {entry.title}
                    </p>
                    <p class="mt-0.5 text-xs text-surface-700-300 break-words">
                      {heldConflictDetailText(entry)}
                    </p>
                  </div>
                  <button
                    class="btn btn-sm btn-multiline preset-filled-primary-700-300 min-h-11 w-full shrink-0 sm:w-auto {reviewingConflictBookId !==
                      null || conflictBusy
                      ? 'cursor-wait opacity-60'
                      : ''}"
                    type="button"
                    data-review-conflict={entry.bookId}
                    aria-label={t('library.reviewConflictForBook', { title: entry.title })}
                    aria-busy={reviewingConflictBookId === entry.bookId ? 'true' : undefined}
                    aria-disabled={reviewingConflictBookId !== null || conflictBusy
                      ? 'true'
                      : undefined}
                    onclick={(event) => {
                      if (reviewingConflictBookId !== null || conflictBusy) return;
                      void reviewHeldConflict(entry, event.currentTarget);
                    }}
                  >
                    {t('library.reviewConflictShort')}
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {:else}
          <div
            class="alert preset-tonal-warning mt-4 flex flex-col gap-3 rounded-2xl border border-warning-500/40 p-4 sm:flex-row sm:items-center sm:justify-between"
            role="alert"
            data-sync-conflict-banner
          >
            <div class="min-w-0 flex-1 space-y-1">
              <p class="font-medium leading-snug">
                {syncStatus.conflictCount === 1
                  ? t('library.conflictPausedOne', { title: primaryConflict.title })
                  : t('library.conflictPausedOther', { count: syncStatus.conflictCount })}
              </p>
              <p class="text-sm text-surface-700-300">
                {syncStatus.conflictCount === 1
                  ? heldConflictDetailText(primaryConflict)
                  : t('library.conflictChooseWhere')}
              </p>
            </div>
            <button
              class="btn btn-multiline preset-filled-primary-700-300 min-h-11 w-full shrink-0 sm:w-auto {reviewingConflictBookId !==
                null || conflictBusy
                ? 'cursor-wait opacity-60'
                : ''}"
              type="button"
              data-review-conflict={primaryConflict.bookId}
              aria-busy={reviewingConflictBookId === primaryConflict.bookId ? 'true' : undefined}
              aria-disabled={reviewingConflictBookId !== null || conflictBusy ? 'true' : undefined}
              onclick={(event) => {
                if (reviewingConflictBookId !== null || conflictBusy) return;
                void reviewHeldConflict(primaryConflict, event.currentTarget);
              }}
            >
              {t('library.reviewConflict')}
            </button>
          </div>
        {/if}
      {/if}
      {#if nonConflictPendingCount > 0 && !localAccessBlocked}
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
                    nonConflictPendingCount === 1
                      ? 'library.syncPendingOne'
                      : 'library.syncPendingOther',
                    { count: nonConflictPendingCount },
                  )}
            </p>
            {#if syncStatus.lastError}
              <p class="mt-1 break-words text-xs">
                {lastSyncError
                  ? t('library.lastError', { error: formatSyncError(lastSyncError) })
                  : syncStatus.lastErrorDescriptor
                    ? t('library.lastError', {
                        error: translateDescriptor(syncStatus.lastErrorDescriptor),
                      })
                    : t('library.syncErrorHint')}
              </p>
            {/if}
          </div>
          <button
            class="btn btn-sm btn-multiline preset-tonal-warning min-h-11 shrink-0"
            type="button"
            onclick={() => void syncProgress()}
            disabled={syncing || offline || serverTransferBlocked}
          >
            {syncing ? t('library.retrying') : t('library.retrySync')}
          </button>
        </div>
      {/if}
    </div>

    {#if showOpeningBanner || downloadingBookId}
      <div class="sticky top-0 z-20 mt-4 flex flex-col gap-3" data-sticky-banners>
        {#if showOpeningBanner}
          <div
            class="alert preset-tonal-surface flex flex-wrap items-center gap-3 shadow-md"
            data-banner="opening-book"
          >
            <p role="status">{t('library.openingDownloadedBook')}</p>
            {#if openProgressProbe}
              <button
                type="button"
                class="btn min-h-11 preset-tonal-primary"
                onclick={() => openProgressProbe?.abort()}
              >
                {t('library.openOffline')}
              </button>
            {/if}
          </div>
        {/if}
        {#if downloadingBookId}
          <div
            class="alert preset-tonal-surface flex flex-wrap items-center justify-between gap-3 shadow-md"
            data-banner="active-download"
            role="status"
            transition:motionFade
          >
            <p class="min-w-0 flex-1">
              {t('library.msg.downloadingBook', { title: activeDownloadBook?.title ?? '' })}
            </p>
            <div class="flex shrink-0 items-center gap-2">
              {@render downloadProgressBar(
                activeDownloadBook,
                'h-2 w-24 overflow-hidden rounded-full bg-surface-300-700',
              )}
              <span class="min-w-8 text-right text-xs tabular-nums">
                {downloadPercent === null ? '…' : `${downloadPercent}%`}
              </span>
              {#if downloadCardCancellable && !downloadCommitting && activeDownloadBook}
                <button
                  class="btn btn-sm preset-tonal-surface min-h-11"
                  type="button"
                  onclick={() => cancelActiveDownload(activeDownloadBook.title)}
                  aria-label={t('bookLabels.cancelDownloadFor', {
                    title: activeDownloadBook.title,
                  })}
                >
                  {t('common.cancel')}
                </button>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if loading || (displayableBooks.length === 0 && refreshing)}
      <div
        id="library-results"
        role="region"
        aria-label={t('library.booksSectionAriaLabel')}
        tabindex="-1"
        class="mt-20 flex flex-col items-center gap-4 text-surface-700-300"
        in:motionFade
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          class="h-8 w-8 animate-spin text-primary-500-700"
        >
          <path fill="currentColor" d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z" />
        </svg>
        <p class="text-sm">
          {loading ? t('library.openingSavedLibrary') : t('library.refreshing')}
        </p>
      </div>
    {:else if displayableBooks.length === 0}
      <div
        id="library-results"
        role="region"
        aria-label={t('library.booksSectionAriaLabel')}
        tabindex="-1"
        class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
        in:motionFade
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
    {:else if isHighlightsShelf}
      {#if highlightsLoading}
        <div
          id="library-results"
          role="region"
          aria-label={t('library.shelfHighlights')}
          tabindex="-1"
          class="mt-20 flex flex-col items-center gap-4 text-surface-700-300"
          in:motionFade
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            class="h-8 w-8 animate-spin text-primary-500-700"
          >
            <path
              fill="currentColor"
              d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
            />
          </svg>
          <p class="text-sm">{t('library.loadingHighlights')}</p>
        </div>
      {:else if highlightsError}
        <div
          id="library-results"
          role="region"
          aria-label={t('library.shelfHighlights')}
          tabindex="-1"
          class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
          in:motionFade
        >
          <p role="alert">{highlightsError}</p>
          <button
            class="btn preset-tonal-surface mt-2 min-h-11"
            type="button"
            onclick={() => void ensureHighlightsLoaded(true)}
          >
            {t('library.retryLoadHighlights')}
          </button>
        </div>
      {:else if highlightsItems.length === 0}
        <div
          id="library-results"
          role="region"
          aria-label={t('library.shelfHighlights')}
          tabindex="-1"
          class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
          in:motionFade
        >
          <p>{t('library.noHighlightsYet')}</p>
        </div>
      {:else if visibleHighlights.length === 0}
        <div
          id="library-results"
          role="region"
          aria-label={t('library.shelfHighlights')}
          tabindex="-1"
          class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
          in:motionFade
        >
          <p>{t('library.noHighlightsMatch')}</p>
          {#if highlightFiltersActive}
            <button
              class="btn preset-tonal-surface mt-2 min-h-11 h-auto !whitespace-normal"
              type="button"
              onclick={clearHighlightFilters}
            >
              {t('library.clearHighlightFilters')}
            </button>
          {/if}
        </div>
      {:else}
        <section
          id="library-results"
          bind:this={virtualGrid}
          data-highlights-feed
          class="mt-6"
          tabindex="-1"
          aria-label={t('library.shelfHighlights')}
        >
          {#if highlightsVirtualWindow.topSpacerPx > 0}
            <div
              aria-hidden="true"
              style={`height: ${highlightsVirtualWindow.topSpacerPx}px;`}
            ></div>
          {/if}
          <div class="space-y-3">
            {#each renderedHighlights as item (item.key)}
              {@const highlightBook = displayableBooksById.get(item.bookId) ?? null}
              {@const highlightUnavailableOffline =
                !highlightBook?.downloadPath && (offline || serverTransferBlocked)}
              {@const highlightRemovedUnavailable =
                !highlightBook?.downloadPath &&
                (!highlightBook || highlightBook.remoteAvailable === false)}
              {@const highlightOpenDisabled =
                !highlightBook ||
                downloadingBookId === highlightBook.id ||
                highlightUnavailableOffline ||
                highlightRemovedUnavailable}
              {@const savedDateLabel = formatAnnotationDate(item.savedAt, getResolvedLocale())}
              <article
                use:observeHighlightCard={item.key}
                class="preset-tonal-surface rounded-xl border border-surface-300-700/60 p-4 space-y-3 text-left"
                data-highlight-id={item.key}
                data-highlight-book-id={item.bookId}
              >
                <p class="text-xs font-medium text-surface-700-300" data-highlight-meta>
                  {item.chapter ? `${item.bookTitle} · ${item.chapter}` : item.bookTitle}
                </p>
                <blockquote
                  class="text-sm leading-relaxed text-surface-950-50 sm:text-base"
                  data-highlight-excerpt
                >
                  “{item.excerpt}”
                </blockquote>
                {#if item.note}
                  <p
                    class="rounded-lg border-l-2 border-primary-500 bg-surface-200-800/60 px-3 py-2 text-xs text-surface-800-200 sm:text-sm"
                    data-highlight-note
                  >
                    {item.note}
                  </p>
                {/if}
                {#if highlightUnavailableOffline}
                  <p class="text-xs font-medium text-warning-700-300" data-highlight-offline-notice>
                    {t('library.highlightOfflineUnavailable')}
                  </p>
                {:else if highlightRemovedUnavailable}
                  <p class="text-xs font-medium text-warning-700-300" data-highlight-offline-notice>
                    {t('library.highlightRemovedUnavailable')}
                  </p>
                {/if}
                <div class="flex items-center justify-between gap-2 pt-1">
                  <span class="text-xs text-surface-700-300" data-highlight-date>
                    {savedDateLabel}
                  </span>
                  <button
                    class="btn btn-sm min-h-11 gap-1 px-3 text-xs font-semibold text-primary-700-300 hover:preset-tonal-primary sm:text-sm"
                    type="button"
                    data-highlight-open
                    disabled={highlightOpenDisabled}
                    aria-label={t('library.openHighlightInBookAriaLabel', {
                      title: item.bookTitle,
                    })}
                    onclick={() => {
                      if (highlightBook) {
                        void open(highlightBook, {
                          initialCfi: item.annotation.cfi,
                          launchSource: 'highlights',
                        });
                      }
                    }}
                  >
                    <span>{t('library.openInBook')}</span>
                    <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                      <path
                        fill="currentColor"
                        d="m12 4-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z"
                      />
                    </svg>
                  </button>
                </div>
              </article>
            {/each}
          </div>
          {#if highlightsVirtualWindow.bottomSpacerPx > 0}
            <div
              aria-hidden="true"
              style={`height: ${highlightsVirtualWindow.bottomSpacerPx}px;`}
            ></div>
          {/if}
        </section>
      {/if}
    {:else if visibleBooks.length === 0}
      <div
        id="library-results"
        role="region"
        aria-label={t('library.booksSectionAriaLabel')}
        tabindex="-1"
        class="mt-20 flex flex-col items-center gap-3 text-center text-surface-700-300"
        in:motionFade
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
        {:else if activeShelf !== 'all' && shelfBooks.length === 0 && !downloadedOnly && !authorFilter && !seriesFilter && !genreFilter && !tagFilter}
          <p>{t('library.noBooksInShelf', { shelf: activeShelfLabel })}</p>
          <button
            class="btn preset-tonal-surface mt-2 min-h-11 h-auto !whitespace-normal"
            type="button"
            onclick={(event) => selectShelf('all', event)}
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
                onclick={(event) => selectShelf('all', event)}
              >
                {t('library.showAllBooks')}
              </button>
            {/if}
            {#if downloadedOnly || readingStatus !== 'all' || authorFilter || seriesFilter || genreFilter || tagFilter}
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
        onpointerdown={handleResultsPointerDown}
        onfocusin={handleResultsFocusIn}
        onfocusout={handleResultsFocusOut}
      >
        {#each renderedRows as rowIndex (rowIndex)}
          {@const rowStart = rowIndex * gridColumns}
          {@const rowEnd = Math.min(visibleBooks.length, rowStart + gridColumns)}
          <div
            class="absolute inset-x-0 grid items-start gap-x-4 [overflow-anchor:none]"
            style={`height: ${rowHeight}px; top: ${rowIndex * rowHeight}px; grid-template-columns: repeat(${gridColumns}, minmax(0, 1fr)); contain: size layout style;`}
          >
            {#each visibleBooks.slice(rowStart, rowEnd) as book, bookOffset (book.id)}
              {@const bookIndex = rowStart + bookOffset}
              {@const bookCover = covers.get(bookCoverKey(book) ?? '')}
              {@const bookSeries = distinctBookSeries(book)}
              {@const bookSize = formatBookFileSize(book, getResolvedLocale())}
              {@const isOpeningBook =
                resolvingOpenProgress && openingBookId === book.id && downloadingBookId !== book.id}
              {@const bookConflict = conflictBookIds.has(book.id)
                ? heldConflictForBook(book.id)
                : null}
              <article
                use:observeBookCard
                class="relative min-w-0 text-left"
                data-book-id={book.id}
                data-book-index={bookIndex}
                aria-busy={isOpeningBook ? 'true' : undefined}
                oncontextmenu={(event) => {
                  event.preventDefault();
                  openMenu(book);
                }}
              >
                {#if viewMode === 'list'}
                  <div class="library-list-card group relative">
                    {@render cardOpenButton(book, bookIndex, false)}
                    <div
                      class="library-list-card-inner preset-tonal-surface pointer-events-none relative flex min-h-24 items-center gap-4 rounded-lg p-3 text-left shadow-md transition-shadow duration-300 group-hover:shadow-xl"
                    >
                      <div class="relative h-20 w-14 shrink-0 overflow-hidden rounded-md">
                        {#if bookCover}
                          <img
                            class="h-full w-full object-cover"
                            src={bookCover}
                            loading="lazy"
                            decoding="async"
                            alt=""
                          />
                        {/if}
                        {@render coverBadges(
                          book,
                          'absolute left-1 top-1 h-6 w-6 p-0',
                          'absolute left-1 top-8 h-6 w-6 p-0',
                        )}
                        {@render ratingBadge(book, 'absolute bottom-1 left-1 h-5 px-1')}
                      </div>
                      <div class="library-list-card-body min-w-0 flex-1">
                        <h2
                          class="line-clamp-2 break-words font-serif text-base leading-snug text-surface-950-50"
                        >
                          {book.title}
                        </h2>
                        <div class="mt-1 flex items-center justify-between gap-2">
                          <p class="min-w-0 truncate text-sm text-surface-700-300">
                            {book.author ?? t('library.unknownAuthor')}
                          </p>
                          {#if bookConflict}
                            <button
                              type="button"
                              class="pointer-events-auto relative z-20 -my-2 inline-flex min-h-11 shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2"
                              data-book-conflict-badge
                              aria-label={t('library.conflictBadgeAriaLabel', {
                                title: book.title,
                              })}
                              disabled={reviewingConflictBookId !== null || acceptingRemoteProgress}
                              onclick={(event) => {
                                event.stopPropagation();
                                void reviewHeldConflict(bookConflict, event.currentTarget);
                              }}
                              onkeydown={(event) =>
                                void continueTabbing(event, bookIndex, 'conflict')}
                            >
                              <span
                                class="badge preset-tonal-warning inline-flex items-center gap-0.5 rounded-full border border-warning-500/40 px-2 py-0.5 text-xs font-medium"
                              >
                                {t('library.conflictBadge')}
                                <span aria-hidden="true">›</span>
                              </span>
                            </button>
                          {/if}
                        </div>
                        {#if bookSeries && bookSize}
                          <p class="mt-1 truncate text-xs text-surface-700-300">
                            {bookSeries} ·
                            <span class="tabular-nums" data-book-size>{bookSize}</span>
                          </p>
                        {:else if bookSeries}
                          <p class="mt-1 truncate text-xs text-surface-700-300">{bookSeries}</p>
                        {:else if bookSize}
                          <p
                            class="mt-1 truncate text-xs tabular-nums text-surface-700-300"
                            data-book-size
                          >
                            {bookSize}
                          </p>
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
                        {#if isOpeningBook}
                          <p
                            class="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-primary-700-300"
                            data-opening-indicator
                          >
                            <svg
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              class="h-3.5 w-3.5 shrink-0 animate-spin"
                            >
                              <path
                                fill="currentColor"
                                d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
                              />
                            </svg>
                            <span>{t('library.openingDownloadedBook')}</span>
                          </p>
                        {/if}
                        {#if downloadingBookId === book.id}
                          {@render downloadProgressBar(
                            book,
                            'mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700',
                          )}
                        {/if}
                        {@render readingProgressBar(
                          book,
                          'mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-300-700',
                        )}
                        {@render cardTransferControls(book, bookIndex, 'relative z-20 mt-2 gap-2')}
                      </div>
                      {@render cardActionsButton(
                        book,
                        bookIndex,
                        'library-list-card-actions pointer-events-auto relative z-10 shrink-0 flex items-center',
                      )}
                    </div>
                  </div>
                {:else}
                  <div class="group relative">
                    {@render cardOpenButton(book, bookIndex, true)}
                    <div
                      class="preset-tonal-surface pointer-events-none relative aspect-[2/3] overflow-hidden rounded-lg shadow-md transition-shadow duration-300 group-hover:shadow-xl"
                    >
                      {#if bookCover}
                        <img
                          class="library-cover-image h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-[1.04]"
                          src={bookCover}
                          loading="lazy"
                          decoding="async"
                          alt=""
                        />
                      {/if}
                      {@render coverBadges(
                        book,
                        'absolute left-2 top-2 h-7 w-7 p-0 shadow-md',
                        'absolute left-2 top-10 h-7 w-7 p-0 shadow-md',
                      )}
                      {@render ratingBadge(book, 'absolute bottom-3 left-2 z-10 h-6 px-1.5')}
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
                      {:else if isOpeningBook}
                        <span
                          class="badge-icon preset-filled-primary-600-400 absolute left-2 top-2 h-7 w-7 p-0 shadow-md"
                          data-opening-indicator
                          aria-hidden="true"
                        >
                          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 animate-spin">
                            <path
                              fill="currentColor"
                              d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
                            />
                          </svg>
                        </span>
                      {/if}
                      {@render cardTransferControls(
                        book,
                        bookIndex,
                        'absolute inset-x-1.5 bottom-3 z-20 justify-end gap-1.5',
                      )}
                      {@render readingProgressBar(
                        book,
                        'pointer-events-none absolute inset-x-0 bottom-0 z-10 h-2',
                      )}
                    </div>
                    {@render cardActionsButton(book, bookIndex)}
                    <div class="pointer-events-none mt-3">
                      <h2
                        class="line-clamp-2 font-serif text-base leading-snug text-surface-950-50"
                      >
                        {book.title}
                      </h2>
                      <div class="mt-1 flex items-center justify-between gap-2">
                        <p class="min-w-0 truncate text-sm text-surface-700-300">
                          {book.author ?? t('library.unknownAuthor')}
                        </p>
                        {#if bookConflict}
                          <button
                            type="button"
                            class="pointer-events-auto relative z-20 -my-2 inline-flex min-h-11 shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2"
                            data-book-conflict-badge
                            aria-label={t('library.conflictBadgeAriaLabel', {
                              title: book.title,
                            })}
                            disabled={reviewingConflictBookId !== null || acceptingRemoteProgress}
                            onclick={(event) => {
                              event.stopPropagation();
                              void reviewHeldConflict(bookConflict, event.currentTarget);
                            }}
                            onkeydown={(event) =>
                              void continueTabbing(event, bookIndex, 'conflict')}
                          >
                            <span
                              class="badge preset-tonal-warning inline-flex items-center gap-0.5 rounded-full border border-warning-500/40 px-2 py-0.5 text-xs font-medium"
                            >
                              {t('library.conflictBadge')}
                              <span aria-hidden="true">›</span>
                            </span>
                          </button>
                        {/if}
                      </div>
                      {#if bookSeries && bookSize}
                        <p class="mt-1 truncate text-xs text-surface-700-300">
                          {bookSeries} · <span class="tabular-nums" data-book-size>{bookSize}</span>
                        </p>
                      {:else if bookSeries}
                        <p class="mt-1 truncate text-xs text-surface-700-300">{bookSeries}</p>
                      {:else if bookSize}
                        <p
                          class="mt-1 truncate text-xs tabular-nums text-surface-700-300"
                          data-book-size
                        >
                          {bookSize}
                        </p>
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
  </main>
{/if}

{#if actionMenuBook}
  {@const book = actionMenuBook}
  {@const actionMenuSeries = distinctBookSeries(book)}
  {@const actionMenuSeriesFilter = book.series?.trim() ?? ''}
  {@const actionMenuFileSize = formatBookFileSize(book, getResolvedLocale())}
  {@const actionMenuInWantToRead = wantToReadSeriesIds.has(book.seriesId)}
  {@const actionMenuSeriesScopedWantToRead =
    (shelfCatalog.bookCountBySeriesId.get(book.seriesId) ?? 0) > 1}
  {@const actionMenuConflict =
    !localAccessBlocked && conflictBookIds.has(book.id) ? heldConflictForBook(book.id) : null}
  <DialogShell
    bind:dialogElement={actionMenuDialog}
    labelledBy="book-actions-title"
    ariaDescribedBy={book.remoteAvailable === false ? 'book-actions-removed-warning' : undefined}
    inert={libraryConfirm !== null || settingsVisible || conflict !== null}
    onClose={() => {
      if (libraryConfirm !== null) {
        if (libraryConfirmRef) libraryConfirmRef.requestCancel();
        else cancelLibraryConfirm();
      } else {
        closeMenu();
      }
    }}
  >
    {#snippet header()}
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0 flex-1">
          <p class="text-xs uppercase tracking-wider text-surface-700-300">
            {t('bookActions.eyebrow')}
          </p>
          <h2
            id="book-actions-title"
            class="mt-1 line-clamp-2 [overflow-wrap:anywhere] font-serif text-2xl leading-tight text-surface-950-50"
          >
            {book.title}
          </h2>
          <p class="mt-0.5 truncate text-sm text-surface-700-300">
            {book.author ?? t('library.unknownAuthor')}
          </p>
          {#if actionMenuSeries && actionMenuFileSize}
            <p class="mt-0.5 truncate text-xs text-surface-700-300">
              {actionMenuSeries} ·
              <span class="tabular-nums" data-book-actions-size>{actionMenuFileSize}</span>
            </p>
          {:else if actionMenuSeries}
            <p class="mt-0.5 truncate text-xs text-surface-700-300">{actionMenuSeries}</p>
          {:else if actionMenuFileSize}
            <p
              class="mt-0.5 truncate text-xs tabular-nums text-surface-700-300"
              data-book-actions-size
            >
              {actionMenuFileSize}
            </p>
          {/if}
        </div>
        <button
          class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 !p-0"
          type="button"
          disabled={actionMenuBusy}
          onclick={() => closeMenu()}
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
    {/snippet}

    {#if actionMenuBook.remoteAvailable === false}
      <div
        id="book-actions-removed-warning"
        class="mb-4 flex items-start gap-2.5 rounded-xl preset-tonal-warning p-3 text-sm"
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
      <p class="mb-4 break-words rounded-md p-2.5 text-xs preset-tonal-warning">
        {t('bookActions.outdatedWarning')}
      </p>
    {/if}

    {#if actionMenuConflict && !localAccessBlocked}
      <div
        id="book-actions-conflict-warning"
        class="mb-4 flex items-start gap-2.5 rounded-xl preset-tonal-warning p-3 text-sm"
        data-book-actions-conflict-summary
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="mt-0.5 h-5 w-5 shrink-0">
          <path
            fill="currentColor"
            d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
          />
        </svg>
        <div class="min-w-0 flex-1 space-y-0.5">
          <p class="font-medium break-words">{t('bookActions.conflictSummaryTitle')}</p>
          <p class="text-xs break-words">{heldConflictDetailText(actionMenuConflict)}</p>
        </div>
      </div>
    {/if}

    {#if offline && actionMenuBook.remoteAvailable !== false}
      <p
        id="book-actions-offline-note"
        class="mb-4 break-words rounded-md p-2.5 text-xs preset-tonal-surface"
        role="status"
      >
        {t('bookActions.wantToReadOffline')}
      </p>
    {/if}

    {#if actionMenuError && !actionMenuBusy}
      <p
        id="book-actions-error"
        class="mb-4 break-words rounded-md p-2.5 text-sm preset-tonal-error"
        role="alert"
      >
        {actionMenuError}
      </p>
    {/if}

    <div class="grid grid-cols-1 gap-2">
      <button
        class="btn btn-multiline min-h-11 preset-filled-primary-700-300 justify-start text-left"
        type="button"
        disabled={actionMenuBusy ||
          (!actionMenuBook.downloadPath &&
            (Boolean(downloadingBookId) ||
              offline ||
              serverTransferBlocked ||
              actionMenuBook.remoteAvailable === false))}
        onclick={() => {
          if (actionMenuBusy) return;
          const book = actionMenuBook;
          if (book) {
            const handoff = dismissMenuForHandoff();
            void open(book, { handoff });
          } else {
            closeMenu();
          }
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
      {#if actionMenuConflict && !localAccessBlocked}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-warning justify-start text-left"
          type="button"
          data-book-action-review-conflict
          disabled={actionMenuBusy || reviewingConflictBookId !== null || conflictBusy}
          onclick={() => {
            if (actionMenuBusy || reviewingConflictBookId !== null || conflictBusy) return;
            void reviewHeldConflict(actionMenuConflict, actionMenuOpener, { fromMenu: true });
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M12 2 1 21h22L12 2Zm0 4.2L19.5 19h-15L12 6.2ZM11 10v4h2v-4h-2Zm0 5v2h2v-2h-2Z"
            />
          </svg>
          <span>{t('library.reviewConflict')}</span>
        </button>
      {/if}
      {#if actionMenuBook.downloadPath && actionMenuBook.downloadOutdated && actionMenuBook.remoteAvailable !== false}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-warning justify-start text-left"
          type="button"
          disabled={actionMenuBusy ||
            Boolean(downloadingBookId) ||
            resolvingOpenProgress ||
            offline ||
            serverTransferBlocked}
          onclick={() => {
            if (actionMenuBusy) return;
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
          disabled={actionMenuBusy ||
            Boolean(downloadingBookId) ||
            resolvingOpenProgress ||
            offline ||
            serverTransferBlocked ||
            actionMenuBook.remoteAvailable === false}
          onclick={() => {
            if (actionMenuBusy) return;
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
        class="btn btn-multiline min-h-11 preset-tonal-secondary justify-start text-left"
        type="button"
        data-book-action-want-to-read
        aria-busy={updatingWantToRead ? 'true' : undefined}
        aria-describedby={offline && actionMenuBook.remoteAvailable !== false
          ? 'book-actions-offline-note'
          : undefined}
        disabled={actionMenuBusy ||
          offline ||
          serverTransferBlocked ||
          actionMenuBook.remoteAvailable === false}
        onclick={() => {
          if (actionMenuBusy) return;
          const targetBook = actionMenuBook;
          if (targetBook) void toggleWantToReadFromMenu(targetBook);
        }}
      >
        {#if actionMenuInWantToRead}
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M17 11v6.97l-5-2.14-5 2.14V5h6V3H7a2 2 0 0 0-2 2v16l7-3 7 3V11h-2Zm4-4h-6V5h6v2Z"
            />
          </svg>
        {:else}
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M17 11v6.97l-5-2.14-5 2.14V5h6V3H7a2 2 0 0 0-2 2v16l7-3 7 3V11h-2Zm4-4h-2v2h-2V7h-2V5h2V3h2v2h2v2Z"
            />
          </svg>
        {/if}
        <span>
          {#if updatingWantToRead}
            {wantToReadPendingAction === 'remove'
              ? t('bookActions.removingFromWantToRead')
              : t('bookActions.addingToWantToRead')}
          {:else if actionMenuInWantToRead}
            {actionMenuSeriesScopedWantToRead
              ? t('bookActions.removeSeriesFromWantToRead')
              : t('bookActions.removeFromWantToRead')}
          {:else}
            {actionMenuSeriesScopedWantToRead
              ? t('bookActions.addSeriesToWantToRead')
              : t('bookActions.addToWantToRead')}
          {/if}
        </span>
      </button>
      {#if actionMenuBook.syncProgress === false}
        <p class="px-2 text-sm">{t('bookActions.savedOnThisDevice')}</p>
      {:else}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-primary justify-start text-left"
          type="button"
          disabled={actionMenuBusy ||
            offline ||
            serverTransferBlocked ||
            actionMenuBook.remoteAvailable === false}
          onclick={() => {
            if (actionMenuBusy) return;
            const book = actionMenuBook;
            if (book) void syncFurthest(book);
            else closeMenu();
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
      {/if}
      {#if actionMenuSeriesFilter}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-surface justify-start text-left"
          type="button"
          data-book-action-filter-series
          disabled={actionMenuBusy}
          onclick={() => pivotFromMenuBySeries(actionMenuSeriesFilter)}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H8V4h12v12z"
            />
          </svg>
          <span>{t('bookActions.filterBySeries', { series: actionMenuSeriesFilter })}</span>
        </button>
      {/if}
      {#each writersOfBook(actionMenuBook) as writer (writer)}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-surface justify-start text-left"
          type="button"
          data-book-action-filter-author
          disabled={actionMenuBusy}
          onclick={() => pivotFromMenuByAuthor(writer)}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"
            />
          </svg>
          <span>{t('bookActions.filterByAuthor', { author: writer })}</span>
        </button>
      {/each}
      <button
        class="btn btn-multiline min-h-11 preset-tonal-tertiary justify-start text-left"
        type="button"
        disabled={actionMenuBusy}
        onclick={() => {
          if (actionMenuBook) requestMarkDone(actionMenuBook);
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
          disabled={actionMenuBusy}
          aria-describedby={actionMenuBook.remoteAvailable === false
            ? 'book-actions-removed-warning'
            : undefined}
          onclick={() => {
            if (actionMenuBook) void removeFromMenu(actionMenuBook);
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

    {#if (actionMenuBook.genres?.length ?? 0) > 0 || (actionMenuBook.tags?.length ?? 0) > 0}
      <div
        class="mt-4 space-y-2.5 border-t border-surface-300-700/60 pt-3"
        data-book-actions-taxonomy
      >
        {#if (actionMenuBook.genres?.length ?? 0) > 0}
          <div>
            <p class="mb-1.5 text-xs font-medium text-surface-700-300">
              {t('bookActions.genresLabel')}
            </p>
            <div class="flex flex-wrap gap-1.5">
              {#each actionMenuBook.genres ?? [] as genre (genre)}
                <button
                  type="button"
                  class="btn btn-sm preset-tonal-primary min-h-11 h-auto max-w-full !whitespace-normal break-words px-3 py-1.5 text-left text-xs sm:text-sm"
                  data-book-action-filter-genre={genre}
                  aria-label={t('bookActions.filterByGenre', { genre })}
                  title={t('bookActions.filterByGenre', { genre })}
                  disabled={actionMenuBusy}
                  onclick={() => pivotFromMenuByGenre(genre)}
                >
                  {genre}
                </button>
              {/each}
            </div>
          </div>
        {/if}
        {#if (actionMenuBook.tags?.length ?? 0) > 0}
          <div>
            <p class="mb-1.5 text-xs font-medium text-surface-700-300">
              {t('bookActions.tagsLabel')}
            </p>
            <div class="flex flex-wrap gap-1.5">
              {#each actionMenuBook.tags ?? [] as tag (tag)}
                <button
                  type="button"
                  class="btn btn-sm preset-tonal-surface min-h-11 h-auto max-w-full !whitespace-normal break-words px-3 py-1.5 text-left text-xs sm:text-sm"
                  data-book-action-filter-tag={tag}
                  aria-label={t('bookActions.filterByTag', { tag })}
                  title={t('bookActions.filterByTag', { tag })}
                  disabled={actionMenuBusy}
                  onclick={() => pivotFromMenuByTag(tag)}
                >
                  {tag}
                </button>
              {/each}
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if actionMenuSynopsis}
      <div class="mt-4 border-t border-surface-300-700/60 pt-3">
        <p
          id="book-actions-synopsis"
          bind:this={actionMenuSynopsisEl}
          class="break-words whitespace-pre-line text-sm text-surface-800-200 {actionMenuSynopsisExpanded
            ? ''
            : 'line-clamp-4'}"
        >
          {actionMenuSynopsis}
        </p>
        {#if actionMenuSynopsisCollapsible}
          <button
            type="button"
            class="btn btn-sm btn-multiline preset-tonal-surface mt-2 min-h-11 justify-start px-3 text-left text-xs sm:text-sm"
            data-book-synopsis-toggle
            aria-expanded={actionMenuSynopsisExpanded}
            aria-controls="book-actions-synopsis"
            onclick={() => {
              actionMenuSynopsisExpanded = !actionMenuSynopsisExpanded;
            }}
          >
            {actionMenuSynopsisExpanded
              ? t('bookActions.showLessSynopsis')
              : t('bookActions.showMoreSynopsis')}
          </button>
        {/if}
      </div>
    {/if}

    {#if activeSeriesRatings?.ratings.has(actionMenuBook.seriesId) || activeSeriesRatings?.reviews.has(actionMenuBook.seriesId)}
      {@const menuRating = activeSeriesRatings?.ratings.get(actionMenuBook.seriesId)}
      {@const menuReview = activeSeriesRatings?.reviews.get(actionMenuBook.seriesId)}
      <div class="mt-4 border-t border-surface-300-700/60 pt-3" data-book-actions-rating>
        <p class="text-xs font-medium text-surface-700-300">{t('bookActions.yourRating')}</p>
        {#if menuRating !== undefined}
          <p class="mt-1 flex items-center gap-1 text-sm text-surface-950-50">
            <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 text-warning-700-300">
              <path
                fill="currentColor"
                d="M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"
              />
            </svg>
            <span class="tabular-nums">
              {t('bookActions.ratingOutOfFive', {
                rating: formatRating(menuRating, getResolvedLocale()),
              })}
            </span>
          </p>
        {/if}
        {#if menuReview}
          <p
            class="mt-2 break-words whitespace-pre-line text-sm text-surface-800-200"
            data-book-actions-review
          >
            {menuReview}
          </p>
        {/if}
      </div>
    {/if}

    <BookReadingListNeighbors
      groups={actionMenuReadingLists}
      disabled={actionMenuBusy}
      onOpenBook={openMenuFromReadingList}
      onShowList={pivotFromMenuByReadingList}
    />
  </DialogShell>
{/if}

{#if conflict}
  {@const savingLocalChoice = savingConflictChoice === 'local'}
  {@const savingKavitaChoice =
    savingConflictChoice === 'remote' || (acceptingRemoteProgress && savingConflictChoice === null)}
  <DialogShell
    bind:dialogElement={conflictDialog}
    width="sm"
    labelledBy="sync-conflict-title"
    ariaDescribedBy="sync-conflict-description"
    inert={libraryConfirm !== null || settingsVisible}
    onClose={closeConflict}
  >
    {#snippet header()}
      <div class="flex items-start justify-between gap-3">
        <h2
          id="sync-conflict-title"
          class="min-w-0 flex-1 [overflow-wrap:anywhere] font-serif text-2xl leading-tight"
        >
          {t('conflict.title')}
        </h2>
        <button
          class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 p-0"
          type="button"
          disabled={conflictBusy}
          onclick={closeConflict}
          aria-label={t('common.close')}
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
    {/snippet}

    <p
      id="sync-conflict-description"
      class="break-words text-surface-600-400 [overflow-wrap:anywhere]"
    >
      {t('conflict.descriptionPrefix')}<strong class="break-words">{conflict.book.title}</strong>{t(
        'conflict.descriptionSuffix',
      )}
    </p>
    <dl class="mt-4 grid gap-2 text-sm">
      <div>
        <dt class="font-medium">{t('conflict.thisDevice')}</dt>
        <dd class="break-words">
          {formatConflictLocalPosition(conflict.book, conflict.local)} ·
          {new Date(conflict.local.localUpdatedAt).toLocaleString(getResolvedLocale())}
        </dd>
      </div>
      <div>
        <dt class="font-medium">{t('conflict.kavita')}</dt>
        <dd class="break-words">
          {formatConflictRemotePosition(
            conflict.book,
            conflict.remote,
            conflict.remoteChapterLabel,
          )}
          {#if conflictRemoteUpdatedAt}
            · {new Date(conflictRemoteUpdatedAt).toLocaleString(getResolvedLocale())}
          {/if}
        </dd>
      </div>
    </dl>
    <div class="mt-6 grid grid-cols-1 gap-3">
      <p
        class={conflictError ? 'break-words text-sm text-error-700-300' : 'sr-only'}
        role="alert"
        data-conflict-error
      >
        {conflictError}
      </p>
      <button
        class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
        type="button"
        disabled={conflictBusy}
        aria-busy={savingLocalChoice ? 'true' : undefined}
        onclick={() => void continueFromLocal()}
      >
        {#if savingLocalChoice}
          <svg
            aria-hidden="true"
            class="h-4 w-4 animate-spin motion-reduce:animate-none"
            fill="none"
            viewBox="0 0 24 24"
          >
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"
            ></circle>
            <path class="opacity-85" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z" fill="currentColor"
            ></path>
          </svg>
          <span>{t('conflict.savingChoice')}</span>
        {:else}
          {conflict.url === null ? t('conflict.keepLocal') : t('conflict.continueLocal')}
        {/if}
      </button>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-primary"
        type="button"
        disabled={conflictBusy}
        aria-busy={savingKavitaChoice ? 'true' : undefined}
        onclick={() => void continueFromKavita()}
      >
        {#if savingKavitaChoice}
          <svg
            aria-hidden="true"
            class="h-4 w-4 animate-spin motion-reduce:animate-none"
            fill="none"
            viewBox="0 0 24 24"
          >
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"
            ></circle>
            <path class="opacity-85" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z" fill="currentColor"
            ></path>
          </svg>
          <span>{t('conflict.savingChoice')}</span>
        {:else}
          {conflict.url === null ? t('conflict.useKavita') : t('conflict.continueKavita')}
        {/if}
      </button>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-surface"
        type="button"
        disabled={conflictBusy}
        onclick={closeConflict}
      >
        {t('common.cancel')}
      </button>
    </div>
  </DialogShell>
{/if}

{#if settingsVisible}
  <DialogShell
    bind:dialogElement={settingsDialog}
    labelledBy="library-settings-title"
    inert={libraryConfirm !== null}
    onClose={() => {
      if (libraryConfirm !== null) {
        if (libraryConfirmRef) libraryConfirmRef.requestCancel();
        else cancelLibraryConfirm();
      } else if (editingServerAddress) {
        cancelServerAddressEdit();
      } else if (!settingsDismissBusy) {
        closeSettings();
      }
    }}
  >
    {#snippet header()}
      <div class="flex items-start justify-between gap-3">
        <h2
          id="library-settings-title"
          class="min-w-0 flex-1 [overflow-wrap:anywhere] font-serif text-2xl leading-tight sm:text-3xl"
        >
          {t('settings.title')}
        </h2>
        <button
          class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 p-0"
          type="button"
          onclick={() => closeSettings()}
          disabled={settingsDismissBusy}
          aria-label={t('settings.closeAriaLabel')}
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
    {/snippet}

    <section class="mt-3 min-w-0" aria-labelledby="library-settings-appearance-title">
      <h3
        id="library-settings-appearance-title"
        class="break-words text-lg font-medium [overflow-wrap:anywhere]"
      >
        {t('settings.appearanceTitle')}
      </h3>
      <p class="mt-1 break-words text-sm text-surface-700-300 [overflow-wrap:anywhere]">
        {t('settings.appearanceDescription')}
      </p>
      <div class="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <button
          class="btn btn-multiline min-h-11 {pendingMode === 'system'
            ? 'preset-filled-primary-700-300'
            : 'preset-tonal-surface'}"
          type="button"
          aria-pressed={pendingMode === 'system'}
          onclick={() => void updateMode('system')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 0 1 0-16v16z"
            />
          </svg>
          {t('common.system')}
        </button>
        <button
          class="btn btn-multiline min-h-11 {pendingMode === 'light'
            ? 'preset-filled-primary-700-300'
            : 'preset-tonal-surface'}"
          type="button"
          aria-pressed={pendingMode === 'light'}
          onclick={() => void updateMode('light')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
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
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path
              fill="currentColor"
              d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.39 5.39 0 0 1-4.4 2.26 5.4 5.4 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z"
            />
          </svg>
          {t('common.dark')}
        </button>
      </div>

      <p
        class="mt-6 break-words text-xs uppercase tracking-wider text-surface-700-300 [overflow-wrap:anywhere]"
      >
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

      <div class="mt-6 min-w-0">
        <LanguageSelect
          id="library-settings-language"
          onchange={(event) => void updateLocale(event)}
        />
      </div>

      <div
        class="mt-3 flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
      >
        <span
          class="min-w-0 flex-1 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]"
        >
          {t('settings.showRatingBadges')}
        </span>
        <button
          class="switch-button"
          type="button"
          role="switch"
          aria-checked={ratingBadgesEnabled}
          aria-label={t('settings.showRatingBadges')}
          data-setting="rating-badges"
          onclick={() => void updateRatingBadges(!ratingBadgesEnabled)}
        >
          <span
            class={`switch-track ${ratingBadgesEnabled ? 'switch-checked' : ''}`}
            aria-hidden="true"
          >
            <span class="switch-thumb"></span>
          </span>
        </button>
      </div>

      <p
        class="mt-6 break-words text-xs uppercase tracking-wider text-surface-700-300 [overflow-wrap:anywhere]"
      >
        {t('settings.syncSectionTitle')}
      </p>
      <p class="mt-1 break-words text-sm text-surface-700-300 [overflow-wrap:anywhere]">
        {t('settings.syncDescription')}
      </p>
      <div
        class="mt-2 flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
      >
        <span
          class="min-w-0 flex-1 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]"
        >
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
      <div
        class="mt-2 flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
      >
        <span
          class="min-w-0 flex-1 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]"
        >
          {t('settings.reopenLastBook')}
        </span>
        <button
          class="switch-button"
          type="button"
          role="switch"
          aria-checked={reopenLastBookEnabled}
          aria-label={t('settings.reopenLastBook')}
          data-setting="reopen-last-book"
          onclick={() => void updateReopenLastBook(!reopenLastBookEnabled)}
        >
          <span
            class={`switch-track ${reopenLastBookEnabled ? 'switch-checked' : ''}`}
            aria-hidden="true"
          >
            <span class="switch-thumb"></span>
          </span>
        </button>
      </div>

      {#if nativePlatform}
        <p
          class="mt-6 break-words text-xs uppercase tracking-wider text-surface-700-300 [overflow-wrap:anywhere]"
        >
          {t('settings.readingControlsTitle')}
        </p>
        <p class="mt-1 break-words text-sm text-surface-700-300 [overflow-wrap:anywhere]">
          {t('settings.readingControlsDescription')}
        </p>
        <div
          class="mt-2 flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
        >
          <span
            class="min-w-0 flex-1 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]"
          >
            {t('reader.appearance.volumeButtons')}
          </span>
          <button
            class="switch-button"
            type="button"
            role="switch"
            aria-checked={volumeButtonsEnabled}
            aria-label={t('reader.appearance.volumeButtons')}
            data-setting="volume-buttons"
            onclick={() => void updateHardwareButtons({ volumeButtons: !volumeButtonsEnabled })}
          >
            <span
              class={`switch-track ${volumeButtonsEnabled ? 'switch-checked' : ''}`}
              aria-hidden="true"
            >
              <span class="switch-thumb"></span>
            </span>
          </button>
        </div>
        <div
          class="mt-2 flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl preset-tonal-surface px-3 py-3"
        >
          <span
            class="min-w-0 flex-1 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]"
          >
            {t('reader.appearance.invertHardwareButtons')}
          </span>
          <button
            class="switch-button"
            type="button"
            role="switch"
            aria-checked={invertHardwareButtonsEnabled}
            aria-label={t('reader.appearance.invertHardwareButtons')}
            data-setting="invert-hardware-buttons"
            onclick={() =>
              void updateHardwareButtons({
                invertHardwareButtons: !invertHardwareButtonsEnabled,
              })}
          >
            <span
              class={`switch-track ${invertHardwareButtonsEnabled ? 'switch-checked' : ''}`}
              aria-hidden="true"
            >
              <span class="switch-thumb"></span>
            </span>
          </button>
        </div>
      {/if}
    </section>

    <section class="mt-7 min-w-0" aria-labelledby="library-settings-connection-title">
      <h3
        id="library-settings-connection-title"
        class="break-words text-lg font-medium [overflow-wrap:anywhere]"
      >
        {t('settings.connectionTitle')}
      </h3>
      <p class="mt-1 break-words text-sm text-surface-700-300">
        {t('settings.connectionDescription')}
      </p>
      <dl class="mt-3 min-w-0 space-y-2 text-sm">
        <div class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt class="min-w-0 break-words text-surface-700-300">{t('settings.serverLabel')}</dt>
          <dd class="min-w-0 break-url sm:text-right">{activeServer.displayName}</dd>
        </div>
        <div class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt class="min-w-0 break-words text-surface-700-300">{t('settings.addressLabel')}</dt>
          <dd class="min-w-0 break-url sm:text-right">{activeServer.baseUrl}</dd>
        </div>
      </dl>
      {#if editingServerAddress}
        <form
          bind:this={serverAddressEditor}
          class="mt-3 grid min-w-0 gap-3 rounded-xl preset-tonal-surface p-4"
          novalidate
          onsubmit={updateServerAddress}
        >
          <label class="label min-w-0">
            <span class="label-text min-w-0 break-words [overflow-wrap:anywhere]">
              {t('onboarding.newServerAddressLabel')}
            </span>
            <input
              id="settings-server-url"
              class="input min-h-11 min-w-0 w-full"
              type="url"
              inputmode="url"
              autocomplete="url"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder="https://books.example.com"
              bind:value={nextServerUrl}
              onpaste={handleSettingsServerUrlPaste}
              aria-invalid={addressInvalidField === 'address' || undefined}
              aria-describedby={addressError ? 'settings-address-error' : undefined}
              disabled={savingServerAddress}
              required
            />
          </label>
          <p class="min-w-0 break-words text-xs text-surface-700-300">
            {t('settings.changeAddressHelp')}
          </p>
          {#if nextServerUrl.trim().toLowerCase().startsWith('http://')}
            <label
              class="card preset-tonal-warning flex min-h-12 min-w-0 items-start gap-3 p-3 text-sm"
              transition:motionFade
            >
              <input
                class="checkbox mt-0.5 shrink-0"
                type="checkbox"
                bind:checked={allowInsecureServerUrl}
                disabled={savingServerAddress}
              />
              <span class="min-w-0 break-words">{t('onboarding.allowHttp')}</span>
            </label>
          {/if}
          <div
            id="settings-address-error"
            role="alert"
            class="min-w-0 break-words"
            class:alert={addressError}
            class:preset-tonal-error={addressError}
          >
            {addressError}
          </div>
          <div class="flex min-w-0 flex-wrap gap-2">
            <button
              class="btn btn-multiline preset-filled-primary-700-300 min-h-11 min-w-0"
              type="submit"
              disabled={savingServerAddress ||
                replacingApiKey ||
                transitioningConnection ||
                offline}
            >
              {savingServerAddress ? t('settings.testing') : t('settings.saveAddress')}
            </button>
            <button
              class="btn btn-multiline preset-tonal-surface min-h-11 min-w-0"
              type="button"
              onclick={cancelServerAddressEdit}
              disabled={savingServerAddress || replacingApiKey || transitioningConnection}
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      {:else}
        <button
          bind:this={changeServerAddressButton}
          class="btn btn-multiline min-h-11 min-w-0 preset-tonal-surface mt-3"
          type="button"
          disabled={downloadActive ||
            cleanupInProgress ||
            removingBook ||
            retryingCredentialCleanup ||
            savingServerAddress ||
            replacingApiKey ||
            transitioningConnection ||
            deletingServer}
          onclick={openServerAddressEdit}
        >
          {t('settings.changeServerAddress')}
        </button>
      {/if}
      {#if hasPendingCleanup}
        <div
          id="settings-credential-cleanup-warning"
          class="alert preset-tonal-warning mt-3 flex flex-wrap items-center justify-between gap-3"
          role="alert"
        >
          <p class="min-w-0 flex-1 break-words text-sm">
            {credentialCleanupWarning || t('settings.warning.staleCredentialCleanup')}
          </p>
          <button
            class="btn btn-sm btn-multiline preset-tonal-warning min-h-11"
            type="button"
            onclick={() => void retryCredentialCleanup()}
            disabled={retryingCredentialCleanup ||
              savingServerAddress ||
              replacingApiKey ||
              transitioningConnection ||
              deletingServer}
          >
            {retryingCredentialCleanup ? t('library.cleaningUp') : t('library.retryCleanup')}
          </button>
        </div>
      {/if}
      {#if addressStatusMessage}
        <p class="mt-2 text-sm text-surface-700-300" role="status">{addressStatusMessage}</p>
      {/if}
      {#if insecureServer()}
        <div class="alert preset-tonal-warning mt-4" role="alert">
          {t('settings.plainHttpWarning')}
        </div>
      {/if}

      <form class="mt-4 grid min-w-0 gap-3" novalidate onsubmit={updateApiKey}>
        <div class="label min-w-0">
          <label
            for="replacement-api-key"
            class="label-text min-w-0 break-words [overflow-wrap:anywhere]"
          >
            {t('settings.replaceApiKey')}
          </label>
          <div class="responsive-input-row">
            <input
              id="replacement-api-key"
              class="input min-h-11 min-w-0 flex-1"
              type={showReplacementKey ? 'text' : 'password'}
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              autocomplete="off"
              bind:value={replacementApiKey}
              placeholder={t('settings.replaceApiKeyPlaceholder')}
              disabled={replacingApiKey || savingServerAddress || deletingServer}
              aria-invalid={Boolean(settingsError) || undefined}
              aria-describedby={settingsError ? 'settings-key-error' : undefined}
              required
            />
            <button
              class="btn btn-multiline min-h-11 preset-tonal-surface"
              type="button"
              disabled={replacingApiKey || savingServerAddress || deletingServer}
              onclick={() => (showReplacementKey = !showReplacementKey)}
            >
              {showReplacementKey ? t('onboarding.hideKey') : t('onboarding.showKey')}
            </button>
            <button
              class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
              type="submit"
              disabled={replacingApiKey || savingServerAddress || deletingServer || offline}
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
          bind:this={deleteServerButton}
          class="btn btn-multiline min-h-11 preset-tonal-error"
          type="button"
          onclick={() => {
            if (libraryConfirmBusy) return;
            editingServerAddress = false;
            addressErrorCause = null;
            addressInvalidField = null;
            const confirmId = ++libraryConfirmSequence;
            const session = captureNotesBackupSettingsSession();
            libraryConfirm = {
              id: confirmId,
              kind: 'delete-server',
              opener: deleteServerButton ?? activeElement(),
              settingsSessionId: settingsSequence,
            };
            void hydrateDeleteServerConfirmSavedNotes(confirmId, session);
          }}
          disabled={downloadActive ||
            cleanupInProgress ||
            removingBook ||
            deletingServer ||
            savingServerAddress ||
            replacingApiKey ||
            transitioningConnection ||
            retryingCredentialCleanup}
        >
          {t('settings.deleteServer')}
        </button>
      </form>
    </section>

    <section class="mt-7 min-w-0" aria-labelledby="library-settings-storage-title">
      <h3
        id="library-settings-storage-title"
        tabindex="-1"
        class="break-words text-lg font-medium [overflow-wrap:anywhere] focus:outline-none"
      >
        {t('settings.storageTitle')}
      </h3>
      <p class="mt-1 break-words text-sm text-surface-700-300 [overflow-wrap:anywhere]">
        {t('settings.storageDescription')}
      </p>
      <div class="mt-3 grid grid-cols-1 gap-2">
        <button
          class="btn btn-multiline min-h-11 preset-outlined-error-500 w-full"
          type="button"
          onclick={clearCache}
        >
          {t('settings.clearCoverCache')}
        </button>
        <button
          class="btn btn-multiline min-h-11 preset-tonal-error w-full"
          type="button"
          disabled={downloadActive ||
            cleanupInProgress ||
            removingBook ||
            deletingServer ||
            savingServerAddress ||
            replacingApiKey ||
            transitioningConnection ||
            retryingCredentialCleanup ||
            localAccessBlocked ||
            removableDownloadCount === 0}
          onclick={requestRemoveAllDownloads}
        >
          {t('settings.removeAllDownloads')}
        </button>
      </div>
      <dl class="mt-4 space-y-2 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <dt class="text-surface-700-300">{t('settings.downloadedStorage')}</dt>
          <dd class="tabular-nums">
            {t('settings.megabytes', {
              value: downloadedMegabytesFormatter.format(downloadedStorageBytes / 1_048_576),
            })}
          </dd>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <dt class="text-surface-700-300">{t('settings.coverCacheStorage')}</dt>
          <dd class="tabular-nums">
            {t('settings.megabytes', {
              value: downloadedMegabytesFormatter.format(
                (localAccessBlocked ? 0 : coverCacheStorageBytes) / 1_048_576,
              ),
            })}
          </dd>
        </div>
        <div
          class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-surface-300-700/60 pt-2 font-medium"
        >
          <dt class="text-surface-900-100">{t('settings.totalStorage')}</dt>
          <dd class="tabular-nums">
            {t('settings.megabytes', {
              value: downloadedMegabytesFormatter.format(totalStorageBytes / 1_048_576),
            })}
          </dd>
        </div>
      </dl>
    </section>
    <section
      bind:this={notesBackupSection}
      class="mt-7 min-w-0"
      aria-labelledby="library-settings-notes-backup-title"
    >
      <h3
        id="library-settings-notes-backup-title"
        class="break-words text-lg font-medium [overflow-wrap:anywhere]"
      >
        {t('settings.notesBackupTitle')}
      </h3>
      <p class="mt-1 break-words text-sm text-surface-700-300 [overflow-wrap:anywhere]">
        {t('settings.notesBackupDescription')}
      </p>
      <div
        class="card preset-tonal-surface border-surface-300-700 mt-3 overflow-hidden border"
        role="group"
        aria-labelledby="library-settings-backup-scope-title"
      >
        <div class="px-3.5 pt-3 pb-1.5">
          <h4 id="library-settings-backup-scope-title" class="text-sm font-medium">
            {t('notesBackup.scopeHeading')}
          </h4>
        </div>
        <label
          class="flex min-h-12 cursor-pointer items-start gap-3 px-3.5 py-2.5 transition-colors hover:bg-surface-200-800/40"
        >
          <input
            type="checkbox"
            class="checkbox mt-0.5 shrink-0"
            bind:checked={includeNotesInBackup}
            disabled={notesBackupBusy}
          />
          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="text-sm font-medium">{t('notesBackup.scopeNotesLabel')}</span>
            <span class="text-xs text-surface-700-300">{t('notesBackup.scopeNotesHint')}</span>
          </span>
        </label>
        <div class="mx-3.5 border-t border-surface-300-700/60"></div>
        <label
          class="flex min-h-12 cursor-pointer items-start gap-3 px-3.5 py-2.5 transition-colors hover:bg-surface-200-800/40"
        >
          <input
            type="checkbox"
            class="checkbox mt-0.5 shrink-0"
            bind:checked={includePreferencesInBackup}
            disabled={notesBackupBusy}
          />
          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="text-sm font-medium">{t('notesBackup.scopePreferencesLabel')}</span>
            <span class="text-xs text-surface-700-300">
              {t('notesBackup.scopePreferencesHint')}
            </span>
          </span>
        </label>
      </div>
      <div class="mt-3 flex flex-col gap-2">
        <button
          class="btn btn-multiline min-h-11 w-full preset-filled-primary-700-300"
          type="button"
          disabled={notesBackupBusy || (!includeNotesInBackup && !includePreferencesInBackup)}
          onclick={(event) => void exportLibraryNotesBackup(false, event.currentTarget)}
        >
          {t('notesBackup.exportJsonBackup')}
        </button>
        <input
          bind:this={notesBackupFileInput}
          hidden
          type="file"
          accept=".json,application/json"
          aria-label={t('notesBackup.restoreJsonBackup')}
          onchange={handleNotesBackupFileSelected}
          tabindex="-1"
        />
        <button
          bind:this={restoreFileBackupButton}
          class="btn btn-multiline min-h-11 w-full preset-tonal-surface"
          type="button"
          disabled={notesBackupBusy || (!includeNotesInBackup && !includePreferencesInBackup)}
          onclick={(event) => openNotesBackupRestorePicker(event.currentTarget)}
        >
          {t('notesBackup.restoreJsonBackup')}
        </button>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button
            class="btn btn-multiline min-h-11 preset-tonal-surface"
            type="button"
            disabled={notesBackupBusy || (!includeNotesInBackup && !includePreferencesInBackup)}
            onclick={(event) => void exportLibraryNotesBackup(true, event.currentTarget)}
          >
            {t('notesBackup.copyJsonBackup')}
          </button>
          <button
            bind:this={pasteRestoreToggleButton}
            class="btn btn-multiline min-h-11 preset-tonal-surface"
            type="button"
            disabled={notesBackupBusy || (!includeNotesInBackup && !includePreferencesInBackup)}
            aria-expanded={showPasteRestore}
            aria-controls="settings-notes-paste-panel"
            onclick={() => (showPasteRestore = !showPasteRestore)}
          >
            {showPasteRestore
              ? t('notesBackup.hidePasteRestore')
              : t('notesBackup.pasteJsonBackup')}
          </button>
        </div>
        <button
          class="btn btn-multiline min-h-11 w-full preset-tonal-surface"
          type="button"
          disabled={notesBackupBusy}
          onclick={(event) => void exportLibraryNotesMarkdown(event.currentTarget)}
        >
          {t('notesBackup.exportMarkdown')}
        </button>
      </div>
      <div
        id="settings-notes-paste-panel"
        class={showPasteRestore ? 'mt-3 grid gap-2' : 'hidden'}
        hidden={!showPasteRestore}
      >
        {#if showPasteRestore}
          <div class="label min-w-0">
            <label for="settings-notes-paste-input" class="label-text break-words text-xs">
              {t('notesBackup.pasteJsonLabel')}
            </label>
            <p id="settings-notes-paste-hint" class="mt-1 break-words text-xs text-surface-700-300">
              {t('notesBackup.pasteJsonHint')}
            </p>
            <textarea
              id="settings-notes-paste-input"
              class="textarea mt-1 min-h-32 font-mono text-xs"
              rows="5"
              bind:value={pasteRestoreText}
              placeholder={READING_NOTES_BACKUP_PLACEHOLDER}
              aria-describedby="settings-notes-paste-hint"></textarea>
          </div>
          <button
            bind:this={pasteRestoreButton}
            class="btn btn-multiline min-h-11 preset-filled-primary-700-300"
            type="button"
            disabled={notesBackupBusy || !pasteRestoreText.trim()}
            onclick={(event) =>
              void restoreNotesFromRawJson(
                pasteRestoreText,
                captureNotesBackupSettingsSession(),
                true,
                (event.currentTarget as HTMLElement | null) ??
                  pasteRestoreButton ??
                  activeElement(),
              )}
          >
            {t('notesBackup.restorePastedJson')}
          </button>
        {/if}
      </div>
      <p
        class={notesBackupMessage
          ? 'mt-2 break-words text-sm text-surface-700-300'
          : 'break-words text-sm text-surface-700-300'}
        role="status"
      >
        {notesBackupMessage}
      </p>
      {#if lastRestoreSummary}
        {@const totalRestored =
          lastRestoreSummary.matchedBookCount + lastRestoreSummary.stagedBookCount}
        {@const visibleRestored = lastRestoreSummary.restoredBooks.slice(
          0,
          MAX_RESTORE_SUMMARY_ITEMS,
        )}
        {@const remainingRestoredCount =
          lastRestoreSummary.restoredBooks.length - visibleRestored.length}
        <article
          class="card preset-tonal-surface border-surface-300-700 mt-3 border p-3.5"
          aria-labelledby="restore-summary-title"
          data-purpose="restore-summary-card"
        >
          <h4 id="restore-summary-title" class="text-sm font-medium tabular-nums">
            {formatRestoreSummaryHeading(
              totalRestored,
              lastRestoreSummary.restoredPositionCount,
              lastRestoreSummary.restoredPreferences === true,
            )}
          </h4>
          {#if lastRestoreSummary.restoredPreferences && totalRestored > 0}
            <p class="mt-0.5 text-xs text-surface-700-300">
              {t('notesBackup.summaryPreferencesIncluded')}
            </p>
          {/if}
          {#if lastRestoreSummary.skippedBookCount > 0}
            <p class="mt-0.5 text-xs text-surface-700-300 tabular-nums">
              {lastRestoreSummary.skippedBookCount === 1
                ? t('notesBackup.summarySkippedOne', {
                    count: lastRestoreSummary.skippedBookCount,
                  })
                : t('notesBackup.summarySkippedOther', {
                    count: lastRestoreSummary.skippedBookCount,
                  })}
            </p>
          {/if}
          {#if visibleRestored.length > 0}
            <ul class="divide-surface-300-700 mt-2.5 divide-y tabular-nums">
              {#each visibleRestored as book (book.bookId)}
                {@const subtitle = formatRestoreSummaryBookSubtitle(book)}
                <li class="py-2 first:pt-0 last:pb-0">
                  <p class="break-words text-sm font-medium leading-snug [overflow-wrap:anywhere]">
                    {formatRestoreSummaryBookTitle(book)}
                  </p>
                  {#if subtitle}
                    <p
                      class="mt-0.5 break-words text-xs leading-snug text-surface-700-300 [overflow-wrap:anywhere]"
                    >
                      {subtitle}
                    </p>
                  {/if}
                </li>
              {/each}
              {#if remainingRestoredCount > 0}
                <li class="pt-2 text-xs text-surface-700-300">
                  {t('notesBackup.summaryMoreBooks', { count: remainingRestoredCount })}
                </li>
              {/if}
            </ul>
          {/if}
        </article>
      {/if}
      <p
        bind:this={notesBackupAlertElement}
        class={notesBackupError
          ? 'mt-2 break-words text-sm text-error-700-300'
          : 'break-words text-sm text-error-700-300'}
        role="alert"
      >
        {notesBackupError}
      </p>
      {#if notesBackupFallback}
        <div class="mt-3 grid gap-2">
          <label class="label">
            <span class="label-text text-xs">{t('notesBackup.exportedReadingNotes')}</span>
            <textarea
              id="turnleaf-notes-backup-output"
              class="textarea min-h-36 w-full font-mono text-xs"
              readonly
              rows="8"
              value={notesBackupFallback}
              onclick={selectNotesBackupOutput}></textarea>
          </label>
          <button
            class="btn btn-multiline min-h-11 preset-tonal-surface"
            type="button"
            onclick={selectNotesBackupOutput}
          >
            {t('notesBackup.selectAll')}
          </button>
        </div>
      {/if}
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
            disabled={offline || checkingForUpdates}
            onclick={() => void checkForUpdates()}
          >
            {checkingForUpdates ? t('settings.checkingForUpdates') : t('settings.checkForUpdates')}
          </button>
          <a
            class="btn preset-tonal-surface min-h-11 w-full whitespace-normal text-center"
            href={GITHUB_RELEASES_PAGE_URL}
            target="_blank"
            rel="noreferrer"
          >
            {t('settings.openGithubReleases')}
            <span class="sr-only">{t('common.opensInNewTab')}</span>
          </a>
        </div>
        {#if updateCheckStatus}
          <p class="mt-3 text-sm text-surface-700-300" role="status">
            {updateCheckStatus}
          </p>
        {/if}
      </section>
    {/if}
    <DiagnosticsPanel kavitaVersion={activeServer.kavitaVersion} />
  </DialogShell>
{/if}

{#if libraryConfirm}
  {#if libraryConfirm.kind === 'mark-done'}
    {@const activeConfirm = libraryConfirm}
    {@const targetBook = activeConfirm.book}
    <ConfirmDialog
      bind:this={libraryConfirmRef}
      bind:dialogElement={libraryConfirmDialog}
      bind:submitting={confirmSubmitting}
      title={t('library.confirm.markDoneTitle', { title: targetBook.title })}
      description={markDoneDescription(targetBook)}
      confirmLabel={t('bookActions.markAsRead')}
      busy={markingDone}
      errorMessage={activeConfirm.error}
      opener={activeConfirm.opener}
      onCancel={cancelLibraryConfirm}
      onConfirm={() => confirmMarkDone(activeConfirm)}
    />
  {:else if libraryConfirm.kind === 'remove-book'}
    {@const activeConfirm = libraryConfirm}
    {@const targetBook = activeConfirm.book}
    <ConfirmDialog
      bind:this={libraryConfirmRef}
      bind:dialogElement={libraryConfirmDialog}
      bind:submitting={confirmSubmitting}
      title={t('library.confirm.removePermanentTitle', { title: targetBook.title })}
      description={t('library.confirm.removePermanentBody')}
      confirmLabel={t('library.confirm.removePermanentAction')}
      busy={removingBook}
      confirmDisabled={downloadActive || cleanupInProgress || localAccessBlocked}
      errorMessage={activeConfirm.error}
      opener={activeConfirm.opener}
      onCancel={cancelLibraryConfirm}
      onConfirm={() => confirmRemoveBook(activeConfirm)}
    />
  {:else if libraryConfirm.kind === 'remove-all-downloads'}
    {@const activeConfirm = libraryConfirm}
    {@const totalCount = activeConfirm.snapshot.count}
    {@const missingOnServer = activeConfirm.snapshot.unavailableCount}
    <ConfirmDialog
      bind:this={libraryConfirmRef}
      bind:dialogElement={libraryConfirmDialog}
      bind:submitting={confirmSubmitting}
      title={t(
        totalCount === 1
          ? 'library.confirm.removeAllTitleOne'
          : 'library.confirm.removeAllTitleOther',
        { count: totalCount },
      )}
      description={removeAllDownloadsDescription(totalCount, missingOnServer)}
      confirmLabel={t('library.confirm.removeAllAction')}
      busy={cleanupInProgress}
      confirmDisabled={downloadActive ||
        removingBook ||
        localAccessBlocked ||
        savingServerAddress ||
        replacingApiKey ||
        transitioningConnection ||
        retryingCredentialCleanup}
      errorMessage={activeConfirm.error}
      opener={activeConfirm.opener}
      onCancel={cancelLibraryConfirm}
      onConfirm={() => removeAllDownloads(activeConfirm)}
    />
  {:else if libraryConfirm.kind === 'settings-continuity'}
    {@const activeConfirm = libraryConfirm}
    {#if activeConfirm.step === 'confirm-reset'}
      <ConfirmDialog
        bind:this={libraryConfirmRef}
        bind:dialogElement={libraryConfirmDialog}
        bind:submitting={confirmSubmitting}
        title={t('continuity.confirmReset.title')}
        description={t('continuity.confirmReset.body')}
        tone="danger"
        confirmLabel={t('continuity.resetAction')}
        busyLabel={t('continuity.resettingAction')}
        errorMessage={activeConfirm.error}
        opener={activeConfirm.opener}
        fallbackFocus={settingsContinuityFallbackFocus(activeConfirm.source)}
        onCancel={cancelLibraryConfirm}
        onConfirm={() => confirmContinuityReset(activeConfirm)}
      />
    {:else if activeConfirm.confirmation === 'keep-or-reset'}
      <ConfirmDialog
        bind:this={libraryConfirmRef}
        bind:dialogElement={libraryConfirmDialog}
        bind:submitting={confirmSubmitting}
        title={t('continuity.unverified.title')}
        description={settingsKeepOrResetBody(activeConfirm)}
        tone="primary"
        confirmLabel={t('continuity.keepAction')}
        busyLabel={t('continuity.keepingAction')}
        secondaryLabel={t('continuity.resetAction')}
        secondaryBusyLabel={t('continuity.resettingAction')}
        secondaryTone="danger"
        errorMessage={activeConfirm.error}
        opener={activeConfirm.opener}
        fallbackFocus={settingsContinuityFallbackFocus(activeConfirm.source)}
        onCancel={cancelLibraryConfirm}
        onConfirm={() => confirmContinuityKeep(activeConfirm)}
        onSecondary={() => promptContinuityResetStep(activeConfirm)}
      >
        <ContinuitySummary
          baseUrl={activeConfirm.nextBaseUrl}
          accountUsername={activeConfirm.nextAccountIdentity?.username ?? null}
          libraries={activeConfirm.bookLibraries}
          savedBookCount={activeConfirm.savedBookCount}
          localDownloadCount={activeConfirm.localDownloadCount}
          pendingSyncCount={activeConfirm.pendingSyncCount}
        />
      </ConfirmDialog>
    {:else}
      <ConfirmDialog
        bind:this={libraryConfirmRef}
        bind:dialogElement={libraryConfirmDialog}
        bind:submitting={confirmSubmitting}
        title={t(
          activeConfirm.reason === 'incompatible-libraries'
            ? 'continuity.incompatibleLibraries.title'
            : 'continuity.differentAccount.title',
        )}
        description={t(
          activeConfirm.reason === 'incompatible-libraries'
            ? 'continuity.incompatibleLibraries.body'
            : 'continuity.differentAccount.body',
        )}
        tone="danger"
        confirmLabel={t('continuity.resetAction')}
        busyLabel={t('continuity.resettingAction')}
        errorMessage={activeConfirm.error}
        opener={activeConfirm.opener}
        fallbackFocus={settingsContinuityFallbackFocus(activeConfirm.source)}
        onCancel={cancelLibraryConfirm}
        onConfirm={() => promptContinuityResetStep(activeConfirm)}
      >
        <ContinuitySummary
          baseUrl={activeConfirm.nextBaseUrl}
          accountUsername={activeConfirm.nextAccountIdentity?.username ?? null}
          libraries={activeConfirm.bookLibraries}
          savedBookCount={activeConfirm.savedBookCount}
          localDownloadCount={activeConfirm.localDownloadCount}
          pendingSyncCount={activeConfirm.pendingSyncCount}
        />
      </ConfirmDialog>
    {/if}
  {:else if libraryConfirm.kind === 'gate-continuity'}
    {@const activeConfirm = libraryConfirm}
    {#if activeConfirm.step === 'confirm-reset'}
      <ConfirmDialog
        bind:this={libraryConfirmRef}
        bind:dialogElement={libraryConfirmDialog}
        bind:submitting={confirmSubmitting}
        title={t('continuity.confirmReset.title')}
        description={t('continuity.confirmReset.body')}
        tone="danger"
        confirmLabel={t('continuity.resetAction')}
        busyLabel={t('continuity.resettingAction')}
        errorMessage={activeConfirm.error}
        opener={activeConfirm.opener}
        fallbackFocus={() =>
          reviewConnectionButton ??
          libraryMain?.querySelector<HTMLElement>('#library-results') ??
          settingsTriggerButton}
        onCancel={cancelLibraryConfirm}
        onConfirm={() => confirmContinuityReset(activeConfirm)}
      />
    {:else if activeConfirm.confirmation === 'keep-or-reset'}
      <ConfirmDialog
        bind:this={libraryConfirmRef}
        bind:dialogElement={libraryConfirmDialog}
        bind:submitting={confirmSubmitting}
        title={t('continuity.unverified.title')}
        description={t('continuity.unverified.body')}
        tone="primary"
        confirmLabel={t('continuity.keepAction')}
        busyLabel={t('continuity.keepingAction')}
        secondaryLabel={t('continuity.resetAction')}
        secondaryBusyLabel={t('continuity.resettingAction')}
        secondaryTone="danger"
        errorMessage={activeConfirm.error}
        opener={activeConfirm.opener}
        fallbackFocus={() =>
          reviewConnectionButton ??
          libraryMain?.querySelector<HTMLElement>('#library-results') ??
          settingsTriggerButton}
        onCancel={cancelLibraryConfirm}
        onConfirm={() => confirmContinuityKeep(activeConfirm)}
        onSecondary={() => promptContinuityResetStep(activeConfirm)}
      >
        <ContinuitySummary
          baseUrl={activeConfirm.baseUrl}
          accountUsername={activeConfirm.probedAccountUsername}
          libraries={activeConfirm.verifiedLibraries}
          savedBookCount={activeConfirm.savedBookCount}
          localDownloadCount={activeConfirm.localDownloadCount}
          pendingSyncCount={activeConfirm.pendingSyncCount}
        />
      </ConfirmDialog>
    {:else}
      <ConfirmDialog
        bind:this={libraryConfirmRef}
        bind:dialogElement={libraryConfirmDialog}
        bind:submitting={confirmSubmitting}
        title={t(
          activeConfirm.reason === 'incompatible-libraries'
            ? 'continuity.incompatibleLibraries.title'
            : 'continuity.differentAccount.title',
        )}
        description={t(
          activeConfirm.reason === 'incompatible-libraries'
            ? 'continuity.incompatibleLibraries.body'
            : 'continuity.differentAccount.body',
        )}
        tone="danger"
        confirmLabel={t('continuity.resetAction')}
        busyLabel={t('continuity.resettingAction')}
        errorMessage={activeConfirm.error}
        opener={activeConfirm.opener}
        fallbackFocus={() =>
          reviewConnectionButton ??
          libraryMain?.querySelector<HTMLElement>('#library-results') ??
          settingsTriggerButton}
        onCancel={cancelLibraryConfirm}
        onConfirm={() => promptContinuityResetStep(activeConfirm)}
      >
        <ContinuitySummary
          baseUrl={activeConfirm.baseUrl}
          accountUsername={activeConfirm.probedAccountUsername}
          libraries={activeConfirm.verifiedLibraries}
          savedBookCount={activeConfirm.savedBookCount}
          localDownloadCount={activeConfirm.localDownloadCount}
          pendingSyncCount={activeConfirm.pendingSyncCount}
        />
      </ConfirmDialog>
    {/if}
  {:else if libraryConfirm.kind === 'notes-backup-mismatch'}
    {@const activeConfirm = libraryConfirm}
    <ConfirmDialog
      bind:this={libraryConfirmRef}
      bind:dialogElement={libraryConfirmDialog}
      bind:submitting={confirmSubmitting}
      title={t('notesBackup.confirmMismatchTitle')}
      description={t('notesBackup.confirmMismatchBody')}
      tone="primary"
      confirmLabel={t('notesBackup.confirmMismatchAction')}
      busy={notesBackupBusy}
      errorMessage={activeConfirm.error}
      opener={activeConfirm.opener}
      fallbackFocus={() =>
        (activeConfirm.fromPaste
          ? (pasteRestoreButton ?? pasteRestoreToggleButton)
          : restoreFileBackupButton) ?? settingsDialog}
      onCancel={cancelLibraryConfirm}
      onConfirm={() => confirmPendingNotesBackupRestore(activeConfirm)}
    />
  {:else}
    {@const activeConfirm = libraryConfirm}
    <ConfirmDialog
      bind:this={libraryConfirmRef}
      bind:dialogElement={libraryConfirmDialog}
      bind:submitting={confirmSubmitting}
      title={t('settings.deleteServerConfirmTitle')}
      description={t('settings.deleteServerConfirmBody')}
      confirmLabel={t('settings.deleteNow')}
      busyLabel={t('settings.deleting')}
      secondaryLabel={activeConfirm.hasSavedNotes ? t('notesBackup.exportBackupFirst') : undefined}
      secondaryBusyLabel={t('notesBackup.exportingBackup')}
      secondaryTone="surface"
      onSecondary={activeConfirm.hasSavedNotes
        ? () => exportBackupFromDeleteServerConfirm(activeConfirm)
        : undefined}
      busy={deletingServer}
      confirmDisabled={downloadActive ||
        cleanupInProgress ||
        removingBook ||
        savingServerAddress ||
        replacingApiKey ||
        transitioningConnection ||
        retryingCredentialCleanup}
      errorMessage={activeConfirm.error}
      opener={activeConfirm.opener}
      onCancel={cancelLibraryConfirm}
      onConfirm={() => deleteServer(activeConfirm)}
    >
      {#if activeConfirm.backupMessage}
        <p class="break-words text-surface-700-300" role="status">
          {activeConfirm.backupMessage}
        </p>
      {/if}
    </ConfirmDialog>
  {/if}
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

  :global(:root[data-theme='eink']) .library-cover-image {
    transform: none !important;
    scale: none !important;
  }

  @container (max-width: 18rem) {
    .library-list-card-inner {
      flex-wrap: wrap;
      align-items: flex-start;
    }

    .library-list-card-actions {
      order: 2;
      margin-left: auto;
    }

    .library-list-card-body {
      order: 3;
      flex-basis: 100%;
    }
  }
</style>
