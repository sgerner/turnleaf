<script lang="ts">
  import { Capacitor } from '@capacitor/core';
  import type { ConnectionStatus } from '@capacitor/network';
  import { onMount, untrack } from 'svelte';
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
  import {
    getBooks,
    getPreferences,
    getServer,
    resetLocalDatabase,
    setPreference,
    type BookRecord,
    type ServerConfig,
  } from './lib/database/database';
  import {
    getResolvedLocale,
    initLocale,
    LOCALE_PREFERENCE_KEY,
    syncDocumentLang,
    t,
  } from './lib/i18n/index.svelte';
  import { getApiKey, prepare as prepareCredentials } from './lib/native/credentials';
  import {
    createStartupNetworkHandoff,
    type StartupNetworkHandoff,
  } from './lib/kavita/reachability';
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
    books: BookRecord[];
    preferences: ReadonlyMap<string, string>;
    networkStatus: ConnectionStatus | null;
    networkHandoff: StartupNetworkHandoff;
  };

  let server = $state<ServerConfig | null>(null);
  let booting = $state(Capacitor.isNativePlatform());
  let startupError = $state('');
  let repairing = $state(false);
  let changingServerAddress = $state(false);
  let apiKey = $state<string | null>(null);
  let uiTheme = $state<SkeletonTheme>(untrack(() => initialTheme ?? bootAppearance.theme));
  let uiMode = $state<UiMode>(untrack(() => initialMode ?? bootAppearance.mode));
  let readerOpen = $state(false);
  let releaseBanner = $state<ReleaseBanner | null>(null);
  let stageOverlayActive = $state(false);
  let startupLibrary = $state.raw<StartupLibraryHydration | null>(null);
  let activeNetworkHandoff: StartupNetworkHandoff | null = null;
  let destroyed = false;
  let loadGeneration = 0;
  let dismissedReleaseVersion: string | null = null;

  function disposeActiveNetworkHandoff(): void {
    activeNetworkHandoff?.dispose();
    activeNetworkHandoff = null;
  }

  async function loadLocalData(): Promise<void> {
    const generation = ++loadGeneration;
    disposeActiveNetworkHandoff();
    booting = true;
    startupError = '';
    server = null;
    apiKey = null;
    readerOpen = false;
    startupLibrary = null;

    const credentialsReady = prepareCredentials();
    void credentialsReady.catch(() => {});
    const networkHandoff = createStartupNetworkHandoff();
    activeNetworkHandoff = networkHandoff;
    const initialStatusPromise = networkHandoff.readInitialStatus();
    let handedOffToLibrary = false;

    const preferencesPromise = getPreferences(startupPreferenceKeys);
    void preferencesPromise.catch(() => {});
    void checkForRelease(preferencesPromise, initialStatusPromise, generation);

    try {
      const [saved, preferences] = await Promise.all([getServer(), preferencesPromise]);
      if (destroyed || generation !== loadGeneration) return;

      const savedDismissedRelease = preferences.get(dismissedReleasePreferenceKey);
      if (savedDismissedRelease && !dismissedReleaseVersion) {
        dismissedReleaseVersion = savedDismissedRelease;
      }
      initLocale(preferences.get(LOCALE_PREFERENCE_KEY));
      const savedTheme = preferences.get(themePreferenceKey);
      const savedMode = preferences.get(modePreferenceKey);
      const requestedTheme = savedTheme && isSkeletonTheme(savedTheme) ? savedTheme : DEFAULT_THEME;
      const resolvedMode = normalizeUiMode(savedMode);

      let credentialFailed = false;
      const [themeLoaded, loadedKey, savedBooks, networkStatus] = await Promise.all([
        loadTheme(requestedTheme).catch(() => false),
        saved
          ? credentialsReady
              .then(() => getApiKey(saved.credentialRef))
              .catch(() => {
                credentialFailed = true;
                return null;
              })
          : Promise.resolve(null),
        saved ? getBooks(saved.id, { includeDescription: false }) : Promise.resolve([]),
        saved ? initialStatusPromise : Promise.resolve(null),
      ]);
      if (destroyed || generation !== loadGeneration) return;

      const resolvedTheme: SkeletonTheme = themeLoaded ? requestedTheme : DEFAULT_THEME;
      uiTheme = resolvedTheme;
      uiMode = resolvedMode;
      if (savedTheme !== undefined || savedMode !== undefined) {
        writeBootThemeCache(resolvedTheme, resolvedMode);
      }

      if (saved) {
        server = saved;
        apiKey = loadedKey;
        if (credentialFailed) {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/credentials',
            detail: 'credential-read-failed',
          });
          startupError = t('app.error.credentialReadFailed');
        } else if (loadedKey && !changingServerAddress) {
          handedOffToLibrary = true;
          startupLibrary = {
            serverId: saved.id,
            books: savedBooks,
            preferences,
            networkStatus,
            networkHandoff,
          };
        }
      }
    } catch {
      if (destroyed || generation !== loadGeneration) return;
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'database-open-failed',
      });
      startupError = t('app.error.databaseOpenFailed');
    } finally {
      if (!handedOffToLibrary || destroyed || generation !== loadGeneration) {
        networkHandoff.dispose();
        if (activeNetworkHandoff === networkHandoff) {
          activeNetworkHandoff = null;
        }
      }
      if (!destroyed && generation === loadGeneration) {
        booting = false;
      }
    }
  }

  onMount(() => {
    destroyed = false;
    void hydrateDiagnostics();
    void loadLocalData();
    return () => {
      destroyed = true;
      disposeActiveNetworkHandoff();
    };
  });

  async function repairLocalData(): Promise<void> {
    repairing = true;
    try {
      await resetLocalDatabase();
      dismissedReleaseVersion = null;
      releaseBanner = null;
      await clearDiagnostics();
      await loadLocalData();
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

  async function checkForRelease(
    preferencesPromise: Promise<ReadonlyMap<string, string>>,
    statusPromise: Promise<ConnectionStatus | null>,
    generation: number,
  ): Promise<void> {
    if (Capacitor.getPlatform() !== 'android') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const status = await statusPromise;
    if (
      destroyed ||
      generation !== loadGeneration ||
      status?.connected !== true ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return;
    }
    const [latest, savedPreferences] = await Promise.all([
      fetchLatestGithubRelease(__APP_VERSION__),
      preferencesPromise.catch(() => null),
    ]);
    if (destroyed || generation !== loadGeneration || !latest) return;
    const savedDismissed = savedPreferences?.get(dismissedReleasePreferenceKey) ?? null;
    if (savedDismissed && !dismissedReleaseVersion) {
      dismissedReleaseVersion = savedDismissed;
    }
    if (isReleaseDismissed(latest.version, dismissedReleaseVersion ?? savedDismissed)) {
      return;
    }
    releaseBanner = latest;
  }

  function dismissReleaseBanner(): void {
    if (!releaseBanner) return;
    const version = releaseBanner.version;
    dismissedReleaseVersion = version;
    releaseBanner = null;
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
            <p class="text-sm text-surface-700-300">{t('app.updateFoundAtStartup')}</p>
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
    {:else if server && apiKey && !changingServerAddress}
      {@const preloaded = startupLibrary?.serverId === server.id ? startupLibrary : undefined}
      <Library
        {server}
        {apiKey}
        theme={uiTheme}
        mode={uiMode}
        initialBooks={preloaded?.books}
        initialPreferences={preloaded?.preferences}
        initialNetworkStatus={preloaded?.networkStatus}
        initialNetworkHandoff={preloaded?.networkHandoff}
        onThemeChange={(value) => (uiTheme = value)}
        onModeChange={(value) => (uiMode = value)}
        onApiKeyChange={(value) => (apiKey = value)}
        onReaderOpenChange={(open) => (readerOpen = open)}
        onChangeServerAddress={() => {
          readerOpen = false;
          disposeActiveNetworkHandoff();
          startupLibrary = null;
          changingServerAddress = true;
        }}
        onServerDeleted={() => {
          readerOpen = false;
          disposeActiveNetworkHandoff();
          startupLibrary = null;
          server = null;
          apiKey = null;
        }}
        onOverlayActiveChange={(active) => (stageOverlayActive = active)}
      />
    {:else if startupError}
      <main class="px-4 pb-6 pt-[max(1.5rem,env(safe-area-inset-top))]">
        <div class="alert preset-tonal-error mx-auto flex max-w-lg flex-col gap-3">
          <h1 class="break-words font-serif text-xl">{t('app.startupErrorTitle')}</h1>
          <p class="break-words" role="alert">{startupError}</p>
          <div class="flex flex-wrap gap-2">
            <button
              class="btn btn-sm btn-multiline min-h-11 preset-filled-error-500 !text-sm"
              type="button"
              onclick={() => void loadLocalData()}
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
            {:else}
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
        editAddress={changingServerAddress}
        onCancel={changingServerAddress ? () => (changingServerAddress = false) : undefined}
        onConnected={(connected, key) => {
          disposeActiveNetworkHandoff();
          startupLibrary = null;
          apiKey = key;
          server = connected;
          changingServerAddress = false;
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
        color-mix(in oklab, var(--color-primary-300-700) 42%, var(--color-surface-50-950) 58%),
        transparent 44%
      ),
      radial-gradient(
        circle at 82% 18%,
        color-mix(in oklab, var(--color-secondary-300-700) 34%, var(--color-surface-50-950) 66%),
        transparent 42%
      ),
      radial-gradient(
        circle at 52% 80%,
        color-mix(in oklab, var(--color-tertiary-300-700) 38%, var(--color-surface-50-950) 62%),
        transparent 46%
      ),
      linear-gradient(
        180deg,
        color-mix(in oklab, var(--color-surface-100-900) 30%, transparent),
        transparent 30%,
        transparent 70%,
        color-mix(in oklab, var(--color-surface-50-950) 20%, transparent)
      );
  }

  :global([data-mode='dark']) .app-shell {
    background:
      radial-gradient(
        circle at 18% 16%,
        color-mix(in oklab, var(--color-primary-300-700) 74%, var(--color-surface-950) 26%),
        transparent 38%
      ),
      radial-gradient(
        circle at 82% 18%,
        color-mix(in oklab, var(--color-secondary-300-700) 64%, var(--color-surface-950) 36%),
        transparent 36%
      ),
      radial-gradient(
        circle at 52% 80%,
        color-mix(in oklab, var(--color-tertiary-300-700) 70%, var(--color-surface-950) 30%),
        transparent 40%
      ),
      linear-gradient(
        180deg,
        color-mix(in oklab, var(--color-surface-50-950) 72%, transparent),
        transparent 28%,
        transparent 66%,
        color-mix(in oklab, var(--color-surface-50-950) 46%, transparent)
      );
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
    opacity: 0.66;
  }

  .orb-primary {
    width: clamp(14rem, 28vw, 26rem);
    height: clamp(14rem, 28vw, 26rem);
    left: 8vw;
    top: 12vh;
    background: radial-gradient(
      circle at 32% 30%,
      color-mix(in oklab, var(--color-primary-300-700) 58%, var(--color-surface-50-950) 42%),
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
      color-mix(in oklab, var(--color-secondary-300-700) 46%, var(--color-surface-50-950) 54%),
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
      color-mix(in oklab, var(--color-tertiary-300-700) 52%, var(--color-surface-50-950) 48%),
      transparent 68%
    );
  }

  .vignette {
    position: absolute;
    inset: 0;
    background: radial-gradient(
      circle at center,
      transparent 42%,
      color-mix(in oklab, var(--color-surface-50-950) 48%, transparent) 100%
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
    opacity: 0.84;
  }

  :global([data-mode='dark']) .orb-primary {
    background: radial-gradient(
      circle at 32% 30%,
      color-mix(in oklab, var(--color-primary-300-700) 82%, var(--color-surface-950) 18%),
      transparent 62%
    );
  }

  :global([data-mode='dark']) .orb-secondary {
    background: radial-gradient(
      circle at 38% 34%,
      color-mix(in oklab, var(--color-secondary-300-700) 74%, var(--color-surface-950) 26%),
      transparent 60%
    );
  }

  :global([data-mode='dark']) .orb-tertiary {
    background: radial-gradient(
      circle at 36% 34%,
      color-mix(in oklab, var(--color-tertiary-300-700) 78%, var(--color-surface-950) 22%),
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
