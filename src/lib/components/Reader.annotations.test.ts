// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ANNOTATIONS, type StoredAnnotation } from '../reader/annotations';
import type * as DatabaseModule from '../database/database';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
  ResolvedAnnotationLocation,
  TocItem,
} from '../reader/session';

const mocks = vi.hoisted(() => {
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
  const openImpl = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const displayImpl = vi.fn<(target?: string) => Promise<void>>(() => Promise.resolve());
  const displayCfiImpl = vi.fn<(cfi: string) => Promise<boolean>>(() => Promise.resolve(true));
  const getVisiblePassagesImpl = vi.fn<() => ReaderSelection[]>(() => []);
  const tableOfContentsImpl = vi.fn<() => TocItem[]>(() => [
    { label: 'Chapter 1: Arrival', href: 'ch1.xhtml', children: [] },
    { label: 'Chapter 2: Lanterns', href: 'ch2.xhtml', children: [] },
    { label: 'Chapter 3: Departure', href: 'ch3.xhtml', children: [] },
  ]);
  const resolveAnnotationLocationImpl = vi.fn<
    (cfi: string, savedHref?: string) => ResolvedAnnotationLocation | null
  >((cfi: string, savedHref?: string) => {
    const spine = [
      { href: 'ch1.xhtml', spineIndex: 0, percentage: 0 },
      { href: 'ch2.xhtml', spineIndex: 1, percentage: 0.34 },
      { href: 'ch3.xhtml', spineIndex: 2, percentage: 0.67 },
    ];
    if (savedHref) {
      const byHref = spine.find((entry) => entry.href === savedHref);
      if (byHref) return byHref;
    }
    const match = cfi.match(/^epubcfi\(\/6\/(\d+)/);
    if (!match) return null;
    const step = Number(match[1]);
    if (step < 2 || step % 2 !== 0) return null;
    const idx = step / 2 - 1;
    return spine[idx] ?? null;
  });

  const getPreferencesMock = vi.fn<(keys: string[]) => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<(entries: ReadonlyMap<string, string>) => Promise<void>>(() =>
    Promise.resolve(),
  );

  class MockReaderSession {
    open = vi.fn(
      async (
        _container: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        onRelocated: OpenHandlers['onRelocated'],
        onZoneTap: OpenHandlers['onZoneTap'],
        onSelection: OpenHandlers['onSelection'],
        onKeydown: OpenHandlers['onKeydown'],
      ) => {
        latestHandlers = { onRelocated, onZoneTap, onSelection, onKeydown };
        await openImpl();
      },
    );
    destroy = vi.fn();
    next = vi.fn(() => Promise.resolve());
    previous = vi.fn(() => Promise.resolve());
    display = (target?: string) => displayImpl(target);
    displayCfi = (cfi: string) => displayCfiImpl(cfi);
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve());
    applyAppearance = vi.fn();
    updateHighlights = vi.fn();
    clearTextSelection = vi.fn();
    getVisiblePassages = () => getVisiblePassagesImpl();
    tableOfContents = () => tableOfContentsImpl();
    resolveAnnotationLocation = (cfi: string, savedHref?: string) =>
      resolveAnnotationLocationImpl(cfi, savedHref);
    search = vi.fn(() => Promise.resolve([]));
  }

  return {
    MockReaderSession,
    openImpl,
    displayImpl,
    displayCfiImpl,
    getVisiblePassagesImpl,
    tableOfContentsImpl,
    resolveAnnotationLocationImpl,
    getPreferencesMock,
    setPreferencesMock,
    getHandlers: () => latestHandlers,
    resetHandlers: () => {
      latestHandlers = null;
    },
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: mocks.MockReaderSession,
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: mocks.getPreferencesMock,
    setPreferences: mocks.setPreferencesMock,
  };
});

import Reader from './Reader.svelte';

if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = function animateStub() {
    let canceled = false;
    let finishHandler: ((event: AnimationPlaybackEvent) => void) | null = null;
    const animation = {
      currentTime: 0,
      cancel() {
        canceled = true;
      },
      finish() {
        if (!canceled) finishHandler?.(new Event('finish') as AnimationPlaybackEvent);
      },
      get onfinish() {
        return finishHandler;
      },
      set onfinish(handler: ((event: AnimationPlaybackEvent) => void) | null) {
        finishHandler = handler;
        if (handler) {
          queueMicrotask(() => {
            if (!canceled && finishHandler === handler) {
              handler(new Event('finish') as AnimationPlaybackEvent);
            }
          });
        }
      },
    };
    return animation as unknown as Animation;
  };
}

