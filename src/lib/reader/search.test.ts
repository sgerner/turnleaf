// @vitest-environment jsdom

import { EpubCFI } from 'epubjs';
import { describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';
import {
  MAX_READER_SEARCH_RESULTS,
  buildBlockExcerptSegments,
  clipReaderSearchExcerpt,
  compareSearchCfis,
  normalizeReaderSearchQuery,
  searchSectionDocument,
  searchSectionMatches,
  selectChapterStepMatch,
  sortChapterSearchMatches,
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
});

describe('ReaderSession search, stale-CFI validation, and jump focus', () => {
  it('searches chapters via searchSectionDocument, returns false on stale CFIs, and focuses jump targets without live Selection', async () => {
    const frame = document.createElement('iframe');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    container.append(frame);
    viewport.append(container);
    document.body.append(viewport);

    try {
      const frameDoc = frame.contentDocument!;
      frameDoc.open();
      frameDoc.write(`<!doctype html><html><body>
        <p id="p1">Opening paragraph one.</p>
        <p id="p2">Paragraph two.</p>
        <p id="p3">Paragraph three.</p>
        <p id="p4">Paragraph four.</p>
        <p id="p5">Paragraph five.</p>
        <p id="p6">Trailing paragraph six with <em>silver</em> compass target.</p>
      </body></html>`);
      frameDoc.close();

      const cfiFromRange = (range: Range) =>
        new EpubCFI(range, '/6/2[ch1]', 'turnleaf-dom-mark').toString();
      const contents = {
        document: frameDoc,
        window: frame.contentWindow!,
        sectionIndex: 0,
        cfiFromRange,
        range: (cfi: string, ignoreClass?: string) =>
          new EpubCFI(cfi).toRange(frameDoc, ignoreClass),
      };

      const sectionUnload = vi.fn();
      const section = {
        href: 'ch1.xhtml',
        index: 0,
        contents: undefined as Element | undefined,
        document: undefined as Document | undefined,
        load: vi.fn(async () => {
          section.document = frameDoc;
          section.contents = frameDoc.documentElement;
          return section.contents;
        }),
        unload: vi.fn(() => {
          sectionUnload();
          section.document = undefined;
          section.contents = undefined;
        }),
        cfiFromRange,
        search: vi.fn(() => []),
      };

      const displaySpy = vi.fn(async () => {});
      const rendition = {
        hooks: { content: { register: vi.fn() } },
        on: vi.fn(),
        off: vi.fn(),
        started: Promise.resolve(),
        themes: { register: vi.fn(), select: vi.fn() },
        display: displaySpy,
        getContents: vi.fn(() => [contents]),
        resize: vi.fn(),
        destroy: vi.fn(),
      };

      const session = new ReaderSession('book.epub');
      const existingSpineHooks = (session as unknown as { book: { spine?: { hooks?: unknown } } })
        .book.spine?.hooks;
      (session as unknown as { book: unknown }).book = {
        renderTo: vi.fn(() => rendition),
        load: vi.fn(async () => frameDoc),
        destroy: vi.fn(),
        spine: {
          hooks: existingSpineHooks,
          each: (visit: (item: typeof section) => void) => visit(section),
        },
        navigation: { toc: [] },
      };

      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      const prepareContents = rendition.hooks.content.register.mock.calls[0]?.[0];
      await prepareContents(contents);

      const results = await session.search('silver compass');
      expect(section.search).not.toHaveBeenCalled();
      expect(sectionUnload).toHaveBeenCalledOnce();
      expect(results).toHaveLength(1);
      expect(results[0]?.excerpt).toContain('Trailing paragraph six with silver compass target.');

      displaySpy.mockClear();

      // Stale CFIs (missing spine section, invalid odd spine step, missing paragraph, out-of-bounds offset, malformed) return false without navigating.
      await expect(session.displayCfi('epubcfi(/6/98!/4/2/1:0)')).resolves.toBe(false);
      await expect(session.displayCfi('epubcfi(/6/99!/4/2/1:0)')).resolves.toBe(false);
      await expect(session.displayCfi('epubcfi(/6/2!/4/99/1:0)')).resolves.toBe(false);
      await expect(session.displayCfi('epubcfi(/6/2!/4/2/1:999)')).resolves.toBe(false);
      await expect(session.displayCfi('invalid-cfi')).resolves.toBe(false);
      expect(displaySpy).not.toHaveBeenCalled();
      expect(frameDoc.querySelector('[data-turnleaf-target]')).toBeNull();

      // Seed a live selection before valid jump to verify displayCfi clears it instead of triggering selection chrome.
      const preRange = frameDoc.createRange();
      preRange.selectNodeContents(frameDoc.getElementById('p1')!);
      frame.contentWindow!.getSelection()?.removeAllRanges();
      frame.contentWindow!.getSelection()?.addRange(preRange);

      const jumped = await session.displayCfi(results[0]!.cfi);
      expect(jumped).toBe(true);
      expect(displaySpy).toHaveBeenCalledExactlyOnceWith(results[0]!.cfi);

      const targetMark = frameDoc.querySelector<HTMLElement>(
        'mark.turnleaf-dom-mark[data-turnleaf-target]',
      );
      expect(targetMark).not.toBeNull();
      expect(targetMark?.getAttribute('tabindex')).toBe('-1');
      expect(targetMark?.textContent).toBe('silver');
      expect(frameDoc.activeElement).toBe(targetMark);
      expect(frame.contentWindow!.getSelection()?.rangeCount ?? 0).toBe(0);

      session.destroy();
    } finally {
      viewport.remove();
    }
  });

  it('preserves newer views and marks when overlapping displayCfi prechecks or searches race with display', async () => {
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const ch1Frame = document.createElement('iframe');
    const ch2Frame = document.createElement('iframe');
    const ch3Frame = document.createElement('iframe');
    const ch4Frame = document.createElement('iframe');
    container.append(ch1Frame, ch2Frame, ch3Frame, ch4Frame);
    viewport.append(container);
    document.body.append(viewport);

    try {
      const writeFrameDoc = (frame: HTMLIFrameElement, bodyHtml: string): Document => {
        const doc = frame.contentDocument!;
        doc.open();
        doc.write(`<!doctype html><html><body>${bodyHtml}</body></html>`);
        doc.close();
        return doc;
      };

      const ch1Doc = writeFrameDoc(ch1Frame, '<p id="c1p1">Chapter one ember intro.</p>');
      const ch2Doc = writeFrameDoc(
        ch2Frame,
        `<p id="c2p1">Chapter two highlighted lead.</p>
         <p id="c2p2">First jump anchor in chapter two.</p>
         <p id="c2p3">Second jump <em>beacon</em> in chapter two.</p>`,
      );
      const ch3Doc = writeFrameDoc(
        ch3Frame,
        `<p id="c3p1">Chapter three highlighted ember note.</p>
         <p id="c3p2">Third chapter jump phrase.</p>`,
      );
      const ch4Doc = writeFrameDoc(ch4Frame, '<p id="c4p1">Chapter four trailing ember.</p>');

      const makeContents = (frame: HTMLIFrameElement, doc: Document, index: number) => {
        const base = `/6/${(index + 1) * 2}[ch${index + 1}]`;
        const cfiFromRange = (range: Range) =>
          new EpubCFI(range, base, 'turnleaf-dom-mark').toString();
        return {
          document: doc,
          window: frame.contentWindow!,
          sectionIndex: index,
          cfiFromRange,
          range: (cfi: string, ignoreClass?: string) => new EpubCFI(cfi).toRange(doc, ignoreClass),
        };
      };

      const ch1Contents = makeContents(ch1Frame, ch1Doc, 0);
      const ch2Contents = makeContents(ch2Frame, ch2Doc, 1);
      const ch3Contents = makeContents(ch3Frame, ch3Doc, 2);
      const ch4Contents = makeContents(ch4Frame, ch4Doc, 3);

      const makeSection = (
        href: string,
        index: number,
        doc: Document,
        cfiFromRange: (range: Range) => string,
        initiallyLoaded = false,
      ) => {
        const section = {
          href,
          index,
          contents: initiallyLoaded ? (doc.documentElement as Element | undefined) : undefined,
          document: initiallyLoaded ? (doc as Document | undefined) : undefined,
          load: vi.fn(async () => {
            section.document = doc;
            section.contents = doc.documentElement;
            return doc.documentElement;
          }),
          unload: vi.fn(() => {
            section.document = undefined;
            section.contents = undefined;
          }),
          cfiFromRange,
        };
        return section;
      };

      const ch1Section = makeSection('ch1.xhtml', 0, ch1Doc, ch1Contents.cfiFromRange, true);
      const ch2Section = makeSection('ch2.xhtml', 1, ch2Doc, ch2Contents.cfiFromRange);
      const ch3Section = makeSection('ch3.xhtml', 2, ch3Doc, ch3Contents.cfiFromRange);
      const ch4Section = makeSection('ch4.xhtml', 3, ch4Doc, ch4Contents.cfiFromRange);
      const allSections = [ch1Section, ch2Section, ch3Section, ch4Section];

      const rangeForElement = (doc: Document, id: string): Range => {
        const element = doc.getElementById(id)!;
        const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const firstText = walker.nextNode()!;
        let lastText = firstText;
        for (let next = walker.nextNode(); next; next = walker.nextNode()) {
          lastText = next;
        }
        const range = doc.createRange();
        range.setStart(firstText, 0);
        range.setEnd(lastText, lastText.textContent?.length ?? 0);
        return range;
      };

      const ch2HighlightCfi = ch2Contents.cfiFromRange(rangeForElement(ch2Doc, 'c2p1'));
      const ch2FirstJumpCfi = ch2Contents.cfiFromRange(rangeForElement(ch2Doc, 'c2p2'));
      const ch2SecondJumpCfi = ch2Contents.cfiFromRange(rangeForElement(ch2Doc, 'c2p3'));
      const ch3HighlightCfi = ch3Contents.cfiFromRange(rangeForElement(ch3Doc, 'c3p1'));
      const ch3JumpCfi = ch3Contents.cfiFromRange(rangeForElement(ch3Doc, 'c3p2'));

      let activeContents = [ch1Contents];
      let prepareContents!: (contents: typeof ch1Contents) => Promise<void>;
      let unloadedHook:
        | ((view: { contents?: typeof ch1Contents; section?: typeof ch1Section }) => void)
        | undefined;
      const listeners = new Map<string, (...args: unknown[]) => void>();

      const emitRelocated = (section: typeof ch1Section, cfi: string) => {
        listeners.get('relocated')?.({
          start: {
            cfi,
            href: section.href,
            index: section.index,
            percentage: section.index / allSections.length,
            displayed: { page: 1, total: 2 },
          },
        });
      };

      const mountSectionView = async (
        section: typeof ch1Section,
        contents: typeof ch1Contents,
        cfi: string,
      ) => {
        section.document = contents.document;
        section.contents = contents.document.documentElement;
        activeContents = [contents];
        await prepareContents(contents);
        listeners.get('rendered')?.(section);
        emitRelocated(section, cfi);
      };

      const displaySpy = vi.fn(async (target?: string) => {
        if (!target || target === 'ch1.xhtml') {
          await mountSectionView(ch1Section, ch1Contents, 'epubcfi(/6/2[ch1]!/4/2/1:0)');
          return;
        }
        if (target === 'ch2.xhtml' || target.includes('/6/4')) {
          await mountSectionView(
            ch2Section,
            ch2Contents,
            target.startsWith('epubcfi(') ? target : ch2HighlightCfi,
          );
          return;
        }
        if (target === 'ch3.xhtml' || target.includes('/6/6')) {
          await mountSectionView(
            ch3Section,
            ch3Contents,
            target.startsWith('epubcfi(') ? target : ch3HighlightCfi,
          );
        }
      });

      const rendition = {
        hooks: {
          content: {
            register: vi.fn((cb: typeof prepareContents) => {
              prepareContents = cb;
            }),
          },
          unloaded: {
            register: vi.fn((cb: NonNullable<typeof unloadedHook>) => {
              unloadedHook = cb;
            }),
          },
        },
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          listeners.set(event, cb);
        }),
        off: vi.fn((event: string) => {
          listeners.delete(event);
        }),
        started: Promise.resolve(),
        themes: { register: vi.fn(), select: vi.fn() },
        display: displaySpy,
        next: vi.fn(async () => {
          await mountSectionView(ch3Section, ch3Contents, ch3HighlightCfi);
        }),
        getContents: vi.fn(() => activeContents),
        resize: vi.fn(),
        destroy: vi.fn(),
      };

      const onLocation = vi.fn();
      const session = new ReaderSession('book.epub');
      const existingSpineHooks = (session as unknown as { book: { spine?: { hooks?: unknown } } })
        .book.spine?.hooks;
      (session as unknown as { book: unknown }).book = {
        renderTo: vi.fn(() => rendition),
        load: vi.fn(async () => ch1Doc),
        destroy: vi.fn(),
        spine: {
          hooks: existingSpineHooks,
          sections: allSections,
          each: (visit: (item: typeof ch1Section) => void) => {
            for (const item of allSections) visit(item);
          },
        },
        navigation: { toc: [] },
      };

      await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      session.updateHighlights([
        { id: 'hl-ch2', cfi: ch2HighlightCfi, excerpt: 'Chapter two highlighted lead.' },
        { id: 'hl-ch3', cfi: ch3HighlightCfi, excerpt: 'Chapter three highlighted ember note.' },
      ]);
      displaySpy.mockClear();
      onLocation.mockClear();

      // 1. Stale displayCfi precheck awaits an initially unloaded section while display() acquires it.
      let resolveCh2PrecheckLoad!: (el: HTMLElement) => void;
      ch2Section.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveCh2PrecheckLoad = resolve;
          }),
      );

      const staleJump = session.displayCfi(ch2FirstJumpCfi);
      expect(ch2Section.load).toHaveBeenCalledOnce();

      await session.display('ch2.xhtml');
      expect(ch2Doc.querySelector('mark.turnleaf-dom-mark')?.textContent).toBe(
        'Chapter two highlighted lead.',
      );
      expect(ch2Doc.querySelector('[data-turnleaf-target]')).toBeNull();

      resolveCh2PrecheckLoad(ch2Doc.documentElement);
      await expect(staleJump).resolves.toBe(false);
      expect(ch2Section.unload).not.toHaveBeenCalled();
      expect(displaySpy).toHaveBeenCalledExactlyOnceWith('ch2.xhtml');
      expect(ch2Doc.querySelector('mark.turnleaf-dom-mark')?.textContent).toBe(
        'Chapter two highlighted lead.',
      );
      expect(ch2Doc.querySelector('[data-turnleaf-target]')).toBeNull();

      // 2. Two overlapping displayCfi jumps on the same initially unloaded section share load and keep only the newer jump.
      unloadedHook?.({ contents: ch2Contents, section: ch2Section });
      ch2Section.unload();
      ch2Section.unload.mockClear();
      ch2Section.load.mockClear();
      activeContents = [ch1Contents];
      displaySpy.mockClear();

      let resolveSharedCh2Load!: (el: HTMLElement) => void;
      ch2Section.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveSharedCh2Load = resolve;
          }),
      );

      const firstOverlapJump = session.displayCfi(ch2FirstJumpCfi);
      const secondOverlapJump = session.displayCfi(ch2SecondJumpCfi, false);
      expect(ch2Section.load).toHaveBeenCalledOnce();

      ch2Section.document = ch2Doc;
      ch2Section.contents = ch2Doc.documentElement;
      resolveSharedCh2Load(ch2Doc.documentElement);

      const targetTextIn = (doc: Document): string =>
        Array.from(doc.querySelectorAll('mark.turnleaf-dom-mark[data-turnleaf-target]'))
          .map((el) => el.textContent ?? '')
          .join('');

      await expect(firstOverlapJump).resolves.toBe(false);
      await expect(secondOverlapJump).resolves.toBe(true);
      expect(ch2Section.unload).not.toHaveBeenCalled();
      expect(displaySpy).toHaveBeenCalledExactlyOnceWith(ch2SecondJumpCfi);
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
      expect(targetTextIn(ch2Doc)).toBe('Second jump ');
      expect(
        ch2Doc.querySelector('mark.turnleaf-dom-mark:not([data-turnleaf-target])')?.textContent,
      ).toBe('Chapter two highlighted lead.');

      // 3. Cross-section stale precheck unloads its unacquired section without disturbing the newer view or its marks.
      let resolveCh3PrecheckLoad!: (el: HTMLElement) => void;
      ch3Section.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveCh3PrecheckLoad = resolve;
          }),
      );

      const staleCh3Jump = session.displayCfi(ch3JumpCfi);
      expect(ch3Section.load).toHaveBeenCalledOnce();
      await expect(session.displayCfi(ch2SecondJumpCfi)).resolves.toBe(true);

      ch3Section.document = ch3Doc;
      ch3Section.contents = ch3Doc.documentElement;
      resolveCh3PrecheckLoad(ch3Doc.documentElement);

      await expect(staleCh3Jump).resolves.toBe(false);
      expect(ch3Section.unload).toHaveBeenCalledOnce();
      expect(ch2Section.unload).not.toHaveBeenCalled();
      expect(targetTextIn(ch2Doc)).toBe('Second jump ');

      // 3b. An older displayCfi whose rendition.display finishes after a newer jump resolves false without overwriting marks.
      let resolveSlowFirstDisplay!: () => void;
      displaySpy.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSlowFirstDisplay = resolve;
          }),
      );
      const slowOlderJump = session.displayCfi(ch2FirstJumpCfi);
      const newerWinningJump = session.displayCfi(ch2SecondJumpCfi);
      await expect(newerWinningJump).resolves.toBe(true);
      resolveSlowFirstDisplay();
      await expect(slowOlderJump).resolves.toBe(false);
      expect(targetTextIn(ch2Doc)).toBe('Second jump ');

      // 4. In-flight search (both completed and aborted) does not unload a section acquired by display, while still unloading unacquired sections.
      ch3Section.unload.mockClear();
      ch3Section.load.mockClear();
      ch4Section.unload.mockClear();
      onLocation.mockClear();

      let resolveSearchCh3Load!: (el: HTMLElement) => void;
      ch3Section.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveSearchCh3Load = resolve;
          }),
      );

      const runningSearch = session.search('ember');
      await vi.waitFor(() => {
        expect(ch3Section.load).toHaveBeenCalledOnce();
      });

      await session.display('ch3.xhtml', false);
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
      expect(ch3Doc.querySelector('mark.turnleaf-dom-mark')?.textContent).toBe(
        'Chapter three highlighted ember note.',
      );

      resolveSearchCh3Load(ch3Doc.documentElement);
      const searchHits = await runningSearch;
      expect(searchHits.map((hit) => hit.href)).toEqual(['ch1.xhtml', 'ch3.xhtml', 'ch4.xhtml']);
      expect(ch3Section.unload).not.toHaveBeenCalled();
      expect(ch4Section.unload).toHaveBeenCalledOnce();
      expect(ch3Doc.querySelector('mark.turnleaf-dom-mark')?.textContent).toBe(
        'Chapter three highlighted ember note.',
      );

      // Once ch3 view is unloaded, a subsequent transient search unloads ch3 cleanly again.
      unloadedHook?.({ contents: ch3Contents, section: ch3Section });
      ch3Section.unload();
      ch3Section.unload.mockClear();
      activeContents = [ch1Contents];

      let resolveAbortedCh3Load!: (el: HTMLElement) => void;
      ch3Section.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveAbortedCh3Load = resolve;
          }),
      );
      const abortController = new AbortController();
      const abortedSearch = session.search('ember', abortController.signal);
      await vi.waitFor(() => {
        expect(ch3Section.load).toHaveBeenCalledTimes(2);
      });
      abortController.abort();
      ch3Section.document = ch3Doc;
      ch3Section.contents = ch3Doc.documentElement;
      resolveAbortedCh3Load(ch3Doc.documentElement);

      await expect(abortedSearch).rejects.toMatchObject({ name: 'AbortError' });
      expect(ch3Section.unload).toHaveBeenCalledOnce();

      // 5. Target-less next() page turn acquiring an unloaded section prevents stale precheck from unloading it.
      ch3Section.unload.mockClear();
      ch3Section.load.mockClear();
      let resolveNextRaceCh3Load!: (el: HTMLElement) => void;
      ch3Section.load.mockImplementationOnce(
        () =>
          new Promise<HTMLElement>((resolve) => {
            resolveNextRaceCh3Load = resolve;
          }),
      );
      const staleCh3JumpBeforeNext = session.displayCfi(ch3JumpCfi);
      expect(ch3Section.load).toHaveBeenCalledOnce();

      await session.next();
      expect(ch3Doc.querySelector('mark.turnleaf-dom-mark')?.textContent).toBe(
        'Chapter three highlighted ember note.',
      );

      resolveNextRaceCh3Load(ch3Doc.documentElement);
      await expect(staleCh3JumpBeforeNext).resolves.toBe(false);
      expect(ch3Section.unload).not.toHaveBeenCalled();
      expect(ch3Doc.querySelector('mark.turnleaf-dom-mark')?.textContent).toBe(
        'Chapter three highlighted ember note.',
      );
      expect(ch3Doc.querySelector('[data-turnleaf-target]')).toBeNull();

      // 6. If rendition.display rejects without mounting a view, the transiently prechecked section is still unloaded.
      ch4Section.unload.mockClear();
      const ch4JumpCfi = ch4Contents.cfiFromRange(rangeForElement(ch4Doc, 'c4p1'));
      displaySpy.mockRejectedValueOnce(new Error('Display aborted'));
      await expect(session.displayCfi(ch4JumpCfi)).resolves.toBe(false);
      expect(ch4Section.unload).toHaveBeenCalledOnce();

      // 7. If a prechecked displayCfi is superseded while rendition.display is pending before mounting its section, the unmounted section still unloads cleanly.
      ch4Section.unload.mockClear();
      displaySpy.mockClear();
      let resolveSupersededCh4Display!: () => void;
      displaySpy.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSupersededCh4Display = resolve;
          }),
      );
      const supersededUnmountedCh4Jump = session.displayCfi(ch4JumpCfi);
      await vi.waitFor(() => {
        expect(displaySpy).toHaveBeenLastCalledWith(ch4JumpCfi);
      });
      await session.display('ch2.xhtml');
      resolveSupersededCh4Display();
      await expect(supersededUnmountedCh4Jump).resolves.toBe(false);
      expect(ch4Section.unload).toHaveBeenCalledOnce();
      expect(ch2Section.unload).not.toHaveBeenCalled();

      session.destroy();
    } finally {
      viewport.remove();
    }
  });

  it('guards epub.js Section.load/cfiFromRange/unload races so stale prechecks and searches keep live views, marks, canonical CFIs, and link return state', async () => {
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const ch1Frame = document.createElement('iframe');
    const ch2Frame = document.createElement('iframe');
    const ch3Frame = document.createElement('iframe');
    container.append(ch1Frame, ch2Frame, ch3Frame);
    viewport.append(container);
    document.body.append(viewport);

    try {
      const writeFrameDoc = (frame: HTMLIFrameElement, bodyHtml: string): Document => {
        const doc = frame.contentDocument!;
        doc.open();
        doc.write(`<!doctype html><html><body>${bodyHtml}</body></html>`);
        doc.close();
        return doc;
      };

      const ch1Doc = writeFrameDoc(
        ch1Frame,
        '<p id="l1">Chapter one <a id="to-ch2" href="ch2.xhtml">go to chapter two</a>.</p>',
      );
      const ch2Doc = writeFrameDoc(
        ch2Frame,
        `<p id="l2">Signal lantern highlight with note.</p>
         <p id="l2b">Target harbor phrase.</p>`,
      );
      const ch3Doc = writeFrameDoc(ch3Frame, '<p id="l3">Unmounted third chapter lantern.</p>');

      const makeContents = (frame: HTMLIFrameElement, doc: Document, index: number) => {
        const base = `/6/${(index + 1) * 2}[ch${index + 1}]`;
        return {
          document: doc,
          window: frame.contentWindow!,
          sectionIndex: index,
          cfiFromRange: (range: Range, ignoreClass?: string) =>
            new EpubCFI(range, base, ignoreClass).toString(),
          range: (cfi: string, ignoreClass?: string) => new EpubCFI(cfi).toRange(doc, ignoreClass),
        };
      };

      const ch1Contents = makeContents(ch1Frame, ch1Doc, 0);
      const ch2Contents = makeContents(ch2Frame, ch2Doc, 1);
      const ch3Contents = makeContents(ch3Frame, ch3Doc, 2);

      let activeContents = [ch1Contents];
      let prepareContents!: (contents: typeof ch1Contents) => Promise<void>;
      const listeners = new Map<string, (...args: unknown[]) => void>();

      // Real epub.js Section semantics:
      // - load(req) calls req(url) whenever !section.contents and assigns section.document/contents on resolve
      // - cfiFromRange(range) ignores any 2nd ignoreClass parameter (new EpubCFI(range, cfiBase))
      // - unload() clears section.document/contents AND tears down any view backed by that section
      const makeRealStyleSection = (
        href: string,
        index: number,
        contentsObj: typeof ch1Contents,
        initiallyLoaded = false,
      ) => {
        const cfiBase = `/6/${(index + 1) * 2}[ch${index + 1}]`;
        const section = {
          href,
          url: href,
          index,
          cfiBase,
          contents: initiallyLoaded
            ? (contentsObj.document.documentElement as Element | undefined)
            : undefined,
          document: initiallyLoaded ? (contentsObj.document as Document | undefined) : undefined,
          load: vi.fn(async (req: (url: string) => Promise<Document>) => {
            if (section.contents) return section.contents;
            const xml = await req(section.url);
            section.document = xml;
            section.contents = xml.documentElement;
            return section.contents;
          }),
          unload: vi.fn(() => {
            section.document = undefined;
            section.contents = undefined;
            if (activeContents.includes(contentsObj)) {
              contentsObj.document.body.innerHTML = '';
              activeContents = activeContents.filter((entry) => entry !== contentsObj);
            }
          }),
          cfiFromRange: vi.fn((range: Range) => new EpubCFI(range, cfiBase).toString()),
        };
        return section;
      };

      const ch1Section = makeRealStyleSection('ch1.xhtml', 0, ch1Contents, true);
      const ch2Section = makeRealStyleSection('ch2.xhtml', 1, ch2Contents, false);
      const ch3Section = makeRealStyleSection('ch3.xhtml', 2, ch3Contents, false);
      const allSections = [ch1Section, ch2Section, ch3Section];

      const rangeForId = (doc: Document, id: string): Range => {
        const el = doc.getElementById(id)!;
        const text = el.firstChild!;
        const range = doc.createRange();
        range.setStart(text, 0);
        range.setEnd(text, text.textContent?.length ?? 0);
        return range;
      };

      const ch2HighlightCfi = ch2Contents.cfiFromRange(
        rangeForId(ch2Doc, 'l2'),
        'turnleaf-dom-mark',
      );
      const ch2TargetCfi = ch2Contents.cfiFromRange(rangeForId(ch2Doc, 'l2b'), 'turnleaf-dom-mark');

      let deferredCh2Load: ((doc: Document) => void) | null = null;
      const bookLoad = vi.fn(async (url: string): Promise<Document> => {
        if (url === 'ch2.xhtml' && deferredCh2Load) {
          const consume = deferredCh2Load;
          deferredCh2Load = null;
          return await new Promise<Document>((resolve) => {
            // Hand back resolver via closure
            consume(null as unknown as Document);
            resolvePendingCh2BookLoad = resolve;
          });
        }
        if (url === 'ch2.xhtml') return ch2Doc;
        if (url === 'ch3.xhtml') return ch3Doc;
        return ch1Doc;
      });
      let resolvePendingCh2BookLoad!: (doc: Document) => void;

      const emitRelocated = (section: typeof ch1Section, cfi: string) => {
        listeners.get('relocated')?.({
          start: {
            cfi,
            href: section.href,
            index: section.index,
            percentage: section.index / allSections.length,
            displayed: { page: 1, total: 1 },
          },
        });
      };

      const rendition = {
        hooks: {
          content: {
            register: vi.fn((cb: typeof prepareContents) => {
              prepareContents = cb;
            }),
          },
        },
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          listeners.set(event, cb);
        }),
        off: vi.fn((event: string) => {
          listeners.delete(event);
        }),
        started: Promise.resolve(),
        themes: { register: vi.fn(), select: vi.fn() },
        display: vi.fn(async (target?: string) => {
          if (!target || target === 'ch1.xhtml') {
            await ch1Section.load((u) => bookLoad(u));
            activeContents = [ch1Contents];
            await prepareContents(ch1Contents);
            emitRelocated(ch1Section, 'epubcfi(/6/2[ch1]!/4/2[l1]/1:0)');
            return;
          }
          if (target === 'ch2.xhtml' || target.includes('/6/4')) {
            await ch2Section.load((u) => bookLoad(u));
            activeContents = [ch2Contents];
            await prepareContents(ch2Contents);
            emitRelocated(ch2Section, target.startsWith('epubcfi(') ? target : ch2HighlightCfi);
          }
        }),
        getContents: vi.fn(() => activeContents),
        resize: vi.fn(),
        destroy: vi.fn(),
      };

      const onLocation = vi.fn();
      const session = new ReaderSession('book.epub');
      const existingSpineHooks = (session as unknown as { book: { spine?: { hooks?: unknown } } })
        .book.spine?.hooks;
      (session as unknown as { book: unknown }).book = {
        renderTo: vi.fn(() => rendition),
        load: bookLoad,
        destroy: vi.fn(),
        spine: {
          hooks: existingSpineHooks,
          sections: allSections,
          each: (visit: (item: typeof ch1Section) => void) => {
            for (const item of allSections) visit(item);
          },
        },
        navigation: { toc: [] },
      };

      await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      session.updateHighlights([
        {
          id: 'hl-note-2',
          cfi: ch2HighlightCfi,
          excerpt: 'Signal lantern highlight with note.',
          note: 'Keep watch',
        },
      ]);

      // Start a displayCfi precheck whose book.load('ch2.xhtml') stalls while ch2Section.contents is still undefined.
      let enteredSlowBookLoad = false;
      deferredCh2Load = () => {
        enteredSlowBookLoad = true;
      };
      const stalePrecheckJump = session.displayCfi(ch2TargetCfi);
      expect(enteredSlowBookLoad).toBe(true);
      expect(ch2Section.contents).toBeUndefined();

      // Acquire ch2 via internal link click + rendition display while the precheck I/O is still in flight.
      const linkEl = ch1Doc.getElementById('to-ch2')!;
      listeners.get('click')?.(
        { target: linkEl, defaultPrevented: false, clientX: 120 },
        ch1Contents,
      );

      // Now clicking a stale CFI in ch3 while link navigation is pending must not wipe link return target if we first settle the link jump:
      await rendition.display('ch2.xhtml');
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({ href: 'ch2.xhtml' }),
        'link',
        expect.objectContaining({
          cfi: 'epubcfi(/6/2[ch1]!/4/2[l1]/1:0)',
          href: 'ch1.xhtml',
          linkId: 'to-ch2',
          linkHref: 'ch2.xhtml',
        }),
      );

      // Resolve the stalled precheck with a detached stale Document; guardedRequest must keep ch2Doc and not unload ch2.
      const detachedStaleDoc = new DOMParser().parseFromString(
        '<html><body><p id="l2b">Detached copy</p></body></html>',
        'text/html',
      );
      resolvePendingCh2BookLoad(detachedStaleDoc);
      await expect(stalePrecheckJump).resolves.toBe(false);

      expect(ch2Section.unload).not.toHaveBeenCalled();
      expect(ch2Section.document).toBe(ch2Doc);
      expect(activeContents).toEqual([ch2Contents]);
      expect(
        ch2Doc.querySelector('mark.turnleaf-dom-mark[data-has-note="true"]')?.textContent,
      ).toBe('Signal lantern highlight with note.');
      expect(ch2Doc.querySelector('button.turnleaf-note-trigger')).not.toBeNull();

      // Searching across the live marked section produces a canonical mark-free CFI even though Section.cfiFromRange lacks ignoreClass.
      const hits = await session.search('lantern');
      expect(ch2Section.unload).not.toHaveBeenCalled();
      expect(ch3Section.unload).toHaveBeenCalledOnce();
      const ch2Hit = hits.find((hit) => hit.href === 'ch2.xhtml');
      expect(ch2Hit).toBeDefined();

      // Even if the highlight is removed later, the search hit CFI still resolves cleanly against unmarked DOM.
      session.updateHighlights([]);
      expect(ch2Doc.querySelector('.turnleaf-dom-mark')).toBeNull();
      await expect(session.displayCfi(ch2Hit!.cfi)).resolves.toBe(true);
      expect(
        ch2Doc.querySelector('mark.turnleaf-dom-mark[data-turnleaf-target]')?.textContent,
      ).toBe('lantern');

      // Trigger another internal link navigation and verify a rejected cross-chapter stale CFI precheck restores link-return state.
      await session.display('ch1.xhtml');
      onLocation.mockClear();
      listeners.get('click')?.(
        { target: linkEl, defaultPrevented: false, clientX: 120 },
        ch1Contents,
      );
      await expect(session.displayCfi('epubcfi(/6/6[ch3]!/4/99/1:0)')).resolves.toBe(false);
      expect(ch3Section.unload).toHaveBeenCalledTimes(2);
      await rendition.display('ch2.xhtml');
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({ href: 'ch2.xhtml' }),
        'link',
        expect.objectContaining({
          cfi: 'epubcfi(/6/2[ch1]!/4/2[l1]/1:0)',
          href: 'ch1.xhtml',
          linkId: 'to-ch2',
          linkHref: 'ch2.xhtml',
        }),
      );

      session.destroy();
    } finally {
      viewport.remove();
    }
  });
});
