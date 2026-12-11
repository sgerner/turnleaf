<script module lang="ts">
  import * as database from '../database/database';
  import { READING_NOTE_PREFERENCE_PREFIXES } from '../reader/note-meta';
  import type ConfirmDialogComponentType from './ConfirmDialog.svelte';
  import type DiagnosticsPanelComponentType from './DiagnosticsPanel.svelte';
  import type * as DocumentExportModule from '../native/document-export';
  import type * as NotesBackupModule from '../reader/notes-backup';
  import type { ReadingNotesBookBackup } from '../reader/notes-backup';

  type ConfirmDialogModule = { default: typeof ConfirmDialogComponentType };
  type DiagnosticsPanelModule = { default: typeof DiagnosticsPanelComponentType };
  type LazySlot<T> = { cached: T | null; promise: Promise<{ default: T }> | null };

  const confirmDialogSlot: LazySlot<typeof ConfirmDialogComponentType> = {
    cached: null,
    promise: null,
  };
  const diagnosticsPanelSlot: LazySlot<typeof DiagnosticsPanelComponentType> = {
    cached: null,
    promise: null,
  };
  let notesBackupPromise: Promise<typeof NotesBackupModule> | null = null;
  let documentExportPromise: Promise<typeof DocumentExportModule> | null = null;

  function loadSlot<T>(
    slot: LazySlot<T>,
    importer: () => Promise<{ default: T }>,
  ): Promise<{ default: T }> {
    if (!slot.promise) {
      const loading = importer()
        .then((module) => {
          slot.cached = module.default;
          return module;
        })
        .catch((error: unknown) => {
          if (slot.promise === loading) slot.promise = null;
          throw error;
        });
      slot.promise = loading;
    }
    return slot.promise;
  }

  export function preloadConfirmDialog(): Promise<ConfirmDialogModule> {
    return loadSlot(confirmDialogSlot, () => import('./ConfirmDialog.svelte'));
  }

  export function preloadDiagnosticsPanel(): Promise<DiagnosticsPanelModule> {
    return loadSlot(diagnosticsPanelSlot, () => import('./DiagnosticsPanel.svelte'));
  }

  function preloadNotesBackup(): Promise<typeof NotesBackupModule> {
    if (!notesBackupPromise) {
      const loading = import('../reader/notes-backup').catch((error: unknown) => {
        if (notesBackupPromise === loading) notesBackupPromise = null;
        throw error;
      });
      notesBackupPromise = loading;
    }
    return notesBackupPromise;
  }

  function preloadDocumentExport(): Promise<typeof DocumentExportModule> {
    if (!documentExportPromise) {
      const loading = import('../native/document-export').catch((error: unknown) => {
        if (documentExportPromise === loading) documentExportPromise = null;
        throw error;
      });
      documentExportPromise = loading;
    }
    return documentExportPromise;
  }

  export async function probeRecoverableStartupNotes(): Promise<ReadingNotesBookBackup[] | null> {
    const canReadPreferences =
      'getPreferencesByPrefix' in database && typeof database.getPreferencesByPrefix === 'function';
    const canReadReadingStates =
      'getReadingStatesForServer' in database &&
      typeof database.getReadingStatesForServer === 'function';
    const canReadStagedNotes =
      'getStagedReadingNotes' in database && typeof database.getStagedReadingNotes === 'function';
    if (!canReadPreferences && !canReadReadingStates && !canReadStagedNotes) {
      return null;
    }
    try {
      const [notePreferences, readingStates, stagedNotes] = await Promise.all([
        canReadPreferences
          ? database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES).catch(() => null)
          : Promise.resolve(null),
        canReadReadingStates
          ? database.getReadingStatesForServer().catch(() => null)
          : Promise.resolve(null),
        canReadStagedNotes
          ? database.getStagedReadingNotes().catch(() => null)
          : Promise.resolve(null),
      ]);
      const prefSize = notePreferences?.size ?? 0;
      const stateSize = readingStates?.size ?? 0;
      const stagedCount = stagedNotes?.length ?? 0;
      if (prefSize === 0 && stateSize === 0 && stagedCount === 0) {
        return null;
      }
      const [{ collectLibraryReadingNotes }] = await Promise.all([
        preloadNotesBackup(),
        preloadConfirmDialog(),
      ]);
      const items = collectLibraryReadingNotes(
        notePreferences ?? {},
        [],
        undefined,
        readingStates ?? undefined,
        stagedNotes ?? undefined,
      );
      return items.length > 0 ? items : null;
    } catch {
      // Leave recoverableStartupNotes null when preferences cannot be read.
      return null;
    }
  }
