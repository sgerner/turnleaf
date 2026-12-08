import { Capacitor } from '@capacitor/core';
import type { capTask } from '@capacitor-community/sqlite';
import type { KavitaLibrary } from '../kavita/types';
import * as db from './database';
import type {
  BookRecord,
  BrowserStoredLibraryRow,
  BrowserStoredShelfItemRow,
  BrowserStoredShelfRow,
} from './database';

export interface StoredLibrary {
  id: number;
  name: string;
  type: number;
}

export interface StoredShelfItem {
  order: number;
  seriesId: number;
  chapterId: number;
}

export interface StoredReadingListShelf {
  id: number;
  title: string;
  promoted: boolean;
  remoteItemCount?: number;
  items: StoredShelfItem[];
}

export interface StoredCollectionShelf {
  id: number;
  title: string;
  promoted: boolean;
  remoteItemCount?: number;
  seriesIds: number[];
}

export interface ServerShelvesSnapshot {
  libraries: StoredLibrary[];
  wantToReadSynced: boolean;
  wantToReadSeriesIds: number[];
  readingLists: StoredReadingListShelf[];
  collections: StoredCollectionShelf[];
}

export function emptyServerShelves(): ServerShelvesSnapshot {
  return {
    libraries: [],
    wantToReadSynced: false,
    wantToReadSeriesIds: [],
    readingLists: [],
    collections: [],
  };
}

