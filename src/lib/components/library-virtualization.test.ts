// @vitest-environment jsdom

import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookRecord, ServerConfig } from '../database/database';
import * as DatabaseModule from '../database/database';
import type { ReaderLocation } from '../reader/session';
import * as LibrarySearchModule from './library-search';
import * as VirtualizationModule from './library-virtualization';
import {
  calculateVirtualWindow,
  columnsForLibraryWidth,
  columnsForWidth,
  GRID_ROW_GAP_PX,
  LIST_ROW_GAP_PX,
  readTypographyMetrics,
  resultsContainerHeight,
  rowHeightFor,
} from './library-virtualization';

vi.mock('svelte', async () => {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const clientEntry = pathToFileURL(resolve('node_modules/svelte/src/index-client.js')).href;
  return import(/* @vite-ignore */ clientEntry) as Promise<Record<string, unknown>>;
});

const mockState = vi.hoisted(() => ({
  books: [] as BookRecord[],
  preferences: new Map<string, string>(),
  readerProps: null as {
    initialCfi?: string | null;
    initialXPath?: string | null;
    initialPercentage?: number | null;
    onBack: () => void;
    onRelocated?: (location: ReaderLocation) => void;
    onSyncLatest?: (manual: boolean) => Promise<{
      xpath: string | null;
      percentage: number | null;
      accept?: () => Promise<void>;
    } | null>;
  } | null,
}));

vi.mock('./library-search', async (importOriginal) => {
  const actual = await importOriginal<typeof LibrarySearchModule>();
  return {
    ...actual,
    collectUniqueSortedValues: vi.fn(actual.collectUniqueSortedValues),
    normalizeLibrarySearch: vi.fn(actual.normalizeLibrarySearch),
  };
});

vi.mock('./library-virtualization', async (importOriginal) => {
  const actual = await importOriginal<typeof VirtualizationModule>();
  return {
    ...actual,
    calculateVirtualWindow: vi.fn(actual.calculateVirtualWindow),
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: false, connectionType: 'none' })),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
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
    saveLocalProgress: vi.fn(async () => {}),
    saveRemoteProgress: vi.fn(async () => true),
    setPreference: vi.fn(async () => {}),
  };
});

vi.mock('./Reader.svelte', () => ({
  default: function MockReader(
    anchor: Comment,
    props: {
      initialCfi?: string | null;
      initialXPath?: string | null;
      initialPercentage?: number | null;
      onBack: () => void;
      onRelocated?: (location: ReaderLocation) => void;
      onSyncLatest?: (manual: boolean) => Promise<{
        xpath: string | null;
        percentage: number | null;
        accept?: () => Promise<void>;
      } | null>;
    },
  ) {
    mockState.readerProps = props;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.readerBack = 'true';
    button.textContent = 'Close reader';
    button.addEventListener('click', () => props.onBack());
    anchor.before(button);
    return {
      $destroy() {
        if (mockState.readerProps === props) mockState.readerProps = null;
        button.remove();
      },
    };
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
    expect(columnsForLibraryWidth(380, 'grid', 32)).toBe(1);
    expect(columnsForLibraryWidth(520, 'grid', 32)).toBe(2);
    expect(columnsForLibraryWidth(720, 'grid', 32)).toBe(3);
    expect(columnsForLibraryWidth(768, 'grid', 32)).toBe(3);
    expect(columnsForLibraryWidth(976, 'grid', 32)).toBe(4);
    expect(columnsForLibraryWidth(1024, 'grid', 32)).toBe(5);
  });
});