</script>

<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { activeElement, focusViewEntry } from '../a11y/modal-focus';
  import { getBooks, getPreferences, getServer, type ServerConfig } from '../database/database';
  import { t, type MessageKey } from '../i18n/index.svelte';
  import {
    parseServerIdentityBinding,
    SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
  } from '../kavita/connection';
  import type { RegisterBackHandler } from '../native/back-button';
  import { parseBookIdCoordinates } from '../reader/note-meta';

  let {
    startupError,
    server,
    repairing,
    recoverableStartupNotes,
    registerBackHandler,
    onRetry,
    onEnterAuthKey,
    onRepairLocalData,
    onOverlayActiveChange,
  }: {
    startupError: MessageKey | null;
    server: ServerConfig | null;
    repairing: boolean;
    recoverableStartupNotes: ReadingNotesBookBackup[] | null;
    registerBackHandler: RegisterBackHandler;
    onRetry: () => void;
    onEnterAuthKey: () => void;
    onRepairLocalData: () => Promise<void>;
    onOverlayActiveChange: (active: boolean) => void;
  } = $props();

  let ConfirmDialogComponent = $state.raw<typeof ConfirmDialogComponentType | null>(
    confirmDialogSlot.cached,
  );
  let DiagnosticsPanelComponent = $state.raw<typeof DiagnosticsPanelComponentType | null>(
    diagnosticsPanelSlot.cached,
  );
  const hasRecoverableStartupNotes = $derived(
    Boolean(recoverableStartupNotes && recoverableStartupNotes.length > 0),
  );
  let resetConfirmState = $state<{
    opener: HTMLElement | null;
    backupMessage?: string | undefined;
    error?: string | undefined;
  } | null>(null);
  let inlineResetConfirmState = $state<{ opener: HTMLElement | null } | null>(null);
  let inlineResetConfirmCancelRef = $state<HTMLButtonElement | null>(null);
  let loadingResetConfirm = $state(false);
  let resetConfirmRequestSequence = 0;
  let resetConfirmRef = $state<{ requestCancel: () => void } | null>(null);
  let removeResetBackHandler: (() => void) | null = null;
  let destroyed = false;

  const resetConfirmActive = $derived(Boolean(resetConfirmState && ConfirmDialogComponent));

  $effect(() => {
    onOverlayActiveChange(resetConfirmActive);
  });

  onDestroy(() => {
    destroyed = true;
    resetConfirmRequestSequence += 1;
    loadingResetConfirm = false;
    closeResetConfirmDialog();
    onOverlayActiveChange(false);
  });

  function loadDiagnosticsPanel(): Promise<DiagnosticsPanelModule> {
    const loading = preloadDiagnosticsPanel();
    void loading
      .then((module) => {
        if (!destroyed) DiagnosticsPanelComponent = module.default;
      })
      .catch(() => {});
    return loading;
  }

  function closeInlineResetConfirm(restoreFocus = false): void {
    const opener = inlineResetConfirmState?.opener ?? null;
    if (inlineResetConfirmState) {
      removeResetBackHandler?.();
      removeResetBackHandler = null;
      inlineResetConfirmState = null;
    }
    if (restoreFocus && opener) {
      void tick().then(() => {
        if (!destroyed && opener.isConnected) {
          opener.focus({ preventScroll: true });
        }
      });
    }
  }

  function closeResetConfirmDialog(): void {
    removeResetBackHandler?.();
    removeResetBackHandler = null;
    resetConfirmState = null;
    inlineResetConfirmState = null;
  }

  function openResetConfirmDialog(opener: HTMLElement | null): void {
    closeResetConfirmDialog();
    resetConfirmState = { opener };
    removeResetBackHandler = registerBackHandler(() => {
      if (!resetConfirmState) return false;
      resetConfirmRef?.requestCancel();
      return true;
    });
  }

  function openInlineResetConfirm(opener: HTMLElement | null): void {
    closeResetConfirmDialog();
    inlineResetConfirmState = { opener };
    removeResetBackHandler = registerBackHandler(() => {
      if (!inlineResetConfirmState) return false;
      if (repairing) return true;
      closeInlineResetConfirm(true);
      return true;
    });
    void tick().then(() => {
      if (!destroyed && inlineResetConfirmState) {
        inlineResetConfirmCancelRef?.focus({ preventScroll: true });
      }
    });
  }

  async function requestStartupResetConfirm(opener: HTMLElement | null): Promise<void> {
    if (repairing || loadingResetConfirm) return;
    if (ConfirmDialogComponent) {
      openResetConfirmDialog(opener);
      return;
    }
    const requestSeq = ++resetConfirmRequestSequence;
    const isActive = () =>
      !destroyed && requestSeq === resetConfirmRequestSequence && Boolean(startupError) && !server;
    loadingResetConfirm = true;
    try {
      const { default: Dialog } = await preloadConfirmDialog();
      if (!destroyed) ConfirmDialogComponent = Dialog;
    } catch {
      if (isActive()) openInlineResetConfirm(opener);
      return;
    } finally {
      if (requestSeq === resetConfirmRequestSequence) {
        loadingResetConfirm = false;
      }
    }
    if (isActive()) openResetConfirmDialog(opener);
  }

  async function exportStartupRecoveryBackup(): Promise<boolean> {
    if (!resetConfirmState) return false;
    resetConfirmState = {
      ...resetConfirmState,
      error: undefined,
      backupMessage: undefined,
    };
    try {
      const [
        {
          collectLibraryReadingNotes,
          copyTextWithExecFallback,
          createNotesExportFileName,
          createReadingNotesServerBinding,
          serializeReadingNotesBackup,
        },
        { exportTextDocument },
      ] = await Promise.all([preloadNotesBackup(), preloadDocumentExport()]);
      const saved = await getServer().catch(() => null);
      const canReadReadingStates =
        'getReadingStatesForServer' in database &&
        typeof database.getReadingStatesForServer === 'function';
      const canReadStagedNotes =
        'getStagedReadingNotes' in database && typeof database.getStagedReadingNotes === 'function';
      const [notePreferences, bindingPreferences, savedBooks, readingStates, stagedNotes] =
        await Promise.all([
          'getPreferencesByPrefix' in database &&
          typeof database.getPreferencesByPrefix === 'function'
            ? database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES).catch(() => null)
            : Promise.resolve(null),
          getPreferences([SERVER_IDENTITY_BINDING_PREFERENCE_KEY]).catch(() => null),
          saved
            ? getBooks(saved.id, { includeDescription: false }).catch(() => [])
            : Promise.resolve([]),
          canReadReadingStates
            ? database.getReadingStatesForServer(saved?.id).catch(() => null)
            : Promise.resolve(null),
          canReadStagedNotes
            ? database.getStagedReadingNotes(saved?.id).catch(() => null)
            : Promise.resolve(null),
        ]);
      let items =
        notePreferences || readingStates || stagedNotes
          ? collectLibraryReadingNotes(
              notePreferences ?? {},
              savedBooks,
              saved?.id,
              readingStates ?? undefined,
              stagedNotes ?? undefined,
            )
          : (recoverableStartupNotes ?? []);
      if (items.length === 0 && (notePreferences || canReadReadingStates || canReadStagedNotes)) {
        const [allReadingStates, allStagedNotes] = await Promise.all([
          canReadReadingStates
            ? saved
              ? database.getReadingStatesForServer().catch(() => null)
              : Promise.resolve(readingStates)
            : Promise.resolve(null),
          canReadStagedNotes
            ? saved
              ? database.getStagedReadingNotes().catch(() => null)
              : Promise.resolve(stagedNotes)
            : Promise.resolve(null),
        ]);
        items = collectLibraryReadingNotes(
          notePreferences ?? {},
          savedBooks,
          undefined,
          allReadingStates ?? undefined,
          allStagedNotes ?? undefined,
        );
      }
      if (items.length === 0) {
        if (resetConfirmState) {
          resetConfirmState = {
            ...resetConfirmState,
            backupMessage: t('notesBackup.emptyLibrary'),
          };
        }
        return false;
      }
      const bindingRaw = bindingPreferences?.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY);
      let parsedBinding =
        saved && bindingRaw !== undefined ? parseServerIdentityBinding(bindingRaw, saved.id) : null;
      if (!parsedBinding && !saved && bindingRaw !== undefined) {
        const candidateNamespaces = [
          ...new Set(
            items
              .map((item) => parseBookIdCoordinates(item.bookId)?.namespace ?? null)
              .filter((namespace): namespace is string => Boolean(namespace)),
          ),
        ];
        const unverifiedBinding = parseServerIdentityBinding(bindingRaw);
        if (
          unverifiedBinding &&
          !unverifiedBinding.corrupted &&
          (candidateNamespaces.length === 0 ||
            candidateNamespaces.includes(unverifiedBinding.serverId))
        ) {
          parsedBinding = unverifiedBinding;
        }
      }
      const identity =
        parsedBinding &&
        !parsedBinding.corrupted &&
        (parsedBinding.accountKey || parsedBinding.libraryFingerprint.trim())
          ? {
              accountKey: parsedBinding.accountKey,
              libraryFingerprint: parsedBinding.libraryFingerprint,
            }
          : undefined;
      const serverBinding = await createReadingNotesServerBinding(
        saved?.baseUrl ?? 'https://turnleaf.local',
        identity,
      );
      const content = serializeReadingNotesBackup(items, serverBinding);
      let statusMessage = '';
      try {
        const outcome = await exportTextDocument({
          fileName: createNotesExportFileName('json'),
          content,
          mimeType: 'application/json',
        });
        if (outcome.kind === 'saved') {
          statusMessage = t('notesBackup.savedJson', { filename: outcome.fileName });
        } else if (outcome.kind === 'downloaded') {
          statusMessage = t('notesBackup.downloaded');
        }
      } catch {
        const copied = await copyTextWithExecFallback(content);
        statusMessage = copied ? t('notesBackup.copied') : t('notesBackup.readFailed');
      }
      if (statusMessage && resetConfirmState) {
        if (statusMessage === t('notesBackup.readFailed')) {
          resetConfirmState = {
            ...resetConfirmState,
            error: statusMessage,
          };
        } else {
          resetConfirmState = {
            ...resetConfirmState,
            backupMessage: statusMessage,
          };
        }
      }
    } catch (cause) {
      if (resetConfirmState) {
        resetConfirmState = {
          ...resetConfirmState,
          error:
            cause instanceof Error && cause.message === t('notesBackup.error.tooLarge')
              ? cause.message
              : t('notesBackup.readFailed'),
        };
      }
    }
    return false;
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (inlineResetConfirmState && event.key === 'Escape' && !repairing) {
      event.preventDefault();
      closeInlineResetConfirm(true);
    }
  }}
