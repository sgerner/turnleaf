// @vitest-environment jsdom

import { mount, onDestroy, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookRecord, ServerConfig } from '../database/database';
import {
  calculateVirtualWindow,
  columnsForLibraryWidth,
  GRID_ROW_GAP_PX,
  LIST_ROW_GAP_PX,
  readTypographyMetrics,
  resultsContainerHeight,
  rowHeightFor,
} from './library-virtualization';

const mockState = vi.hoisted(() => ({
  books: [] as BookRecord[],
  preferences: new Map<string, string>(),
  networkChangeListeners: [] as Array<
    (status: { connected: boolean; connectionType: string }) => void
  >,
  downloadEpubImpl: null as (() => Promise<{ relativePath: string; size: number }>) | null,
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: false, connectionType: 'none' })),
    addListener: vi.fn(
      async (
        eventName: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (eventName === 'networkStatusChange') {
          mockState.networkChangeListeners.push(listener);
        }
        return { remove: async () => {} };
      },
    ),
  },
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    downloadEpub: vi.fn(async () =>
      mockState.downloadEpubImpl
        ? mockState.downloadEpubImpl()
        : { relativePath: 'books/test.epub', size: 1024 },
    ),
    verifyDownloadedEpub: vi.fn(async () => ({ webViewUrl: 'blob:test-book' })),
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getBooks: vi.fn(async () => mockState.books),
    getPreferences: vi.fn(async () => new Map(mockState.preferences)),
    getReadingState: vi.fn(async () => null),
    getSyncStatus: vi.fn(async () => ({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    })),
    setPreference: vi.fn(async () => {}),
  };
});

vi.mock('./Reader.svelte', () => ({
  default: function MockReader(anchor: Comment, props: { onBack: () => void }) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.readerBack = 'true';
    button.textContent = 'Close reader';
    button.addEventListener('click', () => props.onBack());
    anchor.before(button);
    onDestroy(() => button.remove());
  },
}));

import Library from './Library.svelte';

describe('calculateVirtualWindow', () => {
  it('returns an empty window for an empty library', () => {
    expect(calculateVirtualWindow(0, 2, 300, 0, 600)).toEqual({
      firstRow: 0,
      lastRow: -1,
      startIndex: 0,
      endIndex: 0,
      totalRows: 0,
      totalHeight: 0,
    });
  });

  it('keeps the viewport and overscan within the available rows', () => {
    expect(calculateVirtualWindow(25, 4, 100, 500, 200, 1)).toEqual({
      firstRow: 4,
      lastRow: 6,
      startIndex: 16,
      endIndex: 25,
      totalRows: 7,
      totalHeight: 700,
    });
  });

  it('includes the final partial row without inventing items', () => {
    expect(calculateVirtualWindow(5, 3, 240, 0, 1, 0)).toMatchObject({
      firstRow: 0,
      lastRow: 0,
      startIndex: 0,
      endIndex: 3,
      totalRows: 2,
      totalHeight: 480,
    });
    expect(calculateVirtualWindow(5, 3, 240, 300, 1, 0)).toMatchObject({
      firstRow: 1,
      lastRow: 1,
      startIndex: 3,
      endIndex: 5,
    });
  });

  it('normalizes invalid dimensions and clamps negative scroll positions', () => {
    expect(calculateVirtualWindow(3.9, 0, Number.NaN, -20, 100, -2)).toEqual({
      firstRow: 0,
      lastRow: 2,
      startIndex: 0,
      endIndex: 3,
      totalRows: 3,
      totalHeight: 3,
    });
  });

  it('keeps a valid final row when scrolling past the end', () => {
    expect(calculateVirtualWindow(5, 2, 100, 50_000, 800, 2)).toEqual({
      firstRow: 0,
      lastRow: 2,
      startIndex: 0,
      endIndex: 5,
      totalRows: 3,
      totalHeight: 300,
    });
  });
});

describe('columnsForLibraryWidth', () => {
  it('always uses 1 column in list view', () => {
    expect(columnsForLibraryWidth(1200, 'list', 16)).toBe(1);
    expect(columnsForLibraryWidth(320, 'list', 32)).toBe(1);
  });

  it('preserves standard grid columns at 16px root font size', () => {
    expect(columnsForLibraryWidth(288, 'grid', 16)).toBe(2);
    expect(columnsForLibraryWidth(640, 'grid', 16)).toBe(3);
    expect(columnsForLibraryWidth(768, 'grid', 16)).toBe(4);
    expect(columnsForLibraryWidth(1024, 'grid', 16)).toBe(5);
  });

  it('reduces grid columns at 200% text size before card overlays overlap', () => {
    expect(columnsForLibraryWidth(288, 'grid', 32)).toBe(1);
    expect(columnsForLibraryWidth(447, 'grid', 32)).toBe(1);
    expect(columnsForLibraryWidth(448, 'grid', 32)).toBe(2);
    expect(columnsForLibraryWidth(520, 'grid', 32)).toBe(2);
    expect(columnsForLibraryWidth(680, 'grid', 32)).toBe(3);
    expect(columnsForLibraryWidth(768, 'grid', 32)).toBe(3);
    expect(columnsForLibraryWidth(912, 'grid', 32)).toBe(4);
    expect(columnsForLibraryWidth(1024, 'grid', 32)).toBe(4);
    expect(columnsForLibraryWidth(1144, 'grid', 32)).toBe(5);
  });
});

