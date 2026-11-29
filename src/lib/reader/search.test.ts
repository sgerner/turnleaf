// @vitest-environment jsdom

import { EpubCFI } from 'epubjs';
import { describe, expect, it, vi } from 'vitest';
import {
  clipReaderSearchExcerpt,
  normalizeReaderSearchQuery,
  searchSectionDocument,
  splitReaderSearchExcerpt,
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
      internalBook.spine = {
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
});
