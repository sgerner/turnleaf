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

const { mockBook, mockRendition, setSections } = vi.hoisted(() => {
  let sections: MockSpineSection[] = [];
  const rendition = {
    hooks: { content: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    display: vi.fn(async () => {}),
    resize: vi.fn(),
    destroy: vi.fn(),
  };
  const book = {
    load: vi.fn(async () => document),
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    spine: {
      each: vi.fn((visit: (section: MockSpineSection) => void) => {
        for (const section of sections) visit(section);
      }),
    },
    navigation: { toc: [] },
  };
  return {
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
  let cfiIndex = 0;
  const section: MockSpineSection = {
    href: `chapter-${index + 1}.xhtml`,
    index,
    document: options.wasLoaded ? parsedDoc : undefined,
    contents: options.wasLoaded ? parsedDoc.documentElement : undefined,
    load: vi.fn(async () => {
      cfiIndex = 0;
      section.document = parsedDoc;
      section.contents = parsedDoc.documentElement;
      options.onLoad?.();
    }),
    cfiFromRange: vi.fn(() => {
      options.onMatch?.();
      const match = matches[cfiIndex];
      cfiIndex += 1;
      return match ? match.cfi : `cfi-${index}-${cfiIndex}`;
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

    const first = await session.search('harbor', undefined, 3);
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

    const second = await session.search('harbor', undefined, 3, first.nextCursor);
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
    const batch = await session.search('harbor', undefined, 2);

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

    const first = await session.search('absent-term');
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

    const second = await session.search('absent-term', undefined, 100, first.nextCursor);
    expect(second).toEqual({
      results: [],
      scannedChapters: DEFAULT_SEARCH_CHAPTER_LIMIT,
      skippedChapters: 60 - DEFAULT_SEARCH_CHAPTER_LIMIT * 2,
      totalChapters: 60,
      nextCursor: { sectionIndex: DEFAULT_SEARCH_CHAPTER_LIMIT * 2, matchIndex: 0 },
    });
    expect(sections[DEFAULT_SEARCH_CHAPTER_LIMIT * 2]!.load).not.toHaveBeenCalled();

    const third = await session.search('absent-term', undefined, 100, second.nextCursor);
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
    const batchOne = await exactSession.search('absent-term');
    expect(batchOne.nextCursor).toEqual({
      sectionIndex: DEFAULT_SEARCH_CHAPTER_LIMIT,
      matchIndex: 0,
    });
    const batchTwo = await exactSession.search('absent-term', undefined, 100, batchOne.nextCursor);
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
      const batch = await session.search('harbor', undefined, 3, cursor, 8);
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
    const first = await session.search('harbor', undefined, 1);
    expect(first.nextCursor).toEqual({ sectionIndex: 1, matchIndex: 0 });

    await expect(
      session.search('harbor', controller.signal, 1, first.nextCursor),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(ch2.unload).toHaveBeenCalledOnce();
    expect(ch3.load).not.toHaveBeenCalled();

    session.destroy();
  });

  it('applies a distinct transient search highlight and restores overlapping user highlights on move and clear', async () => {
    const viewport = document.createElement('div');
    const epubView = document.createElement('div');
    epubView.className = 'epub-view';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const frame = document.createElement('iframe');
    epubView.append(svg, frame);
    viewport.append(epubView);

    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

    const sharedCfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:6)';
    const secondCfi = 'epubcfi(/6/4!/4/2/1:0,/1:4,/1:10)';
    const annotationsStore = mockRendition.annotations as typeof mockRendition.annotations & {
      _annotationsBySectionIndex?: Record<string, string[]>;
    };
    annotationsStore._annotationsBySectionIndex = {
      '0': [encodeURI(`${sharedCfi}highlight`)],
      '1': [encodeURI(`${secondCfi}highlight`)],
    };

    const expectedLightHighlight = expect.objectContaining({
      fill: expect.stringMatching(/^#[0-9a-f]{6}$/),
      'fill-opacity': expect.stringMatching(/^0\.\d{2}$/),
      stroke: expect.stringMatching(/^#[0-9a-f]{6}$/),
      'stroke-opacity': '1',
      'stroke-width': '1.5',
      'mix-blend-mode': 'normal',
    });

    session.updateHighlights([{ cfi: sharedCfi }]);
    expect(mockRendition.annotations.highlight).toHaveBeenLastCalledWith(
      sharedCfi,
      {},
      undefined,
      'turnleaf-highlight',
      expectedLightHighlight,
    );
    const lightHighlightFill = (
      mockRendition.annotations.highlight.mock.calls.at(-1)?.[4] as { fill: string }
    ).fill;

    mockRendition.annotations.highlight.mockClear();
    mockRendition.annotations.remove.mockClear();

    // Activating search highlight on an existing user highlight replaces the single EPUB.js slot cleanly.
    session.setSearchHighlight(sharedCfi);
    expect(mockRendition.annotations.remove).toHaveBeenCalledWith(sharedCfi, 'highlight');
    expect(mockRendition.annotations.highlight).toHaveBeenCalledWith(
      sharedCfi,
      {},
      undefined,
      'turnleaf-search-highlight',
      expect.objectContaining({ fill: '#0ea5e9', 'mix-blend-mode': 'normal' }),
    );

    mockRendition.annotations.highlight.mockClear();
    mockRendition.annotations.remove.mockClear();

    // Switching reading mode while search highlight overlaps sharedCfi must not clobber turnleaf-search-highlight.
    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
    expect(mockRendition.annotations.remove).not.toHaveBeenCalledWith(sharedCfi, 'highlight');
    expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();

    // Stepping to another match restores the overlapping user highlight on sharedCfi using the active dark palette.
    session.setSearchHighlight(secondCfi);
    expect(mockRendition.annotations.remove).toHaveBeenCalledWith(sharedCfi, 'highlight');
    expect(mockRendition.annotations.highlight).toHaveBeenNthCalledWith(
      1,
      sharedCfi,
      {},
      undefined,
      'turnleaf-highlight',
      expectedLightHighlight,
    );
    const darkHighlightFill = (
      mockRendition.annotations.highlight.mock.calls[0]?.[4] as { fill: string }
    ).fill;
    expect(darkHighlightFill).not.toBe(lightHighlightFill);
    expect(mockRendition.annotations.highlight).toHaveBeenNthCalledWith(
      2,
      secondCfi,
      {},
      undefined,
      'turnleaf-search-highlight',
      expect.objectContaining({ fill: '#0ea5e9', 'mix-blend-mode': 'normal' }),
    );

    mockRendition.annotations.highlight.mockClear();
    mockRendition.annotations.remove.mockClear();

    // Clearing the transient search highlight removes secondCfi without deleting sharedCfi.
    session.setSearchHighlight(null);
    expect(mockRendition.annotations.remove).toHaveBeenCalledExactlyOnceWith(
      secondCfi,
      'highlight',
    );
    expect(annotationsStore._annotationsBySectionIndex).toEqual({
      '0': [],
      '1': [],
    });
    expect(svg.style.zIndex).toBe('0');
    expect(frame.style.zIndex).toBe('1');
    expect(frame.style.backgroundColor).toBe('transparent');
    expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();

    delete annotationsStore._annotationsBySectionIndex;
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
    await expect(session.search('harbor', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    expect(ch1.unload).toHaveBeenCalledOnce();
    expect(ch2.load).not.toHaveBeenCalled();

    session.destroy();
  });

  it('prevents a stale search displayCfi completion from overwriting a newer reader navigation', async () => {
    setSections([makeSection(0, []), makeSection(1, []), makeSection(2, [])]);

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    mockRendition.display.mockClear();

    let resolveStaleSearchDisplay!: () => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveStaleSearchDisplay = resolve;
          }),
      )
      .mockImplementation(async () => {});

    const staleSearchJump = session.displayCfi('epubcfi(/6/2!/4/2/1:0)', false);
    const staleGen = session.currentLocationGeneration();

    // User jumps to chapter 3 before the older search display finishes.
    await session.display('chapter-3.xhtml', true);
    expect(session.currentLocationGeneration()).toBeGreaterThan(staleGen);
    expect(mockRendition.display).toHaveBeenLastCalledWith('chapter-3.xhtml');

    // Now the stale search display finishes late; it must return false and restore chapter-3.xhtml.
    resolveStaleSearchDisplay();
    await expect(staleSearchJump).resolves.toBe(false);
    expect(mockRendition.display).toHaveBeenLastCalledWith('chapter-3.xhtml');

    session.destroy();
  });
});
