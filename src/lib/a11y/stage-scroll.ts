const INTERACTIVE_STAGE_TARGET_SELECTOR = [
  'a',
  'area[href]',
  'button',
  'input',
  'select',
  'textarea',
  'audio',
  'video',
  'summary',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
].join(',');

const DIALOG_SCROLL_CONFLICT_SELECTOR = [
  'input',
  'select',
  'textarea',
  'audio',
  'video',
  '[contenteditable="true"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="tree"]',
  '[role="treeitem"]',
  '[role="radiogroup"]',
  '[role="tablist"]',
  '[role="menu"]',
  '[role="menubar"]',
].join(',');

const LINE_SCROLL_PX = 40;
const PAGE_SCROLL_RATIO = 0.875;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function isInertSubtree(element: HTMLElement): boolean {
  if (element.closest('[inert], [hidden], [aria-hidden="true"]')) return true;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (current.inert) return true;
  }
  return false;
}

function applyScrollTarget(
  container: HTMLElement,
  maxScrollTop: number,
  delta: number | null,
  absoluteTop: number | null,
): void {
  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';

  if (absoluteTop !== null) {
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: absoluteTop, behavior });
    } else if (container.scrollTop !== absoluteTop) {
      container.scrollTop = absoluteTop;
      container.dispatchEvent(new Event('scroll'));
    }
    return;
  }

  if (delta !== null) {
    if (typeof container.scrollBy === 'function') {
      container.scrollBy({ top: delta, behavior });
    } else {
      const nextTop = Math.max(0, Math.min(maxScrollTop, container.scrollTop + delta));
      if (container.scrollTop !== nextTop) {
        container.scrollTop = nextTop;
        container.dispatchEvent(new Event('scroll'));
      }
    }
  }
}

function hasStageScrollFocus(stage: HTMLElement): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    active === document.documentElement ||
    (stage.contains(active) && active.matches('[data-view-focus], #library-results'))
  );
}

function hasBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '.reader-shell, [data-reader-opening], [role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]',
    ),
  );
}

export function forwardDialogScrollKey(event: KeyboardEvent, body: HTMLElement | null): boolean {
  if (!body || !body.isConnected || event.defaultPrevented || event.isComposing) {
    return false;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (event.shiftKey && event.key !== ' ') {
    return false;
  }
  if (isInertSubtree(body)) {
    return false;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(DIALOG_SCROLL_CONFLICT_SELECTOR)) {
    return false;
  }

  const maxScrollTop = Math.max(0, body.scrollHeight - body.clientHeight);
  if (maxScrollTop <= 0) {
    return false;
  }

  const pageStep = Math.max(LINE_SCROLL_PX, Math.round(body.clientHeight * PAGE_SCROLL_RATIO));
  let delta: number | null = null;
  let absoluteTop: number | null = null;

  switch (event.key) {
    case 'ArrowDown':
      delta = LINE_SCROLL_PX;
      break;
    case 'ArrowUp':
      delta = -LINE_SCROLL_PX;
      break;
    case 'PageDown':
      delta = pageStep;
      break;
    case 'PageUp':
      delta = -pageStep;
      break;
    case ' ':
      if (target !== body) {
        return false;
      }
      delta = event.shiftKey ? -pageStep : pageStep;
      break;
    case 'Home':
      absoluteTop = 0;
      break;
    case 'End':
      absoluteTop = maxScrollTop;
      break;
    default:
      return false;
  }

  event.preventDefault();
  applyScrollTarget(body, maxScrollTop, delta, absoluteTop);
  return true;
}

export function scrollElementByPage(
  container: HTMLElement,
  direction: 'next' | 'previous',
  metrics?: { clientHeight: number; maxScrollTop: number },
): boolean {
  const clientHeight = metrics ? metrics.clientHeight : container.clientHeight;
  const maxScrollTop = metrics
    ? metrics.maxScrollTop
    : Math.max(0, container.scrollHeight - clientHeight);
  if (maxScrollTop <= 0) return false;

  const pageStep = Math.max(LINE_SCROLL_PX, Math.round(clientHeight * PAGE_SCROLL_RATIO));
  const delta = direction === 'next' ? pageStep : -pageStep;
  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';

  if (typeof container.scrollBy === 'function') {
    container.scrollBy({ top: delta, behavior });
    return true;
  }

  const nextTop = Math.max(0, Math.min(maxScrollTop, container.scrollTop + delta));
  if (container.scrollTop !== nextTop) {
    container.scrollTop = nextTop;
    container.dispatchEvent(new Event('scroll'));
  }
  return true;
}

export function forwardStageScrollKey(event: KeyboardEvent, stage: HTMLElement | null): boolean {
  if (!stage || !stage.isConnected || event.defaultPrevented || event.isComposing) {
    return false;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (event.shiftKey && event.key !== ' ') {
    return false;
  }
  if (!hasStageScrollFocus(stage) || hasBlockingOverlay()) {
    return false;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (
    target &&
    target !== document.body &&
    target !== document.documentElement &&
    target.closest(INTERACTIVE_STAGE_TARGET_SELECTOR)
  ) {
    return false;
  }

  const maxScrollTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
  const pageStep = Math.max(LINE_SCROLL_PX, Math.round(stage.clientHeight * PAGE_SCROLL_RATIO));
  let delta: number | null = null;
  let absoluteTop: number | null = null;

  switch (event.key) {
    case 'ArrowDown':
      delta = LINE_SCROLL_PX;
      break;
    case 'ArrowUp':
      delta = -LINE_SCROLL_PX;
      break;
    case 'PageDown':
      delta = pageStep;
      break;
    case 'PageUp':
      delta = -pageStep;
      break;
    case ' ':
      delta = event.shiftKey ? -pageStep : pageStep;
      break;
    case 'Home':
      absoluteTop = 0;
      break;
    case 'End':
      absoluteTop = maxScrollTop;
      break;
    default:
      return false;
  }

  event.preventDefault();
  applyScrollTarget(stage, maxScrollTop, delta, absoluteTop);
  return true;
}
