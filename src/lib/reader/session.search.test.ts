// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

type MockMatch = { cfi: string; excerpt: string };

type MockSpineSection = {
  href: string;
  index: number;
  document?: Document | undefined;
  contents?: Element | undefined;
  load: ReturnType<typeof vi.fn>;
  cfiFromRange: ReturnType<typeof vi.fn>;
  unload: ReturnType<typeof vi.fn>;
};

type MockRenditionState = {
  hooks: { content: { register: ReturnType<typeof vi.fn> } };
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  started: Promise<void>;
  themes: { register: ReturnType<typeof vi.fn>; select: ReturnType<typeof vi.fn> };
  annotations: { highlight: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
  display: ReturnType<typeof vi.fn>;
  next: ReturnType<typeof vi.fn>;
  prev: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  location?: { start: { cfi: string; href: string; index: number } } | undefined;
  currentLocation?: (() => unknown) | undefined;
};

const { createMockSpineContentHook, mockBook, mockRendition, setSections } = vi.hoisted(() => {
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

  let sections: MockSpineSection[] = [];
  const rendition: MockRenditionState = {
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
  };
  const book = {
    load: vi.fn(async () => document),
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    spine: {
      hooks: { content: createMockSpineContentHook() },
      each: vi.fn((visit: (section: MockSpineSection) => void) => {
        for (const section of sections) visit(section);
      }),
    },
    navigation: { toc: [] },
  };
  return {
    createMockSpineContentHook,
    mockBook: book,
    mockRendition: rendition,
    setSections: (next: MockSpineSection[]) => {
      sections = next;
    },
  };
});

vi.mock('epubjs', () => ({ default: vi.fn(() => mockBook) }));

import { DEFAULT_SEARCH_CHAPTER_LIMIT } from './search';
import { ReaderSession } from './session';

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function makeSection(
  index: number,
  matches: MockMatch[],
  options: { wasLoaded?: boolean; onLoad?: () => void; onMatch?: () => void } = {},
): MockSpineSection {
  const paragraphs =
    matches.length > 0
      ? matches.map((match) => `<p>${escapeXml(match.excerpt)}</p>`).join('')
      : '<p>Quiet chapter with no target term.</p>';
  const parsedDoc = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml"><body>${paragraphs}</body></html>`,
    'application/xhtml+xml',
  );
  const paragraphElements = Array.from(parsedDoc.getElementsByTagName('p'));
  const section: MockSpineSection = {
    href: `chapter-${index + 1}.xhtml`,
    index,
    document: options.wasLoaded ? parsedDoc : undefined,
    contents: options.wasLoaded ? parsedDoc.documentElement : undefined,
    load: vi.fn(async () => {
      section.document = parsedDoc;
      section.contents = parsedDoc.documentElement;
      options.onLoad?.();
    }),
    cfiFromRange: vi.fn((range: Range) => {
      options.onMatch?.();
      const parent =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      const paragraph = parent?.closest('p') ?? null;
      const matchIdx = paragraph ? paragraphElements.indexOf(paragraph) : -1;
      const match = matchIdx >= 0 ? matches[matchIdx] : undefined;
      return match ? match.cfi : `cfi-${index}-${matchIdx}`;
    }),
    unload: vi.fn(() => {
      section.document = undefined;
      section.contents = undefined;
    }),
  };
  return section;
}

