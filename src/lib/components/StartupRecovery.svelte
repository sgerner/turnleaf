<script module lang="ts">
  import {
    executeStartupRecoveryBackup,
    probeStartupRecoverableNotes,
  } from '../reader/startup-recovery';
  import type ConfirmDialogComponentType from './ConfirmDialog.svelte';
  import type DiagnosticsPanelComponentType from './DiagnosticsPanel.svelte';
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

  export async function probeRecoverableStartupNotes(): Promise<ReadingNotesBookBackup[] | null> {
    const notes = await probeStartupRecoverableNotes();
    if (notes?.length) await preloadConfirmDialog();
    return notes;
  }
</script>

<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { activeElement, focusViewEntry } from '../a11y/modal-focus';
  import type { ServerConfig } from '../database/database';
  import { t, type MessageKey } from '../i18n/index.svelte';
  import type { RegisterBackHandler } from '../native/back-button';
  import {
    subscribeRestoredTransfer,
    type RestoredTransferEvent,
  } from '../native/restored-transfer';

  import type { BackupAppPreferences } from '../reader/notes-backup';

  let {
    startupError,
    server,
    repairing,
    recoverableStartupNotes,
    getFallbackAppPreferences,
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
    getFallbackAppPreferences: () => Partial<BackupAppPreferences>;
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
  let startupRestoredExportStatus = $state<string | null>(null);
  let startupRestoredExportError = $state<string | null>(null);
  let startupRestoredExportCanRetryBackup = $state(false);
  let startupBackupActionBusy = $state(false);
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

  function handleStartupRestoredTransferEvent(event: RestoredTransferEvent): void {
    if (destroyed || !startupError) return;
    if (event.methodName === 'importJsonDocument') return;

    if (event.success) {
      if (!event.data.exported) {
        return;
      }
      let status: string;
      if (event.methodName === 'exportText') {
        const filename = event.data.fileName || 'turnleaf-diagnostics.txt';
        status = t('diagnostics.savedToDocuments', { filename });
      } else if (
        event.methodName === 'exportMarkdown' ||
        (event.data.fileName && /\.md$/i.test(event.data.fileName))
      ) {
        const filename = event.data.fileName || 'turnleaf-notes.md';
        status = t('notesBackup.savedMarkdown', { filename });
      } else {
        const filename = event.data.fileName || 'turnleaf-notes-backup.json';
        status = t('notesBackup.savedJson', { filename });
      }
      startupRestoredExportError = null;
      startupRestoredExportCanRetryBackup = false;
      startupRestoredExportStatus = status;
      if (resetConfirmState && event.methodName !== 'exportText') {
        resetConfirmState = {
          ...resetConfirmState,
          error: undefined,
          backupMessage: status,
        };
      }
      return;
    }

    startupRestoredExportStatus = null;
    if (event.methodName === 'exportText') {
      startupRestoredExportCanRetryBackup = false;
      startupRestoredExportError = t('diagnostics.exportFailed');
      return;
    }

    const failureMessage = t('notesBackup.exportFailed');
    startupRestoredExportCanRetryBackup = true;
    startupRestoredExportError = failureMessage;
    if (resetConfirmState) {
      resetConfirmState = {
        ...resetConfirmState,
        backupMessage: undefined,
        error: failureMessage,
      };
    }
  }

  $effect(() => {
    if (!startupError || destroyed) return;
    const unsubscribe = subscribeRestoredTransfer(handleStartupRestoredTransferEvent);
    return () => {
      unsubscribe();
    };
  });

  async function runStartupRecoveryBackup(options: {
    mode: 'export' | 'copy';
    target: 'dialog' | 'startup';
  }): Promise<boolean> {
    const { mode, target } = options;
    if (target === 'dialog') {
      if (!resetConfirmState) return false;
      resetConfirmState = {
        ...resetConfirmState,
        error: undefined,
        backupMessage: undefined,
      };
    } else {
      if (startupBackupActionBusy || destroyed) return false;
      startupBackupActionBusy = true;
      startupRestoredExportStatus = null;
    }
    try {
      const result = await executeStartupRecoveryBackup({
        mode,
        fallbackNotes: recoverableStartupNotes,
        fallbackAppPreferences: getFallbackAppPreferences(),
      });
      if (destroyed) return false;
      if (result.error) {
        if (target === 'dialog') {
          if (resetConfirmState) {
            resetConfirmState = { ...resetConfirmState, error: result.error };
          }
        } else {
          startupRestoredExportError = result.error;
          startupRestoredExportCanRetryBackup = true;
        }
      } else if (result.statusMessage) {
        if (target === 'dialog') {
          if (resetConfirmState) {
            resetConfirmState = { ...resetConfirmState, backupMessage: result.statusMessage };
          }
        } else {
          startupRestoredExportError = null;
          startupRestoredExportCanRetryBackup = false;
          startupRestoredExportStatus = result.statusMessage;
        }
      }
    } catch {
      if (destroyed) return false;
      const errorText = t('notesBackup.readFailed');
      if (target === 'dialog') {
        if (resetConfirmState) {
          resetConfirmState = { ...resetConfirmState, error: errorText };
        }
      } else {
        startupRestoredExportError = errorText;
        startupRestoredExportCanRetryBackup = true;
      }
    } finally {
      if (target === 'startup') {
        startupBackupActionBusy = false;
      }
    }
    return false;
  }

  async function exportStartupRecoveryBackup(): Promise<boolean> {
    return runStartupRecoveryBackup({ mode: 'export', target: 'dialog' });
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
    {#if startupRestoredExportStatus}
      <p
        class="break-words text-sm text-surface-700-300"
        role="status"
        data-startup-restored-export-status
      >
        {startupRestoredExportStatus}
      </p>
    {/if}
    {#if startupRestoredExportError}
      <div
        class="flex flex-col gap-2 rounded-lg border border-error-500/40 bg-error-500/10 p-3"
        data-startup-restored-export-error
      >
        <p class="break-words text-sm" role="alert">{startupRestoredExportError}</p>
        {#if startupRestoredExportCanRetryBackup}
          <div class="flex flex-wrap gap-2">
            <button
              class="btn btn-sm btn-multiline min-h-11 preset-filled-surface-500 !text-sm"
              type="button"
              disabled={repairing || startupBackupActionBusy}
              onclick={() => void runStartupRecoveryBackup({ mode: 'export', target: 'startup' })}
            >
              {startupBackupActionBusy
                ? t('notesBackup.exportingBackup')
                : t('notesBackup.exportJsonBackup')}
            </button>
            <button
              class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
              type="button"
              disabled={repairing || startupBackupActionBusy}
              onclick={() => void runStartupRecoveryBackup({ mode: 'copy', target: 'startup' })}
            >
              {t('notesBackup.copyJsonBackup')}
            </button>
          </div>
        {/if}
      </div>
    {/if}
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
