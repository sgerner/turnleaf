<script lang="ts">
  import { untrack } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import * as database from '../database/database';
  import { saveServer, type ServerConfig } from '../database/database';
  import { KavitaClient, KavitaError } from '../kavita/client';
  import { normalizeServerUrl, ServerUrlError } from '../kavita/url';
  import { removeApiKey, saveApiKey } from '../native/credentials';
  import { getDiagnosticCount, recordDiagnostic, subscribeDiagnostics } from '../diagnostics/log';
  import {
    getLocalePreference,
    hasMessageDescriptor,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    SUPPORTED_LOCALES,
    t,
    translateDescriptor,
    type MessageKey,
  } from '../i18n/index.svelte';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import TurnleafLogo from './TurnleafLogo.svelte';

  class OnboardingMessageError extends Error {
    readonly key: MessageKey;

    constructor(key: MessageKey, options?: ErrorOptions) {
      super(key, options);
      this.name = 'OnboardingMessageError';
      this.key = key;
    }
  }

  class CredentialSaveError extends Error {
    constructor(cause: unknown) {
      super('Credential save failed', { cause });
      this.name = 'CredentialSaveError';
    }
  }

  let {
    savedServer = null,
    editAddress = false,
    onCancel,
    onConnected,
  }: {
    savedServer?: ServerConfig | null;
    editAddress?: boolean;
    onCancel?: (() => void) | undefined;
    onConnected: (server: ServerConfig, key: string) => void;
  } = $props();

  let serverUrl = $state(untrack(() => (editAddress ? (savedServer?.baseUrl ?? '') : '')));
  let changeServerAddress = $state(untrack(() => editAddress));
  let customDisplayName = $state<string | null>(null);
  let displayName = $derived(customDisplayName ?? t('onboarding.defaultLibraryName'));
  let apiKey = $state('');
  let allowHttp = $state(false);
  let busy = $state(false);
  let errorCause = $state<unknown>(null);
  let error = $derived(errorCause ? formatOnboardingError(errorCause) : '');
  let invalidField = $state<'address' | 'key' | null>(null);
  let showKey = $state(false);
  let diagnosticCount = $state(getDiagnosticCount());
  let diagnosticsShown = $state(getDiagnosticCount() > 0);

  function formatOnboardingError(cause: unknown): string {
    if (cause instanceof OnboardingMessageError) {
      return t(cause.key);
    }
    if (cause instanceof CredentialSaveError) {
      return t('onboarding.error.credentialSaveFailed');
    }
    if (hasMessageDescriptor(cause)) {
      return translateDescriptor(cause.descriptor);
    }
    if (cause instanceof ServerUrlError) {
      return t('onboarding.error.invalidServerUrl');
    }
    if (cause instanceof KavitaError) {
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
    return t('onboarding.error.setupFailed');
  }

  async function updateLocale(event: Event): Promise<void> {
    const value = (event.currentTarget as HTMLSelectElement).value;
    const next = normalizeLocalePreference(value);
    setLocalePreference(next);
    if ('setPreference' in database && typeof database.setPreference === 'function') {
      await database.setPreference(LOCALE_PREFERENCE_KEY, next).catch(() => {});
    }
  }

  $effect(() =>
    subscribeDiagnostics((count) => {
      diagnosticCount = count;
      if (count > 0) {
        diagnosticsShown = true;
      }
    }),
  );

  async function saveConnection(
    server: ServerConfig,
    key: string,
    messages: { saveFailed: MessageKey; cleanupFailed: MessageKey },
  ): Promise<void> {
    try {
      await saveApiKey(server.credentialRef, key);
    } catch (credentialError) {
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/credentials',
        detail: 'credential-save-failed',
      });
      throw new CredentialSaveError(credentialError);
    }
    try {
      await saveServer(server);
    } catch (storageError) {
      try {
        await removeApiKey(server.credentialRef);
      } catch (cleanupError) {
        recordDiagnostic({
          category: 'startup',
          endpoint: 'local/credentials',
          detail: 'credential-cleanup-failed',
        });
        throw new OnboardingMessageError(messages.cleanupFailed, { cause: cleanupError });
      }
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'server-save-failed',
      });
      throw new OnboardingMessageError(messages.saveFailed, { cause: storageError });
    }
  }

  async function connect(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    errorCause = null;
    invalidField = null;
    diagnosticsShown = false;
    busy = true;
    const changingServerAddress = Boolean(savedServer && changeServerAddress);
    let eventsRecorded = -1;
    const unsubscribe = subscribeDiagnostics(() => {
      eventsRecorded += 1;
    });

    try {
      const normalized = normalizeServerUrl(
        savedServer && !changingServerAddress ? savedServer.baseUrl : serverUrl,
      );
      if ((!savedServer || changingServerAddress) && normalized.insecure && !allowHttp) {
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'insecure-http-blocked',
        });
        throw new OnboardingMessageError('onboarding.error.acceptHttp');
      }
      const key = apiKey.trim();
      if (!key) {
        invalidField = 'key';
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'missing-auth-key',
        });
        throw new OnboardingMessageError('onboarding.error.missingAuthKey');
      }

      const result = await new KavitaClient(normalized.baseUrl, key).testConnection();
      if (result.bookLibraries.length === 0) {
        recordDiagnostic({
          category: 'validation',
          endpoint: '/api/Library/libraries',
          detail: 'no-book-libraries',
        });
        throw new OnboardingMessageError('onboarding.error.noBookLibraries');
      }

      if (savedServer) {
        let connectedServer = savedServer;
        if (changingServerAddress) {
          const credentialRef = `${savedServer.credentialRef}_${Date.now().toString(36)}`;
          connectedServer = {
            ...savedServer,
            baseUrl: normalized.baseUrl,
            credentialRef,
            kavitaVersion: result.version,
            lastConnectedAt: new Date().toISOString(),
          };
          await saveConnection(connectedServer, key, {
            saveFailed: 'onboarding.error.reconnectSaveFailed',
            cleanupFailed: 'onboarding.error.reconnectCleanupFailed',
          });
          await removeApiKey(savedServer.credentialRef).catch(() => {});
        } else {
          try {
            await saveApiKey(savedServer.credentialRef, key);
          } catch (credentialError) {
            recordDiagnostic({
              category: 'startup',
              endpoint: 'local/credentials',
              detail: 'credential-save-failed',
            });
            throw new CredentialSaveError(credentialError);
          }
        }
        onConnected(connectedServer, key);
        return;
      }

      const id = 'primary';
      const credentialRef = `server_${id}_api_key`;
      const server: ServerConfig = {
        id,
        displayName: displayName.trim() || t('onboarding.defaultLibraryName'),
        baseUrl: normalized.baseUrl,
        credentialRef,
        kavitaVersion: result.version,
        lastConnectedAt: new Date().toISOString(),
      };

      await saveConnection(server, key, {
        saveFailed: 'onboarding.error.setupSaveFailed',
        cleanupFailed: 'onboarding.error.setupCleanupFailed',
      });
      apiKey = '';
      onConnected(server, key);
    } catch (cause) {
      if (cause instanceof ServerUrlError) {
        invalidField = 'address';
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'invalid-server-url',
        });
      } else if (eventsRecorded === 0) {
        if (cause instanceof KavitaError) {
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
      if (cause instanceof KavitaError && cause.kind === 'authentication') invalidField = 'key';
      errorCause = cause;
    } finally {
      unsubscribe();
      busy = false;
    }
  }