describe('columnsForWidth, rowHeightFor, and resultsContainerHeight', () => {
  it('selects responsive column counts for grid mode and single column for list mode', () => {
    expect(columnsForWidth(360, 'grid')).toBe(2);
    expect(columnsForWidth(640, 'grid')).toBe(3);
    expect(columnsForWidth(768, 'grid')).toBe(4);
    expect(columnsForWidth(1024, 'grid')).toBe(5);
    expect(columnsForWidth(1280, 'list')).toBe(1);
    expect(columnsForWidth(360, 'list')).toBe(1);
  });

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
    delete (document as { activeElement?: unknown }).activeElement;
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

    try {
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

      const results = stage.querySelector<HTMLElement>('#library-results')!;
      expect((results.firstElementChild as HTMLElement).style.height).toBe('160px');

      const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
      const getBoundingClientRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
      getComputedStyleSpy.mockClear();
      getBoundingClientRectSpy.mockClear();

      const firstCard = results.querySelector<HTMLElement>('[data-book-index="0"]')!;
      const cardsObserverCallback = observerCallbacks[1]!;
      cardsObserverCallback(
        [
          {
            target: firstCard,
            borderBoxSize: [{ blockSize: 272.4, inlineSize: 288 }],
            contentBoxSize: [{ blockSize: 272.4, inlineSize: 288 }],
            devicePixelContentBoxSize: [],
            contentRect: { height: 272.4, width: 288 } as DOMRectReadOnly,
          },
        ],
        {} as ResizeObserver,
      );
      await flushFrames();

      expect((results.firstElementChild as HTMLElement).style.height).toBe(
        `${273 + LIST_ROW_GAP_PX}px`,
      );
      expect(results.style.height).toBe(`${80 * (273 + LIST_ROW_GAP_PX)}px`);
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(getBoundingClientRectSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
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

    // Change window width to 1024px (5 columns) while #library-results is unmounted
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    document.documentElement.style.fontSize = '32px';

    host.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(host.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const remountedResults = host.querySelector<HTMLElement>('#library-results')!;
    expect((remountedResults.firstElementChild as HTMLElement).style.height).toBe(
      `${rowHeightFor(1024, 5, 'grid', 32, 1.067)}px`,
    );
  });

  it('evicts all cover blob URLs and suspends catalog collections on reader open, then restores intra-card scrollTop and runs calculateVirtualWindow once on close', async () => {
    const allDownloaded = buildBooks(200).map((book, i) => ({
      ...book,
      downloadStatus: 'available' as const,
      downloadPath: `books/book-${String(i).padStart(4, '0')}.epub`,
      fileSize: 2048,
    }));
    mockState.books = allDownloaded;

    let blobSeq = 0;
    const activeBlobs = new Set<string>();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:https://kavita.example.com/cover-${++blobSeq}`;
      activeBlobs.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      activeBlobs.delete(url);
    });

    const requestedCoverSeries: number[] = [];
    let stallQueuedCovers = false;
    const stalledResolvers: Array<() => void> = [];
    const parseFetchUrl = (input: RequestInfo | URL): URL => {
      const raw = String(input);
      const unwrapped = raw.startsWith('/__kavita__/')
        ? decodeURIComponent(raw.slice('/__kavita__/'.length))
        : raw;
      return new URL(unwrapped, 'https://kavita.example.com');
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = parseFetchUrl(input);
      if (
        url.pathname === '/api/Image/chapter-cover' ||
        url.pathname === '/api/Image/volume-cover' ||
        url.pathname === '/api/Image/series-cover'
      ) {
        const coverId = Number(
          url.searchParams.get('chapterId') ??
            url.searchParams.get('volumeId') ??
            url.searchParams.get('seriesId'),
        );
        requestedCoverSeries.push(coverId);
        if (stallQueuedCovers) {
          await new Promise<void>((resolve) => {
            stalledResolvers.push(resolve);
          });
        }
        return {
          ok: true,
          status: 200,
          type: 'basic',
          headers: new Headers({ 'Content-Type': 'image/png' }),
          blob: async () => new Blob([`cover-${coverId}`], { type: 'image/png' }),
          json: async () => ({}),
        } as unknown as Response;
      }
      if (url.pathname === '/api/Series/v2') {
        return {
          ok: false,
          status: 500,
          type: 'basic',
          headers: new Headers(),
          json: async () => [],
          blob: async () => new Blob(),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        type: 'basic',
        headers: new Headers(),
        json: async () => ({}),
        blob: async () => new Blob(),
      } as unknown as Response;
    });

    // Enable online cover fetching while still keeping initial offline mount deterministic
    const { Network } = await import('@capacitor/network');
    const networkListeners: Array<(s: { connected: boolean; connectionType: string }) => void> = [];
    vi.mocked(Network.addListener).mockImplementation((async (
      event: string,
      cb: (s: { connected: boolean; connectionType: string }) => void,
    ) => {
      if (event === 'networkStatusChange') networkListeners.push(cb);
      return { remove: async () => {} };
    }) as typeof Network.addListener);

    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 1024 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 800 });
    let stageScrollTop = 0;
    let stageScrollHeight = 0;
    Object.defineProperty(stage, 'scrollHeight', {
      configurable: true,
      get: () => {
        if (!stage.querySelector('main')) return 0;
        const grid = stage.querySelector<HTMLElement>('#library-results');
        const parsed = grid ? Number.parseFloat(grid.style.height) || 0 : 0;
        stageScrollHeight = 220 + parsed + 64;
        return stageScrollHeight;
      },
    });
    Object.defineProperty(stage, 'scrollTop', {
      configurable: true,
      get: () => stageScrollTop,
      set: (value: number) => {
        const max = Math.max(0, stage.scrollHeight - 800);
        stageScrollTop = Math.max(0, Math.min(value, max));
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
        const top = 220 - stageScrollTop;
        return {
          top,
          left: 0,
          right: 1024,
          bottom: top + 16000,
          width: 1024,
          height: 16000,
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

    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
      expect(networkListeners.length).toBeGreaterThan(0);
    });
    await flushFrames();

    for (const cb of networkListeners) cb({ connected: true, connectionType: 'wifi' });
    await vi.waitFor(() => {
      expect(activeBlobs.size).toBeGreaterThan(0);
    });

    // Scroll deep into the library: row 12 (books 60..64) + 132px intra-card offset
    const rowHeight = rowHeightFor(1024, 5, 'grid', 16, 1.067); // 428px
    const savedScrollTop = 220 + 12 * rowHeight + 132;
    stageScrollTop = savedScrollTop;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();
    await vi.waitFor(() => {
      expect(activeBlobs.size).toBeGreaterThan(20);
    });

    // Open filter panel, then stall new cover loads and scroll slightly to queue cover requests before opening reader
    const filterToggle = stage.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-filter-panel"]',
    )!;
    filterToggle.click();
    await tick();

    stallQueuedCovers = true;
    requestedCoverSeries.length = 0;
    stageScrollTop = 220 + 18 * rowHeight + 132;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();
    await vi.waitFor(() => {
      expect(requestedCoverSeries.length).toBe(6);
    });

    const blobsBeforeReader = activeBlobs.size;
    expect(blobsBeforeReader).toBeGreaterThan(20);
    revokeSpy.mockClear();

    const targetScrollBeforeOpen = stageScrollTop;
    const card92Button = stage.querySelector<HTMLButtonElement>(
      '[data-book-index="92"] [data-book-open]',
    )!;
    expect(card92Button).not.toBeNull();

    const normalizeSpy = vi.spyOn(LibrarySearchModule, 'normalizeLibrarySearch');
    const uniqueValuesSpy = vi.spyOn(LibrarySearchModule, 'collectUniqueSortedValues');
    normalizeSpy.mockClear();
    uniqueValuesSpy.mockClear();

    card92Button.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    });

    // Simulate .app-stage collapsing its scrollHeight when <main> unmounts
    stage.scrollTop = 0;
    expect(stage.scrollTop).toBe(0);

    // Every populated cover blob URL must be revoked during reading (0 retained blobs),
    // and queued cover requests beyond concurrency=6 must have been cancelled via retain(new Set())
    expect(activeBlobs.size).toBe(0);
    expect(revokeSpy).toHaveBeenCalledTimes(blobsBeforeReader);
    while (stalledResolvers.length > 0) stalledResolvers.shift()?.();
    await tick();
    await Promise.resolve();
    expect(requestedCoverSeries.length).toBe(6);
    expect(activeBlobs.size).toBe(0);
    expect(normalizeSpy).not.toHaveBeenCalled();
    expect(uniqueValuesSpy).not.toHaveBeenCalled();

    // Resume normal cover fetches and spy on calculateVirtualWindow + focus before closing reader
    stallQueuedCovers = false;
    requestedCoverSeries.length = 0;
    const calcWindowSpy = vi.spyOn(VirtualizationModule, 'calculateVirtualWindow');
    calcWindowSpy.mockClear();
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    focusSpy.mockClear();

    stage.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    // Exact intra-card scrollTop restored, calculateVirtualWindow called once at saved offset
    expect(stage.scrollTop).toBe(targetScrollBeforeOpen);
    expect(calcWindowSpy).toHaveBeenCalledTimes(1);
    expect(calcWindowSpy.mock.calls[0]?.[3]).toBe(targetScrollBeforeOpen - 220);

    // Reopened card focused with preventScroll: true
    const reopenedCardBtn = stage.querySelector<HTMLButtonElement>(
      '[data-book-index="92"] [data-book-open]',
    )!;
    expect(document.activeElement).toBe(reopenedCardBtn);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Covers reloaded strictly for the visible window rows (rows 16..22 -> series 81..115), never row 0
    await vi.waitFor(() => {
      expect(requestedCoverSeries.length).toBeGreaterThan(0);
    });
    expect(requestedCoverSeries.every((id) => id >= 81 && id <= 115)).toBe(true);
    expect(requestedCoverSeries.includes(1)).toBe(false);
  });

  it('defers reactive books mutations during page turns and keeps clamped scrollTop + focuses nearest neighbor when hideCompleted hides a finished book', async () => {
    const catalog = buildBooks(21).map((book, i) => ({
      ...book,
      pages: 100,
      pagesRead: 20,
      downloadStatus: 'available' as const,
      downloadPath: `books/book-${String(i).padStart(4, '0')}.epub`,
      fileSize: 2048,
    }));
    mockState.books = catalog;
    mockState.preferences = new Map([['libraryHideCompleted', 'true']]);

    const { Network } = await import('@capacitor/network');
    const networkListeners: Array<(s: { connected: boolean; connectionType: string }) => void> = [];
    vi.mocked(Network.addListener).mockImplementation((async (
      event: string,
      cb: (s: { connected: boolean; connectionType: string }) => void,
    ) => {
      if (event === 'networkStatusChange') networkListeners.push(cb);
      return { remove: async () => {} };
    }) as typeof Network.addListener);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const raw = String(input);
      const unwrapped = raw.startsWith('/__kavita__/')
        ? decodeURIComponent(raw.slice('/__kavita__/'.length))
        : raw;
      const url = new URL(unwrapped, 'https://kavita.example.com');
      if (url.pathname === '/api/Reader/get-progress') {
        return new Response(
          JSON.stringify({
            volumeId: 21,
            chapterId: 21,
            pageNum: 100,
            seriesId: 21,
            libraryId: 1,
            bookScrollId: '//body/p[99]',
            lastModifiedUtc: '2026-06-01T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/Series/v2') {
        return new Response('[]', { status: 500 });
      }
      return new Response('{}', { status: 500 });
    });

    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 360 }); // 2 columns -> 11 rows
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 600 });
    let stageScrollTop = 0;
    Object.defineProperty(stage, 'scrollHeight', {
      configurable: true,
      get: () => {
        if (!stage.querySelector('main')) return 0;
        const grid = stage.querySelector<HTMLElement>('#library-results');
        const parsed = grid ? Number.parseFloat(grid.style.height) || 0 : 0;
        return 200 + parsed;
      },
    });
    Object.defineProperty(stage, 'scrollTop', {
      configurable: true,
      get: () => stageScrollTop,
      set: (value: number) => {
        const max = Math.max(0, stage.scrollHeight - 600);
        stageScrollTop = Math.max(0, Math.min(value, max));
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
          right: 360,
          bottom: 600,
          width: 360,
          height: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.id === 'library-results') {
        const top = 200 - stageScrollTop;
        return {
          top,
          left: 0,
          right: 360,
          bottom: top + 5000,
          width: 360,
          height: 5000,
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

    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
      expect(networkListeners.length).toBeGreaterThan(0);
    });
    await flushFrames();

    // Scroll all the way to bottom (11 rows for 21 books in 2 columns)
    const rowHeight = rowHeightFor(360, 2, 'grid', 16, 1.067);
    const initialResultsHeight = resultsContainerHeight(11 * rowHeight, 'grid');
    const bottomScrollTop = 200 + initialResultsHeight - 600;
    stage.scrollTop = bottomScrollTop;
    stage.dispatchEvent(new Event('scroll'));
    await flushFrames();

    // First verify deferred page-turn progress applies on exit: open book-0019 (20%), read to 75%, close
    const card19Btn = stage.querySelector<HTMLButtonElement>(
      '[data-book-index="19"] [data-book-open]',
    )!;
    expect(card19Btn).not.toBeNull();
    card19Btn.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    });
    stage.scrollTop = 0;

    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/4!/4/75)',
      xpath: '//body/p[75]',
      href: 'chapter-4.xhtml',
      percentage: 0.75,
      spineIndex: 74,
      pageIndex: 74,
      pageCount: 100,
    });
    await vi.waitFor(() => {
      expect(DatabaseModule.saveLocalProgress).toHaveBeenCalledTimes(1);
    });

    stage.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const updatedCard19Progress = stage.querySelector<HTMLElement>(
      '[data-book-index="19"] [role="progressbar"]',
    );
    expect(updatedCard19Progress?.getAttribute('aria-valuenow')).toBe('75');

    // Now open the final book (book-0020 at index 20), turn pages without mutating reactive catalog,
    // finish via sync (100/100), and verify hideCompleted clamps scrollTop and focuses neighbor
    const finalCardBtn = stage.querySelector<HTMLButtonElement>(
      '[data-book-index="20"] [data-book-open]',
    )!;
    expect(finalCardBtn).not.toBeNull();
    finalCardBtn.click();

    await vi.waitFor(() => {
      expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    });
    stage.scrollTop = 0;

    const normalizeSpy = vi.spyOn(LibrarySearchModule, 'normalizeLibrarySearch');
    normalizeSpy.mockClear();

    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/2!/4/2)',
      xpath: '//body/p[2]',
      href: 'chapter-2.xhtml',
      percentage: 0.5,
      spineIndex: 49,
      pageIndex: 49,
      pageCount: 100,
    });
    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/8!/4/80)',
      xpath: '//body/p[80]',
      href: 'chapter-5.xhtml',
      percentage: 0.8,
      spineIndex: 79,
      pageIndex: 79,
      pageCount: 100,
    });
    await vi.waitFor(() => {
      expect(DatabaseModule.saveLocalProgress).toHaveBeenCalledTimes(3);
    });
    expect(normalizeSpy).not.toHaveBeenCalled();

    // Syncing a completed book state (100/100) while inside the reader also defers reactive recomputation until exit
    for (const cb of networkListeners) cb({ connected: true, connectionType: 'wifi' });
    const synced = await mockState.readerProps!.onSyncLatest!(true);
    expect(synced?.accept).toBeTypeOf('function');
    await synced!.accept!();
    expect(normalizeSpy).not.toHaveBeenCalled();

    const calcWindowSpy = vi.spyOn(VirtualizationModule, 'calculateVirtualWindow');
    calcWindowSpy.mockClear();
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    focusSpy.mockClear();

    // Exit reader: book-0020 is now 100/100 completed and hidden by hideCompleted (20 books = 10 rows)
    stage.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    expect(stage.textContent).toContain('20 of 21 books');
    expect(stage.querySelector('[data-book-id="book-0020"]')).toBeNull();

    const clampedExpectedScrollTop = 200 + resultsContainerHeight(10 * rowHeight, 'grid') - 600;
    expect(stage.scrollTop).toBe(clampedExpectedScrollTop);
    expect(stage.scrollTop).toBeGreaterThan(0);
    expect(calcWindowSpy).toHaveBeenCalledTimes(1);

    // Nearest rendered neighbor (book-0019 at index 19) receives focus with preventScroll: true
    const neighborBtn = stage.querySelector<HTMLButtonElement>(
      '[data-book-index="19"] [data-book-open]',
    )!;
    expect(document.activeElement).toBe(neighborBtn);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('preserves newer relocation progress after an older save failure and drains held writes across immediate close/reopen', async () => {
    const catalog = buildBooks(4).map((book, i) => ({
      ...book,
      pages: 100,
      pagesRead: 20,
      downloadStatus: 'available' as const,
      downloadPath: `books/book-${String(i).padStart(4, '0')}.epub`,
      fileSize: 2048,
    }));
    mockState.books = catalog;

    const savedStates = new Map<string, DatabaseModule.StoredReadingState>();
    vi.mocked(DatabaseModule.getReadingState).mockImplementation(
      async (bookId: string) => savedStates.get(bookId) ?? null,
    );

    let rejectOlder60: ((reason?: unknown) => void) | null = null;
    let resolveHeld75: (() => void) | null = null;
    let held75Entered = false;

    vi.mocked(DatabaseModule.saveLocalProgress).mockImplementation(
      async (book, cfi, xpath, percentage) => {
        if (book.id === 'book-0000' && percentage === 0.6) {
          await new Promise<void>((_, reject) => {
            rejectOlder60 = reject;
          });
          return;
        }
        if (book.id === 'book-0000' && percentage === 0.9) {
          throw new Error('transient disk write error');
        }
        if (book.id === 'book-0001' && percentage === 0.75) {
          held75Entered = true;
          await new Promise<void>((resolve) => {
            resolveHeld75 = resolve;
          });
        }
        savedStates.set(book.id, {
          cfi,
          xpath,
          percentage,
          localUpdatedAt: '2026-06-01T00:00:00.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 1,
        });
      },
    );

    const stage = document.createElement('div');
    stage.className = 'app-stage';
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 800 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => 600 });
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

    // Part 1: Older relocation failure after a newer relocation was emitted
    stage.querySelector<HTMLButtonElement>('[data-book-index="0"] [data-book-open]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    });

    // Establish initial in-session progress at 40%
    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/2!/4/40)',
      xpath: '//body/p[40]',
      href: 'chapter-1.xhtml',
      percentage: 0.4,
      spineIndex: 39,
      pageIndex: 39,
      pageCount: 100,
    });
    await vi.waitFor(() => {
      expect(savedStates.get('book-0000')?.percentage).toBe(0.4);
    });

    // Emit older relocation (60%, held in saveLocalProgress) followed immediately by newer relocation (85%)
    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/4!/4/60)',
      xpath: '//body/p[60]',
      href: 'chapter-2.xhtml',
      percentage: 0.6,
      spineIndex: 59,
      pageIndex: 59,
      pageCount: 100,
    });
    await vi.waitFor(() => {
      expect(rejectOlder60).not.toBeNull();
    });
    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/6!/4/85)',
      xpath: '//body/p[85]',
      href: 'chapter-3.xhtml',
      percentage: 0.85,
      spineIndex: 84,
      pageIndex: 84,
      pageCount: 100,
    });

    // Reject the older 60% write after 85% has already been queued; 85% must still persist and win
    rejectOlder60!(new Error('older write rejected'));
    await vi.waitFor(() => {
      expect(savedStates.get('book-0000')?.percentage).toBe(0.85);
    });

    // Also verify a failing save (90%) does not roll back the previously committed 85% deferred entry
    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/8!/4/90)',
      xpath: '//body/p[90]',
      href: 'chapter-4.xhtml',
      percentage: 0.9,
      spineIndex: 89,
      pageIndex: 89,
      pageCount: 100,
    });
    await vi.waitFor(() => {
      expect(DatabaseModule.saveLocalProgress).toHaveBeenCalledTimes(4);
    });

    stage.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const book0Progress = stage.querySelector<HTMLElement>(
      '[data-book-index="0"] [role="progressbar"]',
    );
    expect(book0Progress?.getAttribute('aria-valuenow')).toBe('85');

    // Part 2: Immediate close/reopen with a held write
    stage.querySelector<HTMLButtonElement>('[data-book-index="1"] [data-book-open]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    });

    mockState.readerProps!.onRelocated!({
      cfi: 'epubcfi(/6/4!/4/75)',
      xpath: '//body/p[75]',
      href: 'chapter-4.xhtml',
      percentage: 0.75,
      spineIndex: 74,
      pageIndex: 74,
      pageCount: 100,
    });
    await vi.waitFor(() => {
      expect(held75Entered).toBe(true);
      expect(resolveHeld75).not.toBeNull();
    });

    // Trigger close while saveLocalProgress(75%) is still held
    stage.querySelector<HTMLButtonElement>('[data-reader-back]')!.click();
    await tick();
    await Promise.resolve();

    // Reader stays open waiting for the held save rather than clearing and exposing stale progress
    expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    expect(stage.querySelector('#library-results')).toBeNull();

    // Release the held write, then immediately reopen as soon as the library card mounts
    resolveHeld75!();
    await vi.waitFor(() => {
      expect(stage.querySelector('#library-results article')).not.toBeNull();
    });
    await flushFrames();

    const book1Progress = stage.querySelector<HTMLElement>(
      '[data-book-index="1"] [role="progressbar"]',
    );
    expect(book1Progress?.getAttribute('aria-valuenow')).toBe('75');

    stage.querySelector<HTMLButtonElement>('[data-book-index="1"] [data-book-open]')!.click();
    await vi.waitFor(() => {
      expect(stage.querySelector('[data-reader-back]')).not.toBeNull();
    });
    expect(mockState.readerProps?.initialCfi).toBe('epubcfi(/6/4!/4/75)');
    expect(mockState.readerProps?.initialPercentage).toBe(0.75);
  });
});
