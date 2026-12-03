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

const IGNORED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE']);
const EXPLICIT_OPENER_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);

interface SavedElementSnapshot {
  hadInertAttribute: boolean;
  previousInert: boolean;
  previousAriaHidden: string | null;
}

interface SavedElementState extends SavedElementSnapshot {
  count: number;
}

interface SavedIframeSnapshot extends SavedElementSnapshot {
  previousTabIndex: string | null;
}

interface SavedIframeState extends SavedIframeSnapshot {
  count: number;
  removeFocusGuard: () => void;
}

export interface ModalStateSnapshot {
  elements: WeakMap<HTMLElement, SavedElementSnapshot>;
  iframes: WeakMap<HTMLIFrameElement, SavedIframeSnapshot>;
}

interface ActiveModalEntry {
  container: HTMLElement;
  syncAncestors: () => void;
}

const isolatedElements = new WeakMap<HTMLElement, SavedElementState>();
const isolatedIframes = new WeakMap<HTMLIFrameElement, SavedIframeState>();
const activeModalStacks = new WeakMap<Document, ActiveModalEntry[]>();

function isNode(value: unknown): value is Node {
  if (!value || typeof value !== 'object') return false;
  if (typeof Node !== 'undefined' && value instanceof Node) return true;
  const candidate = value as { nodeType?: unknown; nodeName?: unknown; ownerDocument?: Document };
  const view = candidate.ownerDocument?.defaultView;
  if (view?.Node && value instanceof view.Node) return true;
  return typeof candidate.nodeType === 'number' && typeof candidate.nodeName === 'string';
}

function isHtmlElement(value: unknown): value is HTMLElement {
  if (!value || typeof value !== 'object') return false;
  if (typeof HTMLElement !== 'undefined' && value instanceof HTMLElement) return true;
  const node = value as Node & {
    ownerDocument?: Document | null;
    namespaceURI?: string | null;
  };
  const view = node.ownerDocument?.defaultView;
  if (view?.HTMLElement && value instanceof view.HTMLElement) return true;
  return (
    node.nodeType === 1 &&
    node.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
    typeof (value as HTMLElement).focus === 'function'
  );
}

function isIframeElement(value: unknown): value is HTMLIFrameElement {
  if (!isHtmlElement(value)) return false;
  if (typeof HTMLIFrameElement !== 'undefined' && value instanceof HTMLIFrameElement) {
    return true;
  }
  const view = value.ownerDocument?.defaultView;
  if (view?.HTMLIFrameElement && value instanceof view.HTMLIFrameElement) return true;
  return value.tagName === 'IFRAME';
}

function getFrameElement(doc: Document | null | undefined): HTMLElement | null {
  try {
    const frame = doc?.defaultView?.frameElement;
    return isHtmlElement(frame) ? frame : null;
  } catch {
    return null;
  }
}

function topConnectedModal(doc: Document | null | undefined): ActiveModalEntry | null {
  if (!doc) return null;
  const stack = activeModalStacks.get(doc);
  if (!stack) return null;
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const candidate = stack[index];
    if (candidate?.container.isConnected) return candidate;
  }
  return null;
}

function syncActiveModals(doc: Document | null | undefined): void {
  if (!doc) return;
  const stack = activeModalStacks.get(doc);
  if (!stack) return;
  for (const entry of stack) {
    if (entry.container.isConnected) entry.syncAncestors();
  }
}

function syncActiveModalsForElement(element: HTMLElement): void {
  const doc = element.ownerDocument;
  const stack = activeModalStacks.get(doc);
  if (!stack) return;
  const insideActiveModal = stack.some(
    (entry) => entry.container.isConnected && entry.container.contains(element),
  );
  if (!insideActiveModal) return;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (
      isolatedElements.has(current) ||
      (isIframeElement(current) && isolatedIframes.has(current))
    ) {
      syncActiveModals(doc);
      return;
    }
  }
}

