import { describe, expect, it } from 'vitest';
import type { BookRecord } from '../database/database';
import { createTestBook } from '../database/fixtures/test-records';
import { computeReadingListBookOrder, type StoredReadingListShelf } from '../database/shelves';
import { deriveReadingListNeighbors } from './reading-list-neighbors';

function bookInSeries(seriesId: number, title: string, overrides: Partial<BookRecord> = {}) {
  return createTestBook({
    id: `server:${seriesId}:${seriesId * 10}`,
    seriesId,
    volumeId: seriesId * 10,
    chapterId: seriesId * 10,
    title,
    ...overrides,
  });
}

function setup(lists: StoredReadingListShelf[], books: BookRecord[]) {
  const memberships = new Map(
    lists.map((list) => [list.id, computeReadingListBookOrder(list, books)] as const),
  );
  const booksById = new Map(books.map((book) => [book.id, book]));
  return { memberships, booksById };
}

function listOf(id: number, title: string, seriesIds: number[]): StoredReadingListShelf {
  return {
    id,
    title,
    promoted: false,
    items: seriesIds.map((seriesId, order) => ({ order, seriesId, chapterId: seriesId * 10 })),
  };
}

describe('deriveReadingListNeighbors', () => {
  it('lists saved books in curated reading list order and marks the current book', () => {
    const books = [
      bookInSeries(1, 'Alpha'),
      bookInSeries(2, 'Bravo'),
      bookInSeries(3, 'Charlie'),
      bookInSeries(4, 'Not In Any List'),
    ];
    const list = listOf(9, 'Saga', [3, 1, 2]);
    const { memberships, booksById } = setup([list], books);

    const groups = deriveReadingListNeighbors('server:1:10', [list], memberships, booksById);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ listId: 9, title: 'Saga', total: 3, currentPosition: 2 });
    expect(
      groups[0]!.entries.map((entry) => [entry.position, entry.book.title, entry.current]),
    ).toEqual([
      [1, 'Charlie', false],
      [2, 'Alpha', true],
      [3, 'Bravo', false],
    ]);
  });

  it('returns one group per containing list and skips lists without other saved books', () => {
    const books = [bookInSeries(1, 'Alpha'), bookInSeries(2, 'Bravo'), bookInSeries(3, 'Charlie')];
    const lists = [
      listOf(1, 'Only this book', [1]),
      listOf(2, 'Missing neighbor', [1, 99]),
      listOf(3, 'Other books only', [2, 3]),
      listOf(4, 'Second list', [2, 1]),
    ];
    const { memberships, booksById } = setup(lists, books);

    const groups = deriveReadingListNeighbors('server:1:10', lists, memberships, booksById);

    expect(groups.map((group) => group.title)).toEqual(['Second list']);
    expect(groups[0]!.currentPosition).toBe(2);
  });

  it('skips members that are no longer displayable', () => {
    const books = [bookInSeries(1, 'Alpha'), bookInSeries(2, 'Bravo')];
    const list = listOf(5, 'Pair', [1, 2]);
    const { memberships } = setup([list], books);
    const booksById = new Map([[books[0]!.id, books[0]!]]);

    expect(deriveReadingListNeighbors(books[0]!.id, [list], memberships, booksById)).toEqual([]);
  });

  it('bounds long lists to a window around the current book', () => {
    const books = Array.from({ length: 20 }, (_, index) =>
      bookInSeries(index + 1, `Part ${index + 1}`),
    );
    const list = listOf(
      1,
      'Long',
      books.map((book) => book.seriesId),
    );
    const { memberships, booksById } = setup([list], books);

    const positions = (bookId: string) =>
      deriveReadingListNeighbors(bookId, [list], memberships, booksById, 'en', 5)[0]!.entries.map(
        (entry) => entry.position,
      );

    expect(positions(books[0]!.id)).toEqual([1, 2, 3, 4, 5]);
    expect(positions(books[9]!.id)).toEqual([8, 9, 10, 11, 12]);
    expect(positions(books[19]!.id)).toEqual([16, 17, 18, 19, 20]);

    const [group] = deriveReadingListNeighbors(books[9]!.id, [list], memberships, booksById);
    expect(group!.total).toBe(20);
    expect(group!.entries).toHaveLength(7);
    expect(group!.entries.find((entry) => entry.current)?.position).toBe(10);
  });

  it('returns nothing for a book outside every reading list', () => {
    const books = [bookInSeries(1, 'Alpha'), bookInSeries(2, 'Bravo'), bookInSeries(3, 'Charlie')];
    const list = listOf(1, 'Pair', [1, 2]);
    const { memberships, booksById } = setup([list], books);

    expect(deriveReadingListNeighbors(books[2]!.id, [list], memberships, booksById)).toEqual([]);
  });
});
