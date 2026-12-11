// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import {
  acceptRemoteProgress,
  acknowledgeConflictBaseline,
  bootstrapReadingBaseline,
  BROWSER_BOOKS_STORAGE_KEY,
  BROWSER_FINGERPRINTS_STORAGE_KEY,
  BROWSER_READING_STATE_STORAGE_KEY,
  BROWSER_SHELVES_STORAGE_KEY,
  confirmSync,
  deleteSeriesFingerprint,
  getActivePendingSyncItem,
  getBookById,
  getBooks,
  getPendingSync,
  getPreferences,
  getReadingState,
  getSeriesSyncState,
  getServer,
  getSyncStatus,
  markBookCompleted,
  markDownloaded,
  markSyncConflictHold,
  markSyncFailure,
  reconcileBooks,
  reconcileSeriesBooks,
  removeDownload,
  removeServer,
  replaceBooksInTransaction,
  resetLocalDatabase,
  saveLocalProgress,
  saveRemoteProgress,
  saveServer,
  setPreference,
  setPreferences,
  type BookRecord,
  type SeriesFingerprint,
} from './database';
import { BOOT_THEME_STORAGE_KEY, themeTokens } from '../themes/themes';
import { mapSeriesToBooks, partitionSeriesDelta, toSeriesFingerprint } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';
import type { KavitaSeries } from '../kavita/types';
import { resolveContinueReading } from '../library/continue-reading';
import { createTestBook, testServer } from './fixtures/test-records';

const BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  failWrites = false;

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
    if (this.failWrites) throw new Error('browser storage write failed');
    this.values.set(key, value);
  }
}

const existingBook = createTestBook({
  title: 'Old title',
  author: 'Old author',
  series: 'Old series',
  descriptionHtml: '<p>Old description</p>',
  pagesRead: 25,
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/server-1-10.epub',
  downloadStatus: 'available',
  fileSize: 1234,
});

const refreshedBook: BookRecord = {
  ...existingBook,
  title: 'New title',
  author: 'New author',
  series: 'New series',
  descriptionHtml: '<p>New description</p>',
  pages: 120,
  pagesRead: 30,
  lastReadAt: '2026-02-02T00:00:00.000Z',
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: 4321,
};

function createDatabase(initialRows: BookRecord[], failAt?: number) {
  let rows = structuredClone(initialRows);
  const executeSet = vi.fn(async (tasks: capSQLiteSet[]): Promise<capSQLiteChanges> => {
    const before = structuredClone(rows);
    try {
      tasks.forEach((task, index) => {
        if (!Array.isArray(task.values)) throw new Error('missing values array');
        if (index === failAt) throw new Error('metadata write failed');
        const values = task.values as unknown[];
        const existing = rows.find((row) => row.id === values[0]);
        if (existing) {
          existing.title = String(values[6]);
          existing.author = (values[7] as string | null) ?? null;
          existing.series = (values[12] as string | null) ?? null;
          existing.descriptionHtml = (values[13] as string | null) ?? null;
          existing.format = String(values[14]);
          existing.pages = Number(values[19]);
          existing.pagesRead = Number(values[20]);
          existing.createdAt = String(values[21]);
          existing.lastReadAt = (values[22] as string | null) ?? null;
          return;
        }
        rows.push({
          id: String(values[0]),
          serverId: String(values[1]),
          libraryId: Number(values[2]),
          seriesId: Number(values[3]),
          volumeId: Number(values[4]),
          chapterId: Number(values[5]),
          title: String(values[6]),
          author: (values[7] as string | null) ?? null,
          series: (values[12] as string | null) ?? null,
          descriptionHtml: (values[13] as string | null) ?? null,
          format: String(values[14]),
          pages: Number(values[19]),
          pagesRead: Number(values[20]),
          createdAt: String(values[21]),
          lastReadAt: (values[22] as string | null) ?? null,
          downloadPath: (values[16] as string | null) ?? null,
          downloadStatus: String(values[17]),
          fileSize: (values[18] as number | null) ?? null,
        });
      });
    } catch (error) {
      rows = before;
      throw error;
    }
    return { changes: { changes: tasks.length } };
  });

  return {
    db: { executeSet },
    executeSet,
    rows: () => rows,
  };
}

it('persists a typed sync error across browser reads and clears it on a new write', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  await saveServer(testServer);
  await reconcileBooks(testServer.id, [existingBook]);
  await saveLocalProgress(existingBook, 'epubcfi(/6/4!/4/2)', '/body/p[2]', 0.2, 1);
  const [pending] = await getPendingSync(testServer.id);
  await markSyncFailure(
    existingBook.id,
    'HTTP 503',
    pending!.revision,
    pending!.updatedAt,
    undefined,
    {
      key: 'kavita.error.serverStatus',
      params: { status: 503 },
    },
  );
  await expect(getSyncStatus(testServer.id)).resolves.toMatchObject({
    failedCount: 1,
    lastErrorDescriptor: { key: 'kavita.error.serverStatus', params: { status: 503 } },
  });
  await saveLocalProgress(existingBook, 'epubcfi(/6/4!/4/4)', '/body/p[4]', 0.25, 1);
  expect((await getSyncStatus(testServer.id)).lastErrorDescriptor).toBeUndefined();
});

it('commits metadata while preserving downloaded file state on existing books', async () => {
  const database = createDatabase([existingBook]);

  await replaceBooksInTransaction(
    database.db,
    'server',
    [refreshedBook, { ...refreshedBook, id: 'server:1:11', chapterId: 11 }],
    '2026-09-07T00:00:00.000Z',
  );

  expect(database.executeSet).toHaveBeenCalledOnce();
  const tasks = database.executeSet.mock.calls[0]?.[0] ?? [];
  expect(tasks).toHaveLength(2);
  expect(tasks[0]?.statement).not.toContain('download_path=excluded');
  expect(tasks[0]?.statement).not.toContain('server_id=excluded');
  expect(tasks[0]?.statement).toContain('pending_sync');
  expect(database.rows()[0]).toMatchObject({
    id: existingBook.id,
    title: 'New title',
    pagesRead: 30,
    downloadPath: existingBook.downloadPath,
    downloadStatus: existingBook.downloadStatus,
    fileSize: existingBook.fileSize,
    serverId: existingBook.serverId,
  });
  expect(database.rows()).toHaveLength(2);
});

it('rolls back every metadata change when one task fails', async () => {
  const database = createDatabase([existingBook], 1);

  await expect(
    replaceBooksInTransaction(
      database.db,
      'server',
      [refreshedBook, { ...refreshedBook, id: 'server:1:11', chapterId: 11 }],
      '2026-09-07T00:00:00.000Z',
    ),
  ).rejects.toThrow('metadata write failed');

  expect(database.rows()).toEqual([existingBook]);
});

it('skips the native transaction when there is no metadata to refresh', async () => {
  const database = createDatabase([]);

  await replaceBooksInTransaction(database.db, 'server', []);

  expect(database.executeSet).not.toHaveBeenCalled();
  expect(database.rows()).toEqual([]);
});

it('looks up single books by id in browser storage with optional description omission', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [existingBook],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );

  await expect(getBookById(existingBook.id)).resolves.toMatchObject({
    id: existingBook.id,
    descriptionHtml: null,
  });
  await expect(getBookById(existingBook.id, { includeDescription: false })).resolves.toMatchObject({
    id: existingBook.id,
    descriptionHtml: null,
  });
  await expect(getBookById('missing-book')).resolves.toBeNull();
});

it('preserves browser progress when a remote snapshot omits it and applies a known zero', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const sharedIsbn = 'isbn:9780000000010';
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [{ ...existingBook, chapterKey: sharedIsbn }],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );

  await reconcileBooks('server', [
    {
      ...refreshedBook,
      chapterKey: sharedIsbn,
      title: 'Updated with incomplete progress',
      pagesRead: 0,
      lastReadAt: null,
      remoteProgressKnown: false,
    },
  ]);

  let savedBooks = JSON.parse(storage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}')
    .books as BookRecord[];
  expect(savedBooks[0]).toMatchObject({
    title: 'Updated with incomplete progress',
    pagesRead: 30,
    lastReadAt: existingBook.lastReadAt,
  });
  expect(savedBooks[0]).not.toHaveProperty('remoteProgressKnown');
  expect(savedBooks[0]).not.toHaveProperty('descriptionHtml');

  await reconcileBooks('server', [
    {
      ...refreshedBook,
      chapterKey: sharedIsbn,
      pagesRead: 0,
      lastReadAt: '2026-02-02T00:00:00.000Z',
      remoteProgressKnown: true,
    },
  ]);

  savedBooks = JSON.parse(storage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}').books as BookRecord[];
  expect(savedBooks[0]).toMatchObject({
    lastReadAt: '2026-02-02T00:00:00.000Z',
  });
  expect(savedBooks[0]).not.toHaveProperty('pagesRead');
  expect(savedBooks[0]).not.toHaveProperty('remoteProgressKnown');
  await expect(getBooks('server')).resolves.toMatchObject([
    {
      pagesRead: 0,
      lastReadAt: '2026-02-02T00:00:00.000Z',
    },
  ]);

  await reconcileBooks('server', [
    {
      ...refreshedBook,
      chapterKey: sharedIsbn,
      pagesRead: 7,
      lastReadAt: null,
      remoteProgressKnown: true,
      remoteReadDateKnown: false,
    },
  ]);

  savedBooks = JSON.parse(storage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}').books as BookRecord[];
  expect(savedBooks[0]).toMatchObject({
    pagesRead: 7,
    lastReadAt: '2026-02-02T00:00:00.000Z',
  });
  expect(savedBooks[0]).not.toHaveProperty('remoteReadDateKnown');
});

it('keeps pending browser progress ahead of a remote metadata refresh', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const updatedAt = '2026-09-07T00:00:00.000Z';
  const sharedIsbn = 'isbn:9780000000010';
  const queuedBook: BookRecord = {
    ...existingBook,
    chapterKey: sharedIsbn,
    pagesRead: 45,
    lastReadAt: updatedAt,
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [queuedBook],
      readingState: {
        [existingBook.id]: {
          cfi: 'local-cfi',
          xpath: '/local',
          percentage: 0.45,
          localUpdatedAt: updatedAt,
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
        },
      },
      syncQueue: {
        [existingBook.id]: {
          bookId: existingBook.id,
          payloadJson: '{"pageNum":45}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: updatedAt,
          updatedAt,
          revision: 1,
        },
      },
      preferences: {},
    }),
  );

  await reconcileBooks('server', [
    {
      ...refreshedBook,
      chapterKey: sharedIsbn,
      pagesRead: 0,
      lastReadAt: null,
      remoteProgressKnown: true,
    },
  ]);

  const savedBooks = JSON.parse(storage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}')
    .books as BookRecord[];
  const savedReadingState = JSON.parse(
    storage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
  ) as {
    syncQueue: Record<string, unknown>;
  };
  expect(savedBooks[0]).toMatchObject({ pagesRead: 54, lastReadAt: updatedAt });
  expect(savedReadingState.syncQueue[existingBook.id]).toBeDefined();
});

it('retains a vanished browser book with synced CFI but marks it unavailable', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const cfi = 'epubcfi(/6/4!/4/2/1:12)';
  const undownloadedBook: BookRecord = {
    ...existingBook,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [undownloadedBook],
      readingState: {
        [existingBook.id]: {
          cfi,
          xpath: '/html/body/p[2]',
          percentage: 0.25,
          localUpdatedAt: '2026-09-07T00:00:00.000Z',
          syncedLocalUpdatedAt: '2026-09-07T00:00:00.000Z',
          serverUpdatedAt: '2026-09-07T00:00:00.000Z',
          pendingSync: false,
        },
      },
      syncQueue: {},
      preferences: {},
    }),
  );

  await reconcileBooks('server', []);

  expect(await getBooks('server')).toMatchObject([
    { id: existingBook.id, remoteAvailable: false, downloadPath: null },
  ]);
  expect(
    (
      JSON.parse(storage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}') as {
        readingState: Record<string, { cfi: string }>;
      }
    ).readingState[existingBook.id]?.cfi,
  ).toBe(cfi);
});

it('updates incoming browser books while preserving unmatched rows from a partial snapshot', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const unmatched: BookRecord = {
    ...existingBook,
    id: 'server:1:11',
    chapterId: 11,
    title: 'Unmatched saved book',
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: false,
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: [existingBook, unmatched],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );

  await reconcileBooks('server', [{ ...refreshedBook, title: 'Updated from partial snapshot' }], {
    preserveMissing: true,
  });

  const savedBooks = JSON.parse(storage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}')
    .books as BookRecord[];
  expect(savedBooks).toHaveLength(2);
  const hydratedBooks = await getBooks('server');
  expect(hydratedBooks).toHaveLength(2);
  expect(hydratedBooks.find((book) => book.id === existingBook.id)).toMatchObject({
    title: 'Updated from partial snapshot',
    remoteAvailable: true,
  });
  expect(hydratedBooks.find((book) => book.id === unmatched.id)).toMatchObject({
    ...unmatched,
    descriptionHtml: null,
  });
});

it('preserves every browser row when a partial snapshot contains no books', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const saved = [
    { ...existingBook, remoteAvailable: true },
    {
      ...existingBook,
      id: 'server:1:11',
      chapterId: 11,
      title: 'Unmatched saved book',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteAvailable: false,
    },
  ];
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: null,
      books: saved,
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );

  const before = await getBooks('server');
  await reconcileBooks('server', [], { preserveMissing: true });

  expect(await getBooks('server')).toEqual(before);
});

it('does not acknowledge a queue item that was replaced while it uploaded', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const state = {
    serverConfig: null,
    books: [],
    readingState: {
      'book-1': {
        cfi: 'cfi',
        xpath: null,
        percentage: 0.5,
        localUpdatedAt: '2026-09-07T00:00:01.000Z',
        syncedLocalUpdatedAt: null,
        serverUpdatedAt: null,
        pendingSync: true,
      },
    },
    syncQueue: {
      'book-1': {
        bookId: 'book-1',
        payloadJson: '{"pageNum":2}',
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
        createdAt: '2026-09-07T00:00:01.000Z',
        updatedAt: '2026-09-07T00:00:01.000Z',
        revision: 2,
      },
    },
    preferences: {},
  };
  localStorage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(state));

  await confirmSync('book-1', '2026-09-07T00:00:02.000Z', 1, '2026-09-07T00:00:00.000Z');

  expect(JSON.parse(localStorage.getItem(BROWSER_STORAGE_KEY) ?? '{}')).toEqual(state);
});

it('records the uploaded local revision as the acknowledged baseline', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const updatedAt = '2026-09-07T00:00:01.000Z';
  const state = {
    serverConfig: null,
    books: [],
    readingState: {
      'book-1': {
        cfi: 'cfi',
        xpath: null,
        percentage: 0.5,
        localUpdatedAt: updatedAt,
        syncedLocalUpdatedAt: null,
        serverUpdatedAt: null,
        pendingSync: true,
      },
    },
    syncQueue: {
      'book-1': {
        bookId: 'book-1',
        payloadJson: '{"pageNum":2}',
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
        createdAt: updatedAt,
        updatedAt,
        revision: 4,
      },
    },
    preferences: {},
  };
  localStorage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(state));

  await confirmSync('book-1', '2026-09-07T00:00:02.000Z', 4, updatedAt);

  expect(JSON.parse(localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}')).toMatchObject(
    {
      readingState: {
        'book-1': {
          pendingSync: false,
          syncedLocalUpdatedAt: updatedAt,
        },
      },
      syncQueue: {},
    },
  );
});

it('keeps browser progress and its retryable queue row together when storage fails', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const state = {
    serverConfig: null,
    books: [existingBook],
    readingState: {
      [existingBook.id]: {
        cfi: 'old-cfi',
        xpath: '/old',
        percentage: 0.25,
        localUpdatedAt: '2026-09-07T00:00:00.000Z',
        syncedLocalUpdatedAt: null,
        serverUpdatedAt: null,
        pendingSync: true,
      },
    },
    syncQueue: {
      [existingBook.id]: {
        bookId: existingBook.id,
        payloadJson: '{"pageNum":25}',
        attemptCount: 1,
        lastAttemptAt: '2026-09-07T00:00:01.000Z',
        lastError: 'offline',
        createdAt: '2026-09-07T00:00:00.000Z',
        updatedAt: '2026-09-07T00:00:00.000Z',
        revision: 1,
      },
    },
    preferences: {},
  };
  storage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(state));
  const before = storage.getItem(BROWSER_STORAGE_KEY);

  storage.failWrites = true;
  await expect(saveLocalProgress(existingBook, 'new-cfi', '/new', 0.8)).rejects.toThrow(
    'browser storage write failed',
  );

  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);
});

it('keeps a browser queue item retryable when acknowledgement storage fails', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const updatedAt = '2026-09-07T00:00:00.000Z';
  const state = {
    serverConfig: null,
    books: [existingBook],
    readingState: {
      [existingBook.id]: {
        cfi: 'cfi',
        xpath: '/html/body/p[1]',
        percentage: 0.5,
        localUpdatedAt: updatedAt,
        syncedLocalUpdatedAt: null,
        serverUpdatedAt: null,
        pendingSync: true,
      },
    },
    syncQueue: {
      [existingBook.id]: {
        bookId: existingBook.id,
        payloadJson: '{"pageNum":50}',
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
        createdAt: updatedAt,
        updatedAt,
        revision: 3,
      },
    },
    preferences: {},
  };
  storage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(state));
  const before = storage.getItem(BROWSER_STORAGE_KEY);

  storage.failWrites = true;
  await expect(
    confirmSync(existingBook.id, '2026-09-07T00:00:02.000Z', 3, updatedAt),
  ).rejects.toThrow('browser storage write failed');

  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBe(before);

  storage.failWrites = false;
  await confirmSync(existingBook.id, '2026-09-07T00:00:02.000Z', 3, updatedAt);
  expect(JSON.parse(storage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}')).toMatchObject({
    readingState: {
      [existingBook.id]: {
        pendingSync: false,
        syncedLocalUpdatedAt: updatedAt,
      },
    },
    syncQueue: {},
  });
});

it('reports pending and failed browser sync work for recovery UI', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  localStorage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [
        { ...existingBook, id: 'book-1' },
        { ...existingBook, id: 'book-2' },
      ],
      readingState: {
        'book-1': {
          cfi: 'cfi-1',
          xpath: null,
          percentage: 0.1,
          localUpdatedAt: '2026-09-07T00:00:01.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
        },
        'book-2': {
          cfi: 'cfi-2',
          xpath: null,
          percentage: 0.2,
          localUpdatedAt: '2026-09-07T00:00:02.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
        },
      },
      syncQueue: {
        'book-1': {
          bookId: 'book-1',
          serverId: 'server',
          payloadJson: '{}',
          attemptCount: 1,
          lastAttemptAt: '2026-09-07T00:00:01.000Z',
          lastError: 'Kavita rejected this auth key.',
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:01.000Z',
        },
        'book-2': {
          bookId: 'book-2',
          serverId: 'server',
          payloadJson: '{}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: '2026-09-07T00:00:02.000Z',
          updatedAt: '2026-09-07T00:00:02.000Z',
        },
      },
      preferences: {},
    }),
  );

  await expect(getSyncStatus('server')).resolves.toEqual({
    pendingCount: 2,
    failedCount: 1,
    conflictCount: 0,
    conflicts: [],
    lastError: 'Kavita rejected this auth key.',
    lastUpdatedAt: '2026-09-07T00:00:02.000Z',
  });
});

