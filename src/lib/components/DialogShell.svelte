<script lang="ts">
  import type { Snippet } from 'svelte';
  import { observeScrollableRegion, trapModalKeydown } from '../a11y/modal-focus';
  import { motionFade, motionFly } from '../a11y/motion';
  import { forwardDialogScrollKey } from '../a11y/stage-scroll';

  type DialogWidth = 'sm' | 'md' | 'lg';
  type DialogVariant = 'center' | 'reader-sheet';

  const WIDTH_CLASSES: Record<DialogWidth, string> = {
    sm: 'max-w-sm',
    md: 'max-w-md',
    lg: 'max-w-[30rem]',
  };

  let {
    id,
    labelledBy,
    ariaDescribedBy,
    width,
    variant = 'center',
    onClose,
    inert = false,
    scrollableBodyFocus = true,
    onDialogFocusIn,
    onDialogKeydown,
    onBodyScroll,
    onOutroEnd,
    dialogElement = $bindable<HTMLElement | null>(null),
    bodyElement = $bindable<HTMLElement | null>(null),
    header,
    children,
  }: {
    id?: string | undefined;
    labelledBy: string;
    ariaDescribedBy?: string | undefined;
    width?: DialogWidth | undefined;
    variant?: DialogVariant | undefined;
    onClose: () => void;
    inert?: boolean | undefined;
    scrollableBodyFocus?: boolean | undefined;
    onDialogFocusIn?: ((event: FocusEvent) => void) | undefined;
    onDialogKeydown?: ((event: KeyboardEvent) => void) | undefined;
    onBodyScroll?:
      ((event: UIEvent & { currentTarget: EventTarget & HTMLDivElement }) => void) | undefined;
    onOutroEnd?: (() => void) | undefined;
    dialogElement?: HTMLElement | null;
    bodyElement?: HTMLElement | null;
    header: Snippet;
    children: Snippet;
  } = $props();

  const isReaderSheet = $derived(variant === 'reader-sheet');
  const resolvedWidth = $derived(width ?? (isReaderSheet ? 'lg' : 'md'));
</script>

<div
  class={isReaderSheet
    ? 'dialog-backdrop dialog-backdrop-reader-sheet'
    : 'dialog-backdrop fixed inset-0 z-50 grid place-items-center bg-black/55 p-4'}
  role="presentation"
  {inert}
  transition:motionFade={{ duration: isReaderSheet ? 120 : 150 }}
  onclick={(event) => event.target === event.currentTarget && onClose()}
>
  <div
    {id}
    bind:this={dialogElement}
    class="dialog-card card preset-filled-surface-50-950 relative flex min-w-0 w-full {WIDTH_CLASSES[
      resolvedWidth
    ]} flex-col overflow-hidden {isReaderSheet ? 'dialog-card-reader-sheet' : 'shadow-2xl'}"
    role="dialog"
    aria-modal="true"
    aria-labelledby={labelledBy}
    aria-describedby={ariaDescribedBy}
    tabindex="-1"
    onfocusin={onDialogFocusIn}
    onkeydown={(event) => {
      onDialogKeydown?.(event);
      trapModalKeydown(event, event.currentTarget, onClose);
      forwardDialogScrollKey(
        event,
        bodyElement ?? event.currentTarget.querySelector<HTMLElement>('.dialog-body'),
      );
    }}
    transition:motionFly={{ y: isReaderSheet ? 12 : 16, duration: 150 }}
    onoutroend={onOutroEnd}
  >
    <div class="dialog-header shrink-0 {isReaderSheet ? 'px-5 pb-3 pt-5' : 'px-6 pb-3 pt-6'}">
      {@render header()}
    </div>
    <div
      bind:this={bodyElement}
      class="dialog-body relative min-w-0 flex-1 min-h-0 overflow-x-hidden overflow-y-auto {isReaderSheet
        ? 'px-5 pb-5'
        : 'px-6 pb-6'}"
      use:observeScrollableRegion={{ enabled: scrollableBodyFocus, labelledBy }}
      onscroll={onBodyScroll}
    >
      {@render children()}
    </div>
  </div>
