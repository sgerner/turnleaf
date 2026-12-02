import { tick } from 'svelte';
import type { ActionReturn } from 'svelte/action';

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

const HIDDEN_OR_INERT_SELECTOR = '[hidden], [inert], [aria-hidden="true"]';

const DEFAULT_FALLBACK_SELECTORS = [
  '#library-search',
  '#library-results',
  '.reader-shell',
  'h1',
  '[role="alert"]',
  'main',
] as const;

const FOCUS_AVAILABILITY_ATTRIBUTES = ['disabled', 'hidden', 'inert', 'aria-hidden'];

const activeModalStack: HTMLElement[] = [];

export type FocusViewEntryOptions = {
  force?: boolean;
  target?: string;
};

export type FocusFallbackTarget =
  string | readonly string[] | HTMLElement | (() => HTMLElement | string | null | undefined) | null;

export type ModalFocusTrapOptions = (() => void) | { onClose: () => void };

function isHiddenOrInert(element: Element): boolean {
  if (element.closest(HIDDEN_OR_INERT_SELECTOR)) return true;
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (current instanceof HTMLElement && current.inert) return true;
  }
  return false;
}

function isAvailableElement(element: Element | null | undefined): element is HTMLElement {
  return (
    element instanceof HTMLElement &&
    element.isConnected &&
    !element.hasAttribute('disabled') &&
    !element.matches(':disabled') &&
    !isHiddenOrInert(element)
  );
}

function ensureProgrammaticFocus(element: HTMLElement): void {
  if (!element.hasAttribute('tabindex') && element.tabIndex < 0) {
    element.setAttribute('tabindex', '-1');
  }
}

function focusElement(element: HTMLElement | null | undefined): boolean {
  if (!isAvailableElement(element)) return false;
  ensureProgrammaticFocus(element);
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

export function hasLostFocus(): boolean {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    active === document.documentElement ||
    !active.isConnected ||
    active.hasAttribute('disabled') ||
    active.matches(':disabled') ||
    isHiddenOrInert(active)
  );
}

