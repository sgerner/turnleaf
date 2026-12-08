// @vitest-environment jsdom

import { tick } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  activeElement,
  focusFirstElement,
  focusModal,
  focusViewEntry,
  isFocusableElement,
  observeScrollableRegion,
  restoreFocus,
  restoreModalFocus,
  trapModalKeydown,
} from './modal-focus';

let dialog: HTMLDivElement;
let first: HTMLButtonElement;
let last: HTMLButtonElement;

beforeEach(() => {
  document.body.replaceChildren();
  dialog = document.createElement('div');
  dialog.tabIndex = -1;
  first = document.createElement('button');
  last = document.createElement('button');
  dialog.append(first, last);
  document.body.append(dialog);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('focuses the first available control when a modal opens', () => {
  focusFirstElement(dialog);
  expect(document.activeElement).toBe(first);
});

it('skips controls removed from sequential navigation', () => {
  first.tabIndex = -1;
  focusFirstElement(dialog);
  expect(document.activeElement).toBe(last);
});

it('wraps forward and backward tab navigation inside the modal', () => {
  last.focus();
  const forward = new KeyboardEvent('keydown', {
    key: 'Tab',
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(forward, dialog, vi.fn());
  expect(document.activeElement).toBe(first);
  expect(forward.defaultPrevented).toBe(true);

  first.focus();
  const backward = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(backward, dialog, vi.fn());
  expect(document.activeElement).toBe(last);
  expect(backward.defaultPrevented).toBe(true);
});

it('closes on Escape and restores focus to a connected opener', () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  const close = vi.fn();
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

  trapModalKeydown(event, dialog, close);
  restoreFocus(opener);

  expect(close).toHaveBeenCalledOnce();
  expect(event.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(opener);
});

it('falls back when opener is disabled, disconnected, document.body, or inside an inert ancestor', () => {
  const fallback = document.createElement('button');
  document.body.append(fallback);

  const disabledOpener = document.createElement('button');
  disabledOpener.disabled = true;
  document.body.append(disabledOpener);
  first.focus();
  restoreFocus(disabledOpener, fallback);
  expect(document.activeElement).toBe(fallback);

  const disconnectedOpener = document.createElement('button');
  first.focus();
  restoreFocus(disconnectedOpener, fallback);
  expect(document.activeElement).toBe(fallback);

  first.focus();
  restoreFocus(document.body, fallback);
  expect(document.activeElement).toBe(fallback);

  const inertWrapper = document.createElement('div');
  inertWrapper.setAttribute('inert', '');
  const inertOpener = document.createElement('button');
  inertWrapper.append(inertOpener);
  document.body.append(inertWrapper);
  first.focus();
  restoreFocus(inertOpener, fallback);
  expect(document.activeElement).toBe(fallback);

  const propertyInertWrapper = document.createElement('div');
  propertyInertWrapper.inert = true;
  const propertyInertOpener = document.createElement('button');
  propertyInertWrapper.append(propertyInertOpener);
  document.body.append(propertyInertWrapper);
  first.focus();
  restoreFocus(propertyInertOpener, fallback);
  expect(document.activeElement).toBe(fallback);

  const toolbarFallback = document.createElement('header');
  const toolbarButton = document.createElement('button');
  toolbarFallback.append(toolbarButton);
  document.body.append(toolbarFallback);
  first.focus();
  restoreFocus(document.body, toolbarFallback);
  expect(document.activeElement).toBe(toolbarButton);
});

it('short-circuits focus checks across 1,500 controls without filtering middle rows', () => {
  const largeDialog = document.createElement('div');
  largeDialog.tabIndex = -1;
  const controls = Array.from({ length: 1_501 }, () => document.createElement('button'));
  largeDialog.append(...controls);
  document.body.append(largeDialog);

  const middleSpy = vi.spyOn(controls[750]!, 'matches');

  focusFirstElement(largeDialog);
  expect(document.activeElement).toBe(controls[0]);
  expect(middleSpy).not.toHaveBeenCalled();

  controls[0]!.focus();
  const backward = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(backward, largeDialog, vi.fn());
  expect(document.activeElement).toBe(controls[1_500]);
  expect(middleSpy).not.toHaveBeenCalled();

  controls[1_500]!.focus();
  const forward = new KeyboardEvent('keydown', {
    key: 'Tab',
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(forward, largeDialog, vi.fn());
  expect(document.activeElement).toBe(controls[0]);
  expect(middleSpy).not.toHaveBeenCalled();
});

it('respects disabled fieldset boundaries and falls back to the dialog container', () => {
  const modal = document.createElement('div');
  modal.tabIndex = -1;
  const leadingFieldset = document.createElement('fieldset');
  leadingFieldset.disabled = true;
  const disabledLeadingButton = document.createElement('button');
  leadingFieldset.append(disabledLeadingButton);

  const activeButton = document.createElement('button');

  const trailingFieldset = document.createElement('fieldset');
  trailingFieldset.disabled = true;
  const disabledTrailingButton = document.createElement('button');
  trailingFieldset.append(disabledTrailingButton);

  modal.append(leadingFieldset, activeButton, trailingFieldset);
  document.body.append(modal);

  expect(isFocusableElement(disabledLeadingButton)).toBe(false);
  expect(isFocusableElement(activeButton)).toBe(true);

  focusFirstElement(modal);
  expect(document.activeElement).toBe(activeButton);

  const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  trapModalKeydown(forward, modal, vi.fn());
  expect(forward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(activeButton);

  activeButton.disabled = true;
  const emptyTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  trapModalKeydown(emptyTab, modal, vi.fn());
  expect(emptyTab.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modal);

  restoreFocus(disabledLeadingButton);
  expect(document.activeElement).toBe(modal);
});

it('returns the focused HTMLElement and null for non-HTML targets or missing document', () => {
  first.focus();
  expect(activeElement()).toBe(first);

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  vi.spyOn(document, 'activeElement', 'get').mockReturnValue(svg);
  expect(activeElement()).toBeNull();

  vi.stubGlobal('document', undefined);
  expect(activeElement()).toBeNull();
});

it('defers modal focus placement until after tick and ignores unmounted containers', async () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();

  let mountedDialog: HTMLElement | null = null;
  focusModal(() => mountedDialog);
  expect(document.activeElement).toBe(opener);

  mountedDialog = dialog;
  await tick();
  expect(document.activeElement).toBe(first);

  focusModal(() => null);
  await tick();
  expect(document.activeElement).toBe(first);

  const inertContainer = document.createElement('div');
  inertContainer.inert = true;
  const inertButton = document.createElement('button');
  inertContainer.append(inertButton);
  document.body.append(inertContainer);
  focusModal(() => inertContainer);
  await tick();
  expect(document.activeElement).toBe(first);
});

it('resolves lazy modal targets after tick, supports programmatic tabindex="-1", and falls back to focusFirstElement', async () => {
  let mountedDialog: HTMLElement | null = null;
  const editor = document.createElement('textarea');
  const heading = document.createElement('h3');
  heading.tabIndex = -1;
  const plainBlock = document.createElement('div');
  const disabledTarget = document.createElement('button');
  disabledTarget.disabled = true;
  const hiddenTarget = document.createElement('button');
  hiddenTarget.hidden = true;
  const externalTarget = document.createElement('button');
  document.body.append(externalTarget);
  dialog.append(editor, heading, plainBlock, disabledTarget, hiddenTarget);

  focusModal(
    () => mountedDialog,
    (container) => container.querySelector('textarea'),
  );
  mountedDialog = dialog;
  await tick();
  expect(document.activeElement).toBe(editor);

  focusModal(
    () => dialog,
    (container) => container.querySelector('h3'),
  );
  await tick();
  expect(document.activeElement).toBe(heading);

  for (const invalidTarget of [null, plainBlock, disabledTarget, hiddenTarget, externalTarget]) {
    heading.focus();
    focusModal(
      () => dialog,
      () => invalidTarget,
    );
    await tick();
    expect(document.activeElement).toBe(first);
  }
});

it('defers focus restoration to connected enabled openers and skips disconnected or disabled ones', async () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  first.focus();

  restoreModalFocus(opener);
  expect(document.activeElement).toBe(first);
  await tick();
  expect(document.activeElement).toBe(opener);

  first.focus();
  opener.disabled = true;
  restoreModalFocus(opener);
  await tick();
  expect(document.activeElement).toBe(first);

  opener.disabled = false;
  opener.remove();
  restoreModalFocus(opener);
  await tick();
  expect(document.activeElement).toBe(first);

  const fallback = document.createElement('button');
  document.body.append(fallback);
  restoreModalFocus(opener, () => fallback);
  await tick();
  expect(document.activeElement).toBe(fallback);
});

it('focuses a newly mounted view without scrolling when focus has been lost', async () => {
  const focus = vi.spyOn(dialog, 'focus');
  focusViewEntry(dialog);
  await Promise.resolve();
  expect(document.activeElement).toBe(dialog);
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
});

it('preserves focus on an available control when another view mounts', async () => {
  first.focus();
  focusViewEntry(dialog);
  await Promise.resolve();
  expect(document.activeElement).toBe(first);
});

it('skips aria-disabled controls during initial focus, Tab wrapping, and focus restoration', async () => {
  first.setAttribute('aria-disabled', 'true');
  expect(isFocusableElement(first)).toBe(false);
  expect(isFocusableElement(last)).toBe(true);

  focusFirstElement(dialog);
  expect(document.activeElement).toBe(last);

  const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  trapModalKeydown(forward, dialog, vi.fn());
  expect(forward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(last);

  first.focus();
  const fromDisabledBackward = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(fromDisabledBackward, dialog, vi.fn());
  expect(fromDisabledBackward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(last);

  const fallback = document.createElement('button');
  document.body.append(fallback);
  restoreModalFocus(first, fallback);
  await tick();
  expect(document.activeElement).toBe(fallback);
});

it('restores focus across connected iframes for HTML and SVG controls and falls back when the iframe unloads or becomes inert', async () => {
  const fallback = document.createElement('button');
  document.body.append(fallback);

  const iframe = document.createElement('iframe');
  document.body.append(iframe);
  const iframeDoc = iframe.contentDocument!;
  const iframeImg = iframeDoc.createElement('img');
  iframeImg.setAttribute('tabindex', '0');
  iframeImg.setAttribute('role', 'button');
  const iframeSvg = iframeDoc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  iframeSvg.setAttribute('tabindex', '0');
  iframeSvg.setAttribute('role', 'button');
  iframeDoc.body.append(iframeImg, iframeSvg);

  const frameFocusSpy = vi.spyOn(iframe, 'focus');

  first.focus();
  restoreFocus(iframeImg, fallback);
  expect(frameFocusSpy).toHaveBeenCalledWith({ preventScroll: true });
  expect(iframeDoc.activeElement).toBe(iframeImg);

  first.focus();
  restoreModalFocus(iframeSvg, () => fallback);
  await tick();
  expect(iframeDoc.activeElement).toBe(iframeSvg);

  first.focus();
  iframe.inert = true;
  restoreModalFocus(iframeImg, () => fallback);
  await tick();
  expect(document.activeElement).toBe(fallback);

  iframe.inert = false;
  first.focus();
  iframe.remove();
  restoreModalFocus(iframeImg, () => fallback);
  await tick();
  expect(document.activeElement).toBe(fallback);
});

async function flushAnimationFrame(): Promise<void> {
  await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
}

it('toggles scrollable region focusability, ARIA landmark attributes, scroll-edge fades, and observer cleanup around the 1px overflow threshold', async () => {
  const resizeCallbacks: Array<() => void> = [];
  const disconnectResize = vi.fn();
  const unobserveResize = vi.fn();
  class ResizeObserverStub {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(() => callback([], this as unknown as ResizeObserver));
    }
    observe = vi.fn();
    unobserve = unobserveResize;
    disconnect = disconnectResize;
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);

  const region = document.createElement('div');
  const child = document.createElement('p');
  child.textContent = 'Short modal body';
  region.append(child);
  dialog.insertBefore(region, last);

  const clientHeight = 200;
  let scrollHeight = 201; // <= clientHeight + 1: non-overflowing
  Object.defineProperty(region, 'clientHeight', {
    get: () => clientHeight,
    configurable: true,
  });
  Object.defineProperty(region, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });

  const handle = observeScrollableRegion(region, { labelledBy: 'modal-heading' });
  await flushAnimationFrame();

  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.hasAttribute('role')).toBe(false);
  expect(region.hasAttribute('aria-labelledby')).toBe(false);
  expect(region.hasAttribute('data-scroll-fade-top')).toBe(false);
  expect(region.hasAttribute('data-scroll-fade-bottom')).toBe(false);

  // Exceeding clientHeight by > 1px activates tabindex="0", role="region", aria-labelledby, and bottom fade
  scrollHeight = 202;
  resizeCallbacks.forEach((cb) => cb());
  await flushAnimationFrame();
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(region.getAttribute('role')).toBe('region');
  expect(region.getAttribute('aria-labelledby')).toBe('modal-heading');
  expect(region.hasAttribute('data-scroll-fade-top')).toBe(false);
  expect(region.getAttribute('data-scroll-fade-bottom')).toBe('true');

  // Greater overflow tracks top and bottom edge fades across scroll positions
  scrollHeight = 500;
  window.dispatchEvent(new Event('resize'));
  region.scrollTop = 120;
  region.dispatchEvent(new Event('scroll'));
  await flushAnimationFrame();
  expect(region.getAttribute('data-scroll-fade-top')).toBe('true');
  expect(region.getAttribute('data-scroll-fade-bottom')).toBe('true');

  region.scrollTop = 300;
  region.dispatchEvent(new Event('scroll'));
  await flushAnimationFrame();
  expect(region.getAttribute('data-scroll-fade-top')).toBe('true');
  expect(region.hasAttribute('data-scroll-fade-bottom')).toBe(false);

  // MutationObserver updates observed child set and re-evaluates overflow when content shrinks
  const extraChild = document.createElement('p');
  region.append(extraChild);
  await Promise.resolve();
  extraChild.remove();
  scrollHeight = 180;
  await Promise.resolve();
  await flushAnimationFrame();
  expect(unobserveResize).toHaveBeenCalledWith(extraChild);
  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.hasAttribute('role')).toBe(false);
  expect(region.hasAttribute('aria-labelledby')).toBe(false);

  // Switching to localized ariaLabel and disabling via update()
  scrollHeight = 420;
  handle.update({ ariaLabel: 'Illustration caption' });
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(region.getAttribute('role')).toBe('region');
  expect(region.getAttribute('aria-label')).toBe('Illustration caption');
  expect(region.hasAttribute('aria-labelledby')).toBe(false);

  handle.update({ enabled: false, ariaLabel: 'Illustration caption' });
  expect(disconnectResize).toHaveBeenCalledTimes(1);
  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.hasAttribute('role')).toBe(false);
  expect(region.hasAttribute('aria-label')).toBe(false);

  // Re-enable, verify synchronous Tab trap pickup when dimensions change before keydown, then destroy
  scrollHeight = 200;
  handle.update({ enabled: true, labelledBy: 'modal-heading' });
  expect(region.hasAttribute('tabindex')).toBe(false);

  last.remove();
  scrollHeight = 360;
  first.focus();
  const wrapTab = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(wrapTab, dialog, vi.fn());
  expect(wrapTab.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(region);

  handle.destroy();
  expect(disconnectResize).toHaveBeenCalledTimes(2);
  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.hasAttribute('role')).toBe(false);
  expect(region.hasAttribute('aria-labelledby')).toBe(false);
  expect(region.hasAttribute('data-scrollable-region')).toBe(false);
});

it('observeScrollableRegion preserves existing landmark role and aria-label when preserveRegion is true', () => {
  const region = document.createElement('div');
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Search matches');
  document.body.append(region);

  let scrollHeight = 80;
  Object.defineProperty(region, 'clientHeight', { value: 120, configurable: true });
  Object.defineProperty(region, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });

  const handle = observeScrollableRegion(region, {
    ariaLabel: 'Search matches',
    preserveRegion: true,
  });

  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.getAttribute('role')).toBe('region');
  expect(region.getAttribute('aria-label')).toBe('Search matches');

  scrollHeight = 200;
  expect(handle.sync()).toBe(true);
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(region.getAttribute('role')).toBe('region');
  expect(region.getAttribute('aria-label')).toBe('Search matches');

  scrollHeight = 80;
  expect(handle.sync()).toBe(false);
  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.getAttribute('role')).toBe('region');
  expect(region.getAttribute('aria-label')).toBe('Search matches');

  handle.destroy();
});

