import { describe, expect, it } from 'vitest';
import { calculateVirtualWindow } from '../components/library-virtualization';
import {
  MAX_TOC_VISUAL_DEPTH,
  TOC_OVERSCAN_ROWS,
  TOC_ROW_HEIGHT_PX,
  TOC_VIRTUALIZATION_THRESHOLD,
  createSpineHrefLookup,
  getRenderedTocIndices,
  indexToc,
  resolveDisplayHref,
  resolveTocHref,
  sectionLabelForHref,
  tocRowHeightFor,
  type TocItem,
} from './toc';

describe('TOC path resolution and indexing', () => {
  it('scales TOC row stride with rootFontPx and --text-scaling without shrinking below 3rem', () => {
    expect(tocRowHeightFor()).toBe(TOC_ROW_HEIGHT_PX);
    expect(tocRowHeightFor(16, 1)).toBe(48);
    expect(tocRowHeightFor(16, 0.85)).toBe(48);
    expect(tocRowHeightFor(16, 1.067)).toBe(52);
    expect(tocRowHeightFor(16, 2)).toBe(96);
    expect(tocRowHeightFor(32, 1)).toBe(96);
    expect(tocRowHeightFor(32, 1.067)).toBe(103);
    expect(tocRowHeightFor(0, Number.NaN)).toBe(48);
  });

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

  it('indexes ARIA tree hierarchy metadata and resolves blank displayLabels via spineHrefs or row index', () => {
    expect(MAX_TOC_VISUAL_DEPTH).toBe(4);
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
      { label: '', href: 'Text/unlisted.xhtml', children: [] },
    ];

    const spineHrefs = [
      'Text/part-1.xhtml',
      'Text/Chapter%202.xhtml',
      'Text/interlude-1.xhtml',
      'Text/interlude-2.xhtml',
      'Text/interlude-3.xhtml',
      'Text/blank.xhtml',
    ];

    const indexed = indexToc(toc, spineHrefs);

    expect(
      indexed.items.map((item) => ({
        label: item.label,
        displayLabel: item.displayLabel,
        depth: item.depth,
        level: item.level,
        posInSet: item.posInSet,
        setSize: item.setSize,
      })),
    ).toEqual([
      {
        label: 'Jump to notes',
        displayLabel: 'Jump to notes',
        depth: 0,
        level: 1,
        posInSet: 1,
        setSize: 4,
      },
      {
        label: 'Part I',
        displayLabel: 'Part I',
        depth: 0,
        level: 1,
        posInSet: 2,
        setSize: 4,
      },
      {
        label: 'Chapter 1',
        displayLabel: 'Chapter 1',
        depth: 1,
        level: 2,
        posInSet: 1,
        setSize: 2,
      },
      {
        label: 'Scene 1.1',
        displayLabel: 'Scene 1.1',
        depth: 2,
        level: 3,
        posInSet: 1,
        setSize: 1,
      },
      {
        label: 'Chapter 2',
        displayLabel: 'Chapter 2',
        depth: 1,
        level: 2,
        posInSet: 2,
        setSize: 2,
      },
      {
        label: '   ',
        displayLabel: 'Section 6',
        depth: 0,
        level: 1,
        posInSet: 3,
        setSize: 4,
      },
      {
        label: '',
        displayLabel: 'Section 7',
        depth: 0,
        level: 1,
        posInSet: 4,
        setSize: 4,
      },
    ]);
    expect(indexed.tree[2]?.displayLabel).toBe('Section 6');
    expect(indexed.tree[3]?.displayLabel).toBe('Section 7');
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

  it('renders only the visible window and focused row without off-screen sentinels across 1,500 chapters', () => {
    const count = 1_500;
    expect(count).toBeGreaterThan(TOC_VIRTUALIZATION_THRESHOLD);

    const rowHeight = tocRowHeightFor(32, 1.067);
    const midWindow = calculateVirtualWindow(
      count,
      1,
      rowHeight,
      800 * rowHeight,
      384,
      TOC_OVERSCAN_ROWS,
    );
    const unfocusedIndices = getRenderedTocIndices(count, midWindow, -1);
    expect(unfocusedIndices).not.toContain(0);
    expect(unfocusedIndices).not.toContain(1_499);
    expect(unfocusedIndices[0]).toBe(midWindow.startIndex);
    expect(unfocusedIndices.at(-1)).toBe(midWindow.endIndex - 1);
    expect(unfocusedIndices).toContain(800);

    const midIndices = getRenderedTocIndices(count, midWindow, 42);
    expect(midIndices[0]).toBe(42);
    expect(midIndices).not.toContain(0);
    expect(midIndices).not.toContain(1_499);
    expect(midIndices).toContain(800);
    expect(midIndices.length).toBeLessThan(25);
    expect(midIndices).toEqual([...new Set(midIndices)].sort((a, b) => a - b));

    const trailingFocused = getRenderedTocIndices(count, midWindow, 1_450);
    expect(trailingFocused.at(-1)).toBe(1_450);
    expect(trailingFocused).toEqual([...new Set(trailingFocused)].sort((a, b) => a - b));
  });
});