export function writersOfBook(book: Pick<BookRecord, 'author' | 'writers'>): string[] {
  if (book.writers && book.writers.length > 0) {
    return [...book.writers];
  }
  if (!book.author) return [];
  return [
    ...new Set(
      book.author
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

interface IndexedBook {
  readonly id: string;
  readonly index: number;
}

interface ReadingListBookIndex {
  readonly booksBySeries: ReadonlyMap<number, readonly IndexedBook[]>;
  readonly booksBySeriesAndChapter: ReadonlyMap<
    number,
    ReadonlyMap<number, readonly IndexedBook[]>
  >;
}

function computeReadingListBookOrderFromIndex(
  list: StoredReadingListShelf,
  index: ReadingListBookIndex,
): ReadonlyMap<string, number> {
  if (list.items.length === 0 || index.booksBySeries.size === 0) {
    return new Map<string, number>();
  }

  const chapterOrderBySeries = new Map<number, Map<number, number>>();
  const seriesFallbackOrder = new Map<number, number>();

  for (const item of list.items) {
    if (item.chapterId > 0) {
      const seriesChapters = index.booksBySeriesAndChapter.get(item.seriesId);
      if (!seriesChapters?.has(item.chapterId)) continue;
      let chapterOrders = chapterOrderBySeries.get(item.seriesId);
      if (!chapterOrders) {
        chapterOrders = new Map<number, number>();
        chapterOrderBySeries.set(item.seriesId, chapterOrders);
      }
      const existing = chapterOrders.get(item.chapterId);
      if (existing === undefined || item.order < existing) {
        chapterOrders.set(item.chapterId, item.order);
      }
    } else if (item.chapterId === 0) {
      const existing = seriesFallbackOrder.get(item.seriesId);
      if (existing === undefined || item.order < existing) {
        seriesFallbackOrder.set(item.seriesId, item.order);
      }
    }
  }

  const matched: Array<{ id: string; index: number; order: number }> = [];

  for (const [seriesId, chapterOrders] of chapterOrderBySeries) {
    const seriesChapters = index.booksBySeriesAndChapter.get(seriesId);
    if (!seriesChapters) continue;
    for (const [chapterId, order] of chapterOrders) {
      const chapterBooks = seriesChapters.get(chapterId);
      if (!chapterBooks) continue;
      for (const book of chapterBooks) {
        matched.push({ id: book.id, index: book.index, order });
      }
    }
  }

  for (const [seriesId, order] of seriesFallbackOrder) {
    if (chapterOrderBySeries.has(seriesId)) continue;
    const seriesBooks = index.booksBySeries.get(seriesId);
    if (!seriesBooks) continue;
    for (const book of seriesBooks) {
      matched.push({ id: book.id, index: book.index, order });
    }
  }

  if (matched.length === 0) return new Map<string, number>();
  if (matched.length > 1) {
    matched.sort((a, b) => a.index - b.index);
  }

  const bookOrder = new Map<string, number>();
  for (const entry of matched) {
    bookOrder.set(entry.id, entry.order);
  }
  return bookOrder;
}

export function computeReadingListBookOrder(
  list: StoredReadingListShelf | undefined,
  books: readonly Pick<BookRecord, 'id' | 'seriesId' | 'chapterId'>[],
): ReadonlyMap<string, number> {
  if (!list || list.items.length === 0 || books.length === 0) {
    return new Map<string, number>();
  }

  const requestedChapterOrderBySeries = new Map<number, Map<number, number>>();
  const seriesFallbackOrder = new Map<number, number>();

  for (const item of list.items) {
    if (item.chapterId > 0) {
      let chapterOrders = requestedChapterOrderBySeries.get(item.seriesId);
      if (!chapterOrders) {
        chapterOrders = new Map<number, number>();
        requestedChapterOrderBySeries.set(item.seriesId, chapterOrders);
      }
      const existing = chapterOrders.get(item.chapterId);
      if (existing === undefined || item.order < existing) {
        chapterOrders.set(item.chapterId, item.order);
      }
    } else if (item.chapterId === 0) {
      const existing = seriesFallbackOrder.get(item.seriesId);
      if (existing === undefined || item.order < existing) {
        seriesFallbackOrder.set(item.seriesId, item.order);
      }
    }
  }

  if (requestedChapterOrderBySeries.size === 0 && seriesFallbackOrder.size === 0) {
    return new Map<string, number>();
  }

  const seriesWithDirectChapterMatch = new Set<number>();
  let tentativeFallbackIdsBySeries: Map<number, string[]> | undefined;
  const bookOrder = new Map<string, number>();

  for (const book of books) {
    const requestedChapters = requestedChapterOrderBySeries.get(book.seriesId);
    const directOrder = book.chapterId > 0 ? requestedChapters?.get(book.chapterId) : undefined;
    if (directOrder !== undefined) {
      if (!seriesWithDirectChapterMatch.has(book.seriesId)) {
        seriesWithDirectChapterMatch.add(book.seriesId);
        const tentativeIds = tentativeFallbackIdsBySeries?.get(book.seriesId);
        if (tentativeIds) {
          for (const tentativeId of tentativeIds) {
            bookOrder.delete(tentativeId);
          }
          tentativeFallbackIdsBySeries?.delete(book.seriesId);
        }
      }
      bookOrder.set(book.id, directOrder);
    } else if (!seriesWithDirectChapterMatch.has(book.seriesId)) {
      const fallbackOrder = seriesFallbackOrder.get(book.seriesId);
      if (fallbackOrder !== undefined) {
        bookOrder.set(book.id, fallbackOrder);
        if (requestedChapters !== undefined) {
          if (!tentativeFallbackIdsBySeries) {
            tentativeFallbackIdsBySeries = new Map<number, string[]>();
          }
          let tentativeIds = tentativeFallbackIdsBySeries.get(book.seriesId);
          if (!tentativeIds) {
            tentativeIds = [];
            tentativeFallbackIdsBySeries.set(book.seriesId, tentativeIds);
          }
          tentativeIds.push(book.id);
        }
      }
    }
  }
  return bookOrder;
}

export interface DerivedShelfCatalog {
  readonly bookCountByLibraryId: ReadonlyMap<number, number>;
  readonly distinctBookLibraryIds: readonly number[];
  readonly wantToReadBookCount: number;
  readonly readingListMemberships: ReadonlyMap<number, ReadonlyMap<string, number>>;
  readonly collectionBookCounts: ReadonlyMap<number, number>;
}

export function deriveShelfCatalog(
  shelves: ServerShelvesSnapshot,
  books: readonly Pick<BookRecord, 'id' | 'libraryId' | 'seriesId' | 'chapterId'>[],
): DerivedShelfCatalog {
  const bookCountByLibraryId = new Map<number, number>();
  const hasReadingLists = shelves.readingLists.length > 0;
  const bookCountBySeriesId = hasReadingLists ? undefined : new Map<number, number>();
  const booksBySeries = hasReadingLists ? new Map<number, IndexedBook[]>() : undefined;
  const booksBySeriesAndChapter = hasReadingLists
    ? new Map<number, Map<number, IndexedBook[]>>()
    : undefined;

  for (let index = 0; index < books.length; index += 1) {
    const book = books[index]!;
    bookCountByLibraryId.set(book.libraryId, (bookCountByLibraryId.get(book.libraryId) ?? 0) + 1);
    if (booksBySeries && booksBySeriesAndChapter) {
      const indexedBook: IndexedBook = { id: book.id, index };
      let seriesBooks = booksBySeries.get(book.seriesId);
      if (!seriesBooks) {
        seriesBooks = [];
        booksBySeries.set(book.seriesId, seriesBooks);
      }
      seriesBooks.push(indexedBook);

      if (book.chapterId > 0) {
        let seriesChapters = booksBySeriesAndChapter.get(book.seriesId);
        if (!seriesChapters) {
          seriesChapters = new Map<number, IndexedBook[]>();
          booksBySeriesAndChapter.set(book.seriesId, seriesChapters);
        }
        let chapterBooks = seriesChapters.get(book.chapterId);
        if (!chapterBooks) {
          chapterBooks = [];
          seriesChapters.set(book.chapterId, chapterBooks);
        }
        chapterBooks.push(indexedBook);
      }
    } else if (bookCountBySeriesId) {
      bookCountBySeriesId.set(book.seriesId, (bookCountBySeriesId.get(book.seriesId) ?? 0) + 1);
    }
  }

  const distinctBookLibraryIds = [...bookCountByLibraryId.keys()].sort((a, b) => a - b);
  const getSeriesBookCount = (seriesId: number): number =>
    booksBySeries
      ? (booksBySeries.get(seriesId)?.length ?? 0)
      : (bookCountBySeriesId?.get(seriesId) ?? 0);

  let wantToReadBookCount = 0;
  for (const seriesId of new Set(shelves.wantToReadSeriesIds)) {
    wantToReadBookCount += getSeriesBookCount(seriesId);
  }

  const readingListMemberships = new Map<number, ReadonlyMap<string, number>>();
  if (booksBySeries && booksBySeriesAndChapter) {
    const bookIndex: ReadingListBookIndex = { booksBySeries, booksBySeriesAndChapter };
    for (const list of shelves.readingLists) {
      readingListMemberships.set(list.id, computeReadingListBookOrderFromIndex(list, bookIndex));
    }
  }

  const collectionBookCounts = new Map<number, number>();
  for (const collection of shelves.collections) {
    let count = 0;
    for (const seriesId of new Set(collection.seriesIds)) {
      count += getSeriesBookCount(seriesId);
    }
    collectionBookCounts.set(collection.id, count);
  }
  return {
    bookCountByLibraryId,
    distinctBookLibraryIds,
    wantToReadBookCount,
    readingListMemberships,
    collectionBookCounts,
  };
}

function hasDatabaseShelfSupport(): boolean {
  try {
    return (
      typeof db.readBrowserShelfData === 'function' &&
      typeof db.updateBrowserShelfData === 'function' &&
      typeof db.runNativeShelfTransaction === 'function' &&
      typeof db.runNativeShelfQuery === 'function'
    );
  } catch {
    return false;
  }
}

function normalizeStoredLibraries(libraries: readonly KavitaLibrary[]): StoredLibrary[] {
  const seen = new Set<number>();
  const normalized: StoredLibrary[] = [];
  for (const library of libraries) {
    if (seen.has(library.id)) continue;
    seen.add(library.id);
    const trimmed = library.name?.trim() ?? '';
    normalized.push({
      id: library.id,
      name: trimmed || `Library ${library.id}`,
      type: library.type,
    });
  }
  return normalized.sort((a, b) => a.id - b.id);
}

type ShelfKind = BrowserStoredShelfRow['kind'];

export interface ServerShelvesUpdate {
  libraries?: readonly KavitaLibrary[] | undefined;
  wantToReadSeriesIds?: readonly number[] | undefined;
  readingLists?: readonly StoredReadingListShelf[] | undefined;
  collections?: readonly StoredCollectionShelf[] | undefined;
}

const MAX_SHELF_SQL_PARAMETERS = 800;
const LIBRARY_CHUNK_ROWS = Math.floor(MAX_SHELF_SQL_PARAMETERS / 4);
const SHELF_CHUNK_ROWS = Math.floor(MAX_SHELF_SQL_PARAMETERS / 8);
const SHELF_ITEM_CHUNK_ROWS = Math.floor(MAX_SHELF_SQL_PARAMETERS / 4);

export const GET_SERVER_LIBRARIES_SQL =
  'SELECT library_id, name, library_type FROM server_libraries WHERE server_id=? ORDER BY library_id';

export const GET_SERVER_SHELVES_SQL = `SELECT id, server_id, kind, remote_id, title, promoted, sort_order, updated_at
       FROM shelves WHERE server_id=? ORDER BY kind, sort_order`;

export const GET_SERVER_SHELF_ITEMS_SQL = `SELECT shelf_items.shelf_id, shelf_items.item_order, shelf_items.series_id, shelf_items.chapter_id
       FROM shelves INNER JOIN shelf_items ON shelf_items.shelf_id=shelves.id
       WHERE shelves.server_id=?
       ORDER BY shelves.kind, shelves.sort_order, shelves.rowid, shelf_items.item_order`;

function chunkRows<T>(rows: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < rows.length; index += chunkSize) {
    chunks.push(rows.slice(index, index + chunkSize));
  }
  return chunks;
}

function normalizeReadingListItemsForStorage(
  items: readonly StoredShelfItem[],
): BrowserStoredShelfItemRow[] {
  const sorted = [...items].sort((a, b) => a.order - b.order);
  const seen = new Set<string>();
  const deduped: BrowserStoredShelfItemRow[] = [];
  for (const item of sorted) {
    const key = `${item.order}:${item.seriesId}:${item.chapterId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      order: item.order,
      seriesId: item.seriesId,
      chapterId: item.chapterId,
    });
  }
  return deduped;
}

const SHELF_REMOTE_COUNT_PATTERN = /#count=(\d+)$/;

function normalizeRemoteItemCount(remoteItemCount?: number): number | undefined {
  return typeof remoteItemCount === 'number' &&
    Number.isSafeInteger(remoteItemCount) &&
    remoteItemCount >= 0
    ? remoteItemCount
    : undefined;
}

function encodeShelfUpdatedAt(now: string, remoteItemCount?: number): string {
  const normalizedCount = normalizeRemoteItemCount(remoteItemCount);
  if (normalizedCount !== undefined) {
    return `${now}#count=${normalizedCount}`;
  }
  return now;
}

function decodeShelfRemoteItemCount(updatedAt: string): number | undefined {
  const match = SHELF_REMOTE_COUNT_PATTERN.exec(updatedAt);
  if (!match?.[1]) return undefined;
  return normalizeRemoteItemCount(Number(match[1]));
}

function normalizeReadingListShelvesForSnapshot(
  lists: readonly StoredReadingListShelf[],
): StoredReadingListShelf[] {
  return lists.map((list) => {
    const remoteItemCount = normalizeRemoteItemCount(list.remoteItemCount);
    const entry: StoredReadingListShelf = {
      id: list.id,
      title: list.title,
      promoted: list.promoted,
      items: normalizeReadingListItemsForStorage(list.items),
    };
    if (remoteItemCount !== undefined) entry.remoteItemCount = remoteItemCount;
    return entry;
  });
}

function normalizeCollectionShelvesForSnapshot(
  collections: readonly StoredCollectionShelf[],
): StoredCollectionShelf[] {
  return collections.map((collection) => {
    const remoteItemCount = normalizeRemoteItemCount(collection.remoteItemCount);
    const entry: StoredCollectionShelf = {
      id: collection.id,
      title: collection.title,
      promoted: collection.promoted,
      seriesIds: [...new Set(collection.seriesIds)],
    };
    if (remoteItemCount !== undefined) entry.remoteItemCount = remoteItemCount;
    return entry;
  });
}

function numberArraysEqual(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function librariesEqual(left: readonly StoredLibrary[], right: readonly StoredLibrary[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.id !== b.id || a.name !== b.name || a.type !== b.type) return false;
  }
  return true;
}

function readingListsEqual(
  left: readonly StoredReadingListShelf[],
  right: readonly StoredReadingListShelf[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.promoted !== b.promoted ||
      a.remoteItemCount !== b.remoteItemCount ||
      a.items.length !== b.items.length
    ) {
      return false;
    }
    for (let itemIndex = 0; itemIndex < a.items.length; itemIndex += 1) {
      const leftItem = a.items[itemIndex]!;
      const rightItem = b.items[itemIndex]!;
      if (
        leftItem.order !== rightItem.order ||
        leftItem.seriesId !== rightItem.seriesId ||
        leftItem.chapterId !== rightItem.chapterId
      ) {
        return false;
      }
    }
  }
  return true;
}

function collectionsEqual(
  left: readonly StoredCollectionShelf[],
  right: readonly StoredCollectionShelf[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.promoted !== b.promoted ||
      a.remoteItemCount !== b.remoteItemCount ||
      !numberArraysEqual(a.seriesIds, b.seriesIds)
    ) {
      return false;
    }
  }
  return true;
}

