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

function mountCombobox(
  overrides: { value?: string; optionCount?: number; withStage?: boolean } = {},
) {
  const host = document.createElement('div');
  if (overrides.withStage !== false) {
    host.className = 'app-stage';
  }
  document.body.appendChild(host);

  const onChange = vi.fn();
  const optionCount = overrides.optionCount ?? 12;
  const options = Array.from({ length: optionCount }, (_, idx) => `Author ${idx + 1}`);

  const instance = mount(FilterCombobox, {
    target: host,
    props: {
      id: 'test-author-combobox',
      label: 'Author',
      allLabel: 'All authors',
      value: overrides.value ?? '',
      options,
      onChange,
    },
  });

  mounted.push({ instance, host });
  return { stage: host, onChange };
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

  it('keeps popup open and preserves draftQuery on Clear focus, and closes on Clear activation, Escape, or external blur', () => {
    const { stage, onChange } = mountCombobox({ value: 'Author 1' });
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    const clearBtn = stage.querySelector<HTMLButtonElement>('button[aria-label^="Clear "]')!;
    const wrapper = stage.querySelector<HTMLElement>('[data-total-options]')!;

    // 1. Typing a draft and tabbing onto Clear keeps popup open and preserves draftQuery
    flushSync(() => {
      input.click();
      input.value = 'Author 2';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');

    flushSync(() => {
      wrapper.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: clearBtn }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.value).toBe('Author 2');
    expect(clearBtn.isConnected).toBe(true);

    // 2. Pressing Escape from wrapper/Clear closes and resets draftQuery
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

    // 4. Activating Clear while focused closes popup and calls onChange('')
    flushSync(() => {
      input.click();
      input.value = 'Author 5';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => {
      wrapper.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: clearBtn }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    flushSync(() => {
      clearBtn.click();
    });
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('keeps Clear mounted and popup open when focusing Clear with a draft and no committed value', () => {
    const { stage } = mountCombobox({ value: '' });
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    const wrapper = stage.querySelector<HTMLElement>('[data-total-options]')!;

    flushSync(() => {
      input.click();
      input.value = 'Author 3';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const clearBtn = stage.querySelector<HTMLButtonElement>('button[aria-label^="Clear "]')!;
    expect(clearBtn).not.toBeNull();

    flushSync(() => {
      wrapper.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: clearBtn }));
    });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.value).toBe('Author 3');
    expect(clearBtn.isConnected).toBe(true);

    // Tabbing outside the wrapper closes and unmounts Clear
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    try {
      flushSync(() => {
        wrapper.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: outsideButton }),
        );
      });
      expect(input.getAttribute('aria-expanded')).toBe('false');
      expect(input.value).toBe('');
      expect(stage.querySelector('button[aria-label^="Clear "]')).toBeNull();
    } finally {
      outsideButton.remove();
    }
  });

  it('scrolls .app-stage when space above and below is tight on open and visualViewport shrink', () => {
    const { stage } = mountCombobox();
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;

    let viewportHeight = 200;
    const resizeListeners = new Set<() => void>();
    const originalVisualViewport = window.visualViewport;

    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 800 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 200 });
    stage.scrollTop = 0;

    vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => ({
      top: 0,
      bottom: viewportHeight,
      left: 0,
      right: 390,
      width: 390,
      height: viewportHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));
    vi.spyOn(input, 'getBoundingClientRect').mockImplementation(() => {
      const top = 80 - stage.scrollTop;
      return {
        top,
        bottom: top + 44,
        left: 16,
        right: 374,
        width: 358,
        height: 44,
        x: 16,
        y: top,
        toJSON: () => ({}),
      };
    });

    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        offsetTop: 0,
        get height() {
          return viewportHeight;
        },
        addEventListener: vi.fn((type: string, fn: () => void) => {
          if (type === 'resize') resizeListeners.add(fn);
        }),
        removeEventListener: vi.fn((type: string, fn: () => void) => {
          if (type === 'resize') resizeListeners.delete(fn);
        }),
      },
    });

    try {
      // Initially spaceAbove = 72 < 96 and spaceBelow = 68 < 96, so opening scrolls .app-stage
      flushSync(() => input.click());
      expect(stage.scrollTop).toBeGreaterThan(0);

      const popup = stage.querySelector<HTMLElement>('[data-combobox-popup]')!;
      expect(popup.getAttribute('data-placement')).toBe('bottom');
      const openMaxHeight = Number.parseFloat(popup.style.maxHeight);
      expect(openMaxHeight).toBeGreaterThanOrEqual(96);
      expect(openMaxHeight).toBeLessThanOrEqual(viewportHeight - 44 - 8);

      // Simulate virtual keyboard shrinking visualViewport further
      viewportHeight = 140;
      flushSync(() => {
        for (const listener of resizeListeners) listener();
      });
      const shrunkMaxHeight = Number.parseFloat(popup.style.maxHeight);
      expect(shrunkMaxHeight).toBeGreaterThan(0);
      expect(shrunkMaxHeight).toBeLessThanOrEqual(viewportHeight - 44 - 8);
    } finally {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  it('prevents footer starvation at 200% root font scale with over 50 matching options', () => {
    const { stage } = mountCombobox({ optionCount: 84 });
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    const originalFontSize = document.documentElement.style.fontSize;
    const originalVisualViewport = window.visualViewport;

    document.documentElement.style.fontSize = '32px';
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 280,
      left: 0,
      right: 390,
      width: 390,
      height: 280,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 156,
      left: 16,
      right: 374,
      width: 358,
      height: 56,
      x: 16,
      y: 100,
      toJSON: () => ({}),
    });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        offsetTop: 0,
        height: 280,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    try {
      flushSync(() => input.click());
      const popup = stage.querySelector<HTMLElement>('[data-combobox-popup]')!;
      const listbox = stage.querySelector<HTMLElement>('[role="listbox"]')!;
      const footer = stage.querySelector<HTMLElement>('[data-combobox-footer]')!;

      expect(footer).not.toBeNull();
      expect(footer.textContent?.trim()).toContain('50');
      expect(footer.textContent?.trim()).toContain('84');
      expect(listbox.classList.contains('min-h-11')).toBe(true);
      expect(popup.classList.contains('overflow-y-auto')).toBe(true);

      const maxHeightPx = Number.parseFloat(popup.style.maxHeight);
      expect(popup.getAttribute('data-placement')).toBe('bottom');
      // Measured spaceBelow is 280 - 156 - 8 = 116px (stage is unscrollable)
      expect(maxHeightPx).toBe(116);
    } finally {
      document.documentElement.style.fontSize = originalFontSize;
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  it('clamps popup and bounds data-combobox-empty when .app-stage is absent on an extremely small viewport', () => {
    const { stage } = mountCombobox({ withStage: false });
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    const originalVisualViewport = window.visualViewport;

    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
      top: 20,
      bottom: 64,
      left: 16,
      right: 300,
      width: 284,
      height: 44,
      x: 16,
      y: 20,
      toJSON: () => ({}),
    });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        offsetTop: 0,
        height: 120,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    try {
      flushSync(() => input.click());
      const popup = stage.querySelector<HTMLElement>('[data-combobox-popup]')!;
      const popupMaxHeight = Number.parseFloat(popup.style.maxHeight);
      // Available non-overlapping space is 120 - 44 - 8 = 68px
      expect(popupMaxHeight).toBeGreaterThan(0);
      expect(popupMaxHeight).toBeLessThanOrEqual(68);

      // Typing a non-matching query renders a bounded, scrollable empty state
      flushSync(() => {
        input.value = 'NoSuchAuthorXYZ';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const empty = stage.querySelector<HTMLElement>('[data-combobox-empty]')!;
      expect(empty).not.toBeNull();
      expect(empty.classList.contains('overflow-y-auto')).toBe(true);
      const emptyMaxHeight = Number.parseFloat(empty.style.maxHeight);
      expect(emptyMaxHeight).toBeGreaterThan(0);
      expect(emptyMaxHeight).toBeLessThanOrEqual(48);
    } finally {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  it('picks the roomier side and caps height to measured space on an unscrollable constrained viewport while keeping Clear focus', () => {
    const { stage } = mountCombobox();
    const input = stage.querySelector<HTMLInputElement>('#test-author-combobox')!;
    const wrapper = stage.querySelector<HTMLElement>('[data-total-options]')!;
    const originalVisualViewport = window.visualViewport;

    // Unscrollable stage (scrollHeight === clientHeight === 130)
    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 130 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 130 });
    stage.scrollTop = 0;

    let inputTop = 48; // spaceAbove = 40px, spaceBelow = 30px (neither meets 96px minimum)
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 130,
      left: 0,
      right: 390,
      width: 390,
      height: 130,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(input, 'getBoundingClientRect').mockImplementation(() => ({
      top: inputTop,
      bottom: inputTop + 44,
      left: 16,
      right: 374,
      width: 358,
      height: 44,
      x: 16,
      y: inputTop,
      toJSON: () => ({}),
    }));
    const resizeListeners = new Set<() => void>();
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        offsetTop: 0,
        height: 130,
        addEventListener: vi.fn((type: string, fn: () => void) => {
          if (type === 'resize') resizeListeners.add(fn);
        }),
        removeEventListener: vi.fn((type: string, fn: () => void) => {
          if (type === 'resize') resizeListeners.delete(fn);
        }),
      },
    });

    try {
      flushSync(() => {
        input.click();
        input.value = 'Author 2';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const popup = stage.querySelector<HTMLElement>('[data-combobox-popup]')!;
      expect(popup.getAttribute('data-placement')).toBe('top');
      expect(Number.parseFloat(popup.style.maxHeight)).toBe(40);
      expect(stage.scrollTop).toBe(0);

      // Clear focus behavior stays intact when constrained
      const clearBtn = stage.querySelector<HTMLButtonElement>('button[aria-label^="Clear "]')!;
      expect(clearBtn).not.toBeNull();
      flushSync(() => {
        wrapper.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: clearBtn }),
        );
      });
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(input.value).toBe('Author 2');
      expect(clearBtn.isConnected).toBe(true);

      // Flipping geometry so below is roomier (spaceAbove = 30px, spaceBelow = 40px)
      inputTop = 38;
      flushSync(() => {
        for (const listener of resizeListeners) listener();
      });
      expect(popup.getAttribute('data-placement')).toBe('bottom');
      expect(Number.parseFloat(popup.style.maxHeight)).toBe(40);
    } finally {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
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
