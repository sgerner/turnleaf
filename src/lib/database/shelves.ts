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

export function computeReadingListBookOrder(
  list: StoredReadingListShelf | undefined,
  books: readonly Pick<BookRecord, 'id' | 'seriesId' | 'chapterId'>[],
): ReadonlyMap<string, number> {
  if (!list) return new Map<string, number>();
  const catalogSeriesChapters = new Set(books.map((book) => `${book.seriesId}:${book.chapterId}`));
  const chapterOrder = new Map<string, number>();
  const seriesWithDirectChapterMatch = new Set<number>();
  const seriesFallbackOrder = new Map<number, number>();

  for (const item of list.items) {
    if (item.chapterId > 0) {
      const chapterKey = `${item.seriesId}:${item.chapterId}`;
      if (catalogSeriesChapters.has(chapterKey)) {
        seriesWithDirectChapterMatch.add(item.seriesId);
        const existing = chapterOrder.get(chapterKey);
        if (existing === undefined || item.order < existing) {
          chapterOrder.set(chapterKey, item.order);
        }
      }
    } else if (item.chapterId === 0) {
      const existing = seriesFallbackOrder.get(item.seriesId);
      if (existing === undefined || item.order < existing) {
        seriesFallbackOrder.set(item.seriesId, item.order);
      }
    }
  }

  const bookOrder = new Map<string, number>();
  for (const book of books) {
    const directOrder = chapterOrder.get(`${book.seriesId}:${book.chapterId}`);
    if (directOrder !== undefined) {
      bookOrder.set(book.id, directOrder);
    } else if (!seriesWithDirectChapterMatch.has(book.seriesId)) {
      const fallbackOrder = seriesFallbackOrder.get(book.seriesId);
      if (fallbackOrder !== undefined) {
        bookOrder.set(book.id, fallbackOrder);
      }
    }
  }
  return bookOrder;
}

export interface DerivedShelfCatalog {
  readonly bookCountByLibraryId: ReadonlyMap<number, number>;
  readonly distinctBookLibraryIds: readonly number[];
  readonly readingListMemberships: ReadonlyMap<number, ReadonlyMap<string, number>>;
  readonly collectionBookCounts: ReadonlyMap<number, number>;
}

