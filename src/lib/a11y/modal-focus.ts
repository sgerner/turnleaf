import { tick } from 'svelte';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export type FocusableTarget = HTMLElement | SVGElement;

export interface ScrollableRegionOptions {
  enabled?: boolean | undefined;
  labelledBy?: string | undefined;
  ariaLabel?: string | undefined;
  role?: string | undefined;
  preserveRegion?: boolean | undefined;
}

export interface ScrollableRegionHandle {
  update(nextOptions?: ScrollableRegionOptions): void;
  sync(): boolean;
  destroy(): void;
}

const SCROLL_OVERFLOW_TOLERANCE_PX = 1;
const SCROLL_FADE_TOLERANCE_PX = 1;
const SCROLLABLE_MUTATION_ATTRIBUTES = ['hidden', 'open'];

const scrollableRegionSyncRegistry = new WeakMap<HTMLElement, () => boolean>();

function setAttributeIfChanged(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

function removeAttributeIfPresent(element: HTMLElement, name: string): void {
  if (element.hasAttribute(name)) {
    element.removeAttribute(name);
  }
}

export function syncScrollableRegions(container: ParentNode): void {
  if (container instanceof HTMLElement && container.hasAttribute('data-scrollable-region')) {
    scrollableRegionSyncRegistry.get(container)?.();
  }
  const regions = container.querySelectorAll<HTMLElement>('[data-scrollable-region]');
  for (let index = 0; index < regions.length; index += 1) {
    const region = regions[index];
    if (region) {
      scrollableRegionSyncRegistry.get(region)?.();
    }
  }
}

export function observeScrollableRegion(
  node: HTMLElement,
  initialOptions: ScrollableRegionOptions = {},
): ScrollableRegionHandle {
  let options: ScrollableRegionOptions = initialOptions;
  let disposed = false;
  let observersAttached = false;
  let pendingFrameId: number | null = null;
  let pendingMicrotaskScheduled = false;
  let pendingMicrotaskEpoch = 0;
  let resizeObserver: ResizeObserver | null = null;
  let mutationObserver: MutationObserver | null = null;
  const observedChildren = new Set<Element>();

  const cancelScheduledSync = (): void => {
    if (pendingFrameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingFrameId);
    }
    pendingFrameId = null;
    if (pendingMicrotaskScheduled) {
      pendingMicrotaskScheduled = false;
      pendingMicrotaskEpoch += 1;
    }
  };

  const clearManagedRegionState = (): void => {
    removeAttributeIfPresent(node, 'tabindex');
    if (!options.preserveRegion) {
      removeAttributeIfPresent(node, 'role');
      removeAttributeIfPresent(node, 'aria-labelledby');
      removeAttributeIfPresent(node, 'aria-label');
    }
    removeAttributeIfPresent(node, 'data-scroll-fade-top');
    removeAttributeIfPresent(node, 'data-scroll-fade-bottom');
  };

  const sync = (): boolean => {
    if (disposed) return false;
    cancelScheduledSync();
    const enabled = options.enabled !== false;
    if (enabled) {
      setAttributeIfChanged(node, 'data-scrollable-region', '');
    } else {
      removeAttributeIfPresent(node, 'data-scrollable-region');
      clearManagedRegionState();
      return false;
    }

    const clientHeight = node.clientHeight;
    const scrollHeight = node.scrollHeight;
    const overflowDelta = scrollHeight - clientHeight;
    const overflowing = clientHeight > 0 && overflowDelta > SCROLL_OVERFLOW_TOLERANCE_PX;

    if (!overflowing) {
      clearManagedRegionState();
      return false;
    }

    setAttributeIfChanged(node, 'tabindex', '0');
    const resolvedRole = options.role?.trim() || 'region';
    setAttributeIfChanged(node, 'role', resolvedRole);

    const labelledBy = options.labelledBy?.trim() || '';
    const ariaLabel = options.ariaLabel?.trim() || '';
    if (labelledBy) {
      setAttributeIfChanged(node, 'aria-labelledby', labelledBy);
      removeAttributeIfPresent(node, 'aria-label');
    } else if (ariaLabel) {
      setAttributeIfChanged(node, 'aria-label', ariaLabel);
      removeAttributeIfPresent(node, 'aria-labelledby');
    } else {
      removeAttributeIfPresent(node, 'aria-labelledby');
      removeAttributeIfPresent(node, 'aria-label');
    }

    const maxScrollTop = Math.max(0, overflowDelta);
    const scrollTop = Math.max(0, node.scrollTop);
    if (scrollTop > SCROLL_FADE_TOLERANCE_PX) {
      setAttributeIfChanged(node, 'data-scroll-fade-top', 'true');
    } else {
      removeAttributeIfPresent(node, 'data-scroll-fade-top');
    }

    if (maxScrollTop - scrollTop > SCROLL_FADE_TOLERANCE_PX) {
      setAttributeIfChanged(node, 'data-scroll-fade-bottom', 'true');
    } else {
      removeAttributeIfPresent(node, 'data-scroll-fade-bottom');
    }

    return true;
  };

  const scheduleSync = (): void => {
    if (disposed || options.enabled === false) return;
    if (typeof requestAnimationFrame === 'function') {
      if (pendingFrameId !== null) return;
      pendingFrameId = requestAnimationFrame(() => {
        pendingFrameId = null;
        if (!disposed && options.enabled !== false) {
          sync();
        }
      });
      return;
    }
    if (pendingMicrotaskScheduled) return;
    pendingMicrotaskScheduled = true;
    const epoch = pendingMicrotaskEpoch;
    queueMicrotask(() => {
      if (epoch !== pendingMicrotaskEpoch) return;
      pendingMicrotaskScheduled = false;
      if (!disposed && options.enabled !== false) {
        sync();
      }
    });
  };

  scrollableRegionSyncRegistry.set(node, sync);

  const syncObservedChildren = (): void => {
    if (!resizeObserver || !observersAttached) return;
    const nextChildren = new Set<Element>(Array.from(node.children));
    for (const prevChild of observedChildren) {
      if (!nextChildren.has(prevChild)) {
        resizeObserver.unobserve(prevChild);
        observedChildren.delete(prevChild);
      }
    }
    for (const nextChild of nextChildren) {
      if (!observedChildren.has(nextChild)) {
        resizeObserver.observe(nextChild);
        observedChildren.add(nextChild);
      }
    }
  };

  const handleWindowResize = (): void => {
    scheduleSync();
  };
  const handleScroll = (): void => {
    scheduleSync();
  };

  const attachObservers = (): void => {
    if (disposed || observersAttached) return;
    observersAttached = true;

    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        scheduleSync();
      });
    }
    if (resizeObserver) {
      resizeObserver.observe(node);
      syncObservedChildren();
    }

    if (!mutationObserver && typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver((records) => {
        if (records.some((record) => record.type === 'childList' && record.target === node)) {
          syncObservedChildren();
        }
        scheduleSync();
      });
    }
    mutationObserver?.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: SCROLLABLE_MUTATION_ATTRIBUTES,
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleWindowResize);
    }
    node.addEventListener('scroll', handleScroll, { passive: true });
  };

  const detachObservers = (): void => {
    if (!observersAttached) return;
    observersAttached = false;
    resizeObserver?.disconnect();
    observedChildren.clear();
    mutationObserver?.disconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', handleWindowResize);
    }
    node.removeEventListener('scroll', handleScroll);
  };

  if (options.enabled !== false) {
    attachObservers();
    sync();
    scheduleSync();
  } else {
    sync();
  }

  return {
    update(nextOptions: ScrollableRegionOptions = {}): void {
      if (disposed) return;
      cancelScheduledSync();
      options = nextOptions;
      if (options.enabled !== false) {
        attachObservers();
      } else {
        detachObservers();
      }
      sync();
    },
    sync,
    destroy(): void {
      if (disposed) return;
      disposed = true;
      cancelScheduledSync();
      scrollableRegionSyncRegistry.delete(node);
      detachObservers();
      removeAttributeIfPresent(node, 'data-scrollable-region');
      clearManagedRegionState();
    },
  };
}

