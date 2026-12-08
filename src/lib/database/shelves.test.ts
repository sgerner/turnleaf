// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as databaseModule from './database';
import {
  BROWSER_BOOKS_STORAGE_KEY,
  BROWSER_SHELVES_STORAGE_KEY,
  getBooks,
  reconcileBooks,
  removeServer,
  resetLocalDatabase,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from './database';
import {
  computeReadingListBookOrder,
  deriveShelfCatalog,
  emptyServerShelves,
  getServerShelves,
  saveCollectionShelves,
  saveReadingListShelves,
  saveServerLibraries,
  saveServerShelves,
  saveWantToReadShelf,
  writersOfBook,
} from './shelves';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const server: ServerConfig = {
  id: 'primary',
  displayName: 'Books',
  baseUrl: 'https://books.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

function makeBook(
  overrides: Partial<BookRecord> & Pick<BookRecord, 'id' | 'seriesId' | 'chapterId' | 'title'>,
): BookRecord {
  return {
    serverId: server.id,
    libraryId: 1,
    volumeId: 1,
    author: 'Author',
    series: 'Series',
    descriptionHtml: null,
    format: 'epub',
    pages: 100,
    pagesRead: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 1024,
    ...overrides,
  };
}

describe('offline shelf and co-author persistence', () => {
  beforeEach(async () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    vi.restoreAllMocks();
    await saveServer(server);
  });

  it('persists writers arrays on books and extracts fallback writers safely', async () => {
    const coAuthored = makeBook({
      id: 'primary:10:100',
      seriesId: 10,
      chapterId: 100,
      title: 'The Talisman',
      author: 'Stephen King, Peter Straub',
      writers: ['Stephen King', 'Peter Straub'],
    });
    const legacyAuthorWithSuffix = makeBook({
      id: 'primary:11:110',
      seriesId: 11,
      chapterId: 110,
      title: 'Legacy Book',
      author: 'Lois McMaster Bujold',
    });

    await reconcileBooks(server.id, [coAuthored, legacyAuthorWithSuffix]);
    const saved = await getBooks(server.id);

    expect(saved.find((b) => b.id === coAuthored.id)?.writers).toEqual([
      'Stephen King',
      'Peter Straub',
    ]);
    expect(writersOfBook(saved.find((b) => b.id === coAuthored.id)!)).toEqual([
      'Stephen King',
      'Peter Straub',
    ]);
    expect(writersOfBook(saved.find((b) => b.id === legacyAuthorWithSuffix.id)!)).toEqual([
      'Lois McMaster Bujold',
    ]);
  });

  it('saves libraries, Want to Read, Reading Lists, and Collections independently and clears them on server removal or reset', async () => {
    await saveServerLibraries(server.id, [
      { id: 2, name: 'Fiction', type: 2 },
      { id: 4, name: null, type: 4 },
    ]);
    await saveWantToReadShelf(server.id, [10, 20, 10]);
    await saveReadingListShelves(server.id, [
      {
        id: 5,
        title: 'Nebula Reading Order',
        promoted: false,
        items: [
          { order: 2, seriesId: 20, chapterId: 200 },
          { order: 0, seriesId: 10, chapterId: 100 },
        ],
      },
    ]);
    await saveCollectionShelves(server.id, [
      {
        id: 8,
        title: 'Classic Sci-Fi',
        promoted: true,
        seriesIds: [20, 30],
      },
    ]);

    const snapshot = await getServerShelves(server.id);
    expect(snapshot.libraries).toEqual([
      { id: 2, name: 'Fiction', type: 2 },
      { id: 4, name: 'Library 4', type: 4 },
    ]);
    expect(snapshot.wantToReadSynced).toBe(true);
    expect(snapshot.wantToReadSeriesIds).toEqual([10, 20]);
    expect(snapshot.readingLists).toEqual([
      {
        id: 5,
        title: 'Nebula Reading Order',
        promoted: false,
        items: [
          { order: 0, seriesId: 10, chapterId: 100 },
          { order: 2, seriesId: 20, chapterId: 200 },
        ],
      },
    ]);
    expect(snapshot.collections).toEqual([
      {
        id: 8,
        title: 'Classic Sci-Fi',
        promoted: true,
        seriesIds: [20, 30],
      },
    ]);

    // Updating one shelf kind preserves the other synced shelf kinds
    await saveWantToReadShelf(server.id, [30]);
    const updated = await getServerShelves(server.id);
    expect(updated.wantToReadSeriesIds).toEqual([30]);
    expect(updated.readingLists).toHaveLength(1);
    expect(updated.collections).toHaveLength(1);

    await removeServer(server.id);
    expect(await getServerShelves(server.id)).toEqual({
      libraries: [],
      wantToReadSynced: false,
      wantToReadSeriesIds: [],
      readingLists: [],
      collections: [],
    });

    await saveServer(server);
    await saveWantToReadShelf(server.id, [10]);
    await resetLocalDatabase();
    expect(await getServerShelves(server.id)).toEqual({
      libraries: [],
      wantToReadSynced: false,
      wantToReadSeriesIds: [],
      readingLists: [],
      collections: [],
    });
  });

  it('removes secondary server shelf entries in browser storage without clearing the active server', async () => {
    const secondary: ServerConfig = {
      ...server,
      id: 'secondary',
      displayName: 'Secondary',
    };
    await saveServer(secondary);
    await saveWantToReadShelf(secondary.id, [99]);
    await saveServer(server);
    await saveWantToReadShelf(server.id, [42]);

    await removeServer(secondary.id);
    expect((await getServerShelves(secondary.id)).wantToReadSynced).toBe(false);
    expect((await getServerShelves(server.id)).wantToReadSeriesIds).toEqual([42]);
  });

  it('computes curated reading list book order using exact chapter matches with series fallback', () => {
    const books = [
      makeBook({ id: 'b1', seriesId: 10, chapterId: 101, title: 'Book 1' }),
      makeBook({ id: 'b2', seriesId: 10, chapterId: 102, title: 'Book 2' }),
      makeBook({ id: 'b3', seriesId: 20, chapterId: 201, title: 'Standalone' }),
    ];
    const orderMap = computeReadingListBookOrder(
      {
        id: 5,
        title: 'Chronological',
        promoted: false,
        items: [
          { order: 0, seriesId: 20, chapterId: 0 },
          { order: 1, seriesId: 10, chapterId: 102 },
        ],
      },
      books,
    );

    expect([...orderMap.entries()]).toEqual([
      ['b2', 1],
      ['b3', 0],
    ]);
  });

  it('writes only the browser shelves storage key and skips unchanged shelf writes', async () => {
    await reconcileBooks(server.id, [
      makeBook({ id: 'primary:10:100', seriesId: 10, chapterId: 100, title: 'Dune' }),
    ]);

    const getItemSpy = vi.spyOn(window.localStorage, 'getItem');
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem');

    await expect(
      saveServerLibraries(server.id, [{ id: 1, name: 'Fiction', type: 2 }]),
    ).resolves.toBe(true);
    await expect(saveWantToReadShelf(server.id, [20, 10, 20])).resolves.toBe(true);
    await expect(
      saveReadingListShelves(server.id, [
        {
          id: 3,
          title: 'Hugo Winners',
          promoted: true,
          items: [
            { order: 2, seriesId: 20, chapterId: 200 },
            { order: 1, seriesId: 10, chapterId: 100 },
          ],
        },
      ]),
    ).resolves.toBe(true);
    await expect(
      saveCollectionShelves(server.id, [
        { id: 9, title: 'Sci-Fi', promoted: false, seriesIds: [10, 20, 10] },
      ]),
    ).resolves.toBe(true);

    // Shelf updates must never read or re-serialize the browser books catalog
    expect(getItemSpy.mock.calls.map(([key]) => key)).not.toContain(BROWSER_BOOKS_STORAGE_KEY);
    expect(setItemSpy.mock.calls.map(([key]) => key)).toEqual([
      BROWSER_SHELVES_STORAGE_KEY,
      BROWSER_SHELVES_STORAGE_KEY,
      BROWSER_SHELVES_STORAGE_KEY,
      BROWSER_SHELVES_STORAGE_KEY,
    ]);

    // Repeat identical saves return false and perform zero localStorage writes
    setItemSpy.mockClear();
    await expect(
      saveServerLibraries(server.id, [{ id: 1, name: 'Fiction', type: 2 }]),
    ).resolves.toBe(false);
    await expect(saveWantToReadShelf(server.id, [20, 10])).resolves.toBe(false);
    await expect(
      saveReadingListShelves(server.id, [
        {
          id: 3,
          title: 'Hugo Winners',
          promoted: true,
          items: [
            { order: 1, seriesId: 10, chapterId: 100 },
            { order: 2, seriesId: 20, chapterId: 200 },
          ],
        },
      ]),
    ).resolves.toBe(false);
    await expect(
      saveCollectionShelves(server.id, [
        { id: 9, title: 'Sci-Fi', promoted: false, seriesIds: [10, 20] },
      ]),
    ).resolves.toBe(false);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('matches positive chapterId items strictly without pulling unlisted EPUB volumes via series fallback', () => {
    const books = [
      makeBook({ id: 'b1', seriesId: 10, chapterId: 101, title: 'Dune' }),
      makeBook({ id: 'b2', seriesId: 10, chapterId: 102, title: 'Dune Messiah' }),
      makeBook({ id: 'b3', seriesId: 20, chapterId: 201, title: 'Foundation' }),
    ];

    const pdfOrDeletedOrderMap = computeReadingListBookOrder(
      {
        id: 6,
        title: 'PDF Special Only',
        promoted: false,
        items: [{ order: 0, seriesId: 10, chapterId: 999 }],
      },
      books,
    );
    expect(pdfOrDeletedOrderMap.size).toBe(0);

    const mixedOrderMap = computeReadingListBookOrder(
      {
        id: 7,
        title: 'Mixed Series And Chapter',
        promoted: false,
        items: [
          { order: 0, seriesId: 10, chapterId: 999 },
          { order: 1, seriesId: 20, chapterId: 0 },
        ],
      },
      books,
    );
    expect([...mixedOrderMap.entries()]).toEqual([['b3', 1]]);
  });

  it('keeps computeReadingListBookOrder and deriveShelfCatalog identical across duplicate orders, duplicate chapters, empty lists, negative chapterIds, and mixed fallbacks', () => {
    const books = [
      makeBook({ id: 's10-c101', libraryId: 2, seriesId: 10, chapterId: 101, title: 'S10 Ch101' }),
      makeBook({
        id: 's10-c102-a',
        libraryId: 2,
        seriesId: 10,
        chapterId: 102,
        title: 'S10 Ch102 A',
      }),
      makeBook({
        id: 's10-c102-b',
        libraryId: 1,
        seriesId: 10,
        chapterId: 102,
        title: 'S10 Ch102 B',
      }),
      makeBook({ id: 's20-c201', libraryId: 1, seriesId: 20, chapterId: 201, title: 'S20 Ch201' }),
      makeBook({ id: 's20-c202', libraryId: 1, seriesId: 20, chapterId: 202, title: 'S20 Ch202' }),
      makeBook({ id: 's30-c301', libraryId: 3, seriesId: 30, chapterId: 301, title: 'S30 Ch301' }),
      makeBook({ id: 's40-c0', libraryId: 3, seriesId: 40, chapterId: 0, title: 'S40 Ch0' }),
    ];

    const readingLists = [
      {
        id: 101,
        title: 'Duplicate Orders & Shared Chapters',
        promoted: false,
        items: [
          // Duplicate direct chapter items pick the minimum order (2 over 7)
          { order: 7, seriesId: 10, chapterId: 102 },
          { order: 2, seriesId: 10, chapterId: 102 },
          // Series 10 also has a fallback, which must be suppressed because 10:102 matched directly
          // even though s10-c101 appears earlier in books than s10-c102-a
          { order: 0, seriesId: 10, chapterId: 0 },
          // Duplicate fallback items for series 20 pick the minimum order (4 over 9)
          // Missing chapter 999 does not suppress series 20 fallback
          { order: 1, seriesId: 20, chapterId: 999 },
          { order: 9, seriesId: 20, chapterId: 0 },
          { order: 4, seriesId: 20, chapterId: 0 },
          // Negative chapterId items must be ignored
          { order: 0, seriesId: 30, chapterId: -5 },
          // Fallback matches books whose chapterId is 0
          { order: 3, seriesId: 40, chapterId: 0 },
        ],
      },
      {
        id: 102,
        title: 'Empty List',
        promoted: false,
        items: [],
      },
      {
        id: 103,
        title: 'Negative Only List',
        promoted: false,
        items: [{ order: 0, seriesId: 10, chapterId: -1 }],
      },
    ];

    expect(computeReadingListBookOrder(undefined, books).size).toBe(0);
    expect(computeReadingListBookOrder(readingLists[0], []).size).toBe(0);

    const catalog = deriveShelfCatalog(
      {
        ...emptyServerShelves(),
        wantToReadSeriesIds: [10, 20, 10],
        readingLists,
        collections: [{ id: 1, title: 'All', promoted: false, seriesIds: [10, 40] }],
      },
      books,
    );

    // Exact Map entry order matches books array order
    const expectedList101: Array<[string, number]> = [
      ['s10-c102-a', 2],
      ['s10-c102-b', 2],
      ['s20-c201', 4],
      ['s20-c202', 4],
      ['s40-c0', 3],
    ];
    expect([...computeReadingListBookOrder(readingLists[0], books).entries()]).toEqual(
      expectedList101,
    );
    expect([...(catalog.readingListMemberships.get(101)?.entries() ?? [])]).toEqual(
      expectedList101,
    );

    // Empty and negative-only lists produce empty maps in both code paths
    expect([...computeReadingListBookOrder(readingLists[1], books).entries()]).toEqual([]);
    expect([...(catalog.readingListMemberships.get(102)?.entries() ?? [])]).toEqual([]);
    expect([...computeReadingListBookOrder(readingLists[2], books).entries()]).toEqual([]);
    expect([...(catalog.readingListMemberships.get(103)?.entries() ?? [])]).toEqual([]);

    // Counts and distinctBookLibraryIds stay accurate when readingLists are present or absent
    expect(catalog.distinctBookLibraryIds).toEqual([1, 2, 3]);
    expect(catalog.wantToReadBookCount).toBe(5);
    expect(catalog.collectionBookCounts.get(1)).toBe(4);

    const catalogWithoutReadingLists = deriveShelfCatalog(
      {
        ...emptyServerShelves(),
        wantToReadSeriesIds: [10, 20, 10],
        readingLists: [],
        collections: [{ id: 1, title: 'All', promoted: false, seriesIds: [10, 40] }],
      },
      books,
    );
    expect(catalogWithoutReadingLists.distinctBookLibraryIds).toEqual([1, 2, 3]);
    expect(catalogWithoutReadingLists.wantToReadBookCount).toBe(5);
    expect(catalogWithoutReadingLists.collectionBookCounts.get(1)).toBe(4);
    expect(catalogWithoutReadingLists.readingListMemberships.size).toBe(0);
  });

  it('derives populated custom shelf counts, hides zero-EPUB custom shelves, and persists remoteItemCount', async () => {
    const books = [
      makeBook({ id: 'b1', libraryId: 1, seriesId: 10, chapterId: 101, title: 'Dune' }),
      makeBook({ id: 'b2', libraryId: 1, seriesId: 10, chapterId: 102, title: 'Dune Messiah' }),
      makeBook({ id: 'b3', libraryId: 2, seriesId: 20, chapterId: 201, title: 'Neuromancer' }),
    ];

    await saveServerLibraries(server.id, [
      { id: 1, name: 'Space Opera', type: 2 },
      { id: 2, name: 'Cyberpunk', type: 2 },
      { id: 3, name: 'Empty PDFs', type: 2 },
    ]);
    await saveReadingListShelves(server.id, [
      {
        id: 5,
        title: 'Mixed List',
        promoted: false,
        remoteItemCount: 8,
        items: [
          { order: 0, seriesId: 10, chapterId: 101 },
          { order: 1, seriesId: 10, chapterId: 999 },
        ],
      },
      {
        id: 6,
        title: 'Manga Only List',
        promoted: true,
        remoteItemCount: 4,
        items: [],
      },
    ]);
    await saveCollectionShelves(server.id, [
      {
        id: 8,
        title: 'Cyber Classics',
        promoted: false,
        remoteItemCount: 3,
        seriesIds: [20],
      },
      {
        id: 9,
        title: 'Zero EPUB Collection',
        promoted: false,
        remoteItemCount: 0,
        seriesIds: [],
      },
    ]);

    const snapshot = await getServerShelves(server.id);
    expect(snapshot.readingLists).toEqual([
      {
        id: 5,
        title: 'Mixed List',
        promoted: false,
        remoteItemCount: 8,
        items: [
          { order: 0, seriesId: 10, chapterId: 101 },
          { order: 1, seriesId: 10, chapterId: 999 },
        ],
      },
      {
        id: 6,
        title: 'Manga Only List',
        promoted: true,
        remoteItemCount: 4,
        items: [],
      },
    ]);
    expect(snapshot.collections).toEqual([
      {
        id: 8,
        title: 'Cyber Classics',
        promoted: false,
        remoteItemCount: 3,
        seriesIds: [20],
      },
      {
        id: 9,
        title: 'Zero EPUB Collection',
        promoted: false,
        remoteItemCount: 0,
        seriesIds: [],
      },
    ]);

    const catalog = deriveShelfCatalog(snapshot, books);
    expect([...catalog.bookCountByLibraryId.entries()]).toEqual([
      [1, 2],
      [2, 1],
    ]);
    expect(catalog.distinctBookLibraryIds).toEqual([1, 2]);
    expect(catalog.wantToReadBookCount).toBe(0);
    expect(
      deriveShelfCatalog({ ...snapshot, wantToReadSeriesIds: [10, 10, 999] }, books)
        .wantToReadBookCount,
    ).toBe(2);
    expect([...(catalog.readingListMemberships.get(5)?.entries() ?? [])]).toEqual([['b1', 0]]);
    expect(catalog.readingListMemberships.get(6)?.size).toBe(0);
    expect([...catalog.collectionBookCounts.entries()]).toEqual([
      [8, 1],
      [9, 0],
    ]);
  });

  it('diffs incoming shelf sections including remoteItemCount against previousSnapshot and preserves omitted sections on partial failures', async () => {
    const updateBrowserSpy = vi.spyOn(databaseModule, 'updateBrowserShelfData');

    const initial = await saveServerShelves(
      server.id,
      {
        libraries: [{ id: 1, name: 'Fiction', type: 2 }],
        wantToReadSeriesIds: [],
        readingLists: [
          {
            id: 5,
            title: 'Starter',
            promoted: false,
            remoteItemCount: 2,
            items: [{ order: 0, seriesId: 10, chapterId: 100 }],
          },
        ],
        collections: [
          { id: 8, title: 'Classics', promoted: true, remoteItemCount: 1, seriesIds: [10] },
        ],
      },
      emptyServerShelves(),
    );
    expect(initial.changed).toBe(true);
    expect(initial.snapshot.wantToReadSynced).toBe(true);
    expect(initial.snapshot.readingLists[0]?.remoteItemCount).toBe(2);
    expect(initial.snapshot.collections[0]?.remoteItemCount).toBe(1);
    expect(updateBrowserSpy).toHaveBeenCalledTimes(1);

    updateBrowserSpy.mockClear();

    // Unchanged refresh performs zero browser writes
    const second = await saveServerShelves(
      server.id,
      {
        libraries: [{ id: 1, name: 'Fiction', type: 2 }],
        wantToReadSeriesIds: [],
        readingLists: [
          {
            id: 5,
            title: 'Starter',
            promoted: false,
            remoteItemCount: 2,
            items: [{ order: 0, seriesId: 10, chapterId: 100 }],
          },
        ],
        collections: [
          { id: 8, title: 'Classics', promoted: true, remoteItemCount: 1, seriesIds: [10] },
        ],
      },
      initial.snapshot,
    );
    expect(second.changed).toBe(false);
    expect(updateBrowserSpy).not.toHaveBeenCalled();

    // Updating remoteItemCount (e.g. non-EPUB items added/removed remotely) persists the new count
    const countUpdated = await saveServerShelves(
      server.id,
      {
        libraries: [{ id: 1, name: 'Fiction', type: 2 }],
        wantToReadSeriesIds: [],
        readingLists: [
          {
            id: 5,
            title: 'Starter',
            promoted: false,
            remoteItemCount: 4,
            items: [{ order: 0, seriesId: 10, chapterId: 100 }],
          },
        ],
        collections: [
          { id: 8, title: 'Classics', promoted: true, remoteItemCount: 1, seriesIds: [10] },
        ],
      },
      initial.snapshot,
    );
    expect(countUpdated.changed).toBe(true);
    expect(updateBrowserSpy).toHaveBeenCalledTimes(1);

    // Partial failure (readingLists and collections undefined) keeps prior sections intact
    const partialFallback = await saveServerShelves(
      server.id,
      {
        libraries: [{ id: 1, name: 'Fiction', type: 2 }],
        wantToReadSeriesIds: [10],
      },
      countUpdated.snapshot,
    );
    expect(partialFallback.changed).toBe(true);
    expect(partialFallback.snapshot.wantToReadSeriesIds).toEqual([10]);
    expect(partialFallback.snapshot.readingLists).toEqual(countUpdated.snapshot.readingLists);
    expect(partialFallback.snapshot.collections).toEqual(countUpdated.snapshot.collections);
    expect(await getServerShelves(server.id)).toEqual(partialFallback.snapshot);
  });
});