function toWantToReadRow(
  serverId: string,
  uniqueSeriesIds: readonly number[],
  now: string,
): BrowserStoredShelfRow {
  return {
    id: `${serverId}:want-to-read`,
    serverId,
    kind: 'want-to-read',
    remoteId: 0,
    title: 'Want to Read',
    promoted: false,
    sortOrder: 0,
    updatedAt: now,
    items: uniqueSeriesIds.map((seriesId, index) => ({
      order: index,
      seriesId,
      chapterId: 0,
    })),
  };
}

function toReadingListRows(
  serverId: string,
  lists: readonly StoredReadingListShelf[],
  now: string,
): BrowserStoredShelfRow[] {
  return lists.map((list, index) => ({
    id: `${serverId}:reading-list:${list.id}`,
    serverId,
    kind: 'reading-list',
    remoteId: list.id,
    title: list.title,
    promoted: list.promoted,
    sortOrder: index,
    updatedAt: encodeShelfUpdatedAt(now, list.remoteItemCount),
    items: normalizeReadingListItemsForStorage(list.items),
  }));
}

function toCollectionRows(
  serverId: string,
  collections: readonly StoredCollectionShelf[],
  now: string,
): BrowserStoredShelfRow[] {
  return collections.map((collection, index) => ({
    id: `${serverId}:collection:${collection.id}`,
    serverId,
    kind: 'collection',
    remoteId: collection.id,
    title: collection.title,
    promoted: collection.promoted,
    sortOrder: index,
    updatedAt: encodeShelfUpdatedAt(now, collection.remoteItemCount),
    items: [...new Set(collection.seriesIds)].map((seriesId, itemIndex) => ({
      order: itemIndex,
      seriesId,
      chapterId: 0,
    })),
  }));
}

