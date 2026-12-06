<script lang="ts">
  import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import {
    activeElement,
    focusFirstElement,
    focusModal,
    restoreModalFocus,
    trapModalKeydown,
  } from '../a11y/modal-focus';
  import { t } from '../i18n/index.svelte';

  let {
    title,
    description,
    confirmLabel,
    cancelLabel,
    secondaryLabel = undefined,
    secondaryBusyLabel = undefined,
    secondaryTone = 'danger',
    secondaryDisabled = false,
    tone = 'danger',
    busy = false,
    submitting = $bindable(false),
    busyLabel,
    confirmDisabled = false,
    errorMessage = undefined,
    opener = undefined,
    fallbackFocus = undefined,
    inert = false,
    dialogElement = $bindable<HTMLElement | null>(null),
    zIndexClass = 'z-60',
    onConfirm,
    onSecondary = undefined,
    onCancel,
    children,
  }: {
    title: string;
    description: string;
    confirmLabel: string;
    cancelLabel?: string | undefined;
    secondaryLabel?: string | undefined;
    secondaryBusyLabel?: string | undefined;
    secondaryTone?: 'danger' | 'primary' | 'surface' | undefined;
    secondaryDisabled?: boolean | undefined;
    tone?: 'danger' | 'primary';
    busy?: boolean;
    submitting?: boolean | undefined;
    busyLabel?: string | undefined;
    confirmDisabled?: boolean | undefined;
    errorMessage?: string | undefined;
    opener?: HTMLElement | null | undefined;
    fallbackFocus?: HTMLElement | null | (() => HTMLElement | null) | undefined;
    inert?: boolean | undefined;
    dialogElement?: HTMLElement | null | undefined;
    zIndexClass?: 'z-40' | 'z-60' | undefined;
    onConfirm: () => boolean | void | Promise<boolean | void>;
    onSecondary?: (() => boolean | void | Promise<boolean | void>) | undefined;
    onCancel: () => void;
    children?: Snippet | undefined;
  } = $props();

  const dialogId = $props.id();
  const titleId = `${dialogId}-title`;
  const descriptionId = `${dialogId}-description`;

  let confirmationFailed = $state(false);
  let activeAction = $state<'confirm' | 'secondary' | null>(null);
  let confirmButton = $state<HTMLButtonElement | null>(null);
  let confirmed = false;
  let activeSubmission = 0;
  const capturedOpener = untrack(() => (opener !== undefined ? opener : activeElement()));

  const isBusy = $derived(busy || submitting);
  const resolvedCancelLabel = $derived(cancelLabel ?? t('common.cancel'));
  const visibleError = $derived(
    isBusy ? '' : errorMessage || (confirmationFailed ? t('confirm.errorFailed') : ''),
  );

  function focusDialogInitial(): void {
    if (!dialogElement) return;
    if (tone === 'primary' && confirmButton && !confirmButton.disabled) {
      confirmButton.focus();
      return;
    }
    focusFirstElement(dialogElement);
  }

  onMount(() => {
    if (dialogElement) focusDialogInitial();
    else
      focusModal(
        () => dialogElement,
        () => (tone === 'primary' ? confirmButton : null),
      );
  });

  onDestroy(() => {
    activeSubmission += 1;
    if (submitting) submitting = false;
    activeAction = null;
    if (!confirmed) {
      restoreModalFocus(capturedOpener, fallbackFocus);
    }
  });

  function handleCancel(): void {
    if (isBusy) return;
    confirmed = false;
    onCancel();
  }

  export function requestCancel(): void {
    handleCancel();
  }

  async function runAction(
    kind: 'confirm' | 'secondary',
    handler: () => boolean | void | Promise<boolean | void>,
  ): Promise<void> {
    const submissionId = ++activeSubmission;
    confirmed = true;
    activeAction = kind;
    submitting = true;
    confirmationFailed = false;
    try {
      const pending = handler();
      const result =
        pending && typeof (pending as PromiseLike<boolean | void>).then === 'function'
          ? await pending
          : pending;
      if (result === false && submissionId === activeSubmission) {
        confirmed = false;
      }
    } catch {
      if (submissionId === activeSubmission) {
        confirmed = false;
        confirmationFailed = true;
      }
    } finally {
      if (submissionId === activeSubmission) {
        submitting = false;
        activeAction = null;
        if (!confirmed) {
          await tick();
          if (
            submissionId === activeSubmission &&
            !isBusy &&
            dialogElement?.isConnected &&
            !dialogElement.contains(activeElement())
          ) {
            focusDialogInitial();
          }
        }
      }
    }
  }

  async function handleConfirm(): Promise<void> {
    if (isBusy || confirmDisabled) return;
    await runAction('confirm', onConfirm);
  }

  async function handleSecondary(): Promise<void> {
    if (isBusy || secondaryDisabled || !onSecondary) return;
    await runAction('secondary', onSecondary);
  }