function getTopmostActiveModal(): HTMLElement | null {
  for (let index = activeModalStack.length - 1; index >= 0; index -= 1) {
    const candidate = activeModalStack[index];
    if (!candidate || !candidate.isConnected) {
      activeModalStack.splice(index, 1);
      continue;
    }
    if (!isHiddenOrInert(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isTopmostModalContainer(container: HTMLElement): boolean {
  const topmost = getTopmostActiveModal();
  return topmost === null || topmost === container;
}

function queryAvailableElement(selector: string, root: ParentNode = document): HTMLElement | null {
  for (const candidate of root.querySelectorAll<HTMLElement>(selector)) {
    if (isAvailableElement(candidate)) return candidate;
  }
  return null;
}

function resolveFallbackElement(target: FocusFallbackTarget | undefined): HTMLElement | null {
  if (typeof target === 'function') {
    const resolved = target();
    if (typeof resolved === 'string') {
      return queryAvailableElement(resolved) ?? resolveDefaultFallback();
    }
    if (isAvailableElement(resolved)) return resolved;
    return resolveDefaultFallback();
  }
  if (typeof target === 'string') {
    return queryAvailableElement(target) ?? resolveDefaultFallback();
  }
  if (!target) {
    return resolveDefaultFallback();
  }
  if (target instanceof HTMLElement) {
    return isAvailableElement(target) ? target : resolveDefaultFallback();
  }
  for (const selector of target) {
    const match = queryAvailableElement(selector);
    if (match) return match;
  }
  return resolveDefaultFallback();
}

function resolveDefaultFallback(): HTMLElement | null {
  for (const selector of DEFAULT_FALLBACK_SELECTORS) {
    const match = queryAvailableElement(selector);
    if (match) return match;
  }
  return null;
}

export function isFocusableElement(element: HTMLElement): boolean {
  return element.tabIndex >= 0 && !element.matches(':disabled') && !isHiddenOrInert(element);
}

function canRestoreFocusTarget(element: HTMLElement | null | undefined): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    element !== document.body &&
    element !== document.documentElement &&
    !element.hasAttribute('disabled') &&
    !element.matches(':disabled') &&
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

export function focusFirstElement(container: HTMLElement | null): void {
  if (!container) return;
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const first = findFirstFocusableElement(candidates)?.element;
  focusElement(first ?? container);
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
      focusElement(target);
      return;
    }
    focusFirstElement(container);
  });
}

export function restoreFocus(
  element: HTMLElement | null,
  fallback?: HTMLElement | null,
  options?: { useDefaultFallback?: boolean },
): void {
  const activeModal = getTopmostActiveModal();
  if (
    canRestoreFocusTarget(element) &&
    (!activeModal || activeModal.contains(element)) &&
    focusElement(element)
  ) {
    return;
  }
  if (canRestoreFocusTarget(fallback) && (!activeModal || activeModal.contains(fallback))) {
    if (fallback.matches(FOCUSABLE_SELECTOR) && fallback.tabIndex >= 0) {
      focusElement(fallback);
      return;
    }
    focusFirstElement(fallback);
    return;
  }
  if (!hasLostFocus() && (!activeModal || activeModal.contains(document.activeElement))) return;

  if (activeModal) {
    focusFirstElement(activeModal);
    return;
  }

  if (element?.isConnected && !isHiddenOrInert(element) && element.hasAttribute('data-book-open')) {
    const card = element.closest<HTMLElement>('[data-book-id]');
    const cardActions = card ? queryAvailableElement('[data-book-actions]', card) : null;
    if (focusElement(cardActions)) return;
  }

  if (options?.useDefaultFallback !== false) {
    focusElement(resolveDefaultFallback());
  }
}

export function restoreModalFocus(
  element: HTMLElement | null,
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
  if (event.defaultPrevented || !isTopmostModalContainer(container)) return;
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
    focusElement(container);
    return;
  }

  const first = firstMatch.element;
  const last = findLastFocusableElement(candidates, firstMatch.index + 1) ?? first;
  const active = document.activeElement;
  const outsideModal = !container.contains(active) || hasLostFocus();
  if (event.shiftKey && (active === first || outsideModal)) {
    event.preventDefault();
    focusElement(last);
  } else if (!event.shiftKey && (active === last || outsideModal)) {
    event.preventDefault();
    focusElement(first);
  }
}

export function focusViewEntry(
  node: HTMLElement,
  options?: FocusViewEntryOptions,
): ActionReturn<FocusViewEntryOptions | undefined> {
  let currentOptions = options;
  let destroyed = false;

  const applyFocus = (force: boolean): void => {
    if (destroyed || !isAvailableElement(node)) return;
    if (!force && !hasLostFocus()) return;
    const target = currentOptions?.target
      ? (queryAvailableElement(currentOptions.target, node) ?? node)
      : node;
    focusElement(target);
  };

  applyFocus(Boolean(currentOptions?.force));
  queueMicrotask(() => applyFocus(false));

  return {
    update(next) {
      currentOptions = next;
    },
    destroy() {
      destroyed = true;
    },
  };
}