it('disconnects observers when disabled, coalesces callbacks into one rAF, ignores characterData/style/class edits, and flushes pending syncs synchronously on Tab', async () => {
  const resizeCallbacks: Array<() => void> = [];
  const observeResize = vi.fn();
  const unobserveResize = vi.fn();
  const disconnectResize = vi.fn();
  class ResizeObserverStub {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(() => callback([], this as unknown as ResizeObserver));
    }
    observe = observeResize;
    unobserve = unobserveResize;
    disconnect = disconnectResize;
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);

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

  const flushStubbedFrames = (): void => {
    const callbacks = Array.from(pendingFrames.values());
    pendingFrames.clear();
    for (const cb of callbacks) {
      cb(performance.now());
    }
  };

  const region = document.createElement('div');
  const wrapper = document.createElement('div');
  const textNode = document.createTextNode('Initial readout');
  wrapper.append(textNode);
  region.append(wrapper);
  dialog.insertBefore(region, last);

  let scrollHeight = 200;
  let layoutReads = 0;
  Object.defineProperty(region, 'clientHeight', {
    get: () => {
      layoutReads += 1;
      return 200;
    },
    configurable: true,
  });
  Object.defineProperty(region, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });

  const addWindowListenerSpy = vi.spyOn(window, 'addEventListener');
  const removeWindowListenerSpy = vi.spyOn(window, 'removeEventListener');
  const addNodeListenerSpy = vi.spyOn(region, 'addEventListener');
  const removeNodeListenerSpy = vi.spyOn(region, 'removeEventListener');

  // Initial enabled: false attaches zero observers/listeners and performs zero layout reads
  const handle = observeScrollableRegion(region, { enabled: false, labelledBy: 'modal-heading' });
  expect(observeResize).not.toHaveBeenCalled();
  expect(addWindowListenerSpy).not.toHaveBeenCalledWith('resize', expect.any(Function));
  expect(addNodeListenerSpy).not.toHaveBeenCalledWith(
    'scroll',
    expect.any(Function),
    expect.anything(),
  );
  expect(rafStub).not.toHaveBeenCalled();
  expect(layoutReads).toBe(0);

  // Enabling attaches observers and performs one synchronous sync
  handle.update({ enabled: true, labelledBy: 'modal-heading' });
  expect(observeResize).toHaveBeenCalledWith(region);
  expect(observeResize).toHaveBeenCalledWith(wrapper);
  expect(addWindowListenerSpy).toHaveBeenCalledWith('resize', expect.any(Function));
  expect(addNodeListenerSpy).toHaveBeenCalledWith('scroll', expect.any(Function), {
    passive: true,
  });
  expect(layoutReads).toBe(1);

  // characterData, style, and class mutations do not schedule rAF or force layout reads
  layoutReads = 0;
  rafStub.mockClear();
  textNode.data = 'Updated slider readout';
  wrapper.style.opacity = '0.8';
  wrapper.classList.add('active');
  await Promise.resolve();
  expect(rafStub).not.toHaveBeenCalled();
  expect(layoutReads).toBe(0);

  // Descendant childList edits schedule a coalesced rAF without churning ResizeObserver children
  observeResize.mockClear();
  unobserveResize.mockClear();
  const nestedSpan = document.createElement('span');
  wrapper.append(nestedSpan);
  await Promise.resolve();
  expect(observeResize).not.toHaveBeenCalled();
  expect(unobserveResize).not.toHaveBeenCalled();
  expect(rafStub).toHaveBeenCalledTimes(1);

  // Additional resize, scroll, and ResizeObserver callbacks coalesce into the same pending frame
  scrollHeight = 420;
  window.dispatchEvent(new Event('resize'));
  region.dispatchEvent(new Event('scroll'));
  resizeCallbacks.forEach((cb) => cb());
  expect(rafStub).toHaveBeenCalledTimes(1);
  expect(layoutReads).toBe(0);

  flushStubbedFrames();
  expect(layoutReads).toBe(1);
  expect(region.getAttribute('tabindex')).toBe('0');

  // Pressing Tab before the queued rAF fires flushes sync synchronously and cancels the pending frame
  layoutReads = 0;
  rafStub.mockClear();
  cancelRafStub.mockClear();
  scrollHeight = 200;
  window.dispatchEvent(new Event('resize'));
  expect(rafStub).toHaveBeenCalledTimes(1);
  const queuedFrameId = rafStub.mock.results[0]?.value as number;
  expect(region.getAttribute('tabindex')).toBe('0');

  last.remove();
  scrollHeight = 360;
  first.focus();
  const tabEvent = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  trapModalKeydown(tabEvent, dialog, vi.fn());
  expect(cancelRafStub).toHaveBeenCalledWith(queuedFrameId);
  expect(pendingFrames.size).toBe(0);
  expect(layoutReads).toBe(1);
  expect(tabEvent.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(region);

  // Disabling disconnects all observers/listeners and ignores subsequent DOM/window events
  layoutReads = 0;
  rafStub.mockClear();
  handle.update({ enabled: false, labelledBy: 'modal-heading' });
  expect(disconnectResize).toHaveBeenCalledTimes(1);
  expect(removeWindowListenerSpy).toHaveBeenCalledWith('resize', expect.any(Function));
  expect(removeNodeListenerSpy).toHaveBeenCalledWith('scroll', expect.any(Function));

  const extraChild = document.createElement('p');
  region.append(extraChild);
  window.dispatchEvent(new Event('resize'));
  region.dispatchEvent(new Event('scroll'));
  await Promise.resolve();
  expect(rafStub).not.toHaveBeenCalled();
  expect(layoutReads).toBe(0);

  handle.destroy();
});