</script>

<div
  class="confirm-dialog-backdrop pointer-events-auto fixed inset-0 {zIndexClass} grid place-items-center bg-black/55"
  role="presentation"
  {inert}
  in:fade={{ duration: 120 }}
  onclick={(event) => {
    if (event.target === event.currentTarget) handleCancel();
  }}
>
  <div
    bind:this={dialogElement}
    class="card preset-filled-surface-50-950 preset-outlined-surface-300-700 max-h-full w-full max-w-sm min-w-0 overflow-y-auto p-5 break-words shadow-2xl"
    role="alertdialog"
    aria-modal="true"
    aria-labelledby={titleId}
    aria-describedby={descriptionId}
    tabindex="-1"
    onkeydown={(event) => {
      if (dialogElement) trapModalKeydown(event, dialogElement, handleCancel);
    }}
    in:fly={{ y: 12, duration: 150 }}
  >
    <h2 id={titleId} class="font-serif text-xl leading-snug text-surface-950-50">
      {title}
    </h2>
    <div id={descriptionId} class="mt-3 grid gap-2 text-sm text-surface-700-300">
      <p>{description}</p>
      {#if visibleError}
        <p class="text-error-700-300" role="alert">{visibleError}</p>
      {/if}
      {#if children}
        {@render children()}
      {/if}
    </div>
    <div class="mt-5 flex flex-wrap justify-end gap-2">
      <button
        class="btn preset-tonal-surface min-h-11 min-w-11 max-w-full text-center whitespace-normal"
        type="button"
        disabled={isBusy}
        onclick={handleCancel}
      >
        {resolvedCancelLabel}
      </button>
      {#if secondaryLabel && onSecondary}
        <button
          class="btn min-h-11 min-w-11 max-w-full text-center whitespace-normal {secondaryTone ===
          'primary'
            ? 'preset-filled-primary-700-300'
            : secondaryTone === 'surface'
              ? 'preset-tonal-surface'
              : 'preset-tonal-error'}"
          type="button"
          disabled={isBusy || secondaryDisabled}
          onclick={() => void handleSecondary()}
        >
          {isBusy && activeAction === 'secondary' && secondaryBusyLabel
            ? secondaryBusyLabel
            : secondaryLabel}
        </button>
      {/if}
      <button
        bind:this={confirmButton}
        class="btn min-h-11 min-w-11 max-w-full text-center whitespace-normal {tone === 'primary'
          ? 'preset-filled-primary-700-300'
          : 'preset-filled-error-700-300'}"
        type="button"
        disabled={isBusy || confirmDisabled}
        onclick={() => void handleConfirm()}
      >
        {isBusy && (activeAction === 'confirm' || !activeAction) && busyLabel
          ? busyLabel
          : confirmLabel}
      </button>
    </div>
  </div>
</div>

<style>
  .confirm-dialog-backdrop {
    grid-template-rows: minmax(0, 1fr);
    padding-top: max(1rem, env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
    padding-right: max(1rem, env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    padding-bottom: max(1rem, env(safe-area-inset-bottom, 0px), var(--safe-area-inset-bottom, 0px));
    padding-left: max(1rem, env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
  }
</style>