function buildLibraryWriteTasks(serverId: string, normalized: readonly StoredLibrary[]): capTask[] {
  const tasks: capTask[] = [
    {
      statement: 'DELETE FROM server_libraries WHERE server_id=?',
      values: [serverId],
    },
  ];
  for (const chunk of chunkRows(normalized, LIBRARY_CHUNK_ROWS)) {
    const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ');
    const values: unknown[] = [];
    for (const item of chunk) {
      values.push(serverId, item.id, item.name, item.type);
    }
    tasks.push({
      statement: `INSERT INTO server_libraries (server_id, library_id, name, library_type) VALUES ${placeholders}`,
      values,
    });
  }
  return tasks;
}

function buildShelvesWriteTasks(
  serverId: string,
  kinds: readonly ShelfKind[],
  rows: readonly BrowserStoredShelfRow[],
): capTask[] {
  if (kinds.length === 0) return [];
  const tasks: capTask[] = [
    kinds.length === 1
      ? {
          statement: 'DELETE FROM shelves WHERE server_id=? AND kind=?',
          values: [serverId, kinds[0]!],
        }
      : {
          statement: `DELETE FROM shelves WHERE server_id=? AND kind IN (${kinds.map(() => '?').join(', ')})`,
          values: [serverId, ...kinds],
        },
  ];

  for (const chunk of chunkRows(rows, SHELF_CHUNK_ROWS)) {
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const values: unknown[] = [];
    for (const shelf of chunk) {
      values.push(
        shelf.id,
        serverId,
        shelf.kind,
        shelf.remoteId,
        shelf.title,
        shelf.promoted ? 1 : 0,
        shelf.sortOrder,
        shelf.updatedAt,
      );
    }
    tasks.push({
      statement: `INSERT INTO shelves
        (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
        VALUES ${placeholders}`,
      values,
    });
  }

  const flatItems: Array<{
    shelfId: string;
    order: number;
    seriesId: number;
    chapterId: number;
  }> = [];
  for (const shelf of rows) {
    for (const item of shelf.items) {
      flatItems.push({
        shelfId: shelf.id,
        order: item.order,
        seriesId: item.seriesId,
        chapterId: item.chapterId,
      });
    }
  }

  for (const chunk of chunkRows(flatItems, SHELF_ITEM_CHUNK_ROWS)) {
    const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ');
    const values: unknown[] = [];
    for (const item of chunk) {
      values.push(item.shelfId, item.order, item.seriesId, item.chapterId);
    }
    tasks.push({
      statement: `INSERT INTO shelf_items
        (shelf_id, item_order, series_id, chapter_id)
        VALUES ${placeholders}
        ON CONFLICT(shelf_id, item_order, series_id, chapter_id) DO NOTHING`,
      values,
    });
  }

  return tasks;
}

