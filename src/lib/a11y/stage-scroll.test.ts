// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forwardDialogScrollKey,
  forwardStageScrollKey,
  isProgrammaticScrollSettling,
  scrollElementByPage,
} from './stage-scroll';

describe('forwardStageScrollKey', () => {
  let stage: HTMLDivElement;

  beforeEach(() => {
    document.body.innerHTML = '';
    stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(stage, 'scrollHeight', { value: 1600, configurable: true });
    stage.scrollTop = 0;
    document.body.append(stage);
    document.body.focus();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  function pressKey(
    key: string,
    init: KeyboardEventInit = {},
    target: EventTarget = document.body,
  ): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(event);
    forwardStageScrollKey(event, stage);
    return event;
  }

  it('moves .app-stage.scrollTop for PageDown, PageUp, Space, Shift+Space, ArrowDown, ArrowUp, Home, and End on body focus', () => {
    expect(document.activeElement).toBe(document.body);

    const pageDown = pressKey('PageDown');
    expect(pageDown.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(350);

    const pageUp = pressKey('PageUp');
    expect(pageUp.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(0);

    const space = pressKey(' ');
    expect(space.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(350);

    const shiftSpace = pressKey(' ', { shiftKey: true });
    expect(shiftSpace.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(0);

    const arrowDown = pressKey('ArrowDown');
    expect(arrowDown.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(40);

    const arrowUp = pressKey('ArrowUp');
    expect(arrowUp.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(0);

    const end = pressKey('End');
    expect(end.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(1200);

    const home = pressKey('Home');
    expect(home.defaultPrevented).toBe(true);
    expect(stage.scrollTop).toBe(0);
  });

  it('honors prefers-reduced-motion when scrollBy and scrollTo are available', () => {
    const scrollBy = vi.fn();
    const scrollTo = vi.fn();
    Object.assign(stage, { scrollBy, scrollTo });

    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
      })),
    );
    pressKey('PageDown');
    pressKey('End');
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 350, behavior: 'smooth' });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1200, behavior: 'smooth' });

    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
      })),
    );
    pressKey('ArrowDown');
    pressKey('Home');
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 40, behavior: 'auto' });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'auto' });
  });

  it('suppresses forwarding during active reading, open dialogs, focused inputs, and modifier keys', () => {
    const input = document.createElement('input');
    stage.append(input);
    input.focus();
    const onInput = pressKey('PageDown', {}, input);
    expect(onInput.defaultPrevented).toBe(false);
    expect(stage.scrollTop).toBe(0);

    input.blur();
    expect(document.activeElement).toBe(document.body);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    const withDialog = pressKey('PageDown');
    expect(withDialog.defaultPrevented).toBe(false);
    expect(stage.scrollTop).toBe(0);
    dialog.remove();

    const reader = document.createElement('main');
    reader.className = 'reader-shell';
    stage.append(reader);
    const withReader = pressKey('ArrowDown');
    expect(withReader.defaultPrevented).toBe(false);
    expect(stage.scrollTop).toBe(0);
    reader.remove();

    for (const mod of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      const modified = pressKey('ArrowDown', mod);
      expect(modified.defaultPrevented).toBe(false);
      expect(stage.scrollTop).toBe(0);
    }
  });
});