it('falls back to queueMicrotask when requestAnimationFrame and ResizeObserver are unavailable', async () => {
  vi.stubGlobal('ResizeObserver', undefined);
  vi.stubGlobal('requestAnimationFrame', undefined);
  vi.stubGlobal('cancelAnimationFrame', undefined);

  const region = document.createElement('div');
  const details = document.createElement('details');
  region.append(details);
  dialog.insertBefore(region, last);

  let scrollHeight = 160;
  Object.defineProperty(region, 'clientHeight', {
    get: () => 160,
    configurable: true,
  });
  Object.defineProperty(region, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });

  const handle = observeScrollableRegion(region, { labelledBy: 'modal-heading' });
  await Promise.resolve();
  expect(region.hasAttribute('tabindex')).toBe(false);

  // Toggling open attribute triggers MutationObserver -> queueMicrotask fallback sync
  scrollHeight = 420;
  details.setAttribute('open', '');
  await Promise.resolve();
  await Promise.resolve();
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(region.getAttribute('role')).toBe('region');

  // Without ResizeObserver, characterData mutations also fall back to MutationObserver sync
  const textNode = document.createTextNode('Short');
  details.append(textNode);
  await Promise.resolve();
  await Promise.resolve();

  scrollHeight = 160;
  textNode.data = 'Collapsed text';
  await Promise.resolve();
  await Promise.resolve();
  expect(region.hasAttribute('tabindex')).toBe(false);
  expect(region.hasAttribute('role')).toBe(false);

  handle.destroy();
});

