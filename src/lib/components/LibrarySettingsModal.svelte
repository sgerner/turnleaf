<script lang="ts">
  import { Capacitor } from '@capacitor/core';
  import { onDestroy, onMount, tick } from 'svelte';
  import { fade } from 'svelte/transition';
  import { focusModal } from '../a11y/modal-focus';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import DialogShell from './DialogShell.svelte';
  import { setPreference, type ServerConfig } from '../database/database';
  import type { ReleaseBanner } from '../github/releases';
  import {
    getLocalePreference,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    SUPPORTED_LOCALES,
    t,
  } from '../i18n/index.svelte';
  import type { InvalidConnectionField } from '../kavita/connection';
  import { loadTheme, skeletonThemes, themeSwatches, type SkeletonTheme } from '../themes/themes';

  let {
    server,
    settingsDialog = $bindable<HTMLElement | null>(null),
    serverAddressEditor = $bindable<HTMLElement | null>(null),
    changeServerAddressButton = $bindable<HTMLButtonElement | null>(null),
    deleteServerButton = $bindable<HTMLButtonElement | null>(null),
    nextServerUrl = $bindable(''),
    allowInsecureServerUrl = $bindable(false),
    replacementApiKey = $bindable(''),
    showReplacementKey = $bindable(false),
    downloadActive,
    offline,
    internetOffline,
    cleanupInProgress,
    deletingServer,
    confirmDeleteServer,
    editingServerAddress,
    savingServerAddress,
    replacingApiKey,
    retryingCredentialCleanup,
    transitioningConnection,
    hasPendingCleanup,
    credentialCleanupWarning,
    addressError,
    addressInvalidField,
    addressStatusMessage,
    settingsError,
    downloadedStorageBytes,
    removableDownloadCount,
    pendingTheme,
    pendingMode,
    pendingAutoSync,
    onClose,
    onThemeSelected,
    onModeSelected,
    onAutoSyncSelected,
    onOpenServerAddressEdit,
    onCancelServerAddressEdit,
    onServerUrlPaste,
    onUpdateServerAddress,
    onRetryCredentialCleanup,
    onUpdateApiKey,
    onStartDeleteServer,
    onCancelDeleteServer,
    onDeleteServer,
    onClearCache,
    onRemoveAllDownloads,
    checkInternetAvailable,
    onCheckForUpdates,
  }: {
    server: ServerConfig;
    settingsDialog?: HTMLElement | null;
    serverAddressEditor?: HTMLElement | null;
    changeServerAddressButton?: HTMLButtonElement | null;
    deleteServerButton?: HTMLButtonElement | null;
    nextServerUrl?: string;
    allowInsecureServerUrl?: boolean;
    replacementApiKey?: string;
    showReplacementKey?: boolean;
    downloadActive: boolean;
    offline: boolean;
    internetOffline: boolean;
    cleanupInProgress: boolean;
    deletingServer: boolean;
    confirmDeleteServer: boolean;
    editingServerAddress: boolean;
    savingServerAddress: boolean;
    replacingApiKey: boolean;
    retryingCredentialCleanup: boolean;
    transitioningConnection: boolean;
    hasPendingCleanup: boolean;
    credentialCleanupWarning: string;
    addressError: string;
    addressInvalidField: InvalidConnectionField;
    addressStatusMessage: string;
    settingsError: string;
    downloadedStorageBytes: number;
    removableDownloadCount: number;
    pendingTheme: SkeletonTheme;
    pendingMode: 'light' | 'dark';
    pendingAutoSync: boolean;
    onClose: () => void;
    onThemeSelected: (theme: SkeletonTheme) => void;
    onModeSelected: (mode: 'light' | 'dark') => void;
    onAutoSyncSelected: (autoSync: boolean) => void;
    onOpenServerAddressEdit: () => void;
    onCancelServerAddressEdit: () => void;
    onServerUrlPaste: (event: ClipboardEvent) => void;
    onUpdateServerAddress: (event: SubmitEvent) => Promise<void>;
    onRetryCredentialCleanup: () => Promise<void>;
    onUpdateApiKey: (event: SubmitEvent) => Promise<void>;
    onStartDeleteServer: () => void;
    onCancelDeleteServer: () => void;
    onDeleteServer: () => Promise<void>;
    onClearCache: () => Promise<void>;
    onRemoveAllDownloads: () => Promise<void>;
    checkInternetAvailable: () => Promise<boolean>;
    onCheckForUpdates?: (() => Promise<ReleaseBanner | null>) | undefined;
  } = $props();

  const DISMISSED_RELEASE_PREFERENCE_KEY = 'dismissedReleaseVersion';
  const isAndroid = Capacitor.getPlatform() === 'android';
  const displayAppVersion = __APP_VERSION__.split('+', 1)[0] ?? __APP_VERSION__;

  let appearanceError = $state('');
  let themeSwitchSequence = 0;
  let checkingForUpdates = $state(false);
  let updateCheckStatus = $state('');
  let checkForUpdatesButton = $state<HTMLButtonElement | null>(null);
  let destroyed = false;

  onMount(() => {
    focusModal(() => settingsDialog);
  });

  onDestroy(() => {
    destroyed = true;
    if (settingsDialog) settingsDialog = null;
    if (serverAddressEditor) serverAddressEditor = null;
    if (changeServerAddressButton) changeServerAddressButton = null;
    if (deleteServerButton) deleteServerButton = null;
  });

  function insecureServer(): boolean {
    return server.baseUrl.toLowerCase().startsWith('http://');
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
    onThemeSelected(next);
    await setPreference('uiTheme', next);
  }

  async function updateMode(next: 'light' | 'dark'): Promise<void> {
    onModeSelected(next);
    await setPreference('uiMode', next);
  }

  async function updateLocale(event: Event): Promise<void> {
    const value = (event.currentTarget as HTMLSelectElement).value;
    const next = normalizeLocalePreference(value);
    setLocalePreference(next);
    await setPreference(LOCALE_PREFERENCE_KEY, next);
  }

  async function updateAutoSync(next: boolean): Promise<void> {
    onAutoSyncSelected(next);
    await setPreference('syncFurthest', String(next));
  }

  async function checkForUpdates(): Promise<void> {
    if (!isAndroid || checkingForUpdates || destroyed) return;
    const hadButtonFocus =
      typeof document !== 'undefined' && document.activeElement === checkForUpdatesButton;
    checkingForUpdates = true;
    updateCheckStatus = '';
    if (hadButtonFocus) settingsDialog?.focus();
    try {
      const online = await checkInternetAvailable();
      if (!online) {
        if (!destroyed) updateCheckStatus = t('settings.updatesOffline');
        return;
      }
      await setPreference(DISMISSED_RELEASE_PREFERENCE_KEY, '');
      if (destroyed || internetOffline) return;
      const latest = onCheckForUpdates
        ? await onCheckForUpdates()
        : await (await import('../github/releases')).fetchLatestGithubRelease(__APP_VERSION__);
      if (destroyed || internetOffline) return;
      if (latest) {
        onClose();
        return;
      }
      updateCheckStatus = t('settings.noUpdatesFound', { version: displayAppVersion });
    } catch {
      if (!destroyed) {
        updateCheckStatus = t('settings.noUpdatesFound', { version: displayAppVersion });
      }
    } finally {
      if (!destroyed) {
        checkingForUpdates = false;
        if (hadButtonFocus && !internetOffline) {
          void tick().then(() => {
            if (!destroyed && !internetOffline) {
              checkForUpdatesButton?.focus();
            }
          });
        }
      }
    }
  }
