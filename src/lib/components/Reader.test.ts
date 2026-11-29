// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { defaultAppearance } from '../reader/appearance';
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

  it('batches slider input via requestAnimationFrame and flushes combined state when toggling publisher formatting', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.push(callback);
        return id;
      });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      rafCallbacks.length = 0;
    });

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:appearance-book',
          bookId: 'book-4',
          title: 'Appearance Book',
          initialCfi: 'epubcfi(/6/2!/4/2/10:0)',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      flushSync();

      await vi.waitFor(() => {
        expect(openSessionMock).toHaveBeenCalledOnce();
      });

      const showControlsBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Show reading controls"]',
      );
      expect(showControlsBtn).not.toBeNull();
      showControlsBtn!.click();
      flushSync();

      const openAppearanceBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Text, reading appearance"]',
      );
      expect(openAppearanceBtn).not.toBeNull();
      openAppearanceBtn!.click();
      flushSync();

      applyAppearanceMock.mockClear();
      rafCallbacks.length = 0;

      const fontSizeInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Text size"]',
      );
      const lineHeightInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Line height"]',
      );
      const marginInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Page margins"]',
      );
      const bottomMarginInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Bottom margin"]',
      );
      const paragraphSpacingInput = target.querySelector<HTMLInputElement>(
        '#reader-appearance input[aria-label="Paragraph spacing"]',
      );
      expect(fontSizeInput).not.toBeNull();
      expect(lineHeightInput).not.toBeNull();
      expect(marginInput).not.toBeNull();
      expect(bottomMarginInput).not.toBeNull();
      expect(paragraphSpacingInput).not.toBeNull();

      // 1. 30-step slider burst across all 5 range sliders coalesces into a single rAF applyAppearance call
      for (let step = 1; step <= 30; step += 1) {
        fontSizeInput!.value = String(16 + (step % 9));
        fontSizeInput!.dispatchEvent(new Event('input', { bubbles: true }));
        if (step % 5 === 0) {
          lineHeightInput!.value = (1.4 + (step / 5) * 0.1).toFixed(1);
          lineHeightInput!.dispatchEvent(new Event('input', { bubbles: true }));
          marginInput!.value = String(16 + step);
          marginInput!.dispatchEvent(new Event('input', { bubbles: true }));
          bottomMarginInput!.value = String((step % 8) * 4);
          bottomMarginInput!.dispatchEvent(new Event('input', { bubbles: true }));
          paragraphSpacingInput!.value = ((step % 11) * 0.1).toFixed(1);
          paragraphSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      flushSync();

      // Labels and aria-valuetext update immediately while session.applyAppearance is deferred to one rAF
      expect(fontSizeInput!.getAttribute('aria-valuetext')).toBe('19 pixels');
      expect(lineHeightInput!.getAttribute('aria-valuetext')).toBe('2.0');
      expect(marginInput!.getAttribute('aria-valuetext')).toBe('46 pixels');
      expect(bottomMarginInput!.getAttribute('aria-valuetext')).toBe('24 pixels');
      expect(paragraphSpacingInput!.getAttribute('aria-valuetext')).toBe('0.8 em');
      expect(applyAppearanceMock).not.toHaveBeenCalled();
      expect(rafCallbacks).toHaveLength(1);

      const frameCallback = rafCallbacks.shift()!;
      frameCallback(16);
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith({
        ...defaultAppearance,
        fontSize: 19,
        lineHeight: 2,
        margin: 46,
        bottomMargin: 24,
        paragraphSpacing: 0.8,
      });

      // 2. Subsequent slider input followed immediately by toggling "Respect publisher formatting"
      // cancels the pending slider rAF and flushes both updates synchronously.
      applyAppearanceMock.mockClear();
      fontSizeInput!.value = '24';
      fontSizeInput!.dispatchEvent(new Event('input', { bubbles: true }));
      paragraphSpacingInput!.value = '1';
      paragraphSpacingInput!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(applyAppearanceMock).not.toHaveBeenCalled();
      expect(rafCallbacks).toHaveLength(1);

      const publisherCheckbox = Array.from(
        target.querySelectorAll<HTMLLabelElement>('#reader-appearance label'),
      )
        .find((label) => label.textContent?.includes('Respect publisher formatting'))
        ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(publisherCheckbox).not.toBeNull();
      expect(publisherCheckbox!.checked).toBe(true);

      publisherCheckbox!.checked = false;
      publisherCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
      flushSync();

      expect(cancelRafSpy).toHaveBeenCalledOnce();
      expect(applyAppearanceMock).toHaveBeenCalledExactlyOnceWith({
        ...defaultAppearance,
        fontSize: 24,
        lineHeight: 2,
        margin: 46,
        bottomMargin: 24,
        paragraphSpacing: 1,
        publisherStyles: false,
      });
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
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
