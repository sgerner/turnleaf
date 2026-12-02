// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import {
  MAX_ANNOTATIONS,
  parseAnnotations,
  serializeAnnotations,
  type StoredAnnotation,
} from '../reader/annotations';
import { defaultAppearance, serializeAppearance } from '../reader/appearance';
import {
  MAX_BOOKMARKS,
  parseBookmarks,
  parseLocationHistory,
  serializeLocations,
  type StoredReaderLocation,
} from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as DatabaseModule from '../database/database';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
} from '../reader/session';

type CapturedSessionCallbacks = {
  onLocation: (
    location: ReaderLocation,
    origin: ReaderLocationOrigin,
    returnTarget?: ReaderLinkReturnTarget,
  ) => void;
  onTap: (zone: 'previous' | 'center' | 'next') => void;
  onSelection: ((selection: ReaderSelection | null) => void) | undefined;
  onKeyboardNavigation: ((event: KeyboardEvent) => void) | undefined;
};

const {
  MockReaderSession,
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  applyAppearanceMock,
  destroySessionMock,
  sessionHooks,
  updateHighlightsMock,
  sessionState,
  visiblePassagesMock,
  getHandlers,
  resetHandlers,
} = vi.hoisted(() => {
  type OpenHandlers = {
    onRelocated: (
      location: ReaderLocation,
      origin: ReaderLocationOrigin,
      returnTarget?: ReaderLinkReturnTarget,
    ) => void;
    onZoneTap: (zone: 'previous' | 'center' | 'next') => void;
    onSelection: (selection: ReaderSelection | null) => void;
    onKeydown: (event: KeyboardEvent) => void;
  };
  let latestHandlers: OpenHandlers | null = null;
  const openSessionMock = vi.fn();
  const applyAppearanceMock = vi.fn();
  const visiblePassagesMock = vi.fn<() => ReaderSelection[]>(() => []);
  const destroySessionMock = vi.fn();
  const updateHighlightsMock = vi.fn();
  const sessionHooks = {
    onLocation: null as ((...args: unknown[]) => void) | null,
    onSelection: null as ((selection: { cfi: string; text: string } | null) => void) | null,
  };
  const sessionState = {
    callbacks: null as CapturedSessionCallbacks | null,
  };

  class MockReaderSession {
    open = async (
      container: HTMLElement,
      initialCfi: string | null,
      initialXPath: string | null,
      initialPercentage: number | null,
      appearance: unknown,
      onRelocated: OpenHandlers['onRelocated'],
      onZoneTap: OpenHandlers['onZoneTap'],
      onSelection: OpenHandlers['onSelection'],
      onKeydown: OpenHandlers['onKeydown'],
    ) => {
      const frame = document.createElement('iframe');
      container.replaceChildren(frame);
      latestHandlers = { onRelocated, onZoneTap, onSelection, onKeydown };
      sessionState.callbacks = {
        onLocation: onRelocated,
        onTap: onZoneTap,
        onSelection,
        onKeyboardNavigation: onKeydown,
      };
      await openSessionMock(
        container,
        initialCfi,
        initialXPath,
        initialPercentage,
        appearance,
        onRelocated,
        onZoneTap,
        onSelection,
        onKeydown,
      );
    };
    tableOfContents = () => [{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }];
    getVisiblePassages = () => visiblePassagesMock();
    clearTextSelection = vi.fn();
    updateHighlights = updateHighlightsMock;
    display = vi.fn(() => Promise.resolve());
    displayCfi = vi.fn(() => Promise.resolve(true));
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve());
    applyAppearance = applyAppearanceMock;
    search = vi.fn(() => Promise.resolve([]));
    next = vi.fn(() => Promise.resolve());
    previous = vi.fn(() => Promise.resolve());
    destroy = destroySessionMock;
  }

  return {
    MockReaderSession,
    getPreferencesMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    openSessionMock,
    applyAppearanceMock,
    destroySessionMock,
    sessionHooks,
    updateHighlightsMock,
    sessionState,
    visiblePassagesMock,
    getHandlers: () => latestHandlers,
    resetHandlers: () => {
      latestHandlers = null;
    },
  };
});

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: getPreferencesMock,
    setPreferences: setPreferencesMock,
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: MockReaderSession,
  };
});

import Reader from './Reader.svelte';

function makeLocation(overrides: Partial<ReaderLocation> = {}): ReaderLocation {
  return {
    cfi: 'epubcfi(/6/2!/4/2/1:0)',
    xpath: '/1/body/p[1]',
    href: 'chapter-1.xhtml',
    percentage: 0.25,
    spineIndex: 0,
    pageIndex: 0,
    pageCount: 2,
    ...overrides,
  };
}

function currentHandlers() {
  return getHandlers();
}

function isInertOrInsideInert(element: Element | null): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (current.hasAttribute('inert') || Boolean((current as HTMLElement).inert)) {
      return true;
    }
  }
  return false;
}

async function settle(): Promise<void> {
  flushSync();
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
  await tick();
}

