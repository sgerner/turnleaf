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
import { TOC_FALLBACK_VIEWPORT_HEIGHT_PX, TOC_ROW_HEIGHT_PX } from '../reader/toc';

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  displaySessionMock,
  tocSessionMock,
  spineHrefsSessionMock,
  updateHighlightsMock,
  sessionHandlers,
} = vi.hoisted(() => {
  type LocationCallback = (
    location: ReaderLocation,
    origin: ReaderLocationOrigin,
    returnTarget?: ReaderLinkReturnTarget,
  ) => void;
  type TapCallback = (zone: 'previous' | 'center' | 'next') => void;
  const sessionHandlers = {
    onLocation: null as LocationCallback | null,
    onTap: null as TapCallback | null,
  };
  return {
    getPreferencesMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    openSessionMock: vi.fn(),
    destroySessionMock: vi.fn(),
    displaySessionMock: vi.fn<(href: string) => Promise<void>>(() => Promise.resolve()),
    tocSessionMock: vi.fn<() => TocItem[]>(() => []),
    spineHrefsSessionMock: vi.fn<() => string[]>(() => []),
    updateHighlightsMock: vi.fn(),
    sessionHandlers,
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
      open = vi.fn(async (...args: Parameters<SessionModule.ReaderSession['open']>) => {
        sessionHandlers.onLocation = args[5];
        sessionHandlers.onTap = args[6];
        return openSessionMock(...args);
      });
      display = displaySessionMock;
      spineHrefs = spineHrefsSessionMock;
      tableOfContents = tocSessionMock;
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
    getPreferencesMock.mockReset().mockResolvedValue(new Map());
    setPreferencesMock.mockReset().mockResolvedValue(undefined);
    openSessionMock.mockReset().mockResolvedValue(undefined);
    destroySessionMock.mockReset();
    displaySessionMock.mockReset().mockResolvedValue(undefined);
    tocSessionMock.mockReset().mockReturnValue([]);
    spineHrefsSessionMock.mockReset().mockReturnValue([]);
    updateHighlightsMock.mockReset();
    sessionHandlers.onLocation = null;
    sessionHandlers.onTap = null;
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

  it('focuses and centers one active TOC chapter, falls back on front matter, and retains tapped single-page fragments until location.cfi changes', async () => {
    async function settleUi(): Promise<void> {
      for (let idx = 0; idx < 10; idx += 1) {
        await Promise.resolve();
      }
      await tick();
      flushSync();
    }

    spineHrefsSessionMock.mockReturnValue([
      'Text/cover.xhtml',
      'Text/part-1.xhtml',
      'Text/part-1_split_001.xhtml',
      'Text/epilogue.xhtml',
    ]);
    tocSessionMock.mockReturnValue([
      ...Array.from({ length: 12 }, (_, index) => ({
        label: `Prelude ${index + 1}`,
        href: `Text/prelude-${index + 1}.xhtml`,
        children: [],
      })),
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml#part-1',
        children: [
          {
            label: 'Chapter 1',
            href: 'Text/part-1.xhtml#ch-1',
            children: [
              {
                label: 'Scene 1.2',
                href: 'Text/part-1.xhtml#scene-2',
                children: [],
              },
            ],
          },
        ],
      },
      { label: 'Epilogue', href: 'Text/epilogue.xhtml', children: [] },
      { label: 'Epilogue (Duplicate)', href: 'Text/epilogue.xhtml', children: [] },
      ...Array.from({ length: 4 }, (_, index) => ({
        label: `Appendix ${index + 1}`,
        href: `Text/appendix-${index + 1}.xhtml`,
        children: [],
      })),
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:toc-book',
        bookId: 'book-toc',
        title: 'Omnibus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settleUi();

    const openContents = async () => {
      const revealBtn = target.querySelector<HTMLButtonElement>(
        '.reader-top-reveal[aria-label="Show reading controls"]',
      );
      revealBtn?.click();
      await settleUi();
      const contentsBtn = target.querySelector<HTMLButtonElement>(
        '[aria-controls="reader-contents"]',
      );
      expect(contentsBtn).not.toBeNull();
      contentsBtn!.click();
      await settleUi();
    };

    // 1. Front matter before first TOC chapter highlights zero rows and focuses Close
    sessionHandlers.onLocation?.(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'Text/cover.xhtml',
        percentage: 0.02,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 1,
      },
      'restore',
    );
    await settleUi();
    await openContents();

    expect(target.querySelectorAll('#reader-contents [aria-current="location"]')).toHaveLength(0);
    const closeBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close table of contents"]',
    );
    expect(document.activeElement).toBe(closeBtn);
    closeBtn!.click();
    await settleUi();

    // 2. Multi-anchor chapter centers scrollTop and focuses the single active anchor row
    sessionHandlers.onLocation?.(
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '/body/DocFragment[2]/body/h1[1]',
        href: 'Text/part-1.xhtml',
        percentage: 0.3,
        spineIndex: 1,
        pageIndex: 0,
        pageCount: 1,
        passedAnchors: ['part-1', 'ch-1'],
      },
      'navigation',
    );
    await settleUi();
    await openContents();

    const activeButtons = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(activeButtons).toHaveLength(1);
    expect(activeButtons[0]!.textContent?.trim()).toBe('Chapter 1');
    expect(document.activeElement).toBe(activeButtons[0]);

    const scrollContainer = target.querySelector<HTMLElement>('#reader-contents .overflow-auto')!;
    const expectedCenterOffset = Math.floor(
      (TOC_FALLBACK_VIEWPORT_HEIGHT_PX - TOC_ROW_HEIGHT_PX) / 2,
    );
    expect(scrollContainer.scrollTop).toBe(13 * TOC_ROW_HEIGHT_PX - expectedCenterOffset);

    // 3. Tapping Scene 1.2 on a single-page multi-anchor chapter retains it until location.cfi changes
    const sceneBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
    ).find((btn) => btn.textContent?.trim() === 'Scene 1.2')!;
    displaySessionMock.mockImplementationOnce(async () => {
      // Single-page file reports the same page start.cfi where passedAnchors only has 'part-1'
      sessionHandlers.onLocation?.(
        {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          xpath: '/body/DocFragment[2]/body/h1[1]',
          href: 'Text/part-1.xhtml',
          percentage: 0.3,
          spineIndex: 1,
          pageIndex: 0,
          pageCount: 1,
          passedAnchors: ['part-1'],
        },
        'navigation',
      );
    });
    sceneBtn.click();
    await settleUi();
    expect(displaySessionMock).toHaveBeenCalledWith('Text/part-1.xhtml#scene-2');
    expect(target.querySelector('#reader-contents')).toBeNull();

    await openContents();
    const retainedActive = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(retainedActive).toHaveLength(1);
    expect(retainedActive[0]!.textContent?.trim()).toBe('Scene 1.2');
    expect(document.activeElement).toBe(retainedActive[0]);
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settleUi();

    // 4. Advancing to split continuation section clears retained fragment and resolves backward to Scene 1.2;
    //    advancing to duplicate bare section highlights at most one row
    sessionHandlers.onLocation?.(
      {
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        xpath: '/body/DocFragment[3]/body/p[1]',
        href: 'Text/part-1_split_001.xhtml',
        percentage: 0.55,
        spineIndex: 2,
        pageIndex: 0,
        pageCount: 2,
      },
      'navigation',
    );
    await settleUi();
    await openContents();
    expect(
      target.querySelector('#reader-contents [aria-current="location"]')?.textContent?.trim(),
    ).toBe('Scene 1.2');
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settleUi();

    sessionHandlers.onLocation?.(
      {
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        xpath: '/body/DocFragment[4]/body/p[1]',
        href: 'Text/epilogue.xhtml',
        percentage: 0.9,
        spineIndex: 3,
        pageIndex: 0,
        pageCount: 1,
      },
      'navigation',
    );
    await settleUi();
    await openContents();
    const epilogueActive = target.querySelectorAll<HTMLButtonElement>(
      '#reader-contents [aria-current="location"]',
    );
    expect(epilogueActive).toHaveLength(1);
    expect(epilogueActive[0]!.textContent?.trim()).toBe('Epilogue');
    expect(document.activeElement).toBe(epilogueActive[0]);
  });

  it('focuses the active virtualized TOC row on open, preserves scrollTop on Tab, and surfaces display errors', async () => {
    async function settleUi(): Promise<void> {
      for (let idx = 0; idx < 10; idx += 1) {
        await Promise.resolve();
      }
      await tick();
      flushSync();
    }

    const totalChapters = 180;
    spineHrefsSessionMock.mockReturnValue(
      Array.from({ length: totalChapters }, (_, idx) => `Text/ch-${idx + 1}.xhtml`),
    );
    tocSessionMock.mockReturnValue(
      Array.from({ length: totalChapters }, (_, idx) => ({
        label: `Chapter ${idx + 1}`,
        href: `Text/ch-${idx + 1}.xhtml#start`,
        children: [],
      })),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:virtual-toc-book',
        bookId: 'book-virtual-toc',
        title: 'Long Serial',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settleUi();

    sessionHandlers.onLocation?.(
      {
        cfi: 'epubcfi(/6/242!/4/2/1:0)',
        xpath: '/body/DocFragment[121]/body/p[1]',
        href: 'Text/ch-121.xhtml',
        percentage: 0.67,
        spineIndex: 120,
        pageIndex: 0,
        pageCount: 4,
        passedAnchors: ['start'],
      },
      'navigation',
    );
    await settleUi();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settleUi();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await settleUi();

    const scrollContainer = target.querySelector<HTMLElement>('#reader-contents .overflow-auto')!;
    const activeRowBtn = target.querySelector<HTMLButtonElement>(
      '#reader-contents [data-toc-index="120"]',
    );
    expect(activeRowBtn).not.toBeNull();
    expect(activeRowBtn!.getAttribute('aria-current')).toBe('location');
    expect(document.activeElement).toBe(activeRowBtn);

    const initialScrollTop = scrollContainer.scrollTop;
    expect(initialScrollTop).toBeGreaterThan(100 * TOC_ROW_HEIGHT_PX);

    // Pressing Tab from focused row 120 advances to row 121 without snapping scrollTop back to row 0
    const tabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    activeRowBtn!.dispatchEvent(tabEvent);
    const nextRowBtn = target.querySelector<HTMLButtonElement>(
      '#reader-contents [data-toc-index="121"]',
    );
    expect(nextRowBtn).not.toBeNull();
    nextRowBtn!.focus();
    nextRowBtn!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await settleUi();

    expect(document.activeElement).toBe(nextRowBtn);
    expect(scrollContainer.scrollTop).toBe(initialScrollTop);

    // Clicking a missing section surfaces the error via openReaderError and restores focus on Dismiss
    displaySessionMock.mockRejectedValueOnce(new Error('No Section Found'));
    nextRowBtn!.click();
    await settleUi();

    const errorDialog = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(errorDialog).not.toBeNull();
    expect(errorDialog!.textContent).toContain('No Section Found');
    expect(target.querySelector('#reader-contents')).not.toBeNull();

    const dismissBtn = Array.from(errorDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    );
    expect(dismissBtn).toBeDefined();
    expect(document.activeElement).toBe(dismissBtn);

    dismissBtn!.click();
    await settleUi();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('#reader-contents')).not.toBeNull();
    expect(document.activeElement).toBe(nextRowBtn);
  });
});