export async function saveServerShelves(
  serverId: string,
  update: ServerShelvesUpdate,
  previousSnapshot: ServerShelvesSnapshot | null = null,
): Promise<{ snapshot: ServerShelvesSnapshot; changed: boolean }> {
  const baseline = previousSnapshot ?? emptyServerShelves();

  const nextLibraries =
    update.libraries !== undefined
      ? normalizeStoredLibraries(update.libraries)
      : baseline.libraries;
  const nextWantToReadSeriesIds =
    update.wantToReadSeriesIds !== undefined
      ? [...new Set(update.wantToReadSeriesIds)]
      : baseline.wantToReadSeriesIds;
  const nextWantToReadSynced =
    update.wantToReadSeriesIds !== undefined ? true : baseline.wantToReadSynced;
  const nextReadingLists =
    update.readingLists !== undefined
      ? normalizeReadingListShelvesForSnapshot(update.readingLists)
      : baseline.readingLists;
  const nextCollections =
    update.collections !== undefined
      ? normalizeCollectionShelvesForSnapshot(update.collections)
      : baseline.collections;

  const librariesChanged =
    update.libraries !== undefined &&
    (previousSnapshot === null || !librariesEqual(previousSnapshot.libraries, nextLibraries));
  const wantToReadChanged =
    update.wantToReadSeriesIds !== undefined &&
    (previousSnapshot === null ||
      !previousSnapshot.wantToReadSynced ||
      !numberArraysEqual(previousSnapshot.wantToReadSeriesIds, nextWantToReadSeriesIds));
  const readingListsChanged =
    update.readingLists !== undefined &&
    (previousSnapshot === null ||
      !readingListsEqual(previousSnapshot.readingLists, nextReadingLists));
  const collectionsChanged =
    update.collections !== undefined &&
    (previousSnapshot === null || !collectionsEqual(previousSnapshot.collections, nextCollections));

  const changedKinds: ShelfKind[] = [];
  if (wantToReadChanged) changedKinds.push('want-to-read');
  if (readingListsChanged) changedKinds.push('reading-list');
  if (collectionsChanged) changedKinds.push('collection');

  if (!librariesChanged && changedKinds.length === 0) {
    return {
      snapshot: previousSnapshot ?? {
        libraries: nextLibraries,
        wantToReadSynced: nextWantToReadSynced,
        wantToReadSeriesIds: nextWantToReadSeriesIds,
        readingLists: nextReadingLists,
        collections: nextCollections,
      },
      changed: false,
    };
  }

  const nextSnapshot: ServerShelvesSnapshot = {
    libraries: nextLibraries,
    wantToReadSynced: nextWantToReadSynced,
    wantToReadSeriesIds: nextWantToReadSeriesIds,
    readingLists: nextReadingLists,
    collections: nextCollections,
  };

  if (!hasDatabaseShelfSupport()) {
    return { snapshot: nextSnapshot, changed: true };
  }

  const now = new Date().toISOString();
  const changedShelfRows: BrowserStoredShelfRow[] = [];
  if (wantToReadChanged) {
    changedShelfRows.push(toWantToReadRow(serverId, nextWantToReadSeriesIds, now));
  }
  if (readingListsChanged) {
    changedShelfRows.push(...toReadingListRows(serverId, nextReadingLists, now));
  }
  if (collectionsChanged) {
    changedShelfRows.push(...toCollectionRows(serverId, nextCollections, now));
  }

  if (!Capacitor.isNativePlatform()) {
    const changedKindSet = new Set<ShelfKind>(changedKinds);
    db.updateBrowserShelfData(serverId, (current) => ({
      ...(librariesChanged
        ? {
            libraries: nextLibraries.map((item): BrowserStoredLibraryRow => ({
              libraryId: item.id,
              name: item.name,
              type: item.type,
            })),
          }
        : {}),
      ...(changedKinds.length > 0
        ? {
            shelves: [
              ...current.shelves.filter((shelf) => !changedKindSet.has(shelf.kind)),
              ...changedShelfRows,
            ],
          }
        : {}),
    }));
    return { snapshot: nextSnapshot, changed: true };
  }

  const tasks: capTask[] = [
    ...(librariesChanged ? buildLibraryWriteTasks(serverId, nextLibraries) : []),
    ...buildShelvesWriteTasks(serverId, changedKinds, changedShelfRows),
  ];
  await db.runNativeShelfTransaction(tasks);
  return { snapshot: nextSnapshot, changed: true };
}

