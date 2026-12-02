// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReaderSearchBatch, ReaderSearchCursor, ReaderSearchResult } from '../reader/search';
import type * as ReaderSessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  TocItem,
} from '../reader/session';

const {
  createMockSpineContentHook,
  sessionMock,
  getPreferencesMock,
  setPreferencesMock,
  epubHarness,
} = vi.hoisted(() => {
  type HookTask = (...args: unknown[]) => unknown;
  function createMockSpineContentHook() {
    const tasks: HookTask[] = [];
    return {
      register(...entries: unknown[]) {
        for (const entry of entries) {
          if (typeof entry === 'function') tasks.push(entry as HookTask);
          else if (Array.isArray(entry)) {
            for (const nested of entry) {
              if (typeof nested === 'function') tasks.push(nested as HookTask);
            }
          }
        }
      },
      deregister(fn: HookTask) {
        const index = tasks.indexOf(fn);
        if (index >= 0) tasks.splice(index, 1);
      },
      list() {
        return tasks;
      },
      async trigger(...args: unknown[]) {
        const promises: Promise<unknown>[] = [];
        for (const task of tasks) {
          const result = task(...args);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            promises.push(Promise.resolve(result));
          }
        }
        return Promise.all(promises);
      },
      clear() {
        tasks.length = 0;
        return tasks;
      },
    };
  }

  const epubHarness = {
    useRealReaderSession: false,
    spineContentHook: createMockSpineContentHook(),
    sections: [] as Array<{
      href: string;
      index: number;
      document?: Document | undefined;
      load: ReturnType<typeof vi.fn>;
      cfiFromRange: ReturnType<typeof vi.fn>;
      unload: ReturnType<typeof vi.fn>;
    }>,
    rendition: {
      hooks: { content: { register: vi.fn() } },
      on: vi.fn(),
      off: vi.fn(),
      started: Promise.resolve(),
      themes: { register: vi.fn(), select: vi.fn() },
      annotations: { highlight: vi.fn(), remove: vi.fn() },
      display: vi.fn(async () => {}),
      next: vi.fn(async () => {}),
      prev: vi.fn(async () => {}),
      resize: vi.fn(),
      destroy: vi.fn(),
      location: undefined as { start: { cfi: string; href: string; index: number } } | undefined,
      currentLocation: undefined as (() => unknown) | undefined,
    },
  };
  const sessionMock = {
    onLocation: null as
      | ((
          location: ReaderLocation,
          origin: ReaderLocationOrigin,
          returnTarget?: ReaderLinkReturnTarget,
        ) => void)
      | null,
    onTap: null as ((zone: 'previous' | 'center' | 'next') => void) | null,
    onSelection: null as ((selection: { cfi: string; text: string } | null) => void) | null,
    onKeyboardNavigation: null as ((event: KeyboardEvent) => void) | null,
    toc: [] as TocItem[],
    locationGeneration: 0,
    settledCfi: 'origin-cfi',
    viewportCfi: 'origin-cfi',
    activeHighlightCfi: null as string | null,
    open: vi.fn(),
    tableOfContents: vi.fn(() => sessionMock.toc),
    updateHighlights: vi.fn(),
    setSearchHighlight: vi.fn((cfi: string | null) => {
      sessionMock.activeHighlightCfi = cfi;
    }),
    clearTextSelection: vi.fn(),
    currentLocationGeneration: vi.fn(() => sessionMock.locationGeneration),
    cancelLocationOperation: vi.fn((generation?: number) => {
      if (generation !== undefined && generation !== sessionMock.locationGeneration) {
        return false;
      }
      sessionMock.locationGeneration += 1;
      sessionMock.viewportCfi = sessionMock.settledCfi;
      return true;
    }),
    search: vi.fn(),
    displayCfi: vi.fn<
      (_cfi: string, _origin?: 'navigation' | 'search' | boolean) => Promise<boolean>
    >(async () => true),
    display: vi.fn<(_href: string, _origin?: 'navigation' | 'search' | boolean) => Promise<void>>(
      async () => {},
    ),
    next: vi.fn(async () => {}),
    previous: vi.fn(async () => {}),
    applyAppearance: vi.fn(),
    destroy: vi.fn(),
  };
  return {
    createMockSpineContentHook,
    sessionMock,
    getPreferencesMock: vi.fn(async () => new Map<string, string>()),
    setPreferencesMock: vi.fn<(_batch: Map<string, string>) => Promise<void>>(async () => {}),
    epubHarness,
  };
});

vi.mock('epubjs', async (importOriginal) => ({
  ...(await importOriginal()),
  default: vi.fn(() => ({
    renderTo: vi.fn(() => epubHarness.rendition),
    destroy: vi.fn(),
    load: vi.fn(async () => document.implementation.createHTMLDocument('loaded')),
    packaging: { navPath: '', ncxPath: '' },
    navigation: {
      toc: [
        { label: 'Chapter 1', href: 'chapter-1.xhtml', subitems: [] },
        { label: 'Chapter 2', href: 'chapter-2.xhtml', subitems: [] },
      ],
    },
    spine: {
      hooks: { content: epubHarness.spineContentHook },
      spineItems: epubHarness.sections,
      each: (callback: (section: (typeof epubHarness.sections)[number]) => void) => {
        epubHarness.sections.forEach(callback);
      },
      get: (target?: string | number) => {
        if (typeof target === 'number') return epubHarness.sections[target] ?? null;
        if (typeof target === 'string') {
          return (
            epubHarness.sections.find((s) => s.href === target) ?? epubHarness.sections[0] ?? null
          );
        }
        return epubHarness.sections[0] ?? null;
      },
    },
  })),
}));

vi.mock('../database/database', () => ({
  getPreferences: getPreferencesMock,
  setPreferences: setPreferencesMock,
}));

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof ReaderSessionModule>();
  class DelegatingReaderSession {
    constructor(bookUrl: string) {
      if (epubHarness.useRealReaderSession) {
        return new actual.ReaderSession(bookUrl) as unknown as DelegatingReaderSession;
      }
    }
    open(
      _target: HTMLElement,
      _cfi: string | null,
      _xpath: string | null,
      _percentage: number | null,
      _appearance: unknown,
      onLocation: NonNullable<typeof sessionMock.onLocation>,
      onTap: NonNullable<typeof sessionMock.onTap>,
      onSelection?: NonNullable<typeof sessionMock.onSelection>,
      onKeyboardNavigation?: NonNullable<typeof sessionMock.onKeyboardNavigation>,
      _onIllustration?: unknown,
    ): Promise<void> {
      sessionMock.onLocation = onLocation;
      sessionMock.onTap = onTap;
      sessionMock.onSelection = onSelection ?? null;
      sessionMock.onKeyboardNavigation = onKeyboardNavigation ?? null;
      return sessionMock.open();
    }
    tableOfContents = sessionMock.tableOfContents;
    updateHighlights = sessionMock.updateHighlights;
    setSearchHighlight = sessionMock.setSearchHighlight;
    clearTextSelection = sessionMock.clearTextSelection;
    currentLocationGeneration = sessionMock.currentLocationGeneration;
    cancelLocationOperation = sessionMock.cancelLocationOperation;
    search = sessionMock.search;
    searchBatch = sessionMock.search;
    displayCfi = sessionMock.displayCfi;
    display = sessionMock.display;
    next = sessionMock.next;
    previous = sessionMock.previous;
    applyAppearance = sessionMock.applyAppearance;
    destroy = sessionMock.destroy;
  }
  return {
    ...actual,
    ReaderSession: DelegatingReaderSession,
  };
});