it('routes browser progress queues through current books and ignores orphaned rows', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const otherBook = { ...existingBook, id: 'other:1:10', serverId: 'other' };
  localStorage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [existingBook, otherBook],
      readingState: {
        [existingBook.id]: {
          cfi: 'cfi-existing',
          xpath: null,
          percentage: 0.2,
          localUpdatedAt: '2026-09-07T00:00:00.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 1,
        },
        [otherBook.id]: {
          cfi: 'cfi-other',
          xpath: null,
          percentage: 0.8,
          localUpdatedAt: '2026-09-07T00:00:02.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 2,
        },
      },
      syncQueue: {
        [existingBook.id]: {
          bookId: existingBook.id,
          payloadJson: '{"libraryId":9,"seriesId":8,"volumeId":7,"chapterId":6,"pageNum":20}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
          revision: 1,
        },
        [otherBook.id]: {
          bookId: otherBook.id,
          serverId: otherBook.serverId,
          payloadJson: '{"pageNum":80}',
          attemptCount: 1,
          lastAttemptAt: '2026-09-07T00:00:02.000Z',
          lastError: 'wrong server',
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:02.000Z',
          revision: 2,
        },
        'removed:book': {
          bookId: 'removed:book',
          payloadJson: '{"libraryId":9,"seriesId":8,"volumeId":7,"chapterId":6,"pageNum":80}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: '2026-09-07T00:00:03.000Z',
          updatedAt: '2026-09-07T00:00:03.000Z',
          revision: 1,
        },
      },
      preferences: {},
    }),
  );

  await expect(getPendingSync('server')).resolves.toEqual([
    {
      bookId: existingBook.id,
      payload: JSON.stringify({
        libraryId: existingBook.libraryId,
        seriesId: existingBook.seriesId,
        volumeId: existingBook.volumeId,
        chapterId: existingBook.chapterId,
        pageNum: 20,
      }),
      updatedAt: '2026-09-07T00:00:00.000Z',
      revision: 1,
    },
  ]);
  await expect(getSyncStatus('server')).resolves.toEqual({
    pendingCount: 1,
    failedCount: 0,
    conflictCount: 0,
    conflicts: [],
    lastError: null,
    lastUpdatedAt: '2026-09-07T00:00:00.000Z',
  });
});

it('clears retry errors when a new browser progress revision replaces the failed payload', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const updatedAt = '2026-09-07T00:00:00.000Z';
  localStorage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [existingBook],
      readingState: {
        [existingBook.id]: {
          cfi: 'old-cfi',
          xpath: '/old',
          percentage: 0.25,
          localUpdatedAt: updatedAt,
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
        },
      },
      syncQueue: {
        [existingBook.id]: {
          bookId: existingBook.id,
          serverId: 'server',
          payloadJson: '{"pageNum":25}',
          attemptCount: 2,
          lastAttemptAt: updatedAt,
          lastError: 'expired key',
          createdAt: updatedAt,
          updatedAt,
          revision: 3,
        },
      },
      preferences: {},
    }),
  );

  await saveLocalProgress(existingBook, 'new-cfi', '/new', 0.8);

  const state = JSON.parse(localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}') as {
    syncQueue: Record<
      string,
      {
        attemptCount: number;
        lastAttemptAt: string | null;
        lastError: string | null;
        revision: number;
      }
    >;
  };
  expect(state.syncQueue[existingBook.id]).toMatchObject({
    attemptCount: 0,
    lastAttemptAt: null,
    lastError: null,
    revision: 4,
  });
  await expect(getSyncStatus('server')).resolves.toMatchObject({
    pendingCount: 1,
    failedCount: 0,
    lastError: null,
  });
});

it('preserves browser sync timestamps when marking a book completed', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const syncedLocalUpdatedAt = '2026-09-07T00:00:00.000Z';
  const serverUpdatedAt = '2026-09-07T00:00:05.000Z';
  const unreadBook: BookRecord = {
    ...existingBook,
    id: 'server:1:11',
    volumeId: 11,
    chapterId: 11,
    pagesRead: 0,
    lastReadAt: null,
  };
  localStorage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [existingBook, unreadBook],
      readingState: {
        [existingBook.id]: {
          cfi: 'epubcfi(/6/4)',
          xpath: '/html/body/p[2]',
          percentage: 0.4,
          localUpdatedAt: syncedLocalUpdatedAt,
          syncedLocalUpdatedAt,
          serverUpdatedAt,
          pendingSync: false,
          syncRevision: 2,
        },
      },
      syncQueue: {},
      preferences: {},
    }),
  );

  await markBookCompleted(existingBook);
  await markBookCompleted(unreadBook);

  await expect(getReadingState(existingBook.id)).resolves.toMatchObject({
    cfi: '',
    xpath: null,
    percentage: 1,
    syncedLocalUpdatedAt,
    serverUpdatedAt,
    pendingSync: true,
    syncRevision: 3,
  });
  await expect(getReadingState(unreadBook.id)).resolves.toMatchObject({
    cfi: '',
    xpath: null,
    percentage: 1,
    syncedLocalUpdatedAt: null,
    serverUpdatedAt: null,
    pendingSync: true,
    syncRevision: 1,
  });
  await expect(getBooks('server')).resolves.toMatchObject([
    { id: existingBook.id, pagesRead: existingBook.pages },
    { id: unreadBook.id, pagesRead: unreadBook.pages },
  ]);
  await expect(getPendingSync('server')).resolves.toEqual([
    expect.objectContaining({
      bookId: existingBook.id,
      payload: JSON.stringify({
        libraryId: existingBook.libraryId,
        seriesId: existingBook.seriesId,
        volumeId: existingBook.volumeId,
        chapterId: existingBook.chapterId,
        pageNum: existingBook.pages,
        bookScrollId: null,
      }),
      revision: 3,
    }),
    expect.objectContaining({
      bookId: unreadBook.id,
      payload: JSON.stringify({
        libraryId: unreadBook.libraryId,
        seriesId: unreadBook.seriesId,
        volumeId: unreadBook.volumeId,
        chapterId: unreadBook.chapterId,
        pageNum: unreadBook.pages,
        bookScrollId: null,
      }),
      revision: 1,
    }),
  ]);
});

it('accepts the selected browser server progress and drops only the displayed local revision', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const updatedAt = '2026-09-07T00:00:00.000Z';
  localStorage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [existingBook],
      readingState: {
        [existingBook.id]: {
          cfi: 'local-cfi',
          xpath: '/local',
          percentage: 0.4,
          localUpdatedAt: updatedAt,
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
        },
      },
      syncQueue: {
        [existingBook.id]: {
          bookId: existingBook.id,
          serverId: 'server',
          payloadJson: '{"pageNum":40}',
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: updatedAt,
          updatedAt,
          revision: 2,
        },
      },
      preferences: {},
    }),
  );

  const remote = {
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    pageNum: 80,
    bookScrollId: '/remote',
    lastModifiedUtc: '2026-09-07T00:00:05.000Z',
  };
  await expect(acceptRemoteProgress(existingBook, remote, 2, updatedAt)).resolves.toBe(true);
  expect(JSON.parse(localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}')).toMatchObject(
    {
      readingState: {
        [existingBook.id]: {
          cfi: '',
          xpath: '/remote',
          percentage: 0.8,
          pendingSync: false,
        },
      },
      syncQueue: {},
    },
  );
  expect(JSON.parse(localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY) ?? '{}')).toMatchObject({
    serverId: 'server',
    books: [{ seriesId: 1, chapterId: 10, pagesRead: 80 }],
  });

  await saveLocalProgress(existingBook, 'newer-cfi', '/newer', 0.9);
  const newer = await getPendingSync('server');
  await expect(acceptRemoteProgress(existingBook, remote, 2, updatedAt)).resolves.toBe(false);
  await expect(getPendingSync('server')).resolves.toEqual(newer);
});

it('preserves primary downloads and keeps sibling EPUB progress local across browser catalog refreshes', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [existingBook],
      readingState: {
        [existingBook.id]: {
          cfi: 'epubcfi(/6/2)',
          xpath: '/body/p[1]',
          percentage: 0.25,
          localUpdatedAt: '2026-01-02T00:00:00.000Z',
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 1,
        },
      },
      syncQueue: {
        [existingBook.id]: {
          bookId: existingBook.id,
          serverId: 'server',
          payloadJson: JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 10,
            chapterId: 10,
            pageNum: 25,
            bookScrollId: '/body/p[1]',
          }),
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          revision: 1,
        },
      },
      preferences: {},
    }),
  );

  const primaryUpgrade: BookRecord = {
    ...existingBook,
    id: 'server:1:10:2114',
    fileId: 2114,
    fileName: '/private/server/path/edition-a.epub',
    title: 'Vol 3 (edition-a)',
    pages: 5,
    pagesRead: 0,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 1955734,
    remoteFileSize: 1955734,
    chapterEpubIndex: 0,
    multiFileChapter: true,
    syncProgress: true,
  };
  const siblingBook: BookRecord = {
    ...existingBook,
    id: 'server:1:10:2115',
    fileId: 2115,
    fileName: 'C:\\secret\\dir\\edition-b.epub',
    title: 'Vol 3 (edition-b)',
    pages: 4,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 2169759,
    remoteFileSize: 2169759,
    chapterEpubIndex: 1,
    multiFileChapter: true,
    syncProgress: false,
    remoteProgressKnown: false,
    remoteReadDateKnown: false,
  };

  await reconcileBooks('server', [primaryUpgrade, siblingBook]);

  let books = await getBooks('server');
  expect(books).toHaveLength(2);
  expect(books.find((item) => item.id === primaryUpgrade.id)).toMatchObject({
    fileId: 2114,
    downloadPath: existingBook.downloadPath,
    downloadStatus: 'available',
    fileSize: existingBook.fileSize,
    remoteFileSize: 1955734,
    fileName: 'edition-a.epub',
    pagesRead: 25,
    syncProgress: true,
  });
  const savedSibling = books.find((item) => item.id === siblingBook.id)!;
  expect(savedSibling).toMatchObject({
    fileId: 2115,
    fileName: 'edition-b.epub',
    fileSize: 2169759,
    remoteFileSize: 2169759,
    syncProgress: false,
  });
  expect(storage.getItem(BROWSER_BOOKS_STORAGE_KEY)).not.toContain('/private/server');
  expect(storage.getItem(BROWSER_BOOKS_STORAGE_KEY)).not.toContain('secret\\dir');

  await saveLocalProgress(savedSibling, 'epubcfi(/6/4)', '/body/p[2]', 0.75, 2);
  await expect(getPendingSync('server')).resolves.toEqual([
    expect.objectContaining({ bookId: primaryUpgrade.id }),
  ]);
  await expect(getSyncStatus('server')).resolves.toMatchObject({ pendingCount: 1 });

  await reconcileBooks('server', [primaryUpgrade, siblingBook]);
  books = await getBooks('server');
  expect(books.find((item) => item.id === siblingBook.id)).toMatchObject({
    pagesRead: 2,
    syncProgress: false,
  });
  expect(books.find((item) => item.id === siblingBook.id)?.lastReadAt).toBeTruthy();
});

it('keeps browser downloads, reading state, and preferences with each fileId across reversed file order and clears them on fileId replacement', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const { mapSeriesToBooks } = await import('../kavita/mapper');
  const series = {
    id: 82,
    name: 'Ancient World',
    libraryId: 1,
    format: 3,
    pages: 9,
    pagesRead: 2,
    created: '2026-09-05T00:00:00.000Z',
    latestReadDate: '2026-09-06T00:00:00.000Z',
    coverImage: null,
  };
  const file2114 = {
    id: 2114,
    bytes: 1955734,
    pages: 5,
    extension: '.epub',
    format: 3,
    fileName: 'edition-2114.epub',
  };
  const file2115 = {
    id: 2115,
    bytes: 2169759,
    pages: 4,
    extension: '.epub',
    format: 3,
    fileName: 'edition-2115.epub',
  };
  const makeDetail = (files: Array<typeof file2114>) => ({
    chapters: [],
    specials: [],
    storylineChapters: [],
    volumes: [
      {
        id: 188,
        chapters: [
          {
            id: 1406,
            volumeId: 188,
            title: 'Vol 3',
            titleName: 'Vol 3',
            pages: 9,
            pagesRead: 2,
            summary: '',
            format: 3,
            files,
            writers: [{ name: 'Rawlinson' }],
            lastReadingProgressUtc: '2026-09-06T00:00:00.000Z',
            hasMultipleFiles: files.length > 1,
          },
        ],
      },
    ],
  });

  const initialMapped = mapSeriesToBooks('server', series, makeDetail([file2114, file2115]));
  await reconcileBooks('server', initialMapped);
  const first2114 = (await getBooks('server')).find((item) => item.fileId === 2114)!;
  const first2115 = (await getBooks('server')).find((item) => item.fileId === 2115)!;

  await markDownloaded(first2114.id, 'books/file-2114.epub', 1955734);
  await markDownloaded(first2115.id, 'books/file-2115.epub', 2169759);
  await saveLocalProgress(first2114, 'epubcfi(/6/2!/4/2)', '/body/p[4]', 0.8, 3);
  await saveLocalProgress(first2115, 'epubcfi(/6/6!/4/1)', '/body/p[9]', 0.5, 1);
  await setPreferences(
    new Map([
      [`readerBookmarks:${first2114.id}`, '["bm-2114"]'],
      [`readerBookmarks:${first2115.id}`, '["bm-2115"]'],
    ]),
  );

  const reversedMapped = mapSeriesToBooks('server', series, makeDetail([file2115, file2114]));
  await reconcileBooks('server', reversedMapped);

  const afterReverse = await getBooks('server');
  const reversed2114 = afterReverse.find((item) => item.fileId === 2114)!;
  const reversed2115 = afterReverse.find((item) => item.fileId === 2115)!;
  expect(reversed2114).toMatchObject({
    id: 'server:82:1406:2114',
    downloadPath: 'books/file-2114.epub',
    downloadStatus: 'available',
    fileSize: 1955734,
    pagesRead: 3,
    chapterEpubIndex: 0,
    syncProgress: false,
  });
  expect(reversed2115).toMatchObject({
    id: 'server:82:1406:2115',
    downloadPath: 'books/file-2115.epub',
    downloadStatus: 'available',
    fileSize: 2169759,
    pagesRead: 1,
    chapterEpubIndex: 1,
    syncProgress: false,
  });
  await expect(getReadingState(reversed2114.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/2!/4/2)',
    pendingSync: false,
  });
  await expect(getReadingState(reversed2115.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/6!/4/1)',
    pendingSync: false,
  });
  await expect(
    getPreferences([`readerBookmarks:${reversed2114.id}`, `readerBookmarks:${reversed2115.id}`]),
  ).resolves.toEqual(
    new Map([
      [`readerBookmarks:${reversed2114.id}`, '["bm-2114"]'],
      [`readerBookmarks:${reversed2115.id}`, '["bm-2115"]'],
    ]),
  );

  // Transition chapter to a single EPUB (file 2114 -> id 'server:82:1406'), then replace fileId 2114 -> 2199.
  const single2114 = mapSeriesToBooks('server', series, makeDetail([file2114]));
  await reconcileBooks('server', single2114);
  const collapsed2114 = (await getBooks('server')).find((item) => item.fileId === 2114)!;
  expect(collapsed2114).toMatchObject({
    id: 'server:82:1406',
    downloadPath: 'books/file-2114.epub',
    pagesRead: 3,
  });
  await expect(getReadingState('server:82:1406')).resolves.toMatchObject({
    cfi: 'epubcfi(/6/2!/4/2)',
  });
  await expect(getPreferences(['readerBookmarks:server:82:1406'])).resolves.toEqual(
    new Map([['readerBookmarks:server:82:1406', '["bm-2114"]']]),
  );

  const replacementFile = {
    id: 2199,
    bytes: 888888,
    pages: 12,
    extension: '.epub',
    format: 3,
    fileName: 'edition-2199.epub',
  };
  const replacedMapped = mapSeriesToBooks('server', series, makeDetail([replacementFile]));
  await reconcileBooks('server', replacedMapped);

  const replaced2199 = (await getBooks('server')).find((item) => item.fileId === 2199)!;
  expect(replaced2199).toMatchObject({
    id: 'server:82:1406',
    fileId: 2199,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 888888,
    pagesRead: 2,
    lastReadAt: '2026-09-06T00:00:00.000Z',
  });
  await expect(getReadingState('server:82:1406')).resolves.toBeNull();
  await expect(getPendingSync('server')).resolves.toEqual([]);
  await expect(getPreferences(['readerBookmarks:server:82:1406'])).resolves.toEqual(new Map());
});

it('remaps browser lineage across chapter and series replacements and flags outdated downloads', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const updatedAt = '2026-09-07T00:00:00.000Z';
  const original: BookRecord = {
    ...existingBook,
    id: 'primary:42:100',
    serverId: 'primary',
    seriesId: 42,
    chapterId: 100,
    pages: 10,
    pagesRead: 3,
    fileSize: 153_600,
    remoteFileSize: 153_600,
    downloadedBytes: 153_600,
    downloadedPages: 10,
    downloadPath: 'epubs/primary-42-100.epub',
    downloadStatus: 'available',
    chapterKey: 'isbn:9780000000042',
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'primary' },
      books: [original],
      readingState: {
        [original.id]: {
          cfi: 'epubcfi(/6/6)',
          xpath: '//body/DocFragment[3]/body/p[1]',
          percentage: 0.3,
          localUpdatedAt: updatedAt,
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 2,
        },
      },
      syncQueue: {
        [original.id]: {
          bookId: original.id,
          serverId: 'primary',
          payloadJson: JSON.stringify({
            libraryId: 1,
            seriesId: 42,
            volumeId: 10,
            chapterId: 100,
            pageNum: 3,
          }),
          attemptCount: 1,
          lastAttemptAt: updatedAt,
          lastError: 'HTTP 404',
          createdAt: updatedAt,
          updatedAt,
          revision: 2,
        },
      },
      preferences: {
        [`readerAnnotations:${original.id}`]:
          '[{"id":"a1","cfi":"epubcfi(/6/6)","excerpt":"quote","note":"note","createdAt":"2026-09-07T00:00:00.000Z"}]',
      },
    }),
  );

  const remapped = await reconcileBooks('primary', [
    {
      ...original,
      id: 'primary:43:102',
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      pages: 25,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 220_000,
      remoteFileSize: 220_000,
      downloadedBytes: null,
      downloadedPages: null,
    },
  ]);

  expect(remapped).toEqual(new Map([['primary:42:100', 'primary:43:102']]));
  const [migrated] = await getBooks('primary');
  expect(migrated).toMatchObject({
    id: 'primary:43:102',
    seriesId: 43,
    chapterId: 102,
    pages: 25,
    pagesRead: 8,
    downloadPath: 'epubs/primary-42-100.epub',
    downloadedBytes: 153_600,
    downloadedPages: 10,
    remoteFileSize: 220_000,
    downloadOutdated: true,
    hasLocalData: true,
  });
  const pending = await getPendingSync('primary');
  expect(pending).toHaveLength(1);
  expect(JSON.parse(pending[0]!.payload)).toMatchObject({
    seriesId: 43,
    volumeId: 430,
    chapterId: 102,
    pageNum: 8,
    bookScrollId: null,
  });
  const rawPrefs = (
    JSON.parse(storage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}') as {
      preferences: Record<string, string>;
    }
  ).preferences;
  expect(rawPrefs['readerAnnotations:primary:42:100']).toBeUndefined();
  expect(rawPrefs['readerAnnotations:primary:43:102']).toContain('"note":"note"');
});

