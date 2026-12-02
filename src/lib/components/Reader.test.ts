// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ANNOTATIONS,
  parseAnnotations,
  serializeAnnotations,
  type StoredAnnotation,
} from '../reader/annotations';
import type * as DatabaseModule from '../database/database';
import { defaultAppearance, serializeAppearance } from '../reader/appearance';
import {
  MAX_BOOKMARKS,
  parseBookmarks,
  parseLocationHistory,
  serializeLocations,
  type StoredReaderLocation,
} from '../reader/bookmarks';
import { readerPreferenceKeys } from '../reader/preferences';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
  TocItem,
} from '../reader/session';
import { tocRowHeightFor } from '../reader/toc';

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
  sessionInstances,
  getPreferencesMock,
  setPreferencesMock,
  openSessionMock,
  applyAppearanceMock,
  destroySessionMock,
  nextSessionMock,
  previousSessionMock,
  readingDirectionMock,
  displayMock,
  tocMock,
  sessionConfig,
  updateHighlightsMock,
  sessionState,
  visiblePassagesMock,
  getHandlers,
  resetHandlers,
} = vi.hoisted(() => {
  let latestHandlers: OpenHandlers | null = null;
  const openSessionMock = vi.fn();
  const applyAppearanceMock = vi.fn();
  const nextSessionMock = vi.fn(() => Promise.resolve());
  const previousSessionMock = vi.fn(() => Promise.resolve());
  const readingDirectionMock = vi.fn<() => 'ltr' | 'rtl'>(() => 'ltr');
  const displayMock = vi.fn(() => Promise.resolve());
  const tocMock = vi.fn<() => TocItem[]>(() => [
    { label: 'Chapter 1', href: 'ch1.xhtml', children: [] },
  ]);
  const visiblePassagesMock = vi.fn<() => ReaderSelection[]>(() => []);
  const destroySessionMock = vi.fn();
  const updateHighlightsMock = vi.fn();
  const sessionInstances: InstanceType<typeof MockReaderSession>[] = [];
  const sessionConfig = {
    spineHrefs: [] as string[] | null,
    onRelocated: null as OpenHandlers['onRelocated'] | null,
  };
  const sessionState = {
    callbacks: null as CapturedSessionCallbacks | null,
  };

  class MockReaderSession {
    onLocation: OpenHandlers['onRelocated'] | null = null;
    onTap: OpenHandlers['onZoneTap'] | null = null;
    onSelection: OpenHandlers['onSelection'] | null = null;
    onKeyboardNavigation: OpenHandlers['onKeydown'] | null = null;
    next = nextSessionMock;
    previous = previousSessionMock;
    readingDirection = readingDirectionMock;
    tableOfContents = () => tocMock();
    spineHrefs: (() => string[]) | undefined =
      sessionConfig.spineHrefs === null ? undefined : () => sessionConfig.spineHrefs ?? [];
    getVisiblePassages = () => visiblePassagesMock();
    clearTextSelection = vi.fn();
    updateHighlights = updateHighlightsMock;
    display = displayMock;
    displayCfi = vi.fn(() => Promise.resolve(true));
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve(true));
    applyAppearance = applyAppearanceMock;
    search = vi.fn(() => Promise.resolve([]));
    destroy = destroySessionMock;

    constructor(
      public readonly bookUrl = '',
      public readonly title?: string,
    ) {
      sessionInstances.push(this);
    }

    open = async (...args: Parameters<SessionModule.ReaderSession['open']>) => {
      const [container, , , , , onRelocated, onZoneTap, onSelection, onKeydown] = args;
      const frame = document.createElement('iframe');
      container.replaceChildren(frame);
      this.onLocation = onRelocated;
      this.onTap = onZoneTap;
      this.onSelection = onSelection ?? null;
      this.onKeyboardNavigation = onKeydown ?? null;
      latestHandlers = {
        onRelocated,
        onZoneTap,
        onSelection: onSelection ?? (() => {}),
        onKeydown: onKeydown ?? (() => {}),
      };
      sessionState.callbacks = {
        onLocation: onRelocated,
        onTap: onZoneTap,
        onSelection,
        onKeyboardNavigation: onKeydown,
      };
      sessionConfig.onRelocated = onRelocated;
      await openSessionMock(...args);
    };
  }

  return {
    MockReaderSession,
    sessionInstances,
    getPreferencesMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    openSessionMock,
    applyAppearanceMock,
    destroySessionMock,
    nextSessionMock,
    previousSessionMock,
    readingDirectionMock,
    displayMock,
    tocMock,
    sessionConfig,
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
import readerSource from './Reader.svelte?raw';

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
    sessionInstances.length = 0;
    document.documentElement.removeAttribute('style');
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
    tocMock.mockReturnValue([{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }]);
    sessionConfig.spineHrefs = [];
    sessionConfig.onRelocated = null;
    sessionState.callbacks = null;
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferencesMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);
    nextSessionMock.mockResolvedValue(undefined);
    previousSessionMock.mockResolvedValue(undefined);
    readingDirectionMock.mockReturnValue('ltr');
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
    );
    revealBtn?.click();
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

    // External Shift+Tab when blurred to document.body routes to the final virtualized row
    scrollContainer.scrollTop = 20 * 48;
    scrollContainer.dispatchEvent(new Event('scroll'));
    await settle();
    (document.activeElement as HTMLElement | null)?.blur();
    const externalShiftTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(externalShiftTab);
    expect(externalShiftTab.defaultPrevented).toBe(true);
    await settle();
    expect(document.activeElement).toBe(
      panel.querySelector<HTMLButtonElement>('[data-toc-index="149"]'),
    );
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

    const focusedRow = document.activeElement as HTMLButtonElement;
    focusedRow.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
    );
    focusedRow.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(panel.isConnected).toBe(false);
    expect(document.activeElement?.hasAttribute('data-toc-index')).toBe(false);

    const reopenedPanel = await openContentsDialog();
    expect(document.activeElement).toBe(reopenedPanel.querySelector('button'));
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

  it('forwards horizontal swipes on top and bottom reveal strips without opening chrome, preserves upward footer swipes, and guards open panels', async () => {
    let capturedOnTap: ((zone: 'previous' | 'center' | 'next') => void) | undefined;
    openSessionMock.mockImplementationOnce(
      async (
        _viewport: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _pct: number | null,
        _appearance: unknown,
        _onLocation: unknown,
        onTap: (zone: 'previous' | 'center' | 'next') => void,
      ) => {
        capturedOnTap = onTap;
      },
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:swipe-book',
        bookId: 'book-4',
        title: 'Swipe Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const dispatchPointer = (
      element: Element,
      type: string,
      props: { pointerId: number; pointerType: string; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientX: props.clientX,
        clientY: props.clientY,
      });
      Object.assign(event, { pointerId: props.pointerId, pointerType: props.pointerType });
      element.dispatchEvent(event);
    };

    // Horizontal touch swipe on .reader-top-reveal turns page and suppresses trailing click
    const topReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    expect(topReveal).not.toBeNull();
    dispatchPointer(topReveal, 'pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 240,
      clientY: 20,
    });
    dispatchPointer(topReveal, 'pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 180,
      clientY: 24,
    });
    dispatchPointer(topReveal, 'pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 180,
      clientY: 24,
    });
    topReveal.click();
    flushSync();

    expect(nextSessionMock).toHaveBeenCalledOnce();
    expect(target.querySelector('[data-controls]')).toBeNull();

    // Horizontal touch swipe on .reader-bottom-reveal turns page, and upward swipe reveals footer
    const bottomReveal = target.querySelector<HTMLElement>('.reader-bottom-reveal')!;
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 80,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 140,
      clientY: 818,
    });
    expect(previousSessionMock).toHaveBeenCalledOnce();

    expect(target.querySelector('footer.reader-bottom')).toBeNull();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 180,
      clientY: 830,
    });
    dispatchPointer(bottomReveal, 'pointermove', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 3,
      pointerType: 'touch',
      clientX: 182,
      clientY: 790,
    });
    flushSync();
    expect(target.querySelector('footer.reader-bottom')).not.toBeNull();

    //RTL inversion on reveal strip and .tap-zones dir attribute
    readingDirectionMock.mockReturnValue('rtl');
    nextSessionMock.mockClear();
    dispatchPointer(bottomReveal, 'pointerdown', {
      pointerId: 4,
      pointerType: 'touch',
      clientX: 80,
      clientY: 820,
    });
    dispatchPointer(bottomReveal, 'pointerup', {
      pointerId: 4,
      pointerType: 'touch',
      clientX: 140,
      clientY: 820,
    });
    expect(nextSessionMock).toHaveBeenCalledOnce();

    // Ordinary click on .reader-top-reveal opens controls; opening a modal panel blocks onTap
    topReveal.click();
    flushSync();
    expect(target.querySelector('[data-controls]')).not.toBeNull();

    const textSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-appearance"]',
    )!;
    textSettingsBtn.click();
    flushSync();
    expect(target.querySelector('#reader-appearance')).not.toBeNull();

    nextSessionMock.mockClear();
    previousSessionMock.mockClear();
    capturedOnTap?.('next');
    capturedOnTap?.('previous');
    capturedOnTap?.('center');
    flushSync();
    expect(nextSessionMock).not.toHaveBeenCalled();
    expect(previousSessionMock).not.toHaveBeenCalled();
    expect(target.querySelector('[data-controls]')).not.toBeNull();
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

    const confirmDeleteButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Delete bookmark');
    expect(confirmDeleteButton).toBeDefined();
    confirmDeleteButton!.click();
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

    // Deleting a bookmark clears the limit message once confirmed and frees a slot.
    target.querySelector<HTMLButtonElement>('[aria-label="Delete Bookmark 1"]')?.click();
    flushSync();
    expect(target.querySelector('#reader-bookmarks [role="alert"]')).not.toBeNull();
    const confirmDeleteBookmarkButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Delete bookmark');
    expect(confirmDeleteBookmarkButton).toBeDefined();
    confirmDeleteBookmarkButton!.click();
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
    const confirmDeleteHighlightButton = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent?.trim() === 'Delete highlight');
    expect(confirmDeleteHighlightButton).toBeDefined();
    confirmDeleteHighlightButton!.click();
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

  it('passes book title to ReaderSession and persists navigation relocations while skipping restore', async () => {
    const onRelocated = vi.fn();
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-title-reloc',
        title: 'Parable of the Sower',
        onBack: vi.fn(),
        onRelocated,
      },
    });
    await settle();

    const session = sessionInstances[0]!;
    expect(session.title).toBe('Parable of the Sower');
    session.onLocation?.(makeLocation(), 'restore');
    flushSync();
    expect(onRelocated).not.toHaveBeenCalled();

    const nextLocation = makeLocation({
      cfi: 'epubcfi(/6/2!/4/4/1:0)',
      xpath: '//body/DocFragment[1]/body/p[2]',
      percentage: 0.5,
      pageIndex: 1,
      pageCount: 4,
    });
    session.onLocation?.(nextLocation, 'navigation');
    flushSync();
    expect(onRelocated).toHaveBeenCalledExactlyOnceWith(nextLocation);
  });

  it('guards panel close focus against stealing focus, restores on Escape, and keeps sync alert inert behind error', async () => {
    let resolveSync!: (value: { xpath: string | null; percentage: number | null }) => void;
    const onSyncLatest = vi.fn(
      () =>
        new Promise<{ xpath: string | null; percentage: number | null }>((resolve) => {
          resolveSync = resolve;
        }),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-focus-guards',
        title: 'Wild Seed',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    await settle();
    sessionInstances[0]!.onLocation?.(makeLocation(), 'restore');
    flushSync();

    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();

    // Pressing Escape from an open modal clears inert and restores focus to its opener.
    const contentsButton = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-contents"]',
    )!;
    contentsButton.focus();
    contentsButton.click();
    await settle();
    expect((target.querySelector('.reader-viewport') as HTMLElement).inert).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect((target.querySelector('.reader-viewport') as HTMLElement).inert).toBe(false);
    expect(document.activeElement).toBe(contentsButton);

    // Closing Appearance and opening Notes in the same turn does not steal focus back to Appearance.
    (document.activeElement as HTMLElement | null)?.blur();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    const appearanceDialog = target.querySelector<HTMLElement>('#reader-appearance')!;
    appearanceDialog
      .querySelector<HTMLButtonElement>('[aria-label="Close reading appearance"]')!
      .click();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(annotationsDialog.contains(document.activeElement)).toBe(true);
    expect((target.querySelector('.reader-top') as HTMLElement).inert).toBe(true);
    annotationsDialog
      .querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!
      .click();
    await settle();

    // Sync confirmation stays inert behind a runtime error alertdialog and regains focus on dismiss.
    (document.activeElement as HTMLElement | null)?.blur();
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    flushSync();

    sessionInstances[0]!.next.mockRejectedValueOnce(new Error('Chapter unavailable.'));
    target.querySelector<HTMLButtonElement>('.tap-zones [aria-label="Next page"]')!.click();
    await settle();

    resolveSync({ xpath: '//body/DocFragment[2]/body/p[2]', percentage: 0.6 });
    await settle();

    const dialogs = target.querySelectorAll<HTMLElement>('[role="alertdialog"]');
    expect(dialogs).toHaveLength(2);
    expect((dialogs[0]!.parentElement as HTMLElement).inert).toBe(true);
    expect(dialogs[1]!.contains(document.activeElement)).toBe(true);

    Array.from(dialogs[1]!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Dismiss')!
      .click();
    await settle();

    const remainingDialog = target.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect((remainingDialog.parentElement as HTMLElement).inert).toBe(false);
    expect(remainingDialog.contains(document.activeElement)).toBe(true);

    Array.from(remainingDialog.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('Stay here'))!
      .click();
    await settle();
    expect(document.activeElement).toBe(target.querySelector('[data-reader-focus="sync-latest"]'));
  });

  it('confines top-reveal tap strip to the reserved gutter and supports touch, keyboard, and TalkBack activation without intercepting EPUB content', async () => {
    expect(readerSource).toMatch(/--reader-bottom-gutter:\s*3rem;/);
    expect(readerSource).toMatch(
      /\.reader-viewport\s*\{[^}]*top:\s*var\(--reader-safe-top\);\s*bottom:\s*calc\(var\(--reader-safe-bottom\)\s*\+\s*var\(--reader-bottom-gutter\)\);/s,
    );
    expect(readerSource).toMatch(
      /\.reader-top-reveal\s*\{[^}]*height:\s*var\(--reader-safe-top\);[^}]*pointer-events:\s*auto;/s,
    );
    expect(readerSource).not.toMatch(/\.reader-top-reveal\s*\{[^}]*pointer-events:\s*none;/s);
    expect(readerSource).not.toMatch(/\.reader-top-reveal:focus(?![-\w])[^{]*\{[^}]*height:/s);
    expect(readerSource).toMatch(
      /\.reader-top-reveal:focus-visible::after\s*\{[^}]*height:\s*max\(var\(--reader-safe-top\),\s*2\.75rem\);[^}]*pointer-events:\s*none;/s,
    );
    expect(readerSource).toMatch(
      /\.reader-bottom-reveal\s*\{[^}]*height:\s*max\(2\.5rem,\s*calc\(var\(--reader-inset-bottom\)\s*\+\s*1\.5rem\)\);/s,
    );
    expect(readerSource).toMatch(
      /@media\s*\(max-height:\s*28rem\)\s*\{[\s\S]*?\.reader-toolbar-actions\s*:global\(button\)\s*\{[^}]*min-height:\s*48px;/,
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-top-reveal',
        title: 'Dawn',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const session = sessionInstances[0]!;
    session.onLocation?.(makeLocation(), 'restore');
    flushSync();

    const frame = target.querySelector<HTMLIFrameElement>('.reader-viewport iframe')!;
    frame.setAttribute('tabindex', '-1');

    // 1. Touch tap in the reserved top gutter (detail: 1, unfocused) reveals controls without stealing EPUB frame focus,
    // and even if pointerdown focuses the button before click, toolbar focus is not forced so auto-hide keeps .reader-top-reveal unfocused.
    vi.useFakeTimers();
    try {
      frame.focus();
      const touchReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
      touchReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await settle();
      expect(target.querySelector('.reader-top')).not.toBeNull();
      expect(document.activeElement).toBe(frame);

      session.onTap?.('next');
      await settle();
      expect(session.next).toHaveBeenCalledOnce();

      session.onTap?.('center');
      await settle();
      expect(target.querySelector('.reader-top')).toBeNull();

      const mouseReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
      mouseReveal.focus();
      mouseReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await settle();
      expect(target.querySelector('.reader-top')).not.toBeNull();
      expect(target.querySelector('.reader-top')!.contains(document.activeElement)).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      expect(target.querySelector('.reader-top')).toBeNull();
      expect(document.activeElement).not.toBe(target.querySelector('.reader-top-reveal'));
    } finally {
      vi.useRealTimers();
    }

    // 2. Keyboard activation (focused top-reveal + Enter/Space detail: 0 click) reveals controls and focuses the toolbar.
    const keyboardReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    keyboardReveal.focus();
    expect(document.activeElement).toBe(keyboardReveal);
    keyboardReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await settle();
    expect(target.querySelector('.reader-top')).not.toBeNull();
    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]'),
    );

    session.onTap?.('center');
    await settle();
    expect(target.querySelector('.reader-top')).toBeNull();

    // 3. TalkBack ACTION_CLICK (detail: 0 click without prior DOM focus on topRevealButton) reveals controls
    // and transfers focus to the toolbar instead of stranding focus when .reader-top-reveal unmounts.
    frame.focus();
    const talkBackReveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    talkBackReveal.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await settle();
    expect(target.querySelector('.reader-top')).not.toBeNull();
    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]'),
    );
  });

  it('keeps one ordered Back handler chain across alerts, panels, link returns, controls, footer, and exit', async () => {
    const onBack = vi.fn();
    let backHandler: (() => boolean) | null = null;
    const unregisterBack = vi.fn(() => {
      backHandler = null;
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-back',
        title: 'Imago',
        onBack,
        onRelocated: vi.fn(),
        onSyncLatest: vi.fn(async () => ({
          xpath: '//body/DocFragment[2]/body/p[3]',
          percentage: 0.8,
        })),
        registerBackHandler: (handler: () => boolean) => {
          backHandler = handler;
          return unregisterBack;
        },
      },
    });
    await settle();
    const session = sessionInstances[0]!;
    session.onLocation?.(makeLocation(), 'restore');
    flushSync();

    target
      .querySelector<HTMLButtonElement>('.tap-zones [aria-label="Show reading controls"]')!
      .click();
    flushSync();

    // 1. Sync confirmation dialog closes on Back without exiting reader.
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect((target.querySelector('.reader-viewport') as HTMLElement).inert).toBe(false);

    // 2. Reader modal panel closes on Back before controls or reader exit.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    await settle();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('#reader-appearance')).toBeNull();
    expect(target.querySelector('[data-controls]')).not.toBeNull();

    // 3. Link return target returns to origin location before hiding controls or exiting.
    session.onLocation?.(
      makeLocation({
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'chapter-2.xhtml',
        spineIndex: 1,
      }),
      'link',
      { cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter-1.xhtml' },
    );
    flushSync();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(session.displayCfi).toHaveBeenCalledWith('epubcfi(/6/2!/4/2/1:0)');

    // 4. Visible controls hide on Back and focus topRevealButton; footer-only hides without stealing focus.
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('[data-controls]')).toBeNull();
    expect(document.activeElement).toBe(target.querySelector('.reader-top-reveal'));

    const progressChip = target.querySelector<HTMLButtonElement>('.reader-progress-reveal')!;
    progressChip.focus();
    progressChip.click();
    flushSync();
    expect(target.querySelector('.reader-bottom')).not.toBeNull();
    expect(backHandler!()).toBe(true);
    await settle();
    expect(target.querySelector('.reader-bottom')).toBeNull();
    expect(document.activeElement).toBe(progressChip);
    expect(onBack).not.toHaveBeenCalled();

    // 5. With panels closed, no link return target, and controls/footer hidden, Back exits reader.
    expect(backHandler!()).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();

    await unmount(mounted);
    mounted = null;
    expect(unregisterBack).toHaveBeenCalledOnce();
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
