// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRawSnippet, mount, unmount } from 'svelte';
import DialogShell from './DialogShell.svelte';
import dialogShellSource from './DialogShell.svelte?raw';
import { focusFirstElement } from '../a11y/modal-focus';

describe('DialogShell', () => {
  let host: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(() => {
    Element.prototype.animate ??= () => {
      let canceled = false;
      const animation = {
        currentTime: 0,
        playState: 'finished',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel: () => {
          canceled = true;
        },
      };
      queueMicrotask(() => {
        if (!canceled) animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      });
      return animation as unknown as Animation;
    };
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    if (instance) {
      void unmount(instance);
      instance = null;
    }
    host.remove();
  });

  function mountShell(
    options: {
      id?: string;
      ariaDescribedBy?: string;
      width?: 'sm' | 'md' | 'lg';
      variant?: 'center' | 'reader-sheet';
      inert?: boolean;
      scrollableBodyFocus?: boolean;
      bodyHtml?: string;
      onClose?: () => void;
      onDialogKeydown?: (event: KeyboardEvent) => void;
      onBodyScroll?: () => void;
    } = {},
  ) {
    if (instance) {
      void unmount(instance);
      instance = null;
      host.replaceChildren();
    }

    const onClose = options.onClose ?? vi.fn();
    const onBodyScroll = options.onBodyScroll ?? vi.fn();

    const header = createRawSnippet(() => ({
      render: () => `
        <div class="header-row flex items-start justify-between gap-3">
          <h2 id="test-dialog-title">Settings</h2>
          <button type="button" data-testid="close-button">Close</button>
        </div>
      `,
    }));

    const children = createRawSnippet(() => ({
      render: () =>
        options.bodyHtml ??
        `
        <div class="body-controls">
          <p id="test-dialog-desc">Dialog description</p>
          <button type="button" data-testid="first-body-control">Light</button>
          <input type="text" data-testid="middle-body-input" />
          <button type="button" data-testid="last-body-control">Clear diagnostics</button>
        </div>
      `,
    }));

    instance = mount(DialogShell, {
      target: host,
      props: {
        id: options.id,
        labelledBy: 'test-dialog-title',
        ariaDescribedBy: options.ariaDescribedBy,
        width: options.width,
        variant: options.variant,
        onClose,
        ...(options.inert !== undefined ? { inert: options.inert } : {}),
        ...(options.scrollableBodyFocus !== undefined
          ? { scrollableBodyFocus: options.scrollableBodyFocus }
          : {}),
        onDialogKeydown: options.onDialogKeydown,
        onBodyScroll,
        header,
        children,
      },
    });

    const backdrop = host.querySelector<HTMLElement>('[role="presentation"]')!;
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const headerContainer = dialog.querySelector<HTMLElement>('.dialog-header')!;
    const bodyContainer = dialog.querySelector<HTMLElement>('.dialog-body')!;
    const closeButton = host.querySelector<HTMLButtonElement>('[data-testid="close-button"]')!;
    const firstBody = host.querySelector<HTMLButtonElement>('[data-testid="first-body-control"]')!;
    const lastBody = host.querySelector<HTMLButtonElement>('[data-testid="last-body-control"]')!;

    return {
      onClose,
      onBodyScroll,
      backdrop,
      dialog,
      headerContainer,
      bodyContainer,
      closeButton,
      firstBody,
      lastBody,
    };
  }

  it('separates a non-sticky header from a scrollable body while preserving ARIA attributes and DOM order', () => {
    const { dialog, headerContainer, bodyContainer, closeButton, firstBody, lastBody } =
      mountShell();

    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('test-dialog-title');
    expect(dialog.getAttribute('aria-describedby')).toBeNull();
    expect(dialog.classList.contains('max-w-md')).toBe(true);
    expect(dialog.tabIndex).toBe(-1);

    expect(dialog.children[0]).toBe(headerContainer);
    expect(dialog.children[1]).toBe(bodyContainer);
    expect(headerContainer.classList.contains('shrink-0')).toBe(true);
    expect(headerContainer.classList.contains('sticky')).toBe(false);
    expect(bodyContainer.classList.contains('flex-1')).toBe(true);
    expect(bodyContainer.classList.contains('min-h-0')).toBe(true);
    expect(bodyContainer.classList.contains('overflow-y-auto')).toBe(true);

    expect(headerContainer.contains(closeButton)).toBe(true);
    expect(bodyContainer.contains(firstBody)).toBe(true);
    expect(bodyContainer.contains(lastBody)).toBe(true);
    expect(
      Boolean(closeButton.compareDocumentPosition(firstBody) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    focusFirstElement(dialog);
    expect(document.activeElement).toBe(closeButton);
  });

  it('supports optional id, ariaDescribedBy, width presets, and body scroll callbacks', () => {
    const smMount = mountShell({
      id: 'sync-conflict-dialog',
      ariaDescribedBy: 'test-dialog-desc',
      width: 'sm',
    });

    expect(smMount.dialog.id).toBe('sync-conflict-dialog');
    expect(smMount.dialog.getAttribute('aria-describedby')).toBe('test-dialog-desc');
    expect(smMount.dialog.classList.contains('max-w-sm')).toBe(true);

    smMount.bodyContainer.scrollTop = 120;
    smMount.bodyContainer.dispatchEvent(new Event('scroll'));
    expect(smMount.onBodyScroll).toHaveBeenCalledTimes(1);

    const lgMount = mountShell({ width: 'lg' });
    expect(lgMount.dialog.classList.contains('max-w-[30rem]')).toBe(true);
  });

  it('renders reader-sheet variant inside overlay bounds with pinned header and scrollable body', () => {
    const {
      onClose,
      onBodyScroll,
      backdrop,
      dialog,
      headerContainer,
      bodyContainer,
      closeButton,
      lastBody,
    } = mountShell({
      id: 'reader-contents',
      variant: 'reader-sheet',
    });

    expect(backdrop.classList.contains('dialog-backdrop-reader-sheet')).toBe(true);
    expect(backdrop.classList.contains('fixed')).toBe(false);
    expect(dialog.id).toBe('reader-contents');
    expect(dialog.classList.contains('dialog-card-reader-sheet')).toBe(true);
    expect(dialog.classList.contains('max-w-[30rem]')).toBe(true);
    expect(headerContainer.classList.contains('shrink-0')).toBe(true);
    expect(bodyContainer.classList.contains('overflow-y-auto')).toBe(true);

    bodyContainer.dispatchEvent(new Event('scroll'));
    expect(onBodyScroll).toHaveBeenCalledTimes(1);

    lastBody.focus();
    const forward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastBody.dispatchEvent(forward);
    expect(document.activeElement).toBe(closeButton);

    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);

    const normalizedCss = dialogShellSource.replace(/\s+/g, ' ');
    for (const edge of ['top', 'right', 'bottom', 'left'] as const) {
      expect(normalizedCss).toMatch(
        new RegExp(
          `--dialog-inset-${edge}:\\s*max\\(\\s*env\\(safe-area-inset-${edge},\\s*0px\\),\\s*var\\(--safe-area-inset-${edge},\\s*0px\\)\\s*\\)`,
        ),
      );
    }
    expect(normalizedCss).toContain('padding-inline-start: max(16px, var(--dialog-inset-left))');
    expect(normalizedCss).toContain('padding-inline-end: max(16px, var(--dialog-inset-right))');
  });

  it('wraps forward Tab and backward Shift+Tab between header and scrollable body controls', () => {
    const { closeButton, lastBody } = mountShell();

    lastBody.focus();
    const forward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastBody.dispatchEvent(forward);
    expect(document.activeElement).toBe(closeButton);
    expect(forward.defaultPrevented).toBe(true);

    const backward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    closeButton.dispatchEvent(backward);
    expect(document.activeElement).toBe(lastBody);
    expect(backward.defaultPrevented).toBe(true);
  });

  it('dismisses on Escape and backdrop click without closing on dialog body clicks', () => {
    const { onClose, backdrop, dialog, firstBody } = mountShell();

    firstBody.click();
    dialog.click();
    expect(onClose).not.toHaveBeenCalled();

    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    firstBody.dispatchEvent(escape);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(escape.defaultPrevented).toBe(true);

    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('invokes onDialogKeydown before trapModalKeydown so custom Tab routing can claim focus', () => {
    const order: string[] = [];
    const { closeButton, firstBody } = mountShell({
      onDialogKeydown: (event) => {
        if (event.key === 'Tab' && !event.shiftKey) {
          order.push(`custom:${event.defaultPrevented}`);
          event.preventDefault();
          firstBody.focus();
        }
      },
    });

    closeButton.focus();
    const tab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    closeButton.dispatchEvent(tab);

    expect(order).toEqual(['custom:false']);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstBody);
  });

  it('marks the backdrop subtree inert when inert is true', () => {
    const { backdrop } = mountShell({ inert: true });
    expect(backdrop.inert).toBe(true);
  });

  it('scrolls overflowing .dialog-body with Arrow, Page, Home, and End keys without intercepting inputs or Space', () => {
    const { bodyContainer, closeButton, firstBody } = mountShell();
    const middleInput = host.querySelector<HTMLInputElement>('[data-testid="middle-body-input"]')!;

    Object.defineProperty(bodyContainer, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(bodyContainer, 'scrollHeight', { value: 900, configurable: true });
    bodyContainer.scrollTop = 0;

    const sendKey = (target: HTMLElement, key: string): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event;
    };

    closeButton.focus();
    expect(sendKey(closeButton, 'ArrowDown').defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(40);

    expect(sendKey(firstBody, 'PageDown').defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(215);

    expect(sendKey(firstBody, 'End').defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(700);

    expect(sendKey(closeButton, 'ArrowUp').defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(660);

    expect(sendKey(closeButton, 'PageUp').defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(485);

    expect(sendKey(closeButton, 'Home').defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(0);

    // Space on buttons must not be swallowed by dialog scroll forwarding
    expect(sendKey(firstBody, ' ').defaultPrevented).toBe(false);

    // Native text inputs keep Arrow/Home/End keys
    middleInput.focus();
    expect(sendKey(middleInput, 'ArrowDown').defaultPrevented).toBe(false);
    expect(sendKey(middleInput, 'End').defaultPrevented).toBe(false);
    expect(bodyContainer.scrollTop).toBe(0);
  });

  it('exposes overflowing .dialog-body as a labeled focusable region, reacts to async DOM mutations, respects scrollableBodyFocus={false}, and scrolls via Space when focused', async () => {
    const { bodyContainer, closeButton } = mountShell({
      bodyHtml: '<div class="prose-only"><p>Empty state description</p></div>',
    });

    const clientHeight = 160;
    let scrollHeight = 160;
    Object.defineProperty(bodyContainer, 'clientHeight', {
      get: () => clientHeight,
      configurable: true,
    });
    Object.defineProperty(bodyContainer, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true,
    });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));

    expect(bodyContainer.hasAttribute('tabindex')).toBe(false);
    expect(bodyContainer.hasAttribute('role')).toBe(false);
    expect(bodyContainer.hasAttribute('aria-labelledby')).toBe(false);

    // Async content growth triggers MutationObserver and makes .dialog-body keyboard-focusable
    scrollHeight = 560;
    const extraParagraph = document.createElement('p');
    extraParagraph.textContent = 'Additional overflowing help copy';
    bodyContainer.append(extraParagraph);
    await Promise.resolve();
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));

    expect(bodyContainer.getAttribute('tabindex')).toBe('0');
    expect(bodyContainer.getAttribute('role')).toBe('region');
    expect(bodyContainer.getAttribute('aria-labelledby')).toBe('test-dialog-title');

    // With zero focusable controls in .dialog-body, Tab and Shift+Tab alternate cleanly between Close and .dialog-body
    closeButton.focus();
    const backwardFromClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    closeButton.dispatchEvent(backwardFromClose);
    expect(backwardFromClose.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(bodyContainer);

    // Focused .dialog-body scrolls from 0 to maxScrollTop and back via Space, Shift+Space, End, and Home
    bodyContainer.scrollTop = 0;
    const spaceDown = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    bodyContainer.dispatchEvent(spaceDown);
    expect(spaceDown.defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(140);

    const spaceUp = new KeyboardEvent('keydown', {
      key: ' ',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    bodyContainer.dispatchEvent(spaceUp);
    expect(spaceUp.defaultPrevented).toBe(true);
    expect(bodyContainer.scrollTop).toBe(0);

    const forwardFromBody = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    bodyContainer.dispatchEvent(forwardFromBody);
    expect(forwardFromBody.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton);

    // scrollableBodyFocus={false} suppresses tabindex, role, and aria-labelledby even on overflow
    const suppressed = mountShell({
      id: 'reader-contents',
      variant: 'reader-sheet',
      scrollableBodyFocus: false,
    });
    Object.defineProperty(suppressed.bodyContainer, 'clientHeight', {
      value: 160,
      configurable: true,
    });
    Object.defineProperty(suppressed.bodyContainer, 'scrollHeight', {
      value: 800,
      configurable: true,
    });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));

    expect(suppressed.bodyContainer.hasAttribute('tabindex')).toBe(false);
    expect(suppressed.bodyContainer.hasAttribute('role')).toBe(false);
    expect(suppressed.bodyContainer.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('coalesces rapid .dialog-body scroll bursts into one rAF sync, caches steady-state attributes, and skips scroll observer work when scrollableBodyFocus is false', async () => {
    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafStub = vi.fn((callback: FrameRequestCallback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      pendingFrames.set(id, callback);
      return id;
    });
    const cancelRafStub = vi.fn((id: number) => {
      pendingFrames.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', rafStub);
    vi.stubGlobal('cancelAnimationFrame', cancelRafStub);

    const flushFrames = (): void => {
      const callbacks = Array.from(pendingFrames.values());
      pendingFrames.clear();
      for (const cb of callbacks) {
        cb(performance.now());
      }
    };

    try {
      const { bodyContainer, onBodyScroll } = mountShell();
      await Promise.resolve();
      let layoutReads = 0;
      Object.defineProperty(bodyContainer, 'clientHeight', {
        get: () => {
          layoutReads += 1;
          return 200;
        },
        configurable: true,
      });
      Object.defineProperty(bodyContainer, 'scrollHeight', {
        get: () => 900,
        configurable: true,
      });
      expect(bodyContainer.hasAttribute('data-scrollable-region')).toBe(true);
      flushFrames();

      bodyContainer.scrollTop = 200;
      bodyContainer.dispatchEvent(new Event('scroll'));
      flushFrames();

      const getAttrSpy = vi.spyOn(bodyContainer, 'getAttribute');
      const hasAttrSpy = vi.spyOn(bodyContainer, 'hasAttribute');
      const setAttrSpy = vi.spyOn(bodyContainer, 'setAttribute');
      const removeAttrSpy = vi.spyOn(bodyContainer, 'removeAttribute');

      layoutReads = 0;
      rafStub.mockClear();
      for (let i = 0; i < 60; i += 1) {
        bodyContainer.scrollTop = 200 + i;
        bodyContainer.dispatchEvent(new Event('scroll'));
      }
      expect(onBodyScroll).toHaveBeenCalledTimes(61);
      expect(rafStub).toHaveBeenCalledTimes(1);
      expect(layoutReads).toBe(0);

      flushFrames();
      expect(layoutReads).toBe(1);
      expect(getAttrSpy).not.toHaveBeenCalled();
      expect(hasAttrSpy).not.toHaveBeenCalled();
      expect(setAttrSpy).not.toHaveBeenCalled();
      expect(removeAttrSpy).not.toHaveBeenCalled();

      // Disabled sheet mounts with zero rAF scheduling and zero layout reads on scroll
      rafStub.mockClear();
      const disabledMount = mountShell({
        id: 'reader-contents',
        variant: 'reader-sheet',
        scrollableBodyFocus: false,
      });
      await Promise.resolve();
      let disabledReads = 0;
      Object.defineProperty(disabledMount.bodyContainer, 'clientHeight', {
        get: () => {
          disabledReads += 1;
          return 200;
        },
        configurable: true,
      });
      disabledMount.bodyContainer.scrollTop = 100;
      disabledMount.bodyContainer.dispatchEvent(new Event('scroll'));
      expect(rafStub).not.toHaveBeenCalled();
      expect(disabledReads).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