it('keeps same-title browser editions with different nonempty ISBNs separate without transferring local data', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const updatedAt = '2026-09-07T00:00:00.000Z';
  const oldEdition: BookRecord = {
    ...existingBook,
    id: 'primary:42:100',
    serverId: 'primary',
    seriesId: 42,
    chapterId: 100,
    title: 'Dune',
    author: 'Frank Herbert',
    series: 'Dune Chronicles',
    pages: 412,
    pagesRead: 150,
    lastReadAt: updatedAt,
    downloadPath: 'epubs/dune-first-edition.epub',
    downloadStatus: 'available',
    fileSize: 180_000,
    remoteFileSize: 180_000,
    downloadedBytes: 180_000,
    downloadedPages: 412,
    chapterKey: 'isbn:978-0-441-17271-9',
  };
  const oldBookmarkJson =
    '[{"id":"bm-1","cfi":"epubcfi(/6/6)","href":"ch3.xhtml","percentage":0.36,"label":"Arrakis","savedAt":"2026-09-07T00:00:00.000Z"}]';
  const oldAnnotationJson =
    '[{"id":"an-1","cfi":"epubcfi(/6/6)","excerpt":"Fear is the mind-killer","note":"Litany","createdAt":"2026-09-07T00:00:00.000Z"}]';

  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'primary' },
      books: [oldEdition],
      readingState: {
        [oldEdition.id]: {
          cfi: 'epubcfi(/6/6)',
          xpath: '//body/DocFragment[3]/body/p[1]',
          percentage: 0.36,
          localUpdatedAt: updatedAt,
          syncedLocalUpdatedAt: null,
          serverUpdatedAt: null,
          pendingSync: true,
          syncRevision: 2,
        },
      },
      syncQueue: {
        [oldEdition.id]: {
          bookId: oldEdition.id,
          serverId: 'primary',
          payloadJson: JSON.stringify({
            libraryId: 1,
            seriesId: 42,
            volumeId: 10,
            chapterId: 100,
            pageNum: 150,
          }),
          attemptCount: 0,
          lastAttemptAt: null,
          lastError: null,
          createdAt: updatedAt,
          updatedAt,
          revision: 2,
        },
      },
      preferences: {
        [`readerBookmarks:${oldEdition.id}`]: oldBookmarkJson,
        [`readerAnnotations:${oldEdition.id}`]: oldAnnotationJson,
      },
    }),
  );

  const newEdition: BookRecord = {
    ...oldEdition,
    id: 'primary:42:101',
    chapterId: 101,
    pages: 688,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 260_000,
    remoteFileSize: 260_000,
    downloadedBytes: null,
    downloadedPages: null,
    chapterKey: 'isbn:9780441013593',
  };

  const remapped = await reconcileBooks('primary', [newEdition]);
  expect(remapped.size).toBe(0);

  const books = await getBooks('primary');
  expect(books).toHaveLength(2);
  expect(books.find((item) => item.id === newEdition.id)).toMatchObject({
    id: 'primary:42:101',
    remoteAvailable: true,
    pages: 688,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    downloadOutdated: false,
    hasLocalData: false,
    chapterKey: 'isbn:9780441013593',
  });
  expect(books.find((item) => item.id === oldEdition.id)).toMatchObject({
    id: 'primary:42:100',
    remoteAvailable: false,
    pages: 412,
    pagesRead: 150,
    lastReadAt: updatedAt,
    downloadPath: 'epubs/dune-first-edition.epub',
    downloadStatus: 'available',
    hasLocalData: true,
    chapterKey: 'isbn:978-0-441-17271-9',
  });

  await expect(getReadingState(newEdition.id)).resolves.toBeNull();
  await expect(getReadingState(oldEdition.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/6)',
    pendingSync: true,
  });
  await expect(getPendingSync('primary')).resolves.toEqual([]);

  const saved = JSON.parse(storage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}') as {
    syncQueue: Record<string, unknown>;
    preferences: Record<string, string>;
  };
  expect(saved.syncQueue[oldEdition.id]).toBeDefined();
  expect(saved.syncQueue[newEdition.id]).toBeUndefined();
  expect(saved.preferences[`readerBookmarks:${oldEdition.id}`]).toBe(oldBookmarkJson);
  expect(saved.preferences[`readerAnnotations:${oldEdition.id}`]).toBe(oldAnnotationJson);
  expect(saved.preferences[`readerBookmarks:${newEdition.id}`]).toBeUndefined();
  expect(saved.preferences[`readerAnnotations:${newEdition.id}`]).toBeUndefined();

  // Preserve title fallback when only one edition exists and the incoming replacement lacks an ISBN
  await reconcileBooks('primary', []);
  expect((await getBooks('primary')).map((item) => item.id)).toEqual([oldEdition.id]);
  const fallbackRemap = await reconcileBooks('primary', [
    {
      ...newEdition,
      id: 'primary:42:102',
      chapterId: 102,
      chapterKey: null,
    },
  ]);
  expect(fallbackRemap).toEqual(new Map([['primary:42:100', 'primary:42:102']]));
});

it('retains vanished non-downloaded browser books that hold bookmarks or annotations', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const annotatedOnly: BookRecord = {
    ...existingBook,
    id: 'server:9:99',
    chapterId: 99,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [annotatedOnly],
      readingState: {},
      syncQueue: {},
      preferences: {
        'readerBookmarks:server:9:99':
          '[{"id":"bm-1","cfi":"epubcfi(/6/2)","href":"ch1.xhtml","percentage":0.1,"label":"10%","savedAt":"2026-09-07T00:00:00.000Z"}]',
      },
    }),
  );

  await reconcileBooks('server', []);

  await expect(getBooks('server')).resolves.toMatchObject([
    {
      id: 'server:9:99',
      remoteAvailable: false,
      downloadPath: null,
      hasLocalData: true,
    },
  ]);
});

it('mirrors browser theme, mode, and surface colors to localStorage and clears them on reset', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  await setPreference('uiMode', 'light');
  expect(JSON.parse(storage.getItem(BOOT_THEME_STORAGE_KEY) ?? '{}')).toEqual({
    theme: 'fennec',
    mode: 'light',
    rootBgLight: themeTokens.fennec.rootBgLight,
    rootBgDark: themeTokens.fennec.rootBgDark,
    surfaceLight: themeTokens.fennec.surfaceLight,
    surfaceDark: themeTokens.fennec.surfaceDark,
  });

  await setPreference('uiTheme', 'eink');
  expect(JSON.parse(storage.getItem(BOOT_THEME_STORAGE_KEY) ?? '{}')).toEqual({
    theme: 'eink',
    mode: 'light',
    rootBgLight: 'oklch(1 0 0)',
    rootBgDark: 'oklch(0 0 0)',
    surfaceLight: 'oklch(1 0 0)',
    surfaceDark: 'oklch(0 0 0)',
  });

  await resetLocalDatabase();
  expect(storage.getItem(BOOT_THEME_STORAGE_KEY)).toBeNull();
});

it('round-trips library filter preferences in browser storage and clears them on database reset', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });

  const initial = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(initial.size).toBe(0);

  await setPreference('libraryDownloadedOnly', 'true');
  await setPreference('libraryHideCompleted', 'false');

  const saved = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(saved.get('libraryDownloadedOnly')).toBe('true');
  expect(saved.get('libraryHideCompleted')).toBe('false');
  expect(JSON.parse(localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}')).toMatchObject(
    {
      preferences: {
        libraryDownloadedOnly: 'true',
        libraryHideCompleted: 'false',
      },
    },
  );

  await setPreference('libraryDownloadedOnly', 'false');
  await setPreference('libraryHideCompleted', 'false');

  const cleared = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(cleared.get('libraryDownloadedOnly')).toBe('false');
  expect(cleared.get('libraryHideCompleted')).toBe('false');

  await resetLocalDatabase();
  const afterReset = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(afterReset.size).toBe(0);
});

it('marks and removes browser downloads only on the matching book', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const undownloaded: BookRecord = {
    ...existingBook,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
  };
  const sibling: BookRecord = {
    ...existingBook,
    id: 'server:1:11',
    chapterId: 11,
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [undownloaded, sibling],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );

  await markDownloaded(undownloaded.id, 'books/downloaded.epub', 9876);
  expect(await getBooks('server')).toEqual([
    expect.objectContaining({
      id: undownloaded.id,
      downloadPath: 'books/downloaded.epub',
      downloadStatus: 'available',
      fileSize: 9876,
    }),
    expect.objectContaining({
      id: sibling.id,
      downloadPath: sibling.downloadPath,
      downloadStatus: sibling.downloadStatus,
      fileSize: sibling.fileSize,
    }),
  ]);

  await removeDownload(undownloaded.id);
  expect(await getBooks('server')).toEqual([
    expect.objectContaining({
      id: undownloaded.id,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    }),
    expect.objectContaining({
      id: sibling.id,
      downloadPath: sibling.downloadPath,
      downloadStatus: sibling.downloadStatus,
      fileSize: sibling.fileSize,
    }),
  ]);
});

it('skips browser storage writes when removing an unmatched server or empty preferences', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const serverConfig = {
    ...testServer,
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  await saveServer(serverConfig);
  await setPreferences(new Map([['uiTheme', 'eink']]));
  await reconcileBooks('server', [existingBook]);

  const setItemSpy = vi.spyOn(storage, 'setItem');
  await setPreferences(new Map());
  await removeServer('other-server');
  expect(setItemSpy).not.toHaveBeenCalled();
  await expect(getServer()).resolves.toEqual(serverConfig);
  await expect(getPreferences(['uiTheme'])).resolves.toEqual(new Map([['uiTheme', 'eink']]));

  await removeServer('server');
  expect(setItemSpy).toHaveBeenCalledOnce();
  await expect(getServer()).resolves.toBeNull();
  await expect(getBooks('server')).resolves.toEqual([]);
  await expect(getPreferences(['uiTheme'])).resolves.toEqual(new Map([['uiTheme', 'eink']]));
});

it('scopes browser filter preference purge to the active server', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const serverConfig = {
    ...testServer,
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  await saveServer(serverConfig);
  await setPreferences(
    new Map([
      ['libraryAuthor', 'Ursula K. Le Guin'],
      ['librarySeries', 'Earthsea'],
      ['readerBookmarks:server:1:10', '[{"cfi":"epubcfi(/6/2)"}]'],
      ['readerBookmarks:other:1:10', '[{"cfi":"epubcfi(/6/8)"}]'],
      ['uiTheme', 'eink'],
    ]),
  );

  const setItemSpy = vi.spyOn(storage, 'setItem');
  await removeServer('other');

  expect(setItemSpy).toHaveBeenCalledOnce();
  await expect(
    getPreferences([
      'libraryAuthor',
      'librarySeries',
      'readerBookmarks:server:1:10',
      'readerBookmarks:other:1:10',
      'uiTheme',
    ]),
  ).resolves.toEqual(
    new Map([
      ['libraryAuthor', 'Ursula K. Le Guin'],
      ['librarySeries', 'Earthsea'],
      ['readerBookmarks:server:1:10', '[{"cfi":"epubcfi(/6/2)"}]'],
      ['uiTheme', 'eink'],
    ]),
  );

  await removeServer(serverConfig.id);

  expect(setItemSpy).toHaveBeenCalledTimes(2);
  await expect(
    getPreferences(['libraryAuthor', 'librarySeries', 'readerBookmarks:server:1:10', 'uiTheme']),
  ).resolves.toEqual(new Map([['uiTheme', 'eink']]));
});

it('saves normalized browser remote progress and guards against concurrent local edits', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const zeroPageBook: BookRecord = {
    ...existingBook,
    id: 'server:1:12',
    chapterId: 12,
    pages: 0,
    pagesRead: 0,
  };
  storage.setItem(
    BROWSER_STORAGE_KEY,
    JSON.stringify({
      serverConfig: { id: 'server' },
      books: [existingBook, zeroPageBook],
      readingState: {},
      syncQueue: {},
      preferences: {},
    }),
  );

  const clampedRemote = {
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    pageNum: 150,
    bookScrollId: '/remote/end',
    lastModifiedUtc: '2026-09-07T00:00:05.000Z',
  };
  await expect(saveRemoteProgress(existingBook, clampedRemote, null)).resolves.toBe(true);
  const saved = await getReadingState(existingBook.id);
  expect(saved).toMatchObject({
    cfi: '',
    xpath: '/remote/end',
    percentage: 0.999,
    serverUpdatedAt: '2026-09-07T00:00:05.000Z',
    pendingSync: false,
    syncRevision: 1,
  });
  expect((await getBooks('server')).find((book) => book.id === existingBook.id)).toMatchObject({
    pagesRead: 100,
    lastReadAt: '2026-09-07T00:00:05.000Z',
  });

  await expect(
    saveRemoteProgress(zeroPageBook, { ...clampedRemote, chapterId: 12, pageNum: 12 }, null),
  ).resolves.toBe(true);
  expect(await getReadingState(zeroPageBook.id)).toMatchObject({
    cfi: '',
    percentage: 0,
    pendingSync: false,
    syncRevision: 1,
  });
  expect((await getBooks('server')).find((book) => book.id === zeroPageBook.id)?.pagesRead).toBe(0);

  await saveLocalProgress(existingBook, 'local-cfi', '/local', 0.5);
  const setItemSpy = vi.spyOn(storage, 'setItem');
  await expect(saveRemoteProgress(existingBook, clampedRemote, saved)).resolves.toBe(false);
  expect(setItemSpy).not.toHaveBeenCalled();
});

it('persists browser progressive batches and fingerprints atomically, cleans up delta removals, and isolates 404 series cleanup', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  await saveServer({
    id: 'server',
    displayName: 'Kavita',
    baseUrl: 'https://kavita.example',
    credentialRef: 'cred',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-01T00:00:00.000Z',
  });

  const fp1: SeriesFingerprint = {
    seriesId: 1,
    libraryId: 1,
    name: 'Series One',
    format: 3,
    pages: 100,
    pagesRead: 10,
    created: '2026-01-01T00:00:00Z',
    latestReadDate: '2026-01-02T00:00:00Z',
    lastChapterAddedUtc: '2026-01-01T00:00:00Z',
  };
  const fp2: SeriesFingerprint = {
    ...fp1,
    seriesId: 2,
    name: 'Series Two',
  };
  const fp3: SeriesFingerprint = {
    ...fp1,
    seriesId: 3,
    name: 'Series Three',
  };

  const bookS1Downloaded: BookRecord = { ...existingBook, id: 'server:1:10', seriesId: 1 };
  const bookS1RemovedDownloaded: BookRecord = {
    ...existingBook,
    id: 'server:1:99',
    seriesId: 1,
    chapterId: 99,
    remoteAvailable: false,
  };
  const bookS2Unretained: BookRecord = {
    ...existingBook,
    id: 'server:2:20',
    seriesId: 2,
    chapterId: 20,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
  };
  const bookS2Downloaded: BookRecord = {
    ...existingBook,
    id: 'server:2:21',
    seriesId: 2,
    chapterId: 21,
  };
  const bookS3Unretained: BookRecord = {
    ...existingBook,
    id: 'server:3:30',
    seriesId: 3,
    chapterId: 30,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
  };

  // Seed series 1 with two downloaded chapters, then mark chapter 99 unavailable on a prior sync
  await reconcileBooks('server', [bookS1Downloaded, bookS1RemovedDownloaded], {
    preserveMissing: false,
  });
  await reconcileBooks('server', [bookS1Downloaded], {
    preserveMissing: false,
    seriesFingerprints: [fp1],
  });

  // Progressive batch persistence for series 2 & 3
  await reconcileBooks('server', [bookS2Unretained, bookS2Downloaded, bookS3Unretained], {
    preserveMissing: true,
    reconciledSeriesIds: new Set([2, 3]),
    seriesFingerprints: [fp2, fp3],
  });

  // Filtered getBooks({ ids }) returns only requested IDs without descriptions
  const subset = await getBooks('server', {
    includeDescription: false,
    ids: ['server:2:20', 'server:3:30'],
  });
  expect(subset.map((item) => item.id)).toEqual(['server:2:20', 'server:3:30']);
  expect(subset.every((item) => item.descriptionHtml === null)).toBe(true);

  const initialSyncState = await getSeriesSyncState('server');
  expect(initialSyncState.seriesIdsWithBooks).toEqual(new Set([1, 2, 3]));
  expect([...initialSyncState.fingerprints.keys()]).toEqual([1, 2, 3]);

  // Targeted 404 cleanup under preserveMissing: true (e.g. series 2 returned 404 while series 3 failed transiently)
  await reconcileBooks('server', [], {
    preserveMissing: true,
    missingSeriesIds: new Set([2]),
  });

  const after404Books = await getBooks('server');
  expect(after404Books.find((b) => b.id === bookS2Unretained.id)).toBeUndefined();
  expect(after404Books.find((b) => b.id === bookS2Downloaded.id)).toMatchObject({
    remoteAvailable: false,
  });
  expect(after404Books.find((b) => b.id === bookS3Unretained.id)).toMatchObject({
    remoteAvailable: true,
  });
  const after404SyncState = await getSeriesSyncState('server');
  expect(after404SyncState.fingerprints.has(2)).toBe(false);
  expect(after404SyncState.fingerprints.has(1)).toBe(true);
  expect(after404SyncState.fingerprints.has(3)).toBe(true);
  expect(after404SyncState.seriesIdsWithBooks).toEqual(new Set([1, 3]));

  // Complete delta sweep where series 1 is unchanged and series 3 disappeared from /api/Series/v2
  await reconcileBooks('server', [], {
    preserveMissing: false,
    retainedSeriesIds: new Set([1]),
    retainedBookIds: new Set(),
    keptFingerprintSeriesIds: new Set([1]),
  });

  const afterSweepBooks = await getBooks('server');
  expect(afterSweepBooks.find((b) => b.id === bookS3Unretained.id)).toBeUndefined();
  expect(afterSweepBooks.find((b) => b.id === bookS1Downloaded.id)).toMatchObject({
    remoteAvailable: true,
  });
  // Previously unavailable downloaded chapter in unchanged series 1 stays remoteAvailable: false
  expect(afterSweepBooks.find((b) => b.id === bookS1RemovedDownloaded.id)).toMatchObject({
    remoteAvailable: false,
  });
  const finalSyncState = await getSeriesSyncState('server');
  expect([...finalSyncState.fingerprints.keys()]).toEqual([1]);
  expect(finalSyncState.seriesIdsWithBooks).toEqual(new Set([1]));
});