describe('Reader mount lifecycle', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    resetHandlers();
    visiblePassagesMock.mockReturnValue([]);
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
    sessionHooks.onLocation = null;
    sessionHooks.onSelection = null;
    sessionState.callbacks = null;
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockImplementation(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _pct: number | null,
        _appearance: unknown,
        onLocation: (...args: unknown[]) => void,
        _onTap: unknown,
        onSelection?: (selection: { cfi: string; text: string } | null) => void,
      ) => {
        sessionHooks.onLocation = onLocation;
        sessionHooks.onSelection = onSelection ?? null;
      },
    );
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

  it('preserves selection and note drafts across close, navigation, and resize/reflow while clearing unedited selections on navigation', async () => {
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:draft-book',
        bookId: 'book-draft',
        title: 'Draft Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(sessionState.callbacks).not.toBeNull();
    });

    const shell = target.querySelector<HTMLElement>('.reader-shell');
    expect(shell?.style.getPropertyValue('--reader-margin')).toBe('24px');

    sessionState.callbacks!.onLocation(makeLocation(), 'restore');
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:14)',
      text: 'Selected passage',
    });
    flushSync();

    expect(target.querySelector('.reader-selection-banner')).not.toBeNull();

    // Without a draft, navigation clears selectedText.
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:0)', pageIndex: 1 }),
      'navigation',
    );
    flushSync();
    expect(target.querySelector('.reader-selection-banner')).toBeNull();

    // Open Notes with an active selection and verify restore/resize reflow while open keeps it.
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/2!/4/4,/1:0,/1:18)',
      text: 'Guarded quote',
    });
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Guarded quote');

    // Simulate soft-keyboard / viewport resize reflow before typing a draft.
    sessionState.callbacks!.onSelection?.(null);
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/4/1:6)', pageIndex: 1 }),
      'restore',
    );
    flushSync();
    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Guarded quote');

    // Type a selection note draft; closing, resizing/reflowing, and navigating must preserve both.
    const draftTextarea = target.querySelector<HTMLTextAreaElement>(
      '#reader-annotations textarea',
    )!;
    draftTextarea.value = 'In-progress selection note';
    draftTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(target.querySelector('.reader-selection-banner')).not.toBeNull();

    // Simulate margin slider / viewport resize reflow + navigation while panel is closed.
    sessionState.callbacks!.onSelection?.(null);
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/6/1:0)', percentage: 0.5 }),
      'restore',
    );
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/4!/4/2/1:0)', href: 'chapter-2.xhtml', percentage: 0.6 }),
      'navigation',
    );
    flushSync();

    expect(target.querySelector('.reader-selection-banner')).not.toBeNull();

    // Reopen Notes and confirm both selectedText and annotationDraft survived.
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Guarded quote');
    expect(target.querySelector<HTMLTextAreaElement>('#reader-annotations textarea')?.value).toBe(
      'In-progress selection note',
    );
  });

  it('caps bookmarks at MAX_BOOKMARKS with an alert and allows adding after deleting one', async () => {
    const fullBookmarks: StoredReaderLocation[] = Array.from(
      { length: MAX_BOOKMARKS },
      (_, index) => ({
        id: `epubcfi(/6/2!/4/${index + 1})|chapter-1.xhtml`,
        cfi: `epubcfi(/6/2!/4/${index + 1})`,
        href: 'chapter-1.xhtml',
        percentage: 0.1,
        label: `Bookmark ${index + 1}`,
        savedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    getPreferencesMock.mockResolvedValueOnce(
      new Map([[readerPreferenceKeys('book-bm').bookmarks, serializeLocations(fullBookmarks)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:bm-book',
        bookId: 'book-bm',
        title: 'Bookmark Cap Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(sessionState.callbacks).not.toBeNull();
    });

    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/9!/4/2/1:0)', href: 'overflow.xhtml' }),
      'restore',
    );
    flushSync();

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')?.click();
    flushSync();

    setPreferencesMock.mockClear();
    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-bookmarks [role="alert"]')?.textContent).toContain(
      `You can save up to ${MAX_BOOKMARKS} bookmarks per book.`,
    );
    expect(setPreferencesMock).not.toHaveBeenCalled();

    // Deleting a bookmark clears the limit message and frees a slot.
    target.querySelector<HTMLButtonElement>('[aria-label="Delete Bookmark 1"]')?.click();
    flushSync();
    expect(target.querySelector('#reader-bookmarks [role="alert"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')?.click();
    flushSync();

    expect(target.querySelector('#reader-bookmarks [role="alert"]')).toBeNull();
    expect(
      target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-current"]')
        ?.textContent,
    ).toContain('Remove bookmark at this page');
  });

  it('caps annotations at MAX_ANNOTATIONS, retains annotationDrafts across navigation and reflow, and updates --reader-margin', async () => {
    const fullAnnotations: StoredAnnotation[] = Array.from(
      { length: MAX_ANNOTATIONS },
      (_, index) => ({
        id: `2026:epubcfi(/6/2!/4/${index + 1})`,
        cfi: `epubcfi(/6/2!/4/${index + 1})`,
        excerpt: `Saved quote ${index + 1}`,
        note: `Saved note ${index + 1}`,
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    getPreferencesMock.mockResolvedValueOnce(
      new Map([
        [readerPreferenceKeys('book-ann').annotations, serializeAnnotations(fullAnnotations)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:ann-book',
        bookId: 'book-ann',
        title: 'Annotation Cap Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(sessionState.callbacks).not.toBeNull();
    });

    sessionState.callbacks!.onLocation(makeLocation(), 'restore');
    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/9!/4/2,/1:0,/1:10)',
      text: 'Overflow highlight',
    });
    flushSync();

    setPreferencesMock.mockClear();
    const bannerButtons = Array.from(
      target.querySelectorAll<HTMLButtonElement>('.reader-selection-banner button'),
    );
    const highlightBtn = bannerButtons.find((btn) => btn.textContent?.trim() === 'Highlight')!;
    highlightBtn.click();
    flushSync();

    // Opens annotations panel with limit alert without falsely reporting or persisting a save.
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(target.querySelector('#reader-annotations [role="alert"]')?.textContent).toContain(
      `You can save up to ${MAX_ANNOTATIONS} highlights per book.`,
    );
    expect(setPreferencesMock).not.toHaveBeenCalled();

    // Start editing an existing highlight's note and verify annotationDrafts survives close, margin slider change, and navigation.
    target.querySelector<HTMLButtonElement>('[aria-label="Edit note for Saved quote 1"]')?.click();
    flushSync();
    const noteEditor = target.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    )!;
    noteEditor.value = 'Edited note surviving reflow';
    noteEditor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Switch to Reading appearance and change Page margins -> updates --reader-margin.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')?.click();
    flushSync();
    const marginInput = target.querySelector<HTMLInputElement>('[aria-label="Page margins"]')!;
    marginInput.value = '48';
    marginInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const shell = target.querySelector<HTMLElement>('.reader-shell')!;
    expect(shell.style.getPropertyValue('--reader-margin')).toBe('48px');

    // Simulate viewport resize reflow + page navigation while note edit is in progress.
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/2!/4/8/1:0)', pageIndex: 1 }),
      'restore',
    );
    sessionState.callbacks!.onLocation(
      makeLocation({ cfi: 'epubcfi(/6/4!/4/2/1:0)', href: 'chapter-2.xhtml' }),
      'navigation',
    );
    flushSync();

    // Reopen Notes: in-progress note edit in annotationDrafts is still intact!
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();
    expect(
      target.querySelector<HTMLTextAreaElement>('[data-reader-focus="annotation-editor"]')?.value,
    ).toBe('Edited note surviving reflow');

    // Delete one highlight to free a slot, then save a new highlight.
    target
      .querySelector<HTMLButtonElement>('[aria-label="Delete highlight Saved quote 2"]')
      ?.click();
    flushSync();

    sessionState.callbacks!.onSelection?.({
      cfi: 'epubcfi(/6/9!/4/2,/1:0,/1:10)',
      text: 'Overflow highlight',
    });
    flushSync();
    target
      .querySelector<HTMLFormElement>('#reader-annotations form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSync();

    expect(target.querySelector('#reader-annotations [role="alert"]')).toBeNull();
    expect(target.querySelector('#reader-annotations')?.textContent).toContain('Highlight saved.');
  });

  it('isolates background siblings and presentation backdrop across all reader modals', async () => {
    let syncMode: 'synced' | 'conflict' = 'synced';
    const onSyncLatest = vi.fn(() =>
      syncMode === 'synced'
        ? Promise.resolve(null)
        : Promise.resolve({
            xpath: '/body/DocFragment[2]/body/p[4]',
            percentage: 0.7,
            accept: () => Promise.reject(new Error('Sync jump failed')),
          }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-isolation',
        title: 'Isolation Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();

    currentHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.25,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 4,
      },
      'restore',
    );
    await settle();

    const main = target.querySelector<HTMLElement>('main.reader-shell')!;
    const srHeading = target.querySelector<HTMLElement>('h1.sr-only')!;
    const selectionStatus = target.querySelector<HTMLElement>('p.sr-only[role="status"]')!;
    const liveLocation = target.querySelector<HTMLElement>('p.sr-only[aria-live="polite"]')!;
    const keyboardHelp = target.querySelector<HTMLElement>('#reader-keyboard-help')!;
    const progressBar = target.querySelector<HTMLElement>('.reader-progress[role="progressbar"]')!;

    const expectBackgroundInert = (expected: boolean) => {
      expect(main.getAttribute('aria-describedby')).toBe(expected ? null : 'reader-keyboard-help');
      expect(isInertOrInsideInert(srHeading)).toBe(expected);
      expect(isInertOrInsideInert(selectionStatus)).toBe(expected);
      expect(isInertOrInsideInert(liveLocation)).toBe(expected);
      expect(isInertOrInsideInert(keyboardHelp)).toBe(expected);
      expect(isInertOrInsideInert(progressBar)).toBe(expected);
    };

    expectBackgroundInert(false);

    // Reveal controls and trigger a synced toast so readerSyncMessage is also rendered
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();

    const syncToast = Array.from(target.querySelectorAll<HTMLElement>('p[role="status"]')).find(
      (node) => node.textContent?.includes('Reading progress synced.'),
    );
    expect(syncToast).toBeDefined();
    expect(isInertOrInsideInert(syncToast!)).toBe(false);

    const subpanels = [
      { control: 'reader-appearance', panelId: '#reader-appearance' },
      { control: 'reader-contents', panelId: '#reader-contents' },
      { control: 'reader-bookmarks', panelId: '#reader-bookmarks' },
      { control: 'reader-annotations', panelId: '#reader-annotations' },
      { control: 'reader-search', panelId: '#reader-search' },
    ] as const;

    for (const { control, panelId } of subpanels) {
      target.querySelector<HTMLButtonElement>(`[aria-controls="${control}"]`)!.click();
      await settle();

      const panel = target.querySelector<HTMLElement>(panelId);
      expect(panel).not.toBeNull();
      expect(isInertOrInsideInert(panel)).toBe(false);
      expectBackgroundInert(true);
      expect(isInertOrInsideInert(syncToast!)).toBe(true);

      for (const dialogStatus of panel!.querySelectorAll<HTMLElement>('[role="status"]')) {
        expect(isInertOrInsideInert(dialogStatus)).toBe(false);
      }

      const backdrop = target.querySelector<HTMLElement>('.reader-panel-backdrop');
      expect(backdrop).not.toBeNull();
      expect(backdrop!.tagName).toBe('DIV');
      expect(backdrop!.getAttribute('role')).toBe('presentation');
      expect(backdrop!.getAttribute('aria-hidden')).toBe('true');

      // Clicking the presentation backdrop still closes the active panel
      backdrop!.click();
      await settle();
      expect(target.querySelector(panelId)).toBeNull();
      expectBackgroundInert(false);
      expect(isInertOrInsideInert(syncToast!)).toBe(false);
    }

    // Trigger sync conflict alertdialog, then transition to error alertdialog
    syncMode = 'conflict';
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();

    const syncDialog = target.querySelector<HTMLElement>('[role="alertdialog"][aria-modal="true"]');
    expect(syncDialog).not.toBeNull();
    expectBackgroundInert(true);

    const goToLatest = Array.from(syncDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Go to latest position'),
    )!;
    goToLatest.click();
    await settle();

    const errorDialog = Array.from(
      target.querySelectorAll<HTMLElement>('[role="alertdialog"][aria-modal="true"]'),
    ).find((dialog) => dialog.textContent?.includes('Sync jump failed'));
    expect(errorDialog).toBeDefined();
    expectBackgroundInert(true);
    expect(isInertOrInsideInert(errorDialog!.querySelector('#reader-error-description'))).toBe(
      false,
    );

    for (const wrapper of target.querySelectorAll<HTMLElement>('[role="presentation"].z-40')) {
      if (!wrapper.contains(errorDialog!)) {
        expect(isInertOrInsideInert(wrapper)).toBe(true);
      }
    }

    const dismissButton = Array.from(
      errorDialog!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Dismiss')!;
    dismissButton.click();
    await settle();
    expectBackgroundInert(false);
  });

  it('retains focus across Add note, Save highlight, Cancel, closeAnnotations, and external Tab keys', async () => {
    visiblePassagesMock.mockReturnValue([
      { cfi: 'epubcfi(/6/2!/4/2)', text: 'First visible passage on page' },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-annotations-focus',
        title: 'Annotations Focus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // 1. Highlight while annotationsVisible is false preserves EPUB iframe focus
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/4)',
      text: 'Quick inline highlight',
    });
    await settle();

    const highlightBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Highlight',
    )!;
    highlightBtn.focus();
    highlightBtn.click();
    await settle();
    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(document.activeElement).toBe(target.querySelector('.reader-viewport iframe'));

    // 2. Add note mounts #reader-annotations and focuses annotation-editor after tick
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/6)',
      text: 'Selected passage for note',
    });
    await settle();

    const addNoteBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Add note',
    )!;
    addNoteBtn.focus();
    addNoteBtn.click();
    await settle();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations');
    expect(annotationsDialog).not.toBeNull();
    const noteEditor = annotationsDialog!.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    );
    expect(noteEditor).not.toBeNull();
    expect(document.activeElement).toBe(noteEditor);

    // Save edited note -> focuses annotation-edit button for that specific note
    noteEditor!.closest('form')!.requestSubmit();
    await settle();
    const editBtn = Array.from(
      annotationsDialog!.querySelectorAll<HTMLButtonElement>(
        '[data-reader-focus="annotation-edit"]',
      ),
    ).find((btn) => btn.getAttribute('aria-label')?.includes('Selected passage for note'));
    expect(editBtn).toBeDefined();
    expect(document.activeElement).toBe(editBtn);

    // External Tab and Shift+Tab from document.body trap back into #reader-annotations
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(forwardTab);
    const closeNotesBtn = annotationsDialog!.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeNotesBtn);

    (document.activeElement as HTMLElement | null)?.blur();
    const backwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(backwardTab);
    const focusableInModal =
      annotationsDialog!.querySelectorAll<HTMLButtonElement>('button:not([disabled])');
    expect(backwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusableInModal[focusableInModal.length - 1]);

    // Closing #reader-annotations after Add note unmounted opener restores focus to Notes toolbar button
    closeNotesBtn.click();
    await settle();
    expect(target.querySelector('#reader-annotations')).toBeNull();
    const notesToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-annotations"]',
    );
    expect(document.activeElement).toBe(notesToolbarBtn);

    // 3. Save highlight on selectedText form inside #reader-annotations moves focus to saved row control
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/8)',
      text: 'Modal saved highlight excerpt',
    });
    await settle();
    notesToolbarBtn!.click();
    await settle();

    const reopenedDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const saveHighlightBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('form button[type="submit"]'),
    ).find((btn) => btn.textContent?.trim() === 'Save highlight')!;
    saveHighlightBtn.focus();
    saveHighlightBtn.closest('form')!.requestSubmit();
    await settle();

    const savedEditBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('[data-reader-focus="annotation-edit"]'),
    ).find((btn) => btn.getAttribute('aria-label')?.includes('Modal saved highlight excerpt'));
    expect(savedEditBtn).toBeDefined();
    expect(document.activeElement).toBe(savedEditBtn);

    // 4. Cancel on selectedText form focuses passage-select when visiblePassages is non-empty
    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/10)',
      text: 'Canceled selection with passages',
    });
    await settle();

    const cancelWithPassagesBtn = Array.from(
      reopenedDialog.querySelectorAll<HTMLButtonElement>('form button[type="button"]'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelWithPassagesBtn.focus();
    cancelWithPassagesBtn.click();
    await settle();

    const passageSelect = reopenedDialog.querySelector<HTMLSelectElement>(
      '[data-reader-focus="passage-select"]',
    );
    expect(passageSelect).not.toBeNull();
    expect(document.activeElement).toBe(passageSelect);

    // 5. Cancel on selectedText form falls back to Close highlights and notes when visiblePassages is empty
    reopenedDialog
      .querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!
      .click();
    await settle();
    visiblePassagesMock.mockReturnValue([]);

    currentHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/12)',
      text: 'Canceled selection without passages',
    });
    await settle();
    notesToolbarBtn!.click();
    await settle();

    const emptyPassagesDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const cancelWithoutPassagesBtn = Array.from(
      emptyPassagesDialog.querySelectorAll<HTMLButtonElement>('form button[type="button"]'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelWithoutPassagesBtn.focus();
    cancelWithoutPassagesBtn.click();
    await settle();

    expect(emptyPassagesDialog.querySelector('[data-reader-focus="passage-select"]')).toBeNull();
    expect(document.activeElement).toBe(
      emptyPassagesDialog.querySelector('[aria-label="Close highlights and notes"]'),
    );
  });

  it('applies reader color-scheme on .reader-shell independently of app mode across mixed-mode combinations', async () => {
    document.documentElement.dataset.theme = 'fennec';
    document.documentElement.dataset.mode = 'light';
    document.documentElement.style.colorScheme = 'light';
    getPreferencesMock.mockResolvedValue(
      new Map([['appearance', serializeAppearance({ ...defaultAppearance, mode: 'dark' })]]),
    );

    try {
      mounted = mount(Reader, {
        target,
        props: {
          bookUrl: 'blob:test-book',
          bookId: 'book-mixed',
          title: 'Mixed Mode Book',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });
      await settle();

      getHandlers()?.onRelocated(
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          xpath: null,
          href: 'ch1.xhtml',
          percentage: 0.42,
          spineIndex: 0,
          pageIndex: 1,
          pageCount: 5,
        },
        'restore',
      );
      await settle();

      const shell = target.querySelector<HTMLElement>('main.reader-shell')!;
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(shell.dataset.mode).toBe('dark');
      expect(getComputedStyle(shell).colorScheme).toBe('dark');

      const progressBar = shell.querySelector<HTMLElement>('.reader-progress[role="progressbar"]')!;
      expect(getComputedStyle(progressBar).colorScheme).toBe('dark');
      expect(progressBar.getAttribute('aria-valuenow')).toBe('42');
      expect(progressBar.querySelector<HTMLElement>('.reader-progress-fill')?.style.width).toBe(
        '42%',
      );

      // Reveal toolbar, move keyboard focus to Text button, and open Appearance panel
      shell.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
      await settle();

      const textBtn = shell.querySelector<HTMLButtonElement>(
        '[aria-controls="reader-appearance"]',
      )!;
      expect(getComputedStyle(textBtn).colorScheme).toBe('dark');
      textBtn.focus();
      expect(document.activeElement).toBe(textBtn);

      textBtn.click();
      await settle();

      const appearanceDialog = shell.querySelector<HTMLElement>('#reader-appearance')!;
      expect(getComputedStyle(appearanceDialog).colorScheme).toBe('dark');
      const darkBtn = Array.from(
        appearanceDialog.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.trim().toLowerCase() === 'dark')!;
      const lightBtn = Array.from(
        appearanceDialog.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.trim().toLowerCase() === 'light')!;
      expect(darkBtn.getAttribute('aria-pressed')).toBe('true');
      expect(lightBtn.getAttribute('aria-pressed')).toBe('false');

      // Inverse mixed-mode combination: dark app + light reader
      document.documentElement.dataset.mode = 'dark';
      document.documentElement.style.colorScheme = 'dark';
      lightBtn.focus();
      expect(document.activeElement).toBe(lightBtn);
      lightBtn.click();
      await settle();

      expect(document.documentElement.dataset.mode).toBe('dark');
      expect(shell.dataset.mode).toBe('light');
      expect(getComputedStyle(shell).colorScheme).toBe('light');
      expect(getComputedStyle(progressBar).colorScheme).toBe('light');
      expect(getComputedStyle(textBtn).colorScheme).toBe('light');
      expect(getComputedStyle(appearanceDialog).colorScheme).toBe('light');
      expect(lightBtn.getAttribute('aria-pressed')).toBe('true');
      expect(darkBtn.getAttribute('aria-pressed')).toBe('false');

      // Toggle progress bar off and back on inside the mixed-mode appearance panel
      const progressCheckbox = Array.from(
        appearanceDialog.querySelectorAll<HTMLInputElement>('input.checkbox[type="checkbox"]'),
      ).find((input) => input.closest('label')?.textContent?.toLowerCase().includes('progress'))!;
      expect(getComputedStyle(progressCheckbox).colorScheme).toBe('light');
      progressCheckbox.focus();
      expect(document.activeElement).toBe(progressCheckbox);
      progressCheckbox.checked = false;
      progressCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
      expect(shell.querySelector('.reader-progress[role="progressbar"]')).toBeNull();

      progressCheckbox.checked = true;
      progressCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
      const restoredProgress = shell.querySelector<HTMLElement>(
        '.reader-progress[role="progressbar"]',
      )!;
      expect(getComputedStyle(restoredProgress).colorScheme).toBe('light');
      expect(
        restoredProgress.querySelector<HTMLElement>('.reader-progress-fill')?.style.width,
      ).toBe('42%');

      // Keyboard Escape closes the panel and restores focus to the toolbar Text button
      appearanceDialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await settle();
      expect(shell.querySelector('#reader-appearance')).toBeNull();
      expect(document.activeElement).toBe(textBtn);

      const progressRevealBtn = shell.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
      expect(getComputedStyle(progressRevealBtn).colorScheme).toBe('light');
      progressRevealBtn.focus();
      progressRevealBtn.click();
      await settle();
      const bottomBar = shell.querySelector<HTMLElement>('footer.reader-bottom')!;
      expect(getComputedStyle(bottomBar).colorScheme).toBe('light');
      expect(progressRevealBtn.getAttribute('aria-pressed')).toBe('true');
    } finally {
      delete document.documentElement.dataset.theme;
      delete document.documentElement.dataset.mode;
      document.documentElement.style.removeProperty('color-scheme');
    }
  });
});

