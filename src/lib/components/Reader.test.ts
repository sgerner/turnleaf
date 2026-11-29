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
  nextSessionMock,
  previousSessionMock,
  flushPendingNavigationMock,
  destroySessionMock,
  updateHighlightsMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  nextSessionMock: vi.fn(),
  previousSessionMock: vi.fn(),
  flushPendingNavigationMock: vi.fn(),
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
      next = nextSessionMock;
      previous = previousSessionMock;
      flushPendingNavigation = flushPendingNavigationMock;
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
    nextSessionMock.mockResolvedValue(undefined);
    previousSessionMock.mockResolvedValue(undefined);
    flushPendingNavigationMock.mockReset();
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

  it('drops KeyboardEvent.repeat page-turn events for ArrowRight, ArrowLeft, PageDown, PageUp, and Space without stalling post-release turns', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:repeat-book',
        bookId: 'book-repeat',
        title: 'Repeat Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const iframeKeyboardHandler = openSessionMock.mock.calls[0]?.[8] as
      ((event: KeyboardEvent) => void) | undefined;
    expect(typeof iframeKeyboardHandler).toBe('function');

    for (const key of ['ArrowRight', 'PageDown', ' ']) {
      nextSessionMock.mockClear();
      const initialDown = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      window.dispatchEvent(initialDown);
      expect(initialDown.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(nextSessionMock).toHaveBeenCalledTimes(1);
      });

      for (let i = 0; i < 6; i += 1) {
        const repeated = new KeyboardEvent('keydown', {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        window.dispatchEvent(repeated);
        expect(repeated.defaultPrevented).toBe(true);

        const iframeRepeated = new KeyboardEvent('keydown', {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        iframeKeyboardHandler!(iframeRepeated);
        expect(iframeRepeated.defaultPrevented).toBe(true);
      }

      expect(nextSessionMock).toHaveBeenCalledTimes(1);
    }

    for (const key of ['ArrowLeft', 'PageUp']) {
      previousSessionMock.mockClear();
      const initialDown = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      window.dispatchEvent(initialDown);
      expect(initialDown.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(previousSessionMock).toHaveBeenCalledTimes(1);
      });

      for (let i = 0; i < 5; i += 1) {
        const repeated = new KeyboardEvent('keydown', {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        window.dispatchEvent(repeated);
        expect(repeated.defaultPrevented).toBe(true);
      }

      expect(previousSessionMock).toHaveBeenCalledTimes(1);
    }

    // Immediate fresh press after key release executes without any queued stall
    nextSessionMock.mockClear();
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      expect(nextSessionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('coalesces overlapping turn inputs to a single latest pending direction while a turn is in flight and flushes pending navigation on hide or unmount', async () => {
    let resolveFirstTurn!: () => void;
    const callLog: Array<'next' | 'previous'> = [];
    nextSessionMock.mockImplementation(async () => {
      callLog.push('next');
    });
    previousSessionMock.mockImplementation(async () => {
      callLog.push('previous');
    });

    nextSessionMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          callLog.push('next');
          resolveFirstTurn = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:coalesce-book',
        bookId: 'book-coalesce',
        title: 'Coalesce Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const tapHandler = openSessionMock.mock.calls[0]?.[6] as
      ((zone: 'previous' | 'center' | 'next') => void) | undefined;
    expect(typeof tapHandler).toBe('function');

    // Start first turn (in-flight), then fire 5 overlapping inputs ending with 'previous'
    tapHandler!('next');
    tapHandler!('next');
    tapHandler!('next');
    tapHandler!('previous');
    tapHandler!('next');
    tapHandler!('previous');

    expect(callLog).toEqual(['next']);

    // Resolving the active turn drains only the single latest coalesced direction ('previous')
    resolveFirstTurn();
    await vi.waitFor(() => {
      expect(callLog).toEqual(['next', 'previous']);
    });
    await Promise.resolve();
    expect(nextSessionMock).toHaveBeenCalledTimes(1);
    expect(previousSessionMock).toHaveBeenCalledTimes(1);

    // Visibility hidden flushes pending navigation
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(flushPendingNavigationMock).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    // Unmounting Reader also flushes pending navigation before session.destroy()
    await unmount(mounted);
    mounted = null;
    expect(flushPendingNavigationMock).toHaveBeenCalledTimes(2);
    expect(destroySessionMock).toHaveBeenCalledTimes(1);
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
