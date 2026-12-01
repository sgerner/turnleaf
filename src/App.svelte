<script lang="ts">
  import { Capacitor } from '@capacitor/core';
  import { Network, type ConnectionStatus } from '@capacitor/network';
  import { onMount, tick, untrack } from 'svelte';
  import { fade } from 'svelte/transition';
  import Onboarding from './lib/components/Onboarding.svelte';
  import Library from './lib/components/Library.svelte';
  import DiagnosticsPanel from './lib/components/DiagnosticsPanel.svelte';
  import TurnleafLogo from './lib/components/TurnleafLogo.svelte';
  import { clearDiagnostics, hydrateDiagnostics, recordDiagnostic } from './lib/diagnostics/log';
  import { fetchLatestGithubRelease, type ReleaseBanner } from './lib/github/releases';
  import {
    getBooks,
    getPreferences,
    getServer,
    resetLocalDatabase,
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
  import { hasActiveTransport } from './lib/kavita/reachability';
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
  const startupPreferenceKeys = [
    themePreferenceKey,
    modePreferenceKey,
    LOCALE_PREFERENCE_KEY,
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
  let destroyed = false;
  let loadGeneration = 0;

  async function loadLocalData(): Promise<void> {
    const generation = ++loadGeneration;
    booting = true;
    startupError = '';
    server = null;
    apiKey = null;
    readerOpen = false;
    startupLibrary = null;

    const credentialsReady = prepareCredentials();
    void credentialsReady.catch(() => {});
    let latestNetworkStatus: ConnectionStatus | null | undefined;
    let startupNetworkEventSeq = 0;
    let pendingNetworkConfirm: Promise<void> | null = null;
    const startupNetworkListener = Promise.resolve(
      Network.addListener('networkStatusChange', (nextStatus) => {
        const seq = ++startupNetworkEventSeq;
        if (
          !Capacitor.isNativePlatform() ||
          nextStatus.connectionType === 'none' ||
          hasActiveTransport(nextStatus, { native: true, browserOnline: true })
        ) {
          latestNetworkStatus = nextStatus;
          pendingNetworkConfirm = null;
          return;
        }
        pendingNetworkConfirm = Network.getStatus()
          .then((status) => {
            if (seq === startupNetworkEventSeq) {
              latestNetworkStatus = status;
            }
          })
          .catch(() => {
            if (seq === startupNetworkEventSeq) {
              latestNetworkStatus = null;
            }
          });
      }),
    ).catch(() => null);
    const networkStatusPromise = Network.getStatus().catch(() => null);

    try {
      const [saved, preferences] = await Promise.all([
        getServer(),
        getPreferences(startupPreferenceKeys),
      ]);
      if (destroyed || generation !== loadGeneration) return;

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
        saved ? networkStatusPromise : Promise.resolve(null),
      ]);
      if (saved && pendingNetworkConfirm) {
        await pendingNetworkConfirm;
      }
      if (destroyed || generation !== loadGeneration) return;

      const resolvedTheme: SkeletonTheme = themeLoaded ? requestedTheme : DEFAULT_THEME;
      uiTheme = resolvedTheme;
      uiMode = resolvedMode;
      if (savedTheme !== undefined || savedMode !== undefined) {
        writeBootThemeCache(resolvedTheme, resolvedMode);
      }

      if (saved) {
        const effectiveNetworkStatus =
          latestNetworkStatus === undefined ? networkStatus : latestNetworkStatus;
        server = saved;
        apiKey = loadedKey;
        startupLibrary = {
          serverId: saved.id,
          books: savedBooks,
          preferences,
          networkStatus: effectiveNetworkStatus,
        };
        if (credentialFailed) {
          recordDiagnostic({
            category: 'startup',
            endpoint: 'local/credentials',
            detail: 'credential-read-failed',
          });
          startupError = t('app.error.credentialReadFailed');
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
      void startupNetworkListener.then((handle) => handle?.remove()).catch(() => {});
      if (!destroyed && generation === loadGeneration) {
        booting = false;
      }
    }

    if (!destroyed && generation === loadGeneration && !releaseBanner) {
      void tick().then(() => {
        if (!destroyed && generation === loadGeneration && !releaseBanner) {
          void checkForRelease();
        }
      });
    }
  }

  onMount(() => {
    void hydrateDiagnostics();
    void loadLocalData();
    return () => {
      destroyed = true;
    };
  });

  async function repairLocalData(): Promise<void> {
    repairing = true;
    try {
      await resetLocalDatabase();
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

  async function checkForRelease(): Promise<void> {
    const latest = await fetchLatestGithubRelease(__APP_VERSION__);
    if (latest) releaseBanner = latest;
  }

  function displayVersion(version: string): string {
    return version.split('+', 1)[0] ?? version;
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
              Turnleaf {displayVersion(releaseBanner.version)}{releaseBanner.title
                ? ` · ${releaseBanner.title}`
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
              onclick={() => (releaseBanner = null)}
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
        onThemeChange={(value) => (uiTheme = value)}
        onModeChange={(value) => (uiMode = value)}
        onApiKeyChange={(value) => (apiKey = value)}
        onReaderOpenChange={(open) => (readerOpen = open)}
        onChangeServerAddress={() => {
          readerOpen = false;
          startupLibrary = null;
          changingServerAddress = true;
        }}
        onServerDeleted={() => {
          readerOpen = false;
          startupLibrary = null;
          server = null;
          apiKey = null;
        }}
        onOverlayActiveChange={(active) => (stageOverlayActive = active)}
      />
    {:else if startupError}
      <div
        class="alert preset-tonal-error mx-4 mt-6 flex max-w-lg flex-col gap-3 sm:mx-auto"
        role="alert"
      >
        <p class="break-words">{startupError}</p>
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
    {:else}
      <Onboarding
        savedServer={server}
        editAddress={changingServerAddress}
        onCancel={changingServerAddress ? () => (changingServerAddress = false) : undefined}
        onConnected={(connected, key) => {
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
