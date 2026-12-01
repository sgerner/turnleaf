<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { focusFirstElement, restoreFocus } from '../a11y/modal-focus';
  import {
    getBooks,
    getPreferences,
    getSyncStatus,
    type BookRecord,
    type ServerConfig,
  } from '../database/database';
  import { getDiagnosticCount, recordDiagnostic, subscribeDiagnostics } from '../diagnostics/log';
  import {
    clearCoverCache,
    clearDownloadedBooks,
    isServerBookDownloadPath,
    listDownloadedEpubs,
  } from '../downloads/native-download';
  import { t } from '../i18n/index.svelte';
  import { KavitaError } from '../kavita/client';
  import {
    classifyConnectionError,
    createLibraryFingerprint,
    evaluateServerContinuity,
    formatAccountIdentityKey,
    parsePendingServerIdentityGate,
    parseServerIdentityBinding,
    PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
    probeKavitaAccountIdentity,
    rotateServerConnection,
    saveConnection,
    serializeServerIdentityBinding,
    SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
    verifyKavitaConnection,
    type InvalidConnectionField,
    type PendingServerIdentityGate,
    type ServerIdentityBinding,
  } from '../kavita/connection';
  import { extractPastedOpdsUrl, normalizeServerUrl, ServerUrlError } from '../kavita/url';
  import { handleOnboardingBack, type RegisterBackHandler } from '../native/back-button';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import TurnleafLogo from './TurnleafLogo.svelte';

  let {
    savedServer = null,
    autoFocus = false,
    previousStaleCredentialRefs = [],
    registerBackHandler,
    onConnected,
  }: {
    savedServer?: ServerConfig | null;
    autoFocus?: boolean;
    previousStaleCredentialRefs?: readonly string[];
    registerBackHandler?: RegisterBackHandler | undefined;
    onConnected: (
      server: ServerConfig,
      key: string,
      staleCredentialRefs?: string[],
      cleanupWarning?: string | null,
      verifyServerIdentity?: boolean,
    ) => void;
  } = $props();

  let formElement = $state<HTMLFormElement | null>(null);
  let serverUrlInput = $state<HTMLInputElement | null>(null);
  let changeAddressButton = $state<HTMLButtonElement | null>(null);
  let serverUrl = $state('');
  let changeServerAddress = $state(false);
  let displayName = $state(t('onboarding.defaultLibraryName'));
  let apiKey = $state('');
  let allowHttp = $state(false);
  let busy = $state(false);
  let error = $state('');
  let invalidField = $state<InvalidConnectionField>(null);
  let showKey = $state(false);
  let diagnosticCount = $state(getDiagnosticCount());

  $effect(() =>
    subscribeDiagnostics((count) => {
      diagnosticCount = count;
    }),
  );

  $effect(() => {
    if (!autoFocus) return;
    void tick().then(() => focusFirstElement(formElement));
  });

  onMount(() =>
    registerBackHandler?.(() =>
      handleOnboardingBack({
        busy,
        onCancel:
          savedServer && changeServerAddress ? () => toggleChangeServerAddress(false) : undefined,
      }),
    ),
  );

  function toggleChangeServerAddress(next = !changeServerAddress): void {
    changeServerAddress = next;
    serverUrl = next && savedServer ? savedServer.baseUrl : '';
    allowHttp = false;
    error = '';
    invalidField = null;
    if (next) {
      void tick().then(() => restoreFocus(serverUrlInput));
    } else {
      void tick().then(() => restoreFocus(changeAddressButton));
    }
  }

  function handleServerUrlPaste(event: ClipboardEvent): void {
    const pasted =
      event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || '';
    const extracted = extractPastedOpdsUrl(pasted);
    if (!extracted) return;
    event.preventDefault();
    serverUrl = extracted.baseUrl;
    if (!apiKey.trim()) apiKey = extracted.apiKey;
    error = '';
    invalidField = null;
  }

  async function connect(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    error = '';
    invalidField = null;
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
      if ((!savedServer || changingServerAddress) && normalized.apiKey) {
        serverUrl = normalized.baseUrl;
        if (!apiKey.trim()) apiKey = normalized.apiKey;
      }
      if ((!savedServer || changingServerAddress) && normalized.insecure && !allowHttp) {
        invalidField = 'address';
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'insecure-http-blocked',
        });
        throw new Error(t('onboarding.error.acceptHttp'));
      }
      const key = apiKey.trim() || normalized.apiKey || '';
      if (!key) {
        invalidField = 'key';
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'missing-auth-key',
        });
        throw new Error(t('onboarding.error.missingAuthKey'));
      }

      const result = await verifyKavitaConnection(normalized.baseUrl, key);
      const nextAccountIdentity = await probeKavitaAccountIdentity(normalized.baseUrl, key);

      if (savedServer) {
        let existingBooks: BookRecord[] = [];
        let trackedPaths: string[] = [];
        let pendingSyncCount = 0;
        let hasLocalDownloads = false;
        let previousBinding: ServerIdentityBinding | null = null;
        let previousPendingGate: PendingServerIdentityGate | null = null;
        let localStateReadFailed = false;
        try {
          const [persistedBooks, preferences, status, localFiles] = await Promise.all([
            getBooks(savedServer.id, { includeDescription: false }),
            getPreferences([
              SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
              PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
            ]),
            getSyncStatus(savedServer.id),
            listDownloadedEpubs(),
          ]);
          if (
            !Array.isArray(persistedBooks) ||
            !status ||
            typeof status.pendingCount !== 'number'
          ) {
            localStateReadFailed = true;
          } else {
            existingBooks = persistedBooks;
            trackedPaths = [
              ...new Set(
                persistedBooks
                  .map((book) => book.downloadPath)
                  .filter((path): path is string => Boolean(path)),
              ),
            ];
            pendingSyncCount = status.pendingCount + (status.failedCount ?? 0);
            hasLocalDownloads =
              trackedPaths.length > 0 ||
              Boolean(
                localFiles?.some((file) =>
                  isServerBookDownloadPath(file.relativePath, savedServer.id),
                ),
              );
            previousBinding = parseServerIdentityBinding(
              preferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
              savedServer.id,
            );
            previousPendingGate = parsePendingServerIdentityGate(
              preferences.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
              savedServer.id,
            );
          }
        } catch {
          localStateReadFailed = true;
        }

        const continuity = evaluateServerContinuity({
          savedServerId: savedServer.id,
          previousBaseUrl: savedServer.baseUrl,
          nextBaseUrl: normalized.baseUrl,
          keyChanged: true,
          localStateReadFailed,
          existingBooks,
          pendingSyncCount,
          hasLocalDownloads,
          bookLibraries: result.bookLibraries,
          previousBinding,
          previousPendingGate,
          nextAccountIdentity,
        });

        const previousServerId = savedServer.id;
        const rotation = await rotateServerConnection(
          savedServer,
          normalized.baseUrl,
          key,
          result.version,
          {
            saveFailed: t('onboarding.error.reconnectSaveFailed'),
            cleanupFailed: t('onboarding.error.reconnectCleanupFailed'),
          },
          previousStaleCredentialRefs,
          {
            rotateIdentity: continuity.rotateIdentity,
            identitySaveOptions: continuity.buildSaveOptions,
          },
        );
        if (rotation.server.id !== previousServerId) {
          await Promise.all([
            clearCoverCache(previousServerId),
            clearDownloadedBooks({ serverId: previousServerId, trackedPaths }).catch(() => {}),
          ]);
        }
        if (changingServerAddress) {
          serverUrl = normalized.baseUrl;
        }
        apiKey = '';
        onConnected(
          rotation.server,
          key,
          rotation.staleCredentialRefs,
          rotation.cleanupWarning,
          continuity.requiresCatalogGate,
        );
        return;
      }

      const id = 'primary';
      const credentialRef = `server_${id}_api_key`;
      const connectedAt = new Date().toISOString();
      const server: ServerConfig = {
        id,
        displayName: displayName.trim() || t('onboarding.defaultLibraryName'),
        baseUrl: normalized.baseUrl,
        credentialRef,
        kavitaVersion: result.version,
        lastConnectedAt: connectedAt,
      };
      const initialBinding = serializeServerIdentityBinding({
        serverId: id,
        accountKey: formatAccountIdentityKey(nextAccountIdentity),
        libraryFingerprint: createLibraryFingerprint(result.bookLibraries),
        libraries: [...result.bookLibraries],
        verifiedAt: connectedAt,
      });

      await saveConnection(
        server,
        key,
        {
          saveFailed: t('onboarding.error.setupSaveFailed'),
          cleanupFailed: t('onboarding.error.setupCleanupFailed'),
        },
        {
          serverIdentityBinding: initialBinding,
          pendingIdentityGate: null,
        },
      );
      serverUrl = normalized.baseUrl;
      apiKey = '';
      onConnected(server, key);
    } catch (cause) {
      if (cause instanceof ServerUrlError) {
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
      const classified = classifyConnectionError(cause, t('onboarding.error.setupFailed'));
      if (!invalidField) invalidField = classified.invalidField;
      error = classified.message;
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
    <TurnleafLogo size={80} />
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
      bind:this={formElement}
      class="card preset-filled-surface-50-950 space-y-5 p-4 shadow-2xl sm:p-8"
      novalidate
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
            bind:this={serverUrlInput}
            class="input min-h-11"
            type="url"
            inputmode="url"
            autocomplete="url"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            placeholder="https://books.example.com"
            bind:value={serverUrl}
            onpaste={handleServerUrlPaste}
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

      {#if savedServer}
        <button
          bind:this={changeAddressButton}
          class="btn btn-sm btn-multiline preset-tonal-surface min-h-11 self-start"
          type="button"
          disabled={busy}
          onclick={() => toggleChangeServerAddress()}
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
            class="input min-h-11 min-w-0 flex-1"
            type={showKey ? 'text' : 'password'}
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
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
          <input class="input min-h-11" autocomplete="off" bind:value={displayName} />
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

      {#if error || diagnosticCount > 0}
        <DiagnosticsPanel compact kavitaVersion={savedServer?.kavitaVersion} />
      {/if}

      <button
        class="btn btn-lg btn-multiline min-h-11 preset-filled-primary-700-300 w-full"
        type="submit"
        disabled={busy}
      >
        {#if busy}
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5 animate-spin">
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
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-5 w-5">
            <path fill="currentColor" d="M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z" />
          </svg>
        {/if}
      </button>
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