function areStoredLibrariesEqual(
  left: readonly BrowserStoredLibraryRow[],
  right: readonly BrowserStoredLibraryRow[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.libraryId !== b.libraryId || a.name !== b.name || a.type !== b.type) {
      return false;
    }
  }
  return true;
}

function areStoredShelfItemsEqual(
  left: readonly BrowserStoredShelfItemRow[],
  right: readonly BrowserStoredShelfItemRow[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.order !== b.order || a.seriesId !== b.seriesId || a.chapterId !== b.chapterId) {
      return false;
    }
  }
  return true;
}

function areStoredShelvesEqual(
  left: readonly BrowserStoredShelfRow[],
  right: readonly BrowserStoredShelfRow[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.remoteId !== b.remoteId ||
      a.title !== b.title ||
      a.promoted !== b.promoted ||
      a.sortOrder !== b.sortOrder ||
      decodeShelfRemoteItemCount(a.updatedAt) !== decodeShelfRemoteItemCount(b.updatedAt) ||
      !areStoredShelfItemsEqual(a.items, b.items)
    ) {
      return false;
    }
  }
  return true;
}

export async function saveServerLibraries(
  serverId: string,
  libraries: readonly KavitaLibrary[],
): Promise<boolean> {
  if (!hasDatabaseShelfSupport()) return false;
  const normalized = normalizeStoredLibraries(libraries);
  const nextRows = normalized.map((item): BrowserStoredLibraryRow => ({
    libraryId: item.id,
    name: item.name,
    type: item.type,
  }));
  if (!Capacitor.isNativePlatform()) {
    const current = db.readBrowserShelfData(serverId);
    if (areStoredLibrariesEqual(current.libraries, nextRows)) return false;
    const result = db.updateBrowserShelfData(serverId, (latest) => {
      if (areStoredLibrariesEqual(latest.libraries, nextRows)) return undefined;
      return { libraries: nextRows };
    });
    return result !== false;
  }

  const existingRows = await db.runNativeShelfQuery(GET_SERVER_LIBRARIES_SQL, [serverId]);
  const existingLibraries: BrowserStoredLibraryRow[] = existingRows.map((row) => ({
    libraryId: Number(row.library_id),
    name: String(row.name ?? ''),
    type: Number(row.library_type ?? 0),
  }));
  if (areStoredLibrariesEqual(existingLibraries, nextRows)) return false;

  await db.runNativeShelfTransaction(buildLibraryWriteTasks(serverId, normalized));
  return true;
}

