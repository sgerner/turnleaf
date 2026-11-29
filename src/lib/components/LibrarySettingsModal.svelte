<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { fade } from 'svelte/transition';
  import { focusModal } from '../a11y/modal-focus';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import DialogShell from './DialogShell.svelte';
  import {
    removeServer,
    saveServer,
    setPreference,
    type BookRecord,
    type ServerConfig,
  } from '../database/database';
  import { clearDiagnostics } from '../diagnostics/log';
  import {
    getLocalePreference,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    SUPPORTED_LOCALES,
    t,
  } from '../i18n/index.svelte';
  import { KavitaClient } from '../kavita/client';
  import { removeApiKey, saveApiKey } from '../native/credentials';
  import { loadTheme, skeletonThemes, themeSwatches, type SkeletonTheme } from '../themes/themes';

  let {
    server,
    books,
    downloadingBookId,
    cleanupInProgress,
    pendingTheme,
    pendingMode,
    pendingAutoSync,
    credentialCleanupComplete,
    onClose,
    onThemeSelected,
    onModeSelected,
    onAutoSyncSelected,
    onChangeServerAddress,
    onApiKeySaved,
    onClearCache,
    onRemoveAllDownloads,
    onDeleteServerResources,
    onCredentialCleanedUp,
    onServerRemoved,
  }: {
    server: ServerConfig;
    books: BookRecord[];
    downloadingBookId: string | null;
    cleanupInProgress: boolean;
    pendingTheme: SkeletonTheme;
    pendingMode: 'light' | 'dark';
    pendingAutoSync: boolean;
    credentialCleanupComplete: boolean;
    onClose: () => void;
    onThemeSelected: (theme: SkeletonTheme) => void;
    onModeSelected: (mode: 'light' | 'dark') => void;
    onAutoSyncSelected: (autoSync: boolean) => void;
    onChangeServerAddress: () => void;
    onApiKeySaved: (nextKey: string) => Promise<void>;
    onClearCache: () => Promise<void>;
    onRemoveAllDownloads: () => Promise<void>;
    onDeleteServerResources: () => Promise<void>;
    onCredentialCleanedUp: () => void;
    onServerRemoved: () => void;
  } = $props();

  let settingsDialog = $state<HTMLElement | null>(null);
  let replacementApiKey = $state('');
  let showReplacementKey = $state(false);
  let appearanceError = $state('');
  let settingsError = $state('');
  let themeSwitchSequence = 0;
  let replacingApiKey = $state(false);
  let deletingServer = $state(false);
  let confirmDeleteServer = $state(false);
  let destroyed = false;

  onMount(() => {
    focusModal(() => settingsDialog);
  });

  onDestroy(() => {
    destroyed = true;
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
      replacementApiKey = '';
      await onApiKeySaved(nextKey);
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
    let credentialsRemoved = credentialCleanupComplete;
    try {
      await onDeleteServerResources();
      if (!credentialsRemoved) {
        await removeApiKey(server.credentialRef);
        credentialsRemoved = true;
        onCredentialCleanedUp();
      }
      await removeServer(server.id);
      await clearDiagnostics();
      onServerRemoved();
    } catch (cause) {
      settingsError = credentialsRemoved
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

<DialogShell bind:dialogElement={settingsDialog} labelledBy="library-settings-title" {onClose}>
  {#snippet header()}
    <div class="flex items-center justify-between gap-3">
      <h2 id="library-settings-title" class="min-w-0 break-words font-serif text-2xl sm:text-3xl">
        {t('settings.title')}
      </h2>
      <button
        class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 p-0"
        type="button"
        onclick={onClose}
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
        disabled={Boolean(downloadingBookId) || !books.some((book) => book.downloadPath)}
        onclick={() => void onRemoveAllDownloads()}
      >
        {t('settings.removeAllDownloads')}
      </button>
    </div>
    <dl class="mt-4 text-sm">
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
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
      <div class="mt-4 flex flex-wrap gap-2">
        <button
          class="btn btn-multiline min-h-11 preset-outlined-error-500"
          type="button"
          onclick={() => void deleteServer()}
          disabled={deletingServer}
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
