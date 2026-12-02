<script lang="ts">
  import { App } from '@capacitor/app';
  import { Capacitor } from '@capacitor/core';
  import { Network } from '@capacitor/network';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { fade } from 'svelte/transition';
  import Onboarding from './lib/components/Onboarding.svelte';
  import Library from './lib/components/Library.svelte';
  import DiagnosticsPanel from './lib/components/DiagnosticsPanel.svelte';
  import TurnleafLogo from './lib/components/TurnleafLogo.svelte';
  import { clearDiagnostics, hydrateDiagnostics, recordDiagnostic } from './lib/diagnostics/log';
  import {
    fetchLatestGithubRelease,
    isReleaseDismissed,
    type ReleaseBanner,
  } from './lib/github/releases';
  import * as database from './lib/database/database';
  import type { ServerConfig } from './lib/database/database';
  import {
    getResolvedLocale,
    initLocale,
    LOCALE_PREFERENCE_KEY,
    syncDocumentLang,
    t,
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
  import { createBackButtonStack } from './lib/native/back-button';
  import { getApiKey } from './lib/native/credentials';
  import {
    buildRestorePreferencesUpdate,
    clearDurableReadingNotesRecovery,
    collectLibraryReadingNotes,
    exportTextDocument,
    mergeReadingNotesBookBackups,
    readDurableReadingNotesRecovery,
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

  let server = $state<ServerConfig | null>(null);
  let booting = $state(Capacitor.isNativePlatform());
  let startupError = $state('');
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
  let stageOverlayActive = $state(false);
  let mounted = true;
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
    booting = true;
    startupError = '';
    server = null;
    apiKey = null;
    staleCredentialRefs = [];
    pendingCleanupJournal = createEmptyPendingCleanupJournal();
    credentialCleanupWarning = null;
    verifyServerIdentity = false;
    readerOpen = false;
    const checkRevision = ++releaseCheckRevision;
    try {
      const preferencesPromise = Promise.resolve(
        database.getPreferences([
          themePreferenceKey,
          modePreferenceKey,
          LOCALE_PREFERENCE_KEY,
          dismissedReleasePreferenceKey,
          STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
          PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
          PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
          SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
        ]),
      ).then((map) => map ?? new Map<string, string>());
      void preferencesPromise.catch(() => undefined);
      void checkForRelease(preferencesPromise, checkRevision);
      const [saved, preferences] = await Promise.all([database.getServer(), preferencesPromise]);
      const savedDismissedRelease = preferences.get(dismissedReleasePreferenceKey);
      if (
        checkRevision === releaseCheckRevision &&
        savedDismissedRelease &&
        !dismissedReleaseVersion
      ) {
        dismissedReleaseVersion = savedDismissedRelease;
      }
      if (!options?.skipRecoveryReplay) {
        const pendingRecovery = await readDurableReadingNotesRecovery();
        if (pendingRecovery && pendingRecovery.books.length > 0) {
          try {
            await restoreSalvagedNotesBackup(pendingRecovery);
            await clearDurableReadingNotesRecovery();
            salvagedRestorePending = false;
            salvagedNotes = [];
          } catch {
            recordDiagnostic({
              category: 'startup',
              endpoint: 'local/database',
              detail: 'notes-restore-failed',
            });
            salvagedNotes = pendingRecovery.books;
            salvagedRestorePending = true;
            startupError = t('app.error.notesRestoreFailed');
            return;
          }
        }
      }
      initLocale(preferences.get(LOCALE_PREFERENCE_KEY));
      const savedTheme = preferences.get(themePreferenceKey);
      const savedMode = preferences.get(modePreferenceKey);
      const requestedTheme = savedTheme && isSkeletonTheme(savedTheme) ? savedTheme : DEFAULT_THEME;
      const resolvedTheme: SkeletonTheme = (await loadTheme(requestedTheme).catch(() => false))
        ? requestedTheme
        : DEFAULT_THEME;
      const resolvedMode = normalizeUiMode(savedMode);
      uiTheme = resolvedTheme;
      uiMode = resolvedMode;
      if (savedTheme !== undefined || savedMode !== undefined) {
        writeBootThemeCache(resolvedTheme, resolvedMode);
      }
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

      if (candidateRefs.length > 0) {
        const remainingRefs = await cleanupStaleCredentials(candidateRefs, saved?.credentialRef);
        const persistedRefs = await saveStaleCredentialRefs(remainingRefs, {
          previousRefs: savedStaleRefs,
          ...(saved?.credentialRef !== undefined
            ? { activeCredentialRef: saved.credentialRef }
            : {}),
        });
        nextStaleRefs = persistedRefs.refs;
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
        nextJournal = persistedJournal.journal;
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

      staleCredentialRefs = nextStaleRefs;
      pendingCleanupJournal = nextJournal;
      credentialCleanupWarning = nextWarning;

      if (saved) {
        server = saved;
        verifyServerIdentity = hasPendingServerIdentityGate(
          preferences.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
          saved.id,
          preferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
        );
        try {
          apiKey = await getApiKey(saved.credentialRef);
        } catch {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/credentials',
            detail: 'credential-read-failed',
          });
          startupError = t('app.error.credentialReadFailed');
        }
      }
    } catch {
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'database-open-failed',
      });
      const durableRecovery = await readDurableReadingNotesRecovery();
      const salvaged = await trySalvageReadingNotes();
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
      startupError = t('app.error.databaseOpenFailed');
    } finally {
      booting = false;
    }
  }

  let destroyed = false;
  let backListenerHandle: { remove: () => Promise<void> } | null = null;

  onMount(() => {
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

    void hydrateDiagnostics();
    void loadLocalData();
    return () => {
      mounted = false;
      releaseCheckRevision += 1;
    };
  });

  onDestroy(() => {
    destroyed = true;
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
          startupError = t('app.error.notesRestoreFailed');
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
      startupError = t('app.error.databaseResetFailed');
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

  async function canCheckForAndroidRelease(): Promise<boolean> {
    if (Capacitor.getPlatform() !== 'android') return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const status = await Network.getStatus().catch(() => null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    return status?.connected === true;
  }

  async function checkForRelease(
    preferencesPromise: Promise<Map<string, string>>,
    checkRevision: number,
  ): Promise<void> {
    if (!(await canCheckForAndroidRelease())) return;
    if (!mounted || checkRevision !== releaseCheckRevision) return;
    const [latest, savedPreferences] = await Promise.all([
      fetchLatestGithubRelease(__APP_VERSION__),
      preferencesPromise.catch(() => null),
    ]);
    if (!mounted || checkRevision !== releaseCheckRevision) return;
    if (!latest) {
      releaseBanner = null;
      releaseBannerManual = false;
      return;
    }
    if (!(await canCheckForAndroidRelease())) return;
    if (!mounted || checkRevision !== releaseCheckRevision) return;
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

  async function checkForReleaseManual(): Promise<ReleaseBanner | null> {
    const checkRevision = ++releaseCheckRevision;
    if (!(await canCheckForAndroidRelease())) return null;
    if (!mounted || checkRevision !== releaseCheckRevision) return null;
    dismissedReleaseVersion = null;
    const latest = await fetchLatestGithubRelease(__APP_VERSION__);
    if (!mounted || checkRevision !== releaseCheckRevision) return null;
    if (!(await canCheckForAndroidRelease())) return null;
    if (!mounted || checkRevision !== releaseCheckRevision) return null;
    releaseBannerManual = Boolean(latest);
    releaseBanner = latest;
    return latest;
  }

  function dismissReleaseBanner(): void {
    if (!releaseBanner) return;
    const version = releaseBanner.version;
    releaseCheckRevision += 1;
    dismissedReleaseVersion = version;
    releaseBanner = null;
    releaseBannerManual = false;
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

  $effect(() => {
    document.documentElement.dataset.theme = uiTheme;
    document.documentElement.dataset.mode = uiMode;
    syncDocumentLang(getResolvedLocale());
    syncShellAppearanceChrome(uiTheme, uiMode, { readerActive: readerOpen });
  });
</script>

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
    {@const bannerTitle = normalizeReleaseTitle(releaseBanner.version, releaseBanner.title)}
    <div class="release-banner" inert={stageOverlayActive} transition:fade>
      <div class="mx-auto w-full max-w-4xl px-4 pb-2 pt-[max(1rem,env(safe-area-inset-top))]">
        <div
          class="flex flex-col gap-3 rounded-2xl preset-filled-surface-50-950 px-4 py-3 shadow-2xl sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="min-w-0">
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
          </div>
          <div class="flex flex-wrap items-center gap-2">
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

  <div class="app-stage">
    {#if booting}
      <main class="grid min-h-full place-items-center" aria-label={t('app.openingAriaLabel')}>
        <div class="grid justify-items-center gap-4">
          <TurnleafLogo size={104} />
          <p class="text-sm tracking-wide text-surface-700-300">{t('app.openingLibrary')}</p>
        </div>
      </main>
    {:else if server && apiKey}
      <Library
        {server}
        {apiKey}
        theme={uiTheme}
        mode={uiMode}
        onThemeChange={(value) => (uiTheme = value)}
        onModeChange={(value) => (uiMode = value)}
        onApiKeyChange={(value) => (apiKey = value)}
        onServerChange={(updatedServer, nextKey) => {
          server = updatedServer;
          apiKey = nextKey;
        }}
        onReaderOpenChange={(open) => (readerOpen = open)}
        onServerDeleted={() => {
          readerOpen = false;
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
          <h1 class="break-words font-serif text-xl">{t('app.startupErrorTitle')}</h1>
          <p class="break-words" role="alert">{startupError}</p>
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
                onclick={() => (startupError = '')}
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