function setInertState(element: HTMLElement, value: boolean): void {
  element.inert = value;
  if (value) element.setAttribute('inert', '');
  else element.removeAttribute('inert');
}

function restoreInertState(
  element: HTMLElement,
  previousInert: boolean,
  hadInertAttribute: boolean,
): void {
  element.inert = previousInert;
  if (hadInertAttribute) element.setAttribute('inert', '');
  else element.removeAttribute('inert');
}

function restoreAttribute(element: HTMLElement, name: string, previous: string | null): void {
  if (previous === null) element.removeAttribute(name);
  else element.setAttribute(name, previous);
}

function isHiddenOrInert(element: HTMLElement): boolean {
  let scopeTarget: HTMLElement | null = element;
  while (scopeTarget) {
    syncActiveModalsForElement(scopeTarget);
    if (scopeTarget.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
    for (let current: HTMLElement | null = scopeTarget; current; current = current.parentElement) {
      if (current.inert) return true;
    }
    scopeTarget = getFrameElement(scopeTarget.ownerDocument);
  }
  return false;
}

export function isFocusableElement(element: HTMLElement): boolean {
  return (
    isHtmlElement(element) &&
    element.tabIndex >= 0 &&
    !element.matches(':disabled') &&
    !isHiddenOrInert(element)
  );
}

export function canCaptureFocusTarget(
  element: HTMLElement | null | undefined,
  options?: { allowDisabled?: boolean },
): element is HTMLElement {
  if (!isHtmlElement(element) || !element.isConnected) return false;
  const doc = element.ownerDocument;
  if (
    element === doc.body ||
    element === doc.documentElement ||
    Boolean(element.closest('[hidden]'))
  ) {
    return false;
  }
  const allowDisabled = options?.allowDisabled === true;
  if (!allowDisabled && (element.hasAttribute('disabled') || element.matches(':disabled'))) {
    return false;
  }
  return (
    element.matches(FOCUSABLE_SELECTOR) ||
    (allowDisabled && EXPLICIT_OPENER_TAGS.has(element.tagName)) ||
    element.tabIndex >= 0 ||
    element.getAttribute('tabindex')?.trim() === '-1'
  );
}

function isHiddenOrInertWithSnapshot(
  element: HTMLElement,
  snapshot?: ModalStateSnapshot | null,
): boolean {
  let scopeTarget: HTMLElement | null = element;
  while (scopeTarget) {
    syncActiveModalsForElement(scopeTarget);
    for (let current: HTMLElement | null = scopeTarget; current; current = current.parentElement) {
      if (current.hasAttribute('hidden')) return true;
      const snap = snapshot?.elements.get(current);
      const isInert = snap
        ? snap.previousInert || snap.hadInertAttribute
        : current.inert || current.hasAttribute('inert');
      const ariaHidden = snap ? snap.previousAriaHidden : current.getAttribute('aria-hidden');
      if (isInert || ariaHidden === 'true') return true;
    }
    scopeTarget = getFrameElement(scopeTarget.ownerDocument);
  }
  return false;
}

export function canCaptureModalOpener(
  element: HTMLElement | null | undefined,
  snapshot?: ModalStateSnapshot | null,
  options?: { allowDisabled?: boolean },
): element is HTMLElement {
  return canCaptureFocusTarget(element, options) && !isHiddenOrInertWithSnapshot(element, snapshot);
}

export function canRestoreFocusTarget(
  element: HTMLElement | null | undefined,
): element is HTMLElement {
  return canCaptureFocusTarget(element) && !isHiddenOrInert(element);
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

export function activeElement(doc?: Document | null): HTMLElement | null {
  const targetDoc = doc === undefined ? (typeof document !== 'undefined' ? document : null) : doc;
  const active = targetDoc?.activeElement;
  return isHtmlElement(active) ? active : null;
}

export function focusViewEntry(node: HTMLElement): void {
  queueMicrotask(() => {
    if (canRestoreFocusTarget(node) && !canRestoreFocusTarget(activeElement(node.ownerDocument))) {
      node.focus({ preventScroll: true });
    }
  });
}

export function focusFirstElement(container: HTMLElement | null): void {
  if (!container) return;
  syncActiveModals(container.ownerDocument);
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

function canUseFallbackContainer(element: HTMLElement | null | undefined): element is HTMLElement {
  if (!isHtmlElement(element) || !element.isConnected) return false;
  const doc = element.ownerDocument;
  return Boolean(
    element !== doc.body &&
    element !== doc.documentElement &&
    !element.hasAttribute('disabled') &&
    !element.matches(':disabled') &&
    !isHiddenOrInert(element),
  );
}

export function restoreFocus(element: HTMLElement | null, fallback?: HTMLElement | null): void {
  if (canRestoreFocusTarget(element)) {
    element.focus();
    return;
  }
  if (!canUseFallbackContainer(fallback)) return;
  if (fallback.matches(FOCUSABLE_SELECTOR) && fallback.tabIndex >= 0) {
    fallback.focus();
    return;
  }
  focusFirstElement(fallback);
}

function resolveModalBoundary(
  element: HTMLElement,
  boundarySelector = '.app-stage',
): HTMLElement | null {
  return (
    (boundarySelector === '.app-stage' ? element.closest<HTMLElement>('.app-shell') : null) ??
    element.closest<HTMLElement>(boundarySelector) ??
    element.ownerDocument.body ??
    element.ownerDocument.documentElement
  );
}

export function snapshotModalBackground(
  reference: HTMLElement | null | undefined,
  boundarySelector = '.app-stage',
): ModalStateSnapshot | null {
  if (!reference?.isConnected) return null;
  const boundary = resolveModalBoundary(reference, boundarySelector);
  if (!boundary) return null;

  const elements = new WeakMap<HTMLElement, SavedElementSnapshot>();
  const iframes = new WeakMap<HTMLIFrameElement, SavedIframeSnapshot>();
  const recordElement = (el: HTMLElement): void => {
    const saved = isolatedElements.get(el);
    elements.set(el, {
      hadInertAttribute: saved ? saved.hadInertAttribute : el.hasAttribute('inert'),
      previousInert: saved ? saved.previousInert : Boolean(el.inert),
      previousAriaHidden: saved ? saved.previousAriaHidden : el.getAttribute('aria-hidden'),
    });
    if (isIframeElement(el)) {
      const savedFrame = isolatedIframes.get(el);
      iframes.set(el, {
        hadInertAttribute: savedFrame ? savedFrame.hadInertAttribute : el.hasAttribute('inert'),
        previousInert: savedFrame ? savedFrame.previousInert : Boolean(el.inert),
        previousAriaHidden: savedFrame
          ? savedFrame.previousAriaHidden
          : el.getAttribute('aria-hidden'),
        previousTabIndex: savedFrame ? savedFrame.previousTabIndex : el.getAttribute('tabindex'),
      });
    }
  };

  recordElement(boundary);
  for (const el of boundary.querySelectorAll<HTMLElement>('*')) {
    if (isHtmlElement(el)) recordElement(el);
  }
  return { elements, iframes };
}

function attachIsolatedIframeFocusGuard(iframe: HTMLIFrameElement): () => void {
  let activeInnerDoc: Document | null = null;

  const handleInnerFocusIn = (event: FocusEvent): void => {
    const state = isolatedIframes.get(iframe);
    if (!state || state.count <= 0) return;
    if (activeInnerDoc && topConnectedModal(activeInnerDoc)) return;
    const topOuter = topConnectedModal(iframe.ownerDocument);
    if (!topOuter) return;
    if (isHtmlElement(event.target)) {
      event.target.blur();
    }
    focusFirstElement(topOuter.container);
  };

  const bindInnerDoc = (): void => {
    let nextDoc: Document | null;
    try {
      nextDoc = iframe.contentDocument;
    } catch {
      nextDoc = null;
    }
    if (nextDoc === activeInnerDoc) return;
    activeInnerDoc?.removeEventListener('focusin', handleInnerFocusIn, true);
    activeInnerDoc = nextDoc;
    activeInnerDoc?.addEventListener('focusin', handleInnerFocusIn, true);
  };

  bindInnerDoc();
  iframe.addEventListener('load', bindInnerDoc);
  return () => {
    iframe.removeEventListener('load', bindInnerDoc);
    activeInnerDoc?.removeEventListener('focusin', handleInnerFocusIn, true);
    activeInnerDoc = null;
  };
}

export function isolateModalBackground(
  container: HTMLElement | null,
  boundarySelector = '.app-stage',
  snapshot?: ModalStateSnapshot | null,
): () => void {
  if (!container || !container.isConnected) return () => {};

  const modalContainer = container;
  const doc = modalContainer.ownerDocument;
  const initialBoundary = resolveModalBoundary(modalContainer, boundarySelector);
  if (!initialBoundary) return () => {};

  const sessionElements = new Set<HTMLElement>();
  const sessionIframes = new Set<HTMLIFrameElement>();
  const observedAncestors = new Set<HTMLElement>();
  let activeSnapshot: ModalStateSnapshot | null = snapshot ?? null;
  let released = false;

  const entry: ActiveModalEntry = {
    container: modalContainer,
    syncAncestors,
  };
  const initialStack = activeModalStacks.get(doc) ?? [];
  initialStack.push(entry);
  activeModalStacks.set(doc, initialStack);

  const hasUpperModal = (predicate: (upper: HTMLElement) => boolean): boolean => {
    const stack = activeModalStacks.get(doc);
    const entryIndex = stack ? stack.indexOf(entry) : -1;
    if (!stack || entryIndex < 0) return false;
    for (let index = entryIndex + 1; index < stack.length; index += 1) {
      const upper = stack[index]?.container;
      if (upper?.isConnected && predicate(upper)) return true;
    }
    return false;
  };

  const isUpperModalBranch = (candidate: HTMLElement): boolean =>
    hasUpperModal((upper) => upper === candidate || candidate.contains(upper));

  const releaseIframe = (iframe: HTMLIFrameElement): void => {
    if (!sessionIframes.delete(iframe)) return;
    const state = isolatedIframes.get(iframe);
    if (!state) return;
    state.count -= 1;
    if (state.count > 0) return;
    isolatedIframes.delete(iframe);
    state.removeFocusGuard();
    restoreInertState(iframe, state.previousInert, state.hadInertAttribute);
    restoreAttribute(iframe, 'aria-hidden', state.previousAriaHidden);
    restoreAttribute(iframe, 'tabindex', state.previousTabIndex);
  };

  const releaseElement = (element: HTMLElement): void => {
    if (!sessionElements.delete(element)) return;
    const state = isolatedElements.get(element);
    if (!state) return;
    state.count -= 1;
    if (state.count > 0) return;
    isolatedElements.delete(element);
    if (!element.hasAttribute('data-modal-backdrop')) {
      restoreInertState(element, state.previousInert, state.hadInertAttribute);
    }
    restoreAttribute(element, 'aria-hidden', state.previousAriaHidden);
  };

  const isolateIframe = (iframe: HTMLIFrameElement, nextIframes: Set<HTMLIFrameElement>): void => {
    if (isUpperModalBranch(iframe)) return;
    nextIframes.add(iframe);
    if (!sessionIframes.has(iframe)) {
      sessionIframes.add(iframe);
      const existing = isolatedIframes.get(iframe);
      if (existing) {
        existing.count += 1;
      } else {
        const prior = activeSnapshot?.iframes.get(iframe);
        isolatedIframes.set(iframe, {
          count: 1,
          hadInertAttribute: prior ? prior.hadInertAttribute : iframe.hasAttribute('inert'),
          previousInert: prior ? prior.previousInert : Boolean(iframe.inert),
          previousAriaHidden: prior ? prior.previousAriaHidden : iframe.getAttribute('aria-hidden'),
          previousTabIndex: prior ? prior.previousTabIndex : iframe.getAttribute('tabindex'),
          removeFocusGuard: attachIsolatedIframeFocusGuard(iframe),
        });
      }
    }
    setInertState(iframe, true);
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
  };

  const isolateSibling = (
    sibling: HTMLElement,
    nextElements: Set<HTMLElement>,
    nextIframes: Set<HTMLIFrameElement>,
  ): void => {
    if (IGNORED_TAGS.has(sibling.tagName) || isUpperModalBranch(sibling)) return;
    if (isIframeElement(sibling)) {
      isolateIframe(sibling, nextIframes);
      return;
    }

    nextElements.add(sibling);
    if (!sessionElements.has(sibling)) {
      sessionElements.add(sibling);
      const existing = isolatedElements.get(sibling);
      if (existing) {
        existing.count += 1;
      } else {
        const prior = activeSnapshot?.elements.get(sibling);
        isolatedElements.set(sibling, {
          count: 1,
          hadInertAttribute: prior ? prior.hadInertAttribute : sibling.hasAttribute('inert'),
          previousInert: prior ? prior.previousInert : Boolean(sibling.inert),
          previousAriaHidden: prior
            ? prior.previousAriaHidden
            : sibling.getAttribute('aria-hidden'),
        });
      }
    }

    if (sibling.hasAttribute('data-modal-backdrop')) {
      sibling.setAttribute('aria-hidden', 'true');
      return;
    }

    sibling.setAttribute('aria-hidden', 'true');
    setInertState(sibling, true);
    for (const iframe of sibling.querySelectorAll<HTMLIFrameElement>('iframe')) {
      if (isIframeElement(iframe)) {
        isolateIframe(iframe, nextIframes);
      }
    }
  };

  const containsTrackedIsolation = (node: Node): boolean => {
    if (!isHtmlElement(node)) return false;
    if (
      sessionElements.has(node) ||
      isolatedElements.has(node) ||
      (isIframeElement(node) && (sessionIframes.has(node) || isolatedIframes.has(node)))
    ) {
      return true;
    }
    for (const descendant of node.querySelectorAll<HTMLElement>('*')) {
      if (!isHtmlElement(descendant)) continue;
      if (
        sessionElements.has(descendant) ||
        isolatedElements.has(descendant) ||
        (isIframeElement(descendant) &&
          (sessionIframes.has(descendant) || isolatedIframes.has(descendant)))
      ) {
        return true;
      }
    }
    return false;
  };

  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          if (released || !modalContainer.isConnected) return;
          const shouldSync = records.some((record) => {
            if (!modalContainer.contains(record.target)) return true;
            for (const node of Array.from(record.addedNodes)) {
              if (containsTrackedIsolation(node)) return true;
            }
            return false;
          });
          if (shouldSync) syncAncestors();
        })
      : null;

  if (observer) {
    observedAncestors.add(initialBoundary);
    observer.observe(initialBoundary, { childList: true, subtree: true });
  }

  const hasUpperModalOutside = (branchNode: HTMLElement): boolean =>
    hasUpperModal((upper) => !branchNode.contains(upper));

  function syncAncestors(): void {
    if (released || !modalContainer.isConnected) return;
    const boundary = resolveModalBoundary(modalContainer, boundarySelector);
    if (!boundary) return;

    if (observer && !observedAncestors.has(boundary)) {
      observedAncestors.add(boundary);
      observer.observe(boundary, { childList: true, subtree: true });
    }

    const nextElements = new Set<HTMLElement>();
    const nextIframes = new Set<HTMLIFrameElement>();

    let branch: HTMLElement | null = modalContainer;
    while (branch && branch !== doc.documentElement) {
      const savedBranchState = isolatedElements.get(branch);
      if (savedBranchState && !hasUpperModalOutside(branch)) {
        restoreInertState(
          branch,
          savedBranchState.previousInert,
          savedBranchState.hadInertAttribute,
        );
        restoreAttribute(branch, 'aria-hidden', savedBranchState.previousAriaHidden);
      }
      const parent: HTMLElement | null = branch.parentElement;
      if (!parent) break;
      if (observer && !observedAncestors.has(parent)) {
        observedAncestors.add(parent);
        observer.observe(parent, { childList: true });
      }
      for (const child of Array.from(parent.children)) {
        if (child !== branch && isHtmlElement(child)) {
          isolateSibling(child, nextElements, nextIframes);
        }
      }
      if (parent === boundary) break;
      branch = parent;
    }

    for (const iframe of Array.from(sessionIframes)) {
      if (!nextIframes.has(iframe)) {
        releaseIframe(iframe);
      }
    }
    for (const element of Array.from(sessionElements)) {
      if (!nextElements.has(element)) {
        releaseElement(element);
      }
    }
  }

  syncAncestors();
  activeSnapshot = null;

  for (const existing of initialStack) {
    if (existing !== entry && existing.container.isConnected) {
      existing.syncAncestors();
    }
  }

  const handleFocusIn = (event: FocusEvent): void => {
    if (released || !modalContainer.isConnected) return;
    if (topConnectedModal(doc) !== entry) return;
    const target = event.target;
    if (isNode(target) && !modalContainer.contains(target)) {
      focusFirstElement(modalContainer);
    }
  };
  doc.addEventListener('focusin', handleFocusIn, true);

  return () => {
    if (released) return;
    released = true;
    observer?.disconnect();
    observedAncestors.clear();
    doc.removeEventListener('focusin', handleFocusIn, true);

    const stack = activeModalStacks.get(doc);
    if (stack) {
      const entryIndex = stack.indexOf(entry);
      if (entryIndex >= 0) stack.splice(entryIndex, 1);
      if (stack.length === 0) {
        activeModalStacks.delete(doc);
      } else {
        for (const remaining of stack) {
          if (remaining.container.isConnected) {
            remaining.syncAncestors();
          }
        }
      }
    }

    for (const iframe of Array.from(sessionIframes)) {
      releaseIframe(iframe);
    }
    for (const element of Array.from(sessionElements)) {
      releaseElement(element);
    }
  };
}

export function activateModal(
  container: HTMLElement | null,
  previousCleanup?: (() => void) | null,
  boundarySelector = '.app-stage',
  autoFocus = true,
  snapshot?: ModalStateSnapshot | null,
): () => void {
  previousCleanup?.();
  if (!container || !container.isConnected) return () => {};
  setInertState(container, false);
  container.removeAttribute('aria-hidden');
  const cleanup = isolateModalBackground(container, boundarySelector, snapshot);
  if (autoFocus) focusFirstElement(container);
  return cleanup;
}

export function deactivateModal(
  cleanup: (() => void) | null | undefined,
  closingContainer?: HTMLElement | null,
): void {
  cleanup?.();
  if (closingContainer?.isConnected) {
    setInertState(closingContainer, true);
    closingContainer.setAttribute('aria-hidden', 'true');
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
  if (event.defaultPrevented) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
    return;
  }
  if (event.key !== 'Tab') return;

  syncActiveModals(container.ownerDocument);

  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const firstMatch = findFirstFocusableElement(candidates);
  if (!firstMatch) {
    event.preventDefault();
    container.focus();
    return;
  }

  const first = firstMatch.element;
  const last = findLastFocusableElement(candidates, firstMatch.index + 1) ?? first;
  const active = container.ownerDocument.activeElement;
  if (event.shiftKey && (active === first || !container.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !container.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}