export function focusAfterUnmount(
  node: HTMLElement,
  target?: FocusFallbackTarget,
): ActionReturn<FocusFallbackTarget | undefined> {
  let currentTarget = target;
  let hadFocus = node.contains(document.activeElement);
  let restoredWhileUnavailable = false;
  let observer: MutationObserver | null = null;
  let destroyed = false;

  const stopObserving = (): void => {
    observer?.disconnect();
    observer = null;
  };

  const resolveContainedFallback = (): boolean => {
    const candidate = resolveFallbackElement(currentTarget);
    const activeModal =
      getTopmostActiveModal() ??
      (node.isConnected ? node.closest<HTMLElement>('[aria-modal="true"]') : null);
    if (activeModal && isAvailableElement(activeModal)) {
      if (candidate && activeModal.contains(candidate) && focusElement(candidate)) {
        return true;
      }
      focusFirstElement(activeModal);
      return activeModal.contains(document.activeElement);
    }
    return focusElement(candidate);
  };

  const restoreToFallback = (): boolean => {
    if (!hasLostFocus() && !node.contains(document.activeElement)) return false;
    return resolveContainedFallback();
  };

  const syncFocusAvailability = (): void => {
    if (destroyed || !node.isConnected) return;
    if (!isAvailableElement(node)) {
      if (hadFocus && !restoredWhileUnavailable) {
        if (restoreToFallback()) {
          restoredWhileUnavailable = true;
          hadFocus = false;
          stopObserving();
        } else {
          queueMicrotask(() => {
            if (destroyed || !hadFocus || restoredWhileUnavailable || isAvailableElement(node)) {
              return;
            }
            if (restoreToFallback()) {
              restoredWhileUnavailable = true;
              hadFocus = false;
              stopObserving();
            }
          });
        }
      }
      return;
    }
    restoredWhileUnavailable = false;
    if (!node.contains(document.activeElement)) {
      hadFocus = false;
      stopObserving();
    }
  };

  const startObserving = (): void => {
    if (observer || destroyed || typeof MutationObserver === 'undefined' || !document.body) return;
    observer = new MutationObserver(() => {
      syncFocusAvailability();
    });
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: FOCUS_AVAILABILITY_ATTRIBUTES,
    });
  };

  const onFocusIn = (): void => {
    hadFocus = true;
    restoredWhileUnavailable = false;
    startObserving();
  };

  const onFocusOut = (): void => {
    queueMicrotask(() => {
      syncFocusAvailability();
    });
  };

  node.addEventListener('focusin', onFocusIn);
  node.addEventListener('focusout', onFocusOut);
  if (hadFocus) {
    startObserving();
  }

  return {
    update(next) {
      currentTarget = next;
      syncFocusAvailability();
    },
    destroy() {
      destroyed = true;
      stopObserving();
      node.removeEventListener('focusin', onFocusIn);
      node.removeEventListener('focusout', onFocusOut);
      if (restoredWhileUnavailable || (!hadFocus && !node.contains(document.activeElement))) return;
      hadFocus = false;
      if (!restoreToFallback()) {
        queueMicrotask(() => {
          restoreToFallback();
        });
      }
    },
  };
}

export function modalFocusTrap(
  node: HTMLElement,
  options: ModalFocusTrapOptions,
): ActionReturn<ModalFocusTrapOptions> {
  let getClose = (): (() => void) => (typeof options === 'function' ? options : options.onClose);
  let destroyed = false;

  const existingIndex = activeModalStack.indexOf(node);
  if (existingIndex !== -1) {
    activeModalStack.splice(existingIndex, 1);
  }
  activeModalStack.push(node);

  const focusInitial = (): void => {
    if (
      destroyed ||
      !isAvailableElement(node) ||
      !isTopmostModalContainer(node) ||
      node.contains(document.activeElement)
    ) {
      return;
    }
    focusFirstElement(node);
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (
      destroyed ||
      event.defaultPrevented ||
      !node.isConnected ||
      isHiddenOrInert(node) ||
      !isTopmostModalContainer(node)
    ) {
      return;
    }
    trapModalKeydown(event, node, getClose());
  };

  focusInitial();
  queueMicrotask(focusInitial);
  document.addEventListener('keydown', onKeydown);

  return {
    update(next) {
      getClose = () => (typeof next === 'function' ? next : next.onClose);
    },
    destroy() {
      destroyed = true;
      const stackIndex = activeModalStack.indexOf(node);
      if (stackIndex !== -1) {
        activeModalStack.splice(stackIndex, 1);
      }
      document.removeEventListener('keydown', onKeydown);
      queueMicrotask(() => {
        const nextTopmost = getTopmostActiveModal();
        if (nextTopmost && hasLostFocus()) {
          focusFirstElement(nextTopmost);
        }
      });
    },
  };
}
