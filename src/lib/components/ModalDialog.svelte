<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { activeElement, focusModal, restoreFocus, trapModalKeydown } from '../a11y/modal-focus';

  let {
    open,
    labelledBy,
    describedBy = undefined,
    role = 'dialog',
    inert = false,
    maxWidthClass = 'max-w-md',
    panelClass = 'p-4 sm:p-6',
    backdropClass = 'z-40 bg-black/50',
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
    onClose: () => void;
    onAfterClose?: (() => void) | undefined;
    children: Snippet;
  } = $props();

  let dialogElement = $state<HTMLElement | null>(null);
  let opener: HTMLElement | null = null;
  let wasOpen = false;

  $effect.pre(() => {
    if (open && !wasOpen) {
      opener = activeElement();
    }
  });

  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
      untrack(() => {
        focusModal(() => (open ? dialogElement : null));
      });
    } else if (!open && wasOpen) {
      wasOpen = false;
      const previousOpener = opener;
      opener = null;
      untrack(() => {
        void tick().then(() => {
          restoreFocus(previousOpener);
          onAfterClose?.();
        });
      });
    }
  });

  onDestroy(() => {
    opener = null;
  });
</script>

{#if open}
  <div
    class="modal-dialog-backdrop fixed inset-0 grid place-items-center overflow-y-auto {backdropClass}"
    role="presentation"
    {inert}
    transition:fade
    onclick={(event) => event.target === event.currentTarget && onClose()}
  >
    <div
      bind:this={dialogElement}
      class="modal-dialog-panel card preset-filled-surface-50-950 relative min-w-0 w-full {maxWidthClass} overflow-x-hidden overflow-y-auto overscroll-contain shadow-2xl {panelClass}"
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

<style>
  .modal-dialog-backdrop {
    padding: max(1rem, var(--safe-top, 0px)) max(1rem, var(--safe-right, 0px))
      max(1rem, var(--safe-bottom, 0px)) max(1rem, var(--safe-left, 0px));
  }

  .modal-dialog-panel {
    max-height: min(calc(100dvh - 2rem), 100%);
  }
</style>
