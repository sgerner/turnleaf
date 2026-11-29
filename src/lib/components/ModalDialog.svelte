<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import {
    activateModal,
    activeElement,
    deactivateModal,
    restoreFocus,
    snapshotModalBackground,
    trapModalKeydown,
    type ModalStateSnapshot,
  } from '../a11y/modal-focus';

  let {
    open,
    labelledBy,
    describedBy = undefined,
    role = 'dialog',
    maxWidthClass = 'max-w-md',
    panelClass = 'p-4 sm:p-6',
    backdropClass = 'z-40 bg-black/50',
    snapshot = undefined,
    initialOpener = undefined,
    fallbackFocus = undefined,
    canRestoreFocus = undefined,
    onClose,
    onAfterClose = undefined,
    children,
  }: {
    open: boolean;
    labelledBy: string;
    describedBy?: string | undefined;
    role?: 'dialog' | 'alertdialog';
    maxWidthClass?: string;
    panelClass?: string;
    backdropClass?: string;
    snapshot?: ModalStateSnapshot | null | undefined;
    initialOpener?: HTMLElement | null | undefined;
    fallbackFocus?: (() => HTMLElement | null) | undefined;
    canRestoreFocus?: (() => boolean) | undefined;
    onClose: () => void;
    onAfterClose?: (() => void) | undefined;
    children: Snippet;
  } = $props();

  let dialogElement = $state<HTMLElement | null>(null);
  let opener: HTMLElement | null = null;
  let pendingSnapshot: ModalStateSnapshot | null = null;
  let modalCleanup: (() => void) | null = null;
  let wasOpen = false;
  let destroyed = false;

  $effect.pre(() => {
    if (open && !wasOpen) {
      const active = activeElement();
      const activeUnavailable =
        !active ||
        active === document.body ||
        Boolean(active.closest('[inert], [aria-hidden="true"]'));
      opener = activeUnavailable && initialOpener ? initialOpener : active;
      if (snapshot !== undefined) {
        pendingSnapshot = snapshot;
      } else {
        const snapshotRef =
          (opener?.isConnected ? opener : null) ??
          (active?.isConnected ? active : null) ??
          (typeof document !== 'undefined'
            ? (document.querySelector<HTMLElement>('.app-shell, .app-stage') ?? document.body)
            : null);
        pendingSnapshot = snapshotModalBackground(snapshotRef, '.app-stage');
      }
    }
  });

  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
      const activeSnapshot = snapshot ?? pendingSnapshot;
      pendingSnapshot = null;
      untrack(() => {
        void tick().then(() => {
          if (destroyed || !open || !dialogElement) return;
          modalCleanup = activateModal(
            dialogElement,
            modalCleanup,
            '.app-stage',
            true,
            activeSnapshot,
          );
        });
      });
    } else if (!open && wasOpen) {
      wasOpen = false;
      pendingSnapshot = null;
      const previousOpener = opener;
      opener = null;
      const closingDialog = dialogElement;
      const cleanup = modalCleanup;
      modalCleanup = null;
      untrack(() => {
        deactivateModal(cleanup, closingDialog);
        if (canRestoreFocus && !canRestoreFocus()) return;
        void tick().then(() => {
          if (destroyed || (canRestoreFocus && !canRestoreFocus())) return;
          restoreFocus(previousOpener, fallbackFocus?.() ?? null);
          onAfterClose?.();
        });
      });
    }
  });

  onDestroy(() => {
    destroyed = true;
    deactivateModal(modalCleanup, dialogElement);
    modalCleanup = null;
    pendingSnapshot = null;
    opener = null;
  });
</script>

{#if open}
  <div
    class="fixed inset-0 grid place-items-center overflow-y-auto p-4 {backdropClass}"
    role="presentation"
    transition:fade
    onclick={(event) => event.target === event.currentTarget && onClose()}
  >
    <div
      bind:this={dialogElement}
      class="card preset-filled-surface-50-950 relative max-h-[calc(100dvh-2rem)] min-w-0 w-full {maxWidthClass} overflow-x-hidden overflow-y-auto overscroll-contain shadow-2xl {panelClass}"
      {role}
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      tabindex="-1"
      onkeydown={(event) => dialogElement && trapModalKeydown(event, dialogElement, onClose)}
      transition:fly={{ y: 16, duration: 150 }}
    >
      {@render children()}
    </div>
  </div>
{/if}
