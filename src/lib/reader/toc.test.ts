import { describe, expect, it } from 'vitest';
import { calculateVirtualWindow } from '../components/library-virtualization';
import {
  TOC_OVERSCAN_ROWS,
  TOC_ROW_HEIGHT_PX,
  TOC_VIRTUALIZATION_THRESHOLD,
  createSpineHrefLookup,
  decodeHrefFragment,
  getRenderedTocIndices,
  indexToc,
  resolveActiveTocIndex,
  resolveDisplayHref,
  resolveTocHref,
  sectionLabelForHref,
  type TocItem,
} from './toc';

describe('TOC path resolution and indexing', () => {
  it('resolves subdirectory nav.xhtml links to OPF-relative spine keys while keeping fragments', () => {
    const spine = createSpineHrefLookup([
      'Text/prologue.xhtml',
      'Text/Part1/chapter-1.xhtml',
      'BackMatter/appendix.xhtml',
    ]);

    expect(resolveTocHref('prologue.xhtml', 'Text/nav.xhtml', spine)).toBe('Text/prologue.xhtml');
    expect(resolveTocHref('Part1/chapter-1.xhtml#scene-2', 'Text/nav.xhtml', spine)).toBe(
      'Text/Part1/chapter-1.xhtml#scene-2',
    );
    expect(resolveTocHref('../BackMatter/appendix.xhtml#notes', 'Text/nav.xhtml', spine)).toBe(
      'BackMatter/appendix.xhtml#notes',
    );
  });

  it('falls back to spine-matched raw hrefs when navPath is omitted or links are already OPF-relative', () => {
    const spine = createSpineHrefLookup(['Text/chapter-1.xhtml', 'Text/chapter-2.xhtml']);

    expect(resolveTocHref('Text/chapter-1.xhtml#top', '', spine)).toBe('Text/chapter-1.xhtml#top');
    expect(resolveTocHref('Text/chapter-2.xhtml#part-b', 'Text/nav.xhtml', spine)).toBe(
      'Text/chapter-2.xhtml#part-b',
    );
  });

  it('normalizes URL-encoded and unencoded paths to canonical spine hrefs', () => {
    const spine = createSpineHrefLookup(['Text/Chapter%201.xhtml', 'Text/Chapter 2, Part A.xhtml']);

    expect(resolveTocHref('Chapter 1.xhtml#intro', 'Text/nav.xhtml', spine)).toBe(
      'Text/Chapter%201.xhtml#intro',
    );
    expect(resolveTocHref('Chapter%202%2C%20Part%20A.xhtml#sec-1', 'Text/nav.xhtml', spine)).toBe(
      'Text/Chapter 2, Part A.xhtml#sec-1',
    );
    expect(resolveDisplayHref('Text/Chapter 1.xhtml#intro', 'Text/nav.xhtml', spine)).toBe(
      'Text/Chapter%201.xhtml#intro',
    );
  });

  it('preserves fragment-only links and resolves display fragments against the current section', () => {
    const separateNavSpine = createSpineHrefLookup(['Text/chapter-1.xhtml']);
    expect(resolveTocHref('#footnotes', 'Text/nav.xhtml', separateNavSpine)).toBe('#footnotes');
    expect(
      resolveDisplayHref('#footnotes', 'Text/nav.xhtml', separateNavSpine, 'Text/chapter-1.xhtml'),
    ).toBe('Text/chapter-1.xhtml#footnotes');

    const inlineNavSpine = createSpineHrefLookup(['Text/single-book.xhtml']);
    expect(resolveTocHref('#chapter-2', 'Text/single-book.xhtml', inlineNavSpine)).toBe(
      'Text/single-book.xhtml#chapter-2',
    );
  });

  it('flattens nested TOC items with depth and indexes first-match section labels with Section N fallback', () => {
    const toc: TocItem[] = [
      { label: 'Jump to notes', href: '#notes', children: [] },
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml#part-1',
        children: [
          {
            label: 'Chapter 1',
            href: 'Text/part-1.xhtml#chapter-1',
            children: [
              {
                label: 'Scene 1.1',
                href: 'Text/part-1.xhtml#scene-1',
                children: [],
              },
            ],
          },
          {
            label: 'Chapter 2',
            href: 'Text/Chapter%202.xhtml',
            children: [],
          },
        ],
      },
      { label: '   ', href: 'Text/blank.xhtml', children: [] },
    ];

    const indexed = indexToc(toc);

    expect(indexed.items.map((item) => ({ label: item.label, depth: item.depth }))).toEqual([
      { label: 'Jump to notes', depth: 0 },
      { label: 'Part I', depth: 0 },
      { label: 'Chapter 1', depth: 1 },
      { label: 'Scene 1.1', depth: 2 },
      { label: 'Chapter 2', depth: 1 },
      { label: '   ', depth: 0 },
    ]);
    expect(indexed.firstRowBySectionHref.get('Text/part-1.xhtml')).toBe(1);
    expect(sectionLabelForHref(indexed.labels, 'Text/part-1.xhtml', 0)).toBe('Part I');
    expect(sectionLabelForHref(indexed.labels, 'Text/part-1.xhtml#chapter-1', 0)).toBe('Chapter 1');
    expect(sectionLabelForHref(indexed.labels, 'Text/part-1.xhtml#unknown', 0)).toBe('Part I');
    expect(sectionLabelForHref(indexed.labels, 'Text/Chapter 2.xhtml', 1)).toBe('Chapter 2');
    expect(sectionLabelForHref(indexed.labels, '#notes', 0)).toBe('Jump to notes');
    expect(sectionLabelForHref(indexed.labels, 'Text/unlisted.xhtml', 4)).toBe('Section 5');
    expect(sectionLabelForHref(indexed.labels, 'Text/blank.xhtml', 5)).toBe('Section 6');
    expect(sectionLabelForHref(indexed.labels, '', 0)).toBe('Section 1');
  });

  it('keeps boundary, focused, and visible rows sorted and deduplicated across 1,500 chapters', () => {
    const count = 1_500;
    expect(count).toBeGreaterThan(TOC_VIRTUALIZATION_THRESHOLD);

    const midWindow = calculateVirtualWindow(
      count,
      1,
      TOC_ROW_HEIGHT_PX,
      800 * TOC_ROW_HEIGHT_PX,
      384,
      TOC_OVERSCAN_ROWS,
    );
    const midIndices = getRenderedTocIndices(count, midWindow, 42);

    expect(midIndices[0]).toBe(0);
    expect(midIndices[1]).toBe(42);
    expect(midIndices.at(-1)).toBe(1_499);
    expect(midIndices).toContain(800);
    expect(midIndices.length).toBeLessThan(25);
    expect(midIndices).toEqual([...new Set(midIndices)].sort((a, b) => a - b));
  });

  it('records decoded fragment IDs, pre-order node indices, and rows per canonical section', () => {
    const scene2: TocItem = {
      label: 'Scene 1.2',
      href: 'Text/part-1.xhtml#scene%202',
      children: [],
    };
    const chapter1: TocItem = {
      label: 'Chapter 1',
      href: 'Text/part-1.xhtml#chapter-1',
      children: [scene2],
    };
    const part1: TocItem = {
      label: 'Part I',
      href: 'Text/part-1.xhtml#part-1',
      children: [chapter1],
    };
    const notes: TocItem = {
      label: 'Endnotes',
      href: '#endnotes',
      children: [],
    };
    const chapter2: TocItem = {
      label: 'Chapter 2',
      href: 'Text/Chapter%202.xhtml',
      children: [],
    };

    const indexed = indexToc([part1, chapter2, notes]);

    expect(decodeHrefFragment('Text/part-1.xhtml#scene%202')).toBe('scene 2');
    expect(decodeHrefFragment('Text/part-1.xhtml#')).toBe('');
    expect(decodeHrefFragment('Text/part-1.xhtml')).toBe('');
    expect(indexed.items.map((item) => item.fragmentId)).toEqual([
      'part-1',
      'chapter-1',
      'scene 2',
      '',
      'endnotes',
    ]);
    expect(indexed.nodeIndices.get(part1)).toBe(0);
    expect(indexed.nodeIndices.get(chapter1)).toBe(1);
    expect(indexed.nodeIndices.get(scene2)).toBe(2);
    expect(indexed.nodeIndices.get(chapter2)).toBe(3);
    expect(indexed.nodeIndices.get(notes)).toBe(4);
    expect(indexed.rowsBySectionHref.get('Text/part-1.xhtml')).toEqual([0, 1, 2]);
    expect(indexed.rowsBySectionHref.get('Text/Chapter 2.xhtml')).toEqual([3]);
    expect(indexed.rowsBySectionHref.get('')).toEqual([4]);
  });

  it('resolves active TOC rows and section labels across multi-anchor, split continuation, and front-matter spine sections', () => {
    const spineHrefs = [
      'Text/cover.xhtml',
      'Text/copyright.xhtml',
      'Text/part-1.xhtml',
      'Text/part-1_split_001.xhtml',
      'Text/part-1_split_002.xhtml',
      'Text/ch-2.xhtml',
      'Text/ch-2_split_001.xhtml',
    ];
    const toc: TocItem[] = [
      {
        label: 'Part I',
        href: 'Text/part-1.xhtml#part-1',
        children: [
          {
            label: 'Chapter 1',
            href: 'Text/part-1.xhtml#chapter-1',
            children: [
              {
                label: 'Scene 1.2',
                href: 'Text/part-1.xhtml#scene%202',
                children: [],
              },
            ],
          },
        ],
      },
      {
        label: 'Chapter 2',
        href: 'Text/ch-2.xhtml',
        children: [],
      },
      {
        label: 'Chapter 2 (Duplicate)',
        href: 'Text/ch-2.xhtml',
        children: [],
      },
    ];

    const indexed = indexToc(toc);

    // Front-matter pages before the first TOC chapter resolve to -1 and Section N
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/cover.xhtml',
        spineIndex: 0,
        spineHrefs,
      }),
    ).toBe(-1);
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/copyright.xhtml',
        spineIndex: 1,
        spineHrefs,
      }),
    ).toBe(-1);
    expect(sectionLabelForHref(indexed.labels, 'Text/copyright.xhtml', 1, spineHrefs)).toBe(
      'Section 2',
    );

    // Single-file front matter before the first heading in part-1.xhtml (passedAnchors = [])
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/part-1.xhtml',
        spineIndex: 2,
        passedAnchors: [],
        spineHrefs,
      }),
    ).toBe(-1);

    // Multi-anchor progression within Text/part-1.xhtml
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/part-1.xhtml',
        spineIndex: 2,
        passedAnchors: ['part-1'],
        spineHrefs,
      }),
    ).toBe(0);
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/part-1.xhtml',
        spineIndex: 2,
        passedAnchors: ['part-1', 'chapter-1'],
        spineHrefs,
      }),
    ).toBe(1);
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/part-1.xhtml',
        spineIndex: 2,
        passedAnchors: ['part-1', 'chapter-1', 'scene%202'],
        spineHrefs,
      }),
    ).toBe(2);

    // Explicit tapped fragment overrides section-level ambiguity
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/part-1.xhtml#chapter-1',
        spineIndex: 2,
        passedAnchors: ['part-1'],
        spineHrefs,
      }),
    ).toBe(1);

    // Split continuation sections walk backward across preceding spine sections
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/part-1_split_002.xhtml',
        spineIndex: 4,
        spineHrefs,
      }),
    ).toBe(2);
    expect(sectionLabelForHref(indexed.labels, 'Text/part-1_split_002.xhtml', 4, spineHrefs)).toBe(
      'Part I',
    );

    // Duplicate bare-section TOC entries resolve to a single row and preserve continuation tracking
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/ch-2.xhtml',
        spineIndex: 5,
        spineHrefs,
      }),
    ).toBe(3);
    expect(
      resolveActiveTocIndex(indexed, {
        href: 'Text/ch-2_split_001.xhtml',
        spineIndex: 6,
        spineHrefs,
      }),
    ).toBe(3);
    expect(sectionLabelForHref(indexed.labels, 'Text/ch-2_split_001.xhtml', 6, spineHrefs)).toBe(
      'Chapter 2',
    );
  });
});
