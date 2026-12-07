export const INTERACTIVE_READER_TARGET_SELECTOR = [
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
  '[data-turnleaf-illustration]',
  'img[tabindex]:not([tabindex="-1"])',
  'svg[tabindex]:not([tabindex="-1"])',
].join(',');

function isHiddenOrInertElement(element: Element): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
  for (let current: Element | null = element; current; current = current.parentElement) {
    if ((current as HTMLElement).inert) return true;
  }
  return false;
}

export function isInteractiveReaderElement(
  candidate: unknown,
  options: { requireConnected?: boolean } = {},
): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  if (
    options.requireConnected &&
    'isConnected' in candidate &&
    (candidate as { isConnected?: boolean }).isConnected === false
  ) {
    return false;
  }
  const closest = (candidate as { closest?: unknown }).closest;
  if (typeof closest !== 'function') return false;
  const element = candidate as Element;
  if (isHiddenOrInertElement(element)) return false;
  const matched = element.closest(INTERACTIVE_READER_TARGET_SELECTOR);
  if (!matched) return false;
  if (typeof matched.matches === 'function' && matched.matches(':disabled')) return false;
  return true;
}

export function hasInteractiveReaderFocus(
  event?: Pick<KeyboardEvent, 'target' | 'view'> | null | undefined,
  container?: ParentNode | null | undefined,
): boolean {
  if (event) {
    if (isInteractiveReaderElement(event.target)) return true;
    if (
      isInteractiveReaderElement(event.view?.document?.activeElement, { requireConnected: true })
    ) {
      return true;
    }
  }

  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (active) {
    if (isInteractiveReaderElement(active, { requireConnected: true })) return true;
    if (active.localName === 'iframe') {
      const frameActive = (active as HTMLIFrameElement).contentDocument?.activeElement;
      if (isInteractiveReaderElement(frameActive, { requireConnected: true })) return true;
    }
  }

  if (container) {
    for (const frame of container.querySelectorAll('iframe')) {
      if (
        isInteractiveReaderElement(frame.contentDocument?.activeElement, {
          requireConnected: true,
        })
      ) {
        return true;
      }
    }
  }

  return false;
}
