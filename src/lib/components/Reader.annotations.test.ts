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

  const annotationsByBook = new Map<string, StoredAnnotation[]>();

  const getPreferencesMock = vi.fn<(keys: string[]) => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<(entries: ReadonlyMap<string, string>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const getBookAnnotationsMock = vi.fn<(bookId: string) => Promise<StoredAnnotation[]>>(
    (bookId: string) => Promise.resolve([...(annotationsByBook.get(bookId) ?? [])]),
  );
  const getBookBookmarksMock = vi.fn(() => Promise.resolve([]));
  const getBookHistoryMock = vi.fn(() => Promise.resolve([]));
  const recordBookHistoryMock = vi.fn(() => Promise.resolve([]));
  const saveBookAnnotationMock = vi.fn(
    async (
      bookId: string,
      input: {
        cfi: string;
        excerpt: string;
        note: string;
        href?: string;
        chapter?: string;
        chapterTitle?: string;
        percentage?: number;
      },
    ): Promise<StoredAnnotation> => {
      const current = annotationsByBook.get(bookId) ?? [];
      const existingIndex = current.findIndex((item) => item.cfi.trim() === input.cfi.trim());
      const chapter = input.chapter ?? input.chapterTitle;
      if (existingIndex >= 0) {
        const updated: StoredAnnotation = {
          ...current[existingIndex]!,
          excerpt: input.excerpt,
          note: input.note || current[existingIndex]!.note,
          ...(input.href ? { href: input.href } : {}),
          ...(chapter ? { chapter, chapterTitle: chapter } : {}),
          ...(input.percentage !== undefined ? { percentage: input.percentage } : {}),
        };
        const next = current.map((item, idx) => (idx === existingIndex ? updated : item));
        annotationsByBook.set(bookId, next);
        return updated;
      }
      const created: StoredAnnotation = {
        id: `${new Date().toISOString()}:${input.cfi.trim()}`,
        cfi: input.cfi.trim(),
        excerpt: input.excerpt.trim(),
        note: input.note.trim(),
        createdAt: new Date().toISOString(),
        ...(input.href ? { href: input.href } : {}),
        ...(chapter ? { chapter, chapterTitle: chapter } : {}),
        ...(input.percentage !== undefined ? { percentage: input.percentage } : {}),
      };
      annotationsByBook.set(bookId, [...current, created]);
      return created;
    },
  );
  const updateBookAnnotationNoteMock = vi.fn(
    async (
      bookId: string,
      annotationId: string,
      note: string,
    ): Promise<StoredAnnotation | null> => {
      const current = annotationsByBook.get(bookId) ?? [];
      const idx = current.findIndex((item) => item.id === annotationId);
      if (idx < 0) return null;
      const updated: StoredAnnotation = { ...current[idx]!, note: note.trim() };
      const next = current.map((item, index) => (index === idx ? updated : item));
      annotationsByBook.set(bookId, next);
      return updated;
    },
  );
  const deleteBookAnnotationMock = vi.fn(async (bookId: string, annotationId: string) => {
    const current = annotationsByBook.get(bookId) ?? [];
    annotationsByBook.set(
      bookId,
      current.filter((item) => item.id !== annotationId),
    );
  });
  const saveResolvedBookAnnotationsMock = vi.fn(
    async (bookId: string, resolved: readonly StoredAnnotation[]) => {
      const current = annotationsByBook.get(bookId) ?? [];
      const byId = new Map(resolved.map((item) => [item.id, item]));
      annotationsByBook.set(
        bookId,
        current.map((item) => {
          const updated = byId.get(item.id);
          return updated ? { ...item, ...updated } : item;
        }),
      );
    },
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
    displayStudyLocation = vi.fn(() => Promise.resolve(false));
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve());
    applyAppearance = vi.fn();
    updateHighlights = vi.fn();
    clearTextSelection = vi.fn();
    describeSelection = vi.fn(() => null);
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
    getBookAnnotationsMock,
    getBookBookmarksMock,
    getBookHistoryMock,
    recordBookHistoryMock,
    saveBookAnnotationMock,
    updateBookAnnotationNoteMock,
    deleteBookAnnotationMock,
    saveResolvedBookAnnotationsMock,
    seedBookAnnotations: (bookId: string, items: StoredAnnotation[]) => {
      annotationsByBook.set(
        bookId,
        items.map((item) => ({ ...item })),
      );
    },
    getStoredAnnotations: (bookId: string) => [...(annotationsByBook.get(bookId) ?? [])],
    clearStoredAnnotations: () => {
      annotationsByBook.clear();
    },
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
    deleteBookAnnotation: mocks.deleteBookAnnotationMock,
    deleteBookBookmark: vi.fn(),
    getBookAnnotations: mocks.getBookAnnotationsMock,
    getBookBookmarks: mocks.getBookBookmarksMock,
    getBookHistory: mocks.getBookHistoryMock,
    getPreferences: mocks.getPreferencesMock,
    recordBookHistory: mocks.recordBookHistoryMock,
    renameBookBookmark: vi.fn(),
    saveBookAnnotation: mocks.saveBookAnnotationMock,
    saveBookBookmark: vi.fn(),
    saveResolvedBookAnnotations: mocks.saveResolvedBookAnnotationsMock,
    saveResolvedBookBookmarks: vi.fn(),
    setPreferences: mocks.setPreferencesMock,
    updateBookAnnotationNote: mocks.updateBookAnnotationNoteMock,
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
    mocks.clearStoredAnnotations();
    mocks.getBookAnnotationsMock.mockClear();
    mocks.saveBookAnnotationMock.mockClear();
    mocks.updateBookAnnotationNoteMock.mockClear();
    mocks.deleteBookAnnotationMock.mockClear();
    mocks.saveResolvedBookAnnotationsMock.mockClear();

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
    mocks.seedBookAnnotations('book-notes', [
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

    // Legacy entries were backfilled via ReaderSession + TOC and persisted to study storage
    expect(mocks.saveResolvedBookAnnotationsMock).toHaveBeenCalled();
    const backfilled = mocks.getStoredAnnotations('book-notes');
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
      'navigation',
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

    const savedAll = mocks.getStoredAnnotations('book-notes');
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

    // Copy Markdown groups entries in reading order under ## <chapter> headings without raw ISO timestamps
    const copyMarkdownBtn = Array.from(panel!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    );
    expect(copyMarkdownBtn).toBeDefined();
    copyMarkdownBtn!.click();
    await settle();

    expect(writeText).toHaveBeenCalledOnce();
    const exported = writeText.mock.calls[0]![0];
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

    mocks.seedBookAnnotations('book-200', twoHundredItems);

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
    expect(panel.querySelectorAll('article')).toHaveLength(MAX_ANNOTATIONS);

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

    expect(panel.querySelectorAll('article')).toHaveLength(MAX_ANNOTATIONS);
    expect(document.activeElement).toBe(searchInput);
  });

  it('falls back to annotation.href when displayCfi returns false and opens z-40 alertdialog on failure while preserving #reader-annotations and restoring focus', async () => {
    mocks.seedBookAnnotations('book-jump', [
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

    mocks.seedBookAnnotations('book-race', [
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
});
