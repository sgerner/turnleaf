<script lang="ts">
  import LanguageSelect from './lib/components/LanguageSelect.svelte';
  import { App } from '@capacitor/app';
  import { Capacitor } from '@capacitor/core';
  import { Network, type ConnectionStatus } from '@capacitor/network';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { fade } from 'svelte/transition';
  import { focusViewEntry } from './lib/a11y/modal-focus';
  import Onboarding from './lib/components/Onboarding.svelte';
  import Library from './lib/components/Library.svelte';
  import DiagnosticsPanel from './lib/components/DiagnosticsPanel.svelte';
  import TurnleafLogo from './lib/components/TurnleafLogo.svelte';
  import { clearDiagnostics, hydrateDiagnostics, recordDiagnostic } from './lib/diagnostics/log';
  import {
    checkLatestGithubRelease,
    fetchLatestGithubRelease,
    formatReleaseApkSizeMb,
    formatReleasePublishedDate,
    isReleaseDismissed,
    summarizeReleaseNotes,
    type ReleaseBanner,
    type ReleaseCheckResult,
  } from './lib/github/releases';
  import * as database from './lib/database/database';
  import type { BookRecord, ServerConfig } from './lib/database/database';
  import {
    clearBootLocaleCache,
    getLocalePreference,
    getResolvedLocale,
    initLocale,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    refreshSystemLocale,
    setLocalePreference,
    syncDocumentLang,
    t,
    type MessageKey,
  } from './lib/i18n/index.svelte';
  import {
    cleanupPendingNamespaceFiles,
    cleanupStaleCredentials,
    createEmptyPendingCleanupJournal,
    hasPendingCleanupWork,
    hasPendingServerIdentityGate,
    parsePendingCleanupJournal,
    parseStaleCredentialRefs,
    PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
    PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
    savePendingCleanupJournal,
    saveStaleCredentialRefs,
    SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
    STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
    type PendingCleanupJournal,
  } from './lib/kavita/connection';
  import {
    createStartupNetworkHandoff,
    hasActiveTransport,
    type StartupNetworkHandoff,
  } from './lib/kavita/reachability';
  import { createBackButtonStack } from './lib/native/back-button';
  import { getApiKey, prepare as prepareCredentials } from './lib/native/credentials';
  import { forwardStageScrollKey } from './lib/a11y/stage-scroll';
  import {
    buildRestorePreferencesUpdate,
    clearDurableReadingNotesRecovery,
    collectLibraryReadingNotes,
    exportTextDocument,
    mergeReadingNotesBookBackups,
    readDurableReadingNotesRecovery,
    READING_NOTE_PREFERENCE_PREFIXES,
    readingNotesBackupMarkdown,
    serializeReadingNotesBackup,
    writeDurableReadingNotesRecovery,
    type BookNoteMetadata,
    type ReadingNotesBackup,
    type ReadingNotesBookBackup,
  } from './lib/reader/notes-backup';
  import {
    DEFAULT_MODE,
    DEFAULT_THEME,
    isSkeletonTheme,
    loadTheme,
    normalizeUiMode,
    readBootThemeCache,
    syncShellAppearanceChrome,
    writeBootThemeCache,
    type SkeletonTheme,
    type UiMode,
  } from './lib/themes/themes';

  const themePreferenceKey = 'uiTheme';
  const modePreferenceKey = 'uiMode';
  const dismissedReleasePreferenceKey = 'dismissedReleaseVersion';
  const startupPreferenceKeys = [
    themePreferenceKey,
    modePreferenceKey,
    LOCALE_PREFERENCE_KEY,
    dismissedReleasePreferenceKey,
    STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
    PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
    PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
    SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
    'syncFurthest',
    'librarySort',
    'libraryAuthor',
    'librarySeries',
    'libraryView',
    'libraryDownloadedOnly',
    'libraryHideCompleted',
  ] as const;

  let {
    initialTheme,
    initialMode,
  }: {
    initialTheme?: SkeletonTheme | undefined;
    initialMode?: UiMode | undefined;
  } = $props();

  function resolveInitialAppearance(): { theme: SkeletonTheme; mode: UiMode } {
    const cached = readBootThemeCache();
    if (cached) return { theme: cached.theme, mode: cached.mode };
    if (typeof document !== 'undefined') {
      const domTheme = document.documentElement.dataset.theme;
      const domMode = document.documentElement.dataset.mode;
      return {
        theme: domTheme && isSkeletonTheme(domTheme) ? domTheme : DEFAULT_THEME,
        mode: normalizeUiMode(domMode),
      };
    }
    return { theme: DEFAULT_THEME, mode: DEFAULT_MODE };
  }

  const bootAppearance = resolveInitialAppearance();

  type StartupLibraryHydration = {
    serverId: string;
    credentialRef: string;
    books: BookRecord[];
    preferences: ReadonlyMap<string, string>;
    notePreferences: ReadonlyMap<string, string>;
    networkStatus: ConnectionStatus | null;
    networkHandoff: StartupNetworkHandoff;
  };

  let server = $state<ServerConfig | null>(null);
  let booting = $state(Capacitor.isNativePlatform());
  let startupError = $state<MessageKey | null>(null);
  let repairing = $state(false);
  let salvagedNotes = $state<ReadingNotesBookBackup[]>([]);
  let salvagedRestorePending = $state(false);
  let startupExportMessage = $state('');
  let startupExportFallback = $state('');
  let exportingStartupNotes = $state(false);
  let autoFocusOnboarding = $state(false);
  let apiKey = $state<string | null>(null);
  let staleCredentialRefs = $state<string[]>([]);
  let pendingCleanupJournal = $state<PendingCleanupJournal>(createEmptyPendingCleanupJournal());
  let credentialCleanupWarning = $state<string | null>(null);
  let verifyServerIdentity = $state(false);
  let uiTheme = $state<SkeletonTheme>(untrack(() => initialTheme ?? bootAppearance.theme));
  let uiMode = $state<UiMode>(untrack(() => initialMode ?? bootAppearance.mode));
  let readerOpen = $state(false);
  let releaseBanner = $state<ReleaseBanner | null>(null);
  let releaseBannerManual = $state(false);
  let appStage = $state<HTMLDivElement | null>(null);
  let stageOverlayActive = $state(false);
  let startupLibrary = $state.raw<StartupLibraryHydration | null>(null);
  let activeNetworkHandoff: StartupNetworkHandoff | null = null;
  let mounted = true;
  let destroyed = false;
  let loadGeneration = 0;
  let releaseCheckRevision = 0;
  let dismissedReleaseVersion: string | null = null;
  const backStack = createBackButtonStack({
    exitApp: () => {
      void Promise.resolve()
        .then(() => App.exitApp())
        .catch(() => {});
    },
  });
  const registerBackHandler = backStack.register;

  function disposeActiveNetworkHandoff(): void {
    activeNetworkHandoff?.dispose();
    activeNetworkHandoff = null;
  }

  async function trySalvageReadingNotes(): Promise<{
    preferences: Map<string, string>;
    books: BookNoteMetadata[];
  } | null> {
    try {
      if (!('salvageOpenReadingNotePreferences' in database)) return null;
      return await database.salvageOpenReadingNotePreferences();
    } catch {
      return null;
    }
  }

  async function restoreSalvagedNotesBackup(backup: ReadingNotesBackup): Promise<void> {
    const expectedNonEmpty = backup.books.some(
      (book) => book.bookmarks.length > 0 || book.annotations.length > 0,
    );
    if (
      'restoreReadingNotesBackup' in database &&
      typeof database.restoreReadingNotesBackup === 'function'
    ) {
      const restoredCount = await database.restoreReadingNotesBackup(backup);
      if (expectedNonEmpty && restoredCount === 0) {
        throw new Error('Reading notes restore was interrupted before committing.');
      }
      return;
    }
    if ('setPreferences' in database && typeof database.setPreferences === 'function') {
      const { updates } = buildRestorePreferencesUpdate(backup, new Map());
      if (updates.size > 0) {
        await database.setPreferences(updates);
      }
    }
  }

  async function loadLocalData(options?: { skipRecoveryReplay?: boolean }): Promise<void> {
    const generation = ++loadGeneration;
    disposeActiveNetworkHandoff();
    booting = true;
    startupError = null;
    server = null;
    apiKey = null;
    staleCredentialRefs = [];
    pendingCleanupJournal = createEmptyPendingCleanupJournal();
    credentialCleanupWarning = null;
    verifyServerIdentity = false;
    readerOpen = false;
    stageOverlayActive = false;
    startupLibrary = null;
    const checkRevision = ++releaseCheckRevision;
    const credentialsReady = prepareCredentials();
    void credentialsReady.catch(() => {});
    const networkHandoff = createStartupNetworkHandoff();
    activeNetworkHandoff = networkHandoff;
    const initialStatusPromise = networkHandoff.readInitialStatus();
    let handedOffToLibrary = false;
    const recoveryPromise = options?.skipRecoveryReplay
      ? Promise.resolve(null)
      : readDurableReadingNotesRecovery();

    try {
      const preferencesPromise = Promise.resolve(
        database.getPreferences(startupPreferenceKeys),
      ).then((map) => map ?? new Map<string, string>());
      void preferencesPromise.catch(() => {});
      void checkForRelease(preferencesPromise, initialStatusPromise, checkRevision);

      const [saved, preferences, pendingRecovery] = await Promise.all([
        database.getServer(),
        preferencesPromise,
        recoveryPromise,
      ]);
      if (destroyed || !mounted || generation !== loadGeneration) return;

      const savedDismissedRelease = preferences.get(dismissedReleasePreferenceKey);
      if (
        checkRevision === releaseCheckRevision &&
        savedDismissedRelease &&
        !dismissedReleaseVersion
      ) {
        dismissedReleaseVersion = savedDismissedRelease;
      }
      if (pendingRecovery && pendingRecovery.books.length > 0) {
        try {
          await restoreSalvagedNotesBackup(pendingRecovery);
          await clearDurableReadingNotesRecovery();
          if (destroyed || !mounted || generation !== loadGeneration) return;
          salvagedRestorePending = false;
          salvagedNotes = [];
        } catch {
          if (destroyed || !mounted || generation !== loadGeneration) return;
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/database',
            detail: 'notes-restore-failed',
          });
          salvagedNotes = pendingRecovery.books;
          salvagedRestorePending = true;
          startupError = 'app.error.notesRestoreFailed';
          return;
        }
      }
      const localePromise = initLocale(preferences.get(LOCALE_PREFERENCE_KEY));
      const savedTheme = preferences.get(themePreferenceKey);
      const savedMode = preferences.get(modePreferenceKey);
      const requestedTheme = savedTheme && isSkeletonTheme(savedTheme) ? savedTheme : DEFAULT_THEME;
      const resolvedMode = normalizeUiMode(savedMode);
      const themePromise = loadTheme(requestedTheme).catch(() => false);

      const savedStaleRefs = parseStaleCredentialRefs(
        preferences.get(STALE_CREDENTIAL_REFS_PREFERENCE_KEY),
        saved?.credentialRef,
      );
      const loadedJournal = parsePendingCleanupJournal(
        preferences.get(PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY),
        {
          ...(saved?.id !== undefined ? { activeServerId: saved.id } : {}),
          ...(saved?.credentialRef !== undefined
            ? { activeCredentialRef: saved.credentialRef }
            : {}),
        },
      );
      const candidateRefs = [
        ...new Set([...savedStaleRefs, ...loadedJournal.credentialRefs]),
      ].filter((ref) => Boolean(ref) && ref !== saved?.credentialRef);

      let nextStaleRefs = savedStaleRefs;
      let nextJournal = loadedJournal;
      let nextWarning: string | null = null;
      const preferenceUpdates: Array<[string, string]> = [];

      if (candidateRefs.length > 0) {
        const remainingRefs = await cleanupStaleCredentials(candidateRefs, saved?.credentialRef);
        const persistedRefs = await saveStaleCredentialRefs(remainingRefs, {
          previousRefs: savedStaleRefs,
          ...(saved?.credentialRef !== undefined
            ? { activeCredentialRef: saved.credentialRef }
            : {}),
        });
        if (destroyed || !mounted || generation !== loadGeneration) return;
        nextStaleRefs = persistedRefs.refs;
        if (persistedRefs.persisted) {
          preferenceUpdates.push([
            STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
            JSON.stringify(nextStaleRefs),
          ]);
        }
        if (remainingRefs.length > 0) {
          nextWarning = persistedRefs.persisted
            ? t('settings.warning.staleCredentialCleanup')
            : t('settings.warning.staleCredentialPersistFailed');
        } else if (!persistedRefs.persisted) {
          nextWarning = t('settings.warning.staleCredentialStatusPersistFailed');
        }
      }

      if (hasPendingCleanupWork(loadedJournal)) {
        const remainingNamespaces = await cleanupPendingNamespaceFiles(
          loadedJournal.rotatedNamespaces,
          saved?.id,
        );
        const persistedJournal = await savePendingCleanupJournal(
          { credentialRefs: [], rotatedNamespaces: remainingNamespaces },
          {
            previousJournal: loadedJournal,
            ...(saved?.id !== undefined ? { activeServerId: saved.id } : {}),
            ...(saved?.credentialRef !== undefined
              ? { activeCredentialRef: saved.credentialRef }
              : {}),
          },
        );
        if (destroyed || !mounted || generation !== loadGeneration) return;
        nextJournal = persistedJournal.journal;
        if (persistedJournal.persisted) {
          preferenceUpdates.push([
            PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
            JSON.stringify(nextJournal),
          ]);
        }
        if (remainingNamespaces.length > 0) {
          nextWarning =
            nextWarning ??
            (persistedJournal.persisted
              ? t('settings.warning.staleCredentialCleanup')
              : t('settings.warning.staleCredentialPersistFailed'));
        } else if (!persistedJournal.persisted) {
          nextWarning = nextWarning ?? t('settings.warning.staleCredentialStatusPersistFailed');
        }
      }

      const hydratedPreferences: ReadonlyMap<string, string> =
        preferenceUpdates.length > 0
          ? new Map([...preferences, ...preferenceUpdates])
          : preferences;

      let credentialFailed = false;
      const [themeLoaded, loadedKey, savedBooks, savedNotePreferences, networkStatus] =
        await Promise.all([
          themePromise,
          saved
            ? credentialsReady
                .then(() => getApiKey(saved.credentialRef))
                .catch(() => {
                  credentialFailed = true;
                  return null;
                })
            : Promise.resolve(null),
          saved
            ? Promise.resolve(database.getBooks(saved.id, { includeDescription: false })).then(
                (books) => books ?? [],
              )
            : Promise.resolve([]),
          saved &&
          'getPreferencesByPrefix' in database &&
          typeof database.getPreferencesByPrefix === 'function'
            ? Promise.resolve(database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES))
                .then((map) => map ?? new Map<string, string>())
                .catch(() => new Map<string, string>())
            : Promise.resolve(new Map<string, string>()),
          saved ? initialStatusPromise : Promise.resolve(null),
          localePromise,
        ]);
      if (destroyed || !mounted || generation !== loadGeneration) return;

      const resolvedTheme: SkeletonTheme = themeLoaded ? requestedTheme : DEFAULT_THEME;
      uiTheme = resolvedTheme;
      uiMode = resolvedMode;
      if (savedTheme !== undefined || savedMode !== undefined) {
        writeBootThemeCache(resolvedTheme, resolvedMode);
      }

      staleCredentialRefs = nextStaleRefs;
      pendingCleanupJournal = nextJournal;
      credentialCleanupWarning = nextWarning;

      if (saved) {
        server = saved;
        verifyServerIdentity = hasPendingServerIdentityGate(
          hydratedPreferences.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
          saved.id,
          hydratedPreferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
        );
        apiKey = loadedKey;
        if (credentialFailed) {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/credentials',
            detail: 'credential-read-failed',
          });
          startupError = 'app.error.credentialReadFailed';
        } else if (loadedKey) {
          handedOffToLibrary = true;
          startupLibrary = {
            serverId: saved.id,
            credentialRef: saved.credentialRef,
            books: savedBooks,
            preferences: hydratedPreferences,
            notePreferences: savedNotePreferences,
            networkStatus,
            networkHandoff,
          };
        }
      }
    } catch {
      if (destroyed || !mounted || generation !== loadGeneration) return;
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'database-open-failed',
      });
      const [durableRecovery, salvaged] = await Promise.all([
        recoveryPromise,
        trySalvageReadingNotes(),
      ]);
      if (destroyed || !mounted || generation !== loadGeneration) return;
      const freshlySalvaged =
        salvaged && salvaged.preferences.size > 0
          ? collectLibraryReadingNotes(salvaged.preferences, salvaged.books)
          : [];
      const merged = mergeReadingNotesBookBackups(
        mergeReadingNotesBookBackups(durableRecovery?.books ?? [], salvagedNotes),
        freshlySalvaged,
      );
      if (merged.length > 0) {
        salvagedNotes = merged;
        if (freshlySalvaged.length > 0) {
          await writeDurableReadingNotesRecovery(merged).catch(() => undefined);
        }
      }
      startupError = 'app.error.databaseOpenFailed';
    } finally {
      if (!handedOffToLibrary || destroyed || !mounted || generation !== loadGeneration) {
        networkHandoff.dispose();
        if (activeNetworkHandoff === networkHandoff) {
          activeNetworkHandoff = null;
        }
      }
      if (!destroyed && mounted && generation === loadGeneration) {
        booting = false;
      }
    }
  }

  let backListenerHandle: { remove: () => Promise<void> } | null = null;

  onMount(() => {
    destroyed = false;
    mounted = true;
    void App.addListener('backButton', () => {
      if (destroyed || booting || repairing) return;
      backStack.dispatch();
    })
      .then((handle) => {
        if (destroyed) void handle.remove();
        else backListenerHandle = handle;
      })
      .catch(() => {});

    const onLanguageChange = (): void => {
      if (!destroyed && !booting && !repairing) void refreshSystemLocale();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') onLanguageChange();
    };
    window.addEventListener('languagechange', onLanguageChange);
    window.addEventListener('focus', onLanguageChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    void hydrateDiagnostics();
    void loadLocalData();
    return () => {
      window.removeEventListener('languagechange', onLanguageChange);
      window.removeEventListener('focus', onLanguageChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      mounted = false;
      destroyed = true;
      releaseCheckRevision += 1;
      disposeActiveNetworkHandoff();
    };
  });

  onDestroy(() => {
    destroyed = true;
    disposeActiveNetworkHandoff();
    void backListenerHandle?.remove();
    backListenerHandle = null;
  });

  async function exportSalvagedStartupNotes(
    format: 'json' | 'markdown',
    copy = false,
  ): Promise<void> {
    if (!salvagedNotes.length || exportingStartupNotes) return;
    exportingStartupNotes = true;
    startupExportMessage = '';
    startupExportFallback = '';
    try {
      const content =
        format === 'json'
          ? serializeReadingNotesBackup(salvagedNotes)
          : readingNotesBackupMarkdown(salvagedNotes);
      const ext = format === 'json' ? 'json' : 'md';
      const mimeType = format === 'json' ? 'application/json' : 'text/markdown';
      const filename = Capacitor.isNativePlatform()
        ? `turnleaf-reading-notes-${Date.now()}.${ext}`
        : `turnleaf-reading-notes.${ext}`;
      const result = await exportTextDocument({
        filename,
        content,
        mimeType,
        copy,
        copiedLabel: t('notesBackup.copiedBackup'),
      });
      startupExportMessage = result.message;
      startupExportFallback = result.fallbackText;
    } finally {
      exportingStartupNotes = false;
    }
  }

  async function repairLocalData(): Promise<void> {
    repairing = true;
    try {
      const durableBeforeReset = await readDurableReadingNotesRecovery();
      const salvaged = salvagedRestorePending ? null : await trySalvageReadingNotes();
      const freshlySalvaged =
        salvaged && salvaged.preferences.size > 0
          ? collectLibraryReadingNotes(salvaged.preferences, salvaged.books)
          : [];
      const mergedNotes = mergeReadingNotesBookBackups(
        mergeReadingNotesBookBackups(durableBeforeReset?.books ?? [], salvagedNotes),
        freshlySalvaged,
      );
      if (mergedNotes.length > 0) {
        salvagedNotes = mergedNotes;
      }

      let recoveryBackup: ReadingNotesBackup | null = durableBeforeReset;
      if (!salvagedRestorePending) {
        if (salvagedNotes.length > 0) {
          recoveryBackup = await writeDurableReadingNotesRecovery(salvagedNotes);
        }
        await database.resetLocalDatabase();
        clearBootLocaleCache();
        releaseCheckRevision += 1;
        dismissedReleaseVersion = null;
        releaseBanner = null;
        releaseBannerManual = false;
        staleCredentialRefs = [];
        pendingCleanupJournal = createEmptyPendingCleanupJournal();
        credentialCleanupWarning = null;
        verifyServerIdentity = false;
        await clearDiagnostics();
        if (salvagedNotes.length > 0) {
          salvagedRestorePending = true;
        }
      } else if (!recoveryBackup && salvagedNotes.length > 0) {
        recoveryBackup = await writeDurableReadingNotesRecovery(salvagedNotes);
      }

      if (salvagedNotes.length > 0) {
        const backupToRestore: ReadingNotesBackup = recoveryBackup ?? {
          format: 'turnleaf-reading-notes',
          version: 1,
          exportedAt: new Date().toISOString(),
          books: salvagedNotes,
        };
        try {
          await restoreSalvagedNotesBackup(backupToRestore);
        } catch {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/database',
            detail: 'notes-restore-failed',
          });
          server = null;
          apiKey = null;
          startupError = 'app.error.notesRestoreFailed';
          return;
        }
      }
      await loadLocalData({ skipRecoveryReplay: true });
      if (!startupError) {
        await clearDurableReadingNotesRecovery();
        salvagedRestorePending = false;
        salvagedNotes = [];
        startupExportMessage = '';
        startupExportFallback = '';
      }
    } catch {
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'database-reset-failed',
      });
      startupError = 'app.error.databaseResetFailed';
      return;
    } finally {
      repairing = false;
    }
  }

  function retryStartupAction(): void {
    if (salvagedRestorePending) {
      void repairLocalData();
      return;
    }
    void loadLocalData();
  }

  async function canCheckForAndroidRelease(
    statusPromise?: Promise<ConnectionStatus | null>,
  ): Promise<boolean> {
    if (Capacitor.getPlatform() !== 'android') return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const status = statusPromise
      ? await statusPromise.catch(() => null)
      : await Network.getStatus().catch(() => null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    return status?.connected === true;
  }

  async function checkForRelease(
    preferencesPromise: Promise<ReadonlyMap<string, string>>,
    statusPromise: Promise<ConnectionStatus | null>,
    checkRevision: number,
  ): Promise<void> {
    if (!(await canCheckForAndroidRelease(statusPromise))) return;
    if (destroyed || !mounted || checkRevision !== releaseCheckRevision) return;
    const [latest, savedPreferences] = await Promise.all([
      fetchLatestGithubRelease(__APP_VERSION__),
      preferencesPromise.catch(() => null),
    ]);
    if (destroyed || !mounted || checkRevision !== releaseCheckRevision) return;
    if (!latest) {
      releaseBanner = null;
      releaseBannerManual = false;
      return;
    }
    if (!(await canCheckForAndroidRelease())) return;
    if (destroyed || !mounted || checkRevision !== releaseCheckRevision) return;
    const savedDismissed = savedPreferences?.get(dismissedReleasePreferenceKey) || null;
    if (savedDismissed && !dismissedReleaseVersion) {
      dismissedReleaseVersion = savedDismissed;
    }
    if (isReleaseDismissed(latest.version, dismissedReleaseVersion ?? savedDismissed)) {
      releaseBanner = null;
      releaseBannerManual = false;
      return;
    }
    releaseBannerManual = false;
    releaseBanner = latest;
  }

  async function canCheckForAndroidReleaseManual(): Promise<boolean> {
    if (Capacitor.getPlatform() !== 'android') return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const status = await Network.getStatus().catch(() => null);
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    return hasActiveTransport(status, {
      native: true,
      browserOnline,
    });
  }

  async function checkForReleaseManual(): Promise<ReleaseCheckResult | null> {
    const checkRevision = ++releaseCheckRevision;
    if (!(await canCheckForAndroidReleaseManual())) return null;
    if (destroyed || !mounted || checkRevision !== releaseCheckRevision) return null;
    dismissedReleaseVersion = null;
    const result = await checkLatestGithubRelease(__APP_VERSION__);
    if (destroyed || !mounted || checkRevision !== releaseCheckRevision) return null;
    if (!(await canCheckForAndroidReleaseManual())) return null;
    if (destroyed || !mounted || checkRevision !== releaseCheckRevision) return null;
    if (result.status === 'update_available') {
      releaseBannerManual = true;
      releaseBanner = result.release;
    } else if (result.status === 'up_to_date') {
      releaseBannerManual = false;
      releaseBanner = null;
    }
    return result;
  }

  function dismissReleaseBanner(event: MouseEvent): void {
    if (!releaseBanner) return;
    const restoreStageFocus = document.activeElement === event.currentTarget;
    const version = releaseBanner.version;
    releaseCheckRevision += 1;
    dismissedReleaseVersion = version;
    releaseBanner = null;
    releaseBannerManual = false;
    if (restoreStageFocus) {
      void tick().then(() => {
        const entry = appStage?.querySelector<HTMLElement>('[data-view-focus]');
        if (entry) focusViewEntry(entry);
      });
    }
    if ('setPreference' in database && typeof database.setPreference === 'function') {
      void Promise.resolve(database.setPreference(dismissedReleasePreferenceKey, version)).catch(
        () => undefined,
      );
    }
  }

  function displayVersion(version: string): string {
    return version.split('+', 1)[0] ?? version;
  }

  function normalizeReleaseTitle(version: string, title: string | null): string | null {
    const trimmed = title?.trim();
    if (!trimmed) return null;
    const normalizedTitle = trimmed.replace(/\s+/g, ' ').toLowerCase();
    const rawVersion = version.trim().replace(/^v/i, '').toLowerCase();
    const baseVersion = displayVersion(rawVersion);
    const redundantTitles = [
      baseVersion,
      `v${baseVersion}`,
      rawVersion,
      `v${rawVersion}`,
      `turnleaf ${baseVersion}`,
      `turnleaf v${baseVersion}`,
      `turnleaf ${rawVersion}`,
      `turnleaf v${rawVersion}`,
    ];
    return redundantTitles.includes(normalizedTitle) ? null : trimmed;
  }

  let startupLocaleSwitchSequence = 0;

  async function updateStartupLocale(event: Event): Promise<void> {
    const select = event.currentTarget as HTMLSelectElement;
    const requestId = ++startupLocaleSwitchSequence;
    const next = normalizeLocalePreference(select.value);
    const applied = await setLocalePreference(next);
    if (requestId !== startupLocaleSwitchSequence || destroyed || !mounted) return;
    if (!applied) {
      select.value = getLocalePreference();
      return;
    }
    if (server && 'setPreference' in database && typeof database.setPreference === 'function') {
      await database.setPreference(LOCALE_PREFERENCE_KEY, next).catch(() => {});
    }
  }

  $effect(() => {
    document.documentElement.dataset.theme = uiTheme;
    document.documentElement.dataset.mode = uiMode;
    syncDocumentLang(getResolvedLocale());
    syncShellAppearanceChrome(uiTheme, uiMode, { readerActive: readerOpen });
  });
</script>

<svelte:window
  onkeydown={(event) => {
    if (!stageOverlayActive) forwardStageScrollKey(event, appStage);
  }}
/>

<div class="app-shell">
  {#if !readerOpen && uiTheme !== 'eink'}
    <div class="app-ambient" aria-hidden="true">
      <div class="orb orb-primary"></div>
      <div class="orb orb-secondary"></div>
      <div class="orb orb-tertiary"></div>
      <div class="vignette"></div>
    </div>
  {/if}

  {#if releaseBanner}
    {@const bannerLocale = getResolvedLocale()}
    {@const bannerTitle = normalizeReleaseTitle(releaseBanner.version, releaseBanner.title)}
    {@const publishedDate = formatReleasePublishedDate(releaseBanner.publishedAt, bannerLocale)}
    {@const apkSizeMb = formatReleaseApkSizeMb(releaseBanner.apkSizeBytes, bannerLocale)}
    {@const bannerMetadata = [
      publishedDate ? t('app.releasePublishedOn', { date: publishedDate }) : null,
      apkSizeMb ? t('app.releaseApkSize', { size: apkSizeMb }) : null,
    ]
      .filter((part): part is string => Boolean(part))
      .join(' · ')}
    {@const bannerNotes = summarizeReleaseNotes(releaseBanner.notesSummary, releaseBanner.version)}
    <div class="release-banner" inert={stageOverlayActive} transition:fade>
      <div class="mx-auto w-full max-w-4xl px-4 pb-2 pt-[max(1rem,env(safe-area-inset-top))]">
        <div
          class="flex flex-col gap-3 rounded-2xl preset-filled-surface-50-950 px-4 py-3 shadow-2xl sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="min-w-0 flex-1">
            <p class="text-xs uppercase tracking-[0.3em] text-surface-700-300">
              {t('app.updateAvailable')}
            </p>
            <p class="mt-1 break-words font-medium text-surface-950-50">
              Turnleaf {displayVersion(releaseBanner.version)}{bannerTitle
                ? ` · ${bannerTitle}`
                : ''}
            </p>
            <p class="text-sm text-surface-700-300">
              {releaseBannerManual ? t('app.updateFoundManual') : t('app.updateFoundAtStartup')}
            </p>
            {#if bannerMetadata}
              <p class="mt-1 text-xs tabular-nums text-surface-700-300">
                {bannerMetadata}
              </p>
            {/if}
            {#if bannerNotes}
              <p class="mt-1 line-clamp-2 break-words text-xs text-surface-700-300">
                {bannerNotes}
              </p>
            {/if}
          </div>
          <div class="flex shrink-0 flex-wrap items-center gap-2">
            {#if releaseBanner.downloadUrl}
              <a
                class="btn btn-sm btn-multiline min-h-11 preset-filled-success-500 !text-sm"
                href={releaseBanner.downloadUrl}
                target="_blank"
                rel="noreferrer"
              >
                {t('app.downloadApk')} <span class="sr-only">{t('common.opensInNewTab')}</span>
              </a>
            {/if}
            <a
              class="btn btn-sm btn-multiline min-h-11 preset-filled-tertiary-500 !text-sm"
              href={releaseBanner.releaseUrl}
              target="_blank"
              rel="noreferrer"
            >
              {t('app.releaseNotes')} <span class="sr-only">{t('common.opensInNewTab')}</span>
            </a>
            <button
              class="btn btn-sm btn-multiline min-h-11 preset-tonal-error !text-sm"
              type="button"
              onclick={dismissReleaseBanner}
            >
              {t('common.dismiss')}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <div class="app-stage" bind:this={appStage}>
    {#if booting}
      <main
        class="grid min-h-full place-items-center"
        aria-label={t('app.openingAriaLabel')}
        tabindex="-1"
        data-view-focus
        use:focusViewEntry
      >
        <div class="grid justify-items-center gap-4">
          <TurnleafLogo size={104} />
          <p class="text-sm tracking-wide text-surface-700-300">{t('app.openingLibrary')}</p>
        </div>
      </main>
    {:else if server && apiKey}
      {@const preloaded =
        startupLibrary?.serverId === server.id &&
        startupLibrary.credentialRef === server.credentialRef
          ? startupLibrary
          : undefined}
      <Library
        {server}
        {apiKey}
        theme={uiTheme}
        mode={uiMode}
        initialBooks={preloaded?.books}
        initialPreferences={preloaded?.preferences}
        initialNotePreferences={preloaded?.notePreferences}
        initialNetworkStatus={preloaded?.networkStatus}
        initialNetworkHandoff={preloaded?.networkHandoff}
        onThemeChange={(value) => (uiTheme = value)}
        onModeChange={(value) => (uiMode = value)}
        onApiKeyChange={(value) => (apiKey = value)}
        onServerChange={(updatedServer, nextKey) => {
          startupLibrary = null;
          server = updatedServer;
          apiKey = nextKey;
        }}
        onReaderOpenChange={(open) => (readerOpen = open)}
        onServerDeleted={() => {
          readerOpen = false;
          disposeActiveNetworkHandoff();
          startupLibrary = null;
          autoFocusOnboarding = true;
          staleCredentialRefs = [];
          pendingCleanupJournal = createEmptyPendingCleanupJournal();
          credentialCleanupWarning = null;
          verifyServerIdentity = false;
          server = null;
          apiKey = null;
        }}
        initialStaleCredentialRefs={staleCredentialRefs}
        initialPendingCleanupJournal={pendingCleanupJournal}
        initialCleanupWarning={credentialCleanupWarning}
        initialVerifyServerIdentity={verifyServerIdentity}
        onServerIdentityVerified={() => (verifyServerIdentity = false)}
        onStaleCredentialRefsChange={(refs) => (staleCredentialRefs = refs)}
        onPendingCleanupJournalChange={(journal) => (pendingCleanupJournal = journal)}
        {registerBackHandler}
        onOverlayActiveChange={(active) => (stageOverlayActive = active)}
        onCheckForUpdates={checkForReleaseManual}
      />
    {:else if startupError}
      <main class="px-4 pb-6 pt-[max(1.5rem,env(safe-area-inset-top))]">
        <div class="alert preset-tonal-error mx-auto flex max-w-lg flex-col gap-3">
          <h1
            class="break-words font-serif text-xl"
            tabindex="-1"
            data-view-focus
            use:focusViewEntry
          >
            {t('app.startupErrorTitle')}
          </h1>
          <div class="max-w-xs">
            <LanguageSelect
              id="startup-language"
              onchange={(event) => void updateStartupLocale(event)}
            />
          </div>
          <p class="break-words" role="alert">{t(startupError)}</p>
          {#if salvagedNotes.length > 0 && !server}
            <div class="rounded-lg preset-tonal-surface p-3">
              <p class="break-words text-sm text-surface-950-50">
                {salvagedRestorePending
                  ? t('app.salvagedHeldInMemory')
                  : t('app.salvagedFoundBeforeReset')}
              </p>
              <div class="mt-2 flex flex-wrap gap-2">
                <button
                  class="btn btn-sm btn-multiline min-h-11 preset-tonal-primary !text-sm"
                  type="button"
                  disabled={repairing || exportingStartupNotes}
                  onclick={() => void exportSalvagedStartupNotes('json')}
                >
                  {t('notesBackup.exportJsonBackup')}
                </button>
                <button
                  class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
                  type="button"
                  disabled={repairing || exportingStartupNotes}
                  onclick={() => void exportSalvagedStartupNotes('markdown')}
                >
                  {t('reader.annotations.exportMarkdown')}
                </button>
                <button
                  class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
                  type="button"
                  disabled={repairing || exportingStartupNotes}
                  onclick={() => void exportSalvagedStartupNotes('json', true)}
                >
                  {t('notesBackup.copyJson')}
                </button>
              </div>
              {#if startupExportMessage}
                <p class="mt-2 break-words text-sm" role="status">{startupExportMessage}</p>
              {/if}
              {#if startupExportFallback}
                <label class="label mt-2">
                  <span class="label-text text-xs">{t('notesBackup.exportedReadingNotes')}</span>
                  <textarea class="textarea min-h-24 text-xs" readonly value={startupExportFallback}
                  ></textarea>
                </label>
              {/if}
            </div>
          {/if}
          <div class="flex flex-wrap gap-2">
            <button
              class="btn btn-sm btn-multiline min-h-11 preset-filled-error-500 !text-sm"
              type="button"
              onclick={retryStartupAction}
              disabled={repairing}
            >
              {t('common.retry')}
            </button>
            {#if server}
              <button
                class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
                type="button"
                onclick={() => (startupError = null)}
              >
                {t('app.enterAuthKey')}
              </button>
            {:else if !salvagedRestorePending}
              <button
                class="btn btn-sm btn-multiline min-h-11 preset-tonal-error !text-sm"
                type="button"
                disabled={repairing}
                onclick={() => {
                  if (window.confirm(t('app.resetLocalDataConfirm'))) {
                    void repairLocalData();
                  }
                }}
              >
                {repairing ? t('app.resetting') : t('app.resetLocalData')}
              </button>
            {/if}
          </div>
          <DiagnosticsPanel compact kavitaVersion={server?.kavitaVersion} />
        </div>
      </main>
    {:else}
      <Onboarding
        savedServer={server}
        autoFocus={autoFocusOnboarding}
        previousStaleCredentialRefs={staleCredentialRefs}
        previousCleanupJournal={pendingCleanupJournal}
        {registerBackHandler}
        onConnected={(
          connected,
          key,
          nextStaleRefs = [],
          nextCleanupWarning = null,
          nextVerifyIdentity = false,
          nextCleanupJournal = createEmptyPendingCleanupJournal(),
        ) => {
          disposeActiveNetworkHandoff();
          startupLibrary = null;
          autoFocusOnboarding = false;
          staleCredentialRefs = [...nextStaleRefs];
          pendingCleanupJournal = nextCleanupJournal;
          credentialCleanupWarning = nextCleanupWarning;
          verifyServerIdentity = nextVerifyIdentity;
          apiKey = key;
          server = connected;
        }}
      />
    {/if}
  </div>
</div>

<style>
  .app-shell {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    isolation: isolate;
    overflow: hidden;
    background:
      radial-gradient(
        circle at 18% 16%,
        color-mix(in oklab, var(--color-primary-300) 16%, var(--color-root-bg-light) 84%),
        transparent 44%
      ),
      radial-gradient(
        circle at 82% 18%,
        color-mix(in oklab, var(--color-secondary-300) 14%, var(--color-root-bg-light) 86%),
        transparent 42%
      ),
      radial-gradient(
        circle at 52% 80%,
        color-mix(in oklab, var(--color-tertiary-300) 14%, var(--color-root-bg-light) 86%),
        transparent 46%
      ),
      var(--color-root-bg-light);
  }

  :global([data-mode='dark']) .app-shell {
    background:
      radial-gradient(
        circle at 18% 16%,
        color-mix(in oklab, var(--color-primary-700) 16%, var(--color-root-bg-dark) 84%),
        transparent 38%
      ),
      radial-gradient(
        circle at 82% 18%,
        color-mix(in oklab, var(--color-secondary-700) 14%, var(--color-root-bg-dark) 86%),
        transparent 36%
      ),
      radial-gradient(
        circle at 52% 80%,
        color-mix(in oklab, var(--color-tertiary-700) 14%, var(--color-root-bg-dark) 86%),
        transparent 40%
      ),
      var(--color-root-bg-dark);
  }

  .app-ambient {
    position: absolute;
    inset: 0;
    pointer-events: none;
    overflow: hidden;
    z-index: 0;
  }

  .orb {
    position: absolute;
    border-radius: 9999px;
    opacity: 0.45;
  }

  .orb-primary {
    width: clamp(14rem, 28vw, 26rem);
    height: clamp(14rem, 28vw, 26rem);
    left: 8vw;
    top: 12vh;
    background: radial-gradient(
      circle at 32% 30%,
      color-mix(in oklab, var(--color-primary-300) 20%, var(--color-root-bg-light) 80%),
      transparent 66%
    );
  }

  .orb-secondary {
    width: clamp(12rem, 24vw, 22rem);
    height: clamp(12rem, 24vw, 22rem);
    right: 10vw;
    top: 20vh;
    background: radial-gradient(
      circle at 38% 34%,
      color-mix(in oklab, var(--color-secondary-300) 18%, var(--color-root-bg-light) 82%),
      transparent 68%
    );
  }

  .orb-tertiary {
    width: clamp(12rem, 22vw, 20rem);
    height: clamp(12rem, 22vw, 20rem);
    left: 24vw;
    bottom: 10vh;
    background: radial-gradient(
      circle at 36% 34%,
      color-mix(in oklab, var(--color-tertiary-300) 18%, var(--color-root-bg-light) 82%),
      transparent 68%
    );
  }

  .vignette {
    position: absolute;
    inset: 0;
    background: radial-gradient(
      circle at center,
      transparent 42%,
      color-mix(in oklab, var(--color-surface-50-950) 24%, transparent) 100%
    );
  }

  .release-banner {
    position: relative;
    flex: 0 0 auto;
    min-height: 0;
    max-height: 50%;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scroll-padding-block: 8px;
    z-index: 1;
  }

  .app-stage {
    position: relative;
    flex: 1 1 0%;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scroll-padding-block: 8px;
    z-index: 1;
  }

  :global([data-mode='dark']) .orb {
    opacity: 0.45;
  }

  :global([data-mode='dark']) .orb-primary {
    background: radial-gradient(
      circle at 32% 30%,
      color-mix(in oklab, var(--color-primary-700) 20%, var(--color-root-bg-dark) 80%),
      transparent 62%
    );
  }

  :global([data-mode='dark']) .orb-secondary {
    background: radial-gradient(
      circle at 38% 34%,
      color-mix(in oklab, var(--color-secondary-700) 18%, var(--color-root-bg-dark) 82%),
      transparent 60%
    );
  }

  :global([data-mode='dark']) .orb-tertiary {
    background: radial-gradient(
      circle at 36% 34%,
      color-mix(in oklab, var(--color-tertiary-700) 18%, var(--color-root-bg-dark) 82%),
      transparent 60%
    );
  }

  :global([data-mode='dark']) .vignette {
    background: radial-gradient(
      circle at center,
      transparent 38%,
      color-mix(in oklab, var(--color-surface-950) 74%, transparent) 100%
    );
  }
</style>