</div>

<style>
  .dialog-backdrop {
    --dialog-inset-top: max(env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
    --dialog-inset-right: max(env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    --dialog-inset-bottom: max(
      env(safe-area-inset-bottom, 0px),
      var(--safe-area-inset-bottom, 0px)
    );
    --dialog-inset-left: max(env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
    padding: max(16px, var(--dialog-inset-top)) max(16px, var(--dialog-inset-right))
      max(16px, var(--dialog-inset-bottom)) max(16px, var(--dialog-inset-left));
  }

  .dialog-card {
    max-height: 88vh;
    max-height: 88dvh;
    border: 1px solid var(--control-border);
  }

  .dialog-backdrop-reader-sheet {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    padding-top: max(16px, var(--dialog-inset-top));
    padding-inline-start: max(16px, var(--dialog-inset-left));
    padding-inline-end: max(16px, var(--dialog-inset-right));
    padding-bottom: max(56px, calc(var(--dialog-inset-bottom) + 44px));
    background: hsl(0 0% 0% / 0.24);
    pointer-events: auto;
  }

  .dialog-card-reader-sheet {
    max-height: min(82vh, 100%);
    max-height: min(82dvh, 100%);
  }

  .dialog-card-reader-sheet :global(button:not([role='treeitem'])),
  .dialog-card-reader-sheet :global(input),
  .dialog-card-reader-sheet :global(select) {
    min-height: 2.75rem;
  }

  .dialog-card-reader-sheet :global(button[role='treeitem'][data-toc-index]) {
    height: auto;
    min-height: max(44px, 2.75rem);
    padding-block: calc(0.5rem * var(--text-scaling, 1));
  }

  .dialog-card-reader-sheet :global(input[type='range']) {
    touch-action: pan-x;
  }

  .dialog-body {
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scroll-padding-block: 8px;
    border-bottom-left-radius: inherit;
    border-bottom-right-radius: inherit;
  }

  .dialog-body :global(.btn:not(.w-11)) {
    max-width: 100%;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.25;
  }

  .dialog-body :global(.btn.justify-start) {
    text-align: start;
  }

  .dialog-body :global(.btn > svg) {
    flex-shrink: 0;
  }

  @media (max-width: 25rem) {
    .dialog-backdrop {
      padding-inline-start: max(12px, var(--dialog-inset-left));
      padding-inline-end: max(12px, var(--dialog-inset-right));
    }

    .dialog-backdrop-reader-sheet {
      padding-top: max(12px, var(--dialog-inset-top));
      padding-bottom: max(48px, calc(var(--dialog-inset-bottom) + 36px));
    }

    .dialog-header {
      padding: 16px 16px 10px;
    }

    .dialog-body {
      padding: 0 16px 16px;
    }
  }

  @media (max-height: 30rem) {
    .dialog-backdrop,
    .dialog-backdrop-reader-sheet {
      padding: max(6px, var(--dialog-inset-top)) max(12px, var(--dialog-inset-right))
        max(6px, var(--dialog-inset-bottom)) max(12px, var(--dialog-inset-left));
    }

    .dialog-card,
    .dialog-card-reader-sheet {
      max-height: 100%;
    }

    .dialog-header {
      padding: 8px 16px;
    }

    .dialog-header :global(h2) {
      font-size: 1.25rem;
      line-height: 1.25;
    }

    .dialog-body {
      padding: 0 16px 12px;
    }
  }

  @media (max-height: 24rem) {
    .dialog-backdrop,
    .dialog-backdrop-reader-sheet {
      padding: max(4px, var(--dialog-inset-top)) max(8px, var(--dialog-inset-right))
        max(4px, var(--dialog-inset-bottom)) max(8px, var(--dialog-inset-left));
    }

    .dialog-card,
    .dialog-card-reader-sheet {
      max-height: 100%;
    }

    .dialog-header {
      padding: 6px 12px;
    }

    .dialog-body {
      padding: 0 12px 12px;
    }
  }
</style>
