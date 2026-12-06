// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  getServerShelves,
  saveCollectionShelves,
  saveReadingListShelves,
  saveServerLibraries,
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
});
