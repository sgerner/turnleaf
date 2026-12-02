<script lang="ts">
  import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import {
    activateModal,
    activeElement,
    deactivateModal,
    focusFirstElement,
    focusModal,
    restoreModalFocus,
    snapshotModalBackground,
    trapModalKeydown,
    type ModalStateSnapshot,
  } from '../a11y/modal-focus';
  import { t } from '../i18n/index.svelte';

  let {
    title,
    description,
    confirmLabel,
    cancelLabel,
    tone = 'danger',
    busy = false,
    submitting = $bindable(false),
    busyLabel,
    confirmDisabled = false,
    errorMessage = undefined,
    snapshot = undefined,
    opener = undefined,
    fallbackFocus = undefined,
    inert = false,
    dialogElement = $bindable<HTMLElement | null>(null),
    zIndexClass = 'z-60',
    onConfirm,
    onCancel,
    children,
  }: {
    title: string;
    description: string;
    confirmLabel: string;
    cancelLabel?: string | undefined;
    tone?: 'danger' | 'primary';
    busy?: boolean;
    submitting?: boolean | undefined;
    busyLabel?: string | undefined;
    confirmDisabled?: boolean | undefined;
    errorMessage?: string | undefined;
    snapshot?: ModalStateSnapshot | null | undefined;
    opener?: HTMLElement | null | undefined;
    fallbackFocus?: HTMLElement | null | (() => HTMLElement | null) | undefined;
    inert?: boolean | undefined;
    dialogElement?: HTMLElement | null | undefined;
    zIndexClass?: 'z-40' | 'z-60' | undefined;
    onConfirm: () => boolean | void | Promise<boolean | void>;
    onCancel: () => void;
    children?: Snippet | undefined;
  } = $props();

  const dialogId = $props.id();
  const titleId = `${dialogId}-title`;
  const descriptionId = `${dialogId}-description`;

  let confirmationFailed = $state(false);
  let confirmed = false;
  let activeSubmission = 0;
  let modalCleanup: (() => void) | null = null;
  const capturedOpener = untrack(() =>
    opener !== undefined ? opener : activeElement(dialogElement?.ownerDocument),
  );
  const initialSnapshot = untrack(() =>
    snapshot !== undefined
      ? snapshot
      : snapshotModalBackground(
          capturedOpener ??
            (typeof document !== 'undefined'
              ? (document.querySelector<HTMLElement>('.app-shell, .app-stage') ?? document.body)
              : null),
          '.app-stage',
        ),
  );

  const isBusy = $derived(busy || submitting);
  const resolvedCancelLabel = $derived(cancelLabel ?? t('common.cancel'));
  const visibleError = $derived(
    isBusy ? '' : errorMessage || (confirmationFailed ? t('confirm.errorFailed') : ''),
  );

  onMount(() => {
    if (dialogElement) {
      modalCleanup = activateModal(
        dialogElement,
        modalCleanup,
        '.app-stage',
        !inert,
        initialSnapshot,
      );
    } else {
      focusModal(() => dialogElement);
    }
  });

  onDestroy(() => {
    activeSubmission += 1;
    if (submitting) submitting = false;
    deactivateModal(modalCleanup, dialogElement);
    modalCleanup = null;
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

  async function handleConfirm(): Promise<void> {
    if (isBusy || confirmDisabled) return;
    const submissionId = ++activeSubmission;
    confirmed = true;
    submitting = true;
    confirmationFailed = false;
    try {
      const result = await onConfirm();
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
        if (!confirmed) {
          await tick();
          if (
            submissionId === activeSubmission &&
            !isBusy &&
            dialogElement?.isConnected &&
            !dialogElement.contains(activeElement(dialogElement.ownerDocument))
          ) {
            focusFirstElement(dialogElement);
          }
        }
      }
    }
  }
</script>

<div
  class="pointer-events-auto fixed inset-0 {zIndexClass} grid place-items-center bg-black/55 p-4"
  role="presentation"
  {inert}
  in:fade={{ duration: 120 }}
  onclick={(event) => {
    if (event.target === event.currentTarget) handleCancel();
  }}
>
  <div
    bind:this={dialogElement}
    class="card preset-filled-surface-50-950 preset-outlined-surface-300-700 max-h-[calc(100dvh-2rem)] w-full max-w-sm min-w-0 overflow-y-auto p-5 break-words shadow-2xl"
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
      <button
        class="btn min-h-11 min-w-11 max-w-full text-center whitespace-normal {tone === 'primary'
          ? 'preset-filled-primary-700-300'
          : 'preset-filled-error-700-300'}"
        type="button"
        disabled={isBusy || confirmDisabled}
        onclick={() => void handleConfirm()}
      >
        {isBusy && busyLabel ? busyLabel : confirmLabel}
      </button>
    </div>
  </div>
</div>
