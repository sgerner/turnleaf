import { describe, expect, it } from 'vitest';
import { calculateVirtualWindow } from '../components/library-virtualization';
import * as tocModule from './toc';
import {
  MAX_TOC_VISUAL_DEPTH,
  TOC_FALLBACK_VIEWPORT_HEIGHT_PX,
  TOC_OVERSCAN_ROWS,
  TOC_ROW_HEIGHT_PX,
  TOC_VIRTUALIZATION_THRESHOLD,
  canonicalSectionHref,
  createSpineHrefLookup,
  decodeHrefFragment,
  directorySegments,
  getRenderedTocIndices,
  indexToc,
  matchSpineHref,
  normalizeEpubPath,
  resolveActiveTocIndex,
  resolveDisplayHref,
  resolveTocHref,
  safeDecodeEpubPath,
  sectionLabelForHref,
  splitEpubHref,
  stripHrefFragment,
  tocRowHeightFor,
  type FlatTocItem,
  type IndexedToc,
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
    expect(
      sectionLabelForHref(
        indexed.labels,
        'Text/unlisted.xhtml',
        4,
        (index) => `Abschnitt ${index + 1}`,
      ),
    ).toBe('Abschnitt 5');
    expect(sectionLabelForHref(indexed.labels, '', 0, (index) => `第 ${index + 1} 节`)).toBe(
      '第 1 节',
    );
    const localizedIndexed = indexToc(toc, spineHrefs, (index) => `Abschnitt ${index + 1}`);
    expect(localizedIndexed.items[5]?.displayLabel).toBe('Abschnitt 6');
    expect(localizedIndexed.items[6]?.displayLabel).toBe('Abschnitt 7');
    expect(localizedIndexed.tree[2]?.displayLabel).toBe('Abschnitt 6');
    expect(localizedIndexed.tree[3]?.displayLabel).toBe('Abschnitt 7');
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
    expect(TOC_FALLBACK_VIEWPORT_HEIGHT_PX).toBe(TOC_ROW_HEIGHT_PX * 8);
  });

  it('handles whitespace-only inputs, epubcfi locators, and external URL schemes distinctly', () => {
    const spine = createSpineHrefLookup(['   ', '  Text/chapter-1.xhtml  ']);

    expect(matchSpineHref('   ', spine)).toBeNull();
    expect(matchSpineHref('  Text/chapter-1.xhtml  ', spine)).toBe('Text/chapter-1.xhtml');

    expect(resolveTocHref('', 'Text/nav.xhtml', spine)).toBe('');
    expect(resolveTocHref('   ', 'Text/nav.xhtml', spine)).toBe('');
    expect(resolveDisplayHref('   ', 'Text/nav.xhtml', spine, 'Text/chapter-1.xhtml')).toBe('   ');
    expect(resolveDisplayHref('\t\n', 'Text/nav.xhtml', spine)).toBe('\t\n');

    const cfi = 'epubcfi(/6/4[chap01]!/4/2/1:0)';
    expect(resolveTocHref(`  ${cfi}  `, 'Text/nav.xhtml', spine)).toBe(cfi);
    expect(resolveDisplayHref(`  ${cfi}  `, 'Text/nav.xhtml', spine, 'Text/chapter-1.xhtml')).toBe(
      cfi,
    );

    expect(resolveTocHref(' https://example.com/ref#n1 ', 'Text/nav.xhtml', spine)).toBe(
      'https://example.com/ref#n1',
    );
    expect(
      resolveDisplayHref(
        ' https://example.com/ref#n1 ',
        'Text/nav.xhtml',
        spine,
        'Text/chapter-1.xhtml',
      ),
    ).toBe('https://example.com/ref#n1');
    expect(resolveTocHref('mailto:editor@example.com', 'Text/nav.xhtml', spine)).toBe(
      'mailto:editor@example.com',
    );
    expect(resolveDisplayHref('urn:isbn:9780000000000', 'Text/nav.xhtml', spine)).toBe(
      'urn:isbn:9780000000000',
    );
  });

  it('preserves precedence differences for spine order, unmatched baseDir fallbacks, and currentHref fragments', () => {
    const spine = createSpineHrefLookup([
      'chapter.xhtml',
      'Text/chapter.xhtml',
      'Text/Chapter%201.xhtml',
      'Text/inline-nav.xhtml',
    ]);

    // Spine lookup order: resolveTocHref checks navBasePath directory before direct spine keys;
    // resolveDisplayHref checks direct spine keys before navBasePath directory.
    expect(resolveTocHref('chapter.xhtml#s1', 'Text/nav.xhtml', spine)).toBe(
      'Text/chapter.xhtml#s1',
    );
    expect(resolveDisplayHref('chapter.xhtml#s1', 'Text/nav.xhtml', spine)).toBe(
      'chapter.xhtml#s1',
    );

    // Unmatched fallback: resolveTocHref keeps baseDir; resolveDisplayHref omits baseDir.
    expect(resolveTocHref('unlisted.xhtml#s2', 'Text/nav.xhtml', spine)).toBe(
      'Text/unlisted.xhtml#s2',
    );
    expect(resolveDisplayHref('unlisted.xhtml#s2', 'Text/nav.xhtml', spine)).toBe(
      'unlisted.xhtml#s2',
    );
    expect(resolveTocHref('../Appendix/notes.xhtml#n1', 'Text/Sub/nav.xhtml', spine)).toBe(
      'Text/Appendix/notes.xhtml#n1',
    );
    expect(resolveDisplayHref('./Appendix/../unlisted.xhtml#s2', 'Text/nav.xhtml', spine)).toBe(
      'unlisted.xhtml#s2',
    );

    // Fragment-only priority: resolveDisplayHref checks currentHref before navBasePath.
    expect(
      resolveDisplayHref(
        '#note-1',
        'Text/inline-nav.xhtml',
        spine,
        'Text/Chapter 1.xhtml#prev-anchor',
      ),
    ).toBe('Text/Chapter%201.xhtml#note-1');
    expect(
      resolveDisplayHref('#note-1', 'Text/inline-nav.xhtml', spine, 'Text/unindexed.xhtml#top'),
    ).toBe('Text/unindexed.xhtml#note-1');
    expect(resolveDisplayHref('#note-1', 'Text/inline-nav.xhtml', spine, '#only-fragment')).toBe(
      'Text/inline-nav.xhtml#note-1',
    );
    expect(resolveDisplayHref('#note-1', 'Text/inline-nav.xhtml', spine, null)).toBe(
      'Text/inline-nav.xhtml#note-1',
    );
    expect(resolveDisplayHref('#note-1', 'Text/separate-nav.xhtml', spine, null)).toBe('#note-1');
    expect(resolveTocHref('#note-1', 'Text/inline-nav.xhtml', spine)).toBe(
      'Text/inline-nav.xhtml#note-1',
    );
  });

  it('tolerates malformed percent escapes and lone surrogates across spine, href, and label helpers', () => {
    const malformedPercent = 'Text/100%organic%E0%A4%A.xhtml';
    const loneSurrogate = 'Text/surrogate-\uD800.xhtml';

    expect(safeDecodeEpubPath('')).toBe('');
    expect(safeDecodeEpubPath(malformedPercent)).toBe(malformedPercent);
    expect(safeDecodeEpubPath(loneSurrogate)).toBe(loneSurrogate);
    expect(splitEpubHref(`  ${malformedPercent}#frag  `)).toEqual({
      path: malformedPercent,
      fragment: '#frag',
    });
    expect(stripHrefFragment(`${malformedPercent}#frag`)).toBe(malformedPercent);
    expect(normalizeEpubPath('Text\\Sub\\..\\ch.xhtml')).toBe('Text/ch.xhtml');
    expect(directorySegments('Text\\Sub\\nav.xhtml')).toEqual(['Text', 'Sub']);
    expect(canonicalSectionHref(`${malformedPercent}#frag`)).toBe(malformedPercent);
    expect(canonicalSectionHref(`${loneSurrogate}#frag`)).toBe(loneSurrogate);

    const spine = createSpineHrefLookup([malformedPercent, loneSurrogate]);
    expect(matchSpineHref('./Text/100%organic%E0%A4%A.xhtml', spine)).toBe(malformedPercent);
    expect(matchSpineHref(`./${loneSurrogate}`, spine)).toBe(loneSurrogate);
    expect(resolveTocHref('100%organic%E0%A4%A.xhtml#a', 'Text/nav.xhtml', spine)).toBe(
      `${malformedPercent}#a`,
    );
    expect(resolveDisplayHref('surrogate-\uD800.xhtml#b', 'Text/nav.xhtml', spine)).toBe(
      `${loneSurrogate}#b`,
    );

    const indexed: IndexedToc = indexToc([
      { label: 'Organic', href: `${malformedPercent}#intro`, children: [] },
      { label: 'Surrogate', href: `${loneSurrogate}#intro`, children: [] },
      {
        label: 'Encoded Ch 3',
        href: 'Text/Ch%203.xhtml#sec-1',
        children: [{ label: 'Encoded Sec 3.2', href: 'Text/Ch%203.xhtml#sec-2', children: [] }],
      },
    ]);
    const firstItem: FlatTocItem | undefined = indexed.items[0];
    expect(firstItem?.sectionHref).toBe(malformedPercent);
    expect(firstItem?.parentIndex).toBe(-1);
    expect(firstItem?.firstChildIndex).toBe(-1);
    expect(indexed.items[2]?.parentIndex).toBe(-1);
    expect(indexed.items[2]?.firstChildIndex).toBe(3);
    expect(indexed.items[3]?.parentIndex).toBe(2);
    expect(indexed.items[3]?.firstChildIndex).toBe(-1);
    expect(indexed.tree[2]?.firstChildIndex).toBe(3);
    expect(indexed.tree[2]?.children[0]?.parentIndex).toBe(2);
    expect(sectionLabelForHref(indexed.labels, `${malformedPercent}#other`, 0)).toBe('Organic');
    expect(sectionLabelForHref(indexed.labels, `${loneSurrogate}#other`, 1)).toBe('Surrogate');
    expect(sectionLabelForHref(indexed.labels, 'Text/Ch%203.xhtml#sec-2', 2)).toBe(
      'Encoded Sec 3.2',
    );
    expect(sectionLabelForHref(indexed.labels, 'Text/Ch 3.xhtml#sec-2', 2)).toBe('Encoded Sec 3.2');
    expect(sectionLabelForHref(indexed.labels, 'Text/Ch%203.xhtml#other', 2)).toBe('Encoded Ch 3');
    expect(sectionLabelForHref(indexed.labels, 'Text/Ch 3.xhtml#other', 2)).toBe('Encoded Ch 3');
    expect(sectionLabelForHref(indexed.labels, '   ', 2)).toBe('Section 3');
    expect(Object.keys(tocModule)).toHaveLength(21);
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

  it('precomputes canonical spine positions on IndexedToc and resolves active rows and section labels without linear spineHrefs scans', () => {
    const spineCount = 600;
    const rawSpineHrefs = Array.from({ length: spineCount }, (_, idx) => {
      if (idx === 0) return 'Text/cover.xhtml';
      if (idx === 100) return 'Text/Part%201.xhtml';
      if (idx === 350) return 'Text/Chapter%209.xhtml';
      return `Text/split_${String(idx).padStart(4, '0')}.xhtml`;
    });
    const toc: TocItem[] = [
      {
        label: 'Part One',
        href: 'Text/Part%201.xhtml#p1',
        children: [
          {
            label: 'Scene Alpha',
            href: 'Text/Part%201.xhtml#alpha',
            children: [],
          },
        ],
      },
      {
        label: 'Chapter Nine',
        href: 'Text/Chapter%209.xhtml',
        children: [],
      },
    ];

    const indexed = indexToc(toc, rawSpineHrefs);
    expect(indexed.canonicalSpineHrefs).toHaveLength(spineCount);
    expect(indexed.spinePositionsBySectionHref.get('Text/Part 1.xhtml')).toBe(100);
    expect(indexed.spinePositionsBySectionHref.get('Text/Chapter 9.xhtml')).toBe(350);
    expect(indexed.precedingRowBySpineIndex[349]).toBe(1);
    expect(indexed.precedingLabelBySpineIndex[349]).toBe('Part One');
    expect(indexed.precedingRowBySpineIndex[599]).toBe(2);
    expect(indexed.precedingLabelBySpineIndex[599]).toBe('Chapter Nine');

    // Wrap a standalone spine array in a Proxy to verify ad-hoc callers also memoize without re-scanning.
    let elementReads = 0;
    const trackedSpineHrefs = new Proxy(rawSpineHrefs, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          elementReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const indexedWithTracked = indexToc(toc, trackedSpineHrefs);
    elementReads = 0;

    // Even when spineIndex is omitted or mismatched, lookups use precomputed Maps/arrays in O(1).
    expect(
      resolveActiveTocIndex(indexedWithTracked, {
        href: 'Text/split_0349.xhtml',
        spineIndex: 0,
        spineHrefs: trackedSpineHrefs,
      }),
    ).toBe(1);
    expect(
      resolveActiveTocIndex(indexedWithTracked, {
        href: 'Text/split_0599.xhtml',
        spineIndex: undefined,
        spineHrefs: trackedSpineHrefs,
      }),
    ).toBe(2);
    expect(
      sectionLabelForHref(
        indexedWithTracked.labels,
        'Text/split_0349.xhtml',
        349,
        trackedSpineHrefs,
      ),
    ).toBe('Part One');
    expect(
      sectionLabelForHref(indexedWithTracked.labels, 'Text/split_0599.xhtml', 0, trackedSpineHrefs),
    ).toBe('Chapter Nine');
    expect(elementReads).toBe(0);
  });
});