describe('ReaderSession search batches and transient highlights', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete mockRendition.location;
    delete mockRendition.currentLocation;
    mockRendition.display.mockImplementation(async () => {});
    mockRendition.next.mockImplementation(async () => {});
    mockRendition.prev.mockImplementation(async () => {});
    mockBook.spine.hooks.content = createMockSpineContentHook();
    setSections([]);
  });

  it('caps search batches, reports chapter counts, resumes mid-section and across sections, and unloads unrendered chapters', async () => {
    const ch1 = makeSection(
      0,
      [
        { cfi: 'cfi-1', excerpt: `${'a'.repeat(450)} Harbor light` },
        { cfi: 'cfi-2', excerpt: 'Second harbor match' },
      ],
      { wasLoaded: true },
    );
    const ch2 = makeSection(1, [
      { cfi: 'cfi-3', excerpt: 'Third harbor match' },
      { cfi: 'cfi-4', excerpt: 'Fourth harbor match' },
    ]);
    const ch3 = makeSection(2, [{ cfi: 'cfi-5', excerpt: 'Fifth harbor match' }]);
    const ch4 = makeSection(3, []);
    setSections([ch1, ch2, ch3, ch4]);

    const session = new ReaderSession('book.epub');

    const first = await session.searchBatch('harbor', undefined, 3);
    expect(first.results.map((item) => item.cfi)).toEqual(['cfi-1', 'cfi-2', 'cfi-3']);
    expect(first.results[0]?.excerpt.toLowerCase()).toContain('harbor');
    expect(first.results[0]?.segments).toContainEqual({ text: 'Harbor', match: true });
    expect(first.scannedChapters).toBe(2);
    expect(first.skippedChapters).toBe(2);
    expect(first.totalChapters).toBe(4);
    expect(first.nextCursor).toEqual({ sectionIndex: 1, matchIndex: 1 });

    // Rendered section stays loaded; unrendered section unloads in finally even on early batch return.
    expect(ch1.unload).not.toHaveBeenCalled();
    expect(ch2.unload).toHaveBeenCalledOnce();
    expect(ch3.load).not.toHaveBeenCalled();
    expect(ch4.load).not.toHaveBeenCalled();

    const second = await session.searchBatch('harbor', undefined, 3, first.nextCursor);
    expect(second.results.map((item) => item.cfi)).toEqual(['cfi-4', 'cfi-5']);
    expect(second.scannedChapters).toBe(3);
    expect(second.skippedChapters).toBe(0);
    expect(second.totalChapters).toBe(4);
    expect(second.nextCursor).toBeNull();
    expect(ch2.unload).toHaveBeenCalledTimes(2);
    expect(ch3.unload).toHaveBeenCalledOnce();
    expect(ch4.unload).toHaveBeenCalledOnce();

    session.destroy();
  });

  it('does not report truncation when the batch limit lands on the final match of the final chapter', async () => {
    const ch1 = makeSection(0, [{ cfi: 'cfi-1', excerpt: 'Harbor one' }]);
    const ch2 = makeSection(1, [
      { cfi: '', excerpt: 'Ignored empty harbor' },
      { cfi: 'cfi-2', excerpt: 'Harbor two' },
    ]);
    setSections([ch1, ch2]);

    const session = new ReaderSession('book.epub');
    const batch = await session.searchBatch('harbor', undefined, 2);

    expect(batch.results).toHaveLength(2);
    expect(batch.scannedChapters).toBe(2);
    expect(batch.skippedChapters).toBe(0);
    expect(batch.nextCursor).toBeNull();

    session.destroy();
  });

  it('bounds long no-match EPUBs by chapterLimit per call, unloads scanned chapters, and finishes without a dead cursor', async () => {
    const sections = Array.from({ length: 60 }, (_, index) =>
      makeSection(index, [], { wasLoaded: index === 0 }),
    );
    setSections(sections);

    const session = new ReaderSession('book.epub');

    const first = await session.searchBatch('absent-term');
    expect(first).toEqual({
      results: [],
      scannedChapters: DEFAULT_SEARCH_CHAPTER_LIMIT,
      skippedChapters: 60 - DEFAULT_SEARCH_CHAPTER_LIMIT,
      totalChapters: 60,
      nextCursor: { sectionIndex: DEFAULT_SEARCH_CHAPTER_LIMIT, matchIndex: 0 },
    });
    expect(sections[0]!.unload).not.toHaveBeenCalled();
    for (let i = 1; i < DEFAULT_SEARCH_CHAPTER_LIMIT; i += 1) {
      expect(sections[i]!.load).toHaveBeenCalledOnce();
      expect(sections[i]!.unload).toHaveBeenCalledOnce();
    }
    for (let i = DEFAULT_SEARCH_CHAPTER_LIMIT; i < 60; i += 1) {
      expect(sections[i]!.load).not.toHaveBeenCalled();
    }

    const second = await session.searchBatch('absent-term', undefined, 100, first.nextCursor);
    expect(second).toEqual({
      results: [],
      scannedChapters: DEFAULT_SEARCH_CHAPTER_LIMIT,
      skippedChapters: 60 - DEFAULT_SEARCH_CHAPTER_LIMIT * 2,
      totalChapters: 60,
      nextCursor: { sectionIndex: DEFAULT_SEARCH_CHAPTER_LIMIT * 2, matchIndex: 0 },
    });
    expect(sections[DEFAULT_SEARCH_CHAPTER_LIMIT * 2]!.load).not.toHaveBeenCalled();

    const third = await session.searchBatch('absent-term', undefined, 100, second.nextCursor);
    expect(third).toEqual({
      results: [],
      scannedChapters: 60 - DEFAULT_SEARCH_CHAPTER_LIMIT * 2,
      skippedChapters: 0,
      totalChapters: 60,
      nextCursor: null,
    });
    for (const section of sections) {
      expect(section.load).toHaveBeenCalledOnce();
    }

    // Exact multiple of chapterLimit finishes cleanly on the final chapter with nextCursor = null.
    session.destroy();
    const exactMultiple = Array.from({ length: DEFAULT_SEARCH_CHAPTER_LIMIT * 2 }, (_, index) =>
      makeSection(index, []),
    );
    setSections(exactMultiple);
    const exactSession = new ReaderSession('exact-book.epub');
    const batchOne = await exactSession.searchBatch('absent-term');
    expect(batchOne.nextCursor).toEqual({
      sectionIndex: DEFAULT_SEARCH_CHAPTER_LIMIT,
      matchIndex: 0,
    });
    const batchTwo = await exactSession.searchBatch(
      'absent-term',
      undefined,
      100,
      batchOne.nextCursor,
    );
    expect(batchTwo.scannedChapters).toBe(DEFAULT_SEARCH_CHAPTER_LIMIT);
    expect(batchTwo.skippedChapters).toBe(0);
    expect(batchTwo.nextCursor).toBeNull();

    exactSession.destroy();
  });

  it('resumes sparse and mixed mid-chapter batches across a long spine without duplicates or gaps', async () => {
    const matchBySection = new Map<number, MockMatch[]>([
      [
        0,
        [
          { cfi: 'cfi-0-0', excerpt: 'Harbor alpha' },
          { cfi: 'cfi-0-1', excerpt: 'Harbor beta' },
          { cfi: 'cfi-0-2', excerpt: 'Harbor gamma' },
          { cfi: 'cfi-0-3', excerpt: 'Harbor delta' },
        ],
      ],
      [7, [{ cfi: 'cfi-7-0', excerpt: 'Harbor seven' }]],
      [
        14,
        [
          { cfi: 'cfi-14-0', excerpt: 'Harbor fourteen a' },
          { cfi: 'cfi-14-1', excerpt: 'Harbor fourteen b' },
        ],
      ],
      [29, [{ cfi: 'cfi-29-0', excerpt: 'Harbor twenty-nine' }]],
      [41, [{ cfi: 'cfi-41-0', excerpt: 'Harbor final' }]],
    ]);
    const expectedCfis = [...matchBySection.values()].flat().map((match) => match.cfi);
    const sections = Array.from({ length: 42 }, (_, index) =>
      makeSection(index, matchBySection.get(index) ?? []),
    );
    setSections(sections);

    const session = new ReaderSession('book.epub');
    const collectedCfis: string[] = [];
    const batchSizes: Array<{ matches: number; chapters: number }> = [];
    let cursor = null;

    do {
      const batch = await session.searchBatch('harbor', undefined, 3, cursor, 8);
      expect(batch.results.length).toBeLessThanOrEqual(3);
      expect(batch.scannedChapters).toBeLessThanOrEqual(8);
      batchSizes.push({ matches: batch.results.length, chapters: batch.scannedChapters });
      collectedCfis.push(...batch.results.map((item) => item.cfi));
      cursor = batch.nextCursor;
    } while (cursor !== null);

    expect(batchSizes.length).toBeGreaterThanOrEqual(6);
    expect(collectedCfis).toEqual(expectedCfis);
    expect(new Set(collectedCfis).size).toBe(expectedCfis.length);
    for (let i = 1; i < sections.length; i += 1) {
      expect(sections[i]!.load).toHaveBeenCalledOnce();
      expect(sections[i]!.unload).toHaveBeenCalledOnce();
    }
    // Section 0 stopped mid-chapter after 3 matches and resumed at matchIndex 3 on batch 2.
    expect(sections[0]!.load).toHaveBeenCalledTimes(2);
    expect(sections[0]!.unload).toHaveBeenCalledTimes(2);

    session.destroy();
  });

  it('honors AbortSignal cancellation during batch continuation and still unloads unrendered chapters', async () => {
    const controller = new AbortController();
    const ch1 = makeSection(0, [{ cfi: 'cfi-1', excerpt: 'Harbor one' }]);
    const ch2 = makeSection(1, [{ cfi: 'cfi-2', excerpt: 'Harbor two' }], {
      onLoad: () => controller.abort(),
    });
    const ch3 = makeSection(2, [{ cfi: 'cfi-3', excerpt: 'Harbor three' }]);
    setSections([ch1, ch2, ch3]);

    const session = new ReaderSession('book.epub');
    const first = await session.searchBatch('harbor', undefined, 1);
    expect(first.nextCursor).toEqual({ sectionIndex: 1, matchIndex: 0 });

    await expect(
      session.searchBatch('harbor', controller.signal, 1, first.nextCursor),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(ch2.unload).toHaveBeenCalledOnce();
    expect(ch3.load).not.toHaveBeenCalled();

    session.destroy();
  });

  it('applies a distinct transient search highlight and restores overlapping user highlights on move and clear', async () => {
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    viewport.append(container);

    const sharedCfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:6)';
    const secondCfi = 'epubcfi(/6/4!/4/2/1:0,/1:4,/1:10)';
    let firstRect = new DOMRect(20, 36, 140, 20);
    const secondRect = new DOMRect(48, 72, 116, 20);

    const makeHighlightView = (sectionIndex: number, getRect: (cfi: string) => DOMRect | null) => {
      const viewElement = document.createElement('div');
      viewElement.className = 'epub-view';
      const frame = document.createElement('iframe');
      viewElement.append(frame);
      container.append(viewElement);
      const doc = document.implementation.createHTMLDocument(`ch-${sectionIndex}`);
      const resizeCheck = vi.fn();
      return {
        index: sectionIndex,
        displayed: true,
        element: viewElement,
        iframe: frame,
        resizeCheck,
        contents: {
          document: doc,
          window: { frameElement: frame, scrollX: 0, scrollY: 0 },
          sectionIndex,
          resizeCheck,
          range: (cfi: string) => {
            const rect = getRect(cfi);
            return rect ? ({ getClientRects: () => [rect] } as unknown as Range) : null;
          },
        },
      };
    };

    const view0 = makeHighlightView(0, (cfi) => (cfi === sharedCfi ? firstRect : null));
    const view1 = makeHighlightView(1, (cfi) => (cfi === secondCfi ? secondRect : null));
    const renditionWithViews = mockRendition as MockRenditionState & {
      views?: () => Array<typeof view0>;
    };
    renditionWithViews.views = () => [view0, view1];

    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

    const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1] as
      ((section: { index: number }, view: unknown) => void) | undefined;
    rendered?.({ index: 0 }, view0);
    rendered?.({ index: 1 }, view1);

    const readGroupStyles = (group: Element | null) => ({
      fill: group?.getAttribute('fill') ?? '',
      'fill-opacity': group?.getAttribute('fill-opacity') ?? '',
      stroke: group?.getAttribute('stroke') ?? '',
      'stroke-opacity': group?.getAttribute('stroke-opacity') ?? '',
      'stroke-width': group?.getAttribute('stroke-width') ?? '',
      'mix-blend-mode': group?.getAttribute('mix-blend-mode') ?? '',
    });

    session.updateHighlights([{ cfi: sharedCfi }]);
    expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
    const userGroupLight = view0.element.querySelector('g.turnleaf-highlight');
    expect(userGroupLight?.getAttribute('data-epubcfi')).toBe(sharedCfi);
    const lightStyles = readGroupStyles(userGroupLight);
    expect(lightStyles).toEqual(
      expect.objectContaining({
        fill: expect.stringMatching(/^#[0-9a-f]{6}$/),
        'fill-opacity': expect.stringMatching(/^0\.\d{2}$/),
        stroke: expect.stringMatching(/^#[0-9a-f]{6}$/),
        'stroke-opacity': '1',
        'stroke-width': '1.5',
        'mix-blend-mode': 'normal',
      }),
    );

    // Activating search highlight on an existing user highlight renders a distinct mode-adaptive search group while preserving user highlight state.
    session.setSearchHighlight(sharedCfi);
    expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
    expect(mockRendition.annotations.remove).not.toHaveBeenCalled();
    expect(
      view0.element.querySelectorAll('g.turnleaf-highlight:not(.turnleaf-search-highlight)'),
    ).toHaveLength(1);
    const searchGroupOnShared = view0.element.querySelector(
      'g.turnleaf-search-highlight[data-search-match="true"]',
    );
    expect(searchGroupOnShared?.getAttribute('data-epubcfi')).toBe(sharedCfi);
    const lightSearchStyles = readGroupStyles(searchGroupOnShared);
    expect(lightSearchStyles).toEqual(
      expect.objectContaining({
        fill: expect.stringMatching(/^#[0-9a-f]{6}$/),
        'stroke-width': '2',
        'mix-blend-mode': 'normal',
      }),
    );

    // Switching reading mode and reflowing font size while search highlight overlaps sharedCfi
    // keeps turnleaf-search-highlight active, mode-adapted, and aligned without clobbering it.
    firstRect = new DOMRect(28, 52, 164, 24);
    session.applyAppearance({ ...defaultAppearance, mode: 'dark', fontSize: 22 });
    const darkSearchStyles = readGroupStyles(
      view0.element.querySelector('g.turnleaf-search-highlight[data-search-match="true"]'),
    );
    expect(darkSearchStyles.fill).not.toBe(lightSearchStyles.fill);
    const reflowedSearchRect = view0.element.querySelector('g.turnleaf-search-highlight rect');
    expect(reflowedSearchRect?.getAttribute('x')).toBe('28');
    expect(reflowedSearchRect?.getAttribute('y')).toBe('52');

    // Stepping to another match leaves the overlapping user highlight on sharedCfi using the active dark palette.
    session.setSearchHighlight(secondCfi);
    const restoredUserGroupDark = view0.element.querySelector(
      'g.turnleaf-highlight:not(.turnleaf-search-highlight)',
    );
    expect(restoredUserGroupDark?.getAttribute('data-epubcfi')).toBe(sharedCfi);
    expect(view0.element.querySelectorAll('g.turnleaf-search-highlight')).toHaveLength(0);
    const darkStyles = readGroupStyles(restoredUserGroupDark);
    expect(darkStyles.fill).not.toBe(lightStyles.fill);

    const secondSearchGroup = view1.element.querySelector(
      'g.turnleaf-search-highlight[data-search-match="true"]',
    );
    expect(secondSearchGroup?.getAttribute('data-epubcfi')).toBe(secondCfi);
    expect(readGroupStyles(secondSearchGroup)).toEqual(
      expect.objectContaining({
        fill: darkSearchStyles.fill,
        'stroke-width': '2',
        'mix-blend-mode': 'normal',
      }),
    );
    const overlay1 = view1.element.querySelector<SVGSVGElement>('svg.turnleaf-highlight-layer');
    expect(overlay1?.style.zIndex).toBe('0');
    expect(view1.iframe.style.zIndex).toBe('1');
    expect(view1.iframe.style.backgroundColor).toBe('transparent');

    // Clearing the transient search highlight removes secondCfi's overlay without deleting sharedCfi.
    session.setSearchHighlight(null);
    expect(view1.element.querySelector('svg.turnleaf-highlight-layer')).toBeNull();
    expect(view1.element.querySelectorAll('g.turnleaf-search-highlight')).toHaveLength(0);
    expect(view0.element.querySelector('g.turnleaf-highlight')?.getAttribute('data-epubcfi')).toBe(
      sharedCfi,
    );

    delete renditionWithViews.views;
    session.destroy();
  });

  it('cancels an initial search batch mid-chapter on AbortSignal and unloads the scanned chapter', async () => {
    const controller = new AbortController();
    const ch1 = makeSection(
      0,
      [
        { cfi: 'cfi-1', excerpt: 'Harbor one' },
        { cfi: 'cfi-2', excerpt: 'Harbor two' },
      ],
      { onMatch: () => controller.abort() },
    );
    const ch2 = makeSection(1, [{ cfi: 'cfi-3', excerpt: 'Harbor three' }]);
    setSections([ch1, ch2]);

    const session = new ReaderSession('book.epub');
    await expect(session.searchBatch('harbor', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    expect(ch1.unload).toHaveBeenCalledOnce();
    expect(ch2.load).not.toHaveBeenCalled();

    session.destroy();
  });

  it('repairs deferred same-spine search displays against rendition.currentLocation and eventual relocated state even when cached CFI equals the newer target', async () => {
    setSections([makeSection(0, []), makeSection(1, []), makeSection(2, [])]);

    type DisplayedLocation = {
      start: {
        cfi: string;
        href: string;
        index: number;
        displayed: { page: number; total: number };
        percentage: number;
      };
      end: { cfi: string };
    };

    const page0 = 'epubcfi(/6/2!/4/2/1:0)';
    const matchA = 'epubcfi(/6/2!/4/18/1:14)';
    const pageA = 'epubcfi(/6/2!/4/16/1:0)';
    const matchB = 'epubcfi(/6/2!/4/42/1:6)';
    const pageB = 'epubcfi(/6/2!/4/40/1:0)';
    const chapter3Start = 'epubcfi(/6/6!/4/2/1:0)';

    const targetMap = new Map<string, DisplayedLocation>([
      [
        page0,
        {
          start: {
            cfi: page0,
            href: 'chapter-1.xhtml',
            index: 0,
            displayed: { page: 1, total: 8 },
            percentage: 0,
          },
          end: { cfi: page0 },
        },
      ],
      [
        matchA,
        {
          start: {
            cfi: pageA,
            href: 'chapter-1.xhtml',
            index: 0,
            displayed: { page: 3, total: 8 },
            percentage: 0.25,
          },
          end: { cfi: pageA },
        },
      ],
      [
        matchB,
        {
          start: {
            cfi: pageB,
            href: 'chapter-1.xhtml',
            index: 0,
            displayed: { page: 6, total: 8 },
            percentage: 0.625,
          },
          end: { cfi: pageB },
        },
      ],
      [
        pageB,
        {
          start: {
            cfi: pageB,
            href: 'chapter-1.xhtml',
            index: 0,
            displayed: { page: 6, total: 8 },
            percentage: 0.625,
          },
          end: { cfi: pageB },
        },
      ],
      [
        'chapter-3.xhtml',
        {
          start: {
            cfi: chapter3Start,
            href: 'chapter-3.xhtml',
            index: 2,
            displayed: { page: 1, total: 4 },
            percentage: 0,
          },
          end: { cfi: chapter3Start },
        },
      ],
      [
        chapter3Start,
        {
          start: {
            cfi: chapter3Start,
            href: 'chapter-3.xhtml',
            index: 2,
            displayed: { page: 1, total: 4 },
            percentage: 0,
          },
          end: { cfi: chapter3Start },
        },
      ],
    ]);

    let physicalLocation: DisplayedLocation = targetMap.get(page0)!;
    const queuedRelocations: Array<() => void> = [];
    const getRelocatedListener = (): ((loc: DisplayedLocation) => void) => {
      const entry = mockRendition.on.mock.calls.find(([event]) => event === 'relocated');
      if (!entry) throw new Error('Expected relocated listener');
      return entry[1] as (loc: DisplayedLocation) => void;
    };

    const moveAndQueueRelocation = (target?: string) => {
      const resolved = (target ? targetMap.get(target) : undefined) ?? targetMap.get(page0)!;
      // Paginated EPUB.js moves the physical rendition synchronously in display(),
      // while updating rendition.location and emitting relocated later on RAF.
      physicalLocation = resolved;
      const snapshot = resolved;
      queuedRelocations.push(() => {
        mockRendition.location = {
          start: {
            cfi: snapshot.start.cfi,
            href: snapshot.start.href,
            index: snapshot.start.index,
          },
        };
        getRelocatedListener()(snapshot);
      });
    };

    const flushQueuedRelocations = () => {
      while (queuedRelocations.length > 0) {
        queuedRelocations.shift()?.();
      }
    };

    mockRendition.currentLocation = () => physicalLocation;
    mockRendition.display.mockImplementation(async (target?: string) => {
      moveAndQueueRelocation(target);
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      page0,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    flushQueuedRelocations();
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ cfi: page0, href: 'chapter-1.xhtml', pageIndex: 0 }),
      'restore',
    );
    onLocation.mockClear();
    mockRendition.display.mockClear();

    // Case 1: Same-spine search result A is deferred; newer search result B (even when B's target === B's column CFI)
    // settles first AND updates cached rendition.location / session.current to pageB.
    // Then older A resolves late, physically scrolling the rendition back to pageA before A's delayed relocated fires.
    let finishDeferredA!: () => void;
    mockRendition.display.mockImplementationOnce(
      (target?: string) =>
        new Promise<void>((resolve) => {
          finishDeferredA = () => {
            moveAndQueueRelocation(target);
            resolve();
          };
        }),
    );

    const jumpA = session.displayCfi(matchA, false);
    const jumpB = session.displayCfi(pageB, false);
    await expect(jumpB).resolves.toBe(true);
    // Flush B's relocation so cached this.current.start.cfi and rendition.location.start.cfi BOTH equal pageB!
    flushQueuedRelocations();
    expect(mockRendition.location?.start.cfi).toBe(pageB);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageB);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ cfi: pageB, pageIndex: 5 }),
      'restore',
    );

    // Now older A finishes and moves the physical viewport to pageA while cached location still equals pageB.
    finishDeferredA();
    await expect(jumpA).resolves.toBe(false);

    // Operation-bound reconciliation must repair the physical rendition back to pageB immediately.
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageB);

    // Flushing A's delayed relocation followed by the repair's relocation must never report pageA.
    onLocation.mockClear();
    flushQueuedRelocations();
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageB);
    expect(mockRendition.location?.start.cfi).toBe(pageB);
    expect(onLocation.mock.calls.some(([loc]) => (loc as { cfi: string }).cfi === pageA)).toBe(
      false,
    );
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ cfi: pageB, pageIndex: 5 }),
      'restore',
    );

    // Case 2: Mid-column matchB (target matchB !== column start pageB) interleaved where B scrolls first,
    // older A scrolls to pageA before B finishes awaiting readiness, and B completes afterward.
    onLocation.mockClear();
    let resolveDeferredA2!: () => void;
    let resolveDeferredB2!: () => void;
    mockRendition.display
      .mockImplementationOnce(
        (target?: string) =>
          new Promise<void>((resolve) => {
            resolveDeferredA2 = () => {
              moveAndQueueRelocation(target);
              resolve();
            };
          }),
      )
      .mockImplementationOnce((target?: string) => {
        moveAndQueueRelocation(target);
        return new Promise<void>((resolve) => {
          resolveDeferredB2 = resolve;
        });
      });

    const jumpA2 = session.displayCfi(matchA, false);
    const jumpB2 = session.displayCfi(matchB, false);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageB);

    // Older A2 resolves while B2 is still awaiting readiness, overwriting physical scroll to pageA.
    resolveDeferredA2();
    await expect(jumpA2).resolves.toBe(false);
    resolveDeferredB2();
    await expect(jumpB2).resolves.toBe(true);

    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageB);
    flushQueuedRelocations();
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageB);
    expect(mockRendition.location?.start.cfi).toBe(pageB);
    expect(onLocation.mock.calls.some(([loc]) => (loc as { cfi: string }).cfi === pageA)).toBe(
      false,
    );

    // Case 3: Cross-spine user navigation supersedes a deferred search displayCfi.
    onLocation.mockClear();
    let finishDeferredA3!: () => void;
    mockRendition.display.mockImplementationOnce(
      (target?: string) =>
        new Promise<void>((resolve) => {
          finishDeferredA3 = () => {
            moveAndQueueRelocation(target);
            resolve();
          };
        }),
    );

    const staleSearchJump = session.displayCfi(matchA, false);
    const staleGen = session.currentLocationGeneration();
    await session.display('chapter-3.xhtml', true);
    expect(session.currentLocationGeneration()).toBeGreaterThan(staleGen);
    flushQueuedRelocations();
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(chapter3Start);

    finishDeferredA3();
    await expect(staleSearchJump).resolves.toBe(false);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(chapter3Start);
    flushQueuedRelocations();
    expect(mockRendition.location?.start.cfi).toBe(chapter3Start);
    expect(onLocation.mock.calls.some(([loc]) => (loc as { cfi: string }).cfi === pageA)).toBe(
      false,
    );

    // Case 4: cancelLocationOperation invalidates an in-flight search displayCfi and repairs back to the settled location.
    onLocation.mockClear();
    let finishCanceledJump!: () => void;
    mockRendition.display.mockImplementationOnce(
      (target?: string) =>
        new Promise<void>((resolve) => {
          finishCanceledJump = () => {
            moveAndQueueRelocation(target);
            resolve();
          };
        }),
    );

    const canceledJump = session.displayCfi(matchA, false);
    const canceledGen = session.currentLocationGeneration();
    expect(session.cancelLocationOperation(canceledGen)).toBe(true);
    expect(session.cancelLocationOperation(canceledGen)).toBe(false);

    finishCanceledJump();
    await expect(canceledJump).resolves.toBe(false);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(chapter3Start);

    flushQueuedRelocations();
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(chapter3Start);
    expect(mockRendition.location?.start.cfi).toBe(chapter3Start);
    expect(onLocation.mock.calls.some(([loc]) => (loc as { cfi: string }).cfi === pageA)).toBe(
      false,
    );

    session.destroy();
  });

  it('prevents a superseded search display relocation from consuming a pending page turn or reaching persistence', async () => {
    setSections([makeSection(0, []), makeSection(1, [])]);

    type DisplayedLocation = {
      start: {
        cfi: string;
        href: string;
        index: number;
        displayed: { page: number; total: number };
        percentage: number;
      };
      end: { cfi: string };
    };

    const page0 = 'epubcfi(/6/2!/4/2/1:0)';
    const page1 = 'epubcfi(/6/2!/4/6/1:0)';
    const page2 = 'epubcfi(/6/2!/4/10/1:0)';
    const page3 = 'epubcfi(/6/2!/4/14/1:0)';
    const page4 = 'epubcfi(/6/2!/4/18/1:0)';
    const page5 = 'epubcfi(/6/2!/4/22/1:0)';
    const matchA = 'epubcfi(/6/4!/4/18/1:9)';
    const pageA = 'epubcfi(/6/4!/4/16/1:0)';

    const makeDisplayed = (
      cfi: string,
      href: string,
      index: number,
      page: number,
      total: number,
    ): DisplayedLocation => ({
      start: {
        cfi,
        href,
        index,
        displayed: { page, total },
        percentage: (page - 1) / total,
      },
      end: { cfi },
    });

    const targetMap = new Map<string, DisplayedLocation>([
      [page0, makeDisplayed(page0, 'chapter-1.xhtml', 0, 1, 8)],
      [page1, makeDisplayed(page1, 'chapter-1.xhtml', 0, 2, 8)],
      [page2, makeDisplayed(page2, 'chapter-1.xhtml', 0, 3, 8)],
      [page3, makeDisplayed(page3, 'chapter-1.xhtml', 0, 4, 8)],
      [page4, makeDisplayed(page4, 'chapter-1.xhtml', 0, 5, 8)],
      [page5, makeDisplayed(page5, 'chapter-1.xhtml', 0, 6, 8)],
      [matchA, makeDisplayed(pageA, 'chapter-2.xhtml', 1, 5, 8)],
      [pageA, makeDisplayed(pageA, 'chapter-2.xhtml', 1, 5, 8)],
    ]);

    let physicalLocation: DisplayedLocation = targetMap.get(page0)!;
    const queuedRelocations: Array<() => void> = [];
    const getRelocatedListener = (): ((loc: DisplayedLocation) => void) => {
      const entry = mockRendition.on.mock.calls.find(([event]) => event === 'relocated');
      if (!entry) throw new Error('Expected relocated listener');
      return entry[1] as (loc: DisplayedLocation) => void;
    };

    const emitLocationNow = (snapshot: DisplayedLocation) => {
      mockRendition.location = {
        start: {
          cfi: snapshot.start.cfi,
          href: snapshot.start.href,
          index: snapshot.start.index,
        },
      };
      getRelocatedListener()(snapshot);
    };

    const moveAndQueueRelocation = (target?: string) => {
      const resolved = (target ? targetMap.get(target) : undefined) ?? targetMap.get(page0)!;
      physicalLocation = resolved;
      queuedRelocations.push(() => emitLocationNow(resolved));
    };

    const moveAndEmitSynchronously = (target: string) => {
      const resolved = targetMap.get(target)!;
      physicalLocation = resolved;
      emitLocationNow(resolved);
    };

    const flushQueuedRelocations = () => {
      while (queuedRelocations.length > 0) {
        queuedRelocations.shift()?.();
      }
    };

    mockRendition.currentLocation = () => physicalLocation;
    mockRendition.display.mockImplementation(async (target?: string) => {
      moveAndQueueRelocation(target);
    });

    let visibleReportedCfi = '';
    const persistedCfis: string[] = [];
    const onLocation = vi.fn((loc: { cfi: string }, origin: string) => {
      visibleReportedCfi = loc.cfi;
      if (origin === 'navigation' || origin === 'link') {
        persistedCfis.push(loc.cfi);
      }
    });

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      page0,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    flushQueuedRelocations();
    expect(visibleReportedCfi).toBe(page0);
    expect(persistedCfis).toEqual([]);
    onLocation.mockClear();

    // Scenario 1: Search display A starts, page turn B supersedes A, A moves the actual viewport
    // and emits relocated while B remains pending, then B settles on page1.
    let finishSearchA1!: () => void;
    let finishPageTurnB1!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSearchA1 = () => {
            moveAndEmitSynchronously(matchA);
            resolve();
          };
        }),
    );
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishPageTurnB1 = () => {
            moveAndQueueRelocation(page1);
            resolve();
          };
        }),
    );

    const jumpA1 = session.displayCfi(matchA, false);
    const turnB1 = session.next();

    // Let stale search A move the actual viewport to pageA and emit relocated while B remains pending.
    finishSearchA1();
    await expect(jumpA1).resolves.toBe(false);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageA);
    expect(persistedCfis).toEqual([]);
    expect(onLocation).not.toHaveBeenCalled();

    // Now settle page turn B.
    finishPageTurnB1();
    await turnB1;
    flushQueuedRelocations();

    expect(persistedCfis).toEqual([page1]);
    expect(persistedCfis).not.toContain(pageA);
    expect(visibleReportedCfi).toBe(page1);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(page1);
    expect(mockRendition.location?.start.cfi).toBe(page1);

    // Scenario 2: Page turn B2 moves the viewport synchronously to page2 while awaiting readiness,
    // stale search display A2 overwrites the live viewport back to pageA and emits while B2 is still pending,
    // and B2 settles afterward (repairing the live viewport and persisting page2).
    persistedCfis.length = 0;
    onLocation.mockClear();
    let finishSearchA2!: () => void;
    let finishPageTurnB2!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSearchA2 = () => {
            moveAndEmitSynchronously(matchA);
            resolve();
          };
        }),
    );
    mockRendition.next.mockImplementationOnce(() => {
      moveAndQueueRelocation(page2);
      return new Promise<void>((resolve) => {
        finishPageTurnB2 = resolve;
      });
    });

    const jumpA2 = session.displayCfi(matchA, false);
    const turnB2 = session.next();
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(page2);

    finishSearchA2();
    await expect(jumpA2).resolves.toBe(false);
    expect(persistedCfis).not.toContain(pageA);

    finishPageTurnB2();
    await turnB2;
    flushQueuedRelocations();

    expect(persistedCfis).toEqual([page2]);
    expect(visibleReportedCfi).toBe(page2);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(page2);
    expect(mockRendition.location?.start.cfi).toBe(page2);

    // Scenario 3: Both stale A3 and page turn B3 emit relocated synchronously inside their display/next calls.
    persistedCfis.length = 0;
    onLocation.mockClear();
    let finishSearchA3!: () => void;
    let finishPageTurnB3!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSearchA3 = () => {
            moveAndEmitSynchronously(matchA);
            resolve();
          };
        }),
    );
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishPageTurnB3 = () => {
            moveAndEmitSynchronously(page3);
            resolve();
          };
        }),
    );

    const jumpA3 = session.displayCfi(matchA, false);
    const turnB3 = session.next();

    finishSearchA3();
    await expect(jumpA3).resolves.toBe(false);
    expect(persistedCfis).toEqual([]);

    finishPageTurnB3();
    await turnB3;

    expect(persistedCfis).toEqual([page3]);
    expect(visibleReportedCfi).toBe(page3);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(page3);
    expect(mockRendition.location?.start.cfi).toBe(page3);

    // Scenario 4: Page turn B4 moves asynchronously (not synchronously on invoke), stale A4 clobbers
    // the live viewport back to pageA and emits before B4 resolves, and B4 replays from startCfi (page3 -> page4).
    persistedCfis.length = 0;
    onLocation.mockClear();
    let finishSearchA4!: () => void;
    let movePageTurnB4Async!: () => void;
    let resolvePageTurnB4!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSearchA4 = () => {
            moveAndEmitSynchronously(matchA);
            resolve();
          };
        }),
    );
    mockRendition.next
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            movePageTurnB4Async = () => {
              moveAndQueueRelocation(page4);
            };
            resolvePageTurnB4 = resolve;
          }),
      )
      .mockImplementationOnce(async () => {
        expect((mockRendition.currentLocation!() as DisplayedLocation).start.cfi).toBe(page3);
        moveAndQueueRelocation(page4);
      });

    const jumpA4 = session.displayCfi(matchA, false);
    const turnB4 = session.next();

    movePageTurnB4Async();
    finishSearchA4();
    await expect(jumpA4).resolves.toBe(false);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(pageA);
    expect(persistedCfis).toEqual([]);

    resolvePageTurnB4();
    await turnB4;
    flushQueuedRelocations();

    expect(persistedCfis).toEqual([page4]);
    expect(persistedCfis).not.toContain(pageA);
    expect(visibleReportedCfi).toBe(page4);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(page4);
    expect(mockRendition.location?.start.cfi).toBe(page4);

    // Scenario 5: Page turn B5 settles before stale search A5 resolves; A5 then moves the viewport to pageA
    // and emits relocated, and ReaderSession blocks A5 from persistence and repairs the viewport to page5.
    persistedCfis.length = 0;
    onLocation.mockClear();
    let finishSearchA5!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSearchA5 = () => {
            moveAndEmitSynchronously(matchA);
            resolve();
          };
        }),
    );
    mockRendition.next.mockImplementationOnce(async () => {
      moveAndQueueRelocation(page5);
    });

    const jumpA5 = session.displayCfi(matchA, false);
    await session.next();
    finishSearchA5();
    await expect(jumpA5).resolves.toBe(false);
    flushQueuedRelocations();

    expect(persistedCfis).toEqual([page5]);
    expect(persistedCfis).not.toContain(pageA);
    expect(visibleReportedCfi).toBe(page5);
    expect((mockRendition.currentLocation() as DisplayedLocation).start.cfi).toBe(page5);
    expect(mockRendition.location?.start.cfi).toBe(page5);

    session.destroy();
  });
});
