import { describe, expect, it } from 'vitest';
import { ANNOTATIONS_PREFERENCE_PREFIX, type ReadingNotesBookBackup } from '../reader/notes-backup';
import {
  calculateVariableVirtualWindow,
  countHighlightsInPreferences,
  estimateHighlightCardHeight,
  filterLibraryHighlights,
  flattenReadingNotesHighlights,
  groupHighlightsForMarkdownExport,
  highlightBookOptions,
} from './library-highlights';
import { normalizeLibrarySearch } from './library-search';

const sampleBooks: ReadingNotesBookBackup[] = [
  {
    bookId: 'server-1:1:10',
    title: 'Thinking in Systems',
    author: 'Donella H. Meadows',
    series: null,
    bookmarks: [],
    annotations: [
      {
        id: 'ann-1',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        excerpt: 'A system is more than the sum of its parts.',
        note: 'Core distinction between linear cause-and-effect and feedback loops.',
        chapter: 'Chapter 2',
        percentage: 0.25,
        createdAt: '2026-12-06T12:00:00.000Z',
      },
      {
        id: 'ann-2',
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        excerpt: 'Purposes are deduced from behavior, not from rhetoric.',
        note: '',
        chapter: 'Chapter 1',
        percentage: 0.1,
        createdAt: '2026-11-20T09:00:00.000Z',
      },
    ],
  },
  {
    bookId: 'server-1:1:20',
    title: 'Designing Data-Intensive Applications',
    author: 'Martin Kleppmann',
    series: 'Systems',
    bookmarks: [],
    annotations: [
      {
        id: 'ann-3',
        cfi: 'epubcfi(/6/10!/4/2/1:0)',
        excerpt: 'Replication is about preserving consistency guarantees under network partitions.',
        note: '',
        chapter: 'Chapter 5',
        percentage: 0.55,
        createdAt: '2026-12-04T15:30:00.000Z',
      },
    ],
  },
];

describe('library-highlights helpers', () => {
  it('counts highlights scoped to the active server prefix', () => {
    const prefs = new Map<string, string>([
      [
        `${ANNOTATIONS_PREFERENCE_PREFIX}server-1:1:10`,
        JSON.stringify(sampleBooks[0]!.annotations),
      ],
      [
        `${ANNOTATIONS_PREFERENCE_PREFIX}server-1:1:20`,
        JSON.stringify(sampleBooks[1]!.annotations),
      ],
      [
        `${ANNOTATIONS_PREFERENCE_PREFIX}server-2:1:99`,
        JSON.stringify(sampleBooks[1]!.annotations),
      ],
      ['readerBookmarks:server-1:1:10', '[]'],
    ]);

    expect(countHighlightsInPreferences(prefs, 'server-1')).toBe(3);
    expect(countHighlightsInPreferences(prefs, 'server-2')).toBe(1);
    expect(countHighlightsInPreferences(prefs, 'server-3')).toBe(0);
  });

  it('flattens highlights chronologically newest-first and indexes searchable text', () => {
    const items = flattenReadingNotesHighlights(sampleBooks);
    expect(items.map((item) => item.annotation.id)).toEqual(['ann-1', 'ann-3', 'ann-2']);
    expect(items[0]!.bookTitle).toBe('Thinking in Systems');
    expect(items[0]!.chapter).toBe('Chapter 2');
    expect(items[0]!.searchableText).toContain('feedback loops');
    expect(items[0]!.searchableText).toContain('thinking in systems');
  });

  it('filters highlights by query terms across excerpt, note, chapter, and book title, plus book and with-notes filters', () => {
    const items = flattenReadingNotesHighlights(sampleBooks);

    // Search by excerpt
    expect(
      filterLibraryHighlights(items, {
        queryTerms: normalizeLibrarySearch('partitions').split(' '),
      }).map((item) => item.annotation.id),
    ).toEqual(['ann-3']);

    // Search by note
    expect(
      filterLibraryHighlights(items, {
        queryTerms: normalizeLibrarySearch('feedback loops').split(' '),
      }).map((item) => item.annotation.id),
    ).toEqual(['ann-1']);

    // Search by chapter
    expect(
      filterLibraryHighlights(items, {
        queryTerms: normalizeLibrarySearch('chapter 1').split(' '),
      }).map((item) => item.annotation.id),
    ).toEqual(['ann-2']);

    // Search by book title
    expect(
      filterLibraryHighlights(items, {
        queryTerms: normalizeLibrarySearch('data-intensive').split(' '),
      }).map((item) => item.annotation.id),
    ).toEqual(['ann-3']);

    // Filter by bookId
    expect(
      filterLibraryHighlights(items, {
        queryTerms: [],
        bookId: 'server-1:1:10',
      }).map((item) => item.annotation.id),
    ).toEqual(['ann-1', 'ann-2']);

    // Filter by withNotesOnly
    expect(
      filterLibraryHighlights(items, {
        queryTerms: [],
        withNotesOnly: true,
      }).map((item) => item.annotation.id),
    ).toEqual(['ann-1']);
  });

  it('derives sorted distinct book options and groups visible highlights for Markdown export', () => {
    const items = flattenReadingNotesHighlights(sampleBooks);
    const options = highlightBookOptions(items, new Intl.Collator('en'));
    expect(options).toEqual([
      { bookId: 'server-1:1:20', title: 'Designing Data-Intensive Applications', count: 1 },
      { bookId: 'server-1:1:10', title: 'Thinking in Systems', count: 2 },
    ]);

    const filtered = filterLibraryHighlights(items, { queryTerms: [], withNotesOnly: true });
    const grouped = groupHighlightsForMarkdownExport(filtered);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.bookId).toBe('server-1:1:10');
    expect(grouped[0]!.bookmarks).toEqual([]);
    expect(grouped[0]!.annotations.map((a) => a.id)).toEqual(['ann-1']);
  });

  it('calculates variable-height virtual windows accurately for long highlight lists', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      excerpt: `Excerpt ${i} `.repeat((i % 3) + 1),
      note: i % 2 === 0 ? 'A short note' : '',
    }));
    const heights = items.map((item) => estimateHighlightCardHeight(item, false));

    const topWindow = calculateVariableVirtualWindow(heights, 0, 600, 2);
    expect(topWindow.startIndex).toBe(0);
    expect(topWindow.endIndex).toBeGreaterThan(2);
    expect(topWindow.endIndex).toBeLessThan(20);
    expect(topWindow.topSpacerPx).toBe(0);
    expect(topWindow.bottomSpacerPx).toBeGreaterThan(0);

    const midWindow = calculateVariableVirtualWindow(heights, 5000, 600, 2);
    expect(midWindow.startIndex).toBeGreaterThan(10);
    expect(midWindow.endIndex).toBeLessThan(90);
    expect(midWindow.topSpacerPx).toBeGreaterThan(0);
    expect(midWindow.bottomSpacerPx).toBeGreaterThan(0);
  });
});