it('persists browser hasCoverImage across refreshes, partial snapshots, and cover additions', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  const coverless: BookRecord = {
    ...existingBook,
    id: 'server:1:10',
    seriesId: 1,
    chapterKey: 'isbn:9780000000001',
    hasCoverImage: false,
  };
  const covered: BookRecord = {
    ...existingBook,
    id: 'server:2:20',
    seriesId: 2,
    chapterId: 20,
    chapterKey: 'isbn:9780000000002',
    hasCoverImage: true,
  };
  const legacyUnknown: BookRecord = {
    ...existingBook,
    id: 'server:3:30',
    seriesId: 3,
    chapterId: 30,
    chapterKey: 'isbn:9780000000003',
  };

  await reconcileBooks('server', [coverless, covered, legacyUnknown]);
  expect((await getBooks('server')).map((book) => [book.seriesId, book.hasCoverImage])).toEqual([
    [1, false],
    [2, true],
    [3, undefined],
  ]);

  // Partial or older-server snapshots that omit hasCoverImage preserve known cover presence.
  await reconcileBooks(
    'server',
    [
      { ...refreshedBook, id: coverless.id, seriesId: 1, chapterKey: 'isbn:9780000000001' },
      {
        ...refreshedBook,
        id: covered.id,
        seriesId: 2,
        chapterId: 20,
        chapterKey: 'isbn:9780000000002',
      },
    ],
    { preserveMissing: true },
  );
  expect((await getBooks('server')).map((book) => [book.seriesId, book.hasCoverImage])).toEqual([
    [1, false],
    [2, true],
    [3, undefined],
  ]);

  // When a cover is later added on Kavita, hasCoverImage updates from false to true while preserving local downloads.
  await reconcileBooks('server', [
    {
      ...refreshedBook,
      id: coverless.id,
      seriesId: 1,
      chapterKey: 'isbn:9780000000001',
      hasCoverImage: true,
    },
    {
      ...refreshedBook,
      id: covered.id,
      seriesId: 2,
      chapterId: 20,
      chapterKey: 'isbn:9780000000002',
      hasCoverImage: false,
    },
    {
      ...refreshedBook,
      id: legacyUnknown.id,
      seriesId: 3,
      chapterId: 30,
      chapterKey: 'isbn:9780000000003',
      hasCoverImage: false,
    },
  ]);
  const updated = await getBooks('server');
  expect(updated.map((book) => [book.seriesId, book.hasCoverImage, book.downloadPath])).toEqual([
    [1, true, existingBook.downloadPath],
    [2, false, existingBook.downloadPath],
    [3, false, existingBook.downloadPath],
  ]);

  // Same-series remap preserves known hasCoverImage when omitted; cross-series remap clears it.
  await reconcileBooks('server', [
    {
      ...refreshedBook,
      id: 'server:2:21',
      seriesId: 2,
      chapterId: 21,
      chapterKey: 'isbn:9780000000002',
    },
  ]);
  expect((await getBooks('server')).find((b) => b.id === 'server:2:21')?.hasCoverImage).toBe(false);

  await reconcileBooks('server', [
    {
      ...refreshedBook,
      id: 'server:9:22',
      seriesId: 9,
      chapterId: 22,
      chapterKey: 'isbn:9780000000002',
    },
  ]);
  expect((await getBooks('server')).find((b) => b.id === 'server:9:22')?.hasCoverImage).toBe(
    undefined,
  );
});

it('disqualifies title fallback for conflicting chapter numbers, redirects stale-ID downloads, and prunes unretained removed books on removeDownload', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  const volumeOne: BookRecord = {
    ...existingBook,
    id: 'primary:42:100',
    serverId: 'primary',
    seriesId: 42,
    chapterId: 100,
    title: 'Berserk',
    author: 'Kentaro Miura',
    series: null,
    pages: 220,
    pagesRead: 110,
    downloadPath: '/books/primary-42-100.epub',
    downloadStatus: 'available',
    fileSize: 500_000,
    remoteFileSize: 500_000,
    downloadedBytes: 500_000,
    downloadedPages: 220,
    chapterKey: 'number:1',
  };
  await reconcileBooks('primary', [volumeOne]);
  await saveLocalProgress(volumeOne, 'epubcfi(/6/6)', '/body/p[2]', 0.5);

  const volumeTwo: BookRecord = {
    ...volumeOne,
    id: 'primary:42:101',
    chapterId: 101,
    pages: 240,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 520_000,
    remoteFileSize: 520_000,
    chapterKey: 'number:2',
  };
  delete volumeTwo.downloadedBytes;
  delete volumeTwo.downloadedPages;

  const conflictRemap = await reconcileBooks('primary', [volumeTwo]);
  expect(conflictRemap.size).toBe(0);
  const afterConflict = await getBooks('primary');
  expect(afterConflict.map((b) => b.id).sort()).toEqual(['primary:42:100', 'primary:42:101']);
  expect(afterConflict.find((b) => b.id === 'primary:42:101')).toMatchObject({
    pagesRead: 0,
    downloadPath: null,
    hasLocalData: false,
  });

  // Reconcile volumeTwo -> primary:42:102 (matching number:2) while an in-flight download holds stale ID
  const remapped = await reconcileBooks('primary', [
    {
      ...volumeTwo,
      id: 'primary:42:102',
      chapterId: 102,
      pages: 260,
      fileSize: 560_000,
      remoteFileSize: 560_000,
    },
  ]);
  expect(remapped).toEqual(new Map([['primary:42:101', 'primary:42:102']]));

  await markDownloaded('primary:42:101', '/books/primary-42-101.epub', 520_000, {
    downloadedBytes: 520_000,
    downloadedPages: 240,
  });
  expect((await getBooks('primary')).find((b) => b.id === 'primary:42:102')).toMatchObject({
    downloadPath: '/books/primary-42-101.epub',
    downloadStatus: 'available',
    downloadedBytes: 520_000,
    downloadedPages: 240,
    downloadOutdated: true,
  });

  // Seed a vanished book retained solely by its offline download; removeDownload must prune it
  const vanishedDownloadOnly: BookRecord = {
    ...existingBook,
    id: 'primary:99:900',
    serverId: 'primary',
    seriesId: 99,
    chapterId: 900,
    title: 'Download Only Vanished',
    downloadPath: '/books/vanished.epub',
    downloadStatus: 'available',
    fileSize: 100_000,
    remoteFileSize: 100_000,
    downloadedBytes: 100_000,
    downloadedPages: 100,
  };
  await reconcileBooks('primary', [vanishedDownloadOnly]);
  await reconcileBooks('primary', []);
  expect((await getBooks('primary')).some((b) => b.id === 'primary:99:900')).toBe(true);

  await removeDownload('primary:99:900');
  expect((await getBooks('primary')).some((b) => b.id === 'primary:99:900')).toBe(false);
});

it('remaps browser lineage across progressive batch persistence followed by a complete delta sweep', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const unchangedBook: BookRecord = {
    ...existingBook,
    id: 'primary:1:10',
    serverId: 'primary',
    seriesId: 1,
    chapterId: 10,
    title: 'Unchanged Series Book',
  };
  const replacedBook: BookRecord = {
    ...existingBook,
    id: 'primary:42:100',
    serverId: 'primary',
    seriesId: 42,
    chapterId: 100,
    title: 'Hyperion',
    author: 'Dan Simmons',
    pages: 480,
    pagesRead: 120,
    downloadPath: 'epubs/hyperion-v1.epub',
    downloadStatus: 'available',
    fileSize: 200_000,
    remoteFileSize: 200_000,
    downloadedBytes: 200_000,
    downloadedPages: 480,
    chapterKey: 'isbn:9780553283686',
  };
  await reconcileBooks('primary', [unchangedBook, replacedBook]);
  await saveLocalProgress(replacedBook, 'epubcfi(/6/6)', '/body/p[1]', 0.25);

  const preSweepBookIds = new Set(['primary:1:10', 'primary:42:100']);
  const incomingReplacement: BookRecord = {
    ...replacedBook,
    id: 'primary:43:102',
    seriesId: 43,
    volumeId: 430,
    chapterId: 102,
    pages: 510,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 240_000,
    remoteFileSize: 240_000,
    downloadedBytes: null,
    downloadedPages: null,
  };

  // Progressive batch writes the incoming replacement with preserveMissing: true
  await reconcileBooks('primary', [incomingReplacement], {
    preserveMissing: true,
    snapshotStartedAt: '2026-09-10T00:00:00.000Z',
  });

  // Final complete delta sweep remaps primary:42:100 -> primary:43:102 while keeping unchanged series 1
  const remapped = await reconcileBooks('primary', [incomingReplacement], {
    preserveMissing: false,
    snapshotStartedAt: '2026-09-10T00:00:00.000Z',
    retainedSeriesIds: new Set([1]),
    retainedBookIds: new Set(['primary:43:102']),
    keptFingerprintSeriesIds: new Set([1, 43]),
    preSweepBookIds,
  });

  expect(remapped).toEqual(new Map([['primary:42:100', 'primary:43:102']]));
  const finalBooks = await getBooks('primary');
  expect(finalBooks.map((b) => b.id).sort()).toEqual(['primary:1:10', 'primary:43:102']);
  expect(finalBooks.find((b) => b.id === 'primary:43:102')).toMatchObject({
    downloadPath: 'epubs/hyperion-v1.epub',
    downloadedBytes: 200_000,
    downloadedPages: 480,
    remoteFileSize: 240_000,
    downloadOutdated: true,
    pagesRead: 128,
  });
});

it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
  'reconciles browser snapshots and remote progress without timezone skew in %s',
  async (timeZone) => {
    const previousTz = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      const storage = new MemoryStorage();
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: storage,
      });

      const legacyUnread: BookRecord = {
        ...existingBook,
        id: 'server:1:11',
        chapterId: 11,
        title: 'Unread Sibling',
        pagesRead: 0,
        lastReadAt: '0001-01-01T00:00:00',
      };
      storage.setItem(
        BROWSER_STORAGE_KEY,
        JSON.stringify({
          serverConfig: { id: 'server' },
          books: [
            { ...existingBook, pagesRead: 25, lastReadAt: '2026-09-07T10:00:00.1234567' },
            legacyUnread,
          ],
          readingState: {
            [existingBook.id]: {
              cfi: '',
              xpath: '/old',
              percentage: 0.25,
              localUpdatedAt: '2026-09-07T09:59:00.000Z',
              syncedLocalUpdatedAt: '2026-09-07T09:59:00.000Z',
              localSyncedAt: '2026-09-07T10:00:00.000Z',
              serverUpdatedAt: '2026-09-07T10:00:00',
              pendingSync: false,
              syncRevision: 1,
            },
            [legacyUnread.id]: {
              cfi: '',
              xpath: null,
              percentage: 0,
              localUpdatedAt: '2026-09-07T09:00:00.000Z',
              syncedLocalUpdatedAt: '2026-09-07T09:00:00.000Z',
              serverUpdatedAt: '0001-01-01T00:00:00',
              pendingSync: false,
              syncRevision: 1,
            },
          },
          syncQueue: {},
          preferences: {},
        }),
      );

      await expect(getBooks('server')).resolves.toMatchObject([
        { id: existingBook.id, lastReadAt: '2026-09-07T10:00:00.123Z' },
        { id: legacyUnread.id, lastReadAt: null },
      ]);
      await expect(getReadingState(existingBook.id)).resolves.toMatchObject({
        serverUpdatedAt: '2026-09-07T10:00:00.000Z',
      });
      await expect(getReadingState(legacyUnread.id)).resolves.toMatchObject({
        serverUpdatedAt: null,
      });

      // Snapshot started BEFORE serverUpdatedAt (10:00:00Z): in-flight progress must be preserved even in UTC+9.
      await reconcileBooks(
        'server',
        [
          {
            ...existingBook,
            pagesRead: 5,
            lastReadAt: '2026-09-07T08:00:00',
          },
        ],
        { preserveMissing: true, snapshotStartedAt: '2026-09-07T09:59:30.000Z' },
      );
      expect((await getBooks('server')).find((b) => b.id === existingBook.id)).toMatchObject({
        pagesRead: 25,
        lastReadAt: '2026-09-07T10:00:00.123Z',
      });

      // Snapshot started AFTER serverUpdatedAt (10:00:00Z): newer catalog progress must apply even in UTC-8.
      await reconcileBooks(
        'server',
        [
          {
            ...existingBook,
            pagesRead: 60,
            lastReadAt: '2026-09-07T11:30:00.7654321',
          },
        ],
        { preserveMissing: true, snapshotStartedAt: '2026-09-07T10:05:00.000Z' },
      );
      expect((await getBooks('server')).find((b) => b.id === existingBook.id)).toMatchObject({
        pagesRead: 60,
        lastReadAt: '2026-09-07T11:30:00.765Z',
      });

      const currentState = await getReadingState(existingBook.id);
      await expect(
        saveRemoteProgress(
          existingBook,
          {
            libraryId: 1,
            seriesId: 1,
            volumeId: 10,
            chapterId: 10,
            pageNum: 72,
            bookScrollId: '/remote/72',
            lastModifiedUtc: '2026-09-07T12:15:00.6543210',
          },
          currentState,
        ),
      ).resolves.toBe(true);
      await expect(getReadingState(existingBook.id)).resolves.toMatchObject({
        serverUpdatedAt: '2026-09-07T12:15:00.654Z',
      });
      expect((await getBooks('server')).find((b) => b.id === existingBook.id)).toMatchObject({
        pagesRead: 72,
        lastReadAt: '2026-09-07T12:15:00.654Z',
      });

      // Unread remote progress with sentinel timestamp clears lastReadAt to null while setting serverUpdatedAt to now.
      await saveLocalProgress(legacyUnread, 'local-cfi', '/local/10', 0.1);
      const pendingState = await getReadingState(legacyUnread.id);
      await expect(
        acceptRemoteProgress(
          legacyUnread,
          {
            libraryId: 1,
            seriesId: 1,
            volumeId: 10,
            chapterId: 11,
            pageNum: 0,
            bookScrollId: null,
            lastModifiedUtc: '0001-01-01T00:00:00',
          },
          pendingState!.syncRevision!,
          pendingState!.localUpdatedAt,
        ),
      ).resolves.toBe(true);
      const resetState = await getReadingState(legacyUnread.id);
      expect(resetState?.serverUpdatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect((await getBooks('server')).find((b) => b.id === legacyUnread.id)).toMatchObject({
        pagesRead: 0,
        lastReadAt: null,
      });

      // Lineage remap with incoming 0001-01-01 sentinel preserves existing progress and normalized read date.
      const remapped = await reconcileBooks('server', [
        {
          ...existingBook,
          id: 'server:1:100',
          chapterId: 100,
          pagesRead: 0,
          lastReadAt: '0001-01-01T00:00:00',
        },
        legacyUnread,
      ]);
      expect(remapped).toEqual(new Map([[existingBook.id, 'server:1:100']]));
      expect((await getBooks('server')).find((b) => b.id === 'server:1:100')).toMatchObject({
        pagesRead: 72,
        lastReadAt: '2026-09-07T12:15:00.654Z',
      });

      // End-to-end API parsing + reconciliation: preserve leap dates and explicit offsets,
      // reject February 30 without rolling forward or wiping prior read dates, and honor unread sentinels.
      const [apiSeries] = normalizeSeriesPage([{ id: 42, libraryId: 1, format: 3, pages: 120 }]);
      const initialMapped = mapSeriesToBooks(
        'server',
        apiSeries!,
        normalizeSeriesDetail({
          chapters: [
            {
              id: 201,
              volumeId: 42,
              pages: 120,
              pagesRead: 30,
              lastReadingProgressUtc: '2024-02-29T14:30:00.1234567',
              files: [{ id: 201, format: 3, bytes: 2048 }],
            },
            {
              id: 202,
              volumeId: 42,
              pages: 120,
              pagesRead: 40,
              lastReadingProgressUtc: '2024-03-01T01:45:00+02:00',
              files: [{ id: 202, format: 3, bytes: 2048 }],
            },
            {
              id: 203,
              volumeId: 42,
              pages: 120,
              pagesRead: 12,
              lastReadingProgressUtc: '2026-02-30T10:00:00Z',
              files: [{ id: 203, format: 3, bytes: 2048 }],
            },
          ],
        }),
      );
      await reconcileBooks('server', initialMapped);
      await expect(getBookById('server:42:201')).resolves.toMatchObject({
        pagesRead: 30,
        lastReadAt: '2024-02-29T14:30:00.123Z',
      });
      await expect(getBookById('server:42:202')).resolves.toMatchObject({
        pagesRead: 40,
        lastReadAt: '2024-02-29T23:45:00.000Z',
      });
      await expect(getBookById('server:42:203')).resolves.toMatchObject({
        pagesRead: 12,
        lastReadAt: null,
      });

      // Follow-up refresh: chapter 201 gets malformed Feb 30 (preserves leap-day lastReadAt via remoteReadDateKnown=false),
      // while chapter 202 gets Kavita unread sentinel 0001-01-01 (clears lastReadAt to null).
      const followupMapped = mapSeriesToBooks(
        'server',
        apiSeries!,
        normalizeSeriesDetail({
          chapters: [
            {
              id: 201,
              volumeId: 42,
              pages: 120,
              pagesRead: 35,
              lastReadingProgressUtc: '2026-02-30T10:00:00',
              files: [{ id: 201, format: 3, bytes: 2048 }],
            },
            {
              id: 202,
              volumeId: 42,
              pages: 120,
              pagesRead: 0,
              lastReadingProgressUtc: '0001-01-01T00:00:00',
              files: [{ id: 202, format: 3, bytes: 2048 }],
            },
          ],
        }),
      );
      await reconcileBooks('server', followupMapped);
      await expect(getBookById('server:42:201')).resolves.toMatchObject({
        pagesRead: 35,
        lastReadAt: '2024-02-29T14:30:00.123Z',
      });
      await expect(getBookById('server:42:202')).resolves.toMatchObject({
        pagesRead: 0,
        lastReadAt: null,
      });
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  },
);

