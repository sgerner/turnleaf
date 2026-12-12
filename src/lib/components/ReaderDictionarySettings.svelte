<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { InstalledDictionary } from '../dictionary/dictionary-format';
  import {
    DictionaryImportError,
    downloadDictionary,
    importDictionaryFile,
    type DictionaryImportErrorReason,
    type DictionaryImportProgress,
  } from '../dictionary/dictionary-import';
  import {
    defaultDictionarySettings,
    getDictionaryStore,
    loadDictionarySettings,
    saveDictionarySettings,
    type DictionarySettings,
  } from '../dictionary/dictionary-service';
  import type { DictionaryStore } from '../dictionary/dictionary-store';
  import {
    ONLINE_DICTIONARY_ATTRIBUTION,
    ONLINE_DICTIONARY_HOST,
    ONLINE_DICTIONARY_LICENSE,
  } from '../dictionary/online-dictionary';
  import { getResolvedLocale, t, type MessageKey } from '../i18n/index.svelte';

  let settings = $state<DictionarySettings>({ ...defaultDictionarySettings });
  let manifestDraft = $state('');
  let store: DictionaryStore | null = null;
  let storeAvailable = $state(true);
  let installed = $state<InstalledDictionary | null>(null);
  let busy = $state(false);
  let progress = $state<DictionaryImportProgress | null>(null);
  let message = $state('');
  let errorMessage = $state('');
  let fileInput = $state<HTMLInputElement | null>(null);
  let controller: AbortController | null = null;
  let destroyed = false;

  const ERROR_KEYS: Record<DictionaryImportErrorReason, MessageKey> = {
    'invalid-manifest': 'dictionary.settings.errorManifest',
    'invalid-file': 'dictionary.settings.errorFile',
    checksum: 'dictionary.settings.errorChecksum',
    'too-large': 'dictionary.settings.errorTooLarge',
    network: 'dictionary.settings.errorNetwork',
    unsupported: 'dictionary.settings.errorUnsupported',
  };

  function formatCount(value: number): string {
    try {
      return new Intl.NumberFormat(getResolvedLocale()).format(value);
    } catch {
      return String(value);
    }
  }

  function formatMegabytes(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const progressLabel = $derived(
    progress === null
      ? ''
      : progress.phase === 'download'
        ? t('dictionary.settings.downloading', { size: formatMegabytes(progress.done) })
        : t('dictionary.settings.importing', { count: formatCount(progress.done) }),
  );

  onMount(() => {
    void (async () => {
      const [loaded, resolvedStore] = await Promise.all([
        loadDictionarySettings(),
        getDictionaryStore(),
      ]);
      if (destroyed) return;
      settings = loaded;
      manifestDraft = loaded.manifestUrl;
      store = resolvedStore;
      storeAvailable = resolvedStore !== null;
      installed = resolvedStore ? await resolvedStore.info().catch(() => null) : null;
    })();
  });

  onDestroy(() => {
    destroyed = true;
    controller?.abort();
  });

  async function update(patch: Partial<DictionarySettings>): Promise<void> {
    settings = { ...settings, ...patch };
    await saveDictionarySettings(settings).catch(() => undefined);
  }

  async function runImport(
    task: (store: DictionaryStore, signal: AbortSignal) => Promise<InstalledDictionary>,
  ): Promise<void> {
    if (!store || busy) return;
    busy = true;
    message = '';
    errorMessage = '';
    progress = null;
    controller = new AbortController();
    const signal = controller.signal;
    try {
      installed = await task(store, signal);
      if (destroyed) return;
      message = t('dictionary.settings.installedMessage', {
        count: formatCount(installed.entries),
      });
    } catch (error) {
      if (destroyed || signal.aborted) return;
      installed = await store.info().catch(() => null);
      errorMessage = t(
        error instanceof DictionaryImportError
          ? ERROR_KEYS[error.reason]
          : 'dictionary.settings.errorNetwork',
      );
    } finally {
      if (!destroyed) {
        busy = false;
        progress = null;
      }
    }
  }

  async function download(): Promise<void> {
    const manifestUrl = manifestDraft.trim();
    if (!manifestUrl) return;
    await update({ manifestUrl });
    await runImport((target, signal) =>
      downloadDictionary(manifestUrl, target, {
        signal,
        onProgress: (next) => {
          if (!destroyed) progress = next;
        },
      }),
    );
  }

  async function importFile(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    await runImport((target, signal) =>
      importDictionaryFile(file, target, {
        signal,
        onProgress: (next) => {
          if (!destroyed) progress = next;
        },
      }),
    );
  }

  async function remove(): Promise<void> {
    if (!store || busy) return;
    busy = true;
    message = '';
    errorMessage = '';
    try {
      await store.remove();
      installed = null;
      message = t('dictionary.settings.removedMessage');
    } catch {
      installed = await store.info().catch(() => null);
    } finally {
      busy = false;
    }
  }
</script>

<section
  class="reader-dictionary-settings mt-6 grid min-w-0 gap-3"
  aria-labelledby="reader-dictionary-settings-title"
>
  <h3 id="reader-dictionary-settings-title" class="font-serif text-lg">
    {t('dictionary.settings.title')}
  </h3>
  <label class="flex min-h-12 items-center gap-3">
    <input
      class="checkbox shrink-0"
      type="checkbox"
      checked={settings.onlineLookup}
      onchange={(event) => void update({ onlineLookup: event.currentTarget.checked })}
    />
    {t('dictionary.settings.onlineLookup')}
  </label>
  <p class="text-xs text-surface-700-300">
    {t('dictionary.settings.onlineNote', { host: ONLINE_DICTIONARY_HOST })}
    {t('dictionary.settings.attribution', {
      attribution: ONLINE_DICTIONARY_ATTRIBUTION,
      license: ONLINE_DICTIONARY_LICENSE,
    })}
  </p>

  <h4 class="text-sm font-semibold">{t('dictionary.settings.offlineHeading')}</h4>
  {#if !storeAvailable}
    <p class="text-sm">{t('dictionary.settings.unavailable')}</p>
  {:else}
    <p class="text-sm" data-dictionary-status>
      {#if installed}
        {t('dictionary.settings.installed', {
          name: installed.name,
          count: formatCount(installed.entries),
        })}
      {:else}
        {t('dictionary.settings.notInstalled')}
      {/if}
    </p>
    {#if installed}
      <p class="text-xs text-surface-700-300 [overflow-wrap:anywhere]">
        {t('dictionary.settings.attribution', {
          attribution: installed.attribution,
          license: installed.license,
        })}
      </p>
    {/if}
    <label class="label">
      <span class="label-text text-sm">{t('dictionary.settings.manifestUrl')}</span>
      <input
        class="input"
        type="url"
        inputmode="url"
        autocomplete="off"
        spellcheck="false"
        placeholder="https://…/manifest.json"
        bind:value={manifestDraft}
        disabled={busy}
      />
    </label>
    <div class="flex flex-wrap gap-2">
      <button
        class="btn preset-tonal-surface active-mode min-h-11 min-w-11"
        type="button"
        disabled={busy || !manifestDraft.trim()}
        onclick={() => void download()}
      >
        {t('dictionary.settings.download')}
      </button>
      <button
        class="btn preset-tonal-surface preset-outlined-surface-300-700 min-h-11 min-w-11"
        type="button"
        disabled={busy}
        onclick={() => fileInput?.click()}
      >
        {t('dictionary.settings.importFile')}
      </button>
      {#if installed}
        <button
          class="btn preset-tonal-error min-h-11 min-w-11"
          type="button"
          disabled={busy}
          onclick={() => void remove()}
        >
          {t('dictionary.settings.remove')}
        </button>
      {/if}
      <input
        bind:this={fileInput}
        class="sr-only"
        type="file"
        tabindex="-1"
        aria-hidden="true"
        accept=".gz,.jsonl,.json,application/gzip,application/x-ndjson"
        onchange={(event) => void importFile(event)}
      />
    </div>
    {#if progressLabel}
      <p class="text-sm" role="status">{progressLabel}</p>
    {/if}
    {#if message}
      <p class="text-sm" role="status">{message}</p>
    {/if}
    {#if errorMessage}
      <p class="text-sm text-error-700-300" role="alert">{errorMessage}</p>
    {/if}
  {/if}
</section>
