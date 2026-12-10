// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FilterCombobox from './FilterCombobox.svelte';
import * as LibrarySearchModule from './library-search';

const mounted: Array<{ instance: Record<string, unknown>; host: HTMLElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    unmount(entry.instance);
    entry.host.remove();
  }
  vi.restoreAllMocks();
});

function mountCombobox(overrides: { value?: string } = {}) {
  const stage = document.createElement('div');
  stage.className = 'app-stage';
  document.body.appendChild(stage);

  const onChange = vi.fn();
  const options = Array.from({ length: 12 }, (_, idx) => `Author ${idx + 1}`);

  const instance = mount(FilterCombobox, {
    target: stage,
    props: {
      id: 'test-author-combobox',
      label: 'Author',
      allLabel: 'All authors',
      value: overrides.value ?? '',
      options,
      onChange,
    },
  });

  mounted.push({ instance, host: stage });
  return { stage, onChange };
}

describe('FilterCombobox', () => {
  it('does not auto-open on passive focus and opens only on explicit user interaction', () => {
    const { stage } = mountCombobox();
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;

    flushSync(() => {
      input.focus();
      input.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(stage.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);

    // Clicking the input opens the listbox
    flushSync(() => {
      input.click();
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(stage.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(false);

    // Escape closes it
    flushSync(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // ArrowDown opens it
    flushSync(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Chevron toggle closes and reopens it
    const chevron = stage.querySelector<HTMLButtonElement>('button[aria-hidden="true"]')!;
    flushSync(() => chevron.click());
    expect(input.getAttribute('aria-expanded')).toBe('false');
    flushSync(() => chevron.click());
    expect(input.getAttribute('aria-expanded')).toBe('true');
  });

  it('measures space against visualViewport and .app-stage, flips upward when space below is tight, and clamps max-height', () => {
    const { stage } = mountCombobox();
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;

    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 320,
      left: 0,
      right: 568,
      width: 568,
      height: 320,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
      top: 230,
      bottom: 274,
      left: 16,
      right: 280,
      width: 264,
      height: 44,
      x: 16,
      y: 230,
      toJSON: () => ({}),
    });
    const originalVisualViewport = window.visualViewport;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        offsetTop: 0,
        height: 320,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    try {
      flushSync(() => input.click());
      const popup = stage.querySelector<HTMLElement>('[data-combobox-popup]')!;
      expect(popup).not.toBeNull();
      expect(popup.getAttribute('data-placement')).toBe('top');
      const maxHeightPx = Number.parseFloat(popup.style.maxHeight);
      expect(maxHeightPx).toBeGreaterThan(0);
      expect(maxHeightPx).toBeLessThanOrEqual(220);
    } finally {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  it('adjusts listboxElement.scrollTop on arrow navigation without calling scrollIntoView', async () => {
    const { stage } = mountCombobox();
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    flushSync(() => input.click());

    const listbox = stage.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(listbox, 'clientHeight', { configurable: true, value: 88 });
    listbox.scrollTop = 0;

    const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
    const scrollIntoViewSpies = options.map((opt, idx) => {
      Object.defineProperty(opt, 'offsetTop', { configurable: true, value: idx * 44 });
      Object.defineProperty(opt, 'offsetHeight', { configurable: true, value: 44 });
      const spy = vi.fn();
      opt.scrollIntoView = spy;
      return spy;
    });

    // Navigate down 4 times to option index 4 (offsetTop=176, bottom=220 > clientHeight=88)
    for (let i = 0; i < 4; i++) {
      flushSync(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(listbox.scrollTop).toBeGreaterThan(0);
    for (const spy of scrollIntoViewSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('closes and resets draftQuery on Clear tabbing, wrapper Escape, and null blur', () => {
    const { stage } = mountCombobox({ value: 'Author 1' });
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    const clearBtn = stage.querySelector<HTMLButtonElement>('button[aria-label^="Clear "]')!;
    const wrapper = stage.querySelector<HTMLElement>('[data-total-options]')!;

    // 1. Typing a draft and tabbing onto Clear closes and resets draftQuery
    flushSync(() => {
      input.click();
      input.value = 'Author 2';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');

    flushSync(() => {
      wrapper.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: clearBtn }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('Author 1');

    // 2. Pressing Escape from wrapper/Clear closes and resets draftQuery
    flushSync(() => {
      input.click();
      input.value = 'Author 3';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    flushSync(() => {
      clearBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('Author 1');

    // 3. Blurring to null closes and resets draftQuery
    flushSync(() => {
      input.click();
      input.value = 'Author 4';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    flushSync(() => {
      wrapper.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('Author 1');
  });

  it('caches normalized option strings so repeated keystrokes do not re-normalize options', () => {
    const normalizeSpy = vi.spyOn(LibrarySearchModule, 'normalizeLibrarySearch');
    const { stage } = mountCombobox();
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;

    // Opening without typing does not normalize options
    flushSync(() => input.click());
    expect(normalizeSpy).not.toHaveBeenCalled();

    // First keystroke normalizes the query + each of the 12 options once
    flushSync(() => {
      input.value = 'Auth';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const callsAfterFirstKeystroke = normalizeSpy.mock.calls.length;
    expect(callsAfterFirstKeystroke).toBe(13);

    // Subsequent keystrokes only normalize draftQuery (1 call per keystroke, 0 option re-normalizations)
    normalizeSpy.mockClear();
    flushSync(() => {
      input.value = 'Author 1';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => {
      input.value = 'Author 10';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(normalizeSpy.mock.calls.map(([arg]) => arg)).toEqual(['Author 1', 'Author 10']);

    const renderedLabels = [...stage.querySelectorAll<HTMLElement>('[role="option"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(renderedLabels).toEqual(['Author 10']);
  });
});