it('purges replaced-server books, reading state, queued progress, and reader preferences when rotating server id and removing the old server', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const initialServer = {
    ...testServer,
    id: 'primary',
    baseUrl: 'https://old.example.com',
    credentialRef: 'server_primary_api_key',
    kavitaVersion: '0.8.4',
    lastConnectedAt: '2026-09-07T00:00:00.000Z',
  };
  const oldServerBook: BookRecord = {
    ...existingBook,
    id: 'primary:1:10',
    serverId: 'primary',
  };
  await saveServer(initialServer);
  await setPreferences(
    new Map([
      ['uiTheme', 'eink'],
      ['libraryAuthor', 'Ursula K. Le Guin'],
      ['librarySeries', 'Earthsea'],
      ['readerBookmarks:primary:1:10', '[{"cfi":"epubcfi(/6/2)"}]'],
      ['readerAnnotations:primary:1:10', '[{"id":"a1"}]'],
      ['readerHistory:primary:1:10', '["epubcfi(/6/2)"]'],
    ]),
  );
  await reconcileBooks('primary', [oldServerBook]);
  await saveLocalProgress(oldServerBook, 'epubcfi(/6/4!/4/2)', '//body/p[4]', 0.5, 1);

  expect((await getPendingSync('primary')).length).toBe(1);
  expect(await getReadingState('primary:1:10')).not.toBeNull();

  const setItemSpy = vi.spyOn(storage, 'setItem');
  const rotatedServer = {
    ...initialServer,
    id: 'server_rotated',
    baseUrl: 'https://new.example.com',
    credentialRef: 'server_rotated_api_key',
  };
  await saveServer(rotatedServer, {
    staleCredentialRefs: ['server_primary_api_key', 'server_rotated_api_key'],
    replaceServerId: 'primary',
  });

  // Browser rotation commits serverConfig, durable staleCredentialRefs, and old-server purge in a single storage write
  expect(setItemSpy).toHaveBeenCalledTimes(1);
  await expect(getServer()).resolves.toEqual(rotatedServer);
  await expect(getBooks('primary')).resolves.toEqual([]);
  await expect(getBooks('server_rotated')).resolves.toEqual([]);
  await expect(getPendingSync('primary')).resolves.toEqual([]);
  await expect(getPendingSync('server_rotated')).resolves.toEqual([]);
  await expect(getReadingState('primary:1:10')).resolves.toBeNull();
  const prefs = await getPreferences([
    'uiTheme',
    'libraryAuthor',
    'librarySeries',
    'staleCredentialRefs',
    'readerBookmarks:primary:1:10',
    'readerAnnotations:primary:1:10',
    'readerHistory:primary:1:10',
  ]);
  expect(prefs.get('uiTheme')).toBe('eink');
  expect(prefs.has('libraryAuthor')).toBe(false);
  expect(prefs.has('librarySeries')).toBe(false);
  expect(prefs.get('staleCredentialRefs')).toBe(JSON.stringify(['server_primary_api_key']));
  expect(prefs.has('readerBookmarks:primary:1:10')).toBe(false);
  expect(prefs.has('readerAnnotations:primary:1:10')).toBe(false);
  expect(prefs.has('readerHistory:primary:1:10')).toBe(false);

  // Persist pendingServerIdentityGate atomically with server_config, then clear on removeServer
  await saveServer(rotatedServer, {
    serverIdentityBinding: '{"serverId":"server_rotated","accountKey":"1:reader"}',
    pendingIdentityGate: '{"serverId":"server_rotated","expectedAccountKey":"1:reader"}',
  });
  const gatedPrefs = await getPreferences(['serverIdentityBinding', 'pendingServerIdentityGate']);
  expect(gatedPrefs.get('serverIdentityBinding')).toBe(
    '{"serverId":"server_rotated","accountKey":"1:reader"}',
  );
  expect(gatedPrefs.get('pendingServerIdentityGate')).toBe(
    '{"serverId":"server_rotated","expectedAccountKey":"1:reader"}',
  );

  await removeServer('server_rotated');
  const clearedIdentityPrefs = await getPreferences([
    'serverIdentityBinding',
    'pendingServerIdentityGate',
  ]);
  expect(clearedIdentityPrefs.size).toBe(0);
});

it('hydrates and updates chapterLabel, serverPageNum, and serverXpath across browser progress helpers', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  await saveServer(testServer);
  await reconcileBooks(testServer.id, [existingBook]);

  await saveLocalProgress(
    existingBook,
    'epubcfi(/6/4!/4/2)',
    '//body/DocFragment[2]/body/p[3]',
    0.22,
    1,
    'Chapter 2: Arrival',
  );
  const queued = await getPendingSync(testServer.id);
  expect(queued).toHaveLength(1);
  const initialLocal = await getReadingState(existingBook.id);
  expect(initialLocal).toMatchObject({
    chapterLabel: 'Chapter 2: Arrival',
    serverPageNum: null,
    serverXpath: null,
    pendingSync: true,
  });

  await confirmSync(
    existingBook.id,
    '2026-09-08T10:00:00.000Z',
    queued[0]!.revision,
    queued[0]!.updatedAt,
    undefined,
    {
      pageNum: 2,
      bookScrollId: '//body/DocFragment[2]/body/p[3]',
    },
  );
  const confirmed = await getReadingState(existingBook.id);
  expect(confirmed).toMatchObject({
    chapterLabel: 'Chapter 2: Arrival',
    serverPageNum: 2,
    serverXpath: '//body/DocFragment[2]/body/p[3]',
    pendingSync: false,
  });

  // Subsequent offline/unsent local progress updates chapterLabel while preserving the last shared baseline
  await saveLocalProgress(
    existingBook,
    'epubcfi(/6/6!/4/8)',
    '//body/DocFragment[3]/body/p[5]',
    0.38,
    2,
    'Chapter 3: Crossing',
  );
  const unsent = await getReadingState(existingBook.id);
  expect(unsent).toMatchObject({
    chapterLabel: 'Chapter 3: Crossing',
    serverPageNum: 2,
    serverXpath: '//body/DocFragment[2]/body/p[3]',
    pendingSync: true,
  });

  // Accepting remote progress records the remote locator as the new baseline and clears stale local chapterLabel
  const accepted = await acceptRemoteProgress(
    existingBook,
    {
      libraryId: existingBook.libraryId,
      seriesId: existingBook.seriesId,
      volumeId: existingBook.volumeId,
      chapterId: existingBook.chapterId,
      pageNum: 60,
      bookScrollId: '//body/DocFragment[6]/body/p[1]',
      lastModifiedUtc: '2026-09-08T11:00:00Z',
    },
    unsent!.syncRevision!,
    unsent!.localUpdatedAt,
  );
  expect(accepted).toBe(true);
  const afterAccept = await getReadingState(existingBook.id);
  expect(afterAccept).toMatchObject({
    cfi: '',
    chapterLabel: null,
    serverPageNum: 60,
    serverXpath: '//body/DocFragment[6]/body/p[1]',
    pendingSync: false,
  });

  // saveRemoteProgress also updates serverPageNum and serverXpath
  const savedRemote = await saveRemoteProgress(
    existingBook,
    {
      libraryId: existingBook.libraryId,
      seriesId: existingBook.seriesId,
      volumeId: existingBook.volumeId,
      chapterId: existingBook.chapterId,
      pageNum: 75,
      bookScrollId: '//body/DocFragment[8]/body/p[2]',
      lastModifiedUtc: '2026-09-08T12:00:00Z',
    },
    afterAccept,
  );
  expect(savedRemote).toBe(true);
  await expect(getReadingState(existingBook.id)).resolves.toMatchObject({
    chapterLabel: null,
    serverPageNum: 75,
    serverXpath: '//body/DocFragment[8]/body/p[2]',
    pendingSync: false,
  });
});

it('bootstraps a legacy browser baseline only while the probed reading revision is unchanged', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  await saveServer(testServer);
  await reconcileBooks(testServer.id, [existingBook]);

  const xpath = '//body/DocFragment[2]/body/p[3]';
  const remote = {
    libraryId: existingBook.libraryId,
    seriesId: existingBook.seriesId,
    volumeId: existingBook.volumeId,
    chapterId: existingBook.chapterId,
    pageNum: 20,
    bookScrollId: xpath,
    lastModifiedUtc: '2026-09-08T12:00:00Z',
  };
  await saveRemoteProgress(existingBook, remote, null, 'epubcfi(/6/4!/4/2/1:12)');

  const legacySnapshot = JSON.parse(
    localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
  ) as {
    readingState: Record<string, Record<string, unknown>>;
  };
  delete legacySnapshot.readingState[existingBook.id]!.serverPageNum;
  delete legacySnapshot.readingState[existingBook.id]!.serverXpath;
  localStorage.setItem(BROWSER_READING_STATE_STORAGE_KEY, JSON.stringify(legacySnapshot));

  const legacy = await getReadingState(existingBook.id);
  expect(legacy).toMatchObject({ serverPageNum: null, serverXpath: null, pendingSync: false });
  expect(
    await bootstrapReadingBaseline(existingBook, remote, {
      ...legacy!,
      localUpdatedAt: 'stale-read-revision',
    }),
  ).toBe(false);
  expect(await getReadingState(existingBook.id)).toMatchObject({
    serverPageNum: null,
    serverXpath: null,
  });

  expect(await bootstrapReadingBaseline(existingBook, remote, legacy!)).toBe(true);
  await expect(getReadingState(existingBook.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/4!/4/2/1:12)',
    serverPageNum: 20,
    serverXpath: xpath,
    serverUpdatedAt: '2026-09-08T12:00:00.000Z',
    pendingSync: false,
  });
});

it('syncs live download baselines, preserves recovery catalog baselines, scales completions and in-progress queues, and strips incompatible remote XPaths in browser storage', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  await saveServer({ ...testServer, id: 'primary' });

  // 1. Live download of a 220 KB, 25-chapter EPUB over a stale 150 KB, 10-page catalog entry
  const staleEntry = createTestBook({
    id: 'primary:10:100',
    serverId: 'primary',
    seriesId: 10,
    chapterId: 100,
    pages: 10,
    fileSize: 150_000,
    remoteFileSize: 150_000,
  });
  await reconcileBooks('primary', [staleEntry]);
  await markDownloaded(staleEntry.id, 'books/primary-10-100.epub', 220_000, {
    downloadedBytes: 220_000,
    downloadedPages: 25,
  });
  let [liveBook] = await getBooks('primary');
  expect(liveBook).toMatchObject({
    pages: 25,
    fileSize: 220_000,
    remoteFileSize: 220_000,
    downloadedBytes: 220_000,
    downloadedPages: 25,
    downloadOutdated: false,
  });

  // Refreshing catalog with the 220 KB, 25-page server snapshot keeps downloadOutdated = false and uploads pageNum = 10 at spineIndex 9
  await reconcileBooks('primary', [
    {
      ...staleEntry,
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
    },
  ]);
  [liveBook] = await getBooks('primary');
  expect(liveBook).toMatchObject({
    pages: 25,
    fileSize: 220_000,
    downloadedBytes: 220_000,
    downloadedPages: 25,
    downloadOutdated: false,
  });
  await saveLocalProgress(
    liveBook!,
    'epubcfi(/6/20!/4/2/1:0)',
    '//body/DocFragment[10]/body/p[1]',
    0.4,
    9,
  );
  const livePending = await getPendingSync('primary');
  expect(JSON.parse(livePending[0]!.payload)).toMatchObject({
    chapterId: 100,
    pageNum: 9,
    bookScrollId: '//body/p[1]',
  });
  await expect(
    getActivePendingSyncItem(
      'primary',
      livePending[0]!.bookId,
      livePending[0]!.revision,
      livePending[0]!.updatedAt,
    ),
  ).resolves.toEqual(livePending[0]);
  await expect(
    getActivePendingSyncItem(
      'primary',
      livePending[0]!.bookId,
      livePending[0]!.revision + 1,
      livePending[0]!.updatedAt,
    ),
  ).resolves.toBeNull();
  await expect(
    getActivePendingSyncItem(
      'primary',
      livePending[0]!.bookId,
      livePending[0]!.revision,
      '1999-01-01T00:00:00.000Z',
    ),
  ).resolves.toBeNull();

  // 2. Startup recovery keeps catalog remoteFileSize and pages unchanged
  const recoveryEntry = createTestBook({
    id: 'primary:11:110',
    serverId: 'primary',
    seriesId: 11,
    chapterId: 110,
    pages: 25,
    fileSize: 220_000,
    remoteFileSize: 220_000,
  });
  await reconcileBooks('primary', [recoveryEntry]);
  await markDownloaded(recoveryEntry.id, 'books/primary-11-110.epub', 150_000, {
    downloadedBytes: 150_000,
    downloadedPages: 10,
    preserveCatalogBaseline: true,
  });
  const [recoveredBook] = await getBooks('primary');
  expect(recoveredBook).toMatchObject({
    pages: 25,
    fileSize: 150_000,
    remoteFileSize: 220_000,
    downloadedBytes: 150_000,
    downloadedPages: 10,
    downloadOutdated: true,
  });

  // 3. Offline completion of a 10-page book upgraded to 25 pages uploads pageNum = 25
  const completedTen = createTestBook({
    id: 'primary:12:120',
    serverId: 'primary',
    seriesId: 12,
    chapterId: 120,
    pages: 10,
    fileSize: 150_000,
    remoteFileSize: 150_000,
  });
  await reconcileBooks('primary', [completedTen]);
  await markDownloaded(completedTen.id, 'books/primary-12-120.epub', 150_000, {
    downloadedBytes: 150_000,
    downloadedPages: 10,
  });
  await markBookCompleted((await getBooks('primary'))[0]!);
  await reconcileBooks('primary', [
    { ...completedTen, pages: 25, fileSize: 220_000, remoteFileSize: 220_000 },
  ]);
  const completedPending = await getPendingSync('primary');
  expect(JSON.parse(completedPending[0]!.payload)).toMatchObject({
    chapterId: 120,
    pageNum: 25,
    bookScrollId: null,
  });
  await expect(
    getActivePendingSyncItem(
      'primary',
      completedPending[0]!.bookId,
      completedPending[0]!.revision,
      completedPending[0]!.updatedAt,
    ),
  ).resolves.toEqual(completedPending[0]);

  // 4. In-progress 10-page book at pageNum = 5 upgraded in place and via lineage remap to 25 pages uploads pageNum = 13
  const inProgressTen = createTestBook({
    id: 'primary:13:130',
    serverId: 'primary',
    seriesId: 13,
    chapterId: 130,
    pages: 10,
    fileSize: 150_000,
    remoteFileSize: 150_000,
    chapterKey: 'isbn:9780000000130',
  });
  await reconcileBooks('primary', [inProgressTen]);
  await markDownloaded(inProgressTen.id, 'books/primary-13-130.epub', 150_000, {
    downloadedBytes: 150_000,
    downloadedPages: 10,
  });
  await saveLocalProgress(
    (await getBooks('primary'))[0]!,
    'epubcfi(/6/10!/4/2/1:0)',
    '//body/DocFragment[5]/body/p[1]',
    0.5,
    4,
  );
  // In-place upgrade 10 -> 25
  await reconcileBooks('primary', [
    { ...inProgressTen, pages: 25, fileSize: 220_000, remoteFileSize: 220_000 },
  ]);
  expect((await getBooks('primary'))[0]!.pagesRead).toBe(10);
  const inPlacePending = await getPendingSync('primary');
  expect(JSON.parse(inPlacePending[0]!.payload)).toMatchObject({
    chapterId: 130,
    pageNum: 10,
    bookScrollId: null,
  });
  await expect(
    getActivePendingSyncItem(
      'primary',
      inPlacePending[0]!.bookId,
      inPlacePending[0]!.revision,
      inPlacePending[0]!.updatedAt,
    ),
  ).resolves.toEqual(inPlacePending[0]);
  // Subsequent lineage remap at 25 pages must not double-scale 13 -> 33
  await reconcileBooks('primary', [
    {
      ...inProgressTen,
      id: 'primary:14:140',
      seriesId: 14,
      chapterId: 140,
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
    },
  ]);
  const [remappedBook] = await getBooks('primary');
  expect(remappedBook!.pagesRead).toBe(10);
  const remappedPending = await getPendingSync('primary');
  expect(JSON.parse(remappedPending[0]!.payload)).toMatchObject({
    seriesId: 14,
    chapterId: 140,
    pageNum: 10,
    bookScrollId: null,
  });
  await expect(
    getActivePendingSyncItem(
      'primary',
      remappedPending[0]!.bookId,
      remappedPending[0]!.revision,
      remappedPending[0]!.updatedAt,
    ),
  ).resolves.toEqual(remappedPending[0]);
  await expect(
    getActivePendingSyncItem(
      'primary',
      remappedPending[0]!.bookId,
      remappedPending[0]!.revision + 1,
      remappedPending[0]!.updatedAt,
    ),
  ).resolves.toBeNull();
  await expect(
    getActivePendingSyncItem(
      'primary',
      inProgressTen.id,
      remappedPending[0]!.revision,
      remappedPending[0]!.updatedAt,
    ),
  ).resolves.toBeNull();

  // 5. Adopting remote progress onto the outdated 10-chapter local copy strips xpath
  const readingBefore = await getReadingState(remappedBook!.id);
  const adoptedConflict = await acceptRemoteProgress(
    remappedBook!,
    {
      libraryId: 1,
      seriesId: 14,
      volumeId: 10,
      chapterId: 140,
      pageNum: 22,
      bookScrollId: '//body/DocFragment[22]/body/p[1]',
      lastModifiedUtc: '2026-09-10T00:00:00.000Z',
    },
    readingBefore!.syncRevision!,
    readingBefore!.localUpdatedAt,
  );
  expect(adoptedConflict).toBe(true);
  const afterConflictAdopt = await getReadingState(remappedBook!.id);
  expect(afterConflictAdopt).toMatchObject({
    cfi: '',
    xpath: null,
    percentage: 0.88,
    pendingSync: false,
  });

  const savedFurther = await saveRemoteProgress(
    remappedBook!,
    {
      libraryId: 1,
      seriesId: 14,
      volumeId: 10,
      chapterId: 140,
      pageNum: 23,
      bookScrollId: '//body/DocFragment[23]/body/p[1]',
      lastModifiedUtc: '2026-09-11T00:00:00.000Z',
    },
    afterConflictAdopt,
  );
  expect(savedFurther).toBe(true);
  expect(await getReadingState(remappedBook!.id)).toMatchObject({
    cfi: '',
    xpath: null,
    percentage: 0.92,
  });
});

