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

describe('reader search helpers', () => {
  it('normalizes whitespace around a query', () => {
    expect(normalizeReaderSearchQuery('  quiet   river\npath  ')).toBe('quiet river path');
  });

  it('keeps short excerpts and clips long excerpts around the middle', () => {
    expect(clipReaderSearchExcerpt('  A short result  ')).toBe('A short result');
    expect(clipReaderSearchExcerpt('abcdefghijklmnopqrstuvwxyz', 10)).toBe('…ijklmnop…');
  });

  it('drains trailing paragraphs, spans inline tags, respects block breaks, and skips UI chrome', () => {
    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <script>harbor lantern</script>
        <style>.note::before { content: "harbor lantern"; }</style>
        <p>First paragraph with a Harbor Lantern on the pier.</p>
        <p>Second paragraph without query.</p>
        <p>Third paragraph without query.</p>
        <p>Fourth paragraph without query.</p>
        <p>Fifth paragraph with <em>harbor</em> <span>lantern</span> across inline tags.</p>
        <p>Sixth paragraph<span class="turnleaf-dom-mark turnleaf-inline-note" role="note" aria-label="Note: harbor lantern"></span><button type="button" class="turnleaf-dom-mark turnleaf-note-trigger"></button> with <mark class="turnleaf-dom-mark">harbor</mark><br/>lantern after a line break.</p>
        <p>Harbor</p>
        <p>Lantern in separate block must not glue across paragraphs, except trailing Harbor Lantern one and Harbor Lantern two.</p>
      </body></html>`,
      'application/xhtml+xml',
    );

    const matchedRanges: string[] = [];
    const results = searchSectionDocument(doc, '  harbor   lantern ', (range) => {
      matchedRanges.push(range.toString());
      return new EpubCFI(range, '/6/2[ch1]').toString();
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

      const cfiFromRange = (range: Range) => new EpubCFI(range, '/6/2[ch1]').toString();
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