/>

<main
  inert={resetConfirmActive}
  class="px-4 pb-[calc(1.5rem+max(env(safe-area-inset-bottom,0px),var(--safe-area-inset-bottom,0px)))] pt-4"
>
  <div class="alert preset-tonal-error mx-auto flex max-w-lg flex-col gap-3">
    <h1 class="break-words font-serif text-xl" tabindex="-1" data-view-focus use:focusViewEntry>
      {t('app.startupErrorTitle')}
    </h1>
    <p class="break-words" role="alert">
      {t(startupError ?? 'app.error.viewLoadFailed')}
    </p>
    <div class="flex flex-wrap gap-2">
      <button
        class="btn btn-sm btn-multiline min-h-11 preset-filled-error-500 !text-sm"
        type="button"
        onclick={onRetry}
        disabled={repairing}
      >
        {t('common.retry')}
      </button>
      {#if startupError}
        {#if server}
          <button
            class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
            type="button"
            onclick={onEnterAuthKey}
          >
            {t('app.enterAuthKey')}
          </button>
        {:else}
          <button
            class="btn btn-sm btn-multiline min-h-11 preset-tonal-error !text-sm"
            type="button"
            hidden={Boolean(inlineResetConfirmState)}
            disabled={repairing || loadingResetConfirm}
            onclick={(event) => {
              void requestStartupResetConfirm(
                (event.currentTarget as HTMLElement | null) ?? activeElement(),
              );
            }}
          >
            {repairing ? t('app.resetting') : t('app.resetLocalData')}
          </button>
        {/if}
      {/if}
    </div>
    {#if startupError && inlineResetConfirmState}
      <div
        class="min-w-0 rounded-xl border border-[var(--control-border)] p-3 text-left"
        role="region"
        aria-labelledby="startup-inline-reset-confirm-title"
        aria-describedby="startup-inline-reset-confirm-description"
        data-inline-reset-confirm
      >
        <h2
          id="startup-inline-reset-confirm-title"
          class="break-words font-serif text-lg text-surface-950-50"
        >
          {t('app.resetLocalDataConfirmTitle')}
        </h2>
        <p
          id="startup-inline-reset-confirm-description"
          class="mt-1 break-words text-sm text-surface-800-200"
        >
          {t('app.resetLocalDataConfirm')}
        </p>
        <div class="mt-3 flex flex-wrap gap-2">
          <button
            bind:this={inlineResetConfirmCancelRef}
            class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
            type="button"
            disabled={repairing}
            onclick={() => closeInlineResetConfirm(true)}
          >
            {t('common.cancel')}
          </button>
          <button
            class="btn btn-sm btn-multiline min-h-11 preset-filled-error-700-300 !text-sm"
            type="button"
            disabled={repairing}
            onclick={() => {
              closeInlineResetConfirm(false);
              void onRepairLocalData();
            }}
          >
            {repairing ? t('app.resetting') : t('app.resetLocalData')}
          </button>
        </div>
      </div>
    {/if}
    {#if DiagnosticsPanelComponent}
      <DiagnosticsPanelComponent compact kavitaVersion={server?.kavitaVersion} />
    {:else}
      {#await loadDiagnosticsPanel() then { default: DiagnosticsPanelView }}
        <DiagnosticsPanelView compact kavitaVersion={server?.kavitaVersion} />
      {/await}
    {/if}
  </div>
</main>

{#if resetConfirmState && ConfirmDialogComponent}
  {@const activeResetConfirm = resetConfirmState}
  {@const ResetConfirmDialog = ConfirmDialogComponent}
  <ResetConfirmDialog
    bind:this={resetConfirmRef}
    title={t('app.resetLocalDataConfirmTitle')}
    description={t('app.resetLocalDataConfirm')}
    confirmLabel={t('app.resetLocalData')}
    busyLabel={t('app.resetting')}
    secondaryLabel={hasRecoverableStartupNotes ? t('notesBackup.exportBackupFirst') : undefined}
    secondaryBusyLabel={hasRecoverableStartupNotes ? t('notesBackup.exportingBackup') : undefined}
    secondaryTone="surface"
    onSecondary={hasRecoverableStartupNotes ? () => exportStartupRecoveryBackup() : undefined}
    busy={repairing}
    errorMessage={activeResetConfirm.error}
    opener={activeResetConfirm.opener}
    onCancel={closeResetConfirmDialog}
    onConfirm={async () => {
      closeResetConfirmDialog();
      await onRepairLocalData();
    }}
  >
    {#if activeResetConfirm.backupMessage}
      <p class="break-words text-surface-700-300" role="status">
        {activeResetConfirm.backupMessage}
      </p>
    {/if}
  </ResetConfirmDialog>
{/if}