describe('rowHeightFor and resultsContainerHeight', () => {
  it('scales grid row height across 16px and 32px fonts and 1.067 text scaling', () => {
    // 1024px wide, 5 columns -> cardWidth = (1024 - 64) / 5 = 192 -> coverHeight = 288
    expect(rowHeightFor(1024, 5, 'grid', 16, 1)).toBe(420);
    expect(rowHeightFor(1024, 5, 'grid', 16, 1.067)).toBe(428);
    expect(rowHeightFor(1024, 5, 'grid', 32, 1)).toBe(520);
    expect(rowHeightFor(1024, 5, 'grid', 32, 1.067)).toBe(536);

    // Reserves spacing for the 2-line title, author, optional series, and a 32px row gap.
    const scaledGridCard32 = 288 + 32 * (1.25 + 2.75 * 1.067 + 2.25 * 1.067 * 1.067);
    expect(rowHeightFor(1024, 5, 'grid', 32, 1.067) - scaledGridCard32).toBeGreaterThanOrEqual(
      GRID_ROW_GAP_PX,
    );
  });

  it('scales list row height across 16px and 32px fonts and 1.067 text scaling without clipping', () => {
    expect(rowHeightFor(1024, 1, 'list', 16, 1)).toBe(152);
    expect(rowHeightFor(1024, 1, 'list', 16, 1.067)).toBe(160);
    expect(rowHeightFor(1024, 1, 'list', 32, 1)).toBe(304);
    expect(rowHeightFor(1024, 1, 'list', 32, 1.067)).toBe(320);

    // Worst-case list card (p-3 + 2-line title + author + series + download bar + progress bar)
    for (const rootFontPx of [16, 32]) {
      const worstCaseCardHeight = rootFontPx * (3.75 + 2.75 * 1.067 + 2.25 * 1.067 * 1.067);
      expect(rowHeightFor(600, 1, 'list', rootFontPx, 1.067)).toBeGreaterThanOrEqual(
        Math.ceil(worstCaseCardHeight + rootFontPx * 0.75),
      );
    }
  });

  it('includes wrapped list card height when card width is 18rem or less across 16px to 32px fonts', () => {
    // 16px root font: 18rem = 288px
    expect(rowHeightFor(288, 1, 'list', 16, 1)).toBe(248);
    expect(rowHeightFor(288, 1, 'list', 16, 1.067)).toBe(256);
    expect(rowHeightFor(289, 1, 'list', 16, 1.067)).toBe(160);

    // 24px root font: 18rem = 432px
    expect(rowHeightFor(432, 1, 'list', 24, 1.067)).toBe(384);
    expect(rowHeightFor(433, 1, 'list', 24, 1.067)).toBe(240);

    // 32px root font (200% text size): 18rem = 576px
    expect(rowHeightFor(256, 1, 'list', 32, 1)).toBe(496);
    expect(rowHeightFor(576, 1, 'list', 32, 1.067)).toBe(512);
    expect(rowHeightFor(577, 1, 'list', 32, 1.067)).toBe(320);

    // Wrapped card height covers thumbnail (5rem) + flex wrap gap (1rem) + body + row gap
    for (const rootFontPx of [16, 24, 32]) {
      const wrappedCardHeight =
        rootFontPx * (1.5 + 5 + 1 + 1.375 + 2.75 * 1.067 + 2.25 * 1.067 * 1.067);
      expect(
        rowHeightFor(rootFontPx * 18, 1, 'list', rootFontPx, 1.067) - wrappedCardHeight,
      ).toBeGreaterThanOrEqual(LIST_ROW_GAP_PX);
    }
  });

  it('normalizes non-finite or non-positive font sizes and text scaling', () => {
    expect(rowHeightFor(1024, 5, 'grid', 0, Number.NaN)).toBe(420);
    expect(rowHeightFor(1024, 1, 'list', -16, 0)).toBe(152);
  });

  it('reads root font size and --text-scaling from documentElement with safe defaults', () => {
    document.documentElement.style.fontSize = '32px';
    document.documentElement.style.setProperty('--text-scaling', '1.067');
    expect(readTypographyMetrics()).toEqual({ rootFontPx: 32, textScaling: 1.067 });

    document.documentElement.style.fontSize = '0px';
    document.documentElement.style.setProperty('--text-scaling', '-2');
    expect(readTypographyMetrics()).toEqual({ rootFontPx: 16, textScaling: 1 });
  });

  it('subtracts GRID_ROW_GAP_PX only in grid mode for resultsContainerHeight', () => {
    expect(resultsContainerHeight(0, 'grid')).toBe(0);
    expect(resultsContainerHeight(0, 'list')).toBe(0);
    expect(resultsContainerHeight(16, 'grid')).toBe(0);
    expect(resultsContainerHeight(Number.NaN, 'list')).toBe(0);

    for (const bookCount of [500, 5_000, 10_000]) {
      const gridRowHeight = rowHeightFor(1024, 5, 'grid', 16, 1.067);
      const gridWindow = calculateVirtualWindow(bookCount, 5, gridRowHeight, 0, 900);
      expect(resultsContainerHeight(gridWindow.totalHeight, 'grid')).toBe(
        gridWindow.totalHeight - GRID_ROW_GAP_PX,
      );

      const listRowHeight = rowHeightFor(1024, 1, 'list', 16, 1.067);
      const listWindow = calculateVirtualWindow(bookCount, 1, listRowHeight, 0, 900);
      expect(resultsContainerHeight(listWindow.totalHeight, 'list')).toBe(listWindow.totalHeight);
    }
  });
});