describe('Reader virtualized Marks and Notes dialogs', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    resetHandlers();
    visiblePassagesMock.mockReturnValue([]);
    sessionHooks.onLocation = null;
    sessionHooks.onSelection = null;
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
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockImplementation(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _pct: number | null,
        _appearance: unknown,
        onLocation: (...args: unknown[]) => void,
        _onTap: unknown,
        onSelection?: (selection: { cfi: string; text: string } | null) => void,
      ) => {
        sessionHooks.onLocation = onLocation;
        sessionHooks.onSelection = onSelection ?? null;
      },
    );
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
  });

  it('renders windowed Notes and Marks lists with aria-setsize/posinset, accounts for offsetTop, and updates spacers via ResizeObserver', async () => {
    const observedCallbacks = new Map<Element, ResizeObserverCallback>();
    class TrackingResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(element: Element): void {
        observedCallbacks.set(element, this.cb);
      }
      unobserve(element: Element): void {
        observedCallbacks.delete(element);
      }
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TrackingResizeObserver);

    const savedAnnotations = Array.from({ length: 200 }, (_, idx) => ({
      id: `note-${idx}`,
      cfi: `epubcfi(/6/${((idx % 20) + 1) * 2}!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: `Annotation passage number ${idx + 1}`,
      note: idx % 3 === 0 ? `Saved note ${idx + 1}` : '',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));
    const savedBookmarks = Array.from({ length: 100 }, (_, idx) => ({
      id: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)|Text/ch1.xhtml`,
      cfi: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      href: 'Text/ch1.xhtml',
      percentage: idx / 100,
      label: `Bookmark ${idx + 1}`,
      savedAt: '2026-06-01T00:00:00.000Z',
    }));

    getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerAnnotations:book-v1', JSON.stringify(savedAnnotations)],
        ['readerBookmarks:book-v1', JSON.stringify(savedBookmarks)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:v1',
        bookId: 'book-v1',
        title: 'Virtualized Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    // Show reading controls and open Notes
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(notesPanel).not.toBeNull();
    Object.defineProperty(notesPanel, 'clientHeight', { configurable: true, value: 400 });
    const notesList = notesPanel.querySelector<HTMLUListElement>('ul')!;
    Object.defineProperty(notesList, 'offsetTop', { configurable: true, value: 220 });

    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const initialCards = [...notesList.querySelectorAll<HTMLElement>('[data-annotation-index]')];
    expect(initialCards.length).toBeLessThan(12);
    expect(initialCards[0]?.getAttribute('aria-setsize')).toBe('200');
    expect(initialCards[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(initialCards.at(-1)?.getAttribute('aria-posinset')).toBe('200');
    expect(notesList.querySelectorAll('[data-virtual-spacer="annotations"]').length).toBe(1);

    // ResizeObserver expands card 0 (e.g. 200% text scaling / tall editor) and updates spacer height without overlap
    const spacerBefore = Number.parseFloat(
      notesList.querySelector<HTMLElement>('[data-virtual-spacer="annotations"]')!.style.height,
    );
    const firstCard = initialCards[0]!;
    const cardObserver = observedCallbacks.get(firstCard);
    expect(cardObserver).toBeDefined();
    cardObserver!(
      [
        {
          target: firstCard,
          borderBoxSize: [{ blockSize: 320, inlineSize: 300 }],
          contentRect: { height: 320 } as DOMRectReadOnly,
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
    await settle();
    const spacerAfter = Number.parseFloat(
      notesList.querySelector<HTMLElement>('[data-virtual-spacer="annotations"]')!.style.height,
    );
    // Card 0 grew from 132px to 320px, pushing card 4 out of the visible + overscan window and adding 140px (132 + 8 gap) to the spacer
    expect(spacerAfter).toBe(spacerBefore + 140);

    // Scrolling past listOffsetTop (220px) into the middle of the list mounts mid-list cards with two spacers
    notesPanel.scrollTop = 220 + 70 * 140;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const midIndices = [...notesList.querySelectorAll<HTMLElement>('[data-annotation-index]')].map(
      (el) => Number(el.dataset.annotationIndex),
    );
    expect(midIndices[0]).toBe(0);
    expect(midIndices.at(-1)).toBe(199);
    expect(midIndices.some((idx) => idx >= 68 && idx <= 73)).toBe(true);
    expect(notesList.querySelectorAll('[data-virtual-spacer="annotations"]').length).toBe(2);

    // Open Marks dialog and verify virtualized bookmark windowing as well
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const marksPanel = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    Object.defineProperty(marksPanel, 'clientHeight', { configurable: true, value: 360 });
    const marksList = marksPanel.querySelector<HTMLUListElement>('ul')!;
    Object.defineProperty(marksList, 'offsetTop', { configurable: true, value: 180 });

    marksPanel.scrollTop = 180 + 45 * 68;
    marksPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const markCards = [...marksList.querySelectorAll<HTMLElement>('[data-bookmark-index]')];
    expect(markCards.length).toBeLessThan(15);
    expect(markCards[0]?.getAttribute('aria-setsize')).toBe('100');
    expect(markCards[0]?.getAttribute('aria-posinset')).toBe('1');
    expect(markCards.at(-1)?.getAttribute('aria-posinset')).toBe('100');
    expect(markCards.some((el) => Number(el.dataset.bookmarkIndex) >= 43)).toBe(true);
  });

  it('bridges Tab and Shift+Tab across unmounted cards while preserving modal boundary wrapping', async () => {
    const savedAnnotations = Array.from({ length: 50 }, (_, idx) => ({
      id: `note-${idx}`,
      cfi: `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: `Passage ${idx + 1}`,
      note: '',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));
    getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-tab', JSON.stringify(savedAnnotations)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:tab',
        bookId: 'book-tab',
        title: 'Tab Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    Object.defineProperty(notesPanel, 'clientHeight', { configurable: true, value: 300 });
    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const closeBtn = notesPanel.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first dialog control wraps via trapModalKeydown to the Delete button of boundary card 49
    closeBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
    );
    await settle();

    const card49 = notesPanel.querySelector<HTMLElement>('[data-annotation-index="49"]')!;
    const card49Buttons = [...card49.querySelectorAll<HTMLButtonElement>('button')];
    expect(document.activeElement).toBe(card49Buttons.at(-1));

    // Tab forward from Delete button of boundary card 49 wraps back to Close button
    card49Buttons
      .at(-1)!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(closeBtn);

    // Reset scroll to top so cards 0..N are mounted and N+1 is unmounted across the spacer
    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();

    const mountedIndices = [
      ...notesPanel.querySelectorAll<HTMLElement>('[data-annotation-index]'),
    ].map((el) => Number(el.dataset.annotationIndex));
    const edgeMountedIndex = mountedIndices.filter((idx) => idx < 49).at(-1)!;
    expect(mountedIndices).not.toContain(edgeMountedIndex + 1);

    const edgeCard = notesPanel.querySelector<HTMLElement>(
      `[data-annotation-index="${edgeMountedIndex}"]`,
    )!;
    const edgeButtons = [...edgeCard.querySelectorAll<HTMLButtonElement>('button')];
    const lastButtonInEdgeCard = edgeButtons.at(-1)!;
    lastButtonInEdgeCard.focus();

    // Forward Tab from the last button of edgeMountedIndex bridges across the spacer to mount & focus card edgeMountedIndex + 1
    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastButtonInEdgeCard.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    await settle();

    const newlyMountedNext = notesPanel.querySelector<HTMLElement>(
      `[data-annotation-index="${edgeMountedIndex + 1}"]`,
    );
    expect(newlyMountedNext).not.toBeNull();
    expect(document.activeElement).toBe(newlyMountedNext!.querySelector('button'));

    // Also test Shift+Tab bridging backward from boundary card 49 when card 48 is unmounted
    notesPanel.scrollTop = 0;
    notesPanel.dispatchEvent(new Event('scroll'));
    await settle();
    // Move focus out first so card 48 is unmounted
    closeBtn.focus();
    notesPanel.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await settle();
    expect(notesPanel.querySelector('[data-annotation-index="48"]')).toBeNull();

    const boundary49FirstBtn = notesPanel
      .querySelector<HTMLElement>('[data-annotation-index="49"]')!
      .querySelector<HTMLButtonElement>('button')!;
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get: () => boundary49FirstBtn,
    });
    const backwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    boundary49FirstBtn.dispatchEvent(backwardTab);
    expect(backwardTab.defaultPrevented).toBe(true);
    delete (document as unknown as Record<string, unknown>).activeElement;
    await settle();

    const newlyMountedPrev = notesPanel.querySelector<HTMLElement>('[data-annotation-index="48"]');
    expect(newlyMountedPrev).not.toBeNull();
    expect(document.activeElement).toBe(
      [...newlyMountedPrev!.querySelectorAll<HTMLButtonElement>('button')].at(-1),
    );
  });

  it('scrolls and mounts an offscreen card on startSelectionNote, escapes selector IDs, and clips aria-label excerpts to 60 chars', async () => {
    const longExcerpt = `Important opening words ${'x'.repeat(480)}`;
    const trickyCfi = `epubcfi(/6/10[chap"5\\a]!/4/2/1:0)`;
    const savedAnnotations = Array.from({ length: 120 }, (_, idx) => ({
      id: idx === 95 ? `id-"quote"|95:[test]` : `note-${idx}`,
      cfi: idx === 95 ? trickyCfi : `epubcfi(/6/2!/4/2/${(idx + 1) * 2}:0)`,
      excerpt: idx === 0 ? longExcerpt.slice(0, 500) : `Saved passage ${idx + 1}`,
      note: idx === 95 ? 'Existing note on offscreen passage' : '',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-focus', JSON.stringify(savedAnnotations)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:focus',
        bookId: 'book-focus',
        title: 'Focus & Labels Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await vi.waitFor(() => expect(openSessionMock).toHaveBeenCalledOnce());
    await settle();

    const qsaSpy = vi.spyOn(HTMLElement.prototype, 'querySelectorAll');

    // Trigger text selection matching offscreen card #95 and click "Add note" (startSelectionNote)
    sessionHooks.onSelection?.({
      cfi: trickyCfi,
      text: 'Saved passage 96',
    });
    await settle();

    const addNoteBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Add note',
    );
    expect(addNoteBtn).toBeDefined();
    qsaSpy.mockClear();
    addNoteBtn!.click();
    await settle();
    await settle();

    const notesPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(notesPanel).not.toBeNull();
    expect(notesPanel.scrollTop).toBeGreaterThan(0);

    // Offscreen card #95 with special selector characters is mounted and its textarea has focus
    const editor = notesPanel.querySelector<HTMLTextAreaElement>(
      `[data-reader-focus="annotation-editor"]`,
    );
    expect(editor).not.toBeNull();
    expect(editor?.dataset.readerFocusId).toBe('id-"quote"|95:[test]');
    expect(document.activeElement).toBe(editor);

    // Verify focusReaderTarget never scanned '[data-reader-focus]' via querySelectorAll
    expect(qsaSpy.mock.calls.some(([selector]) => selector === '[data-reader-focus]')).toBe(false);

    // Verify card 0 keeps visible button prefixes first and clips excerpt previews to <= 60 chars
    const card0 = notesPanel.querySelector<HTMLElement>('[data-annotation-index="0"]')!;
    expect(card0).not.toBeNull();
    // Full 500-char excerpt remains visible in the card button text
    expect(card0.querySelector('button')?.textContent).toContain(longExcerpt.slice(0, 500));

    const editBtn = card0.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-edit"]',
    )!;
    const deleteBtn = [...card0.querySelectorAll<HTMLButtonElement>('button')].at(-1)!;
    const editLabel = editBtn.getAttribute('aria-label')!;
    const deleteLabel = deleteBtn.getAttribute('aria-label')!;

    expect(editLabel.startsWith('Edit note')).toBe(true);
    expect(deleteLabel.startsWith('Delete')).toBe(true);
    // "Edit note for “" (15) + <=60-char excerpt + "”" (1) <= 76 chars (down from >515 chars)
    expect(editLabel.length).toBeLessThanOrEqual(76);
    expect(deleteLabel.length).toBeLessThanOrEqual(79);
    expect(editLabel).toContain('…');
    expect(deleteLabel).toContain('…');

    // Verify uncapped Markdown export still includes all 120 annotations even when virtualized
    const copyMarkdownBtn = [...notesPanel.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    )!;
    copyMarkdownBtn.click();
    await settle();
    expect(writeTextMock).toHaveBeenCalledOnce();
    const exportedMarkdown = String(writeTextMock.mock.calls[0]?.[0] ?? '');
    expect(exportedMarkdown).toContain('Saved passage 50');
    expect(exportedMarkdown).toContain('Saved passage 120');
  });
});