import Reader from './Reader.svelte';
import { setLocalePreference } from '../i18n/index.svelte';

function makeResult(index: number, query = 'Harbor', sectionIndex = 0): ReaderSearchResult {
  const excerpt = `Excerpt ${index + 1} with ${query} beside <img src=x onerror=alert(1)>`;
  return {
    cfi: `epubcfi(/6/${(sectionIndex + 1) * 2}!/4/2/${index + 1}:0)`,
    excerpt,
    segments: [
      { text: `Excerpt ${index + 1} with `, match: false },
      { text: query, match: true },
      { text: ' beside <img src=x onerror=alert(1)>', match: false },
    ],
    href: `chapter-${sectionIndex + 1}.xhtml`,
    spineIndex: sectionIndex,
  };
}

function makeLocation(cfi: string, href = 'chapter-1.xhtml', spineIndex = 0): ReaderLocation {
  return {
    cfi,
    xpath: `//body/DocFragment[${spineIndex + 1}]/body/p[1]`,
    href,
    percentage: 0.15,
    spineIndex,
    pageIndex: 1,
    pageCount: 10,
  };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

describe('Reader search workflow and floating match bar', () => {
  let target: HTMLDivElement;
  let component: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    if (!Element.prototype.animate) {
      Element.prototype.animate = () => {
        const animation = {
          onfinish: null as (() => void) | null,
          cancel: () => {},
          finish: () => animation.onfinish?.(),
        };
        queueMicrotask(() => animation.onfinish?.());
        return animation as unknown as Animation;
      };
    }
    sessionMock.onLocation = null;
    epubHarness.useRealReaderSession = false;
    epubHarness.spineContentHook = createMockSpineContentHook();
    epubHarness.sections.length = 0;
    epubHarness.rendition.location = undefined;
    epubHarness.rendition.currentLocation = undefined;
    sessionMock.onTap = null;
    sessionMock.onSelection = null;
    sessionMock.onKeyboardNavigation = null;
    sessionMock.locationGeneration = 0;
    sessionMock.settledCfi = 'origin-cfi';
    sessionMock.viewportCfi = 'origin-cfi';
    sessionMock.activeHighlightCfi = null;
    sessionMock.toc = [
      { label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] },
      { label: 'Chapter 2', href: 'chapter-2.xhtml', children: [] },
      { label: 'Chapter 3', href: 'chapter-3.xhtml', children: [] },
    ];
    sessionMock.open.mockResolvedValue(undefined);
    sessionMock.setSearchHighlight.mockImplementation((cfi: string | null) => {
      sessionMock.activeHighlightCfi = cfi;
    });
    sessionMock.currentLocationGeneration.mockImplementation(() => sessionMock.locationGeneration);
    sessionMock.cancelLocationOperation.mockImplementation((generation?: number) => {
      if (generation !== undefined && generation !== sessionMock.locationGeneration) {
        return false;
      }
      sessionMock.locationGeneration += 1;
      sessionMock.viewportCfi = sessionMock.settledCfi;
      return true;
    });
    sessionMock.displayCfi.mockImplementation(
      async (cfi: string, origin: 'navigation' | 'search' | boolean = true) => {
        sessionMock.locationGeneration += 1;
        sessionMock.settledCfi = cfi;
        sessionMock.viewportCfi = cfi;
        const resolvedOrigin: ReaderLocationOrigin =
          origin === 'search' ? 'search' : origin ? 'navigation' : 'restore';
        sessionMock.onLocation?.(makeLocation(cfi, 'chapter-2.xhtml', 1), resolvedOrigin);
        return true;
      },
    );
    sessionMock.display.mockImplementation(
      async (href: string, origin: 'navigation' | 'search' | boolean = true) => {
        sessionMock.locationGeneration += 1;
        const nextCfi = `fallback-${href}`;
        sessionMock.settledCfi = nextCfi;
        sessionMock.viewportCfi = nextCfi;
        const resolvedOrigin: ReaderLocationOrigin =
          origin === 'search' ? 'search' : origin ? 'navigation' : 'restore';
        sessionMock.onLocation?.(makeLocation(nextCfi, href, 0), resolvedOrigin);
      },
    );
    sessionMock.next.mockImplementation(async () => {
      sessionMock.locationGeneration += 1;
    });
    sessionMock.previous.mockImplementation(async () => {
      sessionMock.locationGeneration += 1;
    });

    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(() => {
    if (component) {
      unmount(component);
      component = null;
    }
    target.remove();
    setLocalePreference('system');
  });

  async function openSearchPanel(): Promise<void> {
    const reveal = target.querySelector<HTMLButtonElement>('.reader-top-reveal');
    reveal?.click();
    flushSync();
    const searchBtn = target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]');
    searchBtn?.click();
    await flushAsync();
  }

  it('renders <mark> highlights without HTML injection, steps matches, reopens focused row on 1 / N, and returns with href fallback without syncing transient jumps to Kavita', async () => {
    const onRelocated = vi.fn();
    const backHandlers: Array<() => boolean> = [];

    const results = [
      makeResult(0, 'Harbor', 0),
      makeResult(1, 'harbor', 1),
      makeResult(2, 'HARBOR', 2),
    ];
    sessionMock.search.mockResolvedValueOnce({
      results,
      scannedChapters: 3,
      skippedChapters: 0,
      totalChapters: 3,
      nextCursor: null,
    } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-1',
        title: 'Test Book',
        onBack: vi.fn(),
        onRelocated,
        registerBackHandler: (handler) => {
          backHandlers.push(handler);
          return () => {
            backHandlers.length = 0;
          };
        },
      },
    });
    await flushAsync();

    // Reader starts on pre-search origin location.
    sessionMock.onLocation?.(makeLocation('origin-cfi', 'origin.xhtml', 0), 'restore');
    flushSync();

    await openSearchPanel();

    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    // Semantic <mark> tags rendered and hostile HTML kept as literal text.
    const marks = target.querySelectorAll('#reader-search mark.reader-search-excerpt-match');
    expect(marks).toHaveLength(3);
    expect(marks[0]?.textContent).toBe('Harbor');
    expect(target.querySelector('#reader-search img')).toBeNull();

    // Selecting result #1 navigates to CFI, sets transient highlight, closes dialog, and shows match bar.
    const resultButtons = target.querySelectorAll<HTMLButtonElement>(
      '[data-reader-focus="search-result"]',
    );
    resultButtons[0]?.click();
    await flushAsync();

    expect(target.querySelector('#reader-search')).toBeNull();
    expect(sessionMock.displayCfi).toHaveBeenCalledWith(results[0]!.cfi, 'search');
    expect(sessionMock.setSearchHighlight).toHaveBeenLastCalledWith(results[0]!.cfi);

    const matchBar = target.querySelector<HTMLElement>('[data-reader-search-bar]');
    expect(matchBar).not.toBeNull();
    expect(matchBar?.classList.contains('hidden')).toBe(false);

    // Tap zones are NOT inert while the non-modal match bar is visible.
    const tapZones = target.querySelector<HTMLElement>('.tap-zones');
    expect(tapZones?.inert).toBeFalsy();

    const prevBtn = matchBar!.querySelector<HTMLButtonElement>(
      '[aria-label="Previous search match"]',
    )!;
    const counterBtn = matchBar!.querySelector<HTMLButtonElement>('.reader-search-bar-counter')!;
    const nextBtn = matchBar!.querySelector<HTMLButtonElement>('[aria-label="Next search match"]')!;
    const returnBtn = matchBar!.querySelector<HTMLButtonElement>(
      '[aria-label="Return to page before search"]',
    )!;
    const closeBtn = matchBar!.querySelector<HTMLButtonElement>(
      '[aria-label="Close search match bar"]',
    )!;

    expect(prevBtn).toBeTruthy();
    expect(counterBtn.textContent?.trim()).toBe('1 / 3');
    expect(nextBtn).toBeTruthy();
    expect(returnBtn.disabled).toBe(false);
    expect(closeBtn).toBeTruthy();

    // Stepping Next and Previous moves active highlight and updates 1 / N without erasing origin or syncing to Kavita.
    nextBtn.click();
    await flushAsync();
    expect(counterBtn.textContent?.trim()).toBe('2 / 3');
    expect(sessionMock.setSearchHighlight).toHaveBeenLastCalledWith(results[1]!.cfi);

    prevBtn.click();
    await flushAsync();
    expect(counterBtn.textContent?.trim()).toBe('1 / 3');
    expect(sessionMock.setSearchHighlight).toHaveBeenLastCalledWith(results[0]!.cfi);

    nextBtn.click();
    await flushAsync();
    expect(counterBtn.textContent?.trim()).toBe('2 / 3');

    // Tapping 2 / 3 reopens search dialog and focuses the active result entry (index 1).
    counterBtn.click();
    await flushAsync();
    const reopenedDialog = target.querySelector<HTMLElement>('#reader-search');
    expect(reopenedDialog).not.toBeNull();
    const activeRow = reopenedDialog!.querySelector<HTMLButtonElement>(
      '[data-reader-focus="search-result"][data-reader-focus-id="1"]',
    )!;
    expect(activeRow.getAttribute('aria-current')).toBe('true');
    expect(document.activeElement).toBe(activeRow);

    // Android Back first closes the reopened search panel while preserving the match bar.
    expect(backHandlers[0]?.()).toBe(true);
    await flushAsync();
    expect(target.querySelector('#reader-search')).toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).not.toBeNull();

    // Make origin CFI fail on return to verify href fallback logic matching returnToLink.
    sessionMock.displayCfi.mockImplementationOnce(async () => false);
    returnBtn.click();
    await flushAsync();

    expect(sessionMock.displayCfi).toHaveBeenCalledWith('origin-cfi', 'search');
    expect(sessionMock.display).toHaveBeenCalledWith('origin.xhtml', 'search');
    expect(sessionMock.setSearchHighlight).toHaveBeenLastCalledWith(null);
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();

    // Transient search jumps and return never synced transient state to Kavita via onRelocated.
    expect(onRelocated).not.toHaveBeenCalled();
  });

  it('shows skipped-chapter truncation notice at 100 matches and appends the next batch on click', async () => {
    const firstBatch = Array.from({ length: 100 }, (_, i) => makeResult(i, 'Harbor', 0));
    const secondBatch = [makeResult(100, 'Harbor', 2), makeResult(101, 'Harbor', 3)];
    const resumeCursor: ReaderSearchCursor = { sectionIndex: 2, matchIndex: 0 };

    sessionMock.search
      .mockResolvedValueOnce({
        results: firstBatch,
        scannedChapters: 2,
        skippedChapters: 6,
        totalChapters: 8,
        nextCursor: resumeCursor,
      } satisfies ReaderSearchBatch)
      .mockResolvedValueOnce({
        results: secondBatch,
        scannedChapters: 6,
        skippedChapters: 0,
        totalChapters: 8,
        nextCursor: null,
      } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-2',
        title: 'Long Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAsync();
    await openSearchPanel();

    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(target.textContent).toContain('6 chapters skipped');
    expect(target.textContent).toContain('6 chapters remain unsearched');

    const loadMoreBtn = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="search-more"]',
    )!;
    expect(loadMoreBtn.textContent?.trim()).toBe('Search remaining chapters');

    loadMoreBtn.focus();
    loadMoreBtn.click();
    await flushAsync();

    expect(sessionMock.search).toHaveBeenNthCalledWith(
      2,
      'Harbor',
      expect.any(AbortSignal),
      100,
      resumeCursor,
    );
    expect(target.querySelectorAll('[data-reader-focus="search-result"]')).toHaveLength(102);
    expect(target.querySelector('[data-reader-focus="search-more"]')).toBeNull();
    expect(target.textContent).toContain('102 matches shown.');
  });

  it('keeps continuation chapter counts cumulative across zero-match, sparse-match, and mid-chapter batches', async () => {
    const cursorAfterFirst: ReaderSearchCursor = { sectionIndex: 25, matchIndex: 0 };
    const cursorMidChapter: ReaderSearchCursor = { sectionIndex: 35, matchIndex: 2 };
    const cursorAfterThird: ReaderSearchCursor = { sectionIndex: 50, matchIndex: 0 };

    sessionMock.search
      .mockResolvedValueOnce({
        results: [],
        scannedChapters: 25,
        skippedChapters: 35,
        totalChapters: 60,
        nextCursor: cursorAfterFirst,
      } satisfies ReaderSearchBatch)
      .mockResolvedValueOnce({
        results: [makeResult(0, 'Harbor', 35), makeResult(1, 'Harbor', 35)],
        scannedChapters: 11,
        skippedChapters: 24,
        totalChapters: 60,
        nextCursor: cursorMidChapter,
      } satisfies ReaderSearchBatch)
      .mockResolvedValueOnce({
        results: [makeResult(2, 'Harbor', 35)],
        scannedChapters: 15,
        skippedChapters: 10,
        totalChapters: 60,
        nextCursor: cursorAfterThird,
      } satisfies ReaderSearchBatch)
      .mockResolvedValueOnce({
        results: [],
        scannedChapters: 10,
        skippedChapters: 0,
        totalChapters: 60,
        nextCursor: null,
      } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-cumulative',
        title: 'Large Anthology',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAsync();
    await openSearchPanel();

    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    // Zero-match chapter-bounded batch offers continuation instead of claiming the whole book has no matches.
    expect(target.textContent).toContain(
      'No matches found in 25 of 60 chapters (35 chapters skipped).',
    );
    expect(target.textContent).toContain(
      'Search paused after 25 of 60 chapters. 35 chapters remain unsearched.',
    );

    const loadMoreBtn = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="search-more"]',
    )!;
    loadMoreBtn.focus();
    loadMoreBtn.click();
    await flushAsync();

    // Batch 2 scanned 11 new chapters (25 + 11 = 36) and stopped mid-chapter 35.
    expect(target.textContent).toContain(
      '2 matches shown across 36 of 60 chapters (24 chapters skipped).',
    );
    expect(target.textContent).toContain(
      'Search paused after 2 matches (36 of 60 chapters). 24 chapters remain unsearched.',
    );
    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>('[data-reader-focus="search-more"]'),
    );

    // Batch 3 resumed mid-chapter 35 (cursor.matchIndex = 2) across 15 sections -> 14 newly scanned chapters (36 + 14 = 50).
    target.querySelector<HTMLButtonElement>('[data-reader-focus="search-more"]')!.click();
    await flushAsync();
    expect(target.textContent).toContain(
      '3 matches shown across 50 of 60 chapters (10 chapters skipped).',
    );

    // Batch 4 finishes final 10 chapters with 0 additional matches -> 3 total matches, banner gone, focus kept inside modal.
    target.querySelector<HTMLButtonElement>('[data-reader-focus="search-more"]')!.click();
    await flushAsync();
    expect(target.querySelector('[data-reader-focus="search-more"]')).toBeNull();
    expect(target.textContent).toContain('3 matches shown.');
    expect(document.activeElement).toBe(
      target.querySelector<HTMLButtonElement>(
        '[data-reader-focus="search-result"][data-reader-focus-id="2"]',
      ),
    );

    // Purely absent query across multiple batches shows "No matches found." only after final batch and returns focus to query input.
    sessionMock.search
      .mockResolvedValueOnce({
        results: [],
        scannedChapters: 25,
        skippedChapters: 15,
        totalChapters: 40,
        nextCursor: { sectionIndex: 25, matchIndex: 0 },
      } satisfies ReaderSearchBatch)
      .mockResolvedValueOnce({
        results: [],
        scannedChapters: 15,
        skippedChapters: 0,
        totalChapters: 40,
        nextCursor: null,
      } satisfies ReaderSearchBatch);

    input.value = 'NonexistentWord';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(target.textContent).toContain(
      'No matches found in 25 of 40 chapters (15 chapters skipped).',
    );
    const absentMoreBtn = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="search-more"]',
    )!;
    absentMoreBtn.focus();
    absentMoreBtn.click();
    await flushAsync();

    expect(target.querySelector('[data-reader-focus="search-more"]')).toBeNull();
    expect(target.textContent).toContain('No matches found.');
    expect(document.activeElement).toBe(input);
  });

  it('supports Escape dismissal and Android Back pre-search return without syncing transient state', async () => {
    const onRelocated = vi.fn();
    const backHandlers: Array<() => boolean> = [];
    const results = [makeResult(0, 'Harbor', 0), makeResult(1, 'Harbor', 1)];

    sessionMock.search.mockResolvedValue({
      results,
      scannedChapters: 2,
      skippedChapters: 0,
      totalChapters: 2,
      nextCursor: null,
    } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-3',
        title: 'Back Escape Book',
        onBack: vi.fn(),
        onRelocated,
        registerBackHandler: (handler) => {
          backHandlers.push(handler);
          return () => {
            backHandlers.length = 0;
          };
        },
      },
    });
    await flushAsync();

    sessionMock.onLocation?.(makeLocation('page-before-search', 'ch1.xhtml', 0), 'restore');
    flushSync();

    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();
    expect(target.querySelector('[data-reader-search-bar]')).not.toBeNull();

    // Escape dismisses the floating match bar even when focus is on a button inside the match bar.
    const counterBtn = target.querySelector<HTMLButtonElement>('.reader-search-bar-counter')!;
    counterBtn.focus();
    counterBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushAsync();

    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(sessionMock.setSearchHighlight).toHaveBeenLastCalledWith(null);
    expect(onRelocated).not.toHaveBeenCalled();

    // Open search again, select a result, and use Android Back to return to pre-search reading page.
    sessionMock.onLocation?.(makeLocation('second-origin-cfi', 'ch1.xhtml', 0), 'restore');
    flushSync();
    await openSearchPanel();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[1]?.click();
    await flushAsync();
    expect(target.querySelector('[data-reader-search-bar]')).not.toBeNull();

    sessionMock.displayCfi.mockClear();
    expect(backHandlers[0]?.()).toBe(true);
    await flushAsync();

    expect(sessionMock.displayCfi).toHaveBeenCalledWith('second-origin-cfi', 'search');
    expect(sessionMock.setSearchHighlight).toHaveBeenLastCalledWith(null);
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();
  });

  it('opens a modal alertdialog when stepping to an unavailable match and restores focus to the match bar on dismiss', async () => {
    const results = [makeResult(0, 'Harbor', 0), makeResult(1, 'Harbor', 1)];
    sessionMock.search.mockResolvedValueOnce({
      results,
      scannedChapters: 2,
      skippedChapters: 0,
      totalChapters: 2,
      nextCursor: null,
    } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-4',
        title: 'Alert Focus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAsync();

    sessionMock.onLocation?.(makeLocation('origin-cfi', 'ch1.xhtml', 0), 'restore');
    flushSync();

    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();

    const matchBar = target.querySelector<HTMLElement>('[data-reader-search-bar]')!;
    const nextBtn = matchBar.querySelector<HTMLButtonElement>('[aria-label="Next search match"]')!;

    sessionMock.displayCfi.mockResolvedValueOnce(false);
    sessionMock.display.mockRejectedValueOnce(new Error('Missing chapter'));

    nextBtn.focus();
    nextBtn.click();
    await flushAsync();

    const errorDialog = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(errorDialog).not.toBeNull();
    expect(errorDialog?.textContent).toContain(
      'This search result is no longer available in the current EPUB.',
    );
    expect(matchBar.classList.contains('hidden')).toBe(true);
    expect(matchBar.inert).toBe(true);

    const dismissBtn = Array.from(errorDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    )!;
    expect(document.activeElement).toBe(dismissBtn);

    dismissBtn.click();
    await flushAsync();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(matchBar.classList.contains('hidden')).toBe(false);
    expect(matchBar.inert).toBe(false);
    expect(document.activeElement).toBe(nextBtn);
  });

  it('restores focus across result jump, reopened search close, match-bar Return, and match-bar Close', async () => {
    const results = [makeResult(0, 'Harbor', 0), makeResult(1, 'Harbor', 1)];
    sessionMock.search.mockResolvedValue({
      results,
      scannedChapters: 2,
      skippedChapters: 0,
      totalChapters: 2,
      nextCursor: null,
    } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-focus',
        title: 'Focus Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAsync();

    sessionMock.onLocation?.(makeLocation('origin-cfi', 'ch1.xhtml', 0), 'restore');
    flushSync();

    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target
      .querySelector<HTMLFormElement>('#reader-search form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    // Selecting result #1 closes modal and focuses the match bar counter button.
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();
    const counterBtn = target.querySelector<HTMLButtonElement>('.reader-search-bar-counter')!;
    expect(document.activeElement).toBe(counterBtn);

    // Reopening via 1 / 2 and closing without selecting restores focus back to the 1 / 2 counter button.
    counterBtn.click();
    await flushAsync();
    const closeSearchDialogBtn = target.querySelector<HTMLButtonElement>(
      '#reader-search button[title="Close"]',
    )!;
    closeSearchDialogBtn.click();
    await flushAsync();
    expect(target.querySelector('#reader-search')).toBeNull();
    expect(document.activeElement).toBe(counterBtn);

    // Clicking Return restores the pre-search location, reveals controls, and focuses the reader Search button.
    const returnBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Return to page before search"]',
    )!;
    returnBtn.focus();
    returnBtn.click();
    await flushAsync();

    const toolbarSearchBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-search"]',
    )!;
    expect(toolbarSearchBtn).not.toBeNull();
    expect(document.activeElement).toBe(toolbarSearchBtn);

    // Selecting another result and clicking Close in the match bar restores focus to topRevealButton when chrome is hidden.
    toolbarSearchBtn.click();
    await flushAsync();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[1]?.click();
    await flushAsync();
    target
      .querySelector<HTMLButtonElement>('.tap-zones button[aria-label="Hide reading controls"]')
      ?.click();
    await flushAsync();

    const closeBarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close search match bar"]',
    )!;
    closeBarBtn.focus();
    closeBarBtn.click();
    await flushAsync();

    const topRevealBtn = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    expect(document.activeElement).toBe(topRevealBtn);
  });

  it('aborts in-flight search batches on panel close or query replacement and ignores stale search/display completions', async () => {
    const signals: AbortSignal[] = [];
    let resolveFirstBatch!: (batch: ReaderSearchBatch) => void;

    sessionMock.search
      .mockImplementationOnce(
        (_query: string, signal?: AbortSignal) =>
          new Promise<ReaderSearchBatch>((resolve) => {
            if (signal) signals.push(signal);
            resolveFirstBatch = resolve;
          }),
      )
      .mockImplementationOnce(async (_query: string, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return {
          results: [makeResult(0, 'Beacon', 1)],
          scannedChapters: 3,
          skippedChapters: 0,
          totalChapters: 3,
          nextCursor: null,
        } satisfies ReaderSearchBatch;
      });

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-stale',
        title: 'Stale Guard Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAsync();

    sessionMock.onLocation?.(makeLocation('origin-cfi', 'chapter-1.xhtml', 0), 'restore');
    flushSync();

    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    const form = target.querySelector<HTMLFormElement>('#reader-search form')!;

    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Submitting a newer query aborts the in-flight first batch; resolving the first batch late must not overwrite Beacon.
    input.value = 'Beacon';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(signals[0]?.aborted).toBe(true);
    resolveFirstBatch({
      results: [makeResult(0, 'Harbor', 0), makeResult(1, 'Harbor', 0)],
      scannedChapters: 1,
      skippedChapters: 2,
      totalChapters: 3,
      nextCursor: { sectionIndex: 1, matchIndex: 0 },
    });
    await flushAsync();

    const marks = target.querySelectorAll('#reader-search mark.reader-search-excerpt-match');
    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe('Beacon');
    expect(target.querySelector('[data-reader-focus="search-more"]')).toBeNull();

    // Start a slow search result displayCfi, then navigate via TOC before displayCfi finishes.
    let resolveSlowResultCfi!: (displayed: boolean) => void;
    sessionMock.displayCfi.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSlowResultCfi = resolve;
        }),
    );
    sessionMock.display.mockClear();
    sessionMock.setSearchHighlight.mockClear();

    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    flushSync();

    // User switches to Contents and jumps to Chapter 3 while the search display is still pending.
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')?.click();
    await flushAsync();
    const tocButtons = Array.from(
      target.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
    );
    const ch3Button = tocButtons.find((btn) => btn.textContent?.includes('Chapter 3'))!;
    ch3Button.click();
    await flushAsync();

    expect(sessionMock.display).toHaveBeenCalledExactlyOnceWith('chapter-3.xhtml');

    // Late-resolving stale displayCfi(false) must NOT trigger fallback display(result.href) or show the match bar.
    resolveSlowResultCfi(false);
    await flushAsync();

    expect(sessionMock.display).toHaveBeenCalledExactlyOnceWith('chapter-3.xhtml');
    expect(sessionMock.setSearchHighlight).not.toHaveBeenCalledWith(
      expect.stringContaining('epubcfi'),
    );
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
  });

  it('renders bounded search status, continuation prompt, and floating match bar in zh-Hans', async () => {
    setLocalePreference('zh-Hans');
    sessionMock.search.mockResolvedValueOnce({
      results: [makeResult(0, 'Harbor', 0), makeResult(1, 'Harbor', 0)],
      scannedChapters: 1,
      skippedChapters: 2,
      totalChapters: 3,
      nextCursor: { sectionIndex: 1, matchIndex: 0 },
    } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-zh',
        title: 'Test Book',
        initialCfi: 'origin-cfi',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushAsync();

    sessionMock.onLocation?.(makeLocation('origin-cfi', 'chapter-1.xhtml', 0), 'restore');
    flushSync();

    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    const form = target.querySelector<HTMLFormElement>('#reader-search form')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(target.querySelector('#reader-search [role="status"]')?.textContent).toContain(
      '已在共 3 章中的 1 章内显示 2 个匹配项（已跳过 2 章）。',
    );
    expect(target.querySelector('[data-reader-focus="search-more"]')?.textContent?.trim()).toBe(
      '搜索剩余章节',
    );

    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();

    const matchBar = target.querySelector<HTMLElement>('[data-reader-search-bar]');
    expect(matchBar?.getAttribute('aria-label')).toBe('搜索匹配导航');
    expect(
      matchBar?.querySelector<HTMLButtonElement>('button[aria-label="返回搜索前的页面"]')
        ?.textContent,
    ).toContain('返回原页');
  });

  it('cancels pending search result navigation on close, query replacement, and match-bar dismiss across viewport, highlight, match bar, and focus', async () => {
    const onRelocated = vi.fn();
    const backHandlers: Array<() => boolean> = [];
    const harborResults = [
      makeResult(0, 'Harbor', 1),
      makeResult(1, 'Harbor', 1),
      makeResult(2, 'Harbor', 2),
    ];
    const beaconResults = [makeResult(0, 'Beacon', 2)];

    const deferDisplayCfi = () => {
      let finish!: () => void;
      sessionMock.displayCfi.mockImplementationOnce(
        (cfi: string, origin: 'navigation' | 'search' | boolean = true) => {
          sessionMock.locationGeneration += 1;
          const opGen = sessionMock.locationGeneration;
          return new Promise<boolean>((resolve) => {
            finish = () => {
              // Simulate deferred physical scroll followed by ReaderSession's operation-bound check/repair.
              sessionMock.viewportCfi = cfi;
              if (sessionMock.locationGeneration !== opGen) {
                sessionMock.viewportCfi = sessionMock.settledCfi;
                resolve(false);
                return;
              }
              sessionMock.settledCfi = cfi;
              const resolvedOrigin: ReaderLocationOrigin =
                origin === 'search' ? 'search' : origin ? 'navigation' : 'restore';
              sessionMock.onLocation?.(makeLocation(cfi, 'chapter-2.xhtml', 1), resolvedOrigin);
              resolve(true);
            };
          });
        },
      );
      return () => finish();
    };

    sessionMock.search
      .mockResolvedValueOnce({
        results: harborResults,
        scannedChapters: 3,
        skippedChapters: 0,
        totalChapters: 3,
        nextCursor: null,
      } satisfies ReaderSearchBatch)
      .mockResolvedValueOnce({
        results: beaconResults,
        scannedChapters: 3,
        skippedChapters: 0,
        totalChapters: 3,
        nextCursor: null,
      } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-cancel-pending',
        title: 'Cancel Pending Navigation Book',
        initialCfi: 'origin-cfi',
        onBack: vi.fn(),
        onRelocated,
        registerBackHandler: (handler: () => boolean) => {
          backHandlers.push(handler);
          return () => {
            const idx = backHandlers.indexOf(handler);
            if (idx >= 0) backHandlers.splice(idx, 1);
          };
        },
      },
    });
    await flushAsync();

    sessionMock.settledCfi = 'origin-cfi';
    sessionMock.viewportCfi = 'origin-cfi';
    sessionMock.onLocation?.(makeLocation('origin-cfi', 'chapter-1.xhtml', 0), 'restore');
    flushSync();

    // 1. Closing Search while a result jump is pending cancels the viewport operation and must not reopen the match bar or steal focus.
    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    const form = target.querySelector<HTMLFormElement>('#reader-search form')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    const finishPendingJumpOnClose = deferDisplayCfi();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    flushSync();
    const closeGen = sessionMock.locationGeneration;

    target.querySelector<HTMLButtonElement>('#reader-search button[title="Close"]')?.click();
    await flushAsync();

    expect(sessionMock.cancelLocationOperation).toHaveBeenCalledWith(closeGen);
    const searchToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-search"]',
    )!;
    expect(document.activeElement).toBe(searchToolbarBtn);

    finishPendingJumpOnClose();
    await flushAsync();

    expect(sessionMock.viewportCfi).toBe('origin-cfi');
    expect(sessionMock.activeHighlightCfi).toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(document.activeElement).toBe(searchToolbarBtn);
    expect(onRelocated).not.toHaveBeenCalled();

    // 2. Replacing the query while a result jump is pending cancels the viewport operation and preserves the replacement query dialog & focus.
    searchToolbarBtn.click();
    await flushAsync();

    const finishPendingJumpOnReplace = deferDisplayCfi();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    flushSync();
    const replaceGen = sessionMock.locationGeneration;

    const reopenedInput = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    const reopenedForm = target.querySelector<HTMLFormElement>('#reader-search form')!;
    reopenedInput.focus();
    reopenedInput.value = 'Beacon';
    reopenedInput.dispatchEvent(new Event('input', { bubbles: true }));
    reopenedForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(sessionMock.cancelLocationOperation).toHaveBeenCalledWith(replaceGen);
    expect(target.querySelector('#reader-search')).not.toBeNull();

    finishPendingJumpOnReplace();
    await flushAsync();

    expect(target.querySelector('#reader-search')).not.toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(sessionMock.viewportCfi).toBe('origin-cfi');
    expect(sessionMock.activeHighlightCfi).toBeNull();
    expect(
      target.querySelector('#reader-search mark.reader-search-excerpt-match')?.textContent,
    ).toBe('Beacon');
    expect(target.querySelector('#reader-search')?.contains(document.activeElement)).toBe(true);

    // Also verify clearing the query while a result jump is pending cancels the pending jump cleanly.
    sessionMock.search.mockResolvedValueOnce({
      results: harborResults,
      scannedChapters: 3,
      skippedChapters: 0,
      totalChapters: 3,
      nextCursor: null,
    } satisfies ReaderSearchBatch);
    reopenedInput.value = 'Harbor';
    reopenedInput.dispatchEvent(new Event('input', { bubbles: true }));
    reopenedForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    const finishPendingJumpOnClear = deferDisplayCfi();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    flushSync();
    const clearGen = sessionMock.locationGeneration;

    reopenedInput.focus();
    reopenedInput.value = '   ';
    reopenedInput.dispatchEvent(new Event('input', { bubbles: true }));
    reopenedForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    expect(sessionMock.cancelLocationOperation).toHaveBeenCalledWith(clearGen);
    finishPendingJumpOnClear();
    await flushAsync();
    expect(sessionMock.viewportCfi).toBe('origin-cfi');
    expect(sessionMock.activeHighlightCfi).toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();

    // 3. Dismissing the floating match bar (via Close button and via Escape) while a Next/Previous match step is pending
    // cancels the pending viewport operation and keeps viewport, highlight, match bar, and focus settled.
    sessionMock.search.mockResolvedValueOnce({
      results: harborResults,
      scannedChapters: 3,
      skippedChapters: 0,
      totalChapters: 3,
      nextCursor: null,
    } satisfies ReaderSearchBatch);
    reopenedInput.value = 'Harbor';
    reopenedInput.dispatchEvent(new Event('input', { bubbles: true }));
    reopenedForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    // Land on match #1 normally.
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();
    expect(sessionMock.viewportCfi).toBe(harborResults[0]!.cfi);
    expect(sessionMock.activeHighlightCfi).toBe(harborResults[0]!.cfi);
    expect(target.querySelector('[data-reader-search-bar]')).not.toBeNull();
    target
      .querySelector<HTMLButtonElement>('.tap-zones button[aria-label="Hide reading controls"]')
      ?.click();
    await flushAsync();

    // Start a slow step to match #2, then dismiss the match bar via Close button before match #2 finishes.
    const finishPendingStep = deferDisplayCfi();
    target.querySelector<HTMLButtonElement>('[aria-label="Next search match"]')?.click();
    flushSync();
    const stepGen = sessionMock.locationGeneration;

    const closeBarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close search match bar"]',
    )!;
    closeBarBtn.focus();
    closeBarBtn.click();
    await flushAsync();

    expect(sessionMock.cancelLocationOperation).toHaveBeenCalledWith(stepGen);
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(sessionMock.activeHighlightCfi).toBeNull();
    const topRevealBtn = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    expect(document.activeElement).toBe(topRevealBtn);

    finishPendingStep();
    await flushAsync();

    expect(sessionMock.viewportCfi).toBe(harborResults[0]!.cfi);
    expect(sessionMock.activeHighlightCfi).toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(document.activeElement).toBe(topRevealBtn);

    // Reopen Search, land on match #1, start a slow step to match #2, and dismiss via Escape / hardware Back.
    await openSearchPanel();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();

    const finishEscapeStep = deferDisplayCfi();
    target.querySelector<HTMLButtonElement>('[aria-label="Next search match"]')?.click();
    flushSync();
    const escapeStepGen = sessionMock.locationGeneration;

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushAsync();

    expect(sessionMock.cancelLocationOperation).toHaveBeenCalledWith(escapeStepGen);
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(sessionMock.activeHighlightCfi).toBeNull();

    finishEscapeStep();
    await flushAsync();

    expect(sessionMock.viewportCfi).toBe(harborResults[0]!.cfi);
    expect(sessionMock.activeHighlightCfi).toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();

    // Also check hardware Back while Search dialog has a pending jump.
    await openSearchPanel();
    const finishBackStep = deferDisplayCfi();
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[1]?.click();
    flushSync();
    const backStepGen = sessionMock.locationGeneration;

    expect(backHandlers.at(-1)?.()).toBe(true);
    await flushAsync();
    expect(sessionMock.cancelLocationOperation).toHaveBeenCalledWith(backStepGen);

    finishBackStep();
    await flushAsync();
    expect(sessionMock.viewportCfi).toBe(harborResults[0]!.cfi);
    expect(sessionMock.activeHighlightCfi).toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
  });

  it('composes teardown progress (#311), Back/keyboard/gutters (#313/#318), link return & resize abort (#319), and modal inertness in de (#320)', async () => {
    setLocalePreference('de');
    const onRelocated = vi.fn();
    const results = [makeResult(0, 'Harbor', 1), { ...makeResult(1, 'Harbor', 1), href: '' }];
    sessionMock.search.mockResolvedValueOnce({
      results,
      scannedChapters: 3,
      skippedChapters: 0,
      totalChapters: 3,
      nextCursor: null,
    } satisfies ReaderSearchBatch);

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-compose',
        title: 'Composed Guardrails Book',
        initialCfi: 'origin-cfi',
        onBack: vi.fn(),
        onRelocated,
      },
    });
    await flushAsync();

    sessionMock.settledCfi = 'origin-cfi';
    sessionMock.viewportCfi = 'origin-cfi';
    sessionMock.onLocation?.(makeLocation('origin-cfi', 'chapter-1.xhtml', 0), 'restore');
    flushSync();

    // #319: Internal EPUB link jump establishes .reader-link-return independently of Search.
    sessionMock.settledCfi = 'linked-cfi';
    sessionMock.viewportCfi = 'linked-cfi';
    sessionMock.onLocation?.(makeLocation('linked-cfi', 'chapter-2.xhtml', 1), 'link', {
      cfi: 'origin-cfi',
      href: 'chapter-1.xhtml',
    });
    flushSync();
    expect(target.querySelector('.reader-link-return')).not.toBeNull();
    onRelocated.mockClear();

    // #320: Opening Search in German marks background reader regions inert and traps Tab focus inside #reader-search.
    await openSearchPanel();
    const searchDialog = target.querySelector<HTMLElement>('#reader-search')!;
    expect(searchDialog.getAttribute('aria-modal')).toBe('true');
    expect(target.querySelector<HTMLElement>('.reader-viewport')?.inert).toBe(true);
    expect(target.querySelector<HTMLElement>('.tap-zones')?.inert).toBe(true);
    expect(target.querySelector<HTMLElement>('.reader-top')?.inert).toBe(true);

    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    const form = target.querySelector<HTMLFormElement>('#reader-search form')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAsync();

    const focusables = Array.from(
      searchDialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'),
    );
    const firstFocusable = focusables[0]!;
    const lastFocusable = focusables.at(-1)!;
    lastFocusable.focus();
    const tabForward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    lastFocusable.dispatchEvent(tabForward);
    expect(tabForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstFocusable);

    // #319: Resize-aborted displayCfi (resolves false with no href fallback) keeps searchReturnTarget, highlight, and match bar untouched.
    sessionMock.displayCfi.mockImplementationOnce(async () => false);
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[1]?.click();
    await flushAsync();
    expect(target.querySelector('#reader-search')).not.toBeNull();
    expect(target.querySelector('[data-reader-search-bar]')).toBeNull();
    expect(sessionMock.activeHighlightCfi).toBeNull();

    // Selecting valid result #1 closes #reader-search, clears inert, and shows .reader-search-bar alongside .reader-link-return.
    target.querySelectorAll<HTMLButtonElement>('[data-reader-focus="search-result"]')[0]?.click();
    await flushAsync();
    expect(target.querySelector<HTMLElement>('.reader-viewport')?.inert).toBe(false);
    expect(target.querySelector<HTMLElement>('.tap-zones')?.inert).toBe(false);
    expect(target.querySelector('[data-reader-search-bar]')).not.toBeNull();
    expect(
      target
        .querySelector<HTMLElement>('.reader-link-return')
        ?.classList.contains('reader-above-search-bar'),
    ).toBe(true);

    // #318 & #313: Top/bottom reveal gutters remain mounted while chrome is hidden and match bar is visible;
    // pressing Space or ArrowRight while a match-bar button is focused must not turn pages.
    const counterBtn = target.querySelector<HTMLButtonElement>('.reader-search-bar-counter')!;
    expect(document.activeElement).toBe(counterBtn);
    target.querySelector<HTMLButtonElement>('.tap-zones button:nth-child(2)')?.click();
    await flushAsync();
    counterBtn.focus();
    expect(target.querySelector('.reader-top-reveal')).not.toBeNull();
    expect(target.querySelector('.reader-bottom-reveal')).not.toBeNull();
    sessionMock.next.mockClear();
    counterBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    counterBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(sessionMock.next).not.toHaveBeenCalled();

    // #313: Escape clears an active text selection before dismissing the floating match bar.
    sessionMock.onSelection?.({ cfi: results[0]!.cfi, text: 'Harbor' });
    flushSync();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushAsync();
    expect(sessionMock.clearTextSelection).toHaveBeenCalledOnce();
    expect(target.querySelector('[data-reader-search-bar]')).not.toBeNull();

    // #311: Unmounting while on a transient search location must NOT persist transient search CFI via onRelocated.
    expect(onRelocated).not.toHaveBeenCalled();
    unmount(component);
    component = null;
    expect(onRelocated).not.toHaveBeenCalled();
  });

  it('end-to-end with real ReaderSession: superseded search display A relocating while page turn B is pending never reaches persistence and settles visible + persisted CFI on B', async () => {
    epubHarness.useRealReaderSession = true;

    const page0 = 'epubcfi(/6/2!/4/2/1:0)';
    const page1 = 'epubcfi(/6/2!/4/6/1:0)';
    const matchA = 'epubcfi(/6/4!/4/18/1:9)';
    const pageA = 'epubcfi(/6/4!/4/16/1:0)';

    const doc0 = document.implementation.createHTMLDocument('chapter-1');
    doc0.body.innerHTML = '<p>Opening page without the searched keyword.</p>';
    const doc1 = document.implementation.createHTMLDocument('chapter-2');
    doc1.body.innerHTML = '<p>Distant chapter mentioning Harbor on a later page.</p>';

    const section0 = {
      href: 'chapter-1.xhtml',
      index: 0,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      load: vi.fn(async () => {
        section0.document = doc0;
        section0.contents = doc0.documentElement;
        await epubHarness.spineContentHook.trigger(doc0, section0);
        return doc0.documentElement;
      }),
      cfiFromRange: vi.fn(() => page0),
      unload: vi.fn(() => {
        section0.document = undefined;
        section0.contents = undefined;
      }),
    };
    const section1 = {
      href: 'chapter-2.xhtml',
      index: 1,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      load: vi.fn(async () => {
        section1.document = doc1;
        section1.contents = doc1.documentElement;
        await epubHarness.spineContentHook.trigger(doc1, section1);
        return doc1.documentElement;
      }),
      cfiFromRange: vi.fn(() => matchA),
      unload: vi.fn(() => {
        section1.document = undefined;
        section1.contents = undefined;
      }),
    };
    epubHarness.sections.push(section0, section1);

    type DisplayedSnapshot = {
      start: {
        cfi: string;
        href: string;
        index: number;
        displayed: { page: number; total: number };
        percentage: number;
      };
      end: { cfi: string };
    };

    const snapshots = new Map<string, DisplayedSnapshot>([
      [
        page0,
        {
          start: {
            cfi: page0,
            href: 'chapter-1.xhtml',
            index: 0,
            displayed: { page: 1, total: 4 },
            percentage: 0,
          },
          end: { cfi: page0 },
        },
      ],
      [
        page1,
        {
          start: {
            cfi: page1,
            href: 'chapter-1.xhtml',
            index: 0,
            displayed: { page: 2, total: 4 },
            percentage: 0.25,
          },
          end: { cfi: page1 },
        },
      ],
      [
        matchA,
        {
          start: {
            cfi: pageA,
            href: 'chapter-2.xhtml',
            index: 1,
            displayed: { page: 3, total: 4 },
            percentage: 0.5,
          },
          end: { cfi: pageA },
        },
      ],
      [
        pageA,
        {
          start: {
            cfi: pageA,
            href: 'chapter-2.xhtml',
            index: 1,
            displayed: { page: 3, total: 4 },
            percentage: 0.5,
          },
          end: { cfi: pageA },
        },
      ],
    ]);

    let liveSnapshot = snapshots.get(page0)!;
    const queuedRelocations: Array<() => void> = [];
    const emitRelocated = (snap: DisplayedSnapshot) => {
      epubHarness.rendition.location = {
        start: { cfi: snap.start.cfi, href: snap.start.href, index: snap.start.index },
      };
      const listener = epubHarness.rendition.on.mock.calls.find(
        ([event]) => event === 'relocated',
      )?.[1] as ((loc: DisplayedSnapshot) => void) | undefined;
      listener?.(snap);
    };
    const flushRelocations = () => {
      while (queuedRelocations.length > 0) {
        queuedRelocations.shift()?.();
      }
    };

    epubHarness.rendition.currentLocation = () => liveSnapshot;
    epubHarness.rendition.display.mockImplementation(async (cfiOrHref?: string) => {
      const nextSnap = (cfiOrHref ? snapshots.get(cfiOrHref) : undefined) ?? snapshots.get(page0)!;
      liveSnapshot = nextSnap;
      queuedRelocations.push(() => emitRelocated(nextSnap));
    });

    const persistedRelocatedCfis: string[] = [];
    const onRelocated = vi.fn((loc: ReaderLocation) => {
      persistedRelocatedCfis.push(loc.cfi);
    });

    component = mount(Reader, {
      target,
      props: {
        bookUrl: 'book.epub',
        bookId: 'book-real-session-race',
        title: 'Race Verification Book',
        initialCfi: page0,
        onBack: vi.fn(),
        onRelocated,
      },
    });
    await flushAsync();
    flushRelocations();
    await flushAsync();
    expect(persistedRelocatedCfis).toEqual([]);
    setPreferencesMock.mockClear();

    // Open Search and find matchA in chapter 2 via bounded batch search.
    await openSearchPanel();
    const input = target.querySelector<HTMLInputElement>('#reader-search-query')!;
    input.value = 'Harbor';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    target.querySelector<HTMLButtonElement>('#reader-search [data-search-find-all]')!.click();
    await flushAsync();

    const resultButton = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="search-result"]',
    );
    expect(resultButton).not.toBeNull();

    // Defer search display A and page turn B so A moves the live viewport and emits while B remains pending.
    let finishSearchDisplayA!: () => void;
    let finishPageTurnB!: () => void;
    epubHarness.rendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSearchDisplayA = () => {
            liveSnapshot = snapshots.get(matchA)!;
            emitRelocated(liveSnapshot);
            resolve();
          };
        }),
    );
    epubHarness.rendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishPageTurnB = () => {
            liveSnapshot = snapshots.get(page1)!;
            queuedRelocations.push(() => emitRelocated(liveSnapshot));
            resolve();
          };
        }),
    );

    // Start search display A, close Search, and supersede A with page turn B (ArrowRight).
    resultButton!.click();
    await Promise.resolve();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await Promise.resolve();

    // Let stale search display A physically move the viewport to pageA and emit relocated while B is pending.
    finishSearchDisplayA();
    await flushAsync();
    expect(persistedRelocatedCfis).toEqual([]);
    expect(persistedRelocatedCfis).not.toContain(pageA);
    expect(persistedRelocatedCfis).not.toContain(matchA);

    // Now settle page turn B on page1.
    finishPageTurnB();
    await flushAsync();
    flushRelocations();
    await flushAsync();

    // Assert A never reached persistence (neither onRelocated nor readerHistory preferences)
    // and both final visible and persisted CFI belong to B (page1).
    expect(persistedRelocatedCfis).toEqual([page1]);
    const savedHistoryBatches = setPreferencesMock.mock.calls
      .map(([batch]) => batch.get('readerHistory:book-real-session-race'))
      .filter((entry): entry is string => typeof entry === 'string');
    expect(savedHistoryBatches.length).toBeGreaterThan(0);
    for (const serialized of savedHistoryBatches) {
      expect(serialized).not.toContain(pageA);
      expect(serialized).not.toContain(matchA);
    }
    expect(savedHistoryBatches.at(-1)).toContain(page1);
    expect((epubHarness.rendition.currentLocation() as DisplayedSnapshot).start.cfi).toBe(page1);
    expect(epubHarness.rendition.location?.start.cfi).toBe(page1);
    expect(document.title).toContain('Chapter 1 · page 2');
  });
});