it('remaps overlapping ISBN shifts (10, 11 -> 11, 12) and swaps (10 <-> 11) in browser storage and flushes progress to each work updated chapter', async () => {
  const { flushProgress } = await import('../sync/sync');
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  await resetLocalDatabase();
  await saveServer({ ...testServer, id: 'primary' });

  const bookA: BookRecord = createTestBook({
    id: 'primary:1:10',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 100,
    chapterId: 10,
    title: 'First Foundation',
    author: 'Isaac Asimov',
    series: 'Foundation',
    pages: 100,
    pagesRead: 0,
    chapterKey: 'isbn:9780553293357',
  });
  const bookB: BookRecord = createTestBook({
    id: 'primary:1:11',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 101,
    chapterId: 11,
    title: 'Foundation and Empire',
    author: 'Isaac Asimov',
    series: 'Foundation',
    pages: 200,
    pagesRead: 0,
    chapterKey: 'isbn:9780553293371',
  });

  await reconcileBooks('primary', [bookA, bookB]);
  await markDownloaded('primary:1:10', 'books/primary-1-10.epub', 111_000);
  await markDownloaded('primary:1:11', 'books/primary-1-11.epub', 222_000);
  await saveLocalProgress(bookA, 'epubcfi(/6/2!/4/2)', '/body/p[2]', 0.25);
  await saveLocalProgress(bookB, 'epubcfi(/6/8!/4/6)', '/body/p[8]', 0.6);
  await setPreferences(
    new Map([
      ['readerBookmarks:primary:1:10', '[{"id":"bm-a"}]'],
      ['readerAnnotations:primary:1:10', '[{"id":"ann-a"}]'],
      ['readerBookmarks:primary:1:11', '[{"id":"bm-b"}]'],
      ['readerAnnotations:primary:1:11', '[{"id":"ann-b"}]'],
    ]),
  );

  // Shift 10 -> 11 and 11 -> 12 simultaneously.
  const shiftedA: BookRecord = {
    ...bookA,
    id: 'primary:1:11',
    volumeId: 111,
    chapterId: 11,
    pagesRead: 0,
    lastReadAt: null,
  };
  const shiftedB: BookRecord = {
    ...bookB,
    id: 'primary:1:12',
    volumeId: 112,
    chapterId: 12,
    pagesRead: 0,
    lastReadAt: null,
  };
  const shiftRemaps = await reconcileBooks('primary', [shiftedA, shiftedB]);
  expect(shiftRemaps).toEqual(
    new Map([
      ['primary:1:10', 'primary:1:11'],
      ['primary:1:11', 'primary:1:12'],
    ]),
  );

  await expect(getBookById('primary:1:11')).resolves.toMatchObject({
    id: 'primary:1:11',
    title: 'First Foundation',
    downloadPath: 'books/primary-1-10.epub',
    downloadStatus: 'available',
    pagesRead: 25,
  });
  await expect(getBookById('primary:1:12')).resolves.toMatchObject({
    id: 'primary:1:12',
    title: 'Foundation and Empire',
    downloadPath: 'books/primary-1-11.epub',
    downloadStatus: 'available',
    pagesRead: 120,
  });
  await expect(getReadingState('primary:1:11')).resolves.toMatchObject({
    cfi: 'epubcfi(/6/2!/4/2)',
    percentage: 0.25,
    pendingSync: true,
  });
  await expect(getReadingState('primary:1:12')).resolves.toMatchObject({
    cfi: 'epubcfi(/6/8!/4/6)',
    percentage: 0.6,
    pendingSync: true,
  });
  const shiftedPrefs = await getPreferences([
    'readerBookmarks:primary:1:10',
    'readerBookmarks:primary:1:11',
    'readerAnnotations:primary:1:11',
    'readerBookmarks:primary:1:12',
    'readerAnnotations:primary:1:12',
  ]);
  expect(shiftedPrefs.has('readerBookmarks:primary:1:10')).toBe(false);
  expect(shiftedPrefs.get('readerBookmarks:primary:1:11')).toBe('[{"id":"bm-a"}]');
  expect(shiftedPrefs.get('readerAnnotations:primary:1:11')).toBe('[{"id":"ann-a"}]');
  expect(shiftedPrefs.get('readerBookmarks:primary:1:12')).toBe('[{"id":"bm-b"}]');
  expect(shiftedPrefs.get('readerAnnotations:primary:1:12')).toBe('[{"id":"ann-b"}]');

  // Stale writer targeting vacated primary:1:10 routes to primary:1:11 (Book A), not primary:1:12 (Book B).
  await setPreference('readerHistory:primary:1:10', '["hist-a"]');
  const stack = JSON.stringify([{ cfi: 'epubcfi(/6/2!/4/4)', href: 'chapter.xhtml' }]);
  await setPreference('readerReturnStack:primary:1:10', stack);
  const stackPrefs = await getPreferences([
    'readerReturnStack:primary:1:10',
    'readerReturnStack:primary:1:11',
    'readerReturnStack:primary:1:12',
  ]);
  expect(stackPrefs).toEqual(new Map([['readerReturnStack:primary:1:11', stack]]));
  await setPreference('readerReturnStack:primary:1:10', '[]');
  expect(await getPreferences(['readerReturnStack:primary:1:11'])).toEqual(
    new Map([['readerReturnStack:primary:1:11', '[]']]),
  );
  const postHistoryPrefs = await getPreferences([
    'readerHistory:primary:1:11',
    'readerHistory:primary:1:12',
  ]);
  expect(postHistoryPrefs.get('readerHistory:primary:1:11')).toBe('["hist-a"]');
  expect(postHistoryPrefs.has('readerHistory:primary:1:12')).toBe(false);

  // Now swap chapter IDs between the two books (11 <-> 12).
  const swappedBAt11: BookRecord = {
    ...shiftedB,
    id: 'primary:1:11',
    volumeId: 211,
    chapterId: 11,
    pagesRead: 0,
    lastReadAt: null,
  };
  const swappedAAt12: BookRecord = {
    ...shiftedA,
    id: 'primary:1:12',
    volumeId: 212,
    chapterId: 12,
    pagesRead: 0,
    lastReadAt: null,
  };
  const swapRemaps = await reconcileBooks('primary', [swappedBAt11, swappedAAt12]);
  expect(swapRemaps).toEqual(
    new Map([
      ['primary:1:11', 'primary:1:12'],
      ['primary:1:12', 'primary:1:11'],
    ]),
  );

  await expect(getBookById('primary:1:11')).resolves.toMatchObject({
    id: 'primary:1:11',
    title: 'Foundation and Empire',
    downloadPath: 'books/primary-1-11.epub',
    pagesRead: 120,
  });
  await expect(getBookById('primary:1:12')).resolves.toMatchObject({
    id: 'primary:1:12',
    title: 'First Foundation',
    downloadPath: 'books/primary-1-10.epub',
    pagesRead: 25,
  });
  await expect(getReadingState('primary:1:11')).resolves.toMatchObject({
    cfi: 'epubcfi(/6/8!/4/6)',
    percentage: 0.6,
  });
  await expect(getReadingState('primary:1:12')).resolves.toMatchObject({
    cfi: 'epubcfi(/6/2!/4/2)',
    percentage: 0.25,
  });
  const swappedPrefs = await getPreferences([
    'readerBookmarks:primary:1:11',
    'readerAnnotations:primary:1:11',
    'readerBookmarks:primary:1:12',
    'readerAnnotations:primary:1:12',
    'readerHistory:primary:1:12',
  ]);
  expect(swappedPrefs.get('readerBookmarks:primary:1:11')).toBe('[{"id":"bm-b"}]');
  expect(swappedPrefs.get('readerAnnotations:primary:1:11')).toBe('[{"id":"ann-b"}]');
  expect(swappedPrefs.get('readerBookmarks:primary:1:12')).toBe('[{"id":"bm-a"}]');
  expect(swappedPrefs.get('readerAnnotations:primary:1:12')).toBe('[{"id":"ann-a"}]');
  expect(swappedPrefs.get('readerHistory:primary:1:12')).toBe('["hist-a"]');

  const uploaded: Array<{
    chapterId: number;
    volumeId: number;
    pageNum: number;
    bookScrollId?: string | null;
  }> = [];
  await flushProgress(
    {
      saveProgress: vi.fn(async (payload) => {
        uploaded.push(payload);
      }),
      getProgress: vi.fn(async () => null),
    } as never,
    'primary',
  );
  expect(uploaded).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        chapterId: 12,
        volumeId: 212,
        pageNum: 25,
        bookScrollId: '/body/p[2]',
      }),
      expect.objectContaining({
        chapterId: 11,
        volumeId: 211,
        pageNum: 120,
        bookScrollId: '/body/p[8]',
      }),
    ]),
  );
});

it('retains displaced local books at remoteAvailable=false without merging state into a recycled chapter ID in browser storage', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  await resetLocalDatabase();
  await saveServer({ ...testServer, id: 'primary' });

  const oldOfflineWork: BookRecord = createTestBook({
    id: 'primary:1:10',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 100,
    chapterId: 10,
    title: 'Removed Offline Novel',
    author: 'Author One',
    series: 'Anthology',
    pages: 150,
    pagesRead: 0,
    chapterKey: 'number:1',
  });
  const unretainedWork: BookRecord = createTestBook({
    id: 'primary:1:11',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 101,
    chapterId: 11,
    title: 'Ephemeral Server Book',
    author: 'Author One',
    series: 'Anthology',
    pages: 90,
    pagesRead: 30,
    lastReadAt: '2026-09-01T00:00:00.000Z',
    chapterKey: 'number:2',
  });

  await reconcileBooks('primary', [oldOfflineWork, unretainedWork]);
  await markDownloaded('primary:1:10', 'books/primary-1-10.epub', 180_000);
  await saveLocalProgress(oldOfflineWork, 'epubcfi(/6/4!/4/2)', '/body/p[5]', 0.5);
  await setPreference('readerAnnotations:primary:1:10', '[{"id":"offline-note"}]');

  // Kavita deletes both chapters and reuses IDs 10 and 11 for completely different works.
  const recycled10: BookRecord = createTestBook({
    id: 'primary:1:10',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 200,
    chapterId: 10,
    title: 'Brand New Novel',
    author: 'Author Two',
    series: 'Anthology',
    pages: 300,
    pagesRead: 0,
    lastReadAt: null,
    chapterKey: 'number:1',
  });
  const recycled11: BookRecord = createTestBook({
    id: 'primary:1:11',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 201,
    chapterId: 11,
    title: 'Second Brand New Novel',
    author: 'Author Two',
    series: 'Anthology',
    pages: 240,
    pagesRead: 0,
    lastReadAt: null,
    chapterKey: 'number:2',
  });

  const remaps = await reconcileBooks('primary', [recycled10, recycled11]);
  expect(remaps.size).toBe(0);

  const booksAfter = await getBooks('primary');
  expect(booksAfter.map((b) => b.id).sort()).toEqual([
    'primary:1:10',
    'primary:1:10:offline',
    'primary:1:11',
  ]);

  const active10 = booksAfter.find((b) => b.id === 'primary:1:10')!;
  expect(active10).toMatchObject({
    title: 'Brand New Novel',
    author: 'Author Two',
    remoteAvailable: true,
    downloadPath: null,
    downloadStatus: 'none',
    pagesRead: 0,
    lastReadAt: null,
    hasLocalData: false,
  });

  const active11 = booksAfter.find((b) => b.id === 'primary:1:11')!;
  expect(active11).toMatchObject({
    title: 'Second Brand New Novel',
    remoteAvailable: true,
    downloadPath: null,
    pagesRead: 0,
    lastReadAt: null,
  });

  const retainedOffline = booksAfter.find((b) => b.id === 'primary:1:10:offline')!;
  expect(retainedOffline).toMatchObject({
    title: 'Removed Offline Novel',
    author: 'Author One',
    remoteAvailable: false,
    downloadPath: 'books/primary-1-10.epub',
    downloadStatus: 'available',
    pagesRead: 75,
    hasLocalData: true,
  });

  await expect(getReadingState('primary:1:10')).resolves.toBeNull();
  await expect(getReadingState('primary:1:10:offline')).resolves.toMatchObject({
    cfi: 'epubcfi(/6/4!/4/2)',
    percentage: 0.5,
  });
  const prefs = await getPreferences([
    'readerAnnotations:primary:1:10',
    'readerAnnotations:primary:1:10:offline',
  ]);
  expect(prefs.has('readerAnnotations:primary:1:10')).toBe(false);
  expect(prefs.get('readerAnnotations:primary:1:10:offline')).toBe('[{"id":"offline-note"}]');

  // Retained offline book must not upload queued progress to the usurping book's chapter.
  await expect(getPendingSync('primary')).resolves.toEqual([]);
});

it('splits browser state across compact keys and omits synopses and default fields', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  await saveServer(testServer);
  const compactCandidate = createTestBook({
    id: `${testServer.id}:10:100`,
    serverId: testServer.id,
    libraryId: 1,
    seriesId: 10,
    volumeId: 10,
    chapterId: 100,
    fileId: 1000,
    title: 'Compact Book',
    author: 'Ursula K. Le Guin',
    writers: ['Ursula K. Le Guin'],
    series: 'Hainish Cycle',
    descriptionHtml: '<p>Very long HTML synopsis that should not be persisted in Web Storage</p>',
    format: 'epub',
    pages: 320,
    pagesRead: 0,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 524288,
    remoteFileSize: 524288,
    chapterEpubIndex: 0,
    multiFileChapter: false,
    syncProgress: true,
    remoteAvailable: true,
  });
  const fingerprint: SeriesFingerprint = {
    seriesId: 10,
    libraryId: 1,
    name: 'Hainish Cycle',
    format: 3,
    pages: 320,
    pagesRead: 0,
    created: '2026-01-01T00:00:00Z',
    latestReadDate: '0001-01-01T00:00:00',
    lastChapterAddedUtc: '2026-01-02T00:00:00Z',
  };

  await reconcileBooks(testServer.id, [compactCandidate], {
    seriesFingerprints: [fingerprint],
  });

  const rawBooksBeforeProgress = storage.getItem(BROWSER_BOOKS_STORAGE_KEY);
  expect(rawBooksBeforeProgress).not.toBeNull();
  const parsedBooksPayload = JSON.parse(rawBooksBeforeProgress!) as {
    serverId?: string;
    books: Array<Record<string, unknown>>;
  };
  expect(parsedBooksPayload.serverId).toBe(testServer.id);
  const storedRawBook = parsedBooksPayload.books[0]!;
  expect(storedRawBook.descriptionHtml).toBeUndefined();
  expect(storedRawBook.id).toBeUndefined();
  expect(storedRawBook.serverId).toBeUndefined();
  expect(storedRawBook.writers).toBeUndefined();
  expect(storedRawBook.format).toBeUndefined();
  expect(storedRawBook.pagesRead).toBeUndefined();
  expect(storedRawBook.downloadStatus).toBeUndefined();
  expect(storedRawBook.downloadPath).toBeUndefined();
  expect(storedRawBook.remoteFileSize).toBeUndefined();
  expect(storedRawBook.chapterEpubIndex).toBeUndefined();
  expect(storedRawBook.multiFileChapter).toBeUndefined();
  expect(storedRawBook.syncProgress).toBeUndefined();
  expect(storedRawBook.remoteAvailable).toBeUndefined();

  await saveLocalProgress(compactCandidate, 'epubcfi(/6/2!/4/2)', '//body/p[1]', 0.25, 1);

  expect(storage.getItem(BROWSER_STORAGE_KEY)).toBeNull();
  expect(storage.getItem(BROWSER_SHELVES_STORAGE_KEY)).toBeNull();
  expect(storage.getItem(BROWSER_FINGERPRINTS_STORAGE_KEY)).not.toBeNull();
  expect(storage.getItem(BROWSER_READING_STATE_STORAGE_KEY)).not.toBeNull();

  const hydratedBooks = await getBooks(testServer.id);
  expect(hydratedBooks).toHaveLength(1);
  expect(hydratedBooks[0]).toMatchObject({
    id: compactCandidate.id,
    serverId: testServer.id,
    fileId: 1000,
    title: 'Compact Book',
    author: 'Ursula K. Le Guin',
    descriptionHtml: null,
    format: 'epub',
    pages: 320,
    pagesRead: 1,
    downloadStatus: 'none',
    fileSize: 524288,
    remoteFileSize: 524288,
    chapterEpubIndex: 0,
    multiFileChapter: false,
    syncProgress: true,
    remoteAvailable: true,
  });
  const syncState = await getSeriesSyncState(testServer.id);
  expect(syncState.fingerprints.get(10)?.latestReadDate).toBe('0001-01-01T00:00:00');
});

it('rolls back earlier browser storage keys atomically when a later key exceeds quota', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  await saveServer(testServer);
  const initialBook = createTestBook({
    id: `${testServer.id}:1:10`,
    serverId: testServer.id,
    seriesId: 1,
    chapterId: 10,
    title: 'Initial Safe Title',
  });
  await reconcileBooks(testServer.id, [initialBook], {
    seriesFingerprints: [
      {
        seriesId: 1,
        libraryId: 1,
        name: 'Series 1',
        format: 3,
        pages: 100,
        pagesRead: 0,
        created: '2026-01-01T00:00:00Z',
        latestReadDate: '0001-01-01T00:00:00',
        lastChapterAddedUtc: '2026-01-01T00:00:00Z',
      },
    ],
  });
  await saveLocalProgress(initialBook, 'epubcfi(/6/2!/4/2)', '//body/p[1]', 0.4, 1);

  const booksSnapshotBefore = storage.getItem(BROWSER_BOOKS_STORAGE_KEY);
  const fingerprintsSnapshotBefore = storage.getItem(BROWSER_FINGERPRINTS_STORAGE_KEY);
  const readingSnapshotBefore = storage.getItem(BROWSER_READING_STATE_STORAGE_KEY);

  let setItemAttempt = 0;
  const originalSetItem = storage.setItem.bind(storage);
  vi.spyOn(storage, 'setItem').mockImplementation((key: string, value: string) => {
    setItemAttempt += 1;
    if (setItemAttempt === 2) {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    }
    originalSetItem(key, value);
  });

  await expect(
    reconcileBooks(testServer.id, [{ ...initialBook, title: 'Mutated Title' }], {
      seriesFingerprints: [
        {
          seriesId: 1,
          libraryId: 1,
          name: 'Mutated Series',
          format: 3,
          pages: 200,
          pagesRead: 0,
          created: '2026-01-01T00:00:00Z',
          latestReadDate: '0001-01-01T00:00:00',
          lastChapterAddedUtc: '2026-01-02T00:00:00Z',
        },
      ],
    }),
  ).rejects.toThrow('Quota exceeded');

  expect(storage.getItem(BROWSER_BOOKS_STORAGE_KEY)).toBe(booksSnapshotBefore);
  expect(storage.getItem(BROWSER_FINGERPRINTS_STORAGE_KEY)).toBe(fingerprintsSnapshotBefore);
  expect(storage.getItem(BROWSER_READING_STATE_STORAGE_KEY)).toBe(readingSnapshotBefore);
  await expect(getPendingSync(testServer.id)).resolves.toHaveLength(1);
});

it('clears stale server baselines and queues a replacement chapter upload on unread rescan remaps, and persists resolvedCfi on acceptRemoteProgress', async () => {
  const original = createTestBook({
    id: 'primary:1:10',
    serverId: 'primary',
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    fileId: 500,
    pages: 100,
    pagesRead: 80,
    lastReadAt: '2026-09-01T10:00:00.000Z',
  });
  await reconcileBooks('primary', [original]);
  await saveRemoteProgress(
    original,
    {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 80,
      bookScrollId: '//body/DocFragment[8]/body/p[2]',
      lastModifiedUtc: '2026-09-01T10:00:00.000Z',
    },
    null,
    'epubcfi(/6/16!/4/4)',
  );

  await expect(getReadingState(original.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/16!/4/4)',
    percentage: 0.8,
    pendingSync: false,
    serverPageNum: 80,
    serverXpath: '//body/DocFragment[8]/body/p[2]',
  });

  const rescanned = createTestBook({
    ...original,
    id: 'primary:20:99',
    volumeId: 20,
    chapterId: 99,
    fileId: 500,
    pagesRead: 0,
    lastReadAt: '0001-01-01T00:00:00',
  });
  const remaps = await reconcileBooks('primary', [rescanned]);
  expect(remaps).toEqual(new Map([[original.id, rescanned.id]]));

  const remappedState = await getReadingState(rescanned.id);
  expect(remappedState).toMatchObject({
    cfi: 'epubcfi(/6/16!/4/4)',
    xpath: '//body/DocFragment[8]/body/p[2]',
    percentage: 0.8,
    pendingSync: true,
    serverPageNum: null,
    serverXpath: null,
    serverUpdatedAt: null,
  });

  const pending = await getPendingSync('primary');
  expect(pending).toHaveLength(1);
  expect(pending[0]!.bookId).toBe(rescanned.id);
  expect(JSON.parse(pending[0]!.payload)).toMatchObject({
    libraryId: 1,
    seriesId: 1,
    volumeId: 20,
    chapterId: 99,
    pageNum: 80,
    bookScrollId: '//body/DocFragment[8]/body/p[2]',
  });

  // acceptRemoteProgress persists resolvedCfi when local download is current
  await expect(
    acceptRemoteProgress(
      rescanned,
      {
        libraryId: 1,
        seriesId: 1,
        volumeId: 20,
        chapterId: 99,
        pageNum: 90,
        bookScrollId: '//body/DocFragment[9]/body/p[1]',
        lastModifiedUtc: '2026-09-02T12:00:00.000Z',
      },
      remappedState!.syncRevision!,
      remappedState!.localUpdatedAt,
      'epubcfi(/6/18!/4/2)',
    ),
  ).resolves.toBe(true);
  await expect(getReadingState(rescanned.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/18!/4/2)',
    xpath: '//body/DocFragment[9]/body/p[1]',
    percentage: 0.9,
    pendingSync: false,
    serverPageNum: 90,
  });
  await expect(getPendingSync('primary')).resolves.toEqual([]);
});

