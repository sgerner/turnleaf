// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory, serializeLocations } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  applyAppearanceMock,
  destroySessionMock,
  updateHighlightsMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  applyAppearanceMock: vi.fn(),
  destroySessionMock: vi.fn(),
  updateHighlightsMock: vi.fn(),
}));

vi.mock('../database/database', () => ({
  getPreferences: getPreferencesMock,
  setPreferences: setPreferencesMock,
}));

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = openSessionMock;
      applyAppearance = applyAppearanceMock;
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = updateHighlightsMock;
      destroy = destroySessionMock;
    },
  };
});

import Reader from './Reader.svelte';

describe('Reader mount lifecycle', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    if (typeof Element.prototype.animate !== 'function') {
      Element.prototype.animate = (() => {
        const anim = {
          currentTime: 0,
          playState: 'running',
          effect: null,
          onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
          cancel() {
            anim.playState = 'idle';
          },
          finish() {
            anim.playState = 'finished';
          },
        };
        queueMicrotask(() => {
          if (anim.playState !== 'idle') {
            anim.playState = 'finished';
            anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
          }
        });
        return anim as unknown as Animation;
      }) as typeof Element.prototype.animate;
    }
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
  });

  it('reports true on mount and false on destroy through onMountChange', async () => {
    const onMountChange = vi.fn<(isMounted: boolean) => void>();

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-1',
        title: 'Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onMountChange,
      },
    });
    flushSync();

    expect(target.querySelector('.reader-shell')).not.toBeNull();
    expect(onMountChange).toHaveBeenCalledTimes(1);
    expect(onMountChange).toHaveBeenNthCalledWith(1, true);

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    await unmount(mounted);
    mounted = null;

    expect(onMountChange).toHaveBeenCalledTimes(2);
    expect(onMountChange).toHaveBeenNthCalledWith(2, false);
  });

  it('still reports mount and destroy transitions when opening the EPUB fails', async () => {
    openSessionMock.mockRejectedValueOnce(new Error('corrupt epub'));
    const onMountChange = vi.fn<(isMounted: boolean) => void>();

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:broken-book',
        bookId: 'book-2',
        title: 'Broken Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onMountChange,
      },
    });
    flushSync();

    expect(onMountChange).toHaveBeenCalledWith(true);

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
        'This EPUB could not be opened.',
      );
    });
    expect(onMountChange).toHaveBeenCalledTimes(1);

    await unmount(mounted);
    mounted = null;

    expect(onMountChange).toHaveBeenCalledTimes(2);
    expect(onMountChange).toHaveBeenLastCalledWith(false);
  });

  it('mounts and unmounts cleanly when onMountChange is omitted', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:optional-book',
        bookId: 'book-3',
        title: 'Optional Callback Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    await unmount(mounted);
    mounted = null;
    expect(destroySessionMock).toHaveBeenCalledOnce();
  });

  it('batches all five range sliders with requestAnimationFrame while updating labels and aria-valuetext synchronously', async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, callback);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:slider-book',
          bookId: 'book-sliders',
          title: 'Slider Coalesce Book',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledOnce();
      });

      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
        .click();
      flushSync();
      target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      flushSync();

      const panel = target.querySelector<HTMLElement>('#reader-appearance')!;
      expect(panel).not.toBeNull();

      const dragSlider = (ariaLabel: string, values: string[]): HTMLInputElement => {
        const input = panel.querySelector<HTMLInputElement>(
          `input[type="range"][aria-label="${ariaLabel}"]`,
        )!;
        expect(input).not.toBeNull();
        for (const value of values) {
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          flushSync();
        }
        return input;
      };

      const fontSizeInput = dragSlider('Text size', ['20', '24', '28']);
      expect(fontSizeInput.getAttribute('aria-valuetext')).toBe('28 pixels');
      expect(fontSizeInput.closest('label')?.textContent).toContain('28 pixels');

      const lineHeightInput = dragSlider('Line height', ['1.7', '1.9']);
      expect(lineHeightInput.getAttribute('aria-valuetext')).toBe('1.9');
      expect(lineHeightInput.closest('label')?.textContent).toContain('1.9');

      const marginInput = dragSlider('Page margins', ['24', '36']);
      expect(marginInput.getAttribute('aria-valuetext')).toBe('36 pixels');
      expect(marginInput.closest('label')?.textContent).toContain('36 pixels');

      const bottomMarginInput = dragSlider('Bottom margin', ['12', '28']);
      expect(bottomMarginInput.getAttribute('aria-valuetext')).toBe('28 pixels');
      expect(bottomMarginInput.closest('label')?.textContent).toContain('28 pixels');

      const spacingInput = dragSlider('Paragraph spacing', ['0.8', '1.2']);
      expect(spacingInput.getAttribute('aria-valuetext')).toBe('1.2 em');
      expect(spacingInput.closest('label')?.textContent).toContain('1.2');

      // All 11 input events across the 5 sliders are coalesced into a single pending animation frame.
      expect(applyAppearanceMock).not.toHaveBeenCalled();
      expect(rafCallbacks.size).toBe(1);

      const [[rafId, callback]] = [...rafCallbacks.entries()] as [[number, FrameRequestCallback]];
      rafCallbacks.delete(rafId);
      callback(16);

      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          fontSize: 28,
          lineHeight: 1.9,
          margin: 36,
          bottomMargin: 28,
          paragraphSpacing: 1.2,
        }),
      );

      // Discrete controls still apply synchronously and cancel any pending slider frame.
      applyAppearanceMock.mockClear();
      dragSlider('Text size', ['30']);
      expect(rafCallbacks.size).toBe(1);

      const darkButton = Array.from(panel.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Dark'),
      )!;
      darkButton.click();
      flushSync();

      expect(cancelRafSpy).toHaveBeenCalled();
      expect(rafCallbacks.size).toBe(0);
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ fontSize: 30, mode: 'dark' }),
      );
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('flushes pending slider updates synchronously on closeSettings, preference save timer, and destroy', async () => {
    vi.useFakeTimers();
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, callback);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:flush-book',
          bookId: 'book-flush',
          title: 'Flush Book',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();
      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledOnce();
      });

      target
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
        .click();
      flushSync();
      target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      flushSync();

      // 1. Flush synchronously on closeSettings().
      let slider = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[type="range"][aria-label="Text size"]',
      )!;
      slider.value = '26';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(applyAppearanceMock).not.toHaveBeenCalled();

      target
        .querySelector<HTMLButtonElement>(
          '#reader-appearance [aria-label="Close reading appearance"]',
        )!
        .click();
      flushSync();
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ fontSize: 26 }),
      );
      expect(rafCallbacks.size).toBe(0);

      // 2. Flush synchronously when flushPendingPreferences() runs after the 500ms saveTimer.
      applyAppearanceMock.mockClear();
      target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
      flushSync();
      slider = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[type="range"][aria-label="Page margins"]',
      )!;
      slider.value = '44';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(applyAppearanceMock).not.toHaveBeenCalled();

      vi.advanceTimersByTime(500);
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ fontSize: 26, margin: 44 }),
      );
      expect(rafCallbacks.size).toBe(0);

      // 3. Flush synchronously and cancel pending RAF on component destroy.
      applyAppearanceMock.mockClear();
      cancelRafSpy.mockClear();
      slider.value = '48';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(applyAppearanceMock).not.toHaveBeenCalled();
      expect(rafCallbacks.size).toBe(1);

      await unmount(mounted);
      mounted = null;

      expect(cancelRafSpy).toHaveBeenCalledOnce();
      expect(rafCallbacks.size).toBe(0);
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ fontSize: 26, margin: 48 }),
      );
      expect(destroySessionMock).toHaveBeenCalledOnce();
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('loads and persists bookmarks, history, and annotations using readerPreferenceKeys', async () => {
    const keys = readerPreferenceKeys('book-prefs');
    const initialBookmark = {
      id: 'epubcfi(/6/4!/4/2)|chapter-1.xhtml',
      cfi: 'epubcfi(/6/4!/4/2)',
      href: 'chapter-1.xhtml',
      percentage: 0.25,
      label: 'Opening bookmark',
      savedAt: '2026-01-01T00:00:00.000Z',
    };
    const initialAnnotation = {
      id: '2026:epubcfi(/6/2!/4/2)',
      cfi: 'epubcfi(/6/2!/4/2)',
      excerpt: 'Saved excerpt',
      note: 'Saved note',
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    getPreferencesMock.mockResolvedValueOnce(
      new Map([
        [keys.bookmarks, serializeLocations([initialBookmark])],
        [keys.annotations, serializeAnnotations([initialAnnotation])],
      ]),
    );

    let onLocationChange:
      | ((
          location: SessionModule.ReaderLocation,
          origin: 'initial' | 'navigation' | 'link',
        ) => void)
      | undefined;
    let onSelectionChange: ((selection: SessionModule.ReaderSelection | null) => void) | undefined;

    openSessionMock.mockImplementationOnce(
      async (
        _viewport: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        relocated: typeof onLocationChange,
        _tap: unknown,
        selected: typeof onSelectionChange,
      ) => {
        onLocationChange = relocated;
        onSelectionChange = selected;
      },
    );

    const savedPreferences = new Map<string, string>();
    setPreferencesMock.mockImplementation(async (entries: ReadonlyMap<string, string>) => {
      for (const [key, value] of entries) {
        savedPreferences.set(key, value);
      }
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:prefs-book',
        bookId: 'book-prefs',
        title: 'Preferences Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    expect(getPreferencesMock).toHaveBeenCalledWith([
      'appearance',
      keys.bookmarks,
      keys.history,
      keys.annotations,
    ]);
    expect(updateHighlightsMock).toHaveBeenCalledWith([initialAnnotation]);

    onLocationChange?.(
      {
        cfi: initialBookmark.cfi,
        href: initialBookmark.href,
        percentage: initialBookmark.percentage,
        pageIndex: 0,
        pageCount: 4,
        spineIndex: 0,
        xpath: '/body/p[1]',
      },
      'navigation',
    );
    flushSync();

    await vi.waitFor(() => {
      expect(parseLocationHistory(savedPreferences.get(keys.history) ?? null)).toHaveLength(1);
    });

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    flushSync();

    const toggleBookmarkButton = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="bookmark-current"]',
    );
    expect(toggleBookmarkButton?.textContent).toContain('Remove bookmark at this page');

    toggleBookmarkButton!.click();
    flushSync();
    expect(toggleBookmarkButton?.textContent).toContain('Bookmark this page');

    await vi.waitFor(() => {
      expect(parseBookmarks(savedPreferences.get(keys.bookmarks) ?? null)).toEqual([]);
    });

    target.querySelector<HTMLButtonElement>('[aria-label="Close bookmarks and history"]')!.click();
    flushSync();

    onSelectionChange?.({
      cfi: 'epubcfi(/6/4!/4/8)',
      text: 'Freshly highlighted text',
    });
    flushSync();

    const highlightButton = [...target.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Highlight',
    );
    expect(highlightButton).toBeDefined();
    highlightButton!.click();
    flushSync();

    await vi.waitFor(() => {
      const persistedAnnotations = parseAnnotations(savedPreferences.get(keys.annotations) ?? null);
      expect(persistedAnnotations).toHaveLength(2);
      expect(persistedAnnotations[1]?.excerpt).toBe('Freshly highlighted text');
    });
  });
});
