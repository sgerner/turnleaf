<script lang="ts">
  import LanguageSelect from './LanguageSelect.svelte';
  import { Capacitor } from '@capacitor/core';
  import { Network } from '@capacitor/network';
  import { onMount, tick } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import {
    activeElement,
    focusFirstElement,
    focusViewEntry,
    restoreFocus,
  } from '../a11y/modal-focus';
  import * as database from '../database/database';
  import {
    getBooks,
    getPreferences,
    getSyncStatus,
    type BookRecord,
    type ServerConfig,
  } from '../database/database';
  import { saveServerLibraries } from '../database/shelves';
  import type { KavitaAccountIdentity, KavitaLibrary } from '../kavita/types';
  import { getDiagnosticCount, recordDiagnostic, subscribeDiagnostics } from '../diagnostics/log';
  import { isServerBookDownloadPath } from '../downloads/book-paths';
  import {
    getLocalePreference,
    hasMessageDescriptor,
    isMessageKey,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    t,
    translateDescriptor,
    type MessageKey,
  } from '../i18n/index.svelte';
  import { KavitaError } from '../kavita/client';
  import {
    classifyConnectionError,
    cleanupPendingNamespaceFiles,
    cleanupStaleCredentials,
    createEmptyPendingCleanupJournal,
    createLibraryFingerprint,
    evaluateServerContinuity,
    formatAccountIdentityKey,
    formatServerOrigin,
    hasPendingCleanupWork,
    parsePendingCleanupJournal,
    parsePendingServerIdentityGate,
    parseServerIdentityBinding,
    PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
    PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
    probeKavitaAccountIdentity,
    rotateServerConnection,
    saveConnection,
    savePendingCleanupJournal,
    saveStaleCredentialRefs,
    serializeServerIdentityBinding,
    SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
    serverUrlErrorMessageKey,
    verifyKavitaConnection,
    type ContinuityDecision,
    type InvalidConnectionField,
    type PendingCleanupJournal,
    type PendingServerIdentityGate,
    type ServerIdentityBinding,
  } from '../kavita/connection';
  import { hasActiveTransport } from '../kavita/reachability';
  import { extractPastedOpdsUrl, normalizeServerUrl, ServerUrlError } from '../kavita/url';
  import { handleOnboardingBack, type RegisterBackHandler } from '../native/back-button';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import ContinuitySummary from './ContinuitySummary.svelte';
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
    autoFocus = false,
    eink = false,
    showLanguageSelect = true,
    previousStaleCredentialRefs = [],
    previousCleanupJournal = createEmptyPendingCleanupJournal(),
    registerBackHandler,
    onOverlayActiveChange,
    onConnected,
  }: {
    savedServer?: ServerConfig | null;
    autoFocus?: boolean;
    eink?: boolean;
    showLanguageSelect?: boolean;
    previousStaleCredentialRefs?: readonly string[];
    previousCleanupJournal?: PendingCleanupJournal;
    registerBackHandler?: RegisterBackHandler | undefined;
    onOverlayActiveChange?: ((active: boolean) => void) | undefined;
    onConnected: (
      server: ServerConfig,
      key: string,
      staleCredentialRefs?: string[],
      cleanupWarning?: string | null,
      verifyServerIdentity?: boolean,
      pendingCleanupJournal?: PendingCleanupJournal,
    ) => void | Promise<void>;
  } = $props();

  let formElement = $state<HTMLFormElement | null>(null);
  let serverUrlInput = $state<HTMLInputElement | null>(null);
  let changeAddressButton = $state<HTMLButtonElement | null>(null);
  let serverUrl = $state('');
  let changeServerAddress = $state(false);
  let customDisplayName = $state<string | null>(null);
  let displayName = $derived(customDisplayName ?? t('onboarding.defaultLibraryName'));
  let apiKey = $state('');
  let allowHttp = $state(false);
  let busy = $state(false);
  let errorCause = $state<unknown>(null);
  let error = $derived(errorCause ? formatOnboardingError(errorCause) : '');
  let invalidField = $state<InvalidConnectionField>(null);
  let showKey = $state(false);
  type PendingReconnectConfirmation = {
    savedServer: ServerConfig;
    baseUrl: string;
    key: string;
    version: string | null;
    changingServerAddress: boolean;
    continuity: ContinuityDecision;
    bookLibraries: KavitaLibrary[];
    nextAccountIdentity: KavitaAccountIdentity | null;
    accountUsername: string | null;
    savedBookCount: number;
    localDownloadCount: number;
    pendingSyncCount: number;
    loadedCleanupJournal: PendingCleanupJournal;
    trackedPaths: string[];
    opener: HTMLElement | null;
    step?: 'initial' | 'confirm-reset' | undefined;
    error?: string | undefined;
  };

  let diagnosticCount = $state(getDiagnosticCount());
  let diagnosticsShown = $state(getDiagnosticCount() > 0);
  let pendingContinuityConfirm = $state<PendingReconnectConfirmation | null>(null);
  let confirmSubmitting = $state(false);
  let onboardingConfirmRef = $state<{ requestCancel: () => void } | null>(null);
  let submitButton = $state<HTMLButtonElement | null>(null);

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
    if (cause instanceof Error && isMessageKey(cause.message)) {
      return t(cause.message);
    }
    if (cause instanceof ServerUrlError) {
      return t(serverUrlErrorMessageKey(cause));
    }
    if (cause instanceof KavitaError) {
      switch (cause.kind) {
        case 'authentication':
          return t('kavita.error.authRejected');
        case 'network':
          return cause.transportDenied
            ? t('library.msg.offlineConnectToLoad')
            : t('kavita.error.network');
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

  let localeSwitchSequence = 0;

  async function updateLocale(event: Event): Promise<void> {
    const select = event.currentTarget as HTMLSelectElement;
    const requestId = ++localeSwitchSequence;
    const next = normalizeLocalePreference(select.value);
    const applied = await setLocalePreference(next);
    if (requestId !== localeSwitchSequence || !select.isConnected) return;
    if (!applied) {
      select.value = getLocalePreference();
      return;
    }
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

  $effect(() => {
    if (!autoFocus) return;
    void tick().then(() => focusFirstElement(formElement));
  });

  onMount(() =>
    registerBackHandler?.(() => {
      if (pendingContinuityConfirm) {
        if (!confirmSubmitting) {
          onboardingConfirmRef?.requestCancel();
        }
        return true;
      }
      return handleOnboardingBack({
        busy,
        onCancel:
          savedServer && changeServerAddress ? () => toggleChangeServerAddress(false) : undefined,
      });
    }),
  );

  $effect(() => {
    onOverlayActiveChange?.(Boolean(pendingContinuityConfirm));
    return () => onOverlayActiveChange?.(false);
  });

  function cancelContinuityConfirm(): void {
    if (confirmSubmitting) return;
    const cancelled = pendingContinuityConfirm;
    if (!cancelled) return;
    if (cancelled.step === 'confirm-reset') {
      pendingContinuityConfirm = {
        ...cancelled,
        step: 'initial',
        error: undefined,
      };
      return;
    }
    pendingContinuityConfirm = null;
    if (cancelled.changingServerAddress) {
      changeServerAddress = false;
      serverUrl = '';
      allowHttp = false;
      errorCause = null;
      invalidField = null;
    }
  }

  function onboardingContinuityFallbackFocus(changingAddress: boolean): () => HTMLElement | null {
    return () => (changingAddress ? changeAddressButton : null) ?? submitButton;
  }

  function promptOnboardingResetStep(pending: PendingReconnectConfirmation): boolean {
    pendingContinuityConfirm = {
      ...pending,
      step: 'confirm-reset',
      error: undefined,
    };
    return true;
  }

  function onboardingKeepOrResetBody(pending: PendingReconnectConfirmation): string {
    const username = pending.nextAccountIdentity?.username.trim();
    if (pending.continuity.reason === 'cross-origin-verified' && username) {
      return t('continuity.crossOriginVerified.body', {
        username,
        previousOrigin: formatServerOrigin(pending.savedServer.baseUrl),
        nextOrigin: formatServerOrigin(pending.baseUrl),
      });
    }
    return t('continuity.unverified.body');
  }

  async function executeReconnectRotation(
    pending: PendingReconnectConfirmation,
    choice: 'default' | 'keep' | 'reset',
  ): Promise<void> {
    const rotateIdentity =
      choice === 'reset' ? true : choice === 'keep' ? false : pending.continuity.rotateIdentity;
    const identitySaveOptions =
      choice === 'reset'
        ? pending.continuity.buildResetSaveOptions
        : choice === 'keep'
          ? pending.continuity.buildKeepSaveOptions
          : pending.continuity.buildSaveOptions;
    const verifyServerIdentity =
      choice === 'default' || choice === 'keep' ? pending.continuity.requiresCatalogGate : false;

    let rotation: Awaited<ReturnType<typeof rotateServerConnection>>;
    try {
      rotation = await rotateServerConnection(
        pending.savedServer,
        pending.baseUrl,
        pending.key,
        pending.version,
        {
          saveFailed: 'onboarding.error.reconnectSaveFailed',
          cleanupFailed: 'onboarding.error.reconnectCleanupFailed',
        },
        previousStaleCredentialRefs,
        {
          rotateIdentity,
          identitySaveOptions,
          previousCleanupJournal: pending.loadedCleanupJournal,
          trackedPaths: pending.trackedPaths,
        },
      );
    } catch (saveErr) {
      if (saveErr instanceof Error && isMessageKey(saveErr.message)) {
        throw new OnboardingMessageError(saveErr.message, { cause: saveErr });
      }
      throw new CredentialSaveError(saveErr);
    }
    let nextJournal = rotation.pendingCleanupJournal;
    let nextWarning = rotation.cleanupWarning;
    if (hasPendingCleanupWork(nextJournal)) {
      const remainingNamespaces = await cleanupPendingNamespaceFiles(
        nextJournal.rotatedNamespaces,
        rotation.server.id,
      );
      const persistedJournal = await savePendingCleanupJournal(
        { credentialRefs: [], rotatedNamespaces: remainingNamespaces },
        {
          previousJournal: nextJournal,
          activeServerId: rotation.server.id,
          activeCredentialRef: rotation.server.credentialRef,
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
    if (pending.changingServerAddress) {
      serverUrl = pending.baseUrl;
    }
    apiKey = '';
    pendingContinuityConfirm = null;
    if (!verifyServerIdentity) {
      await saveServerLibraries(rotation.server.id, pending.bookLibraries).catch(() => {});
    }
    await onConnected(
      rotation.server,
      pending.key,
      rotation.staleCredentialRefs,
      nextWarning,
      verifyServerIdentity,
      nextJournal,
    );
  }

  async function confirmReconnectChoice(
    pending: PendingReconnectConfirmation,
    choice: 'keep' | 'reset',
  ): Promise<boolean> {
    if (pendingContinuityConfirm?.error) {
      pendingContinuityConfirm = { ...pendingContinuityConfirm, error: undefined };
    }
    try {
      await executeReconnectRotation(pending, choice);
      return true;
    } catch (cause) {
      if (pendingContinuityConfirm) {
        pendingContinuityConfirm = {
          ...pendingContinuityConfirm,
          error: formatOnboardingError(cause),
        };
      } else {
        errorCause = cause;
      }
      return false;
    }
  }

  function toggleChangeServerAddress(next = !changeServerAddress): void {
    changeServerAddress = next;
    serverUrl = next && savedServer ? savedServer.baseUrl : '';
    allowHttp = false;
    errorCause = null;
    invalidField = null;
    if (next) {
      void tick().then(() => restoreFocus(serverUrlInput));
    } else {
      void tick().then(() => restoreFocus(changeAddressButton));
    }
  }

  function handleAddressEditEscape(event: KeyboardEvent): void {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      busy ||
      pendingContinuityConfirm ||
      !savedServer ||
      !changeServerAddress
    ) {
      return;
    }
    event.preventDefault();
    toggleChangeServerAddress(false);
  }

  function handleServerUrlPaste(event: ClipboardEvent): void {
    const pasted =
      event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || '';
    const extracted = extractPastedOpdsUrl(pasted);
    if (!extracted) return;
    event.preventDefault();
    serverUrl = extracted.baseUrl;
    if (!apiKey.trim()) apiKey = extracted.apiKey;
    errorCause = null;
    invalidField = null;
  }

  async function ensureOnboardingTransport(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const browserOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    if (!Capacitor.isNativePlatform()) {
      return browserOnline;
    }
    if (!browserOnline) return false;
    const status = await Network.getStatus().catch(() => null);
    if (signal?.aborted) return false;
    return hasActiveTransport(status, {
      native: true,
      browserOnline: typeof navigator === 'undefined' || navigator.onLine !== false,
    });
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
        throw new OnboardingMessageError('onboarding.error.acceptHttp');
      }
      const key = apiKey.trim() || normalized.apiKey || '';
      if (!key) {
        invalidField = 'key';
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'missing-auth-key',
        });
        throw new OnboardingMessageError('onboarding.error.missingAuthKey');
      }

      if (!(await ensureOnboardingTransport())) {
        throw new KavitaError(
          { key: 'library.msg.offlineConnectToLoad' },
          'network',
          undefined,
          true,
        );
      }

      const result = await verifyKavitaConnection(
        normalized.baseUrl,
        key,
        undefined,
        'onboarding.error.noBookLibraries',
        ensureOnboardingTransport,
      );
      const nextAccountIdentity = await probeKavitaAccountIdentity(
        normalized.baseUrl,
        key,
        undefined,
        ensureOnboardingTransport,
      );

      if (savedServer) {
        let existingBooks: BookRecord[] = [];
        let trackedPaths: string[] = [];
        let pendingSyncCount = 0;
        let localDownloadCount = 0;
        let hasLocalDownloads = false;
        let previousBinding: ServerIdentityBinding | null = null;
        let previousPendingGate: PendingServerIdentityGate | null = null;
        let loadedCleanupJournal: PendingCleanupJournal = previousCleanupJournal;
        let localStateReadFailed = false;
        let preferencesReadFailed = false;

        const [booksResult, prefsResult, statusResult, filesResult] = await Promise.allSettled([
          getBooks(savedServer.id, { includeDescription: false }),
          getPreferences([
            SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
            PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY,
            PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
          ]),
          getSyncStatus(savedServer.id),
          import('../downloads/native-download').then(({ listDownloadedEpubs }) =>
            listDownloadedEpubs(),
          ),
        ]);

        if (booksResult.status === 'fulfilled' && Array.isArray(booksResult.value)) {
          existingBooks = booksResult.value;
          trackedPaths = [
            ...new Set(
              booksResult.value
                .map((book) => book.downloadPath)
                .filter(
                  (path): path is string =>
                    typeof path === 'string' &&
                    Boolean(path) &&
                    isServerBookDownloadPath(path, savedServer.id),
                ),
            ),
          ];
        } else {
          localStateReadFailed = true;
        }

        if (
          statusResult.status === 'fulfilled' &&
          statusResult.value &&
          typeof statusResult.value.pendingCount === 'number'
        ) {
          pendingSyncCount =
            statusResult.value.pendingCount + (statusResult.value.failedCount ?? 0);
        } else {
          localStateReadFailed = true;
        }

        if (filesResult.status === 'fulfilled') {
          const serverFilePaths = (filesResult.value ?? [])
            .map((file) => file.relativePath)
            .filter((path) => isServerBookDownloadPath(path, savedServer.id));
          localDownloadCount = new Set([...trackedPaths, ...serverFilePaths]).size;
          hasLocalDownloads = localDownloadCount > 0;
        } else {
          localDownloadCount = trackedPaths.length;
          hasLocalDownloads = trackedPaths.length > 0;
          localStateReadFailed = true;
        }

        if (prefsResult.status === 'fulfilled' && prefsResult.value instanceof Map) {
          const preferences = prefsResult.value;
          previousBinding = parseServerIdentityBinding(
            preferences.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY),
            savedServer.id,
          );
          previousPendingGate = parsePendingServerIdentityGate(
            preferences.get(PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY),
            savedServer.id,
          );
          const storedJournal = parsePendingCleanupJournal(
            preferences.get(PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY),
          );
          loadedCleanupJournal = {
            credentialRefs: [
              ...new Set([
                ...previousCleanupJournal.credentialRefs,
                ...storedJournal.credentialRefs,
              ]),
            ],
            rotatedNamespaces: [
              ...previousCleanupJournal.rotatedNamespaces,
              ...storedJournal.rotatedNamespaces,
            ],
          };
        } else {
          preferencesReadFailed = true;
          localStateReadFailed = true;
        }

        const continuity = evaluateServerContinuity({
          savedServerId: savedServer.id,
          previousBaseUrl: savedServer.baseUrl,
          nextBaseUrl: normalized.baseUrl,
          keyChanged: true,
          localStateReadFailed,
          preferencesReadFailed,
          existingBooks,
          pendingSyncCount,
          hasLocalDownloads,
          bookLibraries: result.bookLibraries,
          previousBinding,
          previousPendingGate,
          nextAccountIdentity,
        });

        const pendingReconnect: PendingReconnectConfirmation = {
          savedServer,
          baseUrl: normalized.baseUrl,
          key,
          version: result.version,
          changingServerAddress,
          continuity,
          bookLibraries: result.bookLibraries,
          nextAccountIdentity,
          accountUsername: nextAccountIdentity?.username ?? null,
          savedBookCount: existingBooks.length,
          localDownloadCount,
          pendingSyncCount,
          loadedCleanupJournal,
          trackedPaths,
          opener: activeElement() ?? submitButton,
        };

        if (continuity.confirmation !== null) {
          unsubscribe();
          pendingContinuityConfirm = pendingReconnect;
          return;
        }

        unsubscribe();
        await executeReconnectRotation(pendingReconnect, 'default');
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
      const staleCandidates = [
        ...new Set([...previousStaleCredentialRefs, ...previousCleanupJournal.credentialRefs]),
      ].filter((ref) => Boolean(ref) && ref !== credentialRef);
      let postJournal: PendingCleanupJournal;
      try {
        postJournal = await saveConnection(
          server,
          key,
          {
            saveFailed: 'onboarding.error.setupSaveFailed',
            cleanupFailed: 'onboarding.error.setupCleanupFailed',
          },
          {
            ...(staleCandidates.length > 0 ? { staleCredentialRefs: staleCandidates } : {}),
            serverIdentityBinding: initialBinding,
            pendingIdentityGate: null,
          },
          {
            previousCleanupJournal: {
              credentialRefs: [],
              rotatedNamespaces: previousCleanupJournal.rotatedNamespaces,
            },
          },
        );
      } catch (saveErr) {
        if (saveErr instanceof Error && isMessageKey(saveErr.message)) {
          throw new OnboardingMessageError(saveErr.message, { cause: saveErr });
        }
        throw new CredentialSaveError(saveErr);
      }
      await saveServerLibraries(server.id, result.bookLibraries).catch(() => {});
      let nextStaleRefs: string[] = [];
      let nextCleanupWarning: string | null = null;
      let nextJournal = postJournal;
      if (staleCandidates.length > 0) {
        const remaining = await cleanupStaleCredentials(staleCandidates, credentialRef);
        const persistedState = await saveStaleCredentialRefs(remaining, {
          previousRefs: staleCandidates,
          activeCredentialRef: credentialRef,
        });
        nextStaleRefs = persistedState.refs;
        if (remaining.length > 0) {
          nextCleanupWarning = persistedState.persisted
            ? t('settings.warning.staleCredentialCleanup')
            : t('settings.warning.staleCredentialPersistFailed');
        } else if (!persistedState.persisted) {
          nextCleanupWarning = t('settings.warning.staleCredentialStatusPersistFailed');
        }
      }
      if (hasPendingCleanupWork(nextJournal)) {
        const remainingNamespaces = await cleanupPendingNamespaceFiles(
          nextJournal.rotatedNamespaces,
          server.id,
        );
        const persistedJournal = await savePendingCleanupJournal(
          { credentialRefs: [], rotatedNamespaces: remainingNamespaces },
          {
            previousJournal: nextJournal,
            activeServerId: server.id,
            activeCredentialRef: server.credentialRef,
          },
        );
        nextJournal = persistedJournal.journal;
        if (remainingNamespaces.length > 0) {
          nextCleanupWarning =
            nextCleanupWarning ??
            (persistedJournal.persisted
              ? t('settings.warning.staleCredentialCleanup')
              : t('settings.warning.staleCredentialPersistFailed'));
        } else if (!persistedJournal.persisted) {
          nextCleanupWarning =
            nextCleanupWarning ?? t('settings.warning.staleCredentialStatusPersistFailed');
        }
      }
      serverUrl = normalized.baseUrl;
      apiKey = '';
      unsubscribe();
      await onConnected(server, key, nextStaleRefs, nextCleanupWarning, false, nextJournal);
    } catch (cause) {
      if (cause instanceof ServerUrlError) {
        recordDiagnostic({
          category: 'validation',
          endpoint: 'local/setup',
          detail: 'invalid-server-url',
        });
      } else if (eventsRecorded === 0) {
        if (cause instanceof KavitaError && cause.transportDenied) {
          // Offline transport check denied the connection attempt before sending credentials.
        } else if (cause instanceof KavitaError) {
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
      errorCause = cause;
    } finally {
      unsubscribe();
      busy = false;
    }
  }
</script>

<svelte:window onkeydown={handleAddressEditEscape} />

<main
  class="mx-auto flex max-w-5xl flex-col px-4 pb-[calc(2.5rem+max(env(safe-area-inset-bottom,0px),var(--safe-area-inset-bottom,0px)))] sm:px-8 lg:grid lg:grid-cols-2 lg:items-center lg:gap-16 xl:gap-24 {showLanguageSelect
    ? 'min-h-full pt-[max(3rem,env(safe-area-inset-top,0px),var(--safe-area-inset-top,0px))] lg:min-h-full lg:py-16'
    : 'w-full flex-1 pt-4 lg:py-10'}"
  inert={Boolean(pendingContinuityConfirm)}
>
  <header
    class="flex min-w-0 flex-col lg:pr-4"
    in:fly={{ y: eink ? 0 : 12, duration: eink ? 0 : 280 }}
  >
    <div class="flex flex-wrap items-start justify-between gap-4">
      <TurnleafLogo size={80} />
      {#if showLanguageSelect}
        <div class="max-w-full sm:w-52">
          <LanguageSelect id="onboarding-language" onchange={(event) => void updateLocale(event)} />
        </div>
      {/if}
    </div>
    <h1
      tabindex="-1"
      data-view-focus
      use:focusViewEntry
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
    in:fly={{ y: eink ? 0 : 12, duration: eink ? 0 : 280, delay: eink ? 0 : 80 }}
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
            transition:fade={{ duration: eink ? 0 : 150 }}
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
          class="btn btn-sm btn-multiline preset-tonal-surface min-h-11 self-start text-left"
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
          <input
            class="input min-h-11"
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
        bind:this={submitButton}
        class="btn btn-lg btn-multiline min-h-12 preset-filled-primary-700-300 w-full"
        type="submit"
        disabled={busy || Boolean(pendingContinuityConfirm)}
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

{#if pendingContinuityConfirm}
  {@const activePending = pendingContinuityConfirm}
  {#if activePending.step === 'confirm-reset'}
    <ConfirmDialog
      bind:this={onboardingConfirmRef}
      bind:submitting={confirmSubmitting}
      title={t('continuity.confirmReset.title')}
      description={t('continuity.confirmReset.body')}
      tone="danger"
      confirmLabel={t('continuity.resetAction')}
      busyLabel={t('continuity.resettingAction')}
      errorMessage={activePending.error}
      opener={activePending.opener}
      fallbackFocus={onboardingContinuityFallbackFocus(activePending.changingServerAddress)}
      onCancel={cancelContinuityConfirm}
      onConfirm={() => confirmReconnectChoice(activePending, 'reset')}
    />
  {:else if activePending.continuity.confirmation === 'keep-or-reset'}
    <ConfirmDialog
      bind:this={onboardingConfirmRef}
      bind:submitting={confirmSubmitting}
      title={t('continuity.unverified.title')}
      description={onboardingKeepOrResetBody(activePending)}
      tone="primary"
      confirmLabel={t('continuity.keepAction')}
      busyLabel={t('continuity.keepingAction')}
      secondaryLabel={t('continuity.resetAction')}
      secondaryBusyLabel={t('continuity.resettingAction')}
      secondaryTone="danger"
      errorMessage={activePending.error}
      opener={activePending.opener}
      fallbackFocus={onboardingContinuityFallbackFocus(activePending.changingServerAddress)}
      onCancel={cancelContinuityConfirm}
      onConfirm={() => confirmReconnectChoice(activePending, 'keep')}
      onSecondary={() => promptOnboardingResetStep(activePending)}
    >
      <ContinuitySummary
        baseUrl={activePending.baseUrl}
        accountUsername={activePending.accountUsername}
        libraries={activePending.bookLibraries}
        savedBookCount={activePending.savedBookCount}
        localDownloadCount={activePending.localDownloadCount}
        pendingSyncCount={activePending.pendingSyncCount}
      />
    </ConfirmDialog>
  {:else}
    <ConfirmDialog
      bind:this={onboardingConfirmRef}
      bind:submitting={confirmSubmitting}
      title={t(
        activePending.continuity.reason === 'incompatible-libraries'
          ? 'continuity.incompatibleLibraries.title'
          : 'continuity.differentAccount.title',
      )}
      description={t(
        activePending.continuity.reason === 'incompatible-libraries'
          ? 'continuity.incompatibleLibraries.body'
          : 'continuity.differentAccount.body',
      )}
      tone="danger"
      confirmLabel={t('continuity.resetAction')}
      busyLabel={t('continuity.resettingAction')}
      errorMessage={activePending.error}
      opener={activePending.opener}
      fallbackFocus={onboardingContinuityFallbackFocus(activePending.changingServerAddress)}
      onCancel={cancelContinuityConfirm}
      onConfirm={() => promptOnboardingResetStep(activePending)}
    >
      <ContinuitySummary
        baseUrl={activePending.baseUrl}
        accountUsername={activePending.accountUsername}
        libraries={activePending.bookLibraries}
        savedBookCount={activePending.savedBookCount}
        localDownloadCount={activePending.localDownloadCount}
        pendingSyncCount={activePending.pendingSyncCount}
      />
    </ConfirmDialog>
  {/if}
{/if}