it('queues chapter-scoped bookScrollId with single-spine pageNum 1 and projects localPercentage and hasActiveLocator onto BookRecord', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  const singleSpine = createTestBook({
    id: 'primary:77:770',
    serverId: 'primary',
    seriesId: 77,
    chapterId: 770,
    pages: 1,
    pagesRead: 0,
  });
  const multiSpine = createTestBook({
    id: 'primary:78:780',
    serverId: 'primary',
    seriesId: 78,
    chapterId: 780,
    pages: 10,
    pagesRead: 0,
  });
  await reconcileBooks('primary', [singleSpine, multiSpine]);

  await saveLocalProgress(
    singleSpine,
    'epubcfi(/6/2!/4/10/1:0)',
    '//body/DocFragment[1]/body/p[5]',
    0.52,
    0,
  );
  const [hydratedSingle] = await getBooks('primary', { ids: [singleSpine.id] });
  expect(hydratedSingle).toMatchObject({
    id: singleSpine.id,
    pages: 1,
    pagesRead: 1,
    localPercentage: 0.52,
    hasActiveLocator: true,
  });
  await expect(getReadingState(singleSpine.id)).resolves.toMatchObject({
    cfi: 'epubcfi(/6/2!/4/10/1:0)',
    xpath: '//body/DocFragment[1]/body/p[5]',
    percentage: 0.52,
  });

  const pendingSingle = (await getPendingSync('primary')).find(
    (item) => item.bookId === singleSpine.id,
  )!;
  expect(JSON.parse(pendingSingle.payload)).toMatchObject({
    chapterId: 770,
    pageNum: 1,
    bookScrollId: '//body/p[5]',
  });

  // Chapters 0..8 on a 10-chapter EPUB upload zero-based spineIndex and chapter-scoped bookScrollId
  for (let spineIndex = 0; spineIndex <= 8; spineIndex += 1) {
    await saveLocalProgress(
      multiSpine,
      `epubcfi(/6/${(spineIndex + 1) * 2}!/4/4)`,
      `//body/DocFragment[${spineIndex + 1}]/body/p[2]`,
      (spineIndex + 0.3) / 10,
      spineIndex,
    );
    const pendingMulti = (await getPendingSync('primary')).find(
      (item) => item.bookId === multiSpine.id,
    )!;
    expect(JSON.parse(pendingMulti.payload)).toMatchObject({
      chapterId: 780,
      pageNum: spineIndex,
      bookScrollId: '//body/p[2]',
    });
  }

  await markBookCompleted(singleSpine);
  const [completedSingle] = await getBooks('primary', { ids: [singleSpine.id] });
  expect(completedSingle).toMatchObject({
    id: singleSpine.id,
    pagesRead: 1,
    localPercentage: 1,
  });
  expect(completedSingle?.hasActiveLocator).toBeUndefined();
});

it('reconciles complete progressive batches atomically in browser storage, guards fingerprints, skips reconciled series on retry, and remaps cleanly after restart', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  await saveServer({ ...testServer, id: 'primary' });

  const makeRemoteSeries = (
    id: number,
    pages = 250,
    added = '2026-09-10T00:00:00.000Z',
  ): KavitaSeries => ({
    id,
    libraryId: 1,
    name: `Series ${id}`,
    format: 3,
    pages,
    pagesRead: 0,
    created: '2026-09-01T00:00:00.000Z',
    latestReadDate: '0001-01-01T00:00:00',
    lastChapterAddedUtc: added,
  });

  const oldS1Book = createTestBook({
    id: 'primary:1:10:f100',
    serverId: 'primary',
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    fileId: 100,
    title: 'Solaris',
    author: 'Stanislaw Lem',
    series: 'Series 1',
    pages: 220,
    pagesRead: 55,
    downloadPath: 'books/solaris.epub',
    downloadStatus: 'available',
    fileSize: 140_000,
  });
  const oldS1DeletedDownloaded = createTestBook({
    id: 'primary:1:18:f180',
    serverId: 'primary',
    seriesId: 1,
    volumeId: 10,
    chapterId: 18,
    fileId: 180,
    title: 'Solaris Appendix',
    author: 'Stanislaw Lem',
    series: 'Series 1',
    downloadPath: 'books/solaris-appendix.epub',
    downloadStatus: 'available',
    fileSize: 30_000,
  });
  const oldS1DeletedUnretained = createTestBook({
    id: 'primary:1:19:f190',
    serverId: 'primary',
    seriesId: 1,
    volumeId: 10,
    chapterId: 19,
    fileId: 190,
    title: 'Solaris Sample',
    author: 'Stanislaw Lem',
    series: 'Series 1',
  });
  const oldRemovedSeriesMovedBook = createTestBook({
    id: 'primary:42:420:f420',
    serverId: 'primary',
    seriesId: 42,
    volumeId: 420,
    chapterId: 420,
    fileId: 420,
    title: 'The Invincible',
    author: 'Stanislaw Lem',
    series: 'Old Series 42',
    pages: 200,
    pagesRead: 100,
    downloadPath: 'books/invincible.epub',
    downloadStatus: 'available',
    fileSize: 110_000,
  });
  const oldSeries2To8 = [2, 3, 4, 5, 6, 7, 8].map((seriesId) =>
    createTestBook({
      id: `primary:${seriesId}:${seriesId * 10}:f${seriesId * 100}`,
      serverId: 'primary',
      seriesId,
      volumeId: seriesId * 10,
      chapterId: seriesId * 10,
      fileId: seriesId * 100,
      title: `Series ${seriesId} Novel`,
      author: 'Stanislaw Lem',
      series: `Series ${seriesId}`,
    }),
  );
  const oldSeries9 = createTestBook({
    id: 'primary:9:90:f900',
    serverId: 'primary',
    seriesId: 9,
    volumeId: 90,
    chapterId: 90,
    fileId: 900,
    title: 'Series 9 Novel',
    author: 'Stanislaw Lem',
    series: 'Series 9',
  });

  await reconcileBooks(
    'primary',
    [
      oldS1Book,
      oldS1DeletedDownloaded,
      oldS1DeletedUnretained,
      ...oldSeries2To8,
      oldSeries9,
      oldRemovedSeriesMovedBook,
    ],
    {
      preserveMissing: false,
      seriesFingerprints: [
        toSeriesFingerprint(makeRemoteSeries(9, 250, '2026-09-01T00:00:00.000Z')),
        toSeriesFingerprint(makeRemoteSeries(42, 200, '2026-09-01T00:00:00.000Z')),
      ],
    },
  );

  await saveLocalProgress(oldS1Book, 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body/p[1]', 0.5);
  await saveLocalProgress(
    oldRemovedSeriesMovedBook,
    'epubcfi(/6/8!/4/2)',
    '//body/DocFragment[4]/body/p[2]',
    0.5,
  );
  await setPreferences(
    new Map([
      [`readerBookmarks:${oldS1Book.id}`, '[{"id":"bm-s1"}]'],
      [`readerAnnotations:${oldS1Book.id}`, '[{"id":"ann-s1"}]'],
      [`readerHistory:${oldS1Book.id}`, '[{"cfi":"epubcfi(/6/4!/4/2)"}]'],
      [`readerReturnStack:${oldS1Book.id}`, '["epubcfi(/6/2!/4/2)"]'],
      [`readerHistory:${oldS1DeletedUnretained.id}`, '[]'],
      [`readerReturnStack:${oldS1DeletedUnretained.id}`, '[]'],
      [`readerBookmarks:${oldRemovedSeriesMovedBook.id}`, '[{"id":"bm-42"}]'],
    ]),
  );

  const remoteSeries = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => makeRemoteSeries(id));
  const remoteSeriesIds = new Set(remoteSeries.map((item) => item.id));
  const batch1Ids = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
  const batch1Fingerprints = remoteSeries
    .filter((item) => batch1Ids.has(item.id))
    .map((item) => toSeriesFingerprint(item));

  // Guardrail: preserveMissing=true without reconciledSeriesIds coverage ignores seriesFingerprints
  await reconcileBooks('primary', [], {
    preserveMissing: true,
    seriesFingerprints: batch1Fingerprints,
  });
  expect(
    [...(await getSeriesSyncState('primary')).fingerprints.keys()].sort((a, b) => a - b),
  ).toEqual([9, 42]);

  const rescannedS1Book: BookRecord = {
    ...oldS1Book,
    id: 'primary:1:11:f101',
    chapterId: 11,
    fileId: 101,
    pages: 240,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 145_000,
  };
  const movedIntoS3Book: BookRecord = {
    ...oldRemovedSeriesMovedBook,
    id: 'primary:3:320:f320',
    seriesId: 3,
    volumeId: 30,
    chapterId: 320,
    fileId: 320,
    series: 'Series 3',
    pages: 210,
    pagesRead: 0,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 112_000,
  };

  const batch1Remap = await reconcileBooks(
    'primary',
    [rescannedS1Book, ...oldSeries2To8, movedIntoS3Book],
    {
      preserveMissing: true,
      snapshotStartedAt: '2026-09-10T00:00:00.000Z',
      reconciledSeriesIds: batch1Ids,
      remoteSeriesIds,
      seriesFingerprints: batch1Fingerprints,
    },
  );
  expect(batch1Remap).toEqual(
    new Map([
      [oldS1Book.id, rescannedS1Book.id],
      [oldRemovedSeriesMovedBook.id, movedIntoS3Book.id],
    ]),
  );

  // Interrupted after Batch 1: state transferred, deleted chapters swept, Series 9 untouched
  await expect(getBookById(oldS1Book.id)).resolves.toBeNull();
  await expect(getBookById(rescannedS1Book.id)).resolves.toMatchObject({
    remoteAvailable: true,
    downloadPath: 'books/solaris.epub',
    downloadStatus: 'available',
    pagesRead: 120,
  });
  await expect(getBookById(oldS1DeletedDownloaded.id)).resolves.toMatchObject({
    remoteAvailable: false,
  });
  await expect(getBookById(oldS1DeletedUnretained.id)).resolves.toBeNull();
  await expect(getBookById(movedIntoS3Book.id)).resolves.toMatchObject({
    seriesId: 3,
    remoteAvailable: true,
    downloadPath: 'books/invincible.epub',
  });
  await expect(getBookById(oldSeries9.id)).resolves.toMatchObject({
    remoteAvailable: true,
  });

  const pendingAfterBatch1 = await getPendingSync('primary');
  expect(pendingAfterBatch1.map((item) => item.bookId).sort()).toEqual([
    rescannedS1Book.id,
    movedIntoS3Book.id,
  ]);
  await expect(getSyncStatus('primary')).resolves.toMatchObject({ pendingCount: 2 });

  const prefs = await getPreferences([
    `readerBookmarks:${rescannedS1Book.id}`,
    `readerAnnotations:${rescannedS1Book.id}`,
    `readerHistory:${rescannedS1Book.id}`,
    `readerReturnStack:${rescannedS1Book.id}`,
    `readerHistory:${oldS1DeletedUnretained.id}`,
    `readerReturnStack:${oldS1DeletedUnretained.id}`,
    `readerBookmarks:${movedIntoS3Book.id}`,
  ]);
  expect(prefs.get(`readerBookmarks:${rescannedS1Book.id}`)).toBe('[{"id":"bm-s1"}]');
  expect(prefs.get(`readerAnnotations:${rescannedS1Book.id}`)).toBe('[{"id":"ann-s1"}]');
  expect(prefs.get(`readerHistory:${rescannedS1Book.id}`)).toBe('[{"cfi":"epubcfi(/6/4!/4/2)"}]');
  expect(prefs.get(`readerReturnStack:${rescannedS1Book.id}`)).toBe('["epubcfi(/6/2!/4/2)"]');
  expect(prefs.has(`readerHistory:${oldS1DeletedUnretained.id}`)).toBe(false);
  expect(prefs.has(`readerReturnStack:${oldS1DeletedUnretained.id}`)).toBe(false);
  expect(prefs.get(`readerBookmarks:${movedIntoS3Book.id}`)).toBe('[{"id":"bm-42"}]');

  // Retry after interruption skips Batch 1 series (1..8) and fetches only Series 9
  const syncStateAfterBatch1 = await getSeriesSyncState('primary');
  const retryDelta = partitionSeriesDelta(remoteSeries, syncStateAfterBatch1);
  expect(retryDelta.unchangedSeriesIds).toEqual(batch1Ids);
  expect(retryDelta.seriesToFetch.map((item) => item.id)).toEqual([9]);

  // Simulate app restart (new Storage instance hydrated with persisted JSON) + subsequent Kavita edit
  const restartedStorage = new MemoryStorage();
  for (const key of [
    BROWSER_BOOKS_STORAGE_KEY,
    BROWSER_FINGERPRINTS_STORAGE_KEY,
    BROWSER_READING_STATE_STORAGE_KEY,
    BROWSER_SHELVES_STORAGE_KEY,
  ]) {
    const value = storage.getItem(key);
    if (value !== null) restartedStorage.setItem(key, value);
  }
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: restartedStorage,
  });

  const editedS1Book: BookRecord = {
    ...rescannedS1Book,
    id: 'primary:1:12:f102',
    chapterId: 12,
    fileId: 102,
    pages: 260,
  };
  const postRestartRemap = await reconcileBooks('primary', [editedS1Book], {
    preserveMissing: true,
    snapshotStartedAt: '2026-09-11T00:00:00.000Z',
    reconciledSeriesIds: new Set([1]),
    remoteSeriesIds,
    seriesFingerprints: [toSeriesFingerprint(makeRemoteSeries(1, 260, '2026-09-11T00:00:00.000Z'))],
  });
  expect(postRestartRemap).toEqual(new Map([[rescannedS1Book.id, editedS1Book.id]]));

  // Finish final sweep for Series 9 without preSweepBookIds
  await reconcileBooks('primary', [oldSeries9], {
    preserveMissing: false,
    snapshotStartedAt: '2026-09-11T00:01:00.000Z',
    retainedSeriesIds: batch1Ids,
    retainedBookIds: new Set([oldSeries9.id]),
    seriesFingerprints: [toSeriesFingerprint(remoteSeries[8]!)],
    keptFingerprintSeriesIds: remoteSeriesIds,
  });

  const finalSyncState = await getSeriesSyncState('primary');
  expect([...finalSyncState.fingerprints.keys()].sort((a, b) => a - b)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9,
  ]);
  const finalPending = await getPendingSync('primary');
  expect(finalPending.map((item) => item.bookId).sort()).toEqual([
    editedS1Book.id,
    movedIntoS3Book.id,
  ]);
  await expect(getSyncStatus('primary')).resolves.toMatchObject({ pendingCount: 2 });
});

it('deletes a single series fingerprint and reconciles scoped series books without disturbing other series or retained chapters', async () => {
  const storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  await saveServer({ ...testServer, id: 'primary' });

  const fp82: SeriesFingerprint = {
    seriesId: 82,
    libraryId: 1,
    name: 'Monarchies',
    format: 3,
    pages: 44,
    pagesRead: 0,
    created: '2026-09-05T18:30:00Z',
    latestReadDate: '0001-01-01T00:00:00',
    lastChapterAddedUtc: '2026-09-05T18:30:00Z',
    coverToken: 'series82.webp',
  };
  const fp99: SeriesFingerprint = {
    seriesId: 99,
    libraryId: 1,
    name: 'Other Series',
    format: 3,
    pages: 100,
    pagesRead: 10,
    created: '2026-09-01T00:00:00Z',
    latestReadDate: '2026-09-02T00:00:00Z',
    lastChapterAddedUtc: '2026-09-01T00:00:00Z',
  };

  const ch1407Ghost = createTestBook({
    id: 'primary:82:1407',
    serverId: 'primary',
    seriesId: 82,
    volumeId: 189,
    chapterId: 1407,
    title: 'Vol 4 (Deleted Unretained)',
    downloadPath: null,
    downloadStatus: 'none',
  });
  const ch1408Downloaded = createTestBook({
    id: 'primary:82:1408',
    serverId: 'primary',
    seriesId: 82,
    volumeId: 190,
    chapterId: 1408,
    title: 'Vol 5 (Deleted Downloaded)',
    downloadPath: 'books/primary-82-1408.epub',
    downloadStatus: 'available',
    fileSize: 2048,
  });
  const ch1410Noted = createTestBook({
    id: 'primary:82:1410',
    serverId: 'primary',
    seriesId: 82,
    volumeId: 192,
    chapterId: 1410,
    title: 'Vol 7 (Deleted With Bookmark)',
    downloadPath: null,
    downloadStatus: 'none',
  });
  const ch1409Active = createTestBook({
    id: 'primary:82:1409',
    serverId: 'primary',
    seriesId: 82,
    volumeId: 191,
    chapterId: 1409,
    title: 'Vol 6 (Original)',
    downloadPath: null,
    downloadStatus: 'none',
  });
  const otherSeriesBook = createTestBook({
    id: 'primary:99:2001',
    serverId: 'primary',
    seriesId: 99,
    volumeId: 1,
    chapterId: 2001,
    title: 'Untouched Series Book',
    downloadPath: null,
    downloadStatus: 'none',
  });

  await reconcileBooks(
    'primary',
    [ch1407Ghost, ch1408Downloaded, ch1410Noted, ch1409Active, otherSeriesBook],
    { seriesFingerprints: [fp82, fp99] },
  );
  await setPreferences(
    new Map([
      ['readerHistory:primary:82:1407', ''],
      ['readerReturnStack:primary:82:1407', '[]'],
      ['readerBookmarks:primary:82:1410', '[{"id":"bm-1","cfi":"epubcfi(/6/2)"}]'],
    ]),
  );

  await deleteSeriesFingerprint('primary', 82);
  const afterDeleteSync = await getSeriesSyncState('primary');
  expect(afterDeleteSync.fingerprints.has(82)).toBe(false);
  expect(afterDeleteSync.fingerprints.get(99)).toEqual(fp99);

  // Scoped reconciliation of series 82 updates 1409, evicts unretained 1407, retains 1408 & 1410 offline, and leaves series 99 untouched.
  await reconcileSeriesBooks('primary', 82, [{ ...ch1409Active, title: 'Vol 6 (Revised)' }], {
    seriesFingerprints: [{ ...fp82, pages: 30 }],
  });

  const books = await getBooks('primary');
  expect(books.find((b) => b.id === 'primary:82:1407')).toBeUndefined();
  expect(books.find((b) => b.id === 'primary:82:1408')).toMatchObject({
    remoteAvailable: false,
    downloadStatus: 'available',
    hasLocalData: true,
  });
  expect(books.find((b) => b.id === 'primary:82:1410')).toMatchObject({
    remoteAvailable: false,
    hasLocalData: true,
  });
  expect(books.find((b) => b.id === 'primary:82:1409')).toMatchObject({
    title: 'Vol 6 (Revised)',
    remoteAvailable: true,
  });
  expect(books.find((b) => b.id === 'primary:99:2001')).toMatchObject({
    title: 'Untouched Series Book',
    remoteAvailable: true,
  });

  const prefsAfter = await getPreferences([
    'readerHistory:primary:82:1407',
    'readerReturnStack:primary:82:1407',
    'readerBookmarks:primary:82:1410',
  ]);
  expect(prefsAfter.has('readerHistory:primary:82:1407')).toBe(false);
  expect(prefsAfter.has('readerReturnStack:primary:82:1407')).toBe(false);
  expect(prefsAfter.get('readerBookmarks:primary:82:1410')).toBe(
    '[{"id":"bm-1","cfi":"epubcfi(/6/2)"}]',
  );

  const afterScopedSync = await getSeriesSyncState('primary');
  expect(afterScopedSync.fingerprints.get(82)?.pages).toBe(30);
  expect(afterScopedSync.fingerprints.get(99)).toEqual(fp99);

  // Scoped reconciliation with 0 EPUB books clears fingerprint 82 and evicts unretained 1409 while keeping series 99 intact.
  await reconcileSeriesBooks('primary', 82, []);
  const afterEmptyBooks = await getBooks('primary');
  expect(afterEmptyBooks.find((b) => b.id === 'primary:82:1409')).toBeUndefined();
  expect(afterEmptyBooks.find((b) => b.id === 'primary:82:1408')?.remoteAvailable).toBe(false);
  expect(afterEmptyBooks.find((b) => b.id === 'primary:99:2001')?.remoteAvailable).toBe(true);
  const afterEmptySync = await getSeriesSyncState('primary');
  expect(afterEmptySync.fingerprints.has(82)).toBe(false);
  expect(afterEmptySync.fingerprints.get(99)).toEqual(fp99);
});