describe('forwardDialogScrollKey', () => {
  let body: HTMLDivElement;
  let button: HTMLButtonElement;

  beforeEach(() => {
    document.body.innerHTML = '';
    body = document.createElement('div');
    body.className = 'dialog-body';
    Object.defineProperty(body, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(body, 'scrollHeight', { value: 1040, configurable: true });
    body.scrollTop = 0;

    button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Open book';
    body.append(button);
    document.body.append(body);
    button.focus();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
    document.body.innerHTML = '';
  });

  function sendDialogKey(
    key: string,
    target: EventTarget = button,
    init: KeyboardEventInit = {},
  ): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(event);
    forwardDialogScrollKey(event, body);
    return event;
  }

  it('scrolls overflowing .dialog-body for ArrowDown, ArrowUp, PageDown, PageUp, Home, and End', () => {
    expect(sendDialogKey('ArrowDown').defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(40);

    expect(sendDialogKey('PageDown').defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(250);

    expect(sendDialogKey('End').defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(800);

    expect(sendDialogKey('ArrowUp').defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(760);

    expect(sendDialogKey('PageUp').defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(550);

    expect(sendDialogKey('Home').defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(0);
  });

  it('ignores non-overflowing bodies, inert subtrees, Space, and conflicting interactive controls while allowing checkboxes and single-line input PageUp/PageDown', () => {
    expect(sendDialogKey(' ').defaultPrevented).toBe(false);

    const input = document.createElement('input');
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    const textarea = document.createElement('textarea');
    const range = document.createElement('input');
    range.type = 'range';
    const combobox = document.createElement('input');
    combobox.setAttribute('role', 'combobox');
    const treeitem = document.createElement('button');
    treeitem.setAttribute('role', 'treeitem');
    body.append(input, searchInput, checkbox, textarea, range, combobox, treeitem);

    for (const el of [textarea, range, combobox, treeitem]) {
      expect(sendDialogKey('ArrowDown', el).defaultPrevented).toBe(false);
      expect(sendDialogKey('PageDown', el).defaultPrevented).toBe(false);
      expect(body.scrollTop).toBe(0);
    }

    // Single-line inputs keep Arrow/Home/End/Space for text editing but allow PageDown/PageUp
    for (const el of [input, searchInput]) {
      expect(sendDialogKey('ArrowDown', el).defaultPrevented).toBe(false);
      expect(sendDialogKey('Home', el).defaultPrevented).toBe(false);
      expect(sendDialogKey('End', el).defaultPrevented).toBe(false);
      expect(sendDialogKey(' ', el).defaultPrevented).toBe(false);
      expect(body.scrollTop).toBe(0);

      expect(sendDialogKey('PageDown', el).defaultPrevented).toBe(true);
      expect(body.scrollTop).toBe(210);
      expect(sendDialogKey('PageUp', el).defaultPrevented).toBe(true);
      expect(body.scrollTop).toBe(0);
    }

    // Checkboxes allow scroll keys while leaving Space for native toggle
    expect(sendDialogKey(' ', checkbox).defaultPrevented).toBe(false);
    expect(sendDialogKey('ArrowDown', checkbox).defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(40);
    expect(sendDialogKey('PageDown', checkbox).defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(250);
    expect(sendDialogKey('Home', checkbox).defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(0);

    body.inert = true;
    expect(sendDialogKey('ArrowDown').defaultPrevented).toBe(false);
    body.inert = false;

    Object.defineProperty(body, 'scrollHeight', { value: 240, configurable: true });
    expect(sendDialogKey('ArrowDown').defaultPrevented).toBe(false);
  });

  it('uses behavior: auto under data-theme="eink" and tracks programmatic scroll settling', () => {
    const scrollBy = vi.fn();
    const scrollTo = vi.fn();
    Object.assign(body, { scrollBy, scrollTo });

    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
      })),
    );

    document.documentElement.dataset.theme = 'eink';
    expect(sendDialogKey('End').defaultPrevented).toBe(true);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 800, behavior: 'auto' });
    expect(isProgrammaticScrollSettling(body)).toBe(true);

    body.dispatchEvent(new Event('scrollend'));
    expect(isProgrammaticScrollSettling(body)).toBe(false);

    expect(scrollElementByPage(body, 'next')).toBe(true);
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 210, behavior: 'auto' });
    expect(isProgrammaticScrollSettling(body)).toBe(true);

    body.dispatchEvent(new Event('scrollend'));
    expect(isProgrammaticScrollSettling(body)).toBe(false);
  });
});