function isAriaDisabled(element: Element): boolean {
  return element.getAttribute('aria-disabled')?.trim().toLowerCase() === 'true';
}

function isHiddenOrInert(element: Element): boolean {
  let current: Element | null = element;
  while (current) {
    if (current.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
    for (let ancestor: Element | null = current; ancestor; ancestor = ancestor.parentElement) {
      if ((ancestor as HTMLElement).inert) return true;
    }
    const ownerDoc: Document | null = current.ownerDocument;
    const frame: Element | null =
      ownerDoc && typeof document !== 'undefined' && ownerDoc !== document
        ? ((ownerDoc.defaultView?.frameElement as Element | null | undefined) ?? null)
        : null;
    current = frame;
  }
  return false;
}

function resolveHostFrameElement(element: Element): HTMLElement | null {
  if (typeof document === 'undefined' || element.ownerDocument === document) return null;
  const frame = element.ownerDocument?.defaultView?.frameElement ?? null;
  return frame && typeof (frame as HTMLElement).focus === 'function'
    ? (frame as HTMLElement)
    : null;
}

export function isFocusableElement(element: HTMLElement): boolean {
  return (
    element.tabIndex >= 0 &&
    !element.matches(':disabled') &&
    !isAriaDisabled(element) &&
    !isHiddenOrInert(element)
  );
}

function canRestoreFocusTarget<T extends FocusableTarget>(
  element: T | null | undefined,
): element is T {
  if (!element || typeof element.focus !== 'function' || !element.isConnected) return false;
  const ownerDoc = element.ownerDocument;
  if (
    (typeof document !== 'undefined' &&
      (element === document.body || element === document.documentElement)) ||
    element === ownerDoc?.body ||
    element === ownerDoc?.documentElement
  ) {
    return false;
  }
  if (
    element.hasAttribute('disabled') ||
    element.matches(':disabled') ||
    isAriaDisabled(element) ||
    isHiddenOrInert(element)
  ) {
    return false;
  }
  if (typeof document !== 'undefined' && ownerDoc !== document) {
    const frameElement = resolveHostFrameElement(element);
    if (!frameElement || !canRestoreFocusTarget(frameElement)) return false;
  }
  return true;
}

function findFirstFocusableElement(
  candidates: ArrayLike<HTMLElement>,
): { element: HTMLElement; index: number } | null {
  for (let index = 0; index < candidates.length; index += 1) {
    const element = candidates[index];
    if (element && isFocusableElement(element)) {
      return { element, index };
    }
  }
  return null;
}

function findLastFocusableElement(
  candidates: ArrayLike<HTMLElement>,
  minIndex = 0,
): { element: HTMLElement; index: number } | null {
  for (let index = candidates.length - 1; index >= minIndex; index -= 1) {
    const element = candidates[index];
    if (element && isFocusableElement(element)) {
      return { element, index };
    }
  }
  return null;
}

export function activeElement(): HTMLElement | null {
  return typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
}

export function focusViewEntry(node: HTMLElement): void {
  queueMicrotask(() => {
    if (canRestoreFocusTarget(node) && !canRestoreFocusTarget(activeElement())) {
      node.focus({ preventScroll: true });
    }
  });
}

export function focusFirstElement(container: HTMLElement | null, options?: FocusOptions): void {
  if (!container) return;
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const first = findFirstFocusableElement(candidates)?.element;
  (first ?? container).focus(options);
}

function canFocusModalTarget(
  container: HTMLElement,
  target: HTMLElement | null | undefined,
): target is HTMLElement {
  if (!canRestoreFocusTarget(target) || !container.contains(target)) return false;
  return isFocusableElement(target) || target.getAttribute('tabindex')?.trim() === '-1';
}

export function focusModal(
  getContainer: () => HTMLElement | null,
  resolveTarget?: (container: HTMLElement) => HTMLElement | null | undefined,
  options?: FocusOptions,
): void {
  void tick().then(() => {
    const container = getContainer();
    if (!container || isHiddenOrInert(container)) return;
    const target = resolveTarget?.(container);
    if (canFocusModalTarget(container, target)) {
      target.focus(options);
      return;
    }
    focusFirstElement(container, options);
  });
}

export function restoreFocus(element: FocusableTarget | null, fallback?: HTMLElement | null): void {
  if (canRestoreFocusTarget(element)) {
    const frameElement = resolveHostFrameElement(element);
    if (frameElement) {
      frameElement.focus({ preventScroll: true });
      element.focus({ preventScroll: true });
    } else {
      element.focus();
    }
    return;
  }
  if (!canRestoreFocusTarget(fallback)) return;
  if (fallback.matches(FOCUSABLE_SELECTOR) && fallback.tabIndex >= 0 && !isAriaDisabled(fallback)) {
    fallback.focus();
    return;
  }
  focusFirstElement(fallback);
}

export function restoreModalFocus(
  element: FocusableTarget | null,
  fallback?: HTMLElement | null | (() => HTMLElement | null),
): void {
  void tick().then(() =>
    restoreFocus(element, typeof fallback === 'function' ? fallback() : fallback),
  );
}

function isBeforeIndex(
  candidates: ArrayLike<HTMLElement>,
  target: Element | null,
  endIndex: number,
): boolean {
  if (!target) return false;
  for (let index = 0; index < endIndex; index += 1) {
    if (candidates[index] === target) return true;
  }
  return false;
}

function isAfterIndex(
  candidates: ArrayLike<HTMLElement>,
  target: Element | null,
  startIndex: number,
): boolean {
  if (!target) return false;
  for (let index = startIndex + 1; index < candidates.length; index += 1) {
    if (candidates[index] === target) return true;
  }
  return false;
}

export function trapModalKeydown(
  event: KeyboardEvent,
  container: HTMLElement,
  close: () => void,
): void {
  if (event.defaultPrevented) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
    return;
  }
  if (event.key !== 'Tab') return;

  syncScrollableRegions(container);
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const firstMatch = findFirstFocusableElement(candidates);
  if (!firstMatch) {
    event.preventDefault();
    container.focus();
    return;
  }

  const first = firstMatch.element;
  const lastMatch = findLastFocusableElement(candidates, firstMatch.index + 1) ?? firstMatch;
  const last = lastMatch.element;
  const active = document.activeElement;
  if (
    event.shiftKey &&
    (active === first ||
      !container.contains(active) ||
      isBeforeIndex(candidates, active, firstMatch.index))
  ) {
    event.preventDefault();
    last.focus();
  } else if (
    !event.shiftKey &&
    (active === last ||
      !container.contains(active) ||
      isAfterIndex(candidates, active, lastMatch.index))
  ) {
    event.preventDefault();
    first.focus();
  }
}