</script>

<DialogShell
  bind:dialogElement={settingsDialog}
  labelledBy="library-settings-title"
  onClose={() => {
    if (editingServerAddress) {
      onCancelServerAddressEdit();
    } else if (confirmDeleteServer) {
      onCancelDeleteServer();
    } else if (
      !savingServerAddress &&
      !replacingApiKey &&
      !deletingServer &&
      !retryingCredentialCleanup
    ) {
      onClose();
    }
  }}
>
  {#snippet header()}
    <div class="flex items-center justify-between gap-3">
      <h2 id="library-settings-title" class="min-w-0 break-words font-serif text-2xl sm:text-3xl">
        {t('settings.title')}
      </h2>
      <button
        class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 p-0"
        type="button"
        onclick={onClose}
        disabled={savingServerAddress ||
          replacingApiKey ||
          deletingServer ||
          retryingCredentialCleanup}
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
        <span class={`switch-track ${pendingAutoSync ? 'switch-checked' : ''}`} aria-hidden="true">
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
    {#if editingServerAddress}
      <form
        bind:this={serverAddressEditor}
        class="mt-3 grid gap-3 rounded-xl preset-tonal-surface p-4"
        novalidate
        onsubmit={onUpdateServerAddress}
      >
        <label class="label">
          <span class="label-text">{t('onboarding.newServerAddressLabel')}</span>
          <input
            id="settings-server-url"
            class="input min-h-11"
            type="url"
            inputmode="url"
            autocomplete="url"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            placeholder="https://books.example.com"
            bind:value={nextServerUrl}
            onpaste={onServerUrlPaste}
            aria-invalid={addressInvalidField === 'address' || undefined}
            aria-describedby={addressError ? 'settings-address-error' : undefined}
            disabled={savingServerAddress}
            required
          />
        </label>
        <p class="text-xs text-surface-700-300">
          {t('settings.changeAddressHelp')}
        </p>
        {#if nextServerUrl.trim().toLowerCase().startsWith('http://')}
          <label
            class="card preset-tonal-warning flex min-h-12 items-start gap-3 p-3 text-sm"
            transition:fade
          >
            <input
              class="checkbox mt-0.5"
              type="checkbox"
              bind:checked={allowInsecureServerUrl}
              disabled={savingServerAddress}
            />
            <span>{t('onboarding.allowHttp')}</span>
          </label>
        {/if}
        <div
          id="settings-address-error"
          role="alert"
          class="break-words"
          class:alert={addressError}
          class:preset-tonal-error={addressError}
        >
          {addressError}
        </div>
        <div class="flex flex-wrap gap-2">
          <button
            class="btn btn-multiline preset-filled-primary-700-300 min-h-11"
            type="submit"
            disabled={savingServerAddress || replacingApiKey || transitioningConnection || offline}
          >
            {savingServerAddress ? t('settings.testing') : t('settings.saveAddress')}
          </button>
          <button
            class="btn btn-multiline preset-tonal-surface min-h-11"
            type="button"
            onclick={onCancelServerAddressEdit}
            disabled={savingServerAddress || replacingApiKey || transitioningConnection}
          >
            {t('common.cancel')}
          </button>
        </div>
      </form>
    {:else}
      <button
        bind:this={changeServerAddressButton}
        class="btn btn-multiline min-h-11 preset-tonal-surface mt-3"
        type="button"
        disabled={downloadActive ||
          cleanupInProgress ||
          retryingCredentialCleanup ||
          savingServerAddress ||
          replacingApiKey ||
          transitioningConnection ||
          deletingServer}
        onclick={onOpenServerAddressEdit}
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
          onclick={() => void onRetryCredentialCleanup()}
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

    <form class="mt-4 grid gap-3" novalidate onsubmit={onUpdateApiKey}>
      <div class="label">
        <label for="replacement-api-key" class="label-text">{t('settings.replaceApiKey')}</label>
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
            aria-invalid={Boolean(settingsError) || addressInvalidField === 'key' || undefined}
            aria-describedby={settingsError
              ? 'settings-key-error'
              : addressInvalidField === 'key' && addressError
                ? 'settings-address-error'
                : undefined}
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
        onclick={onStartDeleteServer}
        disabled={downloadActive ||
          cleanupInProgress ||
          deletingServer ||
          savingServerAddress ||
          retryingCredentialCleanup}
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
        onclick={() => void onClearCache()}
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
        onclick={() => void onRemoveAllDownloads()}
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
          onclick={() => void onDeleteServer()}
          disabled={downloadActive || cleanupInProgress || deletingServer}
        >
          {deletingServer ? t('settings.deleting') : t('settings.deleteNow')}
        </button>
        <button
          class="btn btn-multiline min-h-11 preset-tonal-surface"
          type="button"
          onclick={onCancelDeleteServer}
          disabled={deletingServer}
        >
          {t('common.cancel')}
        </button>
      </div>
    </div>
  {/if}
</DialogShell>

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
</style>
