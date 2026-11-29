// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { parseAnnotations, serializeAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory, serializeLocations } from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';
import type { ReaderLocation, TocItem } from '../reader/session';
import { tocRowHeightFor } from '../reader/toc';

type RelocatedCallback = (
  location: ReaderLocation,
  origin: 'restore' | 'navigation' | 'link',
) => void;

const {
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  destroySessionMock,
  displayMock,
  tocMock,
  sessionConfig,
  updateHighlightsMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
  displayMock: vi.fn(),
  tocMock: vi.fn<() => TocItem[]>(() => []),
  sessionConfig: {
    spineHrefs: [] as string[] | null,
    onRelocated: null as RelocatedCallback | null,
  },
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
      open = (...args: Parameters<SessionModule.ReaderSession['open']>) => {
        sessionConfig.onRelocated = args[5] as RelocatedCallback;
        return openSessionMock(...args);
      };
      display = displayMock;
      tableOfContents = () => tocMock();
      spineHrefs: (() => string[]) | undefined =
        sessionConfig.spineHrefs === null ? undefined : () => sessionConfig.spineHrefs ?? [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = updateHighlightsMock;
      destroy = destroySessionMock;
    },
  };
});

import Reader from './Reader.svelte';

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

describe('Reader mount lifecycle and TOC accessibility', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.removeAttribute('style');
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
    tocMock.mockReturnValue([]);
    sessionConfig.spineHrefs = [];
    sessionConfig.onRelocated = null;
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    displayMock.mockResolvedValue(undefined);
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    document.documentElement.removeAttribute('style');
    target.remove();
  });

  async function openContentsDialog(): Promise<HTMLElement> {
    const revealBtn = target.querySelector<HTMLButtonElement>(
      '.reader-top-reveal[aria-label="Show reading controls"]',
    )!;
    revealBtn.click();
    await settle();

    const contentsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    )!;
    contentsBtn.click();
    await settle();

    const panel = target.querySelector<HTMLElement>('#reader-contents');
    expect(panel).not.toBeNull();
    return panel!;
  }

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

  it('scales virtualized TOC row height at 32px root font and --text-scaling and updates live', async () => {
    document.documentElement.style.fontSize = '32px';
    document.documentElement.style.setProperty('--text-scaling', '1.067');

    const chapterCount = 150;
    tocMock.mockReturnValue(
      Array.from({ length: chapterCount }, (_, index) => ({
        label: `Chapter ${index + 1}`,
        href: `Text/ch-${index + 1}.xhtml`,
        children: [],
      })),
    );
    sessionConfig.spineHrefs = Array.from(
      { length: chapterCount },
      (_, index) => `Text/ch-${index + 1}.xhtml`,
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:scaled-book',
        bookId: 'book-scaled',
        title: 'Scaled Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionConfig.onRelocated?.(
      {
        cfi: 'epubcfi(/6/80!/4/2)',
        xpath: '/body/DocFragment[40]/body/p[1]',
        href: 'Text/ch-40.xhtml',
        percentage: 0.25,
        spineIndex: 39,
        pageIndex: 0,
        pageCount: 2,
      },
      'restore',
    );
    await settle();

    const panel = await openContentsDialog();
    const expectedStride = tocRowHeightFor(32, 1.067);
    expect(expectedStride).toBe(103);

    const tree = panel.querySelector<HTMLElement>('[role="tree"]')!;
    expect(tree.style.height).toBe(`${chapterCount * expectedStride}px`);

    const activeButton = panel.querySelector<HTMLButtonElement>('[data-toc-index="39"]')!;
    const activeRowWrapper = activeButton.closest('li') as HTMLElement;
    expect(activeRowWrapper.style.height).toBe(`${expectedStride}px`);
    expect(activeRowWrapper.style.top).toBe(`${39 * expectedStride}px`);

    // Live root font change updates stride and scales scrollTop proportionally
    document.documentElement.style.fontSize = '16px';
    document.documentElement.style.setProperty('--text-scaling', '1');
    await settle();

    expect(tree.style.height).toBe(`${chapterCount * 48}px`);
    const updatedActiveWrapper = panel
      .querySelector<HTMLButtonElement>('[data-toc-index="39"]')!
      .closest('li') as HTMLElement;
    expect(updatedActiveWrapper.style.height).toBe('48px');
    expect(updatedActiveWrapper.style.top).toBe(`${39 * 48}px`);
  });

  it('preserves active scroll on Tab from Close button and wraps Shift+Tab and end-of-list Tab', async () => {
    document.documentElement.style.fontSize = '16px';
    document.documentElement.style.setProperty('--text-scaling', '1');

    const chapterCount = 150;
    tocMock.mockReturnValue(
      Array.from({ length: chapterCount }, (_, index) => ({
        label: `Chapter ${index + 1}`,
        href: `Text/ch-${index + 1}.xhtml`,
        children: [],
      })),
    );
    sessionConfig.spineHrefs = Array.from(
      { length: chapterCount },
      (_, index) => `Text/ch-${index + 1}.xhtml`,
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:focus-book',
        bookId: 'book-focus',
        title: 'Focus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionConfig.onRelocated?.(
      {
        cfi: 'epubcfi(/6/160!/4/2)',
        xpath: '/body/DocFragment[80]/body/p[1]',
        href: 'Text/ch-80.xhtml',
        percentage: 0.53,
        spineIndex: 79,
        pageIndex: 0,
        pageCount: 3,
      },
      'restore',
    );
    await settle();

    const panel = await openContentsDialog();
    const closeBtn = panel.querySelector<HTMLButtonElement>(
      '[aria-label="Close table of contents"]',
    )!;
    const scrollContainer = panel.querySelector<HTMLElement>('.overflow-auto')!;

    expect(document.activeElement).toBe(closeBtn);
    expect(panel.querySelector('[data-toc-index="0"]')).toBeNull();
    expect(panel.querySelector('[data-toc-index="149"]')).toBeNull();

    const initialScrollTop = scrollContainer.scrollTop;
    expect(initialScrollTop).toBeGreaterThan(3_000);

    // Forward Tab from Close moves to active row 79 without resetting scrollTop
    const tabFromClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    closeBtn.dispatchEvent(tabFromClose);
    expect(tabFromClose.defaultPrevented).toBe(true);
    await settle();

    expect(scrollContainer.scrollTop).toBe(initialScrollTop);
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="79"]'),
    );

    // Manual scroll away from active row routes forward Tab from Close to the top visible row
    scrollContainer.scrollTop = 20 * 48;
    scrollContainer.dispatchEvent(new Event('scroll'));
    await settle();
    closeBtn.focus();
    closeBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(scrollContainer.scrollTop).toBe(20 * 48);
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="20"]'),
    );

    // continueTocTabbing advances past the last rendered row of the current window without wrapping
    const renderedButtons = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('[data-toc-index]'),
    );
    const windowTailBtn = renderedButtons.at(-1)!;
    const windowTailIndex = Number(windowTailBtn.dataset.tocIndex);
    expect(windowTailIndex).toBeLessThan(149);
    windowTailBtn.focus();
    const tabAcrossWindow = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    windowTailBtn.dispatchEvent(tabAcrossWindow);
    expect(tabAcrossWindow.defaultPrevented).toBe(true);
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>(`[data-toc-index="${windowTailIndex + 1}"]`),
    );

    // Shift+Tab from row 0 returns focus to Close table of contents
    scrollContainer.scrollTop = 0;
    scrollContainer.dispatchEvent(new Event('scroll'));
    await settle();
    closeBtn.focus();
    closeBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    await settle();
    const firstBtn = panel.querySelector<HTMLButtonElement>('[data-toc-index="0"]')!;
    expect(document.activeElement).toBe(firstBtn);
    const shiftTabFromFirst = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    firstBtn.dispatchEvent(shiftTabFromFirst);
    expect(shiftTabFromFirst.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from Close scrolls to and focuses the final row (149)
    closeBtn.focus();
    const shiftTabFromClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    closeBtn.dispatchEvent(shiftTabFromClose);
    expect(shiftTabFromClose.defaultPrevented).toBe(true);
    await settle();

    const lastBtn = panel.querySelector<HTMLButtonElement>('[data-toc-index="149"]')!;
    expect(document.activeElement).toBe(lastBtn);

    // Forward Tab from the final row wraps back to Close
    const tabFromLast = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastBtn.dispatchEvent(tabFromLast);
    expect(tabFromLast.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);
  });

  it('exposes ARIA treeitem hierarchy, clamps deep indentation, and supports Arrow/Home/End keys', async () => {
    const deepLeaf: TocItem = {
      label: 'Level 6 Leaf',
      href: 'Text/leaf-6.xhtml',
      children: [],
    };
    let nested: TocItem = deepLeaf;
    for (let depth = 5; depth >= 1; depth -= 1) {
      nested = {
        label: `Level ${depth}`,
        href: `Text/level-${depth}.xhtml`,
        children: [nested],
      };
    }

    const items: TocItem[] = [
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml',
        children: [nested, { label: 'Sibling Chapter', href: 'Text/sibling.xhtml', children: [] }],
      },
      ...Array.from({ length: 110 }, (_, idx) => ({
        label: `Chapter ${idx + 2}`,
        href: `Text/ch-${idx + 2}.xhtml`,
        children: [],
      })),
    ];
    tocMock.mockReturnValue(items);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:tree-book',
        bookId: 'book-tree',
        title: 'Tree Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    sessionConfig.onRelocated?.(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'Text/part-1.xhtml',
        percentage: 0.01,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 1,
      },
      'restore',
    );
    await settle();

    const panel = await openContentsDialog();
    const tree = panel.querySelector<HTMLElement>('[role="tree"]');
    expect(tree).not.toBeNull();
    expect(tree!.getAttribute('aria-labelledby')).toBe('reader-contents-title');

    const rootItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="0"]')!;
    expect(rootItem.getAttribute('role')).toBe('treeitem');
    expect(rootItem.getAttribute('aria-level')).toBe('1');
    expect(rootItem.getAttribute('aria-posinset')).toBe('1');
    expect(rootItem.getAttribute('aria-setsize')).toBe('111');
    expect(rootItem.getAttribute('aria-selected')).toBe('true');
    expect(rootItem.hasAttribute('aria-expanded')).toBe(false);
    expect(rootItem.parentElement?.getAttribute('role')).toBe('none');
    expect(rootItem.closest('li')?.getAttribute('role')).toBe('none');
    expect((rootItem.parentElement as HTMLElement).style.marginLeft).toBe('');

    const deepItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="6"]')!;
    expect(deepItem.getAttribute('aria-level')).toBe('7');
    expect(deepItem.getAttribute('aria-posinset')).toBe('1');
    expect(deepItem.getAttribute('aria-setsize')).toBe('1');
    expect(deepItem.getAttribute('aria-selected')).toBe('false');
    expect((deepItem.parentElement as HTMLElement).style.marginLeft).toBe('min(4rem, 30%)');

    const siblingItem = panel.querySelector<HTMLButtonElement>('[data-toc-index="7"]')!;
    expect(siblingItem.getAttribute('aria-level')).toBe('2');
    expect(siblingItem.getAttribute('aria-posinset')).toBe('2');
    expect(siblingItem.getAttribute('aria-setsize')).toBe('2');

    // Keyboard navigation: ArrowDown, End, ArrowUp, Home
    rootItem.focus();
    rootItem.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="1"]'),
    );

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    await settle();
    const totalRows = 118;
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>(`[data-toc-index="${totalRows - 1}"]`),
    );

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>(`[data-toc-index="${totalRows - 2}"]`),
    );

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="0"]'),
    );
  });

  it('falls back to Section N for blank labels across nested and virtualized TOCs including partial mocks', async () => {
    // 1. Nested TOC with spineHrefs and missing-spine fallback
    sessionConfig.spineHrefs = ['Text/cover.xhtml', 'Text/frontmatter.xhtml', 'Text/ch-1.xhtml'];
    tocMock.mockReturnValue([
      {
        label: '   ',
        href: 'Text/frontmatter.xhtml',
        children: [{ label: '', href: 'Text/unlisted.xhtml', children: [] }],
      },
      { label: 'Chapter 1', href: 'Text/ch-1.xhtml', children: [] },
    ]);

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:nested-blank',
        bookId: 'book-nested-blank',
        title: 'Nested Blank Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    let panel = await openContentsDialog();
    const nestedButtons = Array.from(panel.querySelectorAll('.overflow-auto button')).map((btn) =>
      btn.textContent?.trim(),
    );
    expect(nestedButtons).toEqual(['Section 2', 'Section 2', 'Chapter 1']);

    await unmount(mounted);
    mounted = null;

    // 2. Virtualized TOC with partial session mock (spineHrefs undefined)
    sessionConfig.spineHrefs = null;
    tocMock.mockReturnValue(
      Array.from({ length: 110 }, (_, idx) => ({
        label: idx === 0 || idx === 2 ? '   ' : `Chapter ${idx + 1}`,
        href: `Text/ch-${idx + 1}.xhtml`,
        children: [],
      })),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:virtual-blank',
        bookId: 'book-virtual-blank',
        title: 'Virtual Blank Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    panel = await openContentsDialog();
    expect(panel.querySelector('[data-toc-index="0"]')?.textContent?.trim()).toBe('Section 1');
    expect(panel.querySelector('[data-toc-index="1"]')?.textContent?.trim()).toBe('Chapter 2');
    expect(panel.querySelector('[data-toc-index="2"]')?.textContent?.trim()).toBe('Section 3');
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