</script>

<main
  class="mx-auto flex min-h-full max-w-5xl flex-col px-4 pb-10 pt-[max(3rem,env(safe-area-inset-top))] sm:px-8 lg:grid lg:min-h-full lg:grid-cols-2 lg:items-center lg:gap-16 lg:py-16 xl:gap-24"
>
  <header class="flex min-w-0 flex-col lg:pr-4" in:fly={{ y: 12, duration: 280 }}>
    <div class="flex flex-wrap items-start justify-between gap-4">
      <TurnleafLogo size={80} />
      <label class="label max-w-full sm:w-52" for="onboarding-language">
        <span class="text-xs uppercase tracking-wider text-surface-700-300">
          {t('settings.languageTitle')}
        </span>
        <select
          id="onboarding-language"
          class="select preset-tonal-surface mt-1"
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
    <h1
      class="mt-6 break-words font-serif text-[clamp(1.75rem,8vw,2.25rem)] leading-[1.08] tracking-tight text-surface-950-50 sm:text-5xl lg:mt-10 lg:text-6xl"
    >
      {#if savedServer}
        {t('onboarding.titleReconnect')}
      {:else}
        {t('onboarding.titleWelcomeLine1')}<br />{t('onboarding.titleWelcomeLine2')}
      {/if}
    </h1>
    <p class="mt-5 max-w-md text-base leading-relaxed text-surface-900-100 sm:text-lg">
      {#if savedServer}
        {#if changeServerAddress}
          {t('onboarding.subtitleReconnectNewAddress')}
        {:else}
          <span class="break-url">
            {t('onboarding.subtitleReconnectSaved', { baseUrl: savedServer.baseUrl })}
          </span>
        {/if}
      {:else}
        {t('onboarding.subtitleWelcome')}
      {/if}
    </p>
  </header>

  <div
    class="mt-10 flex min-w-0 flex-col gap-5 lg:mt-0"
    in:fly={{ y: 12, duration: 280, delay: 80 }}
  >
    <form
      class="card preset-filled-surface-50-950 space-y-5 p-4 shadow-2xl sm:p-8"
      onsubmit={connect}
    >
      {#if !savedServer || changeServerAddress}
        <label class="label">
          <span class="label-text">
            {savedServer
              ? t('onboarding.newServerAddressLabel')
              : t('onboarding.serverAddressLabel')}
          </span>
          <input
            class="input"
            type="url"
            inputmode="url"
            autocomplete="url"
            placeholder="https://books.example.com"
            bind:value={serverUrl}
            aria-invalid={invalidField === 'address' || undefined}
            aria-describedby={error ? 'connection-error' : undefined}
            required
          />
        </label>

        {#if serverUrl.trim().toLowerCase().startsWith('http://')}
          <label
            class="card preset-tonal-warning flex min-h-12 items-start gap-3 p-3 text-sm"
            transition:fade
          >
            <input class="checkbox mt-0.5" type="checkbox" bind:checked={allowHttp} />
            <span>{t('onboarding.allowHttp')}</span>
          </label>
        {/if}
      {:else}
        <div class="label min-w-0">
          <span class="label-text">{t('onboarding.serverAddressLabel')}</span>
          <span class="break-url text-sm text-surface-700-300">{savedServer.baseUrl}</span>
        </div>
      {/if}

      {#if savedServer && !editAddress}
        <button
          class="btn btn-sm btn-multiline preset-tonal-surface min-h-11 self-start text-left"
          type="button"
          disabled={busy}
          onclick={() => {
            changeServerAddress = !changeServerAddress;
            serverUrl = changeServerAddress ? savedServer.baseUrl : '';
            errorCause = null;
            invalidField = null;
          }}
        >
          {changeServerAddress
            ? t('onboarding.useSavedAddress')
            : t('onboarding.changeServerAddress')}
        </button>
      {/if}

      {#if savedServer && changeServerAddress}
        <p class="text-sm text-surface-700-300">
          {t('onboarding.changeAddressNote')}
        </p>
      {/if}

      <div class="label">
        <label class="label-text" for="kavita-auth-key">{t('onboarding.authKeyLabel')}</label>
        <div class="responsive-input-row">
          <input
            id="kavita-auth-key"
            class="input min-w-0 flex-1"
            type={showKey ? 'text' : 'password'}
            autocomplete="off"
            spellcheck="false"
            bind:value={apiKey}
            aria-invalid={invalidField === 'key' || undefined}
            aria-describedby={error ? 'connection-error' : undefined}
            required
          />
          <button
            class="btn btn-multiline min-h-11 preset-tonal-surface"
            type="button"
            onclick={() => (showKey = !showKey)}
          >
            {showKey ? t('onboarding.hideKey') : t('onboarding.showKey')}
          </button>
        </div>
        <span class="label-text text-xs text-surface-800-200">
          {t('onboarding.authKeyHelp')}
        </span>
      </div>

      {#if !savedServer}
        <label class="label">
          <span class="label-text">
            {t('onboarding.libraryNameLabel')}
            <span class="text-surface-600-400">{t('onboarding.optional')}</span>
          </span>
          <input
            class="input"
            autocomplete="off"
            value={displayName}
            oninput={(event) => {
              customDisplayName = event.currentTarget.value;
            }}
          />
        </label>
      {/if}

      <div
        id="connection-error"
        role="alert"
        class="break-words"
        class:card={error}
        class:p-4={error}
        class:preset-tonal-error={error}
      >
        {error}
      </div>

      {#if error || diagnosticCount > 0 || diagnosticsShown}
        <DiagnosticsPanel compact kavitaVersion={savedServer?.kavitaVersion} />
      {/if}

      <button
        class="btn btn-lg btn-multiline min-h-12 preset-filled-primary-700-300 w-full"
        type="submit"
        disabled={busy}
      >
        {#if busy}
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0 animate-spin">
            <path
              fill="currentColor"
              d="M12 4V2a10 10 0 0 0-7.07 17.07l1.42-1.42A8 8 0 1 1 12 4Z"
            />
          </svg>
          <span>{t('onboarding.testingConnection')}</span>
        {:else}
          <span>
            {savedServer ? t('onboarding.reconnectButton') : t('onboarding.connectButton')}
          </span>
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 shrink-0">
            <path fill="currentColor" d="M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z" />
          </svg>
        {/if}
      </button>
      {#if onCancel}
        <button
          class="btn btn-multiline min-h-11 preset-tonal-surface w-full"
          type="button"
          onclick={onCancel}
          disabled={busy}
        >
          {t('common.cancel')}
        </button>
      {/if}
    </form>

    <aside class="card preset-tonal-surface p-5" aria-labelledby="getting-started-title">
      <h2 id="getting-started-title" class="font-serif text-xl">
        {t('onboarding.gettingStartedTitle')}
      </h2>
      <ol class="mt-3 grid gap-3 text-sm text-surface-800-200">
        <li>
          <strong>{t('onboarding.step1Lead')}</strong>
          {t('onboarding.step1Body')}
        </li>
        <li>
          <strong>{t('onboarding.step2Lead')}</strong>
          {t('onboarding.step2Body')}
        </li>
        <li>
          <strong>{t('onboarding.step3Lead')}</strong>
          {t('onboarding.step3Body')}
        </li>
      </ol>
    </aside>
  </div>
</main>