async function replaceShelvesByKind(
  serverId: string,
  kind: ShelfKind,
  rows: readonly BrowserStoredShelfRow[],
): Promise<boolean> {
  if (!hasDatabaseShelfSupport()) return false;
  if (!Capacitor.isNativePlatform()) {
    const current = db.readBrowserShelfData(serverId);
    const currentKindRows = current.shelves.filter((shelf) => shelf.kind === kind);
    if (areStoredShelvesEqual(currentKindRows, rows)) return false;
    const result = db.updateBrowserShelfData(serverId, (latest) => {
      const latestKindRows = latest.shelves.filter((shelf) => shelf.kind === kind);
      if (areStoredShelvesEqual(latestKindRows, rows)) return undefined;
      return {
        shelves: [...latest.shelves.filter((shelf) => shelf.kind !== kind), ...rows],
      };
    });
    return result !== false;
  }

  const [existingShelfRows, existingItemRows] = await Promise.all([
    db.runNativeShelfQuery(
      `SELECT id, remote_id, title, promoted, sort_order, updated_at
       FROM shelves
       WHERE server_id = ? AND kind = ?
       ORDER BY sort_order ASC, id ASC`,
      [serverId, kind],
    ),
    db.runNativeShelfQuery(
      `SELECT si.shelf_id, si.item_order, si.series_id, si.chapter_id
       FROM shelf_items si
       INNER JOIN shelves s ON s.id = si.shelf_id
       WHERE s.server_id = ? AND s.kind = ?
       ORDER BY si.shelf_id ASC, si.item_order ASC, si.series_id ASC, si.chapter_id ASC`,
      [serverId, kind],
    ),
  ]);
  const itemsByShelfId = new Map<string, BrowserStoredShelfItemRow[]>();
  for (const row of existingItemRows) {
    const shelfId = String(row.shelf_id ?? '');
    if (!shelfId) continue;
    const list = itemsByShelfId.get(shelfId) ?? [];
    list.push({
      order: Number(row.item_order ?? 0),
      seriesId: Number(row.series_id ?? 0),
      chapterId: Number(row.chapter_id ?? 0),
    });
    itemsByShelfId.set(shelfId, list);
  }
  const existingShelves: BrowserStoredShelfRow[] = existingShelfRows.map((row) => {
    const id = String(row.id ?? '');
    return {
      id,
      serverId,
      kind,
      remoteId: Number(row.remote_id ?? 0),
      title: String(row.title ?? ''),
      promoted: Number(row.promoted ?? 0) === 1,
      sortOrder: Number(row.sort_order ?? 0),
      updatedAt: String(row.updated_at ?? ''),
      items: itemsByShelfId.get(id) ?? [],
    };
  });
  if (areStoredShelvesEqual(existingShelves, rows)) return false;

  await db.runNativeShelfTransaction(buildShelvesWriteTasks(serverId, [kind], rows));
  return true;
}

export async function saveWantToReadShelf(
  serverId: string,
  seriesIds: readonly number[],
): Promise<boolean> {
  const uniqueSeriesIds = [...new Set(seriesIds)];
  const now = new Date().toISOString();
  return replaceShelvesByKind(serverId, 'want-to-read', [
    toWantToReadRow(serverId, uniqueSeriesIds, now),
  ]);
}

