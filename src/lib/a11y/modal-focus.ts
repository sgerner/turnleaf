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

export type FocusRestoreTarget = HTMLElement | SVGElement;

function isAriaDisabled(element: Element): boolean {
  return element.getAttribute('aria-disabled')?.trim().toLowerCase() === 'true';
}

function isElementConnectedToDocument(element: Element): boolean {
  if (!element.isConnected) return false;
  const ownerDoc = element.ownerDocument;
  if (!ownerDoc || typeof document === 'undefined' || ownerDoc === document) return true;
  const frame = ownerDoc.defaultView?.frameElement as Element | null | undefined;
  return Boolean(frame && frame.isConnected);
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

export function isFocusableElement(element: HTMLElement): boolean {
  return (
    element.tabIndex >= 0 &&
    !element.matches(':disabled') &&
    !isAriaDisabled(element) &&
    !isHiddenOrInert(element)
  );
}

function canRestoreFocusTarget(
  element: FocusRestoreTarget | null | undefined,
): element is FocusRestoreTarget {
  if (!element || typeof element.focus !== 'function') return false;
  const ownerDoc = element.ownerDocument;
  return Boolean(
    isElementConnectedToDocument(element) &&
    element !== document.body &&
    element !== document.documentElement &&
    element !== ownerDoc?.body &&
    element !== ownerDoc?.documentElement &&
    !element.hasAttribute('disabled') &&
    !element.matches(':disabled') &&
    !isAriaDisabled(element) &&
    !isHiddenOrInert(element),
  );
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

export function restoreFocus(
  element: FocusRestoreTarget | null,
  fallback?: HTMLElement | null,
): void {
  if (canRestoreFocusTarget(element)) {
    const ownerDoc = element.ownerDocument;
    const hostFrame =
      ownerDoc && typeof document !== 'undefined' && ownerDoc !== document
        ? (ownerDoc.defaultView?.frameElement as HTMLElement | null | undefined)
        : null;
    if (hostFrame?.isConnected) {
      hostFrame.focus({ preventScroll: true });
      element.focus({ preventScroll: true });
      return;
    }
    element.focus();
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
  element: FocusRestoreTarget | null,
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
