<script lang="ts">
  import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
  import {
    activeElement,
    focusFirstElement,
    focusModal,
    observeScrollableRegion,
    restoreModalFocus,
    trapModalKeydown,
  } from '../a11y/modal-focus';
  import { motionFade, motionFly } from '../a11y/motion';
  import { forwardDialogScrollKey } from '../a11y/stage-scroll';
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
  let cancelButton = $state<HTMLButtonElement | null>(null);
  let confirmButton = $state<HTMLButtonElement | null>(null);
  let bodyElement = $state<HTMLDivElement | null>(null);
  let confirmed = false;
  let activeSubmission = 0;
  const capturedOpener = untrack(() => (opener !== undefined ? opener : activeElement()));

  const isBusy = $derived(busy || submitting);
  const resolvedCancelLabel = $derived(cancelLabel ?? t('common.cancel'));
  const visibleError = $derived(
    isBusy ? '' : errorMessage || (confirmationFailed ? t('confirm.errorFailed') : ''),
  );

  function resolveInitialDialogButton(): HTMLButtonElement | null {
    if (tone === 'primary' && confirmButton && !confirmButton.disabled) {
      return confirmButton;
    }
    if (cancelButton && !cancelButton.disabled) {
      return cancelButton;
    }
    return dialogElement?.querySelector<HTMLButtonElement>('button:not([disabled])') ?? null;
  }

  function focusDialogInitial(): void {
    if (!dialogElement) return;
    if (bodyElement) bodyElement.scrollTop = 0;
    const initialButton = resolveInitialDialogButton();
    if (initialButton) {
      initialButton.focus({ preventScroll: true });
      return;
    }
    focusFirstElement(dialogElement, { preventScroll: true });
  }

  onMount(() => {
    if (dialogElement) focusDialogInitial();
    else
      focusModal(
        () => dialogElement,
        () => {
          if (bodyElement) bodyElement.scrollTop = 0;
          return resolveInitialDialogButton();
        },
        { preventScroll: true },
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
  in:motionFade={{ duration: 120 }}
  onclick={(event) => {
    if (event.target === event.currentTarget) handleCancel();
  }}
>
  <div
    bind:this={dialogElement}
    class="confirm-dialog-card card preset-filled-surface-50-950 preset-outlined-surface-300-700 flex max-h-full w-full max-w-sm min-w-0 flex-col overflow-hidden break-words shadow-2xl"
    role="alertdialog"
    aria-modal="true"
    aria-labelledby={titleId}
    aria-describedby={descriptionId}
    tabindex="-1"
    onkeydown={(event) => {
      if (dialogElement) {
        trapModalKeydown(event, dialogElement, handleCancel);
        forwardDialogScrollKey(event, bodyElement);
      }
    }}
    in:motionFly={{ y: 12, duration: 150 }}
  >
    <div class="confirm-dialog-header shrink-0">
      <h2
        id={titleId}
        class="min-w-0 font-serif text-xl leading-snug text-surface-950-50 [overflow-wrap:anywhere]"
      >
        {title}
      </h2>
    </div>
    <div
      bind:this={bodyElement}
      class="confirm-dialog-body relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
      use:observeScrollableRegion={{ labelledBy: titleId }}
    >
      <div
        id={descriptionId}
        class="confirm-dialog-content grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 text-sm text-surface-700-300 [overflow-wrap:anywhere]"
      >
        <p class="min-w-0 [overflow-wrap:anywhere]">{description}</p>
        {#if visibleError}
          <p class="min-w-0 text-error-700-300 [overflow-wrap:anywhere]" role="alert">
            {visibleError}
          </p>
        {/if}
        {#if children}
          {@render children()}
        {/if}
      </div>
      <div
        class="confirm-dialog-footer preset-filled-surface-50-950 flex flex-wrap justify-end gap-2"
      >
        <button
          bind:this={cancelButton}
          class="btn preset-tonal-surface min-h-11 min-w-11 max-w-full text-center whitespace-normal [overflow-wrap:anywhere]"
          type="button"
          disabled={isBusy}
          onclick={handleCancel}
        >
          {resolvedCancelLabel}
        </button>
        {#if secondaryLabel && onSecondary}
          <button
            class="btn min-h-11 min-w-11 max-w-full text-center whitespace-normal [overflow-wrap:anywhere] {secondaryTone ===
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
          class="btn min-h-11 min-w-11 max-w-full text-center whitespace-normal [overflow-wrap:anywhere] {tone ===
          'primary'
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
</div>

<style>
  .confirm-dialog-backdrop {
    --dialog-inset-top: max(env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
    --dialog-inset-right: max(env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    --dialog-inset-bottom: max(
      env(safe-area-inset-bottom, 0px),
      var(--safe-area-inset-bottom, 0px)
    );
    --dialog-inset-left: max(env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
    grid-template-rows: minmax(0, 1fr);
    padding: max(16px, var(--dialog-inset-top)) max(16px, var(--dialog-inset-right))
      max(16px, var(--dialog-inset-bottom)) max(16px, var(--dialog-inset-left));
  }

  .confirm-dialog-card {
    max-height: 88vh;
    max-height: 88dvh;
  }

  .confirm-dialog-header {
    padding: 20px 20px 12px;
  }

  .confirm-dialog-body {
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scroll-padding-block: 8px;
    border-bottom-left-radius: inherit;
    border-bottom-right-radius: inherit;
  }

  .confirm-dialog-content {
    padding: 0 20px 12px;
  }

  .confirm-dialog-content > :global(*) {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .confirm-dialog-footer {
    position: sticky;
    bottom: 0;
    padding: 12px 20px 20px;
  }

  .confirm-dialog-body:global([data-scroll-fade-bottom='true']) .confirm-dialog-footer {
    box-shadow: 0 -10px 10px -8px var(--scrollable-region-fade-color);
  }

  @media (max-width: 25rem) {
    .confirm-dialog-backdrop {
      padding-inline-start: max(12px, var(--dialog-inset-left));
      padding-inline-end: max(12px, var(--dialog-inset-right));
    }

    .confirm-dialog-header {
      padding: 16px 16px 10px;
    }

    .confirm-dialog-content {
      padding: 0 16px 10px;
    }

    .confirm-dialog-footer {
      position: static;
      padding: 10px 16px 16px;
      box-shadow: none;
    }
  }

  @media (max-height: 30rem) {
    .confirm-dialog-backdrop {
      padding: max(6px, var(--dialog-inset-top)) max(12px, var(--dialog-inset-right))
        max(6px, var(--dialog-inset-bottom)) max(12px, var(--dialog-inset-left));
    }

    .confirm-dialog-card {
      max-height: 100%;
    }

    .confirm-dialog-header {
      padding: 8px 16px;
    }

    .confirm-dialog-header :global(h2) {
      font-size: 1.25rem;
      line-height: 1.25;
    }

    .confirm-dialog-content {
      padding: 0 16px 8px;
    }

    .confirm-dialog-footer {
      padding: 8px 16px 12px;
    }
  }

  @media (max-height: 24rem) {
    .confirm-dialog-backdrop {
      padding: max(4px, var(--dialog-inset-top)) max(8px, var(--dialog-inset-right))
        max(4px, var(--dialog-inset-bottom)) max(8px, var(--dialog-inset-left));
    }

    .confirm-dialog-card {
      max-height: 100%;
    }

    .confirm-dialog-header {
      padding: 6px 12px;
    }

    .confirm-dialog-content {
      padding: 0 12px 8px;
    }

    .confirm-dialog-footer {
      position: static;
      padding: 8px 12px 12px;
      box-shadow: none;
    }
  }
</style>