it('keeps mixed-format EPUB-plus-PDF and multi-EPUB chapters local-only across completion, refresh, queue cleanup, and Continue Reading', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });

  await saveServer({ ...testServer, id: 'primary' });

  const series = normalizeSeriesPage([
    {
      id: 55,
      libraryId: 1,
      format: 3,
      pages: 330,
      pagesRead: 0,
      name: 'Collected Editions',
      created: '2026-09-05T00:00:00Z',
      latestReadDate: '0001-01-01T00:00:00',
    },
  ])[0]!;
  const detail = normalizeSeriesDetail({
    volumes: [
      {
        id: 500,
        number: 1,
        minNumber: 1,
        chapters: [
          {
            id: 5001,
            volumeId: 500,
            minNumber: 1,
            sortOrder: 1,
            title: 'Volume One',
            titleName: 'Volume One',
            pages: 320,
            pagesRead: 12,
            summary: '',
            format: 3,
            lastReadingProgressUtc: '2026-09-06T10:00:00Z',
            files: [
              {
                id: 9001,
                format: 3,
                bytes: 512000,
                pages: 12,
                extension: '.epub',
                filePath: '/books/Collected/Volume-One-Text.epub',
              },
              {
                id: 9002,
                format: 4,
                bytes: 8400000,
                pages: 308,
                extension: '.pdf',
                filePath: '/books/Collected/Volume-One-Scan.pdf',
              },
            ],
          },
        ],
      },
      {
        id: 501,
        number: 2,
        minNumber: 2,
        chapters: [
          {
            id: 5002,
            volumeId: 501,
            minNumber: 2,
            sortOrder: 2,
            title: 'Volume Two',
            titleName: 'Volume Two',
            pages: 10,
            pagesRead: 0,
            summary: '',
            format: 3,
            files: [
              {
                id: 9003,
                format: 3,
                bytes: 300000,
                pages: 10,
                extension: '.epub',
                filePath: '/books/Collected/Volume-Two.epub',
              },
            ],
          },
        ],
      },
    ],
  });

  const mappedBooks = mapSeriesToBooks('primary', series, detail);
  const mixedFormatEpub = mappedBooks[0]!;
  const nextVolume = mappedBooks[1]!;
  expect(mixedFormatEpub).toMatchObject({
    id: 'primary:55:5001',
    pages: 12,
    pagesRead: 0,
    multiFileChapter: true,
    syncProgress: false,
  });
  expect(nextVolume).toMatchObject({
    id: 'primary:55:5002',
    pages: 10,
    multiFileChapter: false,
    syncProgress: true,
  });

  const multiEpub = createTestBook({
    id: 'primary:55:5003:9004',
    serverId: 'primary',
    seriesId: 55,
    volumeId: 502,
    chapterId: 5003,
    fileId: 9004,
    fileName: 'Volume-Three-Part1.epub',
    title: 'Volume Three (File 1)',
    pages: 10,
    pagesRead: 0,
    multiFileChapter: true,
    syncProgress: false,
    sortOrder: 3,
    minNumber: 3,
    volumeNumber: 3,
  });

  // Seed legacy previously-synced mixed-format state with a stale sync_queue entry
  const legacyMixedFormat = {
    ...mixedFormatEpub,
    syncProgress: true,
    remoteProgressKnown: true,
    remoteReadDateKnown: true,
  };
  await reconcileBooks('primary', [legacyMixedFormat, nextVolume, multiEpub]);
  await saveLocalProgress(
    legacyMixedFormat,
    'epubcfi(/6/6!/4/2)',
    '//body/DocFragment[3]/body/p[1]',
    0.25,
    3,
  );
  expect((await getPendingSync('primary')).map((item) => item.bookId)).toEqual([
    mixedFormatEpub.id,
  ]);

  // Catalog refresh with syncProgress: false preserves local progress and clears the stale sync_queue entry
  await reconcileBooks('primary', [mixedFormatEpub, nextVolume, multiEpub]);
  expect(await getPendingSync('primary')).toEqual([]);
  expect(await getBookById(mixedFormatEpub.id)).toMatchObject({
    pages: 12,
    pagesRead: 3,
    syncProgress: false,
  });
  expect(await getReadingState(mixedFormatEpub.id)).toMatchObject({
    pendingSync: false,
  });

  // Subsequent local progress and completion writes never enqueue sync_queue entries
  await saveLocalProgress(
    mixedFormatEpub,
    'epubcfi(/6/6!/4/4)',
    '//body/DocFragment[4]/body/p[1]',
    0.5,
    6,
  );
  await saveLocalProgress(
    multiEpub,
    'epubcfi(/6/6!/4/2)',
    '//body/DocFragment[3]/body/p[1]',
    0.25,
    2,
  );
  expect(await getPendingSync('primary')).toEqual([]);

  await markBookCompleted(mixedFormatEpub);
  await markBookCompleted(multiEpub);
  expect(await getPendingSync('primary')).toEqual([]);

  expect(await getReadingState(mixedFormatEpub.id)).toMatchObject({
    percentage: 1,
    pendingSync: false,
  });
  expect(await getReadingState(multiEpub.id)).toMatchObject({
    percentage: 1,
    pendingSync: false,
  });

  // Another catalog refresh preserves local completion (pagesRead: 12) and Continue Reading advances to Volume Two
  const refreshedBooks = mapSeriesToBooks('primary', series, detail);
  await reconcileBooks('primary', [...refreshedBooks, multiEpub]);
  const afterRefresh = await getBooks('primary');
  const refreshedMixed = afterRefresh.find((book) => book.id === mixedFormatEpub.id);
  expect(refreshedMixed).toMatchObject({
    pages: 12,
    pagesRead: 12,
    syncProgress: false,
  });
  expect(refreshedMixed?.lastReadAt).toBeTruthy();

  const continueReading = resolveContinueReading(
    afterRefresh.filter((book) => book.id !== multiEpub.id),
    false,
  );
  expect(continueReading).toMatchObject({
    source: 'next-volume',
    available: true,
    book: expect.objectContaining({ id: nextVolume.id }),
  });
});

it('persists browser sync_queue conflict holds across progress writes, completion, and remaps, and clears on resolution', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  await saveServer(testServer);
  const heldBook = createTestBook({
    id: 'server:55:500',
    serverId: testServer.id,
    libraryId: 1,
    seriesId: 55,
    volumeId: 55,
    chapterId: 500,
    title: 'Left Hand',
    pages: 100,
    pagesRead: 10,
  });
  await reconcileBooks(testServer.id, [heldBook]);
  await saveRemoteProgress(
    heldBook,
    {
      libraryId: 1,
      seriesId: 55,
      volumeId: 55,
      chapterId: 500,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);

  const remoteConflict = {
    libraryId: 1,
    seriesId: 55,
    volumeId: 55,
    chapterId: 500,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-02T00:00:00.000Z',
  };
  const baseline = {
    pageNum: 10,
    xpath: '//body/p[10]',
    updatedAt: '2026-09-01T00:00:00.000Z',
  };

  const initialPending = (await getPendingSync(testServer.id))[0]!;
  expect(
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteConflict,
        baselinePageNum: baseline.pageNum,
        baselineXpath: baseline.xpath,
        baselineUpdatedAt: baseline.updatedAt,
      },
      initialPending.revision,
      initialPending.updatedAt,
    ),
  ).toBe(true);
  expect(await getSyncStatus(testServer.id)).toMatchObject({
    pendingCount: 1,
    failedCount: 0,
    conflictCount: 1,
    conflicts: [
      expect.objectContaining({
        bookId: heldBook.id,
        title: heldBook.title,
        localPercentage: 0.2,
        pages: 100,
        remote: remoteConflict,
      }),
    ],
  });

  // Turning pages and completing preserve the hold while baseline is unchanged
  await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/40)', '//body/p[40]', 0.4, 40);
  expect((await getPendingSync(testServer.id))[0]?.conflictHold).toBe(true);
  await markBookCompleted(heldBook);
  expect((await getPendingSync(testServer.id))[0]?.conflictHold).toBe(true);

  // Remapping preserves the hold
  const remappedBook = { ...heldBook, id: 'server:55:501', chapterId: 501 };
  await reconcileBooks(testServer.id, [remappedBook]);
  expect((await getPendingSync(testServer.id))[0]).toMatchObject({
    bookId: remappedBook.id,
    conflictHold: true,
    conflictRemoteJson: JSON.stringify(remoteConflict),
    conflictBaselinePageNum: baseline.pageNum,
    conflictBaselineXpath: baseline.xpath,
    conflictBaselineUpdatedAt: baseline.updatedAt,
  });

  // acknowledgeConflictBaseline clears the hold
  const currentState = (await getReadingState(remappedBook.id))!;
  await acknowledgeConflictBaseline(remappedBook, remoteConflict, currentState);
  expect((await getSyncStatus(testServer.id)).conflictCount).toBe(0);
  expect((await getPendingSync(testServer.id))[0]?.conflictHold).toBeUndefined();
});

it('applies markSyncConflictHold across newer local revisions when baseline matches and rejects when baseline changed', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  await saveServer(testServer);
  const heldBook = createTestBook({
    id: 'server:56:502',
    serverId: testServer.id,
    libraryId: 1,
    seriesId: 56,
    volumeId: 56,
    chapterId: 502,
    title: 'Baseline Guarded Hold Book',
    pages: 100,
    pagesRead: 10,
  });
  await reconcileBooks(testServer.id, [heldBook]);
  await saveRemoteProgress(
    heldBook,
    {
      libraryId: 1,
      seriesId: 56,
      volumeId: 56,
      chapterId: 502,
      pageNum: 10,
      bookScrollId: '//body/p[10]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    },
    null,
  );
  await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
  const rev1 = (await getPendingSync(testServer.id))[0]!;

  // A newer local page turn advances sync_queue.revision while keeping server baseline at page 10
  await saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);
  const rev2 = (await getPendingSync(testServer.id))[0]!;
  expect(rev2.revision).toBeGreaterThan(rev1.revision);

  const remoteConflict = {
    libraryId: 1,
    seriesId: 56,
    volumeId: 56,
    chapterId: 502,
    pageNum: 80,
    bookScrollId: '//body/p[80]',
    lastModifiedUtc: '2026-09-02T00:00:00.000Z',
  };

  // Hold observed for rev1 applies to rev2 because reading_state.server_* still matches page 10
  expect(
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteConflict,
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      rev1.revision,
      rev1.updatedAt,
    ),
  ).toBe(true);
  expect((await getSyncStatus(testServer.id)).conflictCount).toBe(1);

  // Concurrent resolution updates reading_state.server_* to page 80; stale hold against page 10 must be rejected
  const currentState = (await getReadingState(heldBook.id))!;
  expect(await acknowledgeConflictBaseline(heldBook, remoteConflict, currentState)).toBe(true);
  expect((await getSyncStatus(testServer.id)).conflictCount).toBe(0);

  expect(
    await markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteConflict,
        baselinePageNum: 10,
        baselineXpath: '//body/p[10]',
        baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
      },
      rev1.revision,
      rev1.updatedAt,
    ),
  ).toBe(false);
  expect((await getSyncStatus(testServer.id)).conflictCount).toBe(0);
  expect((await getPendingSync(testServer.id))[0]?.conflictHold).toBeUndefined();
});

it('stages position-only and note-plus-position backup entries in browser storage and promotes them across progressive batches + final sweep when all server IDs change', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  const { parseReadingNotesBackup, serializeReadingNotesBackup } =
    await import('../reader/notes-backup');
  const { getStagedReadingNotes, restoreReadingNotesBackupForCatalog } = await import('./database');

  await saveServer(testServer);
  const serverId = testServer.id;

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: `${serverId}:10:100:1000`,
          title: 'Foundation',
          author: 'Isaac Asimov',
          series: 'Foundation',
          chapterKey: 'number:1',
          fileName: 'foundation.epub',
          readingState: {
            cfi: 'epubcfi(/6/6!/4/12/1:0)',
            xpath: '/body/p[12]',
            percentage: 0.44,
            chapterLabel: 'The Psychohistorians',
            localUpdatedAt: '2026-11-15T10:00:00.000Z',
          },
          bookmarks: [],
          annotations: [],
        },
        {
          bookId: `${serverId}:20:200:2000`,
          title: 'Neuromancer',
          author: 'William Gibson',
          series: 'Sprawl',
          chapterKey: 'number:1',
          fileName: 'neuromancer.epub',
          readingState: {
            cfi: 'epubcfi(/6/8!/4/16/1:0)',
            xpath: '/body/p[16]',
            percentage: 0.71,
            chapterLabel: 'Chiba City Blues',
            localUpdatedAt: '2026-11-16T10:00:00.000Z',
          },
          bookmarks: [
            {
              id: 'bm-neuro-1',
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.15,
              label: 'Sky color of TV',
              savedAt: '2026-11-14T08:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      'c'.repeat(64),
    ),
  );

  const restoreOutcome = await restoreReadingNotesBackupForCatalog(backup, serverId, () => true, {
    stageUnmatchedBooks: true,
    includeSummary: true,
  });
  expect(restoreOutcome.matchedBookCount).toBe(0);
  expect(restoreOutcome.stagedBookCount).toBe(2);
  expect(restoreOutcome.skippedBookCount).toBe(0);
  expect(restoreOutcome.restoredPositionCount).toBe(2);
  expect(await getStagedReadingNotes(serverId)).toHaveLength(2);

  const rebuiltFoundation: BookRecord = {
    ...existingBook,
    id: `${serverId}:801:8101:8901`,
    serverId,
    seriesId: 801,
    volumeId: 810,
    chapterId: 8101,
    fileId: 8901,
    title: 'Foundation',
    author: 'Isaac Asimov',
    series: 'Foundation',
    chapterKey: 'number:1',
    fileName: 'foundation.epub',
  };
  const rebuiltNeuromancer: BookRecord = {
    ...existingBook,
    id: `${serverId}:802:8102:8902`,
    serverId,
    seriesId: 802,
    volumeId: 820,
    chapterId: 8102,
    fileId: 8902,
    title: 'Neuromancer',
    author: 'William Gibson',
    series: 'Sprawl',
    chapterKey: 'number:1',
    fileName: 'neuromancer.epub',
  };

  // Progressive batches with preserveMissing: true insert both books before final sweep
  await reconcileBooks(serverId, [rebuiltFoundation], { preserveMissing: true });
  await reconcileBooks(serverId, [rebuiltNeuromancer], { preserveMissing: true });
  expect(await getStagedReadingNotes(serverId)).toHaveLength(2);

  // Seed an older local reading state + syncQueue item on rebuiltFoundation
  await saveLocalProgress(
    rebuiltFoundation,
    'epubcfi(/6/2!/4/1)',
    '/body/p[1]',
    0.02,
    1,
    'Opening',
  );
  // Force localUpdatedAt to be older than staged timestamp
  const rawReading = JSON.parse(
    window.localStorage.getItem(BROWSER_READING_STATE_STORAGE_KEY) ?? '{}',
  );
  rawReading.readingState[rebuiltFoundation.id].localUpdatedAt = '2026-11-01T00:00:00.000Z';
  window.localStorage.setItem(BROWSER_READING_STATE_STORAGE_KEY, JSON.stringify(rawReading));
  expect(await getPendingSync(serverId)).toHaveLength(1);

  // Final sweep with preserveMissing: false promotes both staged rows and clears stale syncQueue
  await reconcileBooks(serverId, [rebuiltFoundation, rebuiltNeuromancer], {
    preserveMissing: false,
  });
  expect(await getStagedReadingNotes(serverId)).toEqual([]);
  expect(await getPendingSync(serverId)).toEqual([]);
  expect(await getReadingState(rebuiltFoundation.id)).toMatchObject({
    cfi: 'epubcfi(/6/6!/4/12/1:0)',
    percentage: 0.44,
    chapterLabel: 'The Psychohistorians',
    localUpdatedAt: '2026-11-15T10:00:00.000Z',
    pendingSync: false,
  });
  expect(await getReadingState(rebuiltNeuromancer.id)).toMatchObject({
    cfi: 'epubcfi(/6/8!/4/16/1:0)',
    percentage: 0.71,
    chapterLabel: 'Chiba City Blues',
    localUpdatedAt: '2026-11-16T10:00:00.000Z',
    pendingSync: false,
  });
  const prefs = await getPreferences([`readerBookmarks:${rebuiltNeuromancer.id}`]);
  expect(JSON.parse(prefs.get(`readerBookmarks:${rebuiltNeuromancer.id}`) ?? '[]')).toEqual([
    expect.objectContaining({ id: 'bm-neuro-1', label: 'Sky color of TV' }),
  ]);
});