function isMarkedInert(element: Element | null): boolean {
  if (!element) return false;
  return element.hasAttribute('inert') || Boolean((element as HTMLElement).inert);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

function changeValue(
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
): void {
  element.value = value;
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('Reader sortable chapter notes panel and structured exports', () => {
  let target: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.resetHandlers();
    mocks.openImpl.mockReset().mockResolvedValue(undefined);
    mocks.displayImpl.mockReset().mockResolvedValue(undefined);
    mocks.displayCfiImpl.mockReset().mockResolvedValue(true);
    mocks.getVisiblePassagesImpl.mockReset().mockReturnValue([]);
    mocks.tableOfContentsImpl.mockReset().mockReturnValue([
      { label: 'Chapter 1: Arrival', href: 'ch1.xhtml', children: [] },
      { label: 'Chapter 2: Lanterns', href: 'ch2.xhtml', children: [] },
      { label: 'Chapter 3: Departure', href: 'ch3.xhtml', children: [] },
    ]);
    mocks.resolveAnnotationLocationImpl.mockClear();
    mocks.getPreferencesMock.mockReset().mockResolvedValue(new Map());
    mocks.setPreferencesMock.mockReset().mockResolvedValue(undefined);

    document.body.innerHTML = '';
    target = document.createElement('div');
    document.body.append(target);
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 844,
    });
  });

  afterEach(() => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    vi.useRealTimers();
  });

  it('backfills legacy highlights on open, records metadata on new saves, sorts in reading order with newest toggle, and exports chapter Markdown', async () => {
    const legacySaved = JSON.stringify([
      {
        id: '2026-04-03T12:00:00.000Z:epubcfi(/6/6!/4/2/1:0)',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        excerpt: 'Departure bell rang across the harbor.',
        note: 'Closing motif',
        createdAt: '2026-04-03T12:00:00.000Z',
      },
      {
        id: '2026-04-05T09:00:00.000Z:epubcfi(/6/2!/4/2/1:0)',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'Morning mist lifted over the pier.',
        note: '',
        createdAt: '2026-04-05T09:00:00.000Z',
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-notes', legacySaved]]),
    );

    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-notes',
        title: 'Harbor Lights',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Legacy entries were backfilled via ReaderSession + TOC and persisted to local preferences
    expect(mocks.setPreferencesMock).toHaveBeenCalled();
    const persistedJson = mocks.setPreferencesMock.mock.calls
      .map(([batch]) => batch.get('readerAnnotations:book-notes'))
      .find((val): val is string => typeof val === 'string');
    expect(persistedJson).toBeDefined();
    const backfilled = JSON.parse(persistedJson!) as StoredAnnotation[];
    expect(backfilled).toEqual([
      expect.objectContaining({
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        href: 'ch3.xhtml',
        chapter: 'Chapter 3: Departure',
        percentage: 0.67,
      }),
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'ch1.xhtml',
        chapter: 'Chapter 1: Arrival',
        percentage: 0,
      }),
    ]);

    // Relocate to Chapter 2 (48%) and save a new highlight + note via selection bar
    mocks.getHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '/body/DocFragment[2]/body/p[1]',
        href: 'ch2.xhtml',
        percentage: 0.484,
        spineIndex: 1,
        pageIndex: 1,
        pageCount: 4,
      },
      'page',
    );
    mocks.getHandlers()?.onSelection({
      cfi: 'epubcfi(/6/4!/4/4/1:0,/1:0,/1:32)',
      text: 'Paper lanterns reflected on the canal.',
    });
    await settle();

    const addNoteBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ).find((button) => button.textContent?.trim() === 'Add note');
    expect(addNoteBtn).toBeDefined();
    addNoteBtn!.click();
    await settle();

    const panel = target.querySelector<HTMLElement>('#reader-annotations');
    expect(panel).not.toBeNull();

    // Focus moved deterministically to the inline note editor for the newly added highlight
    const activeEditor = panel!.querySelector<HTMLTextAreaElement>(
      '[data-reader-focus="annotation-editor"]',
    );
    expect(activeEditor).not.toBeNull();
    expect(document.activeElement).toBe(activeEditor);

    changeValue(activeEditor!, 'Midpoint turning point');
    activeEditor!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();

    const latestPersistedJson = mocks.setPreferencesMock.mock.calls
      .map(([batch]) => batch.get('readerAnnotations:book-notes'))
      .filter((val): val is string => typeof val === 'string')
      .at(-1);
    const savedAll = JSON.parse(latestPersistedJson!) as StoredAnnotation[];
    const middleHighlight = savedAll.find((item) => item.excerpt.includes('Paper lanterns'));
    expect(middleHighlight).toMatchObject({
      href: 'ch2.xhtml',
      chapter: 'Chapter 2: Lanterns',
      percentage: 0.484,
      note: 'Midpoint turning point',
    });

    // Default sort is ascending EPUB reading order: Chapter 1 (0%) -> Chapter 2 (48%) -> Chapter 3 (67%)
    const getRenderedCards = () =>
      Array.from(panel!.querySelectorAll<HTMLElement>('article')).map(
        (card) => card.textContent ?? '',
      );
    const readingOrderCards = getRenderedCards();
    expect(readingOrderCards).toHaveLength(3);
    expect(readingOrderCards[0]).toContain('Chapter 1: Arrival');
    expect(readingOrderCards[0]).toContain('0%');
    expect(readingOrderCards[0]).toContain('Morning mist lifted over the pier.');
    expect(readingOrderCards[1]).toContain('Chapter 2: Lanterns');
    expect(readingOrderCards[1]).toContain('48%');
    expect(readingOrderCards[1]).toContain('Paper lanterns reflected on the canal.');
    expect(readingOrderCards[1]).toContain('Midpoint turning point');
    expect(readingOrderCards[2]).toContain('Chapter 3: Departure');
    expect(readingOrderCards[2]).toContain('67%');
    expect(readingOrderCards[2]).toContain('Departure bell rang across the harbor.');

    // Toggle sort order to newest-first (createdAt descending)
    const sortSelect = panel!.querySelector<HTMLSelectElement>('select[aria-label="Sort order"]');
    expect(sortSelect).not.toBeNull();
    changeValue(sortSelect!, 'newest');
    await settle();

    const newestOrderCards = getRenderedCards();
    expect(newestOrderCards[0]).toContain('Paper lanterns reflected on the canal.');
    expect(newestOrderCards[1]).toContain('Morning mist lifted over the pier.');
    expect(newestOrderCards[2]).toContain('Departure bell rang across the harbor.');

    // Copy Markdown in Newest first preserves descending createdAt order with inline chapter context
    const copyMarkdownBtn = Array.from(panel!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    );
    expect(copyMarkdownBtn).toBeDefined();
    copyMarkdownBtn!.click();
    await settle();

    expect(writeText).toHaveBeenCalledOnce();
    const newestExported = writeText.mock.calls[0]![0];
    expect(newestExported).toContain('# Notes for Harbor Lights');
    expect(newestExported).not.toContain('## Chapter 1: Arrival');
    expect(newestExported).toContain('*Chapter 2: Lanterns · 48% · ');
    expect(newestExported).toContain('*Chapter 1: Arrival · 0% · ');
    expect(newestExported).toContain('*Chapter 3: Departure · 67% · ');
    expect(newestExported.indexOf('> Paper lanterns reflected on the canal.')).toBeLessThan(
      newestExported.indexOf('> Morning mist lifted over the pier.'),
    );
    expect(newestExported.indexOf('> Morning mist lifted over the pier.')).toBeLessThan(
      newestExported.indexOf('> Departure bell rang across the harbor.'),
    );
    expect(newestExported).not.toMatch(/^## \d{4}-\d{2}-\d{2}T/m);

    // Switching back to Reading order groups entries under ## <chapter> headings
    changeValue(sortSelect!, 'reading');
    await settle();
    copyMarkdownBtn!.click();
    await settle();

    expect(writeText).toHaveBeenCalledTimes(2);
    const exported = writeText.mock.calls[1]![0];
    expect(exported).toContain('# Notes for Harbor Lights');
    expect(exported.indexOf('## Chapter 1: Arrival')).toBeLessThan(
      exported.indexOf('## Chapter 2: Lanterns'),
    );
    expect(exported.indexOf('## Chapter 2: Lanterns')).toBeLessThan(
      exported.indexOf('## Chapter 3: Departure'),
    );
    expect(exported).not.toMatch(/^## \d{4}-\d{2}-\d{2}T/m);
  });

  it('searches and filters across 200 saved items by passage, note, chapter, and note presence', async () => {
    const twoHundredItems: StoredAnnotation[] = Array.from(
      { length: MAX_ANNOTATIONS },
      (_, index) => {
        const chapterNumber = (index % 3) + 1;
        const chapterTitles = ['Chapter 1: Arrival', 'Chapter 2: Lanterns', 'Chapter 3: Departure'];
        return {
          id: `2026-04-01T00:00:00.000Z:${index}`,
          cfi: `epubcfi(/6/${chapterNumber * 2}!/4/${(index + 1) * 2}/1:0)`,
          excerpt:
            index === 142 ? 'A rare compass needle quivered northward.' : `Passage ${index + 1}`,
          note:
            index % 2 === 0
              ? index === 88
                ? 'Investigate astrolabe calibration'
                : `Reader note ${index + 1}`
              : '',
          createdAt: new Date(Date.UTC(2026, 3, 1, 0, index, 0)).toISOString(),
          href: `ch${chapterNumber}.xhtml`,
          chapter: chapterTitles[chapterNumber - 1]!,
          percentage: (index + 1) / MAX_ANNOTATIONS,
        };
      },
    );

    mocks.getPreferencesMock.mockResolvedValue(
      new Map([['readerAnnotations:book-200', JSON.stringify(twoHundredItems)]]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-200',
        title: 'Two Hundred Notes',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const panel = target.querySelector<HTMLElement>('#reader-annotations')!;
    const initialMountedArticles = panel.querySelectorAll('article');
    expect(initialMountedArticles.length).toBeGreaterThan(0);
    expect(initialMountedArticles.length).toBeLessThan(MAX_ANNOTATIONS);
    expect(panel.querySelector('[data-annotation-index="0"]')?.getAttribute('aria-setsize')).toBe(
      String(MAX_ANNOTATIONS),
    );
    const initialPosInSets = Array.from(
      panel.querySelectorAll<HTMLElement>('[data-annotation-index]'),
    ).map((item) => Number(item.getAttribute('aria-posinset')));
    expect(initialPosInSets[0]).toBe(1);
    expect(initialPosInSets.at(-1)).toBe(initialPosInSets.length);
    expect(panel.querySelector(`[data-annotation-index="${MAX_ANNOTATIONS - 1}"]`)).toBeNull();

    const searchInput = panel.querySelector<HTMLInputElement>('#reader-annotations-search')!;
    const chapterSelect = panel.querySelector<HTMLSelectElement>('select[aria-label="Chapter"]')!;
    const noteFilterSelect = panel.querySelector<HTMLSelectElement>('select[aria-label="Filter"]')!;

    // Immediate single-interaction search matching passage text
    changeValue(searchInput, 'compass needle');
    await settle();
    expect(panel.querySelectorAll('article')).toHaveLength(1);
    expect(panel.textContent).toContain('1 of 200 shown');
    expect(panel.textContent).toContain('A rare compass needle quivered northward.');

    // Search matching note text
    changeValue(searchInput, 'astrolabe calibration');
    await settle();
    expect(panel.querySelectorAll('article')).toHaveLength(1);
    expect(panel.textContent).toContain('Investigate astrolabe calibration');

    // Clear search, filter by Chapter 2 + With notes
    changeValue(searchInput, '');
    changeValue(chapterSelect, 'Chapter 2: Lanterns');
    changeValue(noteFilterSelect, 'with-notes');
    await settle();

    const filteredCards = Array.from(panel.querySelectorAll<HTMLElement>('article'));
    expect(filteredCards.length).toBeGreaterThan(0);
    expect(filteredCards.every((card) => card.textContent?.includes('Chapter 2: Lanterns'))).toBe(
      true,
    );
    expect(
      filteredCards.every(
        (card) =>
          card.textContent?.includes('Reader note') || card.textContent?.includes('astrolabe'),
      ),
    ).toBe(true);

    // Filter Highlights only (without notes)
    changeValue(noteFilterSelect, 'without-notes');
    await settle();
    const withoutNoteCards = Array.from(panel.querySelectorAll<HTMLElement>('article'));
    expect(withoutNoteCards.length).toBeGreaterThan(0);
    expect(withoutNoteCards.every((card) => !card.textContent?.includes('Reader note'))).toBe(true);

    // Clear filters button resets query + selects and moves focus deterministically to search input
    const clearBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear filters',
    )!;
    clearBtn.focus();
    clearBtn.click();
    await settle();

    const restoredMountedArticles = panel.querySelectorAll('article');
    expect(restoredMountedArticles.length).toBeGreaterThan(0);
    expect(restoredMountedArticles.length).toBeLessThan(MAX_ANNOTATIONS);
    expect(panel.querySelector('[data-annotation-index="0"]')?.getAttribute('aria-setsize')).toBe(
      String(MAX_ANNOTATIONS),
    );
    const restoredPosInSets = Array.from(
      panel.querySelectorAll<HTMLElement>('[data-annotation-index]'),
    ).map((item) => Number(item.getAttribute('aria-posinset')));
    expect(restoredPosInSets[0]).toBe(1);
    expect(restoredPosInSets.at(-1)).toBe(restoredPosInSets.length);
    expect(panel.querySelector(`[data-annotation-index="${MAX_ANNOTATIONS - 1}"]`)).toBeNull();
    expect(document.activeElement).toBe(searchInput);
  });

  it('falls back to annotation.href when displayCfi returns false and opens z-40 alertdialog on failure while preserving #reader-annotations and restoring focus', async () => {
    const saved = JSON.stringify([
      {
        id: 'ann-fallback',
        cfi: 'epubcfi(/6/4!/4/99/1:0)',
        excerpt: 'Fallback to chapter href works.',
        note: '',
        createdAt: '2026-04-01T00:00:00.000Z',
        href: 'ch2.xhtml',
        chapter: 'Chapter 2: Lanterns',
        percentage: 0.34,
      },
      {
        id: 'ann-missing',
        cfi: 'epubcfi(/6/99!/4/2/1:0)',
        excerpt: 'Removed chapter quote.',
        note: 'Stale section',
        createdAt: '2026-04-02T00:00:00.000Z',
        href: 'removed.xhtml',
        chapter: 'Removed Chapter',
        percentage: 0.9,
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(new Map([['readerAnnotations:book-jump', saved]]));

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-jump',
        title: 'Jump Fallback Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Open Notes panel
    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    // Case 1: displayCfi returns false, fallback session.display('ch2.xhtml') succeeds and closes panel
    mocks.displayCfiImpl.mockResolvedValueOnce(false);
    mocks.displayImpl.mockResolvedValueOnce(undefined);

    const firstJumpBtn = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-jump"][data-reader-focus-id="ann-fallback"]',
    )!;
    firstJumpBtn.focus();
    firstJumpBtn.click();
    await settle();

    expect(mocks.displayCfiImpl).toHaveBeenCalledWith('epubcfi(/6/4!/4/99/1:0)');
    expect(mocks.displayImpl).toHaveBeenCalledWith('ch2.xhtml');
    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();

    // Reopen Notes panel and test Case 2: displayCfi returns false AND display(href) rejects
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    mocks.displayCfiImpl.mockResolvedValueOnce(false);
    mocks.displayImpl.mockRejectedValueOnce(new Error('Section not found in spine'));

    const missingJumpBtn = target.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-jump"][data-reader-focus-id="ann-missing"]',
    )!;
    missingJumpBtn.focus();
    missingJumpBtn.click();
    await settle();

    const errorDialog = target.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-modal="true"]',
    );
    expect(errorDialog).not.toBeNull();
    expect(errorDialog!.closest('.z-40')).not.toBeNull();
    expect(errorDialog!.textContent).toContain(
      'This saved location is no longer available in the current EPUB.',
    );

    // #reader-annotations remains mounted behind the z-40 alertdialog and .reader-overlay is marked inert
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(isMarkedInert(target.querySelector('.reader-overlay'))).toBe(true);

    const dismissBtn = Array.from(errorDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    )!;
    expect(document.activeElement).toBe(dismissBtn);

    dismissBtn.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('#reader-annotations')).not.toBeNull();
    expect(isMarkedInert(target.querySelector('.reader-overlay'))).toBe(false);
    expect(document.activeElement).toBe(missingJumpBtn);
  });

  it('ignores stale annotation jumps after the notes panel closes and reopens and another note is selected', async () => {
    function createDeferred<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    const saved = JSON.stringify([
      {
        id: 'ann-a',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        excerpt: 'Note A passage in chapter one.',
        note: 'First note',
        createdAt: '2026-04-01T00:00:00.000Z',
        href: 'ch1.xhtml',
        chapter: 'Chapter 1: Arrival',
        percentage: 0.1,
      },
      {
        id: 'ann-b',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        excerpt: 'Note B passage in chapter three.',
        note: 'Second note',
        createdAt: '2026-04-02T00:00:00.000Z',
        href: 'ch3.xhtml',
        chapter: 'Chapter 3: Departure',
        percentage: 0.67,
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(new Map([['readerAnnotations:book-race', saved]]));

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-race',
        title: 'Race Condition Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    const notesToolbarBtn = target.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-annotations"]',
    )!;
    notesToolbarBtn.focus();
    notesToolbarBtn.click();
    await settle();

    const deferredA = createDeferred<boolean>();
    const deferredB = createDeferred<boolean>();
    mocks.displayCfiImpl.mockImplementation((cfi: string) => {
      if (cfi === 'epubcfi(/6/2!/4/2/1:0)') return deferredA.promise;
      if (cfi === 'epubcfi(/6/6!/4/2/1:0)') return deferredB.promise;
      return Promise.resolve(true);
    });

    // 1. Select Note A while its displayCfi remains pending
    const initialPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    const noteABtn = initialPanel.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-jump"][data-reader-focus-id="ann-a"]',
    )!;
    noteABtn.focus();
    noteABtn.click();
    await settle();

    expect(mocks.displayCfiImpl).toHaveBeenCalledTimes(1);
    expect(mocks.displayCfiImpl).toHaveBeenLastCalledWith('epubcfi(/6/2!/4/2/1:0)');

    // 2. Close the notes panel and reopen a fresh notes panel while Note A is still pending
    initialPanel
      .querySelector<HTMLButtonElement>('button[aria-label="Close highlights and notes"]')!
      .click();
    await settle();
    expect(target.querySelector('#reader-annotations')).toBeNull();

    notesToolbarBtn.focus();
    notesToolbarBtn.click();
    await settle();
    const reopenedPanel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(reopenedPanel).not.toBeNull();
    expect(reopenedPanel).not.toBe(initialPanel);

    // 3. Select Note B in the reopened panel while Note B also remains pending
    const noteBBtn = reopenedPanel.querySelector<HTMLButtonElement>(
      '[data-reader-focus="annotation-jump"][data-reader-focus-id="ann-b"]',
    )!;
    noteBBtn.focus();
    noteBBtn.click();
    await settle();

    expect(mocks.displayCfiImpl).toHaveBeenCalledTimes(2);
    expect(mocks.displayCfiImpl).toHaveBeenLastCalledWith('epubcfi(/6/6!/4/2/1:0)');
    expect(document.activeElement).toBe(noteBBtn);

    // 4. Resolve stale Note A (false would trigger ch1.xhtml fallback + close panel if unguarded)
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    try {
      deferredA.resolve(false);
      await settle();

      expect(mocks.displayImpl).not.toHaveBeenCalled();
      expect(target.querySelector('[role="alertdialog"]')).toBeNull();
      expect(target.querySelector('#reader-annotations')).toBe(reopenedPanel);
      expect(document.activeElement).toBe(noteBBtn);
      expect(focusSpy).not.toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
    }

    // 5. Completing Note B closes the reopened panel cleanly and restores focus to toolbar
    deferredB.resolve(true);
    await settle();

    expect(target.querySelector('#reader-annotations')).toBeNull();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(notesToolbarBtn);

    // 6. Also verify panel ownership alone: Note A pending -> panel closes and reopens -> Note A resolves true before another note is selected
    notesToolbarBtn.focus();
    notesToolbarBtn.click();
    await settle();

    const deferredPanelOnly = createDeferred<boolean>();
    mocks.displayCfiImpl.mockImplementationOnce(() => deferredPanelOnly.promise);

    const panelBeforeReopen = target.querySelector<HTMLElement>('#reader-annotations')!;
    panelBeforeReopen
      .querySelector<HTMLButtonElement>(
        '[data-reader-focus="annotation-jump"][data-reader-focus-id="ann-a"]',
      )!
      .click();
    await settle();

    panelBeforeReopen
      .querySelector<HTMLButtonElement>('button[aria-label="Close highlights and notes"]')!
      .click();
    await settle();
    notesToolbarBtn.focus();
    notesToolbarBtn.click();
    await settle();

    const panelAfterReopen = target.querySelector<HTMLElement>('#reader-annotations')!;
    const activeInsideReopened = document.activeElement;
    expect(panelAfterReopen.contains(activeInsideReopened)).toBe(true);

    deferredPanelOnly.resolve(true);
    await settle();

    expect(target.querySelector('#reader-annotations')).toBe(panelAfterReopen);
    expect(document.activeElement).toBe(activeInsideReopened);
  });

  it('preserves 830-character highlights verbatim and announces 4,000-code-point clipping via role="status" without splitting surrogate pairs', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-long-excerpts',
        title: 'Long Passages',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    mocks.getHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.12,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 5,
      },
      'page',
    );

    const passage830 = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph segment ${idx + 1} preserves every clause of the reader's selected passage intact.`,
    )
      .join(' ')
      .slice(0, 830);
    expect(passage830).toHaveLength(830);

    mocks.getHandlers()?.onSelection({
      cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:830)',
      text: passage830,
    });
    await settle();

    const highlightBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Highlight')!;
    highlightBtn.click();
    await settle();

    // Now select >4,000 code points with astral symbols across the 4,000 boundary and click Add note
    const over4000 = `${'𠀋'.repeat(3998)}🧪📖🌟`;
    mocks.getHandlers()?.onSelection({
      cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:5000)',
      text: over4000,
    });
    await settle();

    const addNoteBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Add note')!;
    addNoteBtn.click();
    await settle();

    const panel = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(panel).not.toBeNull();
    const statuses = Array.from(panel.querySelectorAll<HTMLElement>('[role="status"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(statuses).toContain('Highlight saved (shortened to 4,000 characters).');

    const copyBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    )!;
    copyBtn.click();
    await settle();

    expect(writeText).toHaveBeenCalledOnce();
    const markdown = writeText.mock.calls[0]![0];
    expect(markdown).toContain(`> ${passage830}`);
    expect(markdown).toContain(`> ${'𠀋'.repeat(3998)}🧪…`);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(markdown),
    ).toBe(false);
  });

  it('exports filtered highlights with filtered button labels, disables export on 0 matches, emits author/series headers, and toggles bookmarks in notes export', async () => {
    const twentyItems: StoredAnnotation[] = Array.from({ length: 20 }, (_, index) => ({
      id: `2026-04-01T00:00:00.000Z:${index}`,
      cfi: `epubcfi(/6/${((index % 3) + 1) * 2}!/4/${(index + 1) * 2}/1:0)`,
      excerpt: index === 7 ? 'Unique horizon lighthouse beam.' : `Routine observation ${index + 1}`,
      note: index === 7 ? 'Key metaphor' : '',
      createdAt: new Date(Date.UTC(2026, 3, 1, 0, index, 0)).toISOString(),
      href: `ch${(index % 3) + 1}.xhtml`,
      chapter: ['Chapter 1: Arrival', 'Chapter 2: Lanterns', 'Chapter 3: Departure'][index % 3]!,
      percentage: (index + 1) / 20,
    }));
    const savedBookmarks = JSON.stringify([
      {
        id: 'bm-1',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'ch2.xhtml',
        percentage: 0.34,
        label: 'Lantern scene',
        savedAt: '2026-04-02T10:00:00.000Z',
      },
    ]);

    mocks.getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerAnnotations:book-filter-export', JSON.stringify(twentyItems)],
        ['readerBookmarks:book-filter-export', savedBookmarks],
      ]),
    );

    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-filter-export',
        title: 'गोदान'.normalize('NFD'),
        writers: ['Premchand'],
        series: 'Classic Hindi Fiction',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();

    const panel = target.querySelector<HTMLElement>('#reader-annotations')!;
    const searchInput = panel.querySelector<HTMLInputElement>('#reader-annotations-search')!;

    // Filter 20 highlights down to 1
    changeValue(searchInput, 'horizon lighthouse');
    await settle();

    const exportBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
      btn.textContent?.includes('Export filtered Markdown (1)'),
    );
    const copyBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
      btn.textContent?.includes('Copy filtered Markdown (1)'),
    );
    const includeBookmarksBtn = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Include bookmarks (1)'));

    expect(exportBtn).toBeDefined();
    expect(copyBtn).toBeDefined();
    expect(includeBookmarksBtn).toBeDefined();
    expect(exportBtn!.disabled).toBe(false);
    expect(copyBtn!.disabled).toBe(false);
    expect(includeBookmarksBtn!.getAttribute('aria-pressed')).toBe('false');

    // Toggle Include bookmarks (1) on and copy filtered Markdown
    includeBookmarksBtn!.click();
    await settle();
    expect(includeBookmarksBtn!.getAttribute('aria-pressed')).toBe('true');

    copyBtn!.click();
    await settle();

    expect(writeText).toHaveBeenCalledOnce();
    const filteredMarkdown = writeText.mock.calls[0]![0];
    expect(filteredMarkdown).toContain('# Notes for गोदान');
    expect(filteredMarkdown).toContain('Author: Premchand');
    expect(filteredMarkdown).toContain('Series: Classic Hindi Fiction');
    expect(filteredMarkdown).toContain('> Unique horizon lighthouse beam.');
    expect(filteredMarkdown).not.toContain('Routine observation');
    expect(filteredMarkdown).toContain('## Bookmarks');
    expect(filteredMarkdown).toContain('- Lantern scene (*Chapter 2: Lanterns · 34% · ');

    // Also verify web file download stem keeps Devanagari combining vowel signs intact
    let capturedDownload = '';
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:markdown-export');
    URL.revokeObjectURL = vi.fn();
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function captureClick(this: HTMLAnchorElement) {
        capturedDownload = this.download;
      });
    try {
      exportBtn!.click();
      await settle();
      expect(capturedDownload).toBe('गोदान-notes.md');
    } finally {
      anchorClickSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }

    // Filter down to 0 matches -> export & copy buttons are disabled
    changeValue(searchInput, 'nonexistent phrase xyz');
    await settle();
    expect(exportBtn!.textContent?.trim()).toBe('Export filtered Markdown (0)');
    expect(copyBtn!.textContent?.trim()).toBe('Copy filtered Markdown (0)');
    expect(exportBtn!.disabled).toBe(true);
    expect(copyBtn!.disabled).toBe(true);
  });

  it('exports and copies bookmark Markdown from #reader-bookmarks even when the book has zero highlights', async () => {
    const savedBookmarks = JSON.stringify([
      {
        id: 'bm-zero-hl',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        href: 'ch3.xhtml',
        percentage: 0.67,
        label: 'Harbor farewell',
        savedAt: '2026-04-04T15:00:00.000Z',
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([['readerBookmarks:book-bm-only', savedBookmarks]]),
    );

    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-bm-only',
        title: '三体',
        author: '刘慈欣',
        series: '三体',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const bookmarksDialog = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    expect(bookmarksDialog).not.toBeNull();

    const exportBtn = Array.from(
      bookmarksDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Export Markdown');
    const copyBtn = Array.from(bookmarksDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    );
    expect(exportBtn).toBeDefined();
    expect(copyBtn).toBeDefined();
    expect(exportBtn!.disabled).toBe(false);
    expect(copyBtn!.disabled).toBe(false);

    copyBtn!.click();
    await settle();

    expect(writeText).toHaveBeenCalledOnce();
    const copiedMd = writeText.mock.calls[0]![0];
    expect(copiedMd).toContain('# Bookmarks for 三体');
    expect(copiedMd).toContain('Author: 刘慈欣');
    // Series matches title ("三体"), so distinct series header is omitted
    expect(copiedMd).not.toContain('Series:');
    expect(copiedMd).toContain('## Bookmarks');
    expect(copiedMd).toContain('- Harbor farewell (*Chapter 3: Departure · 67% · ');

    const statuses = Array.from(
      bookmarksDialog.querySelectorAll<HTMLElement>('[role="status"]'),
    ).map((el) => el.textContent?.trim() ?? '');
    expect(statuses).toContain('Markdown copied.');

    let capturedDownload = '';
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:bm-export');
    URL.revokeObjectURL = vi.fn();
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function captureClick(this: HTMLAnchorElement) {
        capturedDownload = this.download;
      });
    try {
      exportBtn!.click();
      await settle();
      expect(capturedDownload).toBe('三体-bookmarks.md');
    } finally {
      anchorClickSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('captures chapter and visible page snippet when bookmarking, backfills legacy marks without overwriting custom names, and supports search/sort/chapter filters in #reader-bookmarks', async () => {
    const legacyBookmarks = JSON.stringify([
      {
        id: 'epubcfi(/6/6!/4/2/1:0)|ch3.xhtml',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        href: 'ch3.xhtml',
        percentage: 0.72,
        label: '72% · ch3.xhtml',
        savedAt: '2026-04-01T10:00:00.000Z',
      },
      {
        id: 'epubcfi(/6/2!/4/2/1:0)|ch1.xhtml',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'ch1.xhtml',
        percentage: 0.12,
        label: 'My custom arrival note',
        savedAt: '2026-04-02T10:00:00.000Z',
      },
    ]);
    const legacyHistory = JSON.stringify([
      {
        id: 'epubcfi(/6/4!/4/2/1:0)|ch2.xhtml',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'ch2.xhtml',
        percentage: 0.41,
        label: '41% · ch2.xhtml',
        savedAt: '2026-04-03T10:00:00.000Z',
      },
    ]);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerBookmarks:book-rich-marks', legacyBookmarks],
        ['readerHistory:book-rich-marks', legacyHistory],
      ]),
    );
    mocks.getVisiblePassagesImpl.mockReturnValue([
      {
        cfi: 'epubcfi(/6/4!/4/4/1:0)',
        text: 'Lanterns swayed gently above the wet cobblestone quay.',
      },
    ]);

    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-rich-marks',
        title: 'Harbor Chronicles',
        author: 'N. K. Author',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Relocate to Chapter 2 and save a new bookmark via the corner ribbon
    mocks.getHandlers()!.onRelocated(
      {
        cfi: 'epubcfi(/6/4!/4/4/1:0)',
        endCfi: 'epubcfi(/6/4!/4/8/1:0)',
        href: 'ch2.xhtml',
        xpath: null,
        percentage: 0.45,
        spineIndex: 1,
        pageIndex: 1,
        pageCount: 6,
      },
      'page',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();

    const bookmarkBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Bookmark this page"]',
    );
    expect(bookmarkBtn).not.toBeNull();
    bookmarkBtn!.click();
    await settle();

    // Open Marks sheet
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const dialog = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    expect(dialog).not.toBeNull();

    // Verify backfilled legacy mark preserved custom name and resolved chapter titles without raw filenames
    const cardTexts = Array.from(
      dialog.querySelectorAll<HTMLElement>('li[data-bookmark-index]'),
    ).map((el) => el.textContent ?? '');
    expect(cardTexts).toHaveLength(3);
    // Default sort is reading order: ch1 -> ch2 -> ch3
    expect(cardTexts[0]).toContain('Chapter 1: Arrival');
    expect(cardTexts[0]).toContain('My custom arrival note');
    expect(cardTexts[1]).toContain('Chapter 2: Lanterns');
    expect(cardTexts[1]).toContain('Lanterns swayed gently above the wet cobblestone quay.');
    expect(cardTexts[2]).toContain('Chapter 3: Departure');
    expect(cardTexts[2]).not.toContain('ch3.xhtml');

    // Recent locations should also display resolved chapter title rather than raw ch2.xhtml
    const historyButtons = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        '[aria-labelledby="reader-history-list-title"] button',
      ),
    ).map((el) => el.textContent ?? '');
    expect(historyButtons.some((text) => text.includes('Chapter 2: Lanterns'))).toBe(true);
    expect(historyButtons.some((text) => text.includes('ch2.xhtml'))).toBe(false);

    // Search by snippet text filters to Chapter 2 bookmark
    const searchInput = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(searchInput).not.toBeNull();
    searchInput.value = 'cobblestone';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const searchedCards = dialog.querySelectorAll('li[data-bookmark-index]');
    expect(searchedCards).toHaveLength(1);
    expect(searchedCards[0]!.textContent).toContain('Chapter 2: Lanterns');

    // Copy Markdown exports only the filtered subset
    const copyBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy filtered Markdown (1)',
    )!;
    copyBtn.click();
    await settle();
    expect(writeText).toHaveBeenCalledOnce();
    const filteredMd = writeText.mock.calls[0]![0];
    expect(filteredMd).toContain('Chapter 2: Lanterns');
    expect(filteredMd).toContain('  > Lanterns swayed gently above the wet cobblestone quay.');
    expect(filteredMd).not.toContain('Chapter 3: Departure');

    // Clear filters restores all 3 bookmarks
    const clearBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear filters',
    )!;
    clearBtn.click();
    await settle();
    expect(dialog.querySelectorAll('li[data-bookmark-index]')).toHaveLength(3);

    // Toggle sort order to newest-first puts newly saved Chapter 2 bookmark first
    const sortSelect = dialog.querySelector<HTMLSelectElement>('select[aria-label="Sort order"]')!;
    sortSelect.value = 'newest';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    const newestCards = Array.from(dialog.querySelectorAll<HTMLElement>('li[data-bookmark-index]'));
    expect(newestCards[0]!.textContent).toContain('Chapter 2: Lanterns');

    // Chapter filter narrows to Chapter 3
    const chapterSelect = dialog.querySelector<HTMLSelectElement>('select[aria-label="Chapter"]')!;
    chapterSelect.value = 'Chapter 3: Departure';
    chapterSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    const ch3Cards = dialog.querySelectorAll('li[data-bookmark-index]');
    expect(ch3Cards).toHaveLength(1);
    expect(ch3Cards[0]!.textContent).toContain('Chapter 3: Departure');
  });

  it('sets aria-current="location" only on current-page bookmark location buttons and keeps polite filter status live regions mounted in #reader-bookmarks and #reader-annotations', async () => {
    const savedBookmarks = [
      {
        id: 'epubcfi(/6/2!/4/2/1:0)|ch1.xhtml',
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'ch1.xhtml',
        chapter: 'Chapter 1: Arrival',
        excerpt: 'Harbor mist lifted at dawn.',
        percentage: 0.15,
        label: 'Dawn arrival',
        savedAt: '2026-04-01T10:00:00.000Z',
      },
      {
        id: 'epubcfi(/6/4!/4/4/1:0)|ch2.xhtml',
        cfi: 'epubcfi(/6/4!/4/4/1:0)',
        href: 'ch2.xhtml',
        chapter: 'Chapter 2: Lanterns',
        excerpt: 'Lanterns swayed above the wet pier.',
        percentage: 0.45,
        label: 'Lantern pier',
        savedAt: '2026-04-02T10:00:00.000Z',
      },
    ];
    const savedAnnotations = [
      {
        id: 'ann-ch1',
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:24)',
        excerpt: 'Harbor mist lifted at dawn.',
        note: 'Opening motif',
        createdAt: '2026-04-01T11:00:00.000Z',
        href: 'ch1.xhtml',
        chapter: 'Chapter 1: Arrival',
        percentage: 0.16,
      },
      {
        id: 'ann-ch2',
        cfi: 'epubcfi(/6/4!/4/4,/1:0,/1:26)',
        excerpt: 'Lanterns swayed above the wet pier.',
        note: '',
        createdAt: '2026-04-02T11:00:00.000Z',
        href: 'ch2.xhtml',
        chapter: 'Chapter 2: Lanterns',
        percentage: 0.46,
      },
    ];

    mocks.getPreferencesMock.mockResolvedValue(
      new Map([
        ['readerBookmarks:book-a11y-status', JSON.stringify(savedBookmarks)],
        ['readerAnnotations:book-a11y-status', JSON.stringify(savedAnnotations)],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-a11y-status',
        title: 'Harbor Chronicles',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    // Relocate to Chapter 2 so only the second bookmark is on the current page
    mocks.getHandlers()!.onRelocated(
      {
        cfi: 'epubcfi(/6/4!/4/4/1:0)',
        endCfi: 'epubcfi(/6/4!/4/8/1:0)',
        href: 'ch2.xhtml',
        xpath: null,
        percentage: 0.45,
        spineIndex: 1,
        pageIndex: 1,
        pageCount: 6,
      },
      'page',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();

    // Open Bookmarks panel
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();

    const bookmarksDialog = target.querySelector<HTMLElement>('#reader-bookmarks')!;
    expect(bookmarksDialog).not.toBeNull();

    // 1. Verify aria-current="location" is set only on current-page bookmark location buttons
    const locationButtons = Array.from(
      bookmarksDialog.querySelectorAll<HTMLButtonElement>(
        'button[data-reader-focus="bookmark-location"]',
      ),
    );
    expect(locationButtons).toHaveLength(2);
    expect(locationButtons[0]!.getAttribute('aria-current')).toBeNull();
    expect(locationButtons[1]!.getAttribute('aria-current')).toBe('location');

    // Entering and canceling inline rename restores aria-current="location"
    const renameCurrentBtn = bookmarksDialog.querySelector<HTMLButtonElement>(
      `button[data-reader-focus="bookmark-rename"][data-reader-focus-id="${savedBookmarks[1]!.id}"]`,
    )!;
    renameCurrentBtn.click();
    await settle();
    expect(
      bookmarksDialog.querySelector(
        `button[data-reader-focus="bookmark-location"][data-reader-focus-id="${savedBookmarks[1]!.id}"]`,
      ),
    ).toBeNull();
    const cancelRenameBtn = Array.from(
      bookmarksDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelRenameBtn.click();
    await settle();
    expect(
      bookmarksDialog
        .querySelector<HTMLButtonElement>(
          `button[data-reader-focus="bookmark-location"][data-reader-focus-id="${savedBookmarks[1]!.id}"]`,
        )!
        .getAttribute('aria-current'),
    ).toBe('location');

    // 2. Verify persistent polite filter status region in #reader-bookmarks
    const bookmarkFilterStatus = bookmarksDialog.querySelector<HTMLElement>(
      'p[role="status"][aria-live="polite"]',
    )!;
    expect(bookmarkFilterStatus).not.toBeNull();
    expect(bookmarkFilterStatus.classList.contains('sr-only')).toBe(true);
    expect(bookmarkFilterStatus.textContent?.trim()).toBe('');

    const bookmarkSearchInput = bookmarksDialog.querySelector<HTMLInputElement>(
      '#reader-bookmarks-search',
    )!;
    changeValue(bookmarkSearchInput, 'Lantern');
    await settle();
    expect(bookmarksDialog.querySelector<HTMLElement>('p[role="status"][aria-live="polite"]')).toBe(
      bookmarkFilterStatus,
    );
    expect(bookmarkFilterStatus.classList.contains('sr-only')).toBe(false);
    expect(bookmarkFilterStatus.textContent?.trim()).toBe('1 of 2 shown');

    // Zero-match filter announces count + noMatches while keeping visible empty-state <p>
    changeValue(bookmarkSearchInput, 'nonexistent-bookmark-query');
    await settle();
    expect(bookmarksDialog.querySelector<HTMLElement>('p[role="status"][aria-live="polite"]')).toBe(
      bookmarkFilterStatus,
    );
    expect(bookmarkFilterStatus.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '0 of 2 shown No bookmarks match your filters.',
    );
    const visibleBookmarkEmpty = Array.from(
      bookmarksDialog.querySelectorAll<HTMLParagraphElement>('p'),
    ).find(
      (p) =>
        p !== bookmarkFilterStatus && p.textContent?.trim() === 'No bookmarks match your filters.',
    );
    expect(visibleBookmarkEmpty).toBeDefined();

    // Clear filters via button keeps the live region mounted (.sr-only) and announces restored count
    const clearBookmarkFiltersBtn = Array.from(
      bookmarksDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Clear filters')!;
    clearBookmarkFiltersBtn.click();
    await settle();
    expect(bookmarksDialog.querySelector<HTMLElement>('p[role="status"][aria-live="polite"]')).toBe(
      bookmarkFilterStatus,
    );
    expect(bookmarkFilterStatus.classList.contains('sr-only')).toBe(true);
    expect(bookmarkFilterStatus.textContent?.trim()).toBe('2 of 2 shown');

    // Manual input reset also announces restored count in the same live region
    changeValue(bookmarkSearchInput, 'Dawn');
    await settle();
    expect(bookmarkFilterStatus.textContent?.trim()).toBe('1 of 2 shown');
    changeValue(bookmarkSearchInput, '');
    await settle();
    expect(bookmarkFilterStatus.classList.contains('sr-only')).toBe(true);
    expect(bookmarkFilterStatus.textContent?.trim()).toBe('2 of 2 shown');

    // Closing and reopening #reader-bookmarks resets the filter-announcement flag
    bookmarksDialog
      .querySelector<HTMLButtonElement>('button[aria-label="Close bookmarks and history"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();
    const reopenedBookmarkStatus = target
      .querySelector<HTMLElement>('#reader-bookmarks')!
      .querySelector<HTMLElement>('p[role="status"][aria-live="polite"]')!;
    expect(reopenedBookmarkStatus.classList.contains('sr-only')).toBe(true);
    expect(reopenedBookmarkStatus.textContent?.trim()).toBe('');

    // 3. Open Annotations panel and verify persistent polite filter status region
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const annotationsDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    expect(annotationsDialog).not.toBeNull();

    const annotationFilterStatus = annotationsDialog.querySelector<HTMLElement>(
      'p[role="status"][aria-live="polite"]',
    )!;
    expect(annotationFilterStatus).not.toBeNull();
    expect(annotationFilterStatus.classList.contains('sr-only')).toBe(true);
    expect(annotationFilterStatus.textContent?.trim()).toBe('');

    const annotationSearchInput = annotationsDialog.querySelector<HTMLInputElement>(
      '#reader-annotations-search',
    )!;
    changeValue(annotationSearchInput, 'Opening motif');
    await settle();
    expect(
      annotationsDialog.querySelector<HTMLElement>('p[role="status"][aria-live="polite"]'),
    ).toBe(annotationFilterStatus);
    expect(annotationFilterStatus.classList.contains('sr-only')).toBe(false);
    expect(annotationFilterStatus.textContent?.trim()).toBe('1 of 2 shown');

    // Zero-match filter announces count + noMatches while keeping visible empty-state <p>
    changeValue(annotationSearchInput, 'nonexistent-annotation-query');
    await settle();
    expect(
      annotationsDialog.querySelector<HTMLElement>('p[role="status"][aria-live="polite"]'),
    ).toBe(annotationFilterStatus);
    expect(annotationFilterStatus.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '0 of 2 shown No highlights match your filters.',
    );
    const visibleAnnotationEmpty = Array.from(
      annotationsDialog.querySelectorAll<HTMLParagraphElement>('p'),
    ).find(
      (p) =>
        p !== annotationFilterStatus &&
        p.textContent?.trim() === 'No highlights match your filters.',
    );
    expect(visibleAnnotationEmpty).toBeDefined();

    // Clear filters via button keeps live region mounted (.sr-only) and announces restored count
    const clearAnnotationFiltersBtn = Array.from(
      annotationsDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Clear filters')!;
    clearAnnotationFiltersBtn.click();
    await settle();
    expect(
      annotationsDialog.querySelector<HTMLElement>('p[role="status"][aria-live="polite"]'),
    ).toBe(annotationFilterStatus);
    expect(annotationFilterStatus.classList.contains('sr-only')).toBe(true);
    expect(annotationFilterStatus.textContent?.trim()).toBe('2 of 2 shown');

    // Manual input reset also announces restored count
    changeValue(annotationSearchInput, 'Lantern');
    await settle();
    expect(annotationFilterStatus.textContent?.trim()).toBe('1 of 2 shown');
    changeValue(annotationSearchInput, '');
    await settle();
    expect(annotationFilterStatus.classList.contains('sr-only')).toBe(true);
    expect(annotationFilterStatus.textContent?.trim()).toBe('2 of 2 shown');

    // Closing and reopening #reader-annotations resets the filter-announcement flag
    annotationsDialog
      .querySelector<HTMLButtonElement>('button[aria-label="Close highlights and notes"]')!
      .click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const reopenedAnnotationStatus = target
      .querySelector<HTMLElement>('#reader-annotations')!
      .querySelector<HTMLElement>('p[role="status"][aria-live="polite"]')!;
    expect(reopenedAnnotationStatus.classList.contains('sr-only')).toBe(true);
    expect(reopenedAnnotationStatus.textContent?.trim()).toBe('');
  });
});
