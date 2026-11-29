// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory, serializeLocations } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  TocItem,
} from '../reader/session';
import type { ReaderSearchResult } from '../reader/search';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  displayMock,
  displayCfiMock,
  nextMock,
  previousMock,
  searchMock,
  tocMock,
  updateHighlightsMock,
  sessionHandlers,
} = vi.hoisted(() => {
  type LocationHandler = (
    location: ReaderLocation,
    origin: ReaderLocationOrigin,
    returnTarget?: ReaderLinkReturnTarget,
  ) => void;
  const state = {
    onLocation: null as LocationHandler | null,
  };
  return {
    getPreferencesMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    openSessionMock: vi.fn(),
    destroySessionMock: vi.fn(),
    displayMock: vi.fn<(_href: string) => Promise<void>>(() => Promise.resolve()),
    displayCfiMock: vi.fn<(_cfi: string) => Promise<boolean>>(() => Promise.resolve(true)),
    nextMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    previousMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    searchMock: vi.fn<(_query: string) => Promise<ReaderSearchResult[]>>(() => Promise.resolve([])),
    tocMock: vi.fn<() => TocItem[]>(() => []),
    updateHighlightsMock: vi.fn(),
    sessionHandlers: state,
  };
});

vi.mock('../database/database', () => ({
  getPreferences: getPreferencesMock,
  setPreferences: setPreferencesMock,
}));

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = vi.fn(async (...args: unknown[]) => {
        sessionHandlers.onLocation = (args[5] as typeof sessionHandlers.onLocation) ?? null;
        return openSessionMock(...args);
      });
      display = displayMock;
      displayCfi = displayCfiMock;
      next = nextMock;
      previous = previousMock;
      search = searchMock;
      applyAppearance = vi.fn();
      tableOfContents = tocMock;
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
      ((location: ReaderLocation, origin: ReaderLocationOrigin) => void) | undefined;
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
      'jump',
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

function makeReaderLocation(overrides: Partial<ReaderLocation> = {}): ReaderLocation {
  const cfi = overrides.cfi ?? 'epubcfi(/6/2!/4/2/1:0)';
  return {
    cfi,
    endCfi: overrides.endCfi ?? cfi,
    xpath: overrides.xpath ?? '/body/div/p[1]',
    href: overrides.href ?? 'chapter-1.xhtml',
    percentage: overrides.percentage ?? 0.1,
    pageIndex: overrides.pageIndex ?? 0,
    pageCount: overrides.pageCount ?? 10,
    spineIndex: overrides.spineIndex ?? 0,
  };
}

function latestSavedJson<T>(key: string): T | null {
  for (let index = setPreferencesMock.mock.calls.length - 1; index >= 0; index -= 1) {
    const batch = setPreferencesMock.mock.calls[index]?.[0] as Map<string, string> | undefined;
    const raw = batch?.get(key);
    if (raw !== undefined) {
      return JSON.parse(raw) as T;
    }
  }
  return null;
}

