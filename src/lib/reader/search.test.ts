// @vitest-environment jsdom

import { EpubCFI } from 'epubjs';
import { describe, expect, it, vi } from 'vitest';
import {
  clipReaderSearchExcerpt,
  normalizeReaderSearchQuery,
  searchSectionDocument,
  searchSectionMatches,
  splitReaderSearchExcerpt,
  type ReaderSearchCursor,
  type ReaderSectionSearchCursor,
  type ReaderSectionSearchMatch,
} from './search';
import { ReaderSession } from './session';

function parseXhtml(markup: string): Document {
  return new DOMParser().parseFromString(markup, 'application/xhtml+xml');
}

function cfiBuilder(cfiBase = '/6/2[chap-1]'): (range: Range) => string {
  return (range: Range) => new EpubCFI(range, cfiBase).toString();
}

describe('reader search helpers', () => {
  it('normalizes whitespace around a query', () => {
    expect(normalizeReaderSearchQuery('  quiet   river\npath  ')).toBe('quiet river path');
  });

  it('keeps short excerpts and clips long excerpts around the middle', () => {
    expect(clipReaderSearchExcerpt('  A short result  ')).toBe('A short result');
    expect(clipReaderSearchExcerpt('abcdefghijklmnopqrstuvwxyz', 10)).toBe('…ijklmnop…');
  });

  it('centers long excerpts around matches at paragraph start, middle, and end offsets', () => {
    const query = 'Lantern';
    const filler = 'x'.repeat(500);

    for (const offset of [0, 12, 75, 145, 250, 355, 425, 485, 493]) {
      const paragraph = `${filler.slice(0, offset)}${query}${filler.slice(offset + query.length)}`;
      const clipped = clipReaderSearchExcerpt(paragraph, 180, 'lantern');
      expect(clipped.length).toBeLessThanOrEqual(180);
      expect(clipped.toLowerCase()).toContain('lantern');
    }

    const startExcerpt = clipReaderSearchExcerpt(`Lantern ${'a'.repeat(492)}`, 180, 'lantern');
    expect(startExcerpt.startsWith('Lantern ')).toBe(true);
    expect(startExcerpt.endsWith('…')).toBe(true);

    const endExcerpt = clipReaderSearchExcerpt(`${'a'.repeat(492)} Lantern`, 180, 'lantern');
    expect(endExcerpt.startsWith('…')).toBe(true);
    expect(endExcerpt.endsWith(' Lantern')).toBe(true);
  });

  it('treats regex special characters literally when centering and splitting excerpts', () => {
    const paragraph = `${'intro '.repeat(45)}See footnote [1.2] (a+b?) at the margin.${' outro'.repeat(45)}`;
    const clipped = clipReaderSearchExcerpt(paragraph, 80, '[1.2] (a+b?)');
    expect(clipped).toContain('[1.2] (a+b?)');

    expect(splitReaderSearchExcerpt(clipped, '[1.2] (A+B?)')).toEqual([
      expect.objectContaining({ match: false }),
      { text: '[1.2] (a+b?)', match: true },
      expect.objectContaining({ match: false }),
    ]);
  });

  it('splits excerpts into plain and case-preserving matched segments without HTML injection', () => {
    expect(
      splitReaderSearchExcerpt(
        'Quiet RIVER meets another river beside <script>alert(1)</script>.',
        '  river ',
      ),
    ).toEqual([
      { text: 'Quiet ', match: false },
      { text: 'RIVER', match: true },
      { text: ' meets another ', match: false },
      { text: 'river', match: true },
      { text: ' beside <script>alert(1)</script>.', match: false },
    ]);

    expect(splitReaderSearchExcerpt('Unmatched sentence.', '')).toEqual([
      { text: 'Unmatched sentence.', match: false },
    ]);
    expect(splitReaderSearchExcerpt('', 'river')).toEqual([]);
  });

  it('matches phrases spanning more than five sequential inline text nodes', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>The <em>quiet</em> <span>silver</span> <strong>winding</strong> <a href="#r">mountain</a> <span>river</span> flows on.</p>
      </body></html>`,
    );
    const ranges: string[] = [];
    const buildCfi = cfiBuilder();

    const matches = searchSectionDocument(
      doc,
      '  QUIET   silver winding mountain river flows  ',
      (range) => {
        ranges.push(range.toString());
        return buildCfi(range);
      },
    );

    expect(matches).toHaveLength(1);
    expect(ranges).toEqual(['quiet silver winding mountain river flows']);
    expect(matches[0]?.cfi).toMatch(/^epubcfi\(\/6\/2\[chap-1\]!/);
    expect(matches[0]?.excerpt).toBe('The quiet silver winding mountain river flows on.');
  });

  it('finds repeated matches within a single text node and across sibling inline nodes', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>Lantern one, LANTERN two, and <em>lan</em><span>tern</span> three.</p>
      </body></html>`,
    );
    const matchedSlices: string[] = [];
    const buildCfi = cfiBuilder();

    const matches = searchSectionDocument(doc, 'lantern', (range) => {
      matchedSlices.push(range.toString());
      return buildCfi(range);
    });

    expect(matches).toHaveLength(3);
    expect(matchedSlices).toEqual(['Lantern', 'LANTERN', 'lantern']);
    expect(new Set(matches.map((match) => match.cfi)).size).toBe(3);
    expect(matches.every((match) => match.excerpt.includes('Lantern one'))).toBe(true);
  });

  it('separates blocks with null boundaries, skips head/script/style, and clips block excerpts', () => {
    const filler = 'steady footsteps along the ridge '.repeat(8);
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml">
        <head>
          <title>harbor beacon</title>
          <style>.note::after { content: "harbor beacon"; }</style>
        </head>
        <body>
          <script>const hidden = "harbor beacon";</script>
          <style>p { font-family: "harbor beacon"; }</style>
          <p>First paragraph ends with harbor</p><p>beacon starts the next paragraph.</p>
          <p>${filler}Harbor Beacon${filler}</p>
        </body>
      </html>`,
    );

    const crossBlock = searchSectionDocument(doc, 'harbor beacon', cfiBuilder());
    expect(crossBlock).toHaveLength(1);
    expect(crossBlock[0]?.excerpt).toContain('Harbor Beacon');
    expect(crossBlock[0]?.excerpt.length).toBeLessThanOrEqual(180);
    expect(crossBlock[0]?.excerpt).not.toContain('First paragraph');
    expect(crossBlock[0]?.excerpt).not.toContain('next paragraph');

    const firstOnly = searchSectionDocument(doc, 'ends with harbor', cfiBuilder());
    expect(firstOnly).toHaveLength(1);
    expect(firstOnly[0]?.excerpt).toBe('First paragraph ends with harbor');

    const edgesDoc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>Openingflare ${filler} middle text ${filler} closingflare.</p>
      </body></html>`,
    );
    const openingMatch = searchSectionDocument(edgesDoc, 'openingflare', cfiBuilder());
    const closingMatch = searchSectionDocument(edgesDoc, 'closingflare', cfiBuilder());
    expect(openingMatch[0]?.excerpt).toContain('Openingflare');
    expect(openingMatch[0]?.excerpt.length).toBeLessThanOrEqual(180);
    expect(closingMatch[0]?.excerpt).toContain('closingflare.');
    expect(closingMatch[0]?.excerpt.length).toBeLessThanOrEqual(180);
  });

  it('falls back to querySelector("body") or documentElement for XML documents and maps Unicode lowercase expansions safely', () => {
    const xmlWithBody = new DOMParser().parseFromString(
      '<book><head><title>istanbul</title></head><body><p>İİİ İstanbul harbor</p></body></book>',
      'application/xml',
    );
    expect((xmlWithBody as Document & { body: HTMLElement | null }).body).toBeNull();

    const capturedRanges: Range[] = [];
    const harborMatches = searchSectionDocument(xmlWithBody, 'harbor', (range) => {
      capturedRanges.push(range);
      return `cfi:${range.toString()}`;
    });

    expect(harborMatches).toEqual([{ cfi: 'cfi:harbor', excerpt: 'İİİ İstanbul harbor' }]);
    expect(capturedRanges[0]?.endOffset).toBeLessThanOrEqual(
      (capturedRanges[0]?.endContainer as Text).length,
    );

    const dottedMatches = searchSectionDocument(
      xmlWithBody,
      'istanbul'.replace('i', 'İ'),
      (range) => `cfi:${range.toString()}`,
    );
    expect(dottedMatches).toEqual([{ cfi: 'cfi:İstanbul', excerpt: 'İİİ İstanbul harbor' }]);

    const xmlWithoutBody = new DOMParser().parseFromString(
      '<chapter><style>compass</style><section><p>Northern compass</p><p>Southern compass</p></section></chapter>',
      'application/xml',
    );
    const rootMatches = searchSectionDocument(
      xmlWithoutBody,
      'compass',
      (range) => `cfi:${range.toString()}:${range.startOffset}`,
    );
    expect(rootMatches).toEqual([
      { cfi: 'cfi:compass:9', excerpt: 'Northern compass' },
      { cfi: 'cfi:compass:9', excerpt: 'Southern compass' },
    ]);
  });

  it('caps cfiFromRange calls at limit while ignoring empty CFIs', () => {
    const paragraphs = Array.from(
      { length: 40 },
      (_, index) => `<p>Chapter marker ${index + 1}</p>`,
    ).join('');
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>${paragraphs}</body></html>`,
    );

    let calls = 0;
    const cfiFromRange = vi.fn((range: Range) => {
      calls += 1;
      if (calls === 2) return '';
      return `epubcfi(/6/2!/4/${calls * 2}:${range.startOffset})`;
    });

    const matches = searchSectionDocument(doc, 'marker', cfiFromRange, { limit: 3 });

    expect(matches).toHaveLength(3);
    expect(cfiFromRange).toHaveBeenCalledTimes(4);
    expect(matches.map((match) => match.excerpt)).toEqual([
      'Chapter marker 1',
      'Chapter marker 3',
      'Chapter marker 4',
    ]);

    cfiFromRange.mockClear();
    expect(searchSectionDocument(doc, 'marker', cfiFromRange, { limit: 0 })).toEqual([]);
    expect(cfiFromRange).not.toHaveBeenCalled();
  });

  it('stops scanning immediately when AbortSignal is aborted before or mid-chapter', () => {
    const paragraphs = Array.from(
      { length: 25 },
      (_, index) => `<p>Signal check ${index + 1}</p>`,
    ).join('');
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>${paragraphs}</body></html>`,
    );

    const preAborted = new AbortController();
    preAborted.abort();
    const unusedCfi = vi.fn(() => 'cfi');
    expect(() =>
      searchSectionDocument(doc, 'signal', unusedCfi, { signal: preAborted.signal }),
    ).toThrowError(expect.objectContaining({ name: 'AbortError' }));
    expect(unusedCfi).not.toHaveBeenCalled();

    const midChapter = new AbortController();
    const midChapterCfi = vi.fn(() => {
      if (midChapterCfi.mock.calls.length === 2) {
        midChapter.abort();
      }
      return `cfi-${midChapterCfi.mock.calls.length}`;
    });

    expect(() =>
      searchSectionDocument(doc, 'signal', midChapterCfi, {
        limit: 10,
        signal: midChapter.signal,
      }),
    ).toThrowError(expect.objectContaining({ name: 'AbortError' }));
    expect(midChapterCfi).toHaveBeenCalledTimes(2);
  });

  it('bounds ReaderSession.search across spine sections, skips non-positive limits, and unloads temporary sections', async () => {
    const firstDoc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>Starlight one</p>
        <p>Starlight two</p>
      </body></html>`,
    );
    const secondDoc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>Starlight three</p>
        <p>Starlight four</p>
        <p>Starlight five</p>
      </body></html>`,
    );

    const firstSection = {
      href: 'Text/ch1.xhtml',
      index: 0,
      document: firstDoc,
      contents: firstDoc.documentElement,
      load: vi.fn(async () => firstDoc.documentElement),
      cfiFromRange: vi.fn((range: Range) => new EpubCFI(range, '/6/2[ch1]').toString()),
      unload: vi.fn(),
    };
    const secondSection = {
      href: 'Text/ch2.xhtml',
      index: 1,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      load: vi.fn(async () => {
        secondSection.document = secondDoc;
        secondSection.contents = secondDoc.documentElement;
        return secondDoc.documentElement;
      }),
      cfiFromRange: vi.fn((range: Range) => new EpubCFI(range, '/6/4[ch2]').toString()),
      unload: vi.fn(() => {
        secondSection.document = undefined;
        secondSection.contents = undefined;
      }),
    };

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async () => firstDoc);
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (section: unknown) => void) => {
          visit(firstSection);
          visit(secondSection);
        },
        destroy: vi.fn(),
      };

      expect(await session.search('starlight', undefined, 0)).toEqual({
        results: [],
        scannedChapters: 0,
        skippedChapters: 0,
        totalChapters: 2,
        nextCursor: null,
      });
      expect(await session.search('starlight', undefined, -5)).toEqual({
        results: [],
        scannedChapters: 0,
        skippedChapters: 0,
        totalChapters: 2,
        nextCursor: null,
      });
      expect(firstSection.load).not.toHaveBeenCalled();
      expect(secondSection.load).not.toHaveBeenCalled();

      const bounded = await session.search('starlight', undefined, 3);
      expect(bounded.results).toHaveLength(3);
      expect(bounded.results.map((item) => ({ href: item.href, excerpt: item.excerpt }))).toEqual([
        { href: 'Text/ch1.xhtml', excerpt: 'Starlight one' },
        { href: 'Text/ch1.xhtml', excerpt: 'Starlight two' },
        { href: 'Text/ch2.xhtml', excerpt: 'Starlight three' },
      ]);
      expect(bounded.scannedChapters).toBe(2);
      expect(bounded.skippedChapters).toBe(0);
      expect(bounded.totalChapters).toBe(2);
      expect(bounded.nextCursor).toEqual({ sectionIndex: 1, matchIndex: 1 });
      expect(firstSection.cfiFromRange).toHaveBeenCalledTimes(2);
      expect(secondSection.cfiFromRange).toHaveBeenCalledTimes(1);
      expect(firstSection.unload).not.toHaveBeenCalled();
      expect(secondSection.unload).toHaveBeenCalledOnce();

      const abortController = new AbortController();
      secondSection.cfiFromRange.mockImplementationOnce(() => {
        abortController.abort();
        return 'epubcfi(/6/4[ch2]!/4/2/1:0)';
      });

      await expect(session.search('starlight', abortController.signal, 10)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(secondSection.unload).toHaveBeenCalledTimes(2);
      expect(secondSection.document).toBeUndefined();

      let resolveLoad!: (value: HTMLElement) => void;
      secondSection.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveLoad = resolve;
          }),
      );
      secondSection.cfiFromRange.mockClear();

      const inFlightAbort = new AbortController();
      const inFlightSearch = session.search('starlight', inFlightAbort.signal, 10);
      await vi.waitFor(() => {
        expect(secondSection.load).toHaveBeenCalledTimes(3);
      });
      inFlightAbort.abort();
      secondSection.document = secondDoc;
      secondSection.contents = secondDoc.documentElement;
      resolveLoad(secondDoc.documentElement);

      await expect(inFlightSearch).rejects.toMatchObject({ name: 'AbortError' });
      expect(secondSection.cfiFromRange).not.toHaveBeenCalled();
      expect(secondSection.unload).toHaveBeenCalledTimes(3);
      expect(secondSection.document).toBeUndefined();
    } finally {
      session.destroy();
    }
  });

  it('resumes dense multi-page section batches via cursor without quadratic cfiFromRange replay or DOM re-walks', () => {
    const pagesMarkup = Array.from({ length: 12 }, (_, pageIdx) => {
      const paragraphs = Array.from({ length: 14 }, (__, pIdx) => {
        const ordinal = pageIdx * 14 + pIdx + 1;
        if (ordinal % 5 === 0) {
          return `<p data-skip="${ordinal % 25 === 0 ? 'true' : 'false'}">Page ${pageIdx + 1} paragraph ${ordinal}: <em>lan</em><span>tern</span> alpha and LANTERN beta along the pier.</p>`;
        }
        return `<p data-skip="false">Page ${pageIdx + 1} paragraph ${ordinal}: Harbor Lantern watchtower ${ordinal}.</p>`;
      }).join('');
      return `<section data-page="${pageIdx + 1}">${paragraphs}</section>`;
    }).join('');
    const markup = `<html xmlns="http://www.w3.org/1999/xhtml"><body>${pagesMarkup}</body></html>`;
    const doc = parseXhtml(markup);
    const buildCfi = cfiBuilder('/6/8[dense-ch]');

    const makeCfiResolver = (counter: { calls: number }) => (range: Range) => {
      counter.calls += 1;
      const parent =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      if (parent?.closest('p')?.getAttribute('data-skip') === 'true') {
        return '';
      }
      return buildCfi(range);
    };

    const baselineCounter = { calls: 0 };
    const expected = searchSectionDocument(doc, 'lantern', makeCfiResolver(baselineCounter));
    expect(expected.length).toBeGreaterThan(180);
    expect(new Set(expected.map((match) => match.cfi)).size).toBe(expected.length);

    // 1. Live loaded Document across batches: 1 DOM walk total and strictly linear cfiFromRange calls.
    const liveDoc = parseXhtml(markup);
    const treeWalkerSpy = vi.spyOn(liveDoc, 'createTreeWalker');
    const batchedCounter = { calls: 0 };
    const batchedResolver = makeCfiResolver(batchedCounter);
    const collectedLive: ReaderSectionSearchMatch[] = [];
    const perBatchCalls: number[] = [];
    let sectionCursor: ReaderSectionSearchCursor | null = null;
    const batchLimit = 35;

    do {
      const before = batchedCounter.calls;
      const batch = searchSectionMatches(liveDoc, 'lantern', batchedResolver, {
        limit: batchLimit,
        cursor: sectionCursor,
      });
      const delta = batchedCounter.calls - before;
      perBatchCalls.push(delta);
      // At most batchLimit valid matches + any empty-CFI candidates inside that slice (never prior batches).
      expect(delta).toBeLessThanOrEqual(batchLimit + 4);
      collectedLive.push(...batch.matches);
      sectionCursor = batch.nextCursor;
      expect(batch.hasMore).toBe(sectionCursor !== null);
    } while (sectionCursor !== null);

    expect(perBatchCalls.length).toBeGreaterThanOrEqual(6);
    expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
    expect(batchedCounter.calls).toBe(baselineCounter.calls);
    expect(collectedLive).toEqual(expected);

    // 2. Unloaded/re-parsed Document per batch (simulating section.unload() + section.load()): still zero prior CFI replay.
    const reloadCounter = { calls: 0 };
    const collectedReloaded: ReaderSectionSearchMatch[] = [];
    let reloadCursor: ReaderSectionSearchCursor | null = null;
    let offset = 0;

    do {
      const freshDoc = parseXhtml(markup);
      const before = reloadCounter.calls;
      const batch = searchSectionMatches(freshDoc, 'lantern', makeCfiResolver(reloadCounter), {
        limit: batchLimit,
        offset,
        cursor: reloadCursor,
      });
      expect(reloadCounter.calls - before).toBeLessThanOrEqual(batchLimit + 4);
      collectedReloaded.push(...batch.matches);
      offset += batch.matches.length;
      reloadCursor = batch.nextCursor;
    } while (reloadCursor !== null);

    expect(reloadCounter.calls).toBe(baselineCounter.calls);
    expect(collectedReloaded).toEqual(expected);
  });

  it('streams dense multi-page chapters across ReaderSession.search batches with linear EpubCFI generation', async () => {
    const buildDenseMarkup = (chapterNumber: number, paragraphCount: number): string => {
      const body = Array.from({ length: paragraphCount }, (_, idx) => {
        const n = idx + 1;
        return n % 4 === 0
          ? `<p>Chapter ${chapterNumber} page ${Math.ceil(n / 12)} entry ${n}: <em>Voy</em><span>age</span> log and second voyage bearing.</p>`
          : `<p>Chapter ${chapterNumber} page ${Math.ceil(n / 12)} entry ${n}: Steady voyage across northern waters.</p>`;
      }).join('');
      return `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`;
    };

    const chapterConfigs = [
      { index: 0, href: 'Text/dense-1.xhtml', base: '/6/2[dense-1]', count: 112, wasLoaded: true },
      { index: 1, href: 'Text/dense-2.xhtml', base: '/6/4[dense-2]', count: 104, wasLoaded: false },
      { index: 2, href: 'Text/dense-3.xhtml', base: '/6/6[dense-3]', count: 52, wasLoaded: false },
    ];

    const createSections = () =>
      chapterConfigs.map((cfg) => {
        const markup = buildDenseMarkup(cfg.index + 1, cfg.count);
        const initialDoc = cfg.wasLoaded ? parseXhtml(markup) : undefined;
        const section = {
          href: cfg.href,
          index: cfg.index,
          document: initialDoc,
          contents: initialDoc?.documentElement,
          load: vi.fn(async () => {
            if (!section.document) {
              section.document = parseXhtml(markup);
              section.contents = section.document.documentElement;
            }
            return section.contents!;
          }),
          cfiFromRange: vi.fn((range: Range) => new EpubCFI(range, cfg.base).toString()),
          unload: vi.fn(() => {
            section.document = undefined;
            section.contents = undefined;
          }),
        };
        return section;
      });

    const baselineSections = createSections();
    const baselineSession = new ReaderSession('');
    const batchedSections = createSections();
    const batchedSession = new ReaderSession('');

    try {
      const wireBook = (
        targetSession: ReaderSession,
        sections: ReturnType<typeof createSections>,
      ) => {
        const internalBook = (targetSession as unknown as { book: Record<string, unknown> }).book;
        const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
        internalBook.load = vi.fn(async () => document);
        internalBook.spine = {
          hooks: existingSpineHooks,
          each: (visit: (section: unknown) => void) => {
            for (const section of sections) visit(section);
          },
          destroy: vi.fn(),
        };
      };

      wireBook(baselineSession, baselineSections);
      wireBook(batchedSession, batchedSections);

      const expectedBatch = await baselineSession.search('voyage', undefined, 1000);
      const expectedTotalMatches = expectedBatch.results.length;
      expect(expectedTotalMatches).toBe(335);

      const collectedCfis: string[] = [];
      const collectedExcerpts: string[] = [];
      const perBatchCfiWork: number[] = [];
      let cursor: ReaderSearchCursor | null = null;

      do {
        const beforeCalls = batchedSections.reduce(
          (sum, section) => sum + section.cfiFromRange.mock.calls.length,
          0,
        );
        const batch = await batchedSession.search('voyage', undefined, 100, cursor);
        const afterCalls = batchedSections.reduce(
          (sum, section) => sum + section.cfiFromRange.mock.calls.length,
          0,
        );
        perBatchCfiWork.push(afterCalls - beforeCalls);
        expect(afterCalls - beforeCalls).toBe(batch.results.length);
        collectedCfis.push(...batch.results.map((item) => item.cfi));
        collectedExcerpts.push(...batch.results.map((item) => item.excerpt));
        cursor = batch.nextCursor;
      } while (cursor !== null);

      expect(perBatchCfiWork).toEqual([100, 100, 100, 35]);
      expect(batchedSections.map((section) => section.cfiFromRange.mock.calls.length)).toEqual(
        baselineSections.map((section) => section.cfiFromRange.mock.calls.length),
      );
      expect(collectedCfis).toEqual(expectedBatch.results.map((item) => item.cfi));
      expect(collectedExcerpts).toEqual(expectedBatch.results.map((item) => item.excerpt));
      expect(batchedSections[0]!.unload).not.toHaveBeenCalled();
      expect(batchedSections[1]!.unload).toHaveBeenCalledTimes(2);
      expect(batchedSections[2]!.unload).toHaveBeenCalledTimes(2);
    } finally {
      baselineSession.destroy();
      batchedSession.destroy();
    }
  });
});
