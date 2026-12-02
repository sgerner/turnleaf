<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import {
    activateModal,
    activeElement,
    canCaptureModalOpener,
    canRestoreFocusTarget,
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
    inert = false,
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
    inert?: boolean | undefined;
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

  let ownerAnchor = $state<HTMLTemplateElement | null>(null);
  let dialogElement = $state<HTMLElement | null>(null);
  let opener: HTMLElement | null = null;
  let capturedDoc: Document | null = null;
  let pendingSnapshot: ModalStateSnapshot | null = null;
  let modalCleanup: (() => void) | null = null;
  let wasOpen = false;
  let destroyed = false;

  function resolveOwnerDocument(): Document | null {
    return (
      dialogElement?.ownerDocument ??
      ownerAnchor?.ownerDocument ??
      initialOpener?.ownerDocument ??
      (typeof document !== 'undefined' ? document : null)
    );
  }

  $effect.pre(() => {
    if (open && !wasOpen) {
      const doc = resolveOwnerDocument();
      capturedDoc = doc;
      const active = activeElement(doc);
      opener =
        initialOpener !== undefined
          ? canCaptureModalOpener(initialOpener, snapshot, { allowDisabled: true })
            ? initialOpener
            : null
          : canCaptureModalOpener(active, snapshot)
            ? active
            : null;
      if (snapshot !== undefined) {
        pendingSnapshot = snapshot;
      } else {
        const snapshotRef =
          opener ??
          (active?.isConnected ? active : null) ??
          (doc ? (doc.querySelector<HTMLElement>('.app-shell, .app-stage') ?? doc.body) : null);
        pendingSnapshot = snapshotModalBackground(snapshotRef, '.app-stage');
      }
    }
  });

  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
      const actualDoc = dialogElement?.ownerDocument ?? resolveOwnerDocument();
      let activeSnapshot = snapshot ?? pendingSnapshot;
      if (actualDoc && actualDoc !== capturedDoc) {
        const active = activeElement(actualDoc);
        if (initialOpener === undefined) {
          opener = canCaptureModalOpener(active, snapshot) ? active : null;
        }
        if (snapshot === undefined) {
          const snapshotRef =
            opener ??
            (active?.isConnected ? active : null) ??
            actualDoc.querySelector<HTMLElement>('.app-shell, .app-stage') ??
            actualDoc.body;
          activeSnapshot = snapshotModalBackground(snapshotRef, '.app-stage');
        }
      }
      capturedDoc = actualDoc;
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
      const doc =
        closingDialog?.ownerDocument ??
        previousOpener?.ownerDocument ??
        capturedDoc ??
        resolveOwnerDocument();
      capturedDoc = null;
      const cleanup = modalCleanup;
      modalCleanup = null;
      untrack(() => {
        deactivateModal(cleanup, closingDialog);
        if (canRestoreFocus && !canRestoreFocus()) return;
        void tick().then(() => {
          if (destroyed || open || (canRestoreFocus && !canRestoreFocus())) return;
          const currentActive = activeElement(doc);
          if (
            currentActive &&
            (!closingDialog || !closingDialog.contains(currentActive)) &&
            canRestoreFocusTarget(currentActive)
          ) {
            onAfterClose?.();
            return;
          }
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
    capturedDoc = null;
    opener = null;
  });
</script>

<template bind:this={ownerAnchor}></template>

{#if open}
  <div
    class="fixed inset-0 grid place-items-center overflow-y-auto p-4 {backdropClass}"
    role="presentation"
    {inert}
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
