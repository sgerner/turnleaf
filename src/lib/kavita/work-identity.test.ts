import { describe, expect, it, vi } from 'vitest';
import {
  buildCatalogWorkIndex,
  hasConflictingNormalizedChapterKeys,
  hasConflictingWorkChapterKeys,
  hasSameNormalizedWorkIdentity,
  hasSameWorkIdentity,
  normalizeWorkChapterKey,
  normalizeWorkIdentity,
  type CatalogWorkIndexBook,
  type WorkIdentityFields,
} from './work-identity';

describe('work-identity pre-normalized helpers', () => {
  it('normalizes title, author, series, chapterKey, and isbn once', () => {
    const normalized = normalizeWorkIdentity({
      title: '  \uFF24une   Messiah  ',
      author: 'Frank\tHerbert',
      series: 'Dune   Chronicles',
      chapterKey: '  ISBN:978-0-441-17271-9 ',
    });
    expect(normalized).toEqual({
      title: 'dune messiah',
      author: 'frank herbert',
      series: 'dune chronicles',
      chapterKey: 'isbn:9780441172719',
      isbn: '9780441172719',
    });

    const nonIsbn = normalizeWorkIdentity({
      title: 'Chapter 1',
      author: null,
      series: null,
      chapterKey: '  Number:1 ',
    });
    expect(nonIsbn).toEqual({
      title: 'chapter 1',
      author: '',
      series: '',
      chapterKey: 'number:1',
      isbn: null,
    });
  });

  it('matches hasSameWorkIdentity and hasConflictingWorkChapterKeys across edge cases', () => {
    const pairs: Array<[WorkIdentityFields, WorkIdentityFields]> = [
      // Matching ISBN short-circuits even when title/author/series differ
      [
        {
          title: 'Dune',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          chapterKey: 'isbn:978-0-441-17271-9',
        },
        {
          title: 'Dune (Deluxe Edition)',
          author: 'F. Herbert',
          series: 'Other Series',
          chapterKey: 'ISBN:9780441172719',
        },
      ],
      // Conflicting ISBNs never match even with identical title/author/series
      [
        {
          title: 'Dune',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          chapterKey: 'isbn:9780441172719',
        },
        {
          title: 'Dune',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          chapterKey: 'isbn:9780441013593',
        },
      ],
      // Conflicting non-ISBN chapter keys
      [
        { title: 'Book', author: 'Author', series: 'Series', chapterKey: 'number:1' },
        { title: 'Book', author: 'Author', series: 'Series', chapterKey: 'number:2' },
      ],
      // Wildcard empty author
      [
        { title: 'Dune', author: null, series: 'Dune Chronicles', chapterKey: null },
        { title: '  DUNE ', author: 'Frank Herbert', series: 'Dune Chronicles', chapterKey: null },
      ],
      // Conflicting authors
      [
        { title: 'Dune', author: 'Author A', series: null, chapterKey: null },
        { title: 'Dune', author: 'Author B', series: null, chapterKey: null },
      ],
      // Wildcard empty series
      [
        { title: 'Dune', author: 'Frank Herbert', series: null, chapterKey: null },
        { title: 'Dune', author: 'Frank Herbert', series: 'Dune Chronicles', chapterKey: null },
      ],
      // Conflicting series
      [
        { title: 'Dune', author: 'Frank Herbert', series: 'Series A', chapterKey: null },
        { title: 'Dune', author: 'Frank Herbert', series: 'Series B', chapterKey: null },
      ],
      // Empty title with matching series
      [
        { title: '', author: 'Author', series: 'Anthology', chapterKey: null },
        { title: '   ', author: 'Author', series: 'anthology', chapterKey: null },
      ],
      // Empty title and empty series
      [
        { title: '', author: 'Author', series: null, chapterKey: null },
        { title: '', author: 'Author', series: null, chapterKey: null },
      ],
    ];

    for (const [first, second] of pairs) {
      expect(
        hasSameNormalizedWorkIdentity(normalizeWorkIdentity(first), normalizeWorkIdentity(second)),
      ).toBe(hasSameWorkIdentity(first, second));
      expect(
        hasConflictingNormalizedChapterKeys(
          normalizeWorkChapterKey(first.chapterKey),
          normalizeWorkChapterKey(second.chapterKey),
        ),
      ).toBe(hasConflictingWorkChapterKeys(first.chapterKey, second.chapterKey));
    }
  });
});

describe('buildCatalogWorkIndex', () => {
  it('indexes all lookup buckets in a single O(N) pass without cloning book objects', () => {
    const books: CatalogWorkIndexBook[] = [
      {
        id: 'srv:1:10:100',
        libraryId: 1,
        seriesId: 1,
        chapterId: 10,
        fileId: 100,
        fileName: 'Dune.EPUB',
        title: 'Dune',
        author: 'Frank Herbert',
        series: 'Dune Chronicles',
        chapterKey: 'isbn:978-0-441-17271-9',
      },
      {
        id: 'srv:1:10:100',
        libraryId: 2,
        seriesId: 1,
        chapterId: 10,
        fileId: 101,
        fileName: null,
        title: 'Duplicate ID Book',
        author: 'Other',
        series: null,
        chapterKey: null,
      },
      {
        id: 'srv:2:20',
        libraryId: null,
        seriesId: 2,
        chapterId: 20,
        fileId: null,
        fileName: null,
        title: '   ',
        author: null,
        series: 'Untitled Series',
        chapterKey: null,
      },
    ];

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      const index = buildCatalogWorkIndex(books);

      expect(index.count).toBe(3);
      // First occurrence wins for duplicate IDs and keeps direct object reference
      expect(index.byId.get('srv:1:10:100')?.book).toBe(books[0]);
      expect(index.byId.get('srv:1:10:100')?.normalizedFileName).toBe('dune.epub');
      expect(index.byFileId.get(100)?.map((item) => item.book)).toEqual([books[0]]);
      expect(index.byFileId.get(101)?.map((item) => item.book)).toEqual([books[1]]);
      expect(index.bySeriesChapter.get('1:10')?.map((item) => item.index)).toEqual([0, 1]);
      expect(index.byLibrarySeriesChapter.get('1:10')?.length).toBeUndefined();
      expect(index.byLibrarySeriesChapter.get('1:1:10')?.map((item) => item.book)).toEqual([
        books[0],
      ]);
      expect(index.byLibrarySeriesChapter.get('2:1:10')?.map((item) => item.book)).toEqual([
        books[1],
      ]);
      expect(index.byIsbn.get('9780441172719')?.map((item) => item.book)).toEqual([books[0]]);
      expect(index.byTitle.get('dune')?.map((item) => item.book)).toEqual([books[0]]);
      expect(index.byEmptyTitleSeries.get('untitled series')?.map((item) => item.book)).toEqual([
        books[2],
      ]);
      // At most 4 normalize() calls per book (title, author, series, fileName)
      expect(normalizeSpy.mock.calls.length).toBeLessThanOrEqual(4 * books.length);
    } finally {
      normalizeSpy.mockRestore();
    }
  });
});