describe('Library virtual DOM caching and containment', () => {
  const server: ServerConfig = {
    id: 'server-1',
    displayName: 'Test Kavita',
    baseUrl: 'https://kavita.example.com',
    credentialRef: 'cred-1',
    kavitaVersion: '0.8.0',
    lastConnectedAt: '2026-01-01T00:00:00.000Z',
  };

  let rafCallbacks: FrameRequestCallback[];
  let nextRafId: number;
  let mountedInstance: Record<string, unknown> | null = null;

  function buildBooks(count: number): BookRecord[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `book-${String(i).padStart(4, '0')}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: i + 1,
      volumeId: i + 1,
      chapterId: i + 1,
      title: `Book ${String(i).padStart(4, '0')}`,
      author: `Author ${i}`,
      series: `Series ${i}`,
      descriptionHtml: null,
      format: 'EPUB',
      pages: 200,
      pagesRead: 40,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadStatus: i === 0 ? 'available' : 'none',
      downloadPath: i === 0 ? 'books/book-0000.epub' : null,
      fileSize: i === 0 ? 1024 : null,
      remoteAvailable: true,
    }));
  }

  async function flushFrames(): Promise<void> {
    await tick();
    await Promise.resolve();
    while (rafCallbacks.length > 0) {
      const batch = rafCallbacks.splice(0, rafCallbacks.length);
      for (const callback of batch) callback(16);
      await tick();
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('style');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.fontSize = '16px';
    document.documentElement.style.setProperty('--text-scaling', '1.067');
    mockState.books = buildBooks(80);
    mockState.preferences = new Map();
    mockState.networkChangeListeners = [];
    mockState.downloadEpubImpl = null;
    rafCallbacks = [];
    nextRafId = 1;

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextRafId++;
      rafCallbacks.push(callback);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    Element.prototype.animate = vi.fn(() => {
      const animation = {
        onfinish: null as (() => void) | null,
        cancel: vi.fn(),
        finish: vi.fn(),
      };
      queueMicrotask(() => animation.onfinish?.());
      return animation as unknown as Animation;
    });
  });

  afterEach(async () => {
    if (mountedInstance) {
      await unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.restoreAllMocks();
  });

  it('runs zero getComputedStyle, getBoundingClientRect, or closest calls during scroll and focus updates', async () => {
    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 1024 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 800 });
    let stageScrollTop = 0;
    Object.defineProperty(stage, 'scrollTop', {
      configurable: true,
      get: () => stageScrollTop,
      set: (value: number) => {
        stageScrollTop = value;
      },
    });
    stage.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 1024,
        bottom: 800,
        width: 1024,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.append(stage);

    let listTopOffset = 220;
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === stage) {
        return {
          top: 0,
          left: 0,
          right: 1024,
          bottom: 800,
          width: 1024,
          height: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.id === 'library-results') {
        const top = listTopOffset - stageScrollTop;
        return {
          top,
          left: 0,
          right: 1024,
          bottom: top + 6000,
          width: 1024,
          height: 6000,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    });

    mountedInstance = mount(Library, {
      target: stage,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const results = stage.querySelector<HTMLElement>('#library-results')!;
    expect(results.style.contain).toBe('layout style');
    expect(results.style.height).toBe(`${16 * 428 - GRID_ROW_GAP_PX}px`);

    const firstRowEl = results.firstElementChild as HTMLElement;
    expect(firstRowEl.style.contain).toBe('size layout style');
    expect(firstRowEl.style.contain).not.toContain('paint');
    expect(firstRowEl.style.height).toBe('428px');

    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
    const getBoundingClientRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const closestSpy = vi.spyOn(Element.prototype, 'closest');
    getComputedStyleSpy.mockClear();
    getBoundingClientRectSpy.mockClear();
    closestSpy.mockClear();

    // Scroll within the same row window, then far down across multiple rows
    for (const nextScrollTop of [40, 120, 2600, 4200]) {
      stageScrollTop = nextScrollTop;
      stage.dispatchEvent(new Event('scroll'));
      await flushFrames();
    }

    expect(results.querySelector('[data-book-index="40"]')).not.toBeNull();
    expect(results.querySelector('[data-book-index="0"]')).toBeNull();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Focus updates on book controls must not schedule rAF or query DOM geometry/selectors
    const rafSpy = vi.mocked(window.requestAnimationFrame);
    rafSpy.mockClear();

    const card40 = results.querySelector<HTMLElement>('[data-book-index="40"]')!;
    const openBtn = card40.querySelector<HTMLButtonElement>('[data-book-open]')!;
    const actionsBtn = card40.querySelector<HTMLButtonElement>('[data-book-actions]')!;

    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => openBtn });
    openBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await tick();

    // Transition focus from openBtn to actionsBtn inside the same row via relatedTarget
    openBtn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: actionsBtn }));
    actionsBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await tick();

    expect(rafSpy).not.toHaveBeenCalled();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Scroll back to top: row 8 (containing book 40) stays rendered while focused
    stageScrollTop = 0;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();
    expect(results.querySelector('[data-book-index="40"]')).not.toBeNull();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Blur out to search input outside #library-results -> focused offscreen row unmounts without rAF
    rafSpy.mockClear();
    const searchInput = stage.querySelector<HTMLInputElement>('#library-search')!;
    actionsBtn.dispatchEvent(
      new FocusEvent('focusout', { bubbles: true, relatedTarget: searchInput }),
    );
    await tick();

    expect(results.querySelector('[data-book-index="40"]')).toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Switch to list mode: container uses full totalHeight without subtracting GRID_ROW_GAP_PX
    const listButton = Array.from(stage.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'List',
    )!;
    listButton.click();
    await flushFrames();
    expect(results.style.height).toBe(`${80 * 160}px`);

    // Banner mutation inside .app-stage refreshes cached listTop
    listTopOffset = 900;
    const banner = document.createElement('div');
    stage.prepend(banner);
    await Promise.resolve();
    await flushFrames();

    getComputedStyleSpy.mockClear();
    getBoundingClientRectSpy.mockClear();
    closestSpy.mockClear();

    stageScrollTop = 900 + 160 * 10;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();
    expect(results.querySelector('[data-book-index="10"]')).not.toBeNull();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Root 200% font scaling mutation refreshes rowHeight to 320px in list mode
    document.documentElement.style.fontSize = '32px';
    await Promise.resolve();
    await flushFrames();
    expect(results.style.height).toBe(`${80 * 320}px`);
  });

  it('expands rowHeight when ResizeObserver reports taller book cards without querying DOM geometry', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observers: MockResizeObserver[] = [];
    class MockResizeObserver {
      readonly callback: ResizeObserverCallback;
      readonly observed = new Set<Element>();
      readonly observe = vi.fn((target: Element) => {
        this.observed.add(target);
      });
      readonly unobserve = vi.fn((target: Element) => {
        this.observed.delete(target);
      });
      readonly disconnect = vi.fn(() => {
        this.observed.clear();
      });
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const stage = document.createElement('div');
      stage.className = 'app-stage';
      Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 320 });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 568 });
      let stageScrollTop = 0;
      Object.defineProperty(stage, 'scrollTop', {
        configurable: true,
        get: () => stageScrollTop,
        set: (value: number) => {
          stageScrollTop = value;
        },
      });
      document.body.append(stage);

      mockState.preferences = new Map([['libraryView', 'list']]);
      mountedInstance = mount(Library, {
        target: stage,
        props: {
          server,
          apiKey: 'test-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(stage.querySelector('#library-results article')).not.toBeNull();
      });
      await flushFrames();

      const main = stage.querySelector<HTMLElement>('main')!;
      const results = stage.querySelector<HTMLElement>('#library-results')!;
      const chrome = main.firstElementChild as HTMLElement;
      const layoutObserver = observers[0]!;
      const cardsObserver = observers[1]!;

      expect(layoutObserver.observed.has(stage)).toBe(true);
      expect(layoutObserver.observed.has(chrome)).toBe(true);
      expect(layoutObserver.observed.has(results)).toBe(false);
      expect(layoutObserver.observed.has(main)).toBe(false);

      // Deduplicated by card variant: only the first mounted card is observed initially
      const firstCard = results.querySelector<HTMLElement>('[data-book-index="0"]')!;
      expect(cardsObserver.observed).toEqual(new Set(results.querySelectorAll('article')));
      expect(cardsObserver.observed.has(firstCard)).toBe(true);
      expect((results.firstElementChild as HTMLElement).style.height).toBe('160px');

      const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
      const getBoundingClientRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
      const rafSpy = vi.mocked(window.requestAnimationFrame);
      getComputedStyleSpy.mockClear();
      getBoundingClientRectSpy.mockClear();
      rafSpy.mockClear();

      // Unchanged stage/chrome dimensions in ResizeObserver must skip dirtying and rAF
      layoutObserver.callback(
        [
          {
            target: stage,
            borderBoxSize: [{ blockSize: 568, inlineSize: 320 }],
            contentBoxSize: [{ blockSize: 568, inlineSize: 320 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 568, width: 320 } as DOMRectReadOnly,
          },
          {
            target: chrome,
            borderBoxSize: [{ blockSize: 0, inlineSize: 0 }],
            contentBoxSize: [{ blockSize: 0, inlineSize: 0 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 0, width: 0 } as DOMRectReadOnly,
          },
        ],
        layoutObserver as unknown as ResizeObserver,
      );
      expect(rafSpy).not.toHaveBeenCalled();
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(getBoundingClientRectSpy).not.toHaveBeenCalled();

      cardsObserver.callback(
        [
          {
            target: firstCard,
            borderBoxSize: [{ blockSize: 272.4, inlineSize: 288 }],
            contentBoxSize: [{ blockSize: 272.4, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 272.4, width: 288 } as DOMRectReadOnly,
          },
        ],
        cardsObserver as unknown as ResizeObserver,
      );
      await flushFrames();

      const expandedRowHeight = 273 + LIST_ROW_GAP_PX;
      expect(cardsObserver.observed.has(firstCard)).toBe(true);
      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${expandedRowHeight}px`,
      );
      expect(results.style.height).toBe(`${80 * expandedRowHeight}px`);
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(getBoundingClientRectSpy).not.toHaveBeenCalled();

      // Newly mounted cards are observed without reading layout during scroll.
      for (const row of [8, 24, 48, 65]) {
        stageScrollTop = row * expandedRowHeight;
        stage.dispatchEvent(new Event('scroll'));
        await flushFrames();
      }
      const laterCard = results.querySelector<HTMLElement>('[data-book-index="65"]')!;
      expect(cardsObserver.observed.has(laterCard)).toBe(true);
      expect(cardsObserver.observed.has(firstCard)).toBe(false);
      cardsObserver.callback(
        [
          {
            target: laterCard,
            borderBoxSize: [{ blockSize: 295, inlineSize: 288 }],
            contentBoxSize: [{ blockSize: 295, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 295, width: 288 } as DOMRectReadOnly,
          },
        ],
        cardsObserver as unknown as ResizeObserver,
      );
      await flushFrames();
      expect(results.style.height).toBe(`${80 * (295 + LIST_ROW_GAP_PX)}px`);
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('preserves narrow list height across width updates, unwraps cleanly when widened, and observes active downloads without selector scans', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observers: MockResizeObserver[] = [];
    class MockResizeObserver {
      readonly callback: ResizeObserverCallback;
      readonly observed = new Set<Element>();
      readonly observe = vi.fn((target: Element) => {
        this.observed.add(target);
      });
      readonly unobserve = vi.fn((target: Element) => {
        this.observed.delete(target);
      });
      readonly disconnect = vi.fn(() => {
        this.observed.clear();
      });
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    let finishDownload: ((value: { relativePath: string; size: number }) => void) | null = null;
    mockState.downloadEpubImpl = () =>
      new Promise<{ relativePath: string; size: number }>((resolve) => {
        finishDownload = resolve;
      });

    try {
      const stage = document.createElement('div');
      stage.className = 'app-stage';
      let stageWidth = 320;
      const stageHeight = 568;
      let stageScrollTop = 0;
      Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => stageWidth });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => stageHeight });
      Object.defineProperty(stage, 'scrollTop', {
        configurable: true,
        get: () => stageScrollTop,
        set: (value: number) => {
          stageScrollTop = value;
        },
      });
      document.body.append(stage);

      mockState.preferences = new Map([['libraryView', 'list']]);
      mountedInstance = mount(Library, {
        target: stage,
        props: {
          server,
          apiKey: 'test-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(stage.querySelector('#library-results article')).not.toBeNull();
      });
      await flushFrames();

      const results = stage.querySelector<HTMLElement>('#library-results')!;
      const layoutObserver = observers[0]!;
      const cardsObserver = observers[1]!;

      // Initial narrow list measurement (wrapped container query at <= 18rem: 246px card -> 262px row)
      const firstCard = results.querySelector<HTMLElement>('[data-book-index="0"]')!;
      cardsObserver.callback(
        [
          {
            target: firstCard,
            borderBoxSize: [{ blockSize: 246, inlineSize: 288 }],
            contentBoxSize: [{ blockSize: 246, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 246, width: 288 } as DOMRectReadOnly,
          },
        ],
        cardsObserver as unknown as ResizeObserver,
      );
      await flushFrames();

      const wrappedRowHeight = 246 + LIST_ROW_GAP_PX;
      expect(results.style.height).toBe(`${80 * wrappedRowHeight}px`);

      // Scroll deep into the list, then resize narrower from 320px -> 318px
      stageScrollTop = 60 * wrappedRowHeight;
      stage.dispatchEvent(new Event('scroll'));
      await flushFrames();

      const origQuerySelectorAll = Element.prototype.querySelectorAll;
      const dataBookIndexScans: string[] = [];
      vi.spyOn(Element.prototype, 'querySelectorAll').mockImplementation(function (
        this: Element,
        selectors: string,
      ) {
        if (selectors.includes('data-book-index')) {
          dataBookIndexScans.push(selectors);
        }
        return origQuerySelectorAll.call(this, selectors);
      });

      cardsObserver.observe.mockClear();
      stageWidth = 318;
      layoutObserver.callback(
        [
          {
            target: stage,
            borderBoxSize: [{ blockSize: stageHeight, inlineSize: 318 }],
            contentBoxSize: [{ blockSize: stageHeight, inlineSize: 318 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: stageHeight, width: 318 } as DOMRectReadOnly,
          },
        ],
        layoutObserver as unknown as ResizeObserver,
      );
      await flushFrames();

      // Active wrapped rowHeight and container height are preserved before cardsObserver fires
      expect(results.style.height).toBe(`${80 * wrappedRowHeight}px`);
      expect((results.firstElementChild as HTMLElement).style.height).toBe(`${wrappedRowHeight}px`);
      expect(stageScrollTop).toBe(60 * wrappedRowHeight);
      expect(dataBookIndexScans).toEqual([]);
      expect(cardsObserver.observed).toEqual(new Set(results.querySelectorAll('article')));

      // Widen across the 18rem container-query threshold (318px -> 480px) so cards unwrap
      cardsObserver.observe.mockClear();
      stageWidth = 480;
      layoutObserver.callback(
        [
          {
            target: stage,
            borderBoxSize: [{ blockSize: stageHeight, inlineSize: 480 }],
            contentBoxSize: [{ blockSize: stageHeight, inlineSize: 480 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: stageHeight, width: 480 } as DOMRectReadOnly,
          },
        ],
        layoutObserver as unknown as ResizeObserver,
      );
      await flushFrames();
      expect(dataBookIndexScans).toEqual([]);
      expect(cardsObserver.observed).toEqual(new Set(results.querySelectorAll('article')));

      const reobservedCard = cardsObserver.observe.mock.calls[0]![0] as HTMLElement;
      cardsObserver.callback(
        [
          {
            target: reobservedCard,
            borderBoxSize: [{ blockSize: 138, inlineSize: 448 }],
            contentBoxSize: [{ blockSize: 138, inlineSize: 448 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 138, width: 448 } as DOMRectReadOnly,
          },
        ],
        cardsObserver as unknown as ResizeObserver,
      );
      await flushFrames();

      // Unwrapped 138px + 16px = 154px <= 160px estimate -> rowHeight cleanly unwraps to 160px
      expect((results.firstElementChild as HTMLElement).style.height).toBe('160px');
      expect(results.style.height).toBe(`${80 * 160}px`);

      // Scroll back to top and start a download on a card newly mounted in the window.
      stageScrollTop = 0;
      stage.dispatchEvent(new Event('scroll'));
      await flushFrames();

      const sameVariantCards = results.querySelectorAll<HTMLElement>('article');
      expect(sameVariantCards.length).toBeGreaterThan(1);
      expect(cardsObserver.observed.has(sameVariantCards[1]!)).toBe(true);

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('[]', { status: 200 }));
      for (const listener of mockState.networkChangeListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await flushFrames();

      cardsObserver.observe.mockClear();
      const card1 = results.querySelector<HTMLElement>('[data-book-index="1"]')!;
      card1.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
      await tick();

      const downloadBtn = Array.from(document.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Download for offline'),
      )!;
      downloadBtn.click();
      await vi.waitFor(() => {
        expect(card1.querySelector('[role="progressbar"]')).not.toBeNull();
        expect(cardsObserver.observed.has(card1)).toBe(true);
      });

      cardsObserver.callback(
        [
          {
            target: card1,
            borderBoxSize: [{ blockSize: 176, inlineSize: 448 }],
            contentBoxSize: [{ blockSize: 176, inlineSize: 448 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 176, width: 448 } as DOMRectReadOnly,
          },
        ],
        cardsObserver as unknown as ResizeObserver,
      );
      await flushFrames();
      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${176 + LIST_ROW_GAP_PX}px`,
      );

      (finishDownload as ((value: { relativePath: string; size: number }) => void) | null)?.({
        relativePath: 'books/book-0001.epub',
        size: 1024,
      });
      await flushFrames();
      fetchSpy.mockRestore();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('scales width-independent grid metadata height across width updates and resets immediately on typography changes', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observers: MockResizeObserver[] = [];
    class MockResizeObserver {
      readonly callback: ResizeObserverCallback;
      readonly observed = new Set<Element>();
      readonly observe = vi.fn((target: Element) => {
        this.observed.add(target);
      });
      readonly unobserve = vi.fn((target: Element) => {
        this.observed.delete(target);
      });
      readonly disconnect = vi.fn(() => {
        this.observed.clear();
      });
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const stage = document.createElement('div');
      stage.className = 'app-stage';
      let stageWidth = 1024;
      const stageHeight = 800;
      Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => stageWidth });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => stageHeight });
      Object.defineProperty(stage, 'scrollTop', { configurable: true, value: 0, writable: true });
      document.body.append(stage);

      mountedInstance = mount(Library, {
        target: stage,
        props: {
          server,
          apiKey: 'test-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(stage.querySelector('#library-results article')).not.toBeNull();
      });
      await flushFrames();

      const results = stage.querySelector<HTMLElement>('#library-results')!;
      const layoutObserver = observers[0]!;
      const cardsObserver = observers[1]!;

      // At 1024px (5 columns), cover height is ((1024 - 64) / 5) * 1.5 = 288px.
      // Report a 448px card (160px metadata -> 448 + 32 = 480px rowHeight vs 428px estimate).
      const firstCard = results.querySelector<HTMLElement>('[data-book-index="0"]')!;
      cardsObserver.callback(
        [
          {
            target: firstCard,
            borderBoxSize: [{ blockSize: 448, inlineSize: 192 }],
            contentBoxSize: [{ blockSize: 448, inlineSize: 192 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 448, width: 192 } as DOMRectReadOnly,
          },
        ],
        cardsObserver as unknown as ResizeObserver,
      );
      await flushFrames();
      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${448 + GRID_ROW_GAP_PX}px`,
      );

      // Narrow stage to 960px (4 columns, cover height = ((960 - 48) / 4) * 1.5 = 342px):
      // Preserved 160px metadata height scales smoothly -> 342 + 160 + 32 = 534px (above 482px estimate).
      stageWidth = 960;
      layoutObserver.callback(
        [
          {
            target: stage,
            borderBoxSize: [{ blockSize: stageHeight, inlineSize: 960 }],
            contentBoxSize: [{ blockSize: stageHeight, inlineSize: 960 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: stageHeight, width: 960 } as DOMRectReadOnly,
          },
        ],
        layoutObserver as unknown as ResizeObserver,
      );
      await flushFrames();
      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${342 + 160 + GRID_ROW_GAP_PX}px`,
      );

      // Root --text-scaling change resets measuredGridMetaHeight immediately to typography estimate
      document.documentElement.style.setProperty('--text-scaling', '1');
      await Promise.resolve();
      await flushFrames();
      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${rowHeightFor(960, 4, 'grid', 16, 1)}px`,
      );
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('anchors scrollTop on card resizes and handles viewport height changes without layout reads', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalFetch = globalThis.fetch;
    const observerCallbacks: ResizeObserverCallback[] = [];
    class MockResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observerCallbacks.push(callback);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const { Network } = await import('@capacitor/network');
    vi.mocked(Network.getStatus).mockResolvedValue({ connected: true, connectionType: 'wifi' });
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:mock-cover');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    type PendingCoverFetch = {
      url: string;
      aborted: boolean;
      resolve: () => void;
    };
    const coverFetches: PendingCoverFetch[] = [];
    let inFlightCoverCount = 0;
    let maxConcurrentCoverFetches = 0;

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('cover')) {
        return Promise.resolve(new Response('[]', { status: 200 }));
      }
      return new Promise<Response>((resolve, reject) => {
        const record: PendingCoverFetch = {
          url,
          aborted: Boolean(init?.signal?.aborted),
          resolve: () => {
            inFlightCoverCount = Math.max(0, inFlightCoverCount - 1);
            resolve(
              new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
                status: 200,
                headers: { 'content-type': 'image/png' },
              }),
            );
          },
        };
        if (init?.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        inFlightCoverCount += 1;
        maxConcurrentCoverFetches = Math.max(maxConcurrentCoverFetches, inFlightCoverCount);
        init?.signal?.addEventListener(
          'abort',
          () => {
            record.aborted = true;
            inFlightCoverCount = Math.max(0, inFlightCoverCount - 1);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
        coverFetches.push(record);
      });
    }) as typeof fetch;

    try {
      mockState.books = buildBooks(5_000);
      mockState.preferences = new Map([['libraryView', 'list']]);

      const stage = document.createElement('div');
      stage.className = 'app-stage';
      let stageWidth = 320;
      let stageHeight = 568;
      let stageScrollTop = 0;
      const listTopOffset = 200;

      Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => stageWidth });
      Object.defineProperty(stage, 'offsetWidth', { configurable: true, get: () => stageWidth });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => stageHeight });
      Object.defineProperty(stage, 'scrollTop', {
        configurable: true,
        get: () => stageScrollTop,
        set: (value: number) => {
          stageScrollTop = value;
        },
      });

      const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this === stage) {
          return {
            top: 0,
            left: 0,
            right: stageWidth,
            bottom: stageHeight,
            width: stageWidth,
            height: stageHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.id === 'library-results') {
          const gridWidth = stageWidth - 32;
          const top = listTopOffset - stageScrollTop;
          return {
            top,
            left: 16,
            right: 16 + gridWidth,
            bottom: top + 50_000,
            width: gridWidth,
            height: 50_000,
            x: 16,
            y: top,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetBoundingClientRect.call(this);
      });

      document.body.append(stage);
      mountedInstance = mount(Library, {
        target: stage,
        props: {
          server,
          apiKey: 'test-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(stage.querySelector('#library-results article')).not.toBeNull();
      });
      const results = stage.querySelector<HTMLElement>('#library-results')!;
      const main = stage.querySelector<HTMLElement>('main')!;
      Object.defineProperty(results, 'clientWidth', {
        configurable: true,
        get: () => stageWidth - 32,
      });
      Object.defineProperty(main, 'clientWidth', {
        configurable: true,
        get: () => stageWidth,
      });
      window.dispatchEvent(new Event('resize'));
      await flushFrames();

      // At 320px viewport (288px card width <= 18rem), wrapped list estimate is 256px
      const initialRowHeight = rowHeightFor(288, 1, 'list', 16, 1.067);
      expect(initialRowHeight).toBe(256);
      expect((results.firstElementChild as HTMLElement).style.height).toBe(`${initialRowHeight}px`);

      // Drain initial top-of-list cover fetches before scrolling deep
      for (const pending of coverFetches.splice(0, coverFetches.length)) {
        pending.resolve();
      }
      await flushFrames();
      maxConcurrentCoverFetches = 0;

      // Scroll deep to book 2500 with a 36px intra-row offset
      stageScrollTop = listTopOffset + 2500 * initialRowHeight + 36;
      stage.dispatchEvent(new Event('scroll'));
      await flushFrames();

      await vi.waitFor(() => {
        expect(coverFetches.length).toBeGreaterThan(0);
      });
      expect(results.querySelector('[data-book-index="2500"]')).not.toBeNull();
      expect(maxConcurrentCoverFetches).toBeLessThanOrEqual(6);
      const activeScrolledFetches = [...coverFetches];
      expect(activeScrolledFetches.length).toBeLessThanOrEqual(6);

      const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
      const getBoundingClientRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
      const rafSpy = vi.mocked(window.requestAnimationFrame);
      getComputedStyleSpy.mockClear();
      getBoundingClientRectSpy.mockClear();
      rafSpy.mockClear();

      // Container ResizeObserver block-size-only changes must trigger zero layout/style reads
      const containerObserverCallback = observerCallbacks[0]!;
      stageHeight = 640;
      containerObserverCallback(
        [
          {
            target: results,
            borderBoxSize: [{ blockSize: 1_400_000, inlineSize: 288 }],
            contentBoxSize: [{ blockSize: 1_400_000, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 1_400_000, width: 288 } as DOMRectReadOnly,
          },
          {
            target: main,
            borderBoxSize: [{ blockSize: 1_400_400, inlineSize: 320 }],
            contentBoxSize: [{ blockSize: 1_400_400, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 1_400_400, width: 288 } as DOMRectReadOnly,
          },
          {
            target: stage,
            borderBoxSize: [{ blockSize: 640, inlineSize: 320 }],
            contentBoxSize: [{ blockSize: 640, inlineSize: 320 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 640, width: 320 } as DOMRectReadOnly,
          },
        ],
        {} as ResizeObserver,
      );
      expect(rafSpy).not.toHaveBeenCalled();
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(getBoundingClientRectSpy).not.toHaveBeenCalled();

      // Card ResizeObserver reports a taller wrapped card (272.4px -> 289px rowHeight) while scrolled at book 2500
      const anchoredCard = results.querySelector<HTMLElement>('[data-book-index="2500"]')!;
      const cardsObserverCallback = observerCallbacks[1]!;
      const expandedRowHeight = 273 + LIST_ROW_GAP_PX;
      cardsObserverCallback(
        [
          {
            target: anchoredCard,
            borderBoxSize: [{ blockSize: 272.4, inlineSize: 288 }],
            contentBoxSize: [{ blockSize: 272.4, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 272.4, width: 288 } as DOMRectReadOnly,
          },
        ],
        {} as ResizeObserver,
      );

      // Synchronously anchored BEFORE any requestAnimationFrame callback runs
      expect(stageScrollTop).toBe(listTopOffset + 2500 * expandedRowHeight + 36);
      expect(results.style.height).toBe(`${5_000 * expandedRowHeight}px`);
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(getBoundingClientRectSpy).not.toHaveBeenCalled();

      await tick();
      await Promise.resolve();

      // Book 2500 stays anchored with zero backward jump and zero aborted cover loads
      expect(results.querySelector('[data-book-index="2500"]')).not.toBeNull();
      expect(activeScrolledFetches.every((item) => !item.aborted)).toBe(true);
      expect(coverFetches.length).toBe(activeScrolledFetches.length);

      for (const pending of activeScrolledFetches) {
        pending.resolve();
      }
      await flushFrames();

      // Inline-width changes on observed containers still refresh layout metrics
      stageWidth = 640;
      containerObserverCallback(
        [
          {
            target: stage,
            borderBoxSize: [{ blockSize: 640, inlineSize: 640 }],
            contentBoxSize: [{ blockSize: 640, inlineSize: 640 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 640, width: 640 } as DOMRectReadOnly,
          },
        ],
        {} as ResizeObserver,
      );
      await flushFrames();
      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${expandedRowHeight}px`,
      );
      const widenedCard = results.querySelector<HTMLElement>('[data-book-index="2500"]')!;
      cardsObserverCallback(
        [
          {
            target: widenedCard,
            borderBoxSize: [{ blockSize: 138, inlineSize: 608 }],
            contentBoxSize: [{ blockSize: 138, inlineSize: 608 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 138, width: 608 } as DOMRectReadOnly,
          },
        ],
        {} as ResizeObserver,
      );
      await flushFrames();
      expect((results.firstElementChild as HTMLElement).style.height).toBe('160px');
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.ResizeObserver = originalResizeObserver;
      vi.mocked(Network.getStatus).mockResolvedValue({ connected: false, connectionType: 'none' });
    }
  });

  it('applies Frame 1 view switches, filter bounds clamping, and a unique #library-results landmark across all states', async () => {
    const { getBooks } = await import('../database/database');
    let resolveInitialBooks!: (books: BookRecord[]) => void;
    vi.mocked(getBooks).mockImplementationOnce(
      () =>
        new Promise<BookRecord[]>((resolve) => {
          resolveInitialBooks = resolve;
        }),
    );

    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 1024 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 800 });
    let stageScrollTop = 0;
    Object.defineProperty(stage, 'scrollTop', {
      configurable: true,
      get: () => stageScrollTop,
      set: (value: number) => {
        stageScrollTop = value;
      },
    });
    const listTopOffset = 220;
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === stage) {
        return {
          top: 0,
          left: 0,
          right: 1024,
          bottom: 800,
          width: 1024,
          height: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.id === 'library-results') {
        const top = listTopOffset - stageScrollTop;
        return {
          top,
          left: 0,
          right: 1024,
          bottom: top + 6000,
          width: 1024,
          height: 6000,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    });
    document.body.append(stage);

    mountedInstance = mount(Library, {
      target: stage,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await tick();
    // 1. Loading state: exactly one #library-results region landmark
    const assertUniqueResultsLandmark = () => {
      const landmarks = stage.querySelectorAll<HTMLElement>('#library-results');
      expect(landmarks).toHaveLength(1);
      const landmark = landmarks[0]!;
      expect(landmark.getAttribute('tabindex')).toBe('-1');
      expect(landmark.getAttribute('aria-label')).toBeTruthy();
      expect(landmark.tagName === 'SECTION' || landmark.getAttribute('role') === 'region').toBe(
        true,
      );
      expect(stage.querySelector('a[href="#library-results"]')).not.toBeNull();
    };
    assertUniqueResultsLandmark();

    // 2. Empty library state: resolve with 0 books -> synchronously keeps one #library-results landmark
    resolveInitialBooks([]);
    await vi.waitFor(() => {
      expect(stage.textContent).toContain('No EPUB books');
    });
    assertUniqueResultsLandmark();

    // Remount with 500 books to verify Frame 1 view switch, filter clamping, and zero-match recovery
    await unmount(mountedInstance);
    mountedInstance = null;
    stage.innerHTML = '';
    mockState.books = buildBooks(500);

    mountedInstance = mount(Library, {
      target: stage,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(stage.querySelector('section#library-results article')).not.toBeNull();
    });
    await flushFrames();
    assertUniqueResultsLandmark();

    const gridRowHeight = rowHeightFor(1024, 5, 'grid', 16, 1.067);
    const listRowHeight = rowHeightFor(1024, 1, 'list', 16, 1.067);

    // Scroll halfway down in Grid mode to row 50 (book 250)
    stageScrollTop = listTopOffset + 50 * gridRowHeight;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();
    expect(stage.querySelector('[data-book-index="250"]')).not.toBeNull();

    // Switch Grid -> List: Frame 1 (await tick() WITHOUT flushing rAF) renders 1 column anchored at book 250
    rafCallbacks.length = 0;
    const listButton = Array.from(stage.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'List',
    )!;
    listButton.click();
    await tick();

    expect(stageScrollTop).toBe(listTopOffset + 250 * listRowHeight);
    expect(stage.querySelector('[data-book-index="250"]')).not.toBeNull();
    expect(
      (stage.querySelector('section#library-results')?.firstElementChild as HTMLElement)?.style
        .gridTemplateColumns,
    ).toMatch(/^repeat\(1,\s*minmax\(0(?:px)?,\s*1fr\)\)$/);

    // Scroll to book 253 in List mode, then switch List -> Grid: Frame 1 anchors row 50 containing book 253
    stageScrollTop = listTopOffset + 253 * listRowHeight;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();
    rafCallbacks.length = 0;

    const gridButton = Array.from(stage.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Grid',
    )!;
    gridButton.click();
    await tick();

    expect(stageScrollTop).toBe(listTopOffset + 50 * gridRowHeight);
    expect(stage.querySelector('[data-book-index="253"]')).not.toBeNull();
    expect(
      (stage.querySelector('section#library-results')?.firstElementChild as HTMLElement)?.style
        .gridTemplateColumns,
    ).toMatch(/^repeat\(5,\s*minmax\(0(?:px)?,\s*1fr\)\)$/);

    // Toggle Downloaded filter while scrolled deep: Frame 1 clamps scrollTop to 0 and renders book-0000 immediately
    rafCallbacks.length = 0;
    const downloadedButton = Array.from(stage.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Downloaded'),
    )!;
    downloadedButton.click();
    await tick();

    assertUniqueResultsLandmark();
    expect(stageScrollTop).toBe(0);
    expect(stage.querySelector('[data-book-id="book-0000"]')).not.toBeNull();

    // Un-toggle Downloaded filter, enter zero-match search, and clear search: Frame 1 restores cards with unique landmark
    downloadedButton.click();
    await tick();

    const searchInput = stage.querySelector<HTMLInputElement>('#library-search')!;
    searchInput.value = 'zzzz-unmatched-query';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    // Synchronously verify no duplicate #library-results exists during outgoing/incoming transition
    assertUniqueResultsLandmark();
    expect(stage.querySelector('section#library-results')).toBeNull();

    rafCallbacks.length = 0;
    const clearSearchButton = stage.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]',
    )!;
    clearSearchButton.click();
    await tick();

    assertUniqueResultsLandmark();
    expect(stage.querySelector('section#library-results')).not.toBeNull();
    expect(stage.querySelector('[data-book-index="0"]')).not.toBeNull();
  });

  it('falls back to window dimensions without .app-stage and refreshes metrics after closeReader', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    let winScrollY = 0;
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => winScrollY,
    });
    vi.spyOn(window, 'scrollBy').mockImplementation(((options?: ScrollToOptions | number) => {
      if (typeof options === 'object' && options?.top) {
        winScrollY += options.top;
      }
    }) as typeof window.scrollBy);

    const host = document.createElement('div');
    document.body.append(host);

    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.id === 'library-results') {
        const top = 180 - winScrollY;
        return {
          top,
          left: 0,
          right: 800,
          bottom: top + 5000,
          width: 800,
          height: 5000,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    });

    mountedInstance = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'eink',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(host.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const results = host.querySelector<HTMLElement>('#library-results')!;
    // 800px window width -> 4 columns
    const expectedRowHeight = rowHeightFor(800, 4, 'grid', 16, 1.067);
    expect((results.firstElementChild as HTMLElement).style.height).toBe(`${expectedRowHeight}px`);

    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
    const getBoundingClientRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const closestSpy = vi.spyOn(Element.prototype, 'closest');
    getComputedStyleSpy.mockClear();
    getBoundingClientRectSpy.mockClear();
    closestSpy.mockClear();

    winScrollY = 180 + expectedRowHeight * 6;
    window.dispatchEvent(new Event('scroll'));
    await flushFrames();

    expect(results.querySelector('[data-book-index="24"]')).not.toBeNull();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Open downloaded book-0000 in Reader, resize/scale while reader is open, then closeReader
    winScrollY = 0;
    window.dispatchEvent(new Event('scroll'));
    await flushFrames();

    const firstOpenButton = host.querySelector<HTMLButtonElement>(
      '[data-book-index="0"] [data-book-open]',
    )!;
    firstOpenButton.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-reader-back]')).not.toBeNull();
    });

    // Change window width to 1024px (4 columns at 32px root font with MIN_GRID_CARD_REM = 6.75) while #library-results is unmounted
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    document.documentElement.style.fontSize = '32px';

    host.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-reader-back]')).toBeNull();
      expect(host.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const remountedResults = host.querySelector<HTMLElement>('#library-results')!;
    expect((remountedResults.firstElementChild as HTMLElement).style.height).toBe(
      `${rowHeightFor(1024, 4, 'grid', 32, 1.067)}px`,
    );
  });

  it('renders list actions inside .library-list-card-inner with flex layout instead of pr-16 and absolute positioning', async () => {
    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 320 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 568 });
    document.body.append(stage);

    mockState.preferences = new Map([['libraryView', 'list']]);
    mountedInstance = mount(Library, {
      target: stage,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const firstCard = stage.querySelector<HTMLElement>('#library-results [data-book-index="0"]')!;
    const inner = firstCard.querySelector<HTMLElement>('.library-list-card-inner')!;
    const actionsWrapper = inner.querySelector<HTMLElement>('.library-list-card-actions')!;
    const actionsButton = actionsWrapper.querySelector<HTMLButtonElement>('[data-book-actions]')!;

    expect(inner.className).not.toContain('pr-16');
    expect(inner.contains(actionsWrapper)).toBe(true);
    expect(actionsWrapper.className).toContain('relative');
    expect(actionsWrapper.className).toContain('z-10');
    expect(actionsWrapper.className).toContain('shrink-0');
    expect(actionsWrapper.className).not.toContain('absolute');
    expect(actionsButton.className).toContain('h-11');
    expect(actionsButton.className).toContain('w-11');
  });
});