describe('Reader viewport bookmarks and jump history', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionHandlers.onLocation = null;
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
    displayMock.mockImplementation(async () => undefined);
    displayCfiMock.mockImplementation(async () => true);
    nextMock.mockImplementation(async () => undefined);
    previousMock.mockImplementation(async () => undefined);
    searchMock.mockImplementation(async () => []);
    tocMock.mockImplementation(() => []);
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

  it('toggles current page bookmark in one fullscreen tap and reflects active state on toolbar Marks button', async () => {
    const backState: { handler: (() => boolean) | null } = { handler: null };
    const onBack = vi.fn();
    openSessionMock.mockImplementationOnce(async () => {
      sessionHandlers.onLocation?.(
        makeReaderLocation({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          endCfi: 'epubcfi(/6/4!/4/6/1:20)',
          href: 'chapter-2.xhtml',
          percentage: 0.25,
          spineIndex: 1,
        }),
        'restore',
      );
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:bookmark-book',
        bookId: 'book-bm',
        title: 'Bookmark Book',
        onBack,
        onRelocated: vi.fn(),
        registerBackHandler: (handler) => {
          backState.handler = handler;
          return () => {
            backState.handler = null;
          };
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });
    flushSync();

    const cornerButton = target.querySelector<HTMLButtonElement>('.reader-bookmark-corner');
    expect(cornerButton).not.toBeNull();
    expect(cornerButton?.disabled).toBe(false);
    expect(cornerButton?.getAttribute('aria-pressed')).toBe('false');
    expect(cornerButton?.getAttribute('data-bookmarked')).toBeNull();
    expect(target.querySelector('.reader-overlay')).toBeNull();

    cornerButton?.focus();
    cornerButton?.click();
    flushSync();

    expect(cornerButton?.getAttribute('aria-pressed')).toBe('true');
    expect(cornerButton?.getAttribute('data-bookmarked')).toBe('true');
    expect(target.querySelector('.reader-overlay')).toBeNull();
    expect(document.activeElement).toBe(cornerButton);

    await vi.waitFor(() => {
      expect(latestSavedJson<unknown[]>('readerBookmarks:book-bm')).toHaveLength(1);
    });

    const showControlsBtn = target.querySelector<HTMLButtonElement>('.reader-top-reveal');
    showControlsBtn?.click();
    flushSync();

    const toolbarActions = target.querySelectorAll('.reader-toolbar-actions > button');
    expect(toolbarActions).toHaveLength(7);

    const marksButton = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-bookmarks"]',
    );
    expect(marksButton).not.toBeNull();
    expect(marksButton?.classList.contains('active-mode')).toBe(true);
    expect(marksButton?.getAttribute('data-bookmarked')).toBe('true');
    expect(marksButton?.getAttribute('aria-label')).toBe(
      'Marks, page bookmarked, bookmarks and history',
    );

    marksButton?.click();
    flushSync();
    expect(target.querySelector('#reader-bookmarks')).not.toBeNull();
    expect(marksButton?.getAttribute('aria-expanded')).toBe('true');

    // Android Back closes #reader-bookmarks first while keeping controls open
    expect(backState.handler?.()).toBe(true);
    flushSync();
    expect(marksButton?.getAttribute('aria-expanded')).toBe('false');
    await vi.waitFor(() => {
      expect(target.querySelector('#reader-bookmarks')).toBeNull();
    });
    expect(onBack).not.toHaveBeenCalled();

    cornerButton?.click();
    flushSync();
    expect(cornerButton?.getAttribute('aria-pressed')).toBe('false');
    expect(marksButton?.classList.contains('active-mode')).toBe(false);
    expect(marksButton?.getAttribute('data-bookmarked')).toBeNull();

    // Android Back hides controls next, then exits reader
    expect(backState.handler?.()).toBe(true);
    flushSync();
    expect(onBack).not.toHaveBeenCalled();
    expect(backState.handler?.()).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('keeps bookmark indicator active across reflowed CFI ranges and removes all visible bookmarks in one tap', async () => {
    getPreferencesMock.mockResolvedValueOnce(
      new Map([
        [
          'readerBookmarks:book-reflow',
          JSON.stringify([
            {
              id: 'epubcfi(/6/4!/4/4/1:10)',
              cfi: 'epubcfi(/6/4!/4/4/1:10)',
              href: 'chapter-2.xhtml',
              percentage: 0.22,
              label: 'First saved line',
              savedAt: '2026-04-01T10:00:00.000Z',
            },
            {
              id: 'epubcfi(/6/4!/4/8/1:5)',
              cfi: 'epubcfi(/6/4!/4/8/1:5)',
              href: 'chapter-2.xhtml',
              percentage: 0.24,
              label: 'Second saved line',
              savedAt: '2026-04-01T10:01:00.000Z',
            },
            {
              id: 'epubcfi(/6/6!/4/2/1:0)',
              cfi: 'epubcfi(/6/6!/4/2/1:0)',
              href: 'chapter-3.xhtml',
              percentage: 0.55,
              label: 'Later chapter',
              savedAt: '2026-04-01T10:02:00.000Z',
            },
          ]),
        ],
      ]),
    );
    openSessionMock.mockImplementationOnce(async () => {
      sessionHandlers.onLocation?.(
        makeReaderLocation({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          endCfi: 'epubcfi(/6/4!/4/10/1:30)',
          href: 'chapter-2.xhtml',
          percentage: 0.21,
          spineIndex: 1,
        }),
        'restore',
      );
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:reflow-book',
        bookId: 'book-reflow',
        title: 'Reflow Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });
    flushSync();

    const cornerButton = target.querySelector<HTMLButtonElement>('.reader-bookmark-corner');
    expect(cornerButton?.getAttribute('aria-pressed')).toBe('true');

    cornerButton?.click();
    flushSync();

    expect(cornerButton?.getAttribute('aria-pressed')).toBe('false');
    await vi.waitFor(() => {
      const saved = latestSavedJson<Array<{ cfi: string }>>('readerBookmarks:book-reflow');
      expect(saved).toEqual([
        expect.objectContaining({
          cfi: 'epubcfi(/6/6!/4/2/1:0)',
        }),
      ]);
    });
  });

  it('records departure and destination for discontinuous jumps while ignoring sequential page turns', async () => {
    tocMock.mockReturnValue([
      { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
      { label: 'Chapter 2', href: 'chapter-2.xhtml', children: [] },
    ]);
    getPreferencesMock.mockResolvedValueOnce(
      new Map([
        [
          'readerBookmarks:book-jumps',
          JSON.stringify([
            {
              id: 'epubcfi(/6/8!/4/2/1:0)',
              cfi: 'epubcfi(/6/8!/4/2/1:0)',
              href: 'chapter-4.xhtml',
              percentage: 0.6,
              label: 'Saved Bookmark Ch4',
              savedAt: '2026-04-01T10:00:00.000Z',
            },
          ]),
        ],
        [
          'readerAnnotations:book-jumps',
          JSON.stringify([
            {
              id: 'ann-1',
              cfi: 'epubcfi(/6/10!/4/2/1:0)',
              excerpt: 'Highlighted excerpt in chapter five',
              note: 'Important note',
              createdAt: '2026-04-01T10:05:00.000Z',
            },
          ]),
        ],
      ]),
    );
    openSessionMock.mockImplementationOnce(async () => {
      sessionHandlers.onLocation?.(
        makeReaderLocation({
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          endCfi: 'epubcfi(/6/2!/4/4/1:15)',
          href: 'chapter-1.xhtml',
          percentage: 0.05,
          spineIndex: 0,
        }),
        'restore',
      );
    });

    displayMock.mockImplementation(async (href: string) => {
      if (href === 'chapter-2.xhtml') {
        sessionHandlers.onLocation?.(
          makeReaderLocation({
            cfi: 'epubcfi(/6/4!/4/2/1:0)',
            endCfi: 'epubcfi(/6/4!/4/4/1:20)',
            href: 'chapter-2.xhtml',
            percentage: 0.25,
            spineIndex: 1,
          }),
          'jump',
        );
      }
    });
    displayCfiMock.mockImplementation(async (cfi: string) => {
      if (cfi === 'epubcfi(/6/6!/4/2/1:0)') {
        sessionHandlers.onLocation?.(
          makeReaderLocation({
            cfi,
            endCfi: 'epubcfi(/6/6!/4/4/1:20)',
            href: 'chapter-3.xhtml',
            percentage: 0.45,
            spineIndex: 2,
          }),
          'jump',
        );
      } else if (cfi === 'epubcfi(/6/8!/4/2/1:0)') {
        sessionHandlers.onLocation?.(
          makeReaderLocation({
            cfi,
            endCfi: 'epubcfi(/6/8!/4/4/1:20)',
            href: 'chapter-4.xhtml',
            percentage: 0.6,
            spineIndex: 3,
          }),
          'jump',
        );
      } else if (cfi === 'epubcfi(/6/10!/4/2/1:0)') {
        sessionHandlers.onLocation?.(
          makeReaderLocation({
            cfi,
            endCfi: 'epubcfi(/6/10!/4/4/1:20)',
            href: 'chapter-5.xhtml',
            percentage: 0.75,
            spineIndex: 4,
          }),
          'jump',
        );
      }
      return true;
    });
    searchMock.mockResolvedValue([
      {
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        href: 'chapter-3.xhtml',
        spineIndex: 2,
        excerpt: 'Search match in chapter three',
      },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:jump-book',
        bookId: 'book-jumps',
        title: 'Jump Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });
    flushSync();
    await tick();

    // 1. Open controls and jump via Contents (TOC): records restored chapter-1 departure + chapter-2 destination
    target.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')?.click();
    flushSync();
    await tick();

    const tocButtons = [
      ...target.querySelectorAll<HTMLButtonElement>('#reader-contents li button'),
    ];
    const ch2Button = tocButtons.find((btn) => btn.textContent?.includes('Chapter 2'));
    expect(ch2Button).toBeDefined();
    ch2Button?.click();
    flushSync();

    await vi.waitFor(() => {
      const history = latestSavedJson<Array<{ cfi: string }>>('readerHistory:book-jumps');
      expect(history?.map((entry) => entry.cfi)).toEqual([
        'epubcfi(/6/4!/4/2/1:0)',
        'epubcfi(/6/2!/4/2/1:0)',
      ]);
    });

    // 2. Jump via Search: records chapter-2 departure + chapter-3 destination
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')?.click();
    flushSync();
    const searchInput = target.querySelector<HTMLInputElement>('#reader-search-query');
    expect(searchInput).not.toBeNull();
    if (searchInput) {
      searchInput.value = 'three';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    target.querySelector<HTMLFormElement>('#reader-search form')?.requestSubmit();
    await vi.waitFor(() => {
      expect(target.querySelectorAll('#reader-search ol button')).toHaveLength(1);
    });
    target.querySelector<HTMLButtonElement>('#reader-search ol button')?.click();
    await vi.waitFor(() => {
      const history = latestSavedJson<Array<{ cfi: string }>>('readerHistory:book-jumps');
      expect(history?.map((entry) => entry.cfi)).toEqual([
        'epubcfi(/6/6!/4/2/1:0)',
        'epubcfi(/6/4!/4/2/1:0)',
        'epubcfi(/6/2!/4/2/1:0)',
      ]);
    });

    // 3. Jump via Bookmarks: records chapter-3 departure + chapter-4 destination
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-location"]')?.click();
    await vi.waitFor(() => {
      const history = latestSavedJson<Array<{ cfi: string }>>('readerHistory:book-jumps');
      expect(history?.map((entry) => entry.cfi)).toEqual([
        'epubcfi(/6/8!/4/2/1:0)',
        'epubcfi(/6/6!/4/2/1:0)',
        'epubcfi(/6/4!/4/2/1:0)',
        'epubcfi(/6/2!/4/2/1:0)',
      ]);
    });

    // 4. Jump via Notes (saved annotation): records chapter-4 departure + chapter-5 destination
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('#reader-annotations article > button')?.click();
    await vi.waitFor(() => {
      const history = latestSavedJson<Array<{ cfi: string }>>('readerHistory:book-jumps');
      expect(history?.map((entry) => entry.cfi)).toEqual([
        'epubcfi(/6/10!/4/2/1:0)',
        'epubcfi(/6/8!/4/2/1:0)',
        'epubcfi(/6/6!/4/2/1:0)',
        'epubcfi(/6/4!/4/2/1:0)',
        'epubcfi(/6/2!/4/2/1:0)',
      ]);
    });

    // 5. Jump via internal EPUB link: keeps Return to link button AND records departure + destination
    sessionHandlers.onLocation?.(
      makeReaderLocation({
        cfi: 'epubcfi(/6/12!/4/2/1:0)',
        endCfi: 'epubcfi(/6/12!/4/4/1:10)',
        href: 'footnotes.xhtml',
        percentage: 0.92,
        spineIndex: 5,
      }),
      'link',
      {
        cfi: 'epubcfi(/6/10!/4/2/1:0)',
        href: 'chapter-5.xhtml',
      },
    );
    flushSync();

    expect(
      target.querySelector('[aria-label="Return to the location before this link"]'),
    ).not.toBeNull();

    await vi.waitFor(() => {
      const history = latestSavedJson<Array<{ cfi: string }>>('readerHistory:book-jumps');
      expect(history?.map((entry) => entry.cfi)).toEqual([
        'epubcfi(/6/12!/4/2/1:0)',
        'epubcfi(/6/10!/4/2/1:0)',
        'epubcfi(/6/8!/4/2/1:0)',
        'epubcfi(/6/6!/4/2/1:0)',
        'epubcfi(/6/4!/4/2/1:0)',
        'epubcfi(/6/2!/4/2/1:0)',
      ]);
    });

    const historyWriteCountBeforeTurns = setPreferencesMock.mock.calls.filter(([batch]) =>
      (batch as Map<string, string>).has('readerHistory:book-jumps'),
    ).length;

    // 6. 20 sequential page turns add zero entries to locationHistory and retain all jump entries
    for (let turnIndex = 1; turnIndex <= 20; turnIndex += 1) {
      sessionHandlers.onLocation?.(
        makeReaderLocation({
          cfi: `epubcfi(/6/2!/4/${turnIndex * 2 + 2}/1:0)`,
          endCfi: `epubcfi(/6/2!/4/${turnIndex * 2 + 4}/1:10)`,
          href: 'chapter-1.xhtml',
          percentage: Math.min(0.99, 0.1 + turnIndex * 0.02),
          pageIndex: turnIndex,
          spineIndex: 0,
        }),
        'navigation',
      );
    }
    flushSync();

    const historyWriteCountAfterTurns = setPreferencesMock.mock.calls.filter(([batch]) =>
      (batch as Map<string, string>).has('readerHistory:book-jumps'),
    ).length;
    expect(historyWriteCountAfterTurns).toBe(historyWriteCountBeforeTurns);

    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')?.click();
    flushSync();
    const recentItems = target.querySelectorAll(
      '[aria-labelledby="reader-history-list-title"] ul li button',
    );
    expect(recentItems).toHaveLength(6);
  });
});