export async function saveReadingListShelves(
  serverId: string,
  lists: readonly StoredReadingListShelf[],
): Promise<boolean> {
  const now = new Date().toISOString();
  return replaceShelvesByKind(serverId, 'reading-list', toReadingListRows(serverId, lists, now));
}

export async function saveCollectionShelves(
  serverId: string,
  collections: readonly StoredCollectionShelf[],
): Promise<boolean> {
  const now = new Date().toISOString();
  return replaceShelvesByKind(serverId, 'collection', toCollectionRows(serverId, collections, now));
}

function buildSnapshot(
  libraries: readonly BrowserStoredLibraryRow[],
  shelves: readonly BrowserStoredShelfRow[],
): ServerShelvesSnapshot {
  const sortedLibraries: StoredLibrary[] = [...libraries]
    .sort((a, b) => a.libraryId - b.libraryId)
    .map((row) => ({
      id: row.libraryId,
      name: row.name,
      type: row.type,
    }));

  const wantToReadRow = shelves.find((row) => row.kind === 'want-to-read');
  const wantToReadSeriesIds = wantToReadRow
    ? [...new Set(wantToReadRow.items.map((item) => item.seriesId))]
    : [];

  const readingLists: StoredReadingListShelf[] = shelves
    .filter((row) => row.kind === 'reading-list')
    .sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title))
    .map((row) => {
      const remoteItemCount = decodeShelfRemoteItemCount(row.updatedAt);
      const entry: StoredReadingListShelf = {
        id: row.remoteId,
        title: row.title,
        promoted: row.promoted,
        items: normalizeReadingListItemsForStorage(row.items),
      };
      if (remoteItemCount !== undefined) entry.remoteItemCount = remoteItemCount;
      return entry;
    });

  const collections: StoredCollectionShelf[] = shelves
    .filter((row) => row.kind === 'collection')
    .sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title))
    .map((row) => {
      const remoteItemCount = decodeShelfRemoteItemCount(row.updatedAt);
      const entry: StoredCollectionShelf = {
        id: row.remoteId,
        title: row.title,
        promoted: row.promoted,
        seriesIds: [...new Set(row.items.map((item) => item.seriesId))],
      };
      if (remoteItemCount !== undefined) entry.remoteItemCount = remoteItemCount;
      return entry;
    });

  return {
    libraries: sortedLibraries,
    wantToReadSynced: Boolean(wantToReadRow),
    wantToReadSeriesIds,
    readingLists,
    collections,
  };
}

export async function getServerShelves(serverId: string): Promise<ServerShelvesSnapshot> {
  if (!hasDatabaseShelfSupport()) return emptyServerShelves();
  if (!Capacitor.isNativePlatform()) {
    const { libraries, shelves } = db.readBrowserShelfData(serverId);
    return buildSnapshot(libraries, shelves);
  }

  const [libraryRows, shelfRows, itemRows] = await Promise.all([
    db.runNativeShelfQuery(GET_SERVER_LIBRARIES_SQL, [serverId]),
    db.runNativeShelfQuery(GET_SERVER_SHELVES_SQL, [serverId]),
    db.runNativeShelfQuery(GET_SERVER_SHELF_ITEMS_SQL, [serverId]),
  ]);

  const itemsByShelfId = new Map<string, BrowserStoredShelfItemRow[]>();
  for (const row of itemRows) {
    const shelfId = String(row.shelf_id);
    const list = itemsByShelfId.get(shelfId) ?? [];
    list.push({
      order: Number(row.item_order),
      seriesId: Number(row.series_id),
      chapterId: Number(row.chapter_id),
    });
    itemsByShelfId.set(shelfId, list);
  }

  const libraries: BrowserStoredLibraryRow[] = libraryRows.map((row) => ({
    libraryId: Number(row.library_id),
    name: String(row.name),
    type: Number(row.library_type ?? 2),
  }));

  const shelves: BrowserStoredShelfRow[] = shelfRows.map((row) => {
    const shelfId = String(row.id);
    const kind = String(row.kind);
    return {
      id: shelfId,
      serverId: String(row.server_id),
      kind:
        kind === 'reading-list' || kind === 'collection'
          ? kind
          : ('want-to-read' as BrowserStoredShelfRow['kind']),
      remoteId: Number(row.remote_id),
      title: String(row.title),
      promoted: Number(row.promoted ?? 0) !== 0,
      sortOrder: Number(row.sort_order ?? 0),
      updatedAt: String(row.updated_at ?? ''),
      items: itemsByShelfId.get(shelfId) ?? [],
    };
  });

  return buildSnapshot(libraries, shelves);
}