export function deriveShelfCatalog(
  shelves: ServerShelvesSnapshot,
  books: readonly Pick<BookRecord, 'id' | 'libraryId' | 'seriesId' | 'chapterId'>[],
): DerivedShelfCatalog {
  const bookCountByLibraryId = new Map<number, number>();
  const bookCountBySeriesId = new Map<number, number>();
  for (const book of books) {
    bookCountByLibraryId.set(book.libraryId, (bookCountByLibraryId.get(book.libraryId) ?? 0) + 1);
    bookCountBySeriesId.set(book.seriesId, (bookCountBySeriesId.get(book.seriesId) ?? 0) + 1);
  }
  const distinctBookLibraryIds = [...bookCountByLibraryId.keys()].sort((a, b) => a - b);
  const readingListMemberships = new Map<number, ReadonlyMap<string, number>>();
  for (const list of shelves.readingLists) {
    readingListMemberships.set(list.id, computeReadingListBookOrder(list, books));
  }
  const collectionBookCounts = new Map<number, number>();
  for (const collection of shelves.collections) {
    let count = 0;
    for (const seriesId of new Set(collection.seriesIds)) {
      count += bookCountBySeriesId.get(seriesId) ?? 0;
    }
    collectionBookCounts.set(collection.id, count);
  }
  return {
    bookCountByLibraryId,
    distinctBookLibraryIds,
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
  return normalized;
}

export async function saveServerLibraries(
  serverId: string,
  libraries: readonly KavitaLibrary[],
): Promise<void> {
  if (!hasDatabaseShelfSupport()) return;
  const normalized = normalizeStoredLibraries(libraries);
  if (!Capacitor.isNativePlatform()) {
    db.updateBrowserShelfData(serverId, () => ({
      libraries: normalized.map((item): BrowserStoredLibraryRow => ({
        libraryId: item.id,
        name: item.name,
        type: item.type,
      })),
    }));
    return;
  }

  const tasks: capTask[] = [
    {
      statement: 'DELETE FROM server_libraries WHERE server_id=?',
      values: [serverId],
    },
    ...normalized.map((item): capTask => ({
      statement:
        'INSERT INTO server_libraries (server_id, library_id, name, library_type) VALUES (?, ?, ?, ?)',
      values: [serverId, item.id, item.name, item.type],
    })),
  ];
  await db.runNativeShelfTransaction(tasks);
}

async function replaceShelvesByKind(
  serverId: string,
  kind: 'want-to-read' | 'reading-list' | 'collection',
  rows: readonly BrowserStoredShelfRow[],
): Promise<void> {
  if (!hasDatabaseShelfSupport()) return;
  if (!Capacitor.isNativePlatform()) {
    db.updateBrowserShelfData(serverId, (current) => ({
      shelves: [...current.shelves.filter((shelf) => shelf.kind !== kind), ...rows],
    }));
    return;
  }

  const tasks: capTask[] = [
    {
      statement: 'DELETE FROM shelves WHERE server_id=? AND kind=?',
      values: [serverId, kind],
    },
  ];
  for (const shelf of rows) {
    tasks.push({
      statement: `INSERT INTO shelves
        (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      values: [
        shelf.id,
        serverId,
        shelf.kind,
        shelf.remoteId,
        shelf.title,
        shelf.promoted ? 1 : 0,
        shelf.sortOrder,
        shelf.updatedAt,
      ],
    });
    for (const item of shelf.items) {
      tasks.push({
        statement: `INSERT INTO shelf_items
          (shelf_id, item_order, series_id, chapter_id)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(shelf_id, item_order, series_id, chapter_id) DO NOTHING`,
        values: [shelf.id, item.order, item.seriesId, item.chapterId],
      });
    }
  }
  await db.runNativeShelfTransaction(tasks);
}

export async function saveWantToReadShelf(
  serverId: string,
  seriesIds: readonly number[],
): Promise<void> {
  const uniqueSeriesIds = [...new Set(seriesIds)];
  const now = new Date().toISOString();
  const items: BrowserStoredShelfItemRow[] = uniqueSeriesIds.map((seriesId, index) => ({
    order: index,
    seriesId,
    chapterId: 0,
  }));
  await replaceShelvesByKind(serverId, 'want-to-read', [
    {
      id: `${serverId}:want-to-read`,
      serverId,
      kind: 'want-to-read',
      remoteId: 0,
      title: 'Want to Read',
      promoted: false,
      sortOrder: 0,
      updatedAt: now,
      items,
    },
  ]);
}

const SHELF_REMOTE_COUNT_PATTERN = /#count=(\d+)$/;

function encodeShelfUpdatedAt(now: string, remoteItemCount?: number): string {
  if (
    typeof remoteItemCount === 'number' &&
    Number.isInteger(remoteItemCount) &&
    remoteItemCount >= 0
  ) {
    return `${now}#count=${remoteItemCount}`;
  }
  return now;
}

function decodeShelfRemoteItemCount(updatedAt: string): number | undefined {
  const match = SHELF_REMOTE_COUNT_PATTERN.exec(updatedAt);
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export async function saveReadingListShelves(
  serverId: string,
  lists: readonly StoredReadingListShelf[],
): Promise<void> {
  const now = new Date().toISOString();
  const rows: BrowserStoredShelfRow[] = lists.map((list, index) => ({
    id: `${serverId}:reading-list:${list.id}`,
    serverId,
    kind: 'reading-list',
    remoteId: list.id,
    title: list.title,
    promoted: list.promoted,
    sortOrder: index,
    updatedAt: encodeShelfUpdatedAt(now, list.remoteItemCount),
    items: [...list.items].sort((a, b) => a.order - b.order),
  }));
  await replaceShelvesByKind(serverId, 'reading-list', rows);
}

export async function saveCollectionShelves(
  serverId: string,
  collections: readonly StoredCollectionShelf[],
): Promise<void> {
  const now = new Date().toISOString();
  const rows: BrowserStoredShelfRow[] = collections.map((collection, index) => ({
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
  await replaceShelvesByKind(serverId, 'collection', rows);
}

function buildSnapshot(
  libraries: readonly BrowserStoredLibraryRow[],
  shelves: readonly BrowserStoredShelfRow[],
): ServerShelvesSnapshot {
  const sortedLibraries: StoredLibrary[] = libraries.map((row) => ({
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
        items: [...row.items].sort((a, b) => a.order - b.order),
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
    db.runNativeShelfQuery(
      'SELECT library_id, name, library_type FROM server_libraries WHERE server_id=? ORDER BY rowid',
      [serverId],
    ),
    db.runNativeShelfQuery(
      `SELECT id, server_id, kind, remote_id, title, promoted, sort_order, updated_at
       FROM shelves WHERE server_id=? ORDER BY kind, sort_order`,
      [serverId],
    ),
    db.runNativeShelfQuery(
      `SELECT shelf_items.shelf_id, shelf_items.item_order, shelf_items.series_id, shelf_items.chapter_id
       FROM shelf_items INNER JOIN shelves ON shelves.id=shelf_items.shelf_id
       WHERE shelves.server_id=? ORDER BY shelf_items.shelf_id, shelf_items.item_order`,
      [serverId],
    ),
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
