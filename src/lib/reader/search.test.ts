// @vitest-environment jsdom

import { EpubCFI } from 'epubjs';
import { describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';
import {
  clipReaderSearchExcerpt,
  normalizeReaderSearchQuery,
  searchSectionDocument,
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
      (session as unknown as { book: unknown }).book = {
        renderTo: vi.fn(() => rendition),
        load: vi.fn(async () => frameDoc),
        destroy: vi.fn(),
        spine: {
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
});
