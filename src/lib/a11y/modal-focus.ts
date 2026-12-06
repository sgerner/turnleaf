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

function isHiddenOrInert(element: Element): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
  for (let current: Element | null = element; current; current = current.parentElement) {
    if ((current as HTMLElement).inert) return true;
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
  return element.tabIndex >= 0 && !element.matches(':disabled') && !isHiddenOrInert(element);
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
): HTMLElement | null {
  for (let index = candidates.length - 1; index >= minIndex; index -= 1) {
    const element = candidates[index];
    if (element && isFocusableElement(element)) {
      return element;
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

export function focusFirstElement(container: HTMLElement | null): void {
  if (!container) return;
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const first = findFirstFocusableElement(candidates)?.element;
  (first ?? container).focus();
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
): void {
  void tick().then(() => {
    const container = getContainer();
    if (!container || isHiddenOrInert(container)) return;
    const target = resolveTarget?.(container);
    if (canFocusModalTarget(container, target)) {
      target.focus();
      return;
    }
    focusFirstElement(container);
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
  if (fallback.matches(FOCUSABLE_SELECTOR) && fallback.tabIndex >= 0) {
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

  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const firstMatch = findFirstFocusableElement(candidates);
  if (!firstMatch) {
    event.preventDefault();
    container.focus();
    return;
  }

  const first = firstMatch.element;
  const last = findLastFocusableElement(candidates, firstMatch.index + 1) ?? first;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !container.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !container.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}
