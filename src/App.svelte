<script module lang="ts">
  import type LibraryComponentType from './lib/components/Library.svelte';
  import type OnboardingComponentType from './lib/components/Onboarding.svelte';
  import type StartupRecoveryComponentType from './lib/components/StartupRecovery.svelte';
  import type * as StartupRecoveryModule from './lib/components/StartupRecovery.svelte';

  type OnboardingModule = { default: typeof OnboardingComponentType };
  type LibraryModule = { default: typeof LibraryComponentType };

  type LazySlot<T> = { cached: T | null; promise: Promise<{ default: T }> | null };

  const onboardingSlot: LazySlot<typeof OnboardingComponentType> = {
    cached: null,
    promise: null,
  };
  const librarySlot: LazySlot<typeof LibraryComponentType> = {
    cached: null,
    promise: null,
  };
  const startupRecoverySlot: {
    cached: typeof StartupRecoveryComponentType | null;
    promise: Promise<typeof StartupRecoveryModule> | null;
  } = {
    cached: null,
    promise: null,
  };
</script>

<script lang="ts">
  import { App } from '@capacitor/app';
  import { Capacitor } from '@capacitor/core';
  import { Network, type ConnectionStatus } from '@capacitor/network';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { focusViewEntry } from './lib/a11y/modal-focus';
  import { startRestoredTransferListener } from './lib/native/restored-transfer';
  import { motionFade } from './lib/a11y/motion';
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
  import {
    getBooks,
    getPreferences,
    getServer,
    resetLocalDatabase,
    setPreference,
    type BookRecord,
    type ServerConfig,
  } from './lib/database/database';
  import type { ServerShelvesSnapshot } from './lib/database/shelves';
  import {
    clearBootLocaleCache,
    getLocalePreference,
    getResolvedLocale,
    initLocale,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    readBootLocaleCache,
    refreshSystemLocale,
    setLocalePreference,
    SUPPORTED_LOCALES,
    syncDocumentLang,
    t,
    writeBootLocaleCache,
    type LocalePreference,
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
  import type { ReadingNotesBookBackup } from './lib/reader/notes-backup';
  import {
    createStartupNetworkHandoff,
    hasActiveTransport,
    type StartupNetworkHandoff,
  } from './lib/kavita/reachability';
  import { createBackButtonStack } from './lib/native/back-button';
  import { getApiKey, prepare as prepareCredentials } from './lib/native/credentials';
  import { forwardStageScrollKey } from './lib/a11y/stage-scroll';
  import {
    DEFAULT_THEME,
    isNonEinkSkeletonTheme,
    isSkeletonTheme,
    loadTheme,
    normalizeUiModePreference,
    readBootThemeCache,
    readLastColorThemeCache,
    resolveSystemUiMode,
    resolveUiMode,
    subscribeSystemUiMode,
    syncShellAppearanceChrome,
    writeBootThemeCache,
    writeLastColorThemeCache,
    type NonEinkSkeletonTheme,
    type SkeletonTheme,
    type UiMode,
    type UiModePreference,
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
    'libraryShelf',
    'librarySort',
    'libraryAuthor',
    'librarySeries',
    'libraryGenre',
    'libraryTag',
    'libraryView',
    'libraryDownloadedOnly',
    'libraryReadingStatus',
    'libraryHideCompleted',
    'lastOpenBook',
    'reopenLastBook',
    'libraryRatingBadges',
    'seriesRatings',
  ] as const;

  let {
    initialTheme,
    initialMode,
  }: {
    initialTheme?: SkeletonTheme | undefined;
    initialMode?: UiModePreference | undefined;
  } = $props();

  function resolveInitialAppearance(): { theme: SkeletonTheme; mode: UiModePreference } {
    const cached = readBootThemeCache();
    if (cached) return { theme: cached.theme, mode: cached.mode };
    if (typeof document !== 'undefined') {
      const domTheme = document.documentElement.dataset.theme;
      return {
        theme: domTheme && isSkeletonTheme(domTheme) ? domTheme : DEFAULT_THEME,
        mode: 'system',
      };
    }
    return { theme: DEFAULT_THEME, mode: 'system' };
  }

  function resolveInitialLastColorTheme(startTheme: SkeletonTheme): NonEinkSkeletonTheme {
    if (isNonEinkSkeletonTheme(startTheme)) return startTheme;
    return readLastColorThemeCache() ?? DEFAULT_THEME;
  }

  const bootAppearance = resolveInitialAppearance();

  type StartupLibraryHydration = {
    serverId: string;
    credentialRef: string;
    books: BookRecord[];
    preferences: ReadonlyMap<string, string>;
    shelves: ServerShelvesSnapshot | undefined;
    networkStatus: ConnectionStatus | null;
    networkHandoff: StartupNetworkHandoff;
  };

  let OnboardingComponent = $state.raw<typeof OnboardingComponentType | null>(
    onboardingSlot.cached,
  );
  let LibraryComponent = $state.raw<typeof LibraryComponentType | null>(librarySlot.cached);
  let StartupRecoveryComponent = $state.raw<typeof StartupRecoveryComponentType | null>(
    startupRecoverySlot.cached,
  );
  let viewLoadFailed = $state(false);
  let viewSwitchSequence = 0;

  function preloadComponent<T>(
    slot: LazySlot<T>,
    importer: () => Promise<{ default: T }>,
    assign: (component: T) => void,
  ): Promise<{ default: T }> {
    if (!slot.promise) {
      const loading = importer()
        .then((module) => {
          slot.cached = module.default;
          assign(module.default);
          return module;
        })
        .catch((error: unknown) => {
          if (slot.promise === loading) slot.promise = null;
          throw error;
        });
      slot.promise = loading;
    } else if (slot.cached) {
      assign(slot.cached);
    } else {
      void slot.promise
        .then((module) => {
          assign(module.default);
        })
        .catch(() => {});
    }
    return slot.promise;
  }

  function preloadOnboarding(): Promise<OnboardingModule> {
    return preloadComponent(
      onboardingSlot,
      () => import('./lib/components/Onboarding.svelte'),
      (component) => (OnboardingComponent = component),
    );
  }

  function preloadLibrary(): Promise<LibraryModule> {
    return preloadComponent(
      librarySlot,
      () => import('./lib/components/Library.svelte'),
      (component) => (LibraryComponent = component),
    );
  }

  function preloadStartupRecovery(): Promise<typeof StartupRecoveryModule> {
    if (!startupRecoverySlot.promise) {
      const loading = import('./lib/components/StartupRecovery.svelte')
        .then((module) => {
          startupRecoverySlot.cached = module.default;
          StartupRecoveryComponent = module.default;
          return module;
        })
        .catch((error: unknown) => {
          if (startupRecoverySlot.promise === loading) startupRecoverySlot.promise = null;
          throw error;
        });
      startupRecoverySlot.promise = loading;
    } else if (startupRecoverySlot.cached) {
      StartupRecoveryComponent = startupRecoverySlot.cached;
    } else {
      void startupRecoverySlot.promise
        .then((module) => {
          StartupRecoveryComponent = module.default;
        })
        .catch(() => {});
    }
    return startupRecoverySlot.promise;
  }

  async function recordViewLoadFailure(): Promise<void> {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/view',
      detail: 'view-load-failed',
    });
    const recoveryModule = await preloadStartupRecovery().catch(() => null);
    await recoveryModule?.preloadDiagnosticsPanel().catch(() => null);
  }

  async function runAfterPreload(
    ready: boolean,
    preload: () => Promise<unknown>,
    apply: () => void,
  ): Promise<void> {
    if (ready) {
      if (!destroyed && mounted) {
        viewLoadFailed = false;
        apply();
      }
      return;
    }
    const seq = ++viewSwitchSequence;
    const generation = loadGeneration;
    try {
      await preload();
    } catch {
      if (!destroyed && mounted && seq === viewSwitchSequence && generation === loadGeneration) {
        await recordViewLoadFailure();
        if (!destroyed && mounted && seq === viewSwitchSequence && generation === loadGeneration) {
          viewLoadFailed = true;
        }
      }
      return;
    }
    if (destroyed || !mounted || seq !== viewSwitchSequence || generation !== loadGeneration) {
      return;
    }
    viewLoadFailed = false;
    apply();
  }

  let server = $state<ServerConfig | null>(null);
  let booting = $state(true);
  let startupError = $state<MessageKey | null>(null);
  let repairing = $state(false);
  let recoverableStartupNotes = $state<ReadingNotesBookBackup[] | null>(null);
  let autoFocusOnboarding = $state(false);
  let apiKey = $state<string | null>(null);
  let savedCredentialUnreadable = $state(false);
  let editingSavedCredential = $state(false);
  let staleCredentialRefs = $state<string[]>([]);
  let pendingCleanupJournal = $state<PendingCleanupJournal>(createEmptyPendingCleanupJournal());
  let credentialCleanupWarning = $state<string | null>(null);
  let verifyServerIdentity = $state(false);
  let uiTheme = $state<SkeletonTheme>(untrack(() => initialTheme ?? bootAppearance.theme));
  let uiModePreference = $state<UiModePreference>(
    untrack(() =>
      initialMode !== undefined ? normalizeUiModePreference(initialMode) : bootAppearance.mode,
    ),
  );
  let systemUiMode = $state<UiMode>(resolveSystemUiMode());
  const resolvedUiMode = $derived<UiMode>(resolveUiMode(uiModePreference, systemUiMode));
  let lastColorTheme = $state<NonEinkSkeletonTheme>(
    untrack(() => resolveInitialLastColorTheme(initialTheme ?? bootAppearance.theme)),
  );
  let setupThemeOverride: SkeletonTheme | null = null;
  let setupModeOverride: UiModePreference | null = null;
  let setupLocaleOverride: LocalePreference | null = null;
  let hydratedLocalePreference: LocalePreference | null = untrack(() => {
    const cached = readBootLocaleCache();
    return cached && cached === getLocalePreference() ? cached : null;
  });
  let mountedReaderCount = $state(0);
  const readerOpen = $derived(mountedReaderCount > 0);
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
      if (editingSavedCredential) {
        void runAfterPreload(LibraryComponent !== null, preloadLibrary, () => {
          editingSavedCredential = false;
        });
        return;
      }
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

  async function loadLocalData(): Promise<void> {
    const generation = ++loadGeneration;
    viewSwitchSequence += 1;
    disposeActiveNetworkHandoff();
    booting = true;
    viewLoadFailed = false;
    startupError = null;
    recoverableStartupNotes = null;
    server = null;
    apiKey = null;
    staleCredentialRefs = [];
    pendingCleanupJournal = createEmptyPendingCleanupJournal();
    credentialCleanupWarning = null;
    verifyServerIdentity = false;
    mountedReaderCount = 0;
    stageOverlayActive = false;
    startupLibrary = null;
    const checkRevision = ++releaseCheckRevision;

    const credentialsReady = prepareCredentials();
    void credentialsReady.catch(() => {});
    const networkHandoff = createStartupNetworkHandoff();
    activeNetworkHandoff = networkHandoff;
    const initialStatusPromise = networkHandoff.readInitialStatus();
    let handedOffToLibrary = false;

    const preferencesPromise = getPreferences(startupPreferenceKeys);
    void preferencesPromise.catch(() => {});
    void checkForRelease(preferencesPromise, initialStatusPromise, checkRevision);

    try {
      const [saved, preferences] = await Promise.all([getServer(), preferencesPromise]);
      if (destroyed || !mounted || generation !== loadGeneration) return;

      const activeViewPromise = (
        saved && !editingSavedCredential ? preloadLibrary() : preloadOnboarding()
      ).then(
        () => true,
        () => false,
      );

      const savedDismissedRelease = preferences.get(dismissedReleasePreferenceKey);
      if (
        checkRevision === releaseCheckRevision &&
        savedDismissedRelease &&
        !dismissedReleaseVersion
      ) {
        dismissedReleaseVersion = savedDismissedRelease;
      }
      const rawSavedLocale = preferences.get(LOCALE_PREFERENCE_KEY);
      if (rawSavedLocale) {
        hydratedLocalePreference = normalizeLocalePreference(rawSavedLocale);
      }
      const savedLocale = rawSavedLocale ?? setupLocaleOverride;
      const localePromise = initLocale(savedLocale);
      const savedTheme = preferences.get(themePreferenceKey) ?? setupThemeOverride ?? undefined;
      const savedMode = preferences.get(modePreferenceKey) ?? setupModeOverride ?? undefined;
      const requestedTheme = savedTheme && isSkeletonTheme(savedTheme) ? savedTheme : DEFAULT_THEME;
      const resolvedModePreference: UiModePreference = normalizeUiModePreference(savedMode);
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
      const [themeLoaded, loadedKey, savedBooks, savedShelves, networkStatus, , viewLoaded] =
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
          saved ? getBooks(saved.id, { includeDescription: false }) : Promise.resolve([]),
          saved
            ? import('./lib/database/shelves')
                .then(({ getServerShelves, emptyServerShelves }) =>
                  getServerShelves(saved.id).catch(() => emptyServerShelves()),
                )
                .catch(() => undefined)
            : Promise.resolve(undefined),
          saved ? initialStatusPromise : Promise.resolve(null),
          localePromise,
          activeViewPromise,
        ]);
      if (destroyed || !mounted || generation !== loadGeneration) return;

      const resolvedTheme: SkeletonTheme = themeLoaded ? requestedTheme : DEFAULT_THEME;
      uiTheme = resolvedTheme;
      uiModePreference = resolvedModePreference;
      if (isNonEinkSkeletonTheme(resolvedTheme)) {
        lastColorTheme = resolvedTheme;
        writeLastColorThemeCache(resolvedTheme);
      }
      if (savedTheme !== undefined || savedMode !== undefined) {
        writeBootThemeCache(resolvedTheme, resolvedModePreference);
      }

      staleCredentialRefs = nextStaleRefs;
      pendingCleanupJournal = nextJournal;
      credentialCleanupWarning = nextWarning;

      if (!viewLoaded) {
        await recordViewLoadFailure();
        if (destroyed || !mounted || generation !== loadGeneration) return;
        viewLoadFailed = true;
      } else if (saved) {
        server = saved;
        verifyServerIdentity = hasPendingServerIdentityGate(
          hydratedPreferences.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
          saved.id,
          hydratedPreferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
        );
        apiKey = loadedKey?.trim() ? loadedKey : null;
        savedCredentialUnreadable = credentialFailed;
        if (credentialFailed) {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/credentials',
            detail: 'credential-read-failed',
          });
        }
        handedOffToLibrary = true;
        startupLibrary = {
          serverId: saved.id,
          credentialRef: saved.credentialRef,
          books: savedBooks,
          preferences: hydratedPreferences,
          shelves: savedShelves,
          networkStatus,
          networkHandoff,
        };
      }
    } catch {
      if (destroyed || !mounted || generation !== loadGeneration) return;
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'database-open-failed',
      });
      const recoveryModule = await preloadStartupRecovery().catch(() => null);
      if (destroyed || !mounted || generation !== loadGeneration) return;
      if (recoveryModule) {
        const [, notes] = await Promise.all([
          recoveryModule.preloadDiagnosticsPanel().catch(() => null),
          recoveryModule.probeRecoverableStartupNotes().catch(() => null),
        ]);
        if (destroyed || !mounted || generation !== loadGeneration) return;
        recoverableStartupNotes = notes;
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
  let stopRestoredTransfer: (() => void) | null = null;

  onMount(() => {
    destroyed = false;
    mounted = true;
    stopRestoredTransfer = startRestoredTransferListener();
    void App.addListener('backButton', () => {
      if (destroyed || booting || repairing) return;
      backStack.dispatch();
    })
      .then((handle) => {
        if (destroyed) void handle.remove();
        else backListenerHandle = handle;
      })
      .catch(() => {});

    const onSystemUiModeRefresh = (): void => {
      if (!destroyed) systemUiMode = resolveSystemUiMode();
    };
    const unsubscribeSystemUiMode = subscribeSystemUiMode((mode) => {
      if (!destroyed) systemUiMode = mode;
    });
    const onLanguageChange = (): void => {
      if (!destroyed && !booting && !repairing) void refreshSystemLocale();
    };
    const onWindowFocus = (): void => {
      onLanguageChange();
      onSystemUiModeRefresh();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        onLanguageChange();
        onSystemUiModeRefresh();
      }
    };
    window.addEventListener('languagechange', onLanguageChange);
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    void hydrateDiagnostics();
    void loadLocalData();
    return () => {
      unsubscribeSystemUiMode();
      window.removeEventListener('languagechange', onLanguageChange);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      mounted = false;
      destroyed = true;
      releaseCheckRevision += 1;
      disposeActiveNetworkHandoff();
      stopRestoredTransfer?.();
      stopRestoredTransfer = null;
    };
  });

  onDestroy(() => {
    destroyed = true;
    disposeActiveNetworkHandoff();
    stopRestoredTransfer?.();
    stopRestoredTransfer = null;
    void backListenerHandle?.remove();
    backListenerHandle = null;
  });

  async function repairLocalData(): Promise<void> {
    const preservedTheme = uiTheme;
    const preservedLastColorTheme = lastColorTheme;
    const preservedMode = uiModePreference;
    const preservedLocale = setupLocaleOverride ?? hydratedLocalePreference;
    repairing = true;
    try {
      const { REPAIR_EXTRA_PREFERENCE_KEYS, restorePreservedRepairPreferences } =
        await import('./lib/reader/notes-backup');
      const preservedExtras = await getPreferences(REPAIR_EXTRA_PREFERENCE_KEYS).catch(() => null);
      await resetLocalDatabase();
      clearBootLocaleCache();
      setupThemeOverride = preservedTheme;
      setupModeOverride = preservedMode;
      setupLocaleOverride = preservedLocale;
      hydratedLocalePreference = preservedLocale;
      if (preservedLastColorTheme !== DEFAULT_THEME) {
        writeLastColorThemeCache(preservedLastColorTheme);
      }
      writeBootThemeCache(preservedTheme, preservedMode);
      if (preservedLocale && preservedLocale !== 'system') {
        writeBootLocaleCache(preservedLocale);
      }
      if ('setPreference' in database && typeof database.setPreference === 'function') {
        await restorePreservedRepairPreferences(
          database.setPreference,
          preservedTheme,
          preservedMode,
          preservedLocale,
          preservedExtras,
        );
      }
      releaseCheckRevision += 1;
      dismissedReleaseVersion = null;
      releaseBanner = null;
      releaseBannerManual = false;
      await clearDiagnostics();
      await loadLocalData();
    } catch {
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'database-reset-failed',
      });
      const recoveryModule = await preloadStartupRecovery().catch(() => null);
      await recoveryModule?.preloadDiagnosticsPanel().catch(() => null);
      if (destroyed || !mounted) return;
      startupError = 'app.error.databaseResetFailed';
      return;
    } finally {
      repairing = false;
    }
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
    void setPreference(dismissedReleasePreferenceKey, version).catch(() => undefined);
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
  let setupThemeSwitchSequence = 0;

  function canPersistSetupPreference(): boolean {
    return (
      (!startupError || server !== null) &&
      'setPreference' in database &&
      typeof database.setPreference === 'function'
    );
  }

  async function updateSetupMode(nextMode: UiModePreference): Promise<void> {
    setupModeOverride = nextMode;
    uiModePreference = nextMode;
    writeBootThemeCache(uiTheme, nextMode);
    if (canPersistSetupPreference()) {
      await database.setPreference(modePreferenceKey, nextMode).catch(() => {});
    }
  }

  async function toggleSetupEink(): Promise<void> {
    const requestId = ++setupThemeSwitchSequence;
    const targetTheme: SkeletonTheme = uiTheme === 'eink' ? lastColorTheme : 'eink';
    if (isNonEinkSkeletonTheme(uiTheme)) {
      lastColorTheme = uiTheme;
      writeLastColorThemeCache(uiTheme);
    }
    const loaded = await loadTheme(targetTheme).catch(() => false);
    if (requestId !== setupThemeSwitchSequence || destroyed || !mounted || !loaded) return;
    setupThemeOverride = targetTheme;
    uiTheme = targetTheme;
    writeBootThemeCache(targetTheme, uiModePreference);
    if (canPersistSetupPreference()) {
      await database.setPreference(themePreferenceKey, targetTheme).catch(() => {});
    }
  }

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
    setupLocaleOverride = next;
    if (canPersistSetupPreference()) {
      await database.setPreference(LOCALE_PREFERENCE_KEY, next).catch(() => {});
    }
  }

  $effect(() => {
    document.documentElement.dataset.theme = uiTheme;
    document.documentElement.dataset.mode = resolvedUiMode;
    syncDocumentLang(getResolvedLocale());
    syncShellAppearanceChrome(uiTheme, resolvedUiMode, { readerActive: readerOpen });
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
    <div class="release-banner" inert={stageOverlayActive} transition:motionFade>
      <div
        class="mx-auto w-full max-w-4xl px-4 pb-2 pt-[max(1rem,env(safe-area-inset-top,0px),var(--safe-area-inset-top,0px))]"
      >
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
    {:else if server && !startupError && !viewLoadFailed && !editingSavedCredential}
      {@const activeServer = server}
      {@const preloaded =
        startupLibrary?.serverId === activeServer.id &&
        startupLibrary.credentialRef === activeServer.credentialRef
          ? startupLibrary
          : undefined}
      {#snippet renderLibraryView(LibraryView: typeof LibraryComponentType)}
        <LibraryView
          server={activeServer}
          apiKey={apiKey ?? ''}
          {savedCredentialUnreadable}
          onRetrySavedCredential={() => void loadLocalData()}
          onEnterSavedCredential={() => {
            void runAfterPreload(OnboardingComponent !== null, preloadOnboarding, () => {
              disposeActiveNetworkHandoff();
              startupLibrary = null;
              autoFocusOnboarding = true;
              editingSavedCredential = true;
            });
          }}
          theme={uiTheme}
          mode={uiModePreference}
          initialBooks={preloaded?.books}
          initialPreferences={preloaded?.preferences}
          initialShelves={preloaded?.shelves}
          initialNetworkStatus={preloaded?.networkStatus}
          initialNetworkHandoff={preloaded?.networkHandoff}
          onThemeChange={(value) => {
            uiTheme = value;
            if (isNonEinkSkeletonTheme(value)) {
              lastColorTheme = value;
              writeLastColorThemeCache(value);
            }
          }}
          onModeChange={(value) => (uiModePreference = value)}
          onApiKeyChange={(value) => (apiKey = value)}
          onServerChange={(updatedServer, nextKey) => {
            startupLibrary = null;
            server = updatedServer;
            apiKey = nextKey;
          }}
          onReaderOpenChange={(open) => {
            mountedReaderCount = open
              ? mountedReaderCount + 1
              : Math.max(0, mountedReaderCount - 1);
          }}
          onServerDeleted={() => {
            void runAfterPreload(OnboardingComponent !== null, preloadOnboarding, () => {
              mountedReaderCount = 0;
              disposeActiveNetworkHandoff();
              startupLibrary = null;
              autoFocusOnboarding = true;
              staleCredentialRefs = [];
              pendingCleanupJournal = createEmptyPendingCleanupJournal();
              credentialCleanupWarning = null;
              verifyServerIdentity = false;
              server = null;
              apiKey = null;
            });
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
      {/snippet}
      {#if LibraryComponent}
        {@render renderLibraryView(LibraryComponent)}
      {:else}
        {#await preloadLibrary() then { default: LibraryView }}
          {@render renderLibraryView(LibraryView)}
        {/await}
      {/if}
    {:else}
      <div class="flex min-h-full flex-col">
        <section
          data-setup-toolbar
          aria-label={t('app.setupToolbarAriaLabel')}
          inert={stageOverlayActive}
          class="mx-auto w-full max-w-5xl shrink-0 px-4 pt-[max(0.75rem,env(safe-area-inset-top,0px),var(--safe-area-inset-top,0px))] sm:px-8"
        >
          <div
            class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--control-border)] preset-filled-surface-50-950 p-2"
          >
            <div
              class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
              role="group"
              aria-label={t('settings.appearanceTitle')}
            >
              {#each [['system', 'common.system', 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 0 1 0-16v16z'], ['light', 'common.light', 'M6.76 4.84l-1.8-1.79-1.41 1.41 1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91l-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7l1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91l1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z'], ['dark', 'common.dark', 'M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.39 5.39 0 0 1-4.4 2.26 5.4 5.4 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z']] as const as [modeOption, labelKey, iconPath] (modeOption)}
                <button
                  type="button"
                  data-setup-mode={modeOption}
                  aria-pressed={uiModePreference === modeOption}
                  class="btn btn-sm btn-multiline min-h-11 gap-1 px-2 {uiModePreference ===
                  modeOption
                    ? 'preset-filled-primary-700-300'
                    : 'preset-tonal-surface'}"
                  onclick={() => void updateSetupMode(modeOption)}
                >
                  <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                    <path fill="currentColor" d={iconPath} />
                  </svg>
                  <span>{t(labelKey)}</span>
                </button>
              {/each}
              <button
                type="button"
                data-setup-eink
                aria-pressed={uiTheme === 'eink'}
                class="btn btn-sm btn-multiline min-h-11 px-2 {uiTheme === 'eink'
                  ? 'preset-filled-primary-700-300'
                  : 'preset-tonal-surface'}"
                onclick={() => void toggleSetupEink()}
              >
                <span>{t('common.eink')}</span>
              </button>
            </div>

            <div class="min-w-0 max-w-full flex-1 basis-[min(100%,11rem)] sm:flex-initial sm:w-52">
              <label
                class="sr-only"
                for={startupError || viewLoadFailed ? 'startup-language' : 'onboarding-language'}
              >
                {t('settings.languageTitle')}
              </label>
              <select
                id={startupError || viewLoadFailed ? 'startup-language' : 'onboarding-language'}
                data-language-select
                aria-label={t('settings.languageTitle')}
                class="select preset-tonal-surface min-h-11 w-full max-w-full"
                value={getLocalePreference()}
                onchange={(event) => void updateStartupLocale(event)}
              >
                <option value="system">{t('settings.languageSystemDefault')}</option>
                {#each SUPPORTED_LOCALES as option (option.code)}
                  <option value={option.code} lang={option.code}>{option.nativeName}</option>
                {/each}
              </select>
            </div>
          </div>
        </section>

        {#if startupError || viewLoadFailed}
          {#if StartupRecoveryComponent}
            <StartupRecoveryComponent
              {startupError}
              {server}
              {repairing}
              {recoverableStartupNotes}
              getFallbackAppPreferences={() => ({
                uiTheme,
                uiMode: uiModePreference,
                locale: setupLocaleOverride ?? hydratedLocalePreference ?? getLocalePreference(),
              })}
              {registerBackHandler}
              onRetry={() => void loadLocalData()}
              onEnterAuthKey={() => {
                void runAfterPreload(
                  editingSavedCredential ? OnboardingComponent !== null : LibraryComponent !== null,
                  editingSavedCredential ? preloadOnboarding : preloadLibrary,
                  () => {
                    startupError = null;
                  },
                );
              }}
              onRepairLocalData={repairLocalData}
              onOverlayActiveChange={(active) => (stageOverlayActive = active)}
            />
          {:else}
            <main
              class="px-4 pb-[calc(1.5rem+max(env(safe-area-inset-bottom,0px),var(--safe-area-inset-bottom,0px)))] pt-4"
            >
              <div class="alert preset-tonal-error mx-auto flex max-w-lg flex-col gap-3">
                <h1
                  class="break-words font-serif text-xl"
                  tabindex="-1"
                  data-view-focus
                  use:focusViewEntry
                >
                  {t('app.startupErrorTitle')}
                </h1>
                <p class="break-words" role="alert">
                  {t(startupError ?? 'app.error.viewLoadFailed')}
                </p>
                <div class="flex flex-wrap gap-2">
                  <button
                    class="btn btn-sm btn-multiline min-h-11 preset-filled-error-500 !text-sm"
                    type="button"
                    onclick={() => void loadLocalData()}
                    disabled={repairing}
                  >
                    {t('common.retry')}
                  </button>
                </div>
              </div>
            </main>
          {/if}
        {:else}
          {#if editingSavedCredential}
            <button
              type="button"
              inert={stageOverlayActive}
              class="btn btn-sm min-h-11 self-start {uiTheme === 'eink'
                ? 'preset-tonal-surface'
                : 'preset-tonal-primary'}"
              onclick={() => {
                void runAfterPreload(LibraryComponent !== null, preloadLibrary, () => {
                  editingSavedCredential = false;
                });
              }}
            >
              {t('common.back')}
            </button>
          {/if}
          {#snippet renderOnboardingView(OnboardingView: typeof OnboardingComponentType)}
            <OnboardingView
              savedServer={server}
              autoFocus={autoFocusOnboarding}
              showLanguageSelect={false}
              previousStaleCredentialRefs={staleCredentialRefs}
              previousCleanupJournal={pendingCleanupJournal}
              {registerBackHandler}
              onOverlayActiveChange={(active) => (stageOverlayActive = active)}
              onConnected={(
                connected,
                key,
                nextStaleRefs = [],
                nextCleanupWarning = null,
                nextVerifyIdentity = false,
                nextCleanupJournal = createEmptyPendingCleanupJournal(),
              ) =>
                runAfterPreload(LibraryComponent !== null, preloadLibrary, () => {
                  disposeActiveNetworkHandoff();
                  startupLibrary = null;
                  autoFocusOnboarding = false;
                  editingSavedCredential = false;
                  staleCredentialRefs = [...nextStaleRefs];
                  pendingCleanupJournal = nextCleanupJournal;
                  credentialCleanupWarning = nextCleanupWarning;
                  verifyServerIdentity = nextVerifyIdentity;
                  apiKey = key;
                  server = connected;
                })}
            />
          {/snippet}
          {#if OnboardingComponent}
            {@render renderOnboardingView(OnboardingComponent)}
          {:else}
            {#await preloadOnboarding() then { default: OnboardingView }}
              {@render renderOnboardingView(OnboardingView)}
            {/await}
          {/if}
        {/if}
      </div>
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

  :global([data-theme='eink']) .app-shell {
    background: var(--color-root-bg-light);
  }

  :global([data-theme='eink'][data-mode='dark']) .app-shell {
    background: var(--color-root-bg-dark);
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