it('caches applied region state to skip redundant DOM attribute checks during steady-state scrolling and disabled lifecycles', () => {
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

  const flushStubbedFrames = (): void => {
    const callbacks = Array.from(pendingFrames.values());
    pendingFrames.clear();
    for (const cb of callbacks) {
      cb(performance.now());
    }
  };

  // Disabled region performs zero attribute reads/writes across mount, sync, update, and destroy
  const disabledRegion = document.createElement('div');
  dialog.insertBefore(disabledRegion, last);
  const disabledGetAttr = vi.spyOn(disabledRegion, 'getAttribute');
  const disabledHasAttr = vi.spyOn(disabledRegion, 'hasAttribute');
  const disabledSetAttr = vi.spyOn(disabledRegion, 'setAttribute');
  const disabledRemoveAttr = vi.spyOn(disabledRegion, 'removeAttribute');

  const disabledHandle = observeScrollableRegion(disabledRegion, {
    enabled: false,
    labelledBy: 'modal-heading',
  });
  expect(disabledHandle.sync()).toBe(false);
  disabledHandle.update({ enabled: false, labelledBy: 'modal-heading' });
  disabledHandle.destroy();

  expect(disabledGetAttr).not.toHaveBeenCalled();
  expect(disabledHasAttr).not.toHaveBeenCalled();
  expect(disabledSetAttr).not.toHaveBeenCalled();
  expect(disabledRemoveAttr).not.toHaveBeenCalled();

  // Enabled overflowing region caches attributes and skips redundant checks across scroll frames
  const region = document.createElement('div');
  dialog.insertBefore(region, last);
  let layoutReads = 0;
  Object.defineProperty(region, 'clientHeight', {
    get: () => {
      layoutReads += 1;
      return 200;
    },
    configurable: true,
  });
  Object.defineProperty(region, 'scrollHeight', {
    get: () => 1000,
    configurable: true,
  });

  const handle = observeScrollableRegion(region, { labelledBy: 'modal-heading' });
  flushStubbedFrames();

  // Scroll into middle so both top and bottom fades are active
  region.scrollTop = 200;
  region.dispatchEvent(new Event('scroll'));
  flushStubbedFrames();
  expect(region.getAttribute('data-scroll-fade-top')).toBe('true');
  expect(region.getAttribute('data-scroll-fade-bottom')).toBe('true');

  const getAttrSpy = vi.spyOn(region, 'getAttribute');
  const hasAttrSpy = vi.spyOn(region, 'hasAttribute');
  const setAttrSpy = vi.spyOn(region, 'setAttribute');
  const removeAttrSpy = vi.spyOn(region, 'removeAttribute');

  // 120 scroll ticks within one frame collapse into one layout read and zero attribute operations
  layoutReads = 0;
  for (let tick = 0; tick < 120; tick += 1) {
    region.scrollTop = 200 + tick;
    region.dispatchEvent(new Event('scroll'));
  }
  expect(layoutReads).toBe(0);
  flushStubbedFrames();
  expect(layoutReads).toBe(1);
  expect(getAttrSpy).not.toHaveBeenCalled();
  expect(hasAttrSpy).not.toHaveBeenCalled();
  expect(setAttrSpy).not.toHaveBeenCalled();
  expect(removeAttrSpy).not.toHaveBeenCalled();

  // Crossing only the bottom boundary removes only data-scroll-fade-bottom
  region.scrollTop = 800;
  region.dispatchEvent(new Event('scroll'));
  flushStubbedFrames();
  expect(removeAttrSpy).toHaveBeenCalledTimes(1);
  expect(removeAttrSpy).toHaveBeenCalledWith('data-scroll-fade-bottom');
  expect(setAttrSpy).not.toHaveBeenCalled();

  // destroy() cancels any queued animation frame so stale callbacks cannot run
  layoutReads = 0;
  cancelRafStub.mockClear();
  region.scrollTop = 400;
  region.dispatchEvent(new Event('scroll'));
  expect(pendingFrames.size).toBe(1);
  const queuedId = Array.from(pendingFrames.keys())[0];

  handle.destroy();
  expect(cancelRafStub).toHaveBeenCalledWith(queuedId);
  expect(pendingFrames.size).toBe(0);
  flushStubbedFrames();
  expect(layoutReads).toBe(0);
});
