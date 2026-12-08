// @vitest-environment jsdom

import { crc32 } from 'node:zlib';
import { EpubCFI } from 'epubjs';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_READER_SEARCH_RESULTS,
  buildBlockExcerptSegments,
  clipReaderSearchExcerpt,
  compareSearchCfis,
  createChapterSearchMatchIndex,
  normalizeReaderSearchQuery,
  searchSectionDocument,
  searchSectionMatches,
  selectChapterStepMatch,
  sortChapterSearchMatches,
} from './search';
import { ReaderSession, sanitizeEpubDocument, type ReaderSearchProgress } from './session';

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

  it('drains trailing paragraphs, spans inline tags, respects block breaks, and skips UI chrome', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <script>harbor lantern</script>
        <style>.note::before { content: "harbor lantern"; }</style>
        <p>First paragraph with a Harbor Lantern on the pier.</p>
        <p>Second paragraph without query.</p>
        <p>Third paragraph without query.</p>
        <p>Fourth paragraph without query.</p>
        <p>Fifth paragraph with <em>harbor</em> <span>lantern</span> across inline tags.</p>
        <p>Sixth paragraph<span class="turnleaf-dom-mark turnleaf-inline-note" role="note" aria-label="Note: harbor lantern">harbor lantern</span><button type="button" class="turnleaf-dom-mark turnleaf-note-trigger">harbor lantern</button> with <mark class="turnleaf-dom-mark">harbor</mark><br/>lantern after a line break.</p>
        <p>Harbor</p>
        <p>Lantern in separate block must not glue across paragraphs, except trailing Harbor Lantern one and Harbor Lantern two.</p>
      </body></html>`,
    );

    const matchedRanges: string[] = [];
    const results = searchSectionDocument(doc, '  harbor   lantern ', (range) => {
      matchedRanges.push(range.toString());
      return new EpubCFI(range, '/6/2[ch1]', 'turnleaf-dom-mark').toString();
    });

    expect(results).toHaveLength(5);
    expect(matchedRanges).toEqual([
      'Harbor Lantern',
      'harbor lantern',
      'harborlantern',
      'Harbor Lantern',
      'Harbor Lantern',
    ]);
    expect(results.at(-1)?.excerpt).toContain('Harbor Lantern two.');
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

  it('maps case-folded UTF-16 code units accurately for surrogate pairs and İ case-expansion', () => {
    const doc = new DOMParser().parseFromString(
      `<!doctype html><html><body>
        <p>🧭 Starlight before emoji and 🧭 compass needle after surrogate pair.</p>
        <p>İstanbul café lantern and İSTANBUL pier.</p>
      </body></html>`,
      'text/html',
    );

    const compassSlices: string[] = [];
    const compassMatches = searchSectionDocument(doc, 'compass needle', (range) => {
      compassSlices.push(range.toString());
      return `cfi:${range.startOffset}-${range.endOffset}`;
    });
    expect(compassMatches).toHaveLength(1);
    expect(compassSlices).toEqual(['compass needle']);

    const emojiSlices: string[] = [];
    const emojiMatches = searchSectionDocument(doc, '🧭', (range) => {
      emojiSlices.push(range.toString());
      return `cfi:${range.startOffset}-${range.endOffset}`;
    });
    expect(emojiMatches).toHaveLength(2);
    expect(emojiSlices).toEqual(['🧭', '🧭']);

    // U+0130 ('İ') lowercases to two UTF-16 code units ('i\u0307'); offsets after it must stay exact.
    const cafeSlices: string[] = [];
    const cafeMatches = searchSectionDocument(doc, 'café lantern', (range) => {
      cafeSlices.push(range.toString());
      return `cfi:${range.startOffset}-${range.endOffset}`;
    });
    expect(cafeMatches).toHaveLength(1);
    expect(cafeSlices).toEqual(['café lantern']);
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

  it('resumes section batches without regenerating CFIs for earlier matches', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>${Array.from(
        { length: 6 },
        (_, index) => `<p>Beacon ${index + 1}</p>`,
      ).join('')}</body></html>`,
    );
    const cfiFromRange = vi.fn(
      (range: Range) => `cfi:${range.startContainer.parentElement?.textContent}`,
    );

    const firstBatch = searchSectionMatches(doc, 'beacon', cfiFromRange, { limit: 2 });
    expect(firstBatch.matches.map((match) => match.excerpt)).toEqual(['Beacon 1', 'Beacon 2']);
    expect(firstBatch.hasMore).toBe(true);
    expect(firstBatch.nextCursor).not.toBeNull();
    expect(cfiFromRange).toHaveBeenCalledTimes(2);

    const secondBatch = searchSectionMatches(doc, 'beacon', cfiFromRange, {
      limit: 2,
      cursor: firstBatch.nextCursor,
    });
    expect(secondBatch.matches.map((match) => match.excerpt)).toEqual(['Beacon 3', 'Beacon 4']);
    expect(secondBatch.hasMore).toBe(true);
    expect(cfiFromRange).toHaveBeenCalledTimes(4);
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
    ).toThrow(expect.objectContaining({ name: 'AbortError' }));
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
    ).toThrow(expect.objectContaining({ name: 'AbortError' }));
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

      expect(await session.search('starlight', undefined, 0)).toEqual([]);
      expect(await session.search('starlight', undefined, -5)).toEqual([]);
      expect(firstSection.load).not.toHaveBeenCalled();
      expect(secondSection.load).not.toHaveBeenCalled();

      const bounded = await session.search('starlight', undefined, 3);
      expect(bounded).toHaveLength(3);
      expect(bounded.map((item) => ({ href: item.href, excerpt: item.excerpt }))).toEqual([
        { href: 'Text/ch1.xhtml', excerpt: 'Starlight one' },
        { href: 'Text/ch1.xhtml', excerpt: 'Starlight two' },
        { href: 'Text/ch2.xhtml', excerpt: 'Starlight three' },
      ]);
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

  it('emits typed plain and matched excerpt segments with 100% centered match edge retention', () => {
    const filler = 'steady footsteps along the ridge '.repeat(9);
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>Startbeacon ${filler} middle text ${filler} tail.</p>
        <p>${filler}<em>Center</em><span>Beacon</span>${filler}</p>
        <p>Lead text ${filler} middle text ${filler} Endbeacon.</p>
        <p>${'   '.repeat(90)}${'longquerytoken'.repeat(12)} trailing words</p>
      </body></html>`,
    );

    const startHits = searchSectionDocument(doc, 'startbeacon', cfiBuilder(), {
      includeSegments: true,
    });
    expect(startHits).toHaveLength(1);
    expect(startHits[0]?.segments?.[0]).toEqual({ text: 'Startbeacon', match: true });
    expect(startHits[0]?.segments?.map((segment) => segment.text).join('')).toBe(
      startHits[0]?.excerpt,
    );
    expect(startHits[0]?.excerpt.length).toBeLessThanOrEqual(180);

    const centerHits = searchSectionDocument(doc, 'centerbeacon', cfiBuilder(), {
      includeSegments: true,
    });
    expect(centerHits).toHaveLength(1);
    expect(
      centerHits[0]?.segments?.some((segment) => segment.match && segment.text === 'CenterBeacon'),
    ).toBe(true);
    expect(centerHits[0]?.segments?.map((segment) => segment.text).join('')).toBe(
      centerHits[0]?.excerpt,
    );
    expect(centerHits[0]?.excerpt.startsWith('…')).toBe(true);
    expect(centerHits[0]?.excerpt.endsWith('…')).toBe(true);
    expect(centerHits[0]?.excerpt.length).toBeLessThanOrEqual(180);

    const endHits = searchSectionDocument(doc, 'endbeacon', cfiBuilder(), {
      includeSegments: true,
    });
    expect(endHits).toHaveLength(1);
    expect(endHits[0]?.segments).toEqual([
      expect.objectContaining({ match: false }),
      { text: 'Endbeacon', match: true },
      { text: '.', match: false },
    ]);
    expect(endHits[0]?.segments?.map((segment) => segment.text).join('')).toBe(endHits[0]?.excerpt);
    expect(endHits[0]?.excerpt.length).toBeLessThanOrEqual(180);

    const whitespaceHeavy = searchSectionDocument(doc, 'longquerytoken'.repeat(12), cfiBuilder(), {
      includeSegments: true,
    });
    expect(whitespaceHeavy).toHaveLength(1);
    expect(whitespaceHeavy[0]?.segments?.find((segment) => segment.match)?.text).toBe(
      'longquerytoken'.repeat(12),
    );
    expect(whitespaceHeavy[0]?.excerpt.length).toBeLessThanOrEqual(180);

    const oversized = buildBlockExcerptSegments('x'.repeat(240), 10, 220, 40);
    expect(oversized.excerpt.length).toBeLessThanOrEqual(40);
    expect(oversized.segments.some((segment) => segment.match)).toBe(true);
    expect(oversized.segments.map((segment) => segment.text).join('')).toBe(oversized.excerpt);
  });

  it('orders chapter matches with EpubCFI.compare and selects inclusive or strict directional hits', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p id="p1">Alpha river and second river in paragraph one.</p>
        <p id="p2">Third river in paragraph two.</p>
      </body></html>`,
    );
    const build = cfiBuilder('/6/4[ch2]');
    const hits = searchSectionDocument(doc, 'river', build, { includeSegments: true });
    expect(hits).toHaveLength(3);

    expect(compareSearchCfis(hits[0]!.cfi, hits[1]!.cfi)).toBe(-1);
    expect(compareSearchCfis(hits[2]!.cfi, hits[1]!.cfi)).toBe(1);
    expect(compareSearchCfis('not-a-cfi', hits[0]!.cfi)).toBeNull();

    const scrambled = [hits[2]!, hits[0]!, hits[1]!];
    const ordered = sortChapterSearchMatches(scrambled);
    expect(ordered.map((entry) => entry.cfi)).toEqual(hits.map((entry) => entry.cfi));

    // Pivot at exact first match CFI: inclusive picks index 0; strict next picks index 1; strict prev returns null
    expect(selectChapterStepMatch(ordered, hits[0]!.cfi, 'next', true)?.index).toBe(0);
    expect(selectChapterStepMatch(ordered, hits[0]!.cfi, 'next', false)?.index).toBe(1);
    expect(selectChapterStepMatch(ordered, hits[0]!.cfi, 'prev', false)).toBeNull();

    // Pivot at start of paragraph two (before Third river)
    const p2Range = doc.createRange();
    p2Range.setStart(doc.getElementById('p2')!.firstChild!, 0);
    p2Range.collapse(true);
    const p2StartCfi = build(p2Range);
    expect(selectChapterStepMatch(ordered, p2StartCfi, 'next', true)?.index).toBe(2);
    expect(selectChapterStepMatch(ordered, p2StartCfi, 'prev', false)?.index).toBe(1);
  });

  it('steps incrementally from a mid-book chapter without loading earlier chapters, wraps at ends, and keeps single-step unbounded past 100 hits', async () => {
    const makeChapterDoc = (bodyHtml: string) =>
      parseXhtml(`<html xmlns="http://www.w3.org/1999/xhtml"><body>${bodyHtml}</body></html>`);

    const ch0Doc = makeChapterDoc('<p>Beacon zero</p>');
    const ch1Doc = makeChapterDoc('<p>Quiet interlude without hits</p>');
    const ch2Doc = makeChapterDoc(
      '<p id="a">Early beacon in chapter three.</p><p id="b">Midpoint prose.</p><p id="c">Later beacon in chapter three.</p>',
    );
    const denseParagraphs = Array.from(
      { length: 130 },
      (_, idx) => `<p>Beacon dense-${idx + 1}</p>`,
    ).join('');
    const ch3Doc = makeChapterDoc(denseParagraphs);

    const makeSection = (index: number, spineStep: number, href: string, doc: Document) => {
      const section = {
        href,
        index,
        document: undefined as Document | undefined,
        contents: undefined as Element | undefined,
        load: vi.fn(async () => {
          section.document = doc;
          section.contents = doc.documentElement;
          return doc.documentElement;
        }),
        cfiFromRange: vi.fn((range: Range) =>
          new EpubCFI(range, `/6/${spineStep}[ch${index + 1}]`).toString(),
        ),
        unload: vi.fn(() => {
          section.document = undefined;
          section.contents = undefined;
        }),
      };
      return section;
    };

    const s0 = makeSection(0, 2, 'Text/ch1.xhtml', ch0Doc);
    const s1 = makeSection(1, 4, 'Text/ch2.xhtml', ch1Doc);
    const s2 = makeSection(2, 6, 'Text/ch3.xhtml', ch2Doc);
    const s3 = makeSection(3, 8, 'Text/ch4.xhtml', ch3Doc);

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async () => ch0Doc);
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (section: unknown) => void) => {
          for (const sec of [s0, s1, s2, s3]) visit(sec);
        },
        destroy: vi.fn(),
      };

      // Midpoint CFI inside chapter 2 (#b)
      const midRange = ch2Doc.createRange();
      midRange.setStart(ch2Doc.getElementById('b')!.firstChild!, 0);
      midRange.collapse(true);
      const midCfi = new EpubCFI(midRange, '/6/6[ch3]').toString();

      const firstStep = await session.stepSearch('beacon', {
        pivotCfi: midCfi,
        direction: 'next',
        inclusive: true,
      });
      expect(firstStep.match?.excerpt).toBe('Later beacon in chapter three.');
      expect(firstStep.wrapped).toBe(false);
      expect(firstStep.chapterMatchIndex).toBe(1);
      expect(firstStep.chapterMatchCount).toBe(2);
      // Chapters 0 and 1 were NEVER loaded!
      expect(s0.load).not.toHaveBeenCalled();
      expect(s1.load).not.toHaveBeenCalled();
      expect(s2.load).toHaveBeenCalledOnce();
      expect(s3.load).not.toHaveBeenCalled();

      // Step past hit #105 inside dense chapter 3 (130 hits — no 100-hit cutoff!)
      const denseHits = searchSectionDocument(ch3Doc, 'beacon', (range) =>
        new EpubCFI(range, '/6/8[ch4]').toString(),
      );
      expect(denseHits).toHaveLength(130);
      const step106 = await session.stepSearch('beacon', {
        pivotCfi: denseHits[104]!.cfi,
        direction: 'next',
        inclusive: false,
      });
      expect(step106.match?.excerpt).toBe('Beacon dense-106');
      expect(step106.chapterMatchIndex).toBe(105);
      expect(step106.chapterMatchCount).toBe(130);
      expect(step106.wrapped).toBe(false);

      // Step next from very last match in chapter 3 wraps around to chapter 0
      const wrappedForward = await session.stepSearch('beacon', {
        pivotCfi: denseHits[129]!.cfi,
        direction: 'next',
        inclusive: false,
      });
      expect(wrappedForward.match?.excerpt).toBe('Beacon zero');
      expect(wrappedForward.wrapped).toBe(true);

      // Step prev from first match in chapter 0 wraps backwards to match #130 in chapter 3
      const wrappedBackward = await session.stepSearch('beacon', {
        pivotCfi: wrappedForward.match!.cfi,
        direction: 'prev',
        inclusive: false,
      });
      expect(wrappedBackward.match?.excerpt).toBe('Beacon dense-130');
      expect(wrappedBackward.wrapped).toBe(true);
    } finally {
      session.destroy();
    }
  });

  it('orders mixed inline element and text siblings by epub.js CFI step rules and falls back cleanly on non-comparable CFIs', async () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p id="mixed"><em>river-em</em> plain-river-one <strong>river-strong</strong> plain-river-two <span><em>river-nested</em></span> <a href="#x">riv</a><span>er-split</span></p>
      </body></html>`,
    );
    const build = cfiBuilder('/6/2[ch1]');
    const referenceOrdered = sortChapterSearchMatches(
      searchSectionDocument(doc, 'river', build, { includeSegments: true }),
    );
    expect(referenceOrdered).toHaveLength(6);

    // Non-comparable CFIs in selectChapterStepMatch fall back to linear filtering without throwing.
    const withNonComparable = [
      { cfi: 'custom-non-cfi-a', id: 'bad-a' },
      { cfi: referenceOrdered[1]!.cfi, id: 'hit-1' },
      { cfi: 'custom-non-cfi-b', id: 'bad-b' },
      { cfi: referenceOrdered[3]!.cfi, id: 'hit-3' },
    ];
    expect(
      selectChapterStepMatch(withNonComparable, referenceOrdered[0]!.cfi, 'next', true)?.match.id,
    ).toBe('hit-1');
    expect(
      selectChapterStepMatch(withNonComparable, referenceOrdered[2]!.cfi, 'prev', false)?.match.id,
    ).toBe('hit-1');
    expect(
      selectChapterStepMatch(withNonComparable, 'custom-non-cfi-b', 'next', false)?.index,
    ).toBe(3);
    expect(selectChapterStepMatch(withNonComparable, 'not-a-valid-cfi', 'prev', false)?.index).toBe(
      3,
    );

    const section = {
      href: 'Text/mixed.xhtml',
      index: 0,
      document: doc,
      contents: doc.documentElement,
      load: vi.fn(async () => doc.documentElement),
      cfiFromRange: vi.fn((range: Range) => build(range)),
      unload: vi.fn(),
    };

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async () => doc);
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (sec: unknown) => void) => visit(section),
        destroy: vi.fn(),
      };

      const visitedForward: string[] = [];
      let pivot: string | null = null;
      for (let i = 0; i < referenceOrdered.length; i += 1) {
        const outcome = await session.stepSearch('river', {
          pivotCfi: pivot,
          direction: 'next',
          inclusive: false,
        });
        expect(outcome.chapterMatchIndex).toBe(i);
        expect(outcome.chapterMatchCount).toBe(referenceOrdered.length);
        expect(outcome.wrapped).toBe(false);
        visitedForward.push(outcome.match!.cfi);
        pivot = outcome.match!.cfi;
      }
      expect(visitedForward).toEqual(referenceOrdered.map((item) => item.cfi));

      // Step backwards across all matches and verify reverse CFI order matches exactly.
      const visitedBackward: string[] = [pivot!];
      for (let i = referenceOrdered.length - 2; i >= 0; i -= 1) {
        const outcome = await session.stepSearch('river', {
          pivotCfi: pivot,
          direction: 'prev',
          inclusive: false,
        });
        expect(outcome.chapterMatchIndex).toBe(i);
        expect(outcome.chapterMatchCount).toBe(referenceOrdered.length);
        expect(outcome.wrapped).toBe(false);
        visitedBackward.push(outcome.match!.cfi);
        pivot = outcome.match!.cfi;
      }
      expect(visitedBackward.reverse()).toEqual(referenceOrdered.map((item) => item.cfi));
    } finally {
      session.destroy();
    }
  });

  it('indexes a loaded chapter once, resolves page pivots in O(log M) cfiFromRange calls, and materializes at most one CFI per consecutive step', async () => {
    const matchCount = 1024;
    const bodyMarkup = Array.from(
      { length: matchCount },
      (_, idx) => `<p id="p-${idx}">Lead prose ${idx} Harbor-${idx + 1} trailing text.</p>`,
    ).join('');
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>${bodyMarkup}</body></html>`,
    );
    const build = cfiBuilder('/6/2[ch1]');
    const treeWalkerSpy = vi.spyOn(doc, 'createTreeWalker');

    const section = {
      href: 'Text/ch1.xhtml',
      index: 0,
      document: doc,
      contents: doc.documentElement,
      load: vi.fn(async () => doc.documentElement),
      cfiFromRange: vi.fn((range: Range) => build(range)),
      unload: vi.fn(),
    };

    const pageStartCfiAt = (paragraphIndex: number): string => {
      const range = doc.createRange();
      range.setStart(doc.getElementById(`p-${paragraphIndex}`)!.firstChild!, 0);
      range.collapse(true);
      return build(range);
    };

    const maxLogProbes = Math.ceil(Math.log2(matchCount)) + 2;
    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async () => doc);
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (sec: unknown) => void) => visit(section),
        destroy: vi.fn(),
      };

      // 1. Initial submit from a mid-chapter page CFI: indexes DOM once and runs O(log M) cfiFromRange calls.
      const firstOutcome = await session.stepSearch('harbor-', {
        pivotCfi: pageStartCfiAt(600),
        direction: 'next',
        inclusive: true,
      });
      expect(firstOutcome.match?.excerpt).toBe('Lead prose 600 Harbor-601 trailing text.');
      expect(firstOutcome.chapterMatchIndex).toBe(600);
      expect(firstOutcome.chapterMatchCount).toBe(matchCount);
      expect(firstOutcome.wrapped).toBe(false);
      expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
      expect(section.cfiFromRange.mock.calls.length).toBeLessThanOrEqual(maxLogProbes);

      // 2. Consecutive Next steps: 0 DOM rescans and at most 1 cfiFromRange call per step.
      let activeCfi = firstOutcome.match!.cfi;
      for (let stepOffset = 1; stepOffset <= 5; stepOffset += 1) {
        section.cfiFromRange.mockClear();
        const nextOutcome = await session.stepSearch('harbor-', {
          pivotCfi: activeCfi,
          direction: 'next',
          inclusive: false,
        });
        const expectedIdx = 600 + stepOffset;
        expect(nextOutcome.chapterMatchIndex).toBe(expectedIdx);
        expect(nextOutcome.chapterMatchCount).toBe(matchCount);
        expect(nextOutcome.match?.excerpt).toContain(`Harbor-${expectedIdx + 1}`);
        expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
        expect(section.cfiFromRange.mock.calls.length).toBeLessThanOrEqual(1);
        activeCfi = nextOutcome.match!.cfi;
      }

      // 3. Consecutive Previous steps across visited matches (0 cfiFromRange calls) then one unvisited match (<= 1 call).
      for (let expectedIdx = 604; expectedIdx >= 600; expectedIdx -= 1) {
        section.cfiFromRange.mockClear();
        const prevVisited = await session.stepSearch('harbor-', {
          pivotCfi: activeCfi,
          direction: 'prev',
          inclusive: false,
        });
        expect(prevVisited.chapterMatchIndex).toBe(expectedIdx);
        expect(section.cfiFromRange).not.toHaveBeenCalled();
        expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
        activeCfi = prevVisited.match!.cfi;
      }

      section.cfiFromRange.mockClear();
      const prevUnvisited = await session.stepSearch('harbor-', {
        pivotCfi: activeCfi,
        direction: 'prev',
        inclusive: false,
      });
      expect(prevUnvisited.chapterMatchIndex).toBe(599);
      expect(prevUnvisited.match?.excerpt).toContain('Harbor-600');
      expect(section.cfiFromRange.mock.calls.length).toBeLessThanOrEqual(1);
      expect(treeWalkerSpy).toHaveBeenCalledTimes(1);

      // 4. User turns pages forward and backward before stepping: reuses cached chapter index with O(log M) binary search.
      section.cfiFromRange.mockClear();
      const forwardPagePivot = await session.stepSearch('harbor-', {
        pivotCfi: pageStartCfiAt(900),
        direction: 'next',
        inclusive: true,
      });
      expect(forwardPagePivot.chapterMatchIndex).toBe(900);
      expect(forwardPagePivot.match?.excerpt).toContain('Harbor-901');
      expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
      expect(section.cfiFromRange.mock.calls.length).toBeLessThanOrEqual(maxLogProbes);

      section.cfiFromRange.mockClear();
      const backwardPagePivot = await session.stepSearch('harbor-', {
        pivotCfi: pageStartCfiAt(120),
        direction: 'prev',
        inclusive: false,
      });
      expect(backwardPagePivot.chapterMatchIndex).toBe(119);
      expect(backwardPagePivot.match?.excerpt).toContain('Harbor-120');
      expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
      expect(section.cfiFromRange.mock.calls.length).toBeLessThanOrEqual(maxLogProbes);

      // 5. Single-chapter wrap-around from the last match to index 0 and back without rescanning DOM.
      const lastJump = await session.stepSearch('harbor-', {
        pivotCfi: pageStartCfiAt(matchCount - 1),
        direction: 'next',
        inclusive: true,
      });
      expect(lastJump.chapterMatchIndex).toBe(matchCount - 1);

      section.cfiFromRange.mockClear();
      const wrappedToStart = await session.stepSearch('harbor-', {
        pivotCfi: lastJump.match!.cfi,
        direction: 'next',
        inclusive: false,
      });
      expect(wrappedToStart.wrapped).toBe(true);
      expect(wrappedToStart.chapterMatchIndex).toBe(0);
      expect(wrappedToStart.match?.excerpt).toContain('Harbor-1 ');
      expect(section.cfiFromRange.mock.calls.length).toBeLessThanOrEqual(1);
      expect(treeWalkerSpy).toHaveBeenCalledTimes(1);

      section.cfiFromRange.mockClear();
      const wrappedToEnd = await session.stepSearch('harbor-', {
        pivotCfi: wrappedToStart.match!.cfi,
        direction: 'prev',
        inclusive: false,
      });
      expect(wrappedToEnd.wrapped).toBe(true);
      expect(wrappedToEnd.chapterMatchIndex).toBe(matchCount - 1);
      expect(section.cfiFromRange).not.toHaveBeenCalled();
      expect(treeWalkerSpy).toHaveBeenCalledTimes(1);
    } finally {
      treeWalkerSpy.mockRestore();
      session.destroy();
    }
  });

  it('invalidates cached chapter search state on query changes, chapter changes, DOM mutations, temporary section unloads, and destroy', async () => {
    const ch0Doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>
        <p id="c0-a">Lantern alpha and signal one.</p>
        <p id="c0-b">Lantern beta and signal two.</p>
      </body></html>`,
    );
    const ch1Doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>
        <p id="c1-a">Lantern gamma in unloaded chapter.</p>
      </body></html>`,
    );

    const walk0Spy = vi.spyOn(ch0Doc, 'createTreeWalker');
    const walk1Spy = vi.spyOn(ch1Doc, 'createTreeWalker');

    const loadedSection = {
      href: 'Text/ch0.xhtml',
      index: 0,
      document: ch0Doc,
      contents: ch0Doc.documentElement,
      load: vi.fn(async () => ch0Doc.documentElement),
      cfiFromRange: vi.fn((range: Range) => new EpubCFI(range, '/6/2[ch0]').toString()),
      unload: vi.fn(),
    };
    const temporarySection = {
      href: 'Text/ch1.xhtml',
      index: 1,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      load: vi.fn(async () => {
        temporarySection.document = ch1Doc;
        temporarySection.contents = ch1Doc.documentElement;
        return ch1Doc.documentElement;
      }),
      cfiFromRange: vi.fn((range: Range) => new EpubCFI(range, '/6/4[ch1]').toString()),
      unload: vi.fn(() => {
        temporarySection.document = undefined;
        temporarySection.contents = undefined;
      }),
    };

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async () => ch0Doc);
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (sec: unknown) => void) => {
          visit(loadedSection);
          visit(temporarySection);
        },
        destroy: vi.fn(),
      };

      // Cache loaded chapter 0 for query "lantern".
      const hit0 = await session.stepSearch('lantern', { direction: 'next', inclusive: false });
      expect(hit0.match?.excerpt).toBe('Lantern alpha and signal one.');
      expect(walk0Spy).toHaveBeenCalledTimes(1);

      const hit1 = await session.stepSearch('lantern', {
        pivotCfi: hit0.match!.cfi,
        direction: 'next',
        inclusive: false,
      });
      expect(hit1.match?.excerpt).toBe('Lantern beta and signal two.');
      expect(walk0Spy).toHaveBeenCalledTimes(1);

      // Query change clears cached chapter index and rebuilds for "signal".
      const signalHit = await session.stepSearch('signal', {
        direction: 'next',
        inclusive: false,
      });
      expect(signalHit.match?.excerpt).toBe('Lantern alpha and signal one.');
      expect(walk0Spy).toHaveBeenCalledTimes(2);

      // DOM characterData mutation invalidates cached chapter state immediately.
      const secondParagraph = ch0Doc.getElementById('c0-b')!;
      (secondParagraph.firstChild as Text).data = 'Updated prose with signal two and signal three.';
      const afterTextMutation = await session.stepSearch('signal', {
        pivotCfi: signalHit.match!.cfi,
        direction: 'next',
        inclusive: false,
      });
      expect(afterTextMutation.chapterMatchCount).toBe(3);
      expect(afterTextMutation.chapterMatchIndex).toBe(1);
      expect(walk0Spy).toHaveBeenCalledTimes(3);

      // DOM childList mutation invalidates cached chapter state immediately.
      const appended = ch0Doc.createElementNS('http://www.w3.org/1999/xhtml', 'p');
      appended.textContent = 'Appended signal four.';
      ch0Doc.body.appendChild(appended);
      const afterChildMutation = await session.stepSearch('signal', {
        pivotCfi: afterTextMutation.match!.cfi,
        direction: 'next',
        inclusive: false,
      });
      expect(afterChildMutation.chapterMatchCount).toBe(4);
      expect(walk0Spy).toHaveBeenCalledTimes(4);

      // Stepping into unloaded temporary chapter 1 clears chapter 0 cache and skips caching unloaded chapter 1.
      const ch1Pivot = 'epubcfi(/6/4[ch1]!/4/2/1:0)';
      const tempStep1 = await session.stepSearch('lantern', {
        pivotCfi: ch1Pivot,
        direction: 'next',
        inclusive: true,
      });
      expect(tempStep1.match?.excerpt).toBe('Lantern gamma in unloaded chapter.');
      expect(temporarySection.unload).toHaveBeenCalledTimes(1);
      expect(walk1Spy).toHaveBeenCalledTimes(1);

      const tempStep2 = await session.stepSearch('lantern', {
        pivotCfi: ch1Pivot,
        direction: 'next',
        inclusive: true,
      });
      expect(tempStep2.match?.excerpt).toBe('Lantern gamma in unloaded chapter.');
      expect(temporarySection.unload).toHaveBeenCalledTimes(2);
      expect(walk1Spy).toHaveBeenCalledTimes(2);

      // Returning to loaded chapter 0 rebuilds chapter 0 cache cleanly.
      const backToCh0 = await session.stepSearch('lantern', {
        pivotCfi: 'epubcfi(/6/2[ch0]!/4/2/1:0)',
        direction: 'next',
        inclusive: true,
      });
      expect(backToCh0.chapterMatchCount).toBe(1);
      expect(walk0Spy).toHaveBeenCalledTimes(5);

      // destroy() clears activeChapterSearch and rejects subsequent stepSearch calls.
      expect(
        (session as unknown as { activeChapterSearch: unknown }).activeChapterSearch,
      ).not.toBeNull();
      session.destroy();
      expect(
        (session as unknown as { activeChapterSearch: unknown }).activeChapterSearch,
      ).toBeNull();
      await expect(session.stepSearch('lantern')).rejects.toThrow();
    } finally {
      walk0Spy.mockRestore();
      walk1Spy.mockRestore();
      session.destroy();
    }
  });

  it('streams progressive chapter progress, enforces the 1,000-match ceiling warning, and serializes abortable spine loads', async () => {
    expect(MAX_READER_SEARCH_RESULTS).toBe(1000);

    const makeDoc = (count: number, label: string) =>
      parseXhtml(
        `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>${Array.from(
          { length: count },
          (_, i) => `<p>${label} lantern ${i + 1}</p>`,
        ).join('')}</body></html>`,
      );

    const docA = makeDoc(3, 'ChA');
    const docB = makeDoc(4, 'ChB');
    const docC = makeDoc(2, 'ChC');

    let gateBResolve: (() => void) | null = null;
    let loadBWithGate = false;
    const activeOps: string[] = [];

    const createTrackedSection = (index: number, step: number, href: string, doc: Document) => {
      const sec = {
        href,
        index,
        document: undefined as Document | undefined,
        contents: undefined as Element | undefined,
        load: vi.fn(async () => {
          activeOps.push(`load:${index}`);
          if (index === 1 && loadBWithGate) {
            await new Promise<void>((resolve) => {
              gateBResolve = resolve;
            });
          }
          sec.document = doc;
          sec.contents = doc.documentElement;
          return doc.documentElement;
        }),
        cfiFromRange: vi.fn((range: Range) =>
          new EpubCFI(range, `/6/${step}[s${index}]`).toString(),
        ),
        unload: vi.fn(() => {
          activeOps.push(`unload:${index}`);
          sec.document = undefined;
          sec.contents = undefined;
        }),
      };
      return sec;
    };

    const sA = createTrackedSection(0, 2, 'a.xhtml', docA);
    const sB = createTrackedSection(1, 4, 'b.xhtml', docB);
    const sC = createTrackedSection(2, 6, 'c.xhtml', docC);

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async () => docA);
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (section: unknown) => void) => {
          for (const sec of [sA, sB, sC]) visit(sec);
        },
        destroy: vi.fn(),
      };

      // 1. Exact ceiling (limit = 9, total = 9) -> truncated: false
      const progressSnapshots: Array<{ scanned: number; count: number; truncated: boolean }> = [];
      const exact = await session.streamSearch('lantern', {
        limit: 9,
        onProgress: (p) => {
          progressSnapshots.push({
            scanned: p.scannedChapters,
            count: p.results.length,
            truncated: p.truncated,
          });
        },
      });
      expect(exact.truncated).toBe(false);
      expect(exact.results).toHaveLength(9);
      expect(progressSnapshots).toEqual([
        { scanned: 1, count: 3, truncated: false },
        { scanned: 2, count: 7, truncated: false },
        { scanned: 3, count: 9, truncated: false },
      ]);

      // 2. Ceiling exceeded mid-chapter (limit = 5, total = 9) -> stops at chapter 2 with truncated: true, never loads chapter 3
      sA.load.mockClear();
      sB.load.mockClear();
      sC.load.mockClear();
      const capped = await session.streamSearch('lantern', { limit: 5 });
      expect(capped.truncated).toBe(true);
      expect(capped.results).toHaveLength(5);
      expect(capped.scannedChapters).toBe(2);
      expect(capped.totalChapters).toBe(3);
      expect(sC.load).not.toHaveBeenCalled();
      expect(capped.nextCursor).not.toBeNull();

      sA.load.mockClear();
      sB.load.mockClear();
      sC.load.mockClear();
      const continued = await session.streamSearch('lantern', {
        limit: 5,
        cursor: capped.nextCursor,
      });
      expect(continued.results).toHaveLength(4);
      expect(continued.truncated).toBe(false);
      expect(continued.nextCursor).toBeNull();
      expect(sA.load).not.toHaveBeenCalled();
      expect(sB.load).toHaveBeenCalledOnce();
      expect(sC.load).toHaveBeenCalledOnce();
      expect(
        new Set([...capped.results, ...continued.results].map((result) => result.cfi)).size,
      ).toBe(9);

      // 3. Starting stepSearch while streamSearch is mid-load aborts streamSearch and waits for unload before stepping
      activeOps.length = 0;
      loadBWithGate = true;
      const streamPromise = session.streamSearch('lantern', { limit: 20 });
      await vi.waitFor(() => {
        expect(gateBResolve).not.toBeNull();
      });

      const stepPromise = session.stepSearch('lantern', {
        pivotCfi: 'epubcfi(/6/6[s2]!/4/2/1:0)',
        direction: 'next',
        inclusive: true,
      });

      // sC must NOT be loaded until gated sB load settles and unloads
      expect(activeOps).not.toContain('load:2');
      gateBResolve!();

      await expect(streamPromise).rejects.toMatchObject({ name: 'AbortError' });
      const stepResult = await stepPromise;
      expect(stepResult.match?.excerpt).toBe('ChC lantern 1');
      const unloadBIndex = activeOps.lastIndexOf('unload:1');
      const loadCIndex = activeOps.indexOf('load:2');
      expect(unloadBIndex).toBeGreaterThan(-1);
      expect(loadCIndex).toBeGreaterThan(unloadBIndex);
    } finally {
      session.destroy();
    }
  });

  it('matches all 15 EPUB typography benchmark cases with exact EpubCFI ranges and clean excerpts', () => {
    const benchmarkCases: Array<{
      name: string;
      html: string;
      query: string;
      expectedRaw: string;
      expectedHighlight: string;
    }> = [
      {
        name: 'curly right single apostrophe (U+2019)',
        html: '<p>She whispered \u201cdon\u2019t\u201d in the hall.</p>',
        query: "don't",
        expectedRaw: 'don\u2019t',
        expectedHighlight: 'don\u2019t',
      },
      {
        name: 'modifier letter apostrophe (U+02BC)',
        html: '<p>The philosopher\u02BCs stone gleamed.</p>',
        query: "philosopher's",
        expectedRaw: 'philosopher\u02BCs',
        expectedHighlight: 'philosopher\u02BCs',
      },
      {
        name: 'curly single quotation marks (U+2018/U+2019)',
        html: '<p>Watch for \u2018signal\u2019 at dusk.</p>',
        query: "'signal'",
        expectedRaw: '\u2018signal\u2019',
        expectedHighlight: '\u2018signal\u2019',
      },
      {
        name: 'high-reversed-9 and prime single quotes (U+201B/U+2032)',
        html: '<p>Backup \u201Bsignal\u2032 confirmed.</p>',
        query: "'signal'",
        expectedRaw: '\u201Bsignal\u2032',
        expectedHighlight: '\u201Bsignal\u2032',
      },
      {
        name: 'curly double quotation marks (U+201C/U+201D)',
        html: '<p>He cited \u201Cquote\u201D verbatim.</p>',
        query: '"quote"',
        expectedRaw: '\u201Cquote\u201D',
        expectedHighlight: '\u201Cquote\u201D',
      },
      {
        name: 'soft hyphens (U+00AD)',
        html: '<p>An ex\u00ADtra\u00ADor\u00ADdi\u00ADnary discovery.</p>',
        query: 'extraordinary',
        expectedRaw: 'ex\u00ADtra\u00ADor\u00ADdi\u00ADnary',
        expectedHighlight: 'extraordinary',
      },
      {
        name: 'zero-width space and directional format controls (U+200B..U+200F)',
        html: '<p>See the foot\u200B\u200C\u200D\u200E\u200Fnote below.</p>',
        query: 'footnote',
        expectedRaw: 'foot\u200B\u200C\u200D\u200E\u200Fnote',
        expectedHighlight: 'footnote',
      },
      {
        name: 'word joiner and byte-order mark controls (U+2060/U+FEFF)',
        html: '<p>Read the foot\u2060\uFEFFnote carefully.</p>',
        query: 'footnote',
        expectedRaw: 'foot\u2060\uFEFFnote',
        expectedHighlight: 'footnote',
      },
      {
        name: 'Unicode hyphen and non-breaking hyphen (U+2010/U+2011)',
        html: '<p>Teams co\u2010operate and<span> </span><em>co\u2011operate</em> daily.</p>',
        query: 'co-operate',
        expectedRaw: 'co\u2010operate',
        expectedHighlight: 'co\u2010operate',
      },
      {
        name: 'typographic dashes and minus sign (U+2012..U+2015, U+2212)',
        html: '<p>A well\u2013known theorem.</p>',
        query: 'well-known',
        expectedRaw: 'well\u2013known',
        expectedHighlight: 'well\u2013known',
      },
      {
        name: 'NFD decomposed Latin accent matched by precomposed query',
        html: '<p>Meet at the cafe\u0301 terrace.</p>',
        query: 'caf\u00E9',
        expectedRaw: 'cafe\u0301',
        expectedHighlight: 'cafe\u0301',
      },
      {
        name: 'NFKC three-letter ffi ligature (U+FB03)',
        html: '<p>Quiet light inside the o\uFB03ce.</p>',
        query: 'office',
        expectedRaw: 'o\uFB03ce',
        expectedHighlight: 'o\uFB03ce',
      },
      {
        name: 'NFKC two-letter fi ligature (U+FB01)',
        html: '<p>Sparks rose from the camp\uFB01re.</p>',
        query: 'campfire',
        expectedRaw: 'camp\uFB01re',
        expectedHighlight: 'camp\uFB01re',
      },
      {
        name: 'uppercase Latin acute accent matched by ASCII query',
        html: '<p>\u00C9owyn rode toward the field.</p>',
        query: 'Eowyn',
        expectedRaw: '\u00C9owyn',
        expectedHighlight: '\u00C9owyn',
      },
      {
        name: 'Latin diaeresis matched by ASCII query',
        html: '<p>That was a na\u00EFve plan.</p>',
        query: 'naive',
        expectedRaw: 'na\u00EFve',
        expectedHighlight: 'na\u00EFve',
      },
    ];

    expect(benchmarkCases).toHaveLength(15);

    for (const testCase of benchmarkCases) {
      const doc = parseXhtml(
        `<html xmlns="http://www.w3.org/1999/xhtml"><body>${testCase.html}</body></html>`,
      );
      const build = cfiBuilder('/6/2[bench]');
      const batch = searchSectionMatches(doc, testCase.query, build, { includeSegments: true });

      expect(batch.matches.length, testCase.name).toBeGreaterThanOrEqual(1);
      const firstMatch = batch.matches[0]!;
      expect(firstMatch.cfi, testCase.name).toMatch(/^epubcfi\(\/6\/2\[bench\]!/);

      const resolvedRange = new EpubCFI(firstMatch.cfi).toRange(doc);
      expect(resolvedRange, testCase.name).not.toBeNull();
      expect(resolvedRange?.toString(), testCase.name).toBe(testCase.expectedRaw);

      const highlighted = firstMatch.segments
        ?.filter((segment) => segment.match)
        .map((segment) => segment.text)
        .join('');
      expect(highlighted, testCase.name).toBe(testCase.expectedHighlight);
      expect(firstMatch.excerpt, testCase.name).not.toMatch(/[\u00AD\u200B-\u200F\u2060\uFEFF]/);
    }

    // Also verify remaining dash code points (U+2012, U+2014, U+2015, U+2212) and low/double-prime quotes
    const extendedDoc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>well\u2012known well\u2014known well\u2015known well\u2212known</p>
        <p>\u201Equote\u201F and \u2033quote\u2033</p>
      </body></html>`,
    );
    expect(searchSectionMatches(extendedDoc, 'well-known', cfiBuilder()).matches).toHaveLength(4);
    expect(searchSectionMatches(extendedDoc, '"quote"', cfiBuilder()).matches).toHaveLength(2);
  });

  it('clamps partial matches inside multi-letter NFKC ligatures to valid UTF-16 code-unit boundaries', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>o\uFB03ce and camp\uFB01re</p></body></html>`,
    );
    const build = cfiBuilder('/6/2[lig]');

    for (const partialQuery of ['off', 'ffi', 'ice', 'f', 'fi', 'mpf', 'fir']) {
      const batch = searchSectionMatches(doc, partialQuery, build, { includeSegments: true });
      expect(batch.matches.length, partialQuery).toBeGreaterThanOrEqual(1);
      for (const match of batch.matches) {
        const range = new EpubCFI(match.cfi).toRange(doc);
        expect(range, partialQuery).not.toBeNull();
        expect(range!.toString().length, partialQuery).toBeGreaterThan(0);
      }
    }

    const offRange = new EpubCFI(searchSectionMatches(doc, 'off', build).matches[0]!.cfi).toRange(
      doc,
    );
    expect(offRange?.toString()).toBe('o\uFB03');

    const iceRange = new EpubCFI(searchSectionMatches(doc, 'ice', build).matches[0]!.cfi).toRange(
      doc,
    );
    expect(iceRange?.toString()).toBe('\uFB03ce');
  });

  it('preserves Indic vowel signs and Japanese dakuten or handakuten marks during in-book search', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p id="hi-1">किताब और कहानियाँ</p>
        <p id="hi-2">कुतुब और कहानिया</p>
        <p id="ja-1">ぎんこう と き\u3099んこう と ぱん</p>
        <p id="ja-2">きんこう と はん</p>
      </body></html>`,
    );
    const build = cfiBuilder('/6/2[i18n]');

    const kitabHits = searchSectionMatches(doc, 'किताब', build).matches;
    expect(kitabHits).toHaveLength(1);
    expect(kitabHits[0]?.excerpt).toBe('किताब और कहानियाँ');

    const kutubHits = searchSectionMatches(doc, 'कुतुब', build).matches;
    expect(kutubHits).toHaveLength(1);
    expect(kutubHits[0]?.excerpt).toBe('कुतुब और कहानिया');

    const chandrabinduHits = searchSectionMatches(doc, 'कहानियाँ', build).matches;
    expect(chandrabinduHits).toHaveLength(1);
    expect(chandrabinduHits[0]?.excerpt).toBe('किताब और कहानियाँ');

    const ginkouHits = searchSectionMatches(doc, 'ぎんこう', build).matches;
    expect(ginkouHits).toHaveLength(2);
    expect(ginkouHits.every((hit) => hit.excerpt.includes('ぎんこう'))).toBe(true);

    const kinkouHits = searchSectionMatches(doc, 'きんこう', build).matches;
    expect(kinkouHits).toHaveLength(1);
    expect(kinkouHits[0]?.excerpt).toBe('きんこう と はん');

    const panHits = searchSectionMatches(doc, 'ぱん', build).matches;
    expect(panHits).toHaveLength(1);
    expect(panHits[0]?.excerpt).toContain('ぱん');

    const hanHits = searchSectionMatches(doc, 'はん', build).matches;
    expect(hanHits).toHaveLength(1);
    expect(hanHits[0]?.excerpt).toBe('きんこう と はん');
  });

  it('strips U+00AD, U+200B, U+2060, and U+FEFF from buildBlockExcerptSegments while keeping <mark> boundaries aligned', () => {
    const rawBlock =
      'Pre\u00ADfix\u200B context before ex\u00ADtra\u200Bordi\u2060nary\uFEFF match and suf\u00ADfix\u2060\uFEFF words.';
    const matchStart = rawBlock.indexOf('ex\u00ADtra');
    const matchEnd = matchStart + 'ex\u00ADtra\u200Bordi\u2060nary\uFEFF'.length;

    const built = buildBlockExcerptSegments(rawBlock, matchStart, matchEnd);
    expect(built.excerpt).toBe('Prefix context before extraordinary match and suffix words.');
    expect(built.excerpt).not.toMatch(/[\u00AD\u200B\u2060\uFEFF]/);
    expect(built.segments).toEqual([
      { text: 'Prefix context before ', match: false },
      { text: 'extraordinary', match: true },
      { text: ' match and suffix words.', match: false },
    ]);
    expect(clipReaderSearchExcerpt(rawBlock)).not.toMatch(/[\u00AD\u200B\u2060\uFEFF]/);
  });

  function buildTestEpubArchive(entries: Array<[string, string | Uint8Array]>): ArrayBuffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const [name, content] of entries) {
      const nameBytes = Buffer.from(name, 'utf8');
      const dataBytes =
        typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
      const checksum = crc32(dataBytes);
      const flags = name === 'mimetype' ? 0 : 0x0800;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(0, 8);
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(dataBytes.length, 18);
      local.writeUInt32LE(dataBytes.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      localParts.push(local, nameBytes, dataBytes);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(flags, 8);
      central.writeUInt16LE(0, 10);
      central.writeUInt32LE(checksum, 16);
      central.writeUInt32LE(dataBytes.length, 20);
      central.writeUInt32LE(dataBytes.length, 24);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt32LE(offset, 42);
      centralParts.push(central, nameBytes);

      offset += 30 + nameBytes.length + dataBytes.length;
    }

    const centralDirectory = Buffer.concat(centralParts);
    const endOfCentralDirectory = Buffer.alloc(22);
    endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
    endOfCentralDirectory.writeUInt16LE(entries.length, 8);
    endOfCentralDirectory.writeUInt16LE(entries.length, 10);
    endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
    endOfCentralDirectory.writeUInt32LE(offset, 16);

    return new Uint8Array(Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]))
      .buffer;
  }

  it('skips spine sanitization for unloaded offscreen chapters during streamSearch, search, and stepSearch while keeping section.load and section.render sanitized', async () => {
    const epub = buildTestEpubArchive([
      ['mimetype', 'application/epub+zip'],
      [
        'META-INF/container.xml',
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
      ],
      [
        'OEBPS/styles/book.css',
        'body { color: #222; } p { background: url("https://attacker.example/leak.png"); }',
      ],
      [
        'OEBPS/text/ch1.xhtml',
        `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" type="text/css" href="../styles/book.css"/>
  </head>
  <body>
    <script>window.__xss = true;</script>
    <p>First harbor lantern glows.</p>
  </body>
</html>`,
      ],
      [
        'OEBPS/text/ch2.xhtml',
        `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter 2</title>
    <link rel="stylesheet" type="text/css" href="../styles/book.css"/>
  </head>
  <body>
    <iframe src="https://attacker.example/frame"></iframe>
    <p>Second harbor lantern shines.</p>
  </body>
</html>`,
      ],
      [
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:offscreen-isolation</dc:identifier>
    <dc:title>Offscreen Isolation Test</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
      ],
    ]);

    const session = new ReaderSession(epub);
    try {
      const book = (
        session as unknown as {
          book: {
            ready: Promise<unknown>;
            load: (url: string) => Promise<Document>;
            spine: {
              spineItems: Array<{
                document?: Document;
                contents?: Element;
                output?: string;
                load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
                render: (request: (url: string) => Promise<Document>) => Promise<string>;
              }>;
              hooks: { content: { trigger: (...args: unknown[]) => Promise<unknown> } };
            };
          };
        }
      ).book;
      await book.ready;

      const contentTriggerSpy = vi.spyOn(book.spine.hooks.content, 'trigger');
      const loadSpies = book.spine.spineItems.map((section) => vi.spyOn(section, 'load'));

      const streamed = await session.streamSearch('harbor lantern');
      expect(streamed.results).toHaveLength(2);

      const searched = await session.search('harbor lantern');
      expect(searched).toHaveLength(2);

      const stepped = await session.stepSearch('harbor lantern', {
        direction: 'next',
        inclusive: true,
      });
      expect(stepped.match?.spineIndex).toBe(0);

      expect(contentTriggerSpy).toHaveBeenCalledTimes(0);
      for (const spy of loadSpies) {
        expect(spy).toHaveBeenCalledTimes(0);
      }
      for (const section of book.spine.spineItems) {
        expect(section.document).toBeUndefined();
        expect(section.contents).toBeUndefined();
        expect(section.output).toBeUndefined();
      }

      // Calling section.load and section.render still runs full spine sanitization
      const boundLoad = book.load.bind(book);
      await book.spine.spineItems[0]!.load(boundLoad);
      expect(contentTriggerSpy).toHaveBeenCalledTimes(1);
      expect(book.spine.spineItems[0]!.document?.querySelector('script')).toBeNull();
      expect(
        book.spine.spineItems[0]!.document?.querySelector(
          'meta[http-equiv="Content-Security-Policy"]',
        ),
      ).not.toBeNull();

      const renderedHtml = await book.spine.spineItems[1]!.render(boundLoad);
      expect(contentTriggerSpy).toHaveBeenCalledTimes(2);
      expect(renderedHtml).not.toContain('<iframe');
      expect(renderedHtml).not.toContain('attacker.example');
      expect(renderedHtml).toContain('Content-Security-Policy');
    } finally {
      session.destroy();
    }
  });

  it('produces identical EpubCFIs for offscreen chapters with forbidden elements, comments, and CDATA nodes before matches', async () => {
    const rawChapterMarkup = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Hostile Chapter</title>
  </head>
  <body>
    <!-- leading comment -->
    <?xml-stylesheet type="text/css" href="ignored.css"?>
    <script>alert("xss")</script>
    <noscript><p>No script fallback</p></noscript>
    <iframe src="https://attacker.example/embed"></iframe>
    <p><![CDATA[Before ]]>target lantern<![CDATA[ after]]></p>
    <!-- middle comment -->
    <p>Second target lantern paragraph.</p>
  </body>
</html>`;

    const epub = buildTestEpubArchive([
      ['mimetype', 'application/epub+zip'],
      [
        'META-INF/container.xml',
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
      ],
      ['OEBPS/text/ch1.xhtml', rawChapterMarkup],
      [
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:cfi-parity</dc:identifier>
    <dc:title>CFI Parity</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`,
      ],
    ]);

    const session = new ReaderSession(epub);
    try {
      const book = (
        session as unknown as {
          book: {
            ready: Promise<unknown>;
            load: (url: string) => Promise<Document>;
            spine: {
              spineItems: Array<{
                cfiFromRange: (range: Range) => string;
                document?: Document;
                load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
              }>;
            };
          };
        }
      ).book;
      await book.ready;

      const offscreenResults = await session.search('target lantern');
      expect(offscreenResults).toHaveLength(2);

      // Compare against fully sanitized rendered DOM
      const sanitizedDoc = parseXhtml(rawChapterMarkup);
      await sanitizeEpubDocument(sanitizedDoc);
      const section = book.spine.spineItems[0]!;
      const sanitizedMatches = searchSectionMatches(
        sanitizedDoc,
        'target lantern',
        (range) => section.cfiFromRange(range),
        { includeSegments: true },
      ).matches;

      expect(offscreenResults.map((r) => r.cfi)).toEqual(sanitizedMatches.map((m) => m.cfi));
      for (const result of offscreenResults) {
        expect(new EpubCFI(result.cfi).toRange(sanitizedDoc)?.toString()).toBe('target lantern');
      }
    } finally {
      session.destroy();
    }
  });

  it('pipelines offscreen chapter loads with bounded concurrency <= 4, strict spine order, deterministic limit/nextCursor, and AbortSignal cancellation', async () => {
    const chapterCount = 10;
    const docs = new Map<string, string>();
    const sections = Array.from({ length: chapterCount }, (_, index) => {
      const url = `/OEBPS/text/ch-${index}.xhtml`;
      docs.set(
        url,
        `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Ch${index} lantern 1</p><p>Ch${index} lantern 2</p></body></html>`,
      );
      return {
        href: `text/ch-${index}.xhtml`,
        url,
        index,
        document: undefined as Document | undefined,
        contents: undefined as Element | undefined,
        load: vi.fn(),
        cfiFromRange: (range: Range) =>
          new EpubCFI(range, `/6/${(index + 1) * 2}[s${index}]`).toString(),
        unload: vi.fn(),
      };
    });

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      let inFlight = 0;
      let maxInFlight = 0;
      const fetchedUrls: string[] = [];

      internalBook.load = vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Resolve odd chapters faster than even chapters to verify strict spine-order commits
        const match = /ch-(\d+)/.exec(url);
        const idx = match ? Number(match[1]) : 0;
        await new Promise((resolve) => setTimeout(resolve, idx % 2 === 0 ? 12 : 2));
        inFlight -= 1;
        return parseXhtml(docs.get(url)!);
      });
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (section: unknown) => void) => {
          for (const sec of sections) visit(sec);
        },
        destroy: vi.fn(),
      };

      // 1. Full scan preserves strict spine order and bounds concurrency to <= 4
      const all = await session.streamSearch('lantern', { limit: 100 });
      expect(all.results).toHaveLength(20);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(all.results.map((r) => r.excerpt)).toEqual(
        Array.from({ length: chapterCount }, (_, i) => [
          `Ch${i} lantern 1`,
          `Ch${i} lantern 2`,
        ]).flat(),
      );

      // 2. Limit stops scheduling new fetches early and returns deterministic nextCursor
      fetchedUrls.length = 0;
      const capped = await session.streamSearch('lantern', { limit: 5 });
      expect(capped.results).toHaveLength(5);
      expect(capped.truncated).toBe(true);
      expect(capped.nextCursor).not.toBeNull();
      expect(capped.nextCursor?.sectionIndex).toBe(2);
      expect(fetchedUrls.length).toBeLessThan(chapterCount);

      const resumed = await session.streamSearch('lantern', {
        limit: 100,
        cursor: capped.nextCursor,
      });
      expect(resumed.results).toHaveLength(15);
      expect(resumed.truncated).toBe(false);
      expect(resumed.nextCursor).toBeNull();
      expect([...capped.results, ...resumed.results].map((r) => r.cfi)).toEqual(
        all.results.map((r) => r.cfi),
      );

      // 3. AbortSignal cancels pending fetches cleanly
      fetchedUrls.length = 0;
      const abortController = new AbortController();
      const gates: Array<() => void> = [];
      internalBook.load = vi.fn(
        (url: string) =>
          new Promise<Document>((resolve) => {
            fetchedUrls.push(url);
            gates.push(() => resolve(parseXhtml(docs.get(url)!)));
          }),
      );
      const pending = session.streamSearch('lantern', {
        limit: 100,
        signal: abortController.signal,
      });
      await vi.waitFor(() => {
        expect(fetchedUrls).toHaveLength(4);
      });
      abortController.abort();
      for (const release of gates) release();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchedUrls).toHaveLength(4);
    } finally {
      session.destroy();
    }
  });

  it('emits incremental addedResults without cloning cumulative results and skips redundant empty-chapter snapshots', async () => {
    const chapterMarkup = [
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>First lantern</p></body></html>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Empty chapter one</p></body></html>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Empty chapter two</p></body></html>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Empty chapter three</p></body></html>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Final lantern</p></body></html>',
    ];
    const sections = chapterMarkup.map((_, index) => ({
      href: `text/ch-${index}.xhtml`,
      url: `/OEBPS/text/ch-${index}.xhtml`,
      index,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      load: vi.fn(),
      cfiFromRange: (range: Range) =>
        new EpubCFI(range, `/6/${(index + 1) * 2}[s${index}]`).toString(),
      unload: vi.fn(),
    }));

    const session = new ReaderSession('');
    try {
      const internalBook = (session as unknown as { book: Record<string, unknown> }).book;
      internalBook.load = vi.fn(async (url: string) => {
        const idx = Number(/ch-(\d+)/.exec(url)![1]);
        return parseXhtml(chapterMarkup[idx]!);
      });
      const existingSpineHooks = (internalBook.spine as { hooks?: unknown } | undefined)?.hooks;
      internalBook.spine = {
        hooks: existingSpineHooks,
        each: (visit: (section: unknown) => void) => {
          for (const sec of sections) visit(sec);
        },
        destroy: vi.fn(),
      };

      const progressEvents: ReaderSearchProgress[] = [];
      const finalProgress = await session.streamSearch('lantern', {
        limit: 100,
        onProgress: (progress) => {
          progressEvents.push(progress);
        },
      });

      expect(finalProgress.results).toHaveLength(2);
      // Only chapters with matches emitted (empty chapters 1, 2, 3 did not emit redundant snapshots)
      expect(progressEvents).toHaveLength(2);
      expect(progressEvents[0]!.addedResults?.map((r) => r.excerpt)).toEqual(['First lantern']);
      expect(progressEvents[1]!.addedResults?.map((r) => r.excerpt)).toEqual(['Final lantern']);
      // Cumulative results array is shared by reference rather than cloned per chapter tick
      expect(progressEvents[0]!.results).toBe(finalProgress.results);
      expect(progressEvents[1]!.results).toBe(finalProgress.results);
    } finally {
      session.destroy();
    }
  });

  it('keeps createChapterSearchMatchIndex and searchSectionMatches in parity for counts, Unicode offsets, aborts, and cursors', () => {
    const doc = parseXhtml(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <p>🧭 First o\uFB03ce match and <em>off</em><span>ice</span> second match.</p>
        <p>İİİ İstanbul o\uFB03ce third match with soft\u00ADhyphen o\uFB03ce fourth match.</p>
      </body></html>`,
    );
    const build = cfiBuilder('/6/2[parity]');

    // 1. Match count, CFI, excerpt, and highlighted segment parity across Unicode ligatures and case expansion
    const fullBatch = searchSectionMatches(doc, 'office', build, { includeSegments: true });
    const chapterIndex = createChapterSearchMatchIndex(doc, 'office', build);

    expect(chapterIndex.getMatchCount()).toBe(fullBatch.matches.length);
    expect(fullBatch.matches).toHaveLength(4);

    const indexedMatches = Array.from({ length: chapterIndex.getMatchCount() }, (_, idx) => {
      const selection = chapterIndex.materializeMatchAt(idx);
      expect(selection).not.toBeNull();
      return selection!.match;
    });
    expect(indexedMatches).toEqual(fullBatch.matches);

    // 2. Partial multi-letter NFKC ligature clamping parity
    for (const partialQuery of ['off', 'ffi', 'ice']) {
      const batch = searchSectionMatches(doc, partialQuery, build, { includeSegments: true });
      const idx = createChapterSearchMatchIndex(doc, partialQuery, build);
      expect(idx.getMatchCount(), partialQuery).toBe(batch.matches.length);
      for (let i = 0; i < batch.matches.length; i += 1) {
        const materialized = idx.materializeMatchAt(i);
        expect(materialized?.match, `${partialQuery}[${i}]`).toEqual(batch.matches[i]);
        const range = new EpubCFI(materialized!.match.cfi).toRange(doc);
        expect(range, `${partialQuery}[${i}]`).not.toBeNull();
        expect(range!.toString().length, `${partialQuery}[${i}]`).toBeGreaterThan(0);
      }
    }

    // 3. Cursor batch resumption covers the exact same matches as createChapterSearchMatchIndex
    const paginated: typeof fullBatch.matches = [];
    let cursor = null;
    for (let page = 0; page < 4; page += 1) {
      const batch = searchSectionMatches(doc, 'office', build, {
        limit: 2,
        includeSegments: true,
        cursor,
      });
      paginated.push(...batch.matches);
      if (!batch.hasMore) {
        expect(batch.nextCursor).toBeNull();
        break;
      }
      expect(batch.nextCursor).not.toBeNull();
      cursor = batch.nextCursor;
    }
    expect(paginated).toEqual(indexedMatches);

    // 4. Pre-aborted AbortSignal throws AbortError identically in both paths
    const preAborted = new AbortController();
    preAborted.abort();
    expect(() => createChapterSearchMatchIndex(doc, 'office', build, preAborted.signal)).toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );
    expect(() => searchSectionMatches(doc, 'office', build, { signal: preAborted.signal })).toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );

    // 5. Mid-materialization abort in createChapterSearchMatchIndex and mid-scan abort in searchSectionMatches
    const stepAbort = new AbortController();
    const abortingCfi = vi.fn((range: Range) => {
      stepAbort.abort();
      return build(range);
    });
    const abortableIndex = createChapterSearchMatchIndex(doc, 'office', abortingCfi);
    expect(() => abortableIndex.materializeMatchAt(0, 'next', stepAbort.signal)).toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );
    expect(abortingCfi).toHaveBeenCalledTimes(1);

    const scanAbort = new AbortController();
    const abortingScanCfi = vi.fn((range: Range) => {
      scanAbort.abort();
      return build(range);
    });
    expect(() =>
      searchSectionMatches(doc, 'office', abortingScanCfi, { signal: scanAbort.signal }),
    ).toThrow(expect.objectContaining({ name: 'AbortError' }));
    expect(abortingScanCfi).toHaveBeenCalledTimes(1);
  });
});
