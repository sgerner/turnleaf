// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getBookById,
  getBooks,
  migrateDatabase,
  openDatabase,
  reconcileBooks,
  reconcileBooksInTransaction,
  removeServer,
  replaceBooksInTransaction,
  resetLocalDatabase,
  saveServer,
  type BookRecord,
} from './database';
import {
  createMemorySqliteDatabase,
  createSqliteTestAdapter,
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';
import {
  migrations,
  STUDY_STORAGE_MIGRATION_VERSION,
  V8_BOOK_COLUMNS,
  V8_MIGRATION_VERSION,
  V9_BOOK_COLUMNS,
  V9_MIGRATION_VERSION,
  V10_BOOK_COLUMNS,
  V10_MIGRATION_VERSION,
  V12_BOOK_COLUMNS,
  V12_MIGRATION_VERSION,
} from './schema';
import {
  getServerShelves,
  saveCollectionShelves,
  saveReadingListShelves,
  saveServerLibraries,
  saveWantToReadShelf,
} from './shelves';

const nativeHarness = vi.hoisted(() => ({
  enabled: false,
  adapter: null as ReturnType<typeof createSqliteTestAdapter> | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeHarness.enabled,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: vi.fn(async () => undefined),
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency() {
      return { result: false };
    }
    async isConnection() {
      return { result: false };
    }
    async retrieveConnection() {
      if (!nativeHarness.adapter) throw new Error('nativeAdapter not configured');
      return nativeHarness.adapter;
    }
    async createConnection() {
      if (!nativeHarness.adapter) throw new Error('nativeAdapter not configured');
      return nativeHarness.adapter;
    }
    async closeConnection() {
      return undefined;
    }
  },
}));

const baseBook = createTestBook({
  author: 'Author',
  series: 'Series',
  descriptionHtml: '<p>Description</p>',
  pagesRead: 10,
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/book.epub',
  downloadStatus: 'available',
  fileSize: 1234,
});

function readBook(db: DatabaseSync, id: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM books WHERE id=?').get(id) as
    Record<string, unknown> | undefined;
}

describe('native metadata transactions against SQLite', () => {
  let activeDb: DatabaseSync | null = null;

  afterEach(() => {
    activeDb?.close();
    activeDb = null;
  });

  async function setupDatabase() {
    const opened = await createMemorySqliteDatabase();
    activeDb = opened.db;
    return opened;
  }

  async function setupPrimaryDatabase() {
    const opened = await createMemorySqliteDatabase({
      id: 'primary',
      displayName: 'Primary server',
      baseUrl: 'https://primary.example.com',
      credentialRef: 'primary-credential',
      kavitaVersion: null,
      lastConnectedAt: baseBook.createdAt,
    });
    activeDb = opened.db;
    return opened;
  }

  it('commits a refresh while retaining local download columns', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(adapter, 'server', [baseBook], '2026-09-08T00:00:00.000Z');
    const refreshed = {
      ...baseBook,
      title: 'Updated title',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    await replaceBooksInTransaction(adapter, 'server', [refreshed], '2026-09-09T00:00:00.000Z');

    expect(readBook(db, baseBook.id)).toMatchObject({
      title: 'Updated title',
      download_path: baseBook.downloadPath,
      download_status: baseBook.downloadStatus,
      file_size: baseBook.fileSize,
      metadata_refreshed_at: '2026-09-09T00:00:00.000Z',
    });
  });

  it('persists and refreshes Kavita sequence metadata on book rows', async () => {
    const { db, adapter } = await setupDatabase();
    const sequenceBook = { ...baseBook, sortOrder: 2.5, minNumber: 2, volumeNumber: 2 };
    await replaceBooksInTransaction(adapter, 'server', [sequenceBook]);

    expect(readBook(db, baseBook.id)).toMatchObject({
      sort_order: 2.5,
      min_number: 2,
      volume_number: 2,
    });

    await replaceBooksInTransaction(adapter, 'server', [
      { ...sequenceBook, sortOrder: 3, minNumber: 3, volumeNumber: 3 },
    ]);
    expect(readBook(db, baseBook.id)).toMatchObject({
      sort_order: 3,
      min_number: 3,
      volume_number: 3,
    });
  });

  it('preserves SQLite progress when a remote snapshot omits it, but applies a known zero', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(adapter, 'server', [baseBook]);

    await replaceBooksInTransaction(adapter, 'server', [
      {
        ...baseBook,
        title: 'Updated with incomplete progress',
        pagesRead: 0,
        lastReadAt: null,
        remoteProgressKnown: false,
      },
    ]);

    expect(readBook(db, baseBook.id)).toMatchObject({
      title: 'Updated with incomplete progress',
      pages_read: baseBook.pagesRead,
      last_read_at: baseBook.lastReadAt,
    });

    await replaceBooksInTransaction(adapter, 'server', [
      {
        ...baseBook,
        pagesRead: 0,
        lastReadAt: '2026-02-02T00:00:00.000Z',
        remoteProgressKnown: true,
      },
    ]);

    expect(readBook(db, baseBook.id)).toMatchObject({
      pages_read: 0,
      last_read_at: '2026-02-02T00:00:00.000Z',
    });

    await replaceBooksInTransaction(adapter, 'server', [
      {
        ...baseBook,
        pagesRead: 7,
        lastReadAt: null,
        remoteProgressKnown: true,
        remoteReadDateKnown: false,
      },
    ]);

    expect(readBook(db, baseBook.id)).toMatchObject({
      pages_read: 7,
      last_read_at: '2026-02-02T00:00:00.000Z',
    });
  });

  it('rolls back every task when a later metadata row violates SQLite constraints', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(adapter, 'server', [baseBook], '2026-09-08T00:00:00.000Z');
    const invalid = {
      ...baseBook,
      id: 'server:1:11',
      chapterId: 11,
      title: null as unknown as string,
    };

    await expect(
      replaceBooksInTransaction(adapter, 'server', [
        { ...baseBook, title: 'First update' },
        invalid,
      ]),
    ).rejects.toThrow();

    expect(readBook(db, baseBook.id)).toMatchObject({ title: 'Book' });
    expect(readBook(db, invalid.id)).toBeUndefined();
  });

  it('marks retained removals unavailable and deletes unretained removals atomically', async () => {
    const { db, adapter } = await setupDatabase();
    const retained = { ...baseBook, id: 'server:1:10' };
    const removable = {
      ...baseBook,
      id: 'server:1:11',
      chapterId: 11,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const withSyncedProgress = {
      ...baseBook,
      id: 'server:1:12',
      chapterId: 12,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const cfi = 'epubcfi(/6/4!/4/2/1:12)';
    await replaceBooksInTransaction(adapter, 'server', [retained, removable, withSyncedProgress]);
    db.prepare(
      `INSERT INTO reading_state
      (book_id,cfi,kavita_xpath,percentage,local_updated_at,synced_local_updated_at,
       server_updated_at,pending_sync)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      withSyncedProgress.id,
      cfi,
      '/html/body/p[2]',
      0.25,
      '2026-09-07T00:00:00.000Z',
      '2026-09-07T00:00:00.000Z',
      '2026-09-07T00:00:00.000Z',
    );

    await reconcileBooksInTransaction(adapter, 'server', [], '2026-09-10T00:00:00.000Z');

    expect(readBook(db, retained.id)).toMatchObject({ remote_available: 0 });
    expect(readBook(db, withSyncedProgress.id)).toMatchObject({ remote_available: 0 });
    expect(
      db.prepare('SELECT cfi FROM reading_state WHERE book_id=?').get(withSyncedProgress.id),
    ).toEqual({
      cfi,
    });
    expect(readBook(db, removable.id)).toBeUndefined();
  });

  it('updates incoming SQLite books while preserving unmatched rows from a partial snapshot', async () => {
    const { db, adapter } = await setupDatabase();
    const unmatched = {
      ...baseBook,
      id: 'server:1:11',
      chapterId: 11,
      title: 'Unmatched saved book',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteAvailable: false,
    };
    await replaceBooksInTransaction(adapter, 'server', [baseBook, unmatched]);

    await reconcileBooksInTransaction(
      adapter,
      'server',
      [{ ...baseBook, title: 'Updated from partial snapshot' }],
      '2026-09-10T00:00:00.000Z',
      true,
    );

    expect(readBook(db, baseBook.id)).toMatchObject({ title: 'Updated from partial snapshot' });
    expect(readBook(db, unmatched.id)).toMatchObject({
      title: 'Unmatched saved book',
      remote_available: 0,
    });
  });

  it('reconciles a large snapshot with bounded SQL parameter counts', async () => {
    const { db, adapter } = await setupDatabase();
    const downloaded = { ...baseBook, remoteAvailable: false };
    await replaceBooksInTransaction(adapter, 'server', [downloaded]);
    const snapshot = Array.from({ length: 1_001 }, (_, index) => ({
      ...baseBook,
      id: `server:2:${index}`,
      chapterId: index,
      downloadPath: null,
    }));

    await reconcileBooksInTransaction(
      {
        executeSet(tasks) {
          expect(Math.max(...tasks.map((task) => task.values?.length ?? 0))).toBeLessThan(999);
          return adapter.executeSet(tasks);
        },
      },
      'server',
      [downloaded, ...snapshot],
    );

    expect(readBook(db, downloaded.id)).toMatchObject({ remote_available: 1 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM books').get()).toEqual({ total: 1_002 });
  });

  it('preserves every SQLite row and availability when a partial snapshot is empty', async () => {
    const { db, adapter } = await setupDatabase();
    const unmatched = {
      ...baseBook,
      id: 'server:1:11',
      chapterId: 11,
      title: 'Unmatched saved book',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteAvailable: false,
    };
    await replaceBooksInTransaction(adapter, 'server', [baseBook, unmatched]);
    const before = [readBook(db, baseBook.id), readBook(db, unmatched.id)];

    await reconcileBooksInTransaction(adapter, 'server', [], '2026-09-10T00:00:00.000Z', true);

    expect([readBook(db, baseBook.id), readBook(db, unmatched.id)]).toEqual(before);
  });

  it('persists per-file EPUB columns, strips server paths, and preserves secondary EPUB progress on refresh', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(adapter, 'server', [baseBook], '2026-09-08T00:00:00.000Z');

    const primaryRefreshed: BookRecord = {
      ...baseBook,
      id: 'server:1:10:2114',
      fileId: 2114,
      fileName: '/var/kavita/books/edition-primary.epub',
      pages: 5,
      pagesRead: 2,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 1955734,
      remoteFileSize: 1955734,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    };
    const siblingBook: BookRecord = {
      ...baseBook,
      id: 'server:1:10:2115',
      fileId: 2115,
      fileName: 'C:\\Books\\Secret\\edition-secondary.epub',
      title: 'Book (edition-secondary)',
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
    };

    await reconcileBooksInTransaction(adapter, 'server', [primaryRefreshed, siblingBook]);

    expect(readBook(db, baseBook.id)).toBeUndefined();
    expect(readBook(db, primaryRefreshed.id)).toMatchObject({
      download_path: baseBook.downloadPath,
      download_status: 'available',
      file_size: baseBook.fileSize,
      remote_file_size: 1955734,
      file_id: 2114,
      file_name: 'edition-primary.epub',
      chapter_epub_index: 0,
      multi_file_chapter: 1,
      sync_progress: 1,
      pages: 5,
    });
    expect(readBook(db, siblingBook.id)).toMatchObject({
      file_size: 2169759,
      remote_file_size: 2169759,
      file_id: 2115,
      file_name: 'edition-secondary.epub',
      chapter_epub_index: 1,
      multi_file_chapter: 1,
      sync_progress: 0,
      pages: 4,
      pages_read: 0,
    });

    db.prepare(
      'UPDATE books SET download_path=?, download_status=?, file_size=?, pages_read=3, last_read_at=? WHERE id=?',
    ).run(
      'books/sibling-2115.epub',
      'available',
      2169759,
      '2026-09-11T00:00:00.000Z',
      siblingBook.id,
    );
    await reconcileBooksInTransaction(adapter, 'server', [
      { ...siblingBook, chapterEpubIndex: 0 },
      { ...primaryRefreshed, chapterEpubIndex: 1 },
    ]);

    expect(readBook(db, primaryRefreshed.id)).toMatchObject({
      file_id: 2114,
      download_path: baseBook.downloadPath,
      file_size: baseBook.fileSize,
      chapter_epub_index: 1,
      pages_read: 2,
    });
    expect(readBook(db, siblingBook.id)).toMatchObject({
      file_id: 2115,
      download_path: 'books/sibling-2115.epub',
      file_size: 2169759,
      chapter_epub_index: 0,
      pages_read: 3,
      last_read_at: '2026-09-11T00:00:00.000Z',
    });
  });

  it('clears local download and reading state when fileId changes on an existing book ID', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(
      adapter,
      'server',
      [{ ...baseBook, fileId: 2114 }],
      '2026-09-08T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO reading_state (book_id, cfi, percentage, local_updated_at, pending_sync, sync_revision)
       VALUES (?, 'epubcfi(/6/2)', 0.5, '2026-09-09T00:00:00.000Z', 1, 1)`,
    ).run(baseBook.id);
    db.prepare(
      `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at, revision)
       VALUES (?, '{"pageNum":50}', '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z', 1)`,
    ).run(baseBook.id);
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      `readerBookmarks:${baseBook.id}`,
      '["bm-old"]',
      '2026-09-09T00:00:00.000Z',
    );

    await reconcileBooksInTransaction(adapter, 'server', [
      {
        ...baseBook,
        fileId: 2199,
        pages: 80,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 777777,
      },
    ]);

    expect(readBook(db, baseBook.id)).toMatchObject({
      file_id: 2199,
      download_path: null,
      download_status: 'none',
      file_size: 777777,
      pages: 80,
      pages_read: 0,
      last_read_at: null,
    });
    expect(
      db.prepare('SELECT * FROM reading_state WHERE book_id=?').get(baseBook.id),
    ).toBeUndefined();
    expect(db.prepare('SELECT * FROM sync_queue WHERE book_id=?').get(baseBook.id)).toBeUndefined();
    expect(
      db.prepare('SELECT * FROM preferences WHERE key=?').get(`readerBookmarks:${baseBook.id}`),
    ).toBeUndefined();
  });

  it('persists and updates per-book coverKey in cover_path while preserving local download state', async () => {
    const { db, adapter } = await setupDatabase();
    const initial = {
      ...baseBook,
      coverKey: 's1-v10-c10.cvs--rev1',
    };
    await replaceBooksInTransaction(adapter, 'server', [initial], '2026-09-08T00:00:00.000Z');
    expect(readBook(db, baseBook.id)).toMatchObject({
      cover_path: 's1-v10-c10.cvs--rev1',
      download_path: baseBook.downloadPath,
      download_status: baseBook.downloadStatus,
    });

    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        {
          ...initial,
          coverKey: 's1-v10-c10.vs--rev2',
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
        },
      ],
      '2026-09-09T00:00:00.000Z',
    );

    expect(readBook(db, baseBook.id)).toMatchObject({
      cover_path: 's1-v10-c10.vs--rev2',
      download_path: baseBook.downloadPath,
      download_status: baseBook.downloadStatus,
      file_size: baseBook.fileSize,
    });
  });

  it('migrates local state atomically across chapter and series remaps (primary:42:100 -> primary:42:101 -> primary:43:102)', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const updatedAt = '2026-09-08T12:00:00.000Z';
    const original: BookRecord = {
      ...baseBook,
      id: 'primary:42:100',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      pages: 10,
      pagesRead: 4,
      downloadPath: 'epubs/primary-42-100.epub',
      downloadStatus: 'available',
      fileSize: 153_600,
      remoteFileSize: 153_600,
      downloadedBytes: 153_600,
      downloadedPages: 10,
      chapterKey: 'isbn:9780441478125',
    };
    await replaceBooksInTransaction(adapter, 'primary', [original], updatedAt);

    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
        VALUES (?, ?, ?, ?, ?, 1, 3)`,
    ).run(original.id, 'epubcfi(/6/8!/4/2/1:0)', '//body/DocFragment[4]/body/p[2]', 0.4, updatedAt);
    db.prepare(
      `INSERT INTO sync_queue
        (book_id, payload_json, attempt_count, last_attempt_at, last_error, created_at, updated_at, revision)
        VALUES (?, ?, 2, ?, 'HTTP 404', ?, ?, 3)`,
    ).run(
      original.id,
      JSON.stringify({
        libraryId: 1,
        seriesId: 42,
        volumeId: 420,
        chapterId: 100,
        pageNum: 4,
        bookScrollId: '//body/DocFragment[4]/body/p[2]',
      }),
      updatedAt,
      updatedAt,
      updatedAt,
    );
    const bookmarkJson = JSON.stringify([
      {
        id: 'epubcfi(/6/8!/4/2/1:0)|chapter4.xhtml',
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        href: 'chapter4.xhtml',
        percentage: 0.4,
        label: 'Winter parade',
        savedAt: updatedAt,
      },
    ]);
    const annotationJson = JSON.stringify([
      {
        id: 'note-1',
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        excerpt: 'Light is the left hand of darkness',
        note: 'Opening epigraph',
        createdAt: updatedAt,
      },
    ]);
    const historyJson = JSON.stringify([
      {
        id: 'epubcfi(/6/8!/4/2/1:0)|chapter4.xhtml',
        cfi: 'epubcfi(/6/8!/4/2/1:0)',
        href: 'chapter4.xhtml',
        percentage: 0.4,
        label: '40%',
        savedAt: updatedAt,
      },
    ]);
    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    insertPref.run(`readerBookmarks:${original.id}`, bookmarkJson, updatedAt);
    insertPref.run(`readerAnnotations:${original.id}`, annotationJson, updatedAt);
    insertPref.run(`readerHistory:${original.id}`, historyJson, updatedAt);

    // Step 1: chapter remap within the same series (primary:42:100 -> primary:42:101)
    const chapterReplacement: BookRecord = {
      ...original,
      id: 'primary:42:101',
      chapterId: 101,
      volumeId: 421,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 153_600,
      remoteFileSize: 153_600,
    };
    const chapterRemap = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [chapterReplacement],
      '2026-09-09T00:00:00.000Z',
    );

    expect(chapterRemap).toEqual(new Map([['primary:42:100', 'primary:42:101']]));
    expect(readBook(db, 'primary:42:100')).toBeUndefined();
    expect(readBook(db, 'primary:42:101')).toMatchObject({
      series_id: 42,
      volume_id: 421,
      chapter_id: 101,
      pages_read: 4,
      download_path: 'epubs/primary-42-100.epub',
      download_status: 'available',
      downloaded_bytes: 153_600,
      downloaded_pages: 10,
      remote_available: 1,
    });
    expect(
      db.prepare('SELECT * FROM reading_state WHERE book_id=?').get('primary:42:101'),
    ).toMatchObject({
      cfi: 'epubcfi(/6/8!/4/2/1:0)',
      pending_sync: 1,
      sync_revision: 3,
    });
    const chapterQueue = db
      .prepare('SELECT * FROM sync_queue WHERE book_id=?')
      .get('primary:42:101') as Record<string, unknown>;
    expect(chapterQueue).toMatchObject({
      attempt_count: 0,
      last_attempt_at: null,
      last_error: null,
      revision: 3,
      updated_at: updatedAt,
    });
    expect(JSON.parse(String(chapterQueue.payload_json))).toMatchObject({
      libraryId: 1,
      seriesId: 42,
      volumeId: 421,
      chapterId: 101,
      pageNum: 4,
    });
    expect(
      db.prepare('SELECT value FROM preferences WHERE key=?').get('readerBookmarks:primary:42:100'),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT value FROM preferences WHERE key=?').get('readerBookmarks:primary:42:101'),
    ).toEqual({ value: bookmarkJson });

    // Pre-populate a distinct annotation on the upcoming target key to verify lossless merge
    insertPref.run(
      'readerAnnotations:primary:43:102',
      JSON.stringify([
        {
          id: 'note-2',
          cfi: 'epubcfi(/6/12!/4/2/1:0)',
          excerpt: 'To learn which questions are unanswerable',
          note: 'Second note',
          createdAt: '2026-09-09T01:00:00.000Z',
        },
      ]),
      '2026-09-09T01:00:00.000Z',
    );

    // Step 2: series + chapter remap on full rescan (primary:42:101 -> primary:43:102)
    const seriesReplacement: BookRecord = {
      ...chapterReplacement,
      id: 'primary:43:102',
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      chapterKey: null,
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
    };
    const seriesRemap = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [seriesReplacement],
      '2026-09-10T00:00:00.000Z',
    );

    expect(seriesRemap).toEqual(new Map([['primary:42:101', 'primary:43:102']]));
    expect(readBook(db, 'primary:42:101')).toBeUndefined();
    expect(readBook(db, 'primary:43:102')).toMatchObject({
      series_id: 43,
      volume_id: 430,
      chapter_id: 102,
      pages: 25,
      pages_read: 4,
      download_path: 'epubs/primary-42-100.epub',
      download_status: 'available',
      file_size: 153_600,
      remote_file_size: 220_000,
      downloaded_bytes: 153_600,
      downloaded_pages: 10,
      remote_available: 1,
    });
    expect(
      db.prepare('SELECT * FROM reading_state WHERE book_id=?').get('primary:43:102'),
    ).toMatchObject({
      cfi: 'epubcfi(/6/8!/4/2/1:0)',
      pending_sync: 1,
      sync_revision: 3,
    });
    const seriesQueue = db
      .prepare('SELECT * FROM sync_queue WHERE book_id=?')
      .get('primary:43:102') as Record<string, unknown>;
    expect(JSON.parse(String(seriesQueue.payload_json))).toMatchObject({
      libraryId: 1,
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      pageNum: 4,
    });
    const mergedAnnotations = JSON.parse(
      String(
        (
          db
            .prepare('SELECT value FROM preferences WHERE key=?')
            .get('readerAnnotations:primary:43:102') as { value: string }
        ).value,
      ),
    ) as Array<{ id: string }>;
    expect(mergedAnnotations.map((entry) => entry.id)).toEqual(['note-1', 'note-2']);
    expect(db.prepare('SELECT key FROM preferences WHERE key LIKE ?').all('%primary:42:%')).toEqual(
      [],
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('leaves ambiguous multi-book changes and partial snapshots unmerged', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const first: BookRecord = {
      ...baseBook,
      id: 'primary:42:100',
      serverId: 'primary',
      seriesId: 42,
      chapterId: 100,
      title: 'Shared Omnibus Entry',
      downloadPath: 'epubs/first.epub',
      downloadStatus: 'available',
    };
    const second: BookRecord = {
      ...first,
      id: 'primary:42:101',
      chapterId: 101,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    await replaceBooksInTransaction(adapter, 'primary', [first, second]);

    const partialRemap = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        {
          ...first,
          id: 'primary:42:200',
          chapterId: 200,
          downloadPath: null,
          downloadStatus: 'none',
        },
      ],
      '2026-09-10T00:00:00.000Z',
      true,
    );
    expect(partialRemap.size).toBe(0);
    expect(readBook(db, 'primary:42:100')).toBeDefined();

    const ambiguousRemap = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        { ...second, id: 'primary:42:201', chapterId: 201 },
        { ...second, id: 'primary:42:202', chapterId: 202 },
      ],
      '2026-09-11T00:00:00.000Z',
      false,
    );
    expect(ambiguousRemap.size).toBe(0);
    expect(readBook(db, 'primary:42:100')).toMatchObject({
      remote_available: 0,
      download_path: 'epubs/first.epub',
    });
    expect(readBook(db, 'primary:42:101')).toBeUndefined();
  });

  it('disqualifies title-and-author lineage matches when both SQLite rows have different nonempty ISBNs', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const updatedAt = '2026-09-08T12:00:00.000Z';
    const oldEdition: BookRecord = {
      ...baseBook,
      id: 'primary:42:100',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'Dune',
      author: 'Frank Herbert',
      series: 'Dune Chronicles',
      pages: 412,
      pagesRead: 165,
      lastReadAt: updatedAt,
      downloadPath: 'epubs/dune-first-edition.epub',
      downloadStatus: 'available',
      fileSize: 180_000,
      remoteFileSize: 180_000,
      downloadedBytes: 180_000,
      downloadedPages: 412,
      chapterKey: 'isbn:978-0-441-17271-9',
    };
    await replaceBooksInTransaction(adapter, 'primary', [oldEdition], updatedAt);

    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
        VALUES (?, 'epubcfi(/6/8!/4/2/1:0)', '//body/DocFragment[4]/body/p[2]', 0.4, ?, 1, 2)`,
    ).run(oldEdition.id, updatedAt);
    db.prepare(
      `INSERT INTO sync_queue
        (book_id, payload_json, attempt_count, created_at, updated_at, revision)
        VALUES (?, '{"libraryId":1,"seriesId":42,"volumeId":420,"chapterId":100,"pageNum":165}', 0, ?, ?, 2)`,
    ).run(oldEdition.id, updatedAt, updatedAt);

    const bookmarkJson =
      '[{"id":"bm-1","cfi":"epubcfi(/6/8)","href":"ch4.xhtml","percentage":0.4,"label":"40%","savedAt":"2026-09-08T12:00:00.000Z"}]';
    const annotationJson =
      '[{"id":"an-1","cfi":"epubcfi(/6/8)","excerpt":"Arrakis","note":"Desert planet","createdAt":"2026-09-08T12:00:00.000Z"}]';
    const historyJson =
      '[{"id":"hist-1","cfi":"epubcfi(/6/8)","href":"ch4.xhtml","percentage":0.4,"label":"40%","savedAt":"2026-09-08T12:00:00.000Z"}]';
    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    insertPref.run(`readerBookmarks:${oldEdition.id}`, bookmarkJson, updatedAt);
    insertPref.run(`readerAnnotations:${oldEdition.id}`, annotationJson, updatedAt);
    insertPref.run(`readerHistory:${oldEdition.id}`, historyJson, updatedAt);

    // Same-series replacement with same title & author, but a different nonempty ISBN
    const sameSeriesNewEdition: BookRecord = {
      ...oldEdition,
      id: 'primary:42:101',
      chapterId: 101,
      volumeId: 421,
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

    const sameSeriesRemap = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [sameSeriesNewEdition],
      '2026-09-09T00:00:00.000Z',
    );
    expect(sameSeriesRemap.size).toBe(0);

    // Cross-series replacement with same title, author & series name, but a third distinct ISBN
    const crossSeriesNewEdition: BookRecord = {
      ...sameSeriesNewEdition,
      id: 'primary:43:102',
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      chapterKey: 'isbn:9780593099322',
    };
    const crossSeriesRemap = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [crossSeriesNewEdition],
      '2026-09-10T00:00:00.000Z',
    );
    expect(crossSeriesRemap.size).toBe(0);

    expect(readBook(db, sameSeriesNewEdition.id)).toBeUndefined();
    expect(readBook(db, oldEdition.id)).toMatchObject({
      remote_available: 0,
      pages: 412,
      pages_read: 165,
      download_path: 'epubs/dune-first-edition.epub',
      download_status: 'available',
      downloaded_bytes: 180_000,
      downloaded_pages: 412,
      chapter_key: 'isbn:978-0-441-17271-9',
    });
    expect(readBook(db, crossSeriesNewEdition.id)).toMatchObject({
      remote_available: 1,
      pages: 688,
      pages_read: 0,
      last_read_at: null,
      download_path: null,
      download_status: 'none',
      downloaded_bytes: null,
      downloaded_pages: null,
      chapter_key: 'isbn:9780593099322',
    });
    expect(
      db.prepare('SELECT * FROM reading_state WHERE book_id=?').get(oldEdition.id),
    ).toBeDefined();
    expect(
      db.prepare('SELECT * FROM reading_state WHERE book_id=?').get(crossSeriesNewEdition.id),
    ).toBeUndefined();
    expect(db.prepare('SELECT * FROM sync_queue WHERE book_id=?').get(oldEdition.id)).toBeDefined();
    expect(
      db.prepare('SELECT * FROM sync_queue WHERE book_id=?').get(crossSeriesNewEdition.id),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get(`readerBookmarks:${oldEdition.id}`),
    ).toEqual({ value: bookmarkJson });
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get(`readerAnnotations:${oldEdition.id}`),
    ).toEqual({ value: annotationJson });
    expect(
      db.prepare('SELECT value FROM preferences WHERE key=?').get(`readerHistory:${oldEdition.id}`),
    ).toEqual({ value: historyJson });
    expect(
      db
        .prepare('SELECT key FROM preferences WHERE key LIKE ?')
        .all(`%${crossSeriesNewEdition.id}%`),
    ).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Title fallback remains active when only one edition exists and the incoming replacement lacks an ISBN
    await reconcileBooksInTransaction(adapter, 'primary', [], '2026-09-11T00:00:00.000Z');
    expect(readBook(db, crossSeriesNewEdition.id)).toBeUndefined();
    expect(readBook(db, oldEdition.id)).toBeDefined();

    const singleEditionFallback = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        {
          ...crossSeriesNewEdition,
          id: 'primary:45:104',
          seriesId: 45,
          volumeId: 450,
          chapterId: 104,
          chapterKey: null,
        },
      ],
      '2026-09-12T00:00:00.000Z',
    );
    expect(singleEditionFallback).toEqual(new Map([['primary:42:100', 'primary:45:104']]));
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('retains non-downloaded unmapped books that hold only bookmarks or annotations', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const withBookmarks: BookRecord = {
      ...baseBook,
      id: 'primary:50:500',
      serverId: 'primary',
      seriesId: 50,
      chapterId: 500,
      title: 'Bookmarked Only',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const withAnnotations: BookRecord = {
      ...withBookmarks,
      id: 'primary:50:501',
      chapterId: 501,
      title: 'Annotated Only',
    };
    const withEmptyPrefs: BookRecord = {
      ...withBookmarks,
      id: 'primary:50:502',
      chapterId: 502,
      title: 'Empty Preferences Only',
    };
    await replaceBooksInTransaction(adapter, 'primary', [
      withBookmarks,
      withAnnotations,
      withEmptyPrefs,
    ]);

    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    insertPref.run(
      `readerBookmarks:${withBookmarks.id}`,
      '[{"id":"bm-1","cfi":"epubcfi(/6/2)","href":"ch1.xhtml","percentage":0.2,"label":"20%","savedAt":"2026-09-01T00:00:00.000Z"}]',
      '2026-09-01T00:00:00.000Z',
    );
    insertPref.run(
      `readerAnnotations:${withAnnotations.id}`,
      '[{"id":"an-1","cfi":"epubcfi(/6/4)","excerpt":"Quote","note":"Thought","createdAt":"2026-09-01T00:00:00.000Z"}]',
      '2026-09-01T00:00:00.000Z',
    );
    insertPref.run(`readerBookmarks:${withEmptyPrefs.id}`, '[]', '2026-09-01T00:00:00.000Z');

    await reconcileBooksInTransaction(adapter, 'primary', [], '2026-09-10T00:00:00.000Z');

    expect(readBook(db, withBookmarks.id)).toMatchObject({
      remote_available: 0,
      download_path: null,
    });
    expect(readBook(db, withAnnotations.id)).toMatchObject({
      remote_available: 0,
      download_path: null,
    });
    expect(readBook(db, withEmptyPrefs.id)).toBeUndefined();
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get(`readerBookmarks:${withEmptyPrefs.id}`),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get(`readerBookmarks:${withBookmarks.id}`),
    ).toBeDefined();
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get(`readerAnnotations:${withAnnotations.id}`),
    ).toBeDefined();
  });

  it.each(['sync_queue', 'preferences', 'DELETE FROM books'] as const)(
    'rolls back every table change completely on SQLITE_IOERR during %s task',
    async (faultTarget) => {
      const { db, adapter: baseAdapter } = await setupPrimaryDatabase();
      const updatedAt = '2026-09-08T12:00:00.000Z';
      const original: BookRecord = {
        ...baseBook,
        id: 'primary:42:100',
        serverId: 'primary',
        seriesId: 42,
        chapterId: 100,
        title: 'Rollback Target',
        chapterKey: 'isbn:9780000000100',
      };
      await replaceBooksInTransaction(baseAdapter, 'primary', [original], updatedAt);
      db.prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
          VALUES (?, 'epubcfi(/6/2)', '/p[1]', 0.2, ?, 1, 1)`,
      ).run(original.id, updatedAt);
      db.prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, created_at, updated_at, revision)
          VALUES (?, '{"pageNum":10}', ?, ?, 1)`,
      ).run(original.id, updatedAt, updatedAt);
      db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
        `readerBookmarks:${original.id}`,
        '[{"id":"bm-1"}]',
        updatedAt,
      );

      const snapshot = () => ({
        books: db.prepare('SELECT * FROM books ORDER BY id').all(),
        reading: db.prepare('SELECT * FROM reading_state ORDER BY book_id').all(),
        queue: db.prepare('SELECT * FROM sync_queue ORDER BY book_id').all(),
        prefs: db.prepare('SELECT * FROM preferences ORDER BY key').all(),
      });
      const before = snapshot();

      const failingAdapter: Parameters<typeof reconcileBooksInTransaction>[0] = {
        query: baseAdapter.query,
        executeSet(tasks: capSQLiteSet[]) {
          db.exec('BEGIN');
          try {
            for (const task of tasks) {
              if (!task.statement || !Array.isArray(task.values)) {
                throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
              }
              if (task.statement.includes(faultTarget)) {
                throw Object.assign(new Error(`SQLITE_IOERR on ${faultTarget}`), {
                  code: 'SQLITE_IOERR',
                });
              }
              db.prepare(task.statement).run(...(task.values as SQLInputValue[]));
            }
            db.exec('COMMIT');
            return Promise.resolve({ changes: { changes: tasks.length } });
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        },
      };

      await expect(
        reconcileBooksInTransaction(
          failingAdapter,
          'primary',
          [
            {
              ...original,
              id: 'primary:43:102',
              seriesId: 43,
              chapterId: 102,
              downloadPath: null,
              downloadStatus: 'none',
            },
          ],
          '2026-09-09T00:00:00.000Z',
        ),
      ).rejects.toThrow(`SQLITE_IOERR on ${faultTarget}`);

      expect(snapshot()).toEqual(before);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('keeps same-title chapters with different explicit chapter numbers separate in SQLite', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const updatedAt = '2026-09-08T12:00:00.000Z';
    const chapterOne: BookRecord = {
      ...baseBook,
      id: 'primary:42:100',
      serverId: 'primary',
      seriesId: 42,
      chapterId: 100,
      title: 'The Expanse',
      author: 'James S. A. Corey',
      series: null,
      pages: 300,
      pagesRead: 150,
      downloadPath: '/books/expanse-1.epub',
      downloadStatus: 'available',
      fileSize: 400_000,
      remoteFileSize: 400_000,
      downloadedBytes: 400_000,
      downloadedPages: 300,
      chapterKey: 'number:1',
    };
    await reconcileBooksInTransaction(adapter, 'primary', [chapterOne], updatedAt);
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
        VALUES (?, 'epubcfi(/6/8)', '/p[2]', 0.5, ?, 1, 1)`,
    ).run(chapterOne.id, updatedAt);

    const chapterTwo: BookRecord = {
      ...chapterOne,
      id: 'primary:42:101',
      chapterId: 101,
      pages: 340,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 450_000,
      remoteFileSize: 450_000,
      chapterKey: 'number:2',
    };
    delete chapterTwo.downloadedBytes;
    delete chapterTwo.downloadedPages;

    const remapped = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [chapterTwo],
      '2026-09-09T00:00:00.000Z',
    );
    expect(remapped.size).toBe(0);
    const rows = db
      .prepare('SELECT id, pages_read, download_path, remote_available FROM books ORDER BY id')
      .all();
    expect(rows).toEqual([
      {
        id: 'primary:42:100',
        pages_read: 150,
        download_path: '/books/expanse-1.epub',
        remote_available: 0,
      },
      {
        id: 'primary:42:101',
        pages_read: 0,
        download_path: null,
        remote_available: 1,
      },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('adds a server-scoped title index for ordered library reads', async () => {
    const { db, adapter } = await setupDatabase();

    expect((await adapter.getVersion()).version).toBe(V12_MIGRATION_VERSION);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');
    expect(indexes.map((index) => index.name)).toContain('books_server_file_idx');

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });

  it('upgrades a v11 SQLite database to v12 via migrateDatabase, persists writers_json, and cascades shelf deletions', async () => {
    const db = new DatabaseSync(':memory:');
    activeDb = db;
    db.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.filter(
      (item) => item.version <= STUDY_STORAGE_MIGRATION_VERSION,
    )) {
      db.exec(migration.statements);
      db.exec(`PRAGMA user_version = ${migration.version};`);
    }
    db.prepare(
      `INSERT INTO server_config
        (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      testServer.id,
      testServer.displayName,
      testServer.baseUrl,
      testServer.credentialRef,
      testServer.kavitaVersion,
      testServer.lastConnectedAt,
    );

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);
    expect((await adapter.getVersion()).version).toBe(V12_MIGRATION_VERSION);

    await replaceBooksInTransaction(adapter, testServer.id, [
      {
        ...baseBook,
        author: 'Daniel Abraham, Ty Franck',
        writers: ['Daniel Abraham', 'Ty Franck'],
      },
    ]);

    expect(readBook(db, baseBook.id)).toMatchObject({
      author: 'Daniel Abraham, Ty Franck',
      writers_json: '["Daniel Abraham","Ty Franck"]',
    });

    db.prepare(
      `INSERT INTO server_libraries (server_id, library_id, name, library_type)
       VALUES (?, ?, ?, ?)`,
    ).run(testServer.id, 2, 'Sci-Fi', 2);
    db.prepare(
      `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'server:reading-list:5',
      testServer.id,
      'reading-list',
      5,
      'Favorites',
      0,
      0,
      '2026-09-10T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
       VALUES (?, ?, ?, ?)`,
    ).run('server:reading-list:5', 0, 1, 10);

    db.prepare('DELETE FROM server_config WHERE id=?').run(testServer.id);
    expect(db.prepare('SELECT COUNT(*) AS count FROM server_libraries').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM shelves').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM shelf_items').get()).toEqual({ count: 0 });
  });

  it('removes only the target server preferences and filters for the active server', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(adapter, testServer.id, [baseBook], '2026-09-08T00:00:00.000Z');
    db.prepare('UPDATE server_config SET last_connected_at=? WHERE id=?').run(
      '2026-09-08T00:00:00.000Z',
      testServer.id,
    );
    await adapter.run(
      `INSERT INTO server_config
        (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        'serverX',
        'Active server',
        'https://active.example.com',
        'active-credential',
        '0.8.4',
        '2026-09-09T00:00:00.000Z',
      ],
    );

    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    const now = '2026-09-10T00:00:00.000Z';
    insertPref.run('libraryAuthor', 'Author', now);
    insertPref.run('librarySeries', 'Series', now);
    insertPref.run(`readerBookmarks:${testServer.id}:1:10`, '[]', now);
    insertPref.run('readerBookmarks:serverX:1:10', '[]', now);
    insertPref.run('uiTheme', 'eink', now);

    const removeServerFromSqlite = async (serverId: string) => {
      const bookmarksPrefix = `readerBookmarks:${serverId}:`;
      const annotationsPrefix = `readerAnnotations:${serverId}:`;
      const historyPrefix = `readerHistory:${serverId}:`;
      await adapter.executeSet([
        {
          statement: `DELETE FROM preferences
            WHERE (
                key IN (?, ?)
                AND (
                  ? = (SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1)
                  OR NOT EXISTS (SELECT 1 FROM server_config)
                )
              )
              OR substr(key, 1, length(?)) = ?
              OR substr(key, 1, length(?)) = ?
              OR substr(key, 1, length(?)) = ?
              OR key IN (
                SELECT 'readerBookmarks:' || id FROM books WHERE server_id=?
                UNION ALL
                SELECT 'readerAnnotations:' || id FROM books WHERE server_id=?
                UNION ALL
                SELECT 'readerHistory:' || id FROM books WHERE server_id=?
              )`,
          values: [
            'libraryAuthor',
            'librarySeries',
            serverId,
            bookmarksPrefix,
            bookmarksPrefix,
            annotationsPrefix,
            annotationsPrefix,
            historyPrefix,
            historyPrefix,
            serverId,
            serverId,
            serverId,
          ],
        },
        {
          statement: 'DELETE FROM server_config WHERE id=?',
          values: [serverId],
        },
      ]);
    };

    await removeServerFromSqlite(testServer.id);

    expect(db.prepare('SELECT COUNT(*) AS total FROM server_config').get()).toEqual({ total: 1 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM books').get()).toEqual({ total: 0 });
    expect(db.prepare('SELECT key FROM preferences ORDER BY key ASC').all()).toEqual([
      { key: 'libraryAuthor' },
      { key: 'librarySeries' },
      { key: 'readerBookmarks:serverX:1:10' },
      { key: 'uiTheme' },
    ]);

    await removeServerFromSqlite('serverX');

    expect(db.prepare('SELECT COUNT(*) AS total FROM server_config').get()).toEqual({ total: 0 });
    expect(db.prepare('SELECT key FROM preferences ORDER BY key ASC').all()).toEqual([
      { key: 'uiTheme' },
    ]);
  });

  it('defines #330 v8, #328 v9, and #339 v10 books migrations sequentially', async () => {
    const { db } = await setupDatabase();

    expect(migrations.at(-1)?.version).toBe(V12_MIGRATION_VERSION);
    const v8Statements = migrations.find((migration) => migration.version === 8)?.statements ?? '';
    const v9Statements = migrations.find((migration) => migration.version === 9)?.statements ?? '';
    const v10Statements =
      migrations.find((migration) => migration.version === V10_MIGRATION_VERSION)?.statements ?? '';
    expect(v8Statements).toContain('remote_file_size');
    expect(v9Statements).not.toContain('remote_file_size');
    expect(v10Statements).toContain('sort_order');
    expect(v10Statements).toContain('min_number');
    expect(v10Statements).toContain('volume_number');

    const columns = (db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    for (const column of [...V8_BOOK_COLUMNS, ...V9_BOOK_COLUMNS]) {
      expect(columns).toContain(column.name);
    }
    for (const column of V10_BOOK_COLUMNS) expect(columns).toContain(column.name);
    expect(columns.filter((name) => name === 'remote_file_size')).toHaveLength(1);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_file_idx');

    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT id, chapter_id, file_id FROM books WHERE server_id=? AND file_id=?',
      )
      .all(testServer.id, 2114) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_file_idx'))).toBe(true);
  });
});

const EXPECTED_FINAL_V12_BOOK_COLUMNS = [
  'id',
  'server_id',
  'library_id',
  'series_id',
  'volume_id',
  'chapter_id',
  'title',
  'author',
  'series',
  'description_html',
  'cover_path',
  'format',
  'metadata_refreshed_at',
  'download_path',
  'download_status',
  'file_size',
  'pages',
  'pages_read',
  'created_at',
  'last_read_at',
  'remote_available',
  'remote_file_size',
  'downloaded_bytes',
  'downloaded_pages',
  'chapter_key',
  'file_id',
  'file_name',
  'chapter_epub_index',
  'multi_file_chapter',
  'sync_progress',
  'sort_order',
  'min_number',
  'volume_number',
  'writers_json',
] as const;

const createMigrationAdapter = createSqliteTestAdapter;

function createSeededMigrationDatabaseAtVersion(targetVersion: number): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of migrations.filter((entry) => entry.version <= targetVersion)) {
    db.exec(migration.statements);
    db.exec(`PRAGMA user_version = ${migration.version};`);
  }

  db.prepare(
    `INSERT INTO server_config
      (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
      VALUES ('srv_active', 'Active Kavita', 'https://active.example', 'server_srv_active_api_key', '0.8.8', '2026-01-01T00:00:00.000Z')`,
  ).run();

  db.prepare(
    `INSERT INTO books
      (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
       format, metadata_refreshed_at, download_path, download_status, file_size)
      VALUES
        ('srv_active:82:1406', 'srv_active', 1, 82, 188, 1406, 'Vol 3', 'Rawlinson', 'Ancient World',
         'epub', '2026-01-01T00:00:00.000Z', 'books/legacy-vol3.epub', 'available', 1955734)`,
  ).run();

  if (targetVersion >= 2) {
    db.prepare(
      `UPDATE books
       SET pages = 9, pages_read = 3, created_at = '2026-01-01T00:00:00.000Z',
           last_read_at = '2026-01-05T00:00:00.000Z'
       WHERE id = 'srv_active:82:1406'`,
    ).run();
  }
  if (targetVersion >= 8) {
    db.prepare(
      `UPDATE books
       SET remote_file_size = 1955734, downloaded_bytes = 1955734,
           downloaded_pages = 5, chapter_key = 'number:3'
       WHERE id = 'srv_active:82:1406'`,
    ).run();
  }
  if (targetVersion >= 9) {
    db.prepare(
      `UPDATE books
       SET file_id = 2114, file_name = 'pg16163-images-3.epub',
           chapter_epub_index = 0, multi_file_chapter = 1, sync_progress = 1
       WHERE id = 'srv_active:82:1406'`,
    ).run();
  }

  return db;
}

function listColumnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function listIndexNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA index_list('${table}')`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

describe('idempotent v1-to-v12 SQLite schema upgrades and final column set', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  it.each([7, 8, 9, 10])(
    'upgrades a populated database from version %i to version 12 and asserts the exact final column set',
    async (startVersion) => {
      db = createSeededMigrationDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V12_BOOK_COLUMNS]);
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );

      // Re-running migrateDatabase at v12 is a clean idempotent no-op.
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V12_BOOK_COLUMNS]);
      expect(readBook(db, 'srv_active:82:1406')).toMatchObject({
        download_path: 'books/legacy-vol3.epub',
        download_status: 'available',
        file_size: 1955734,
        pages: 9,
        pages_read: 3,
        sync_progress: 1,
      });
    },
  );

  it.each([1, 2, 3, 4, 5, 6])(
    'upgrades earlier version %i databases cleanly through version 12 with the exact final column set',
    async (startVersion) => {
      db = createSeededMigrationDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);

      expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V12_BOOK_COLUMNS]);
      expect(listColumnNames(db, 'sync_queue')).toContain('revision');
      expect(listColumnNames(db, 'reading_state')).toContain('sync_revision');
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );
    },
  );

  it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN when columns already exist in v1..v12', async () => {
    db = createSeededMigrationDatabaseAtVersion(1);
    // Pre-add a subset of columns from v2, v4, v6, v7, v8, v9, v10, and v12 before running migrations.
    db.exec(`
      ALTER TABLE books ADD COLUMN pages INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN remote_available INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE sync_queue ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE reading_state ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      ALTER TABLE books ADD COLUMN writers_json TEXT;
    `);

    const adapter = createMigrationAdapter(db);
    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
    const finalBookColumns = listColumnNames(db, 'books');
    expect(finalBookColumns).toHaveLength(EXPECTED_FINAL_V12_BOOK_COLUMNS.length);
    expect(new Set(finalBookColumns)).toEqual(new Set(EXPECTED_FINAL_V12_BOOK_COLUMNS));
    expect(finalBookColumns.filter((name) => name === 'remote_file_size')).toHaveLength(1);
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
  });
});

describe('coordinated v12 schema upgrades across v0..v12 (#330 v8 -> #328 v9 -> #339 v10 -> #345 v11 -> #432 v12)', () => {
  let db: DatabaseSync;

  afterEach(() => db?.close());

  const EXPECTED_V12_BOOK_COLUMNS = [
    'id',
    'server_id',
    'library_id',
    'series_id',
    'volume_id',
    'chapter_id',
    'title',
    'author',
    'series',
    'description_html',
    'cover_path',
    'format',
    'metadata_refreshed_at',
    'download_path',
    'download_status',
    'file_size',
    'pages',
    'pages_read',
    'created_at',
    'last_read_at',
    'remote_available',
    'remote_file_size',
    'downloaded_bytes',
    'downloaded_pages',
    'chapter_key',
    'file_id',
    'file_name',
    'chapter_epub_index',
    'multi_file_chapter',
    'sync_progress',
    'sort_order',
    'min_number',
    'volume_number',
    'writers_json',
  ];

  const EXPECTED_READING_STATE_COLUMNS = [
    'book_id',
    'cfi',
    'kavita_xpath',
    'percentage',
    'chapter_label',
    'spine_href',
    'local_updated_at',
    'synced_local_updated_at',
    'server_page_num',
    'server_xpath',
    'server_updated_at',
    'pending_sync',
    'sync_revision',
  ];

  const EXPECTED_SYNC_QUEUE_COLUMNS = [
    'book_id',
    'payload_json',
    'attempt_count',
    'last_attempt_at',
    'last_error',
    'created_at',
    'updated_at',
    'revision',
  ];

  const EXPECTED_ANNOTATIONS_COLUMNS = [
    'id',
    'book_id',
    'remote_id',
    'cfi',
    'xpath',
    'ending_xpath',
    'page_number',
    'slot_index',
    'contains_spoiler',
    'context',
    'chapter_title',
    'href',
    'percentage',
    'excerpt',
    'note',
    'created_at',
    'updated_at',
    'remote_updated_at',
    'sync_state',
    'sync_revision',
    'attempt_count',
    'last_attempt_at',
    'last_error',
  ];

  const EXPECTED_BOOKMARKS_COLUMNS = [
    'id',
    'book_id',
    'remote_id',
    'cfi',
    'xpath',
    'href',
    'percentage',
    'page_number',
    'label',
    'excerpt',
    'remote_title',
    'remote_page_number',
    'saved_at',
    'updated_at',
    'sync_state',
    'sync_revision',
    'attempt_count',
    'last_attempt_at',
    'last_error',
  ];

  const EXPECTED_READING_HISTORY_COLUMNS = [
    'book_id',
    'id',
    'cfi',
    'href',
    'percentage',
    'label',
    'saved_at',
  ];

  function readTableColumnNames(target: DatabaseSync, table: string): string[] {
    return (target.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map(
      (col) => col.name,
    );
  }

  function createDatabaseAtVersion(version: number, populated = true): DatabaseSync {
    const target = new DatabaseSync(':memory:');
    target.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations) {
      if (migration.version > version) break;
      target.exec(migration.statements);
      target.exec(`PRAGMA user_version = ${migration.version};`);
    }
    if (populated && version >= 1) {
      const ts = '2026-08-01T00:00:00.000Z';
      target
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES ('primary', 'Primary Kavita', 'https://primary.example.com', 'cred-1', '0.8.4', ?)`,
        )
        .run(ts);
      target
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status, file_size)
            VALUES ('primary:42:100', 'primary', 1, 42, 10, 100, 'Dune', 'Frank Herbert',
             'Dune Chronicles', '<p>Arrakis</p>', 'epub', ?, 'books/dune-1.epub', 'available', 512000)`,
        )
        .run(ts);
      if (version >= 2) {
        target
          .prepare(
            'UPDATE books SET pages=200, pages_read=120, created_at=?, last_read_at=? WHERE id=?',
          )
          .run(ts, ts, 'primary:42:100');
      }
      if (version >= 3) {
        target.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
          'readerBookmarks:primary:42:100',
          JSON.stringify([
            {
              id: 'bm-dune',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'ch2.xhtml',
              percentage: 0.6,
              label: 'Chapter 2',
              savedAt: ts,
            },
          ]),
          ts,
        );
      }
      target
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync)
            VALUES ('primary:42:100', 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.6, ?, 1)`,
        )
        .run(ts);
      target
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, created_at, updated_at)
            VALUES ('primary:42:100', ?, ?, ?)`,
        )
        .run(
          JSON.stringify({
            libraryId: 1,
            seriesId: 42,
            volumeId: 10,
            chapterId: 100,
            pageNum: 120,
            bookScrollId: '/body/p[4]',
          }),
          ts,
          ts,
        );
      if (version >= 6) {
        target.prepare('UPDATE sync_queue SET revision=3 WHERE book_id=?').run('primary:42:100');
      }
      if (version >= 7) {
        target
          .prepare('UPDATE reading_state SET sync_revision=3 WHERE book_id=?')
          .run('primary:42:100');
      }
      if (version >= V8_MIGRATION_VERSION) {
        target
          .prepare(
            `UPDATE books
              SET remote_file_size=512000, downloaded_bytes=512000, downloaded_pages=200,
                  chapter_key='isbn:9780441172719'
              WHERE id='primary:42:100'`,
          )
          .run();
      }
      if (version >= V9_MIGRATION_VERSION) {
        target
          .prepare(
            `UPDATE books
              SET file_id=2114, file_name='Dune.epub', chapter_epub_index=0,
                  multi_file_chapter=0, sync_progress=1
              WHERE id='primary:42:100'`,
          )
          .run();
        target
          .prepare(
            `INSERT INTO books
              (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
               description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
               pages, pages_read, created_at, last_read_at, remote_available,
               remote_file_size, downloaded_bytes, downloaded_pages, chapter_key,
               file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress)
              VALUES ('primary:43:200:2115', 'primary', 1, 43, 20, 200, 'Dune Messiah (Bonus)',
               'Frank Herbert', 'Dune Chronicles', '<p>Bonus edition</p>', 'epub', ?,
               'books/dune-2-bonus.epub', 'available', 310000, 180, 45, ?, ?, 1,
               310000, 310000, 180, 'isbn:9780441172696', 2115, 'Dune-Messiah-Bonus.epub', 1, 1, 0)`,
          )
          .run(ts, ts, ts);
      }
      if (version >= V10_MIGRATION_VERSION) {
        target
          .prepare(
            `UPDATE books SET sort_order=1, min_number=1, volume_number=1 WHERE id='primary:42:100'`,
          )
          .run();
        target
          .prepare(
            `UPDATE books SET sort_order=2.5, min_number=2, volume_number=2 WHERE id='primary:43:200:2115'`,
          )
          .run();
      }
      if (version >= STUDY_STORAGE_MIGRATION_VERSION) {
        target
          .prepare(
            `INSERT INTO annotations
              (id, book_id, remote_id, cfi, xpath, page_number, slot_index, contains_spoiler,
               excerpt, note, created_at, updated_at, sync_state, sync_revision)
              VALUES ('ann-1', 'primary:43:200:2115', 77, 'epubcfi(/6/6!/4/2)', '/body/p[2]',
               12, 1, 0, 'Fear is the mind-killer.', 'Litany', ?, ?, 'synced', 1)`,
          )
          .run(ts, ts);
        target
          .prepare(
            `INSERT INTO bookmarks
              (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label, excerpt,
               saved_at, updated_at, sync_state, sync_revision)
              VALUES ('bm-1', 'primary:43:200:2115', 88, 'epubcfi(/6/6!/4/8)', '/body/p[8]',
               'ch3.xhtml', 0.25, 45, 'Chapter 3', 'Arrakeen', ?, ?, 'synced', 1)`,
          )
          .run(ts, ts);
        target
          .prepare(
            `INSERT INTO reading_history
              (book_id, id, cfi, href, percentage, label, saved_at)
              VALUES ('primary:43:200:2115', 'hist-1', 'epubcfi(/6/6!/4/8)', 'ch3.xhtml', 0.25, 'Chapter 3', ?)`,
          )
          .run(ts);
      }
      if (version >= V12_MIGRATION_VERSION) {
        target
          .prepare(`UPDATE books SET writers_json='["Frank Herbert"]' WHERE server_id='primary'`)
          .run();
        target
          .prepare(
            `INSERT INTO server_libraries (server_id, library_id, name, library_type)
             VALUES ('primary', 1, 'Sci-Fi Classics', 2)`,
          )
          .run();
        target
          .prepare(
            `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
             VALUES ('primary:want-to-read:0', 'primary', 'want-to-read', 0, 'Want to Read', 0, 0, ?)`,
          )
          .run(ts);
        target
          .prepare(
            `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
             VALUES ('primary:want-to-read:0', 0, 42, 0)`,
          )
          .run();
      }
    }
    return target;
  }

  it('keeps migrations strictly sequential 1..12 with zero duplicate ALTER TABLE ADD COLUMN statements', () => {
    expect(migrations.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const seenColumns = new Set<string>();
    const addColumnRegex =
      /ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+(?:COLUMN\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi;
    for (const migration of migrations) {
      let match: RegExpExecArray | null;
      while ((match = addColumnRegex.exec(migration.statements)) !== null) {
        const key = `${match[1]!.toLowerCase()}.${match[2]!.toLowerCase()}`;
        expect(seenColumns.has(key), `duplicate ADD COLUMN for ${key}`).toBe(false);
        seenColumns.add(key);
      }
    }
  });

  it('upgrades populated v9 books idempotently through v12 and repairs the #328 file index', async () => {
    db = createDatabaseAtVersion(9);
    db.exec(`
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      UPDATE books SET sort_order = 4.5, min_number = 4 WHERE id = 'primary:42:100';
      DROP INDEX books_server_file_idx;
    `);
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V12_BOOK_COLUMNS);
    expect(
      db
        .prepare(
          `SELECT sort_order, min_number, volume_number, pages_read, download_path
           FROM books WHERE id = 'primary:42:100'`,
        )
        .get(),
    ).toEqual({
      sort_order: 4.5,
      min_number: 4,
      volume_number: null,
      pages_read: 120,
      download_path: 'books/dune-1.epub',
    });
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V12_BOOK_COLUMNS);
    expect(
      listIndexNames(db, 'books').filter((name) => name === 'books_server_file_idx'),
    ).toHaveLength(1);
  });

  it.each(
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].flatMap((startVersion) =>
      startVersion === 0
        ? [{ startVersion, populated: false }]
        : [
            { startVersion, populated: false },
            { startVersion, populated: true },
          ],
    ),
  )(
    'upgrades a database from v$startVersion (populated=$populated) to v12 and produces the exact final schema',
    async ({ startVersion, populated }) => {
      db = createDatabaseAtVersion(startVersion, populated);
      const baseAdapter = createSqliteTestAdapter(db);
      const queriedStatements: string[] = [];
      const adapter: Parameters<typeof migrateDatabase>[0] &
        Parameters<typeof reconcileBooksInTransaction>[0] = {
        ...baseAdapter,
        query(statement, values) {
          queriedStatements.push(statement);
          return baseAdapter.query(statement, values);
        },
      };

      await migrateDatabase(adapter);
      if (startVersion < V12_MIGRATION_VERSION) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      } else {
        expect(queriedStatements).toEqual([]);
      }
      // Re-running migrateDatabase at v12 must also be a strict no-op.
      queriedStatements.length = 0;
      await migrateDatabase(adapter);
      expect(queriedStatements).toEqual([]);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V12_MIGRATION_VERSION);

      const booksColumns = readTableColumnNames(db, 'books');
      expect(booksColumns).toEqual(EXPECTED_V12_BOOK_COLUMNS);
      expect(booksColumns).toHaveLength(34);
      expect(booksColumns.filter((col) => col === 'remote_file_size')).toHaveLength(1);
      expect(booksColumns.filter((col) => col === 'file_id')).toHaveLength(1);
      expect(booksColumns.filter((col) => col === 'sort_order')).toHaveLength(1);
      expect(booksColumns.filter((col) => col === 'writers_json')).toHaveLength(1);
      for (const col of [
        ...V8_BOOK_COLUMNS,
        ...V9_BOOK_COLUMNS,
        ...V10_BOOK_COLUMNS,
        ...V12_BOOK_COLUMNS,
      ]) {
        expect(booksColumns).toContain(col.name);
      }
      expect(readTableColumnNames(db, 'reading_state')).toEqual(EXPECTED_READING_STATE_COLUMNS);
      expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
      expect(readTableColumnNames(db, 'preferences')).toEqual(['key', 'value', 'updated_at']);
      expect(readTableColumnNames(db, 'annotations')).toEqual(EXPECTED_ANNOTATIONS_COLUMNS);
      expect(readTableColumnNames(db, 'bookmarks')).toEqual(EXPECTED_BOOKMARKS_COLUMNS);
      expect(readTableColumnNames(db, 'reading_history')).toEqual(EXPECTED_READING_HISTORY_COLUMNS);
      expect(
        db
          .prepare("PRAGMA table_info('server_libraries')")
          .all()
          .map((row) => {
            const col = row as Record<string, unknown>;
            return {
              name: col.name,
              type: col.type,
              notnull: col.notnull,
              dflt_value: col.dflt_value,
              pk: col.pk,
            };
          }),
      ).toEqual([
        { name: 'server_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'library_id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 2 },
        { name: 'name', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'library_type', type: 'INTEGER', notnull: 1, dflt_value: '2', pk: 0 },
      ]);
      expect(
        db
          .prepare("PRAGMA table_info('shelves')")
          .all()
          .map((row) => {
            const col = row as Record<string, unknown>;
            return {
              name: col.name,
              type: col.type,
              notnull: col.notnull,
              dflt_value: col.dflt_value,
              pk: col.pk,
            };
          }),
      ).toEqual([
        { name: 'id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'server_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'kind', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'remote_id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'title', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'promoted', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
        { name: 'sort_order', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
        { name: 'updated_at', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
      ]);
      expect(
        db
          .prepare("PRAGMA table_info('shelf_items')")
          .all()
          .map((row) => {
            const col = row as Record<string, unknown>;
            return {
              name: col.name,
              type: col.type,
              notnull: col.notnull,
              dflt_value: col.dflt_value,
              pk: col.pk,
            };
          }),
      ).toEqual([
        { name: 'shelf_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'item_order', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 2 },
        { name: 'series_id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 3 },
        { name: 'chapter_id', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 4 },
      ]);
      const bookIndexes = (
        db.prepare("PRAGMA index_list('books')").all() as Array<{ name: string }>
      ).map((idx) => idx.name);
      expect(bookIndexes).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );
      const shelfIndexes = (
        db.prepare("PRAGMA index_list('shelves')").all() as Array<{ name: string }>
      ).map((idx) => idx.name);
      expect(shelfIndexes).toContain('shelves_server_kind_idx');
      expect(
        (db.prepare("PRAGMA index_list('annotations')").all() as Array<{ name: string }>).map(
          (idx) => idx.name,
        ),
      ).toEqual(
        expect.arrayContaining(['annotations_book_created_idx', 'annotations_sync_state_idx']),
      );
      expect(
        (db.prepare("PRAGMA index_list('bookmarks')").all() as Array<{ name: string }>).map(
          (idx) => idx.name,
        ),
      ).toEqual(expect.arrayContaining(['bookmarks_book_saved_idx', 'bookmarks_sync_state_idx']));
      expect(
        (db.prepare("PRAGMA index_list('reading_history')").all() as Array<{ name: string }>).map(
          (idx) => idx.name,
        ),
      ).toContain('reading_history_book_saved_idx');

      expect(
        (
          db.prepare("PRAGMA foreign_key_list('server_libraries')").all() as Array<{
            table: string;
            from: string;
            to: string;
            on_delete: string;
          }>
        ).map((fk) => ({
          table: fk.table,
          from: fk.from,
          to: fk.to,
          on_delete: fk.on_delete,
        })),
      ).toEqual([{ table: 'server_config', from: 'server_id', to: 'id', on_delete: 'CASCADE' }]);
      expect(
        (
          db.prepare("PRAGMA foreign_key_list('shelves')").all() as Array<{
            table: string;
            from: string;
            to: string;
            on_delete: string;
          }>
        ).map((fk) => ({
          table: fk.table,
          from: fk.from,
          to: fk.to,
          on_delete: fk.on_delete,
        })),
      ).toEqual([{ table: 'server_config', from: 'server_id', to: 'id', on_delete: 'CASCADE' }]);
      expect(
        (
          db.prepare("PRAGMA foreign_key_list('shelf_items')").all() as Array<{
            table: string;
            from: string;
            to: string;
            on_delete: string;
          }>
        ).map((fk) => ({
          table: fk.table,
          from: fk.from,
          to: fk.to,
          on_delete: fk.on_delete,
        })),
      ).toEqual([{ table: 'shelves', from: 'shelf_id', to: 'id', on_delete: 'CASCADE' }]);

      if (populated && startVersion >= 1) {
        expect(readBook(db, 'primary:42:100')).toMatchObject({
          server_id: 'primary',
          title: 'Dune',
          download_path: 'books/dune-1.epub',
          download_status: 'available',
          file_size: 512000,
          pages: startVersion >= 2 ? 200 : 0,
          pages_read: startVersion >= 2 ? 120 : 0,
          remote_available: 1,
          sync_progress: 1,
          ...(startVersion >= 8
            ? {
                remote_file_size: 512000,
                downloaded_bytes: 512000,
                downloaded_pages: 200,
                chapter_key: 'isbn:9780441172719',
              }
            : {}),
        });
        expect(
          db
            .prepare('SELECT cfi, pending_sync, sync_revision FROM reading_state WHERE book_id=?')
            .get('primary:42:100'),
        ).toEqual({
          cfi: 'epubcfi(/6/4!/4/2)',
          pending_sync: 1,
          sync_revision: startVersion >= 6 ? 3 : 0,
        });
        if (startVersion >= V9_MIGRATION_VERSION) {
          expect(
            db
              .prepare(
                "SELECT file_id, file_name, multi_file_chapter, sync_progress FROM books WHERE id='primary:43:200:2115'",
              )
              .get(),
          ).toEqual({
            file_id: 2115,
            file_name: 'Dune-Messiah-Bonus.epub',
            multi_file_chapter: 1,
            sync_progress: 0,
          });
        }
        if (startVersion >= V10_MIGRATION_VERSION) {
          expect(
            db
              .prepare(
                "SELECT sort_order, min_number, volume_number FROM books WHERE id='primary:43:200:2115'",
              )
              .get(),
          ).toEqual({
            sort_order: 2.5,
            min_number: 2,
            volume_number: 2,
          });
        }
        if (startVersion >= STUDY_STORAGE_MIGRATION_VERSION) {
          expect(db.prepare('SELECT id, book_id, remote_id FROM annotations').all()).toEqual([
            { id: 'ann-1', book_id: 'primary:43:200:2115', remote_id: 77 },
          ]);
          expect(db.prepare('SELECT id, book_id, remote_id FROM bookmarks').all()).toEqual([
            { id: 'bm-1', book_id: 'primary:43:200:2115', remote_id: 88 },
          ]);
          expect(db.prepare('SELECT id, book_id FROM reading_history').all()).toEqual([
            { id: 'hist-1', book_id: 'primary:43:200:2115' },
          ]);
        }
        if (startVersion >= V12_MIGRATION_VERSION) {
          expect(db.prepare('SELECT library_id, name FROM server_libraries').all()).toEqual([
            { library_id: 1, name: 'Sci-Fi Classics' },
          ]);
          expect(db.prepare('SELECT shelf_id, series_id FROM shelf_items').all()).toEqual([
            { shelf_id: 'primary:want-to-read:0', series_id: 42 },
          ]);
        }

        const incomingBooks: BookRecord[] = [
          {
            id: 'primary:42:101',
            serverId: 'primary',
            libraryId: 1,
            seriesId: 42,
            volumeId: 10,
            chapterId: 101,
            title: 'Dune',
            author: 'Frank Herbert',
            writers: ['Frank Herbert'],
            series: 'Dune Chronicles',
            descriptionHtml: '<p>Arrakis revised</p>',
            format: 'epub',
            pages: 260,
            pagesRead: 0,
            createdAt: '2026-08-01T00:00:00.000Z',
            lastReadAt: null,
            downloadPath: null,
            downloadStatus: 'none',
            fileSize: 640000,
            remoteFileSize: 640000,
            chapterKey: 'isbn:9780441172719',
          },
          ...(startVersion >= V9_MIGRATION_VERSION
            ? [
                {
                  id: 'primary:43:200:2115',
                  serverId: 'primary',
                  libraryId: 1,
                  seriesId: 43,
                  volumeId: 20,
                  chapterId: 200,
                  title: 'Dune Messiah (Bonus)',
                  author: 'Frank Herbert',
                  writers: ['Frank Herbert'],
                  series: 'Dune Chronicles',
                  descriptionHtml: '<p>Bonus edition</p>',
                  format: 'epub',
                  pages: 180,
                  pagesRead: 45,
                  createdAt: '2026-08-01T00:00:00.000Z',
                  lastReadAt: '2026-08-01T00:00:00.000Z',
                  downloadPath: 'books/dune-2-bonus.epub',
                  downloadStatus: 'available',
                  fileSize: 310000,
                  remoteFileSize: 310000,
                  chapterKey: 'isbn:9780441172696',
                },
              ]
            : []),
        ];
        const remapped = await reconcileBooksInTransaction(
          adapter,
          'primary',
          incomingBooks,
          '2026-08-02T00:00:00.000Z',
        );
        expect(remapped).toEqual(new Map([['primary:42:100', 'primary:42:101']]));
        expect(db.prepare('SELECT book_id FROM reading_state').all()).toEqual([
          { book_id: 'primary:42:101' },
        ]);
        expect(
          db.prepare("SELECT writers_json FROM books WHERE id='primary:42:101'").get(),
        ).toEqual({
          writers_json: '["Frank Herbert"]',
        });
        if (startVersion >= 3) {
          expect(
            db
              .prepare('SELECT key FROM preferences WHERE key=?')
              .get('readerBookmarks:primary:42:101'),
          ).toEqual({ key: 'readerBookmarks:primary:42:101' });
        }
      }

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('rolls back failed v9 migration atomically at v8 and upgrades cleanly through v12 on retry', async () => {
    db = createDatabaseAtVersion(8);
    const baseAdapter = createSqliteTestAdapter(db);
    let failNextV9Execute = true;
    const flakyAdapter: Parameters<typeof migrateDatabase>[0] = {
      ...baseAdapter,
      async execute(statements, transaction = true) {
        if (failNextV9Execute && statements.includes('PRAGMA user_version = 9;')) {
          failNextV9Execute = false;
          const injectedFailure = statements.replace(
            'PRAGMA user_version = 9;',
            'ALTER TABLE missing_v9_table ADD COLUMN impossible INTEGER;\nPRAGMA user_version = 9;',
          );
          return baseAdapter.execute(injectedFailure, transaction);
        }
        return baseAdapter.execute(statements, transaction);
      },
    };

    await expect(migrateDatabase(flakyAdapter)).rejects.toThrow(/no such table: missing_v9_table/i);

    const rolledBackVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(rolledBackVersion).toBe(8);
    expect(readTableColumnNames(db, 'books')).not.toContain('file_id');
    expect(readTableColumnNames(db, 'books')).not.toContain('sync_progress');
    expect(listIndexNames(db, 'books')).not.toContain('books_server_file_idx');
    expect(readBook(db, 'primary:42:100')).toMatchObject({
      download_path: 'books/dune-1.epub',
      remote_file_size: 512000,
      downloaded_bytes: 512000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780441172719',
      pages_read: 120,
    });

    await migrateDatabase(flakyAdapter);

    const retriedVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(retriedVersion).toBe(V12_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V12_BOOK_COLUMNS);
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
    expect(readBook(db, 'primary:42:100')).toMatchObject({
      download_path: 'books/dune-1.epub',
      remote_file_size: 512000,
      downloaded_bytes: 512000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780441172719',
      pages_read: 120,
      sync_progress: 1,
    });
  });

  it('rolls back a partial v10 upgrade on populated v9 storage and retries cleanly', async () => {
    db = createDatabaseAtVersion(9);
    const adapter = createSqliteTestAdapter(db);
    const savedBook = readBook(db, 'primary:42:100');
    expect(savedBook).toBeDefined();
    const failingAdapter: Parameters<typeof migrateDatabase>[0] = {
      ...adapter,
      async execute(statements, transaction) {
        return adapter.execute(
          statements.replace(
            'PRAGMA user_version = 10;',
            'ALTER TABLE missing_v10_table ADD COLUMN impossible INTEGER;\nPRAGMA user_version = 10;',
          ),
          transaction,
        );
      },
    };

    await expect(migrateDatabase(failingAdapter)).rejects.toThrow(/missing_v10_table/i);
    expect(await adapter.getVersion()).toEqual({ version: 9 });
    expect(readTableColumnNames(db, 'books')).not.toContain('sort_order');
    expect(readBook(db, 'primary:42:100')).toEqual(savedBook);

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V12_BOOK_COLUMNS);
    expect(readBook(db, 'primary:42:100')).toMatchObject(savedBook!);
  });

  it.each([
    {
      label: 'mid-transaction statement #2 (CREATE TABLE server_libraries)',
      configureFailure: (state: SqliteTestConnectionState) => {
        state.failTransactionAt = 2;
      },
      expectedError: 'injected transaction failure at 2',
    },
    {
      label: 'CREATE INDEX shelves_server_kind_idx',
      configureFailure: (state: SqliteTestConnectionState) => {
        state.failStatementMatching = 'shelves_server_kind_idx';
      },
      expectedError: 'SQLITE_IOERR',
    },
    {
      label: 'PRAGMA user_version = 12',
      configureFailure: (state: SqliteTestConnectionState) => {
        state.failStatementMatching = 'PRAGMA user_version = 12';
      },
      expectedError: 'SQLITE_IOERR',
    },
  ])(
    'rolls back a failed v11 -> v12 migration atomically on $label without advancing user_version and succeeds on retry',
    async ({ configureFailure, expectedError }) => {
      db = createDatabaseAtVersion(STUDY_STORAGE_MIGRATION_VERSION, true);
      const state: SqliteTestConnectionState = {
        databasePath: ':memory:',
        database: db,
        isOpen: true,
      };
      configureFailure(state);
      const adapter = createSqliteTestAdapter(state);

      await expect(migrateDatabase(adapter)).rejects.toThrow(expectedError);

      const rolledBackVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(rolledBackVersion).toBe(STUDY_STORAGE_MIGRATION_VERSION);
      expect(readTableColumnNames(db, 'books')).not.toContain('writers_json');
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('server_libraries', 'shelves', 'shelf_items')",
          )
          .all(),
      ).toEqual([]);
      expect(db.prepare("SELECT title FROM books WHERE id='primary:42:100'").get()).toEqual({
        title: 'Dune',
      });
      expect(db.prepare('SELECT id FROM annotations').all()).toEqual([{ id: 'ann-1' }]);
      expect(db.prepare('SELECT id FROM bookmarks').all()).toEqual([{ id: 'bm-1' }]);
      expect(db.prepare('SELECT id FROM reading_history').all()).toEqual([{ id: 'hist-1' }]);

      await migrateDatabase(adapter);
      const committedVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(committedVersion).toBe(V12_MIGRATION_VERSION);
      expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V12_BOOK_COLUMNS);
      expect(db.prepare('SELECT id FROM annotations').all()).toEqual([{ id: 'ann-1' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('commits v9..v11 and rolls back only v12 when a multi-step v8 -> v12 upgrade fails in v12, then completes v11 -> v12 on retry', async () => {
    db = createDatabaseAtVersion(V8_MIGRATION_VERSION, true);
    const state: SqliteTestConnectionState = {
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      failStatementMatching: 'CREATE TABLE IF NOT EXISTS shelves',
    };
    const adapter = createSqliteTestAdapter(state);

    await expect(migrateDatabase(adapter)).rejects.toThrow('SQLITE_IOERR');

    const versionAfterRollback = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(versionAfterRollback).toBe(STUDY_STORAGE_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).not.toContain('writers_json');
    expect(readTableColumnNames(db, 'books')).toContain('file_id');
    expect(readTableColumnNames(db, 'books')).toContain('sort_order');
    expect(readTableColumnNames(db, 'annotations')).toEqual(EXPECTED_ANNOTATIONS_COLUMNS);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('server_libraries', 'shelves', 'shelf_items')",
        )
        .all(),
    ).toEqual([]);

    await migrateDatabase(adapter);
    expect((await adapter.getVersion()).version).toBe(V12_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V12_BOOK_COLUMNS);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it.each([
    {
      name: 'v7 with pre-existing remote_file_size',
      startVersion: 7,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE books ADD COLUMN remote_file_size INTEGER;');
        target.prepare("UPDATE books SET remote_file_size=512000 WHERE id='primary:42:100'").run();
      },
    },
    {
      name: 'v7 with all v8 columns already present',
      startVersion: 7,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
          ALTER TABLE books ADD COLUMN chapter_key TEXT;
        `);
        target
          .prepare(
            `UPDATE books
              SET remote_file_size=512000, downloaded_bytes=512000, downloaded_pages=200,
                  chapter_key='isbn:9780441172719'
              WHERE id='primary:42:100'`,
          )
          .run();
      },
    },
    {
      name: 'v8 with pre-existing file_id and writers_json',
      startVersion: 8,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN file_id INTEGER;
          ALTER TABLE books ADD COLUMN writers_json TEXT;
        `);
        target
          .prepare(
            `UPDATE books SET file_id=2114, writers_json='["Frank Herbert"]' WHERE id='primary:42:100'`,
          )
          .run();
      },
    },
    {
      name: 'v9 with pre-existing sort_order and writers_json',
      startVersion: 9,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN sort_order REAL;
          ALTER TABLE books ADD COLUMN writers_json TEXT;
        `);
        target
          .prepare(
            `UPDATE books SET sort_order=1.5, writers_json='["Frank Herbert"]' WHERE id='primary:42:100'`,
          )
          .run();
      },
    },
    {
      name: 'v10 with pre-existing study tables and writers_json',
      startVersion: 10,
      setup: (target: DatabaseSync) => {
        const v11 = migrations.find((m) => m.version === STUDY_STORAGE_MIGRATION_VERSION)!;
        target.exec(v11.statements);
        target.exec('ALTER TABLE books ADD COLUMN writers_json TEXT;');
        target
          .prepare(`UPDATE books SET writers_json='["Frank Herbert"]' WHERE id='primary:42:100'`)
          .run();
      },
    },
    {
      name: 'v11 with pre-existing writers_json and shelf tables',
      startVersion: 11,
      setup: (target: DatabaseSync) => {
        const v12 = migrations.find((m) => m.version === V12_MIGRATION_VERSION)!;
        target.exec(v12.statements);
        target
          .prepare(`UPDATE books SET writers_json='["Frank Herbert"]' WHERE id='primary:42:100'`)
          .run();
        target
          .prepare(
            `INSERT INTO server_libraries (server_id, library_id, name, library_type)
             VALUES ('primary', 1, 'Pre-existing Library', 2)`,
          )
          .run();
      },
    },
    {
      name: 'out-of-order legacy v8 shelves database missing #330 v8 columns',
      startVersion: 7,
      expectedRemoteFileSize: null,
      setup: (target: DatabaseSync) => {
        const v12 = migrations.find((m) => m.version === V12_MIGRATION_VERSION)!;
        target.exec(v12.statements);
        target.exec('PRAGMA user_version = 8;');
        target
          .prepare(`UPDATE books SET writers_json='["Frank Herbert"]' WHERE id='primary:42:100'`)
          .run();
        target
          .prepare(
            `INSERT INTO server_libraries (server_id, library_id, name, library_type)
             VALUES ('primary', 1, 'Legacy v8 Shelf Library', 2)`,
          )
          .run();
      },
    },
    {
      name: 'out-of-order legacy v9 shelves database missing #328 v9 columns',
      startVersion: 8,
      setup: (target: DatabaseSync) => {
        const v12 = migrations.find((m) => m.version === V12_MIGRATION_VERSION)!;
        target.exec(v12.statements);
        target.exec('PRAGMA user_version = 9;');
        target
          .prepare(`UPDATE books SET writers_json='["Frank Herbert"]' WHERE id='primary:42:100'`)
          .run();
        target
          .prepare(
            `INSERT INTO server_libraries (server_id, library_id, name, library_type)
             VALUES ('primary', 1, 'Saved Shelf Library', 2)`,
          )
          .run();
      },
    },
  ])(
    'checks PRAGMA table_info idempotently when upgrading $name',
    async ({
      startVersion,
      expectedRemoteFileSize = 512000,
      setup,
    }: {
      startVersion: number;
      expectedRemoteFileSize?: number | null;
      setup: (target: DatabaseSync) => void;
    }) => {
      db = createDatabaseAtVersion(startVersion);
      setup(db);
      const adapter = createSqliteTestAdapter(db);

      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V12_MIGRATION_VERSION);
      for (const expectedCol of EXPECTED_V12_BOOK_COLUMNS) {
        expect(readTableColumnNames(db, 'books')).toContain(expectedCol);
      }
      expect(readTableColumnNames(db, 'books')).toHaveLength(EXPECTED_V12_BOOK_COLUMNS.length);
      expect(
        db.prepare("SELECT remote_file_size FROM books WHERE id='primary:42:100'").get(),
      ).toEqual({ remote_file_size: expectedRemoteFileSize });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );
});

describe('native v12 list/point reads, shelf foreign keys, and transactional rollback against SQLite', () => {
  let sqliteDb: DatabaseSync | null = null;
  let state: SqliteTestConnectionState | null = null;

  function openNativeMemorySqlite() {
    sqliteDb = new DatabaseSync(':memory:');
    sqliteDb.exec('PRAGMA foreign_keys = ON;');
    state = {
      databasePath: ':memory:',
      database: sqliteDb,
      isOpen: true,
    };
    const base = createSqliteTestAdapter(state);
    nativeHarness.adapter = {
      ...base,
      async open() {
        await base.open();
        sqliteDb?.exec('PRAGMA foreign_keys = ON;');
      },
    };
    nativeHarness.enabled = true;
    return { db: sqliteDb, state };
  }

  afterEach(async () => {
    if (nativeHarness.enabled) {
      await resetLocalDatabase().catch(() => undefined);
    }
    nativeHarness.enabled = false;
    nativeHarness.adapter = null;
    if (state?.isOpen) {
      sqliteDb?.close();
    }
    sqliteDb = null;
    state = null;
  });

  it('round-trips writers_json across getBooks and getBookById list and point reads (with and without descriptions)', async () => {
    const { db } = openNativeMemorySqlite();
    await saveServer(testServer);

    const coAuthored = createTestBook({
      id: 'server:10:101',
      seriesId: 10,
      chapterId: 101,
      title: 'Leviathan Wakes',
      author: 'Daniel Abraham, Ty Franck',
      writers: ['Daniel Abraham', 'Ty Franck'],
      descriptionHtml: '<p>Expanse book 1</p>',
    });
    const singleAuthor = createTestBook({
      id: 'server:11:102',
      seriesId: 11,
      chapterId: 102,
      title: 'Kindred',
      author: 'Octavia E. Butler',
      writers: ['Octavia E. Butler'],
      descriptionHtml: '<p>Time travel</p>',
    });
    const noWriters = createTestBook({
      id: 'server:12:103',
      seriesId: 12,
      chapterId: 103,
      title: 'Anonymous Pamphlet',
      author: null,
      descriptionHtml: '<p>Anonymous</p>',
    });

    await reconcileBooks(testServer.id, [coAuthored, singleAuthor, noWriters]);

    const listedFull = await getBooks(testServer.id, { includeDescription: true });
    const listedCompact = await getBooks(testServer.id, { includeDescription: false });
    expect(listedFull.find((b) => b.id === coAuthored.id)).toMatchObject({
      title: 'Leviathan Wakes',
      author: 'Daniel Abraham, Ty Franck',
      writers: ['Daniel Abraham', 'Ty Franck'],
      descriptionHtml: '<p>Expanse book 1</p>',
    });
    expect(listedCompact.find((b) => b.id === coAuthored.id)).toMatchObject({
      title: 'Leviathan Wakes',
      writers: ['Daniel Abraham', 'Ty Franck'],
      descriptionHtml: null,
    });
    expect(listedCompact.find((b) => b.id === noWriters.id)?.writers).toBeUndefined();

    await expect(getBookById(coAuthored.id, { includeDescription: true })).resolves.toMatchObject({
      id: coAuthored.id,
      writers: ['Daniel Abraham', 'Ty Franck'],
      descriptionHtml: '<p>Expanse book 1</p>',
    });
    await expect(getBookById(coAuthored.id, { includeDescription: false })).resolves.toMatchObject({
      id: coAuthored.id,
      writers: ['Daniel Abraham', 'Ty Franck'],
      descriptionHtml: null,
    });
    await expect(
      getBookById(singleAuthor.id, { includeDescription: false }),
    ).resolves.toMatchObject({
      id: singleAuthor.id,
      writers: ['Octavia E. Butler'],
    });
    await expect(getBookById(noWriters.id, { includeDescription: false })).resolves.toSatisfy(
      (record: BookRecord | null) => record !== null && record.writers === undefined,
    );
    await expect(getBookById('server:missing:999')).resolves.toBeNull();

    // Corrupt writers_json in SQLite degrades gracefully to undefined without breaking point/list reads.
    db.prepare('UPDATE books SET writers_json=? WHERE id=?').run('{broken', singleAuthor.id);
    await expect(getBookById(singleAuthor.id)).resolves.toSatisfy(
      (record: BookRecord | null) =>
        record !== null && record.author === 'Octavia E. Butler' && record.writers === undefined,
    );
  });

  it('enforces shelf foreign keys, isolates multi-server cascades, and rolls back failed shelf writes before succeeding on retry', async () => {
    const { db, state: connState } = openNativeMemorySqlite();
    await saveServer(testServer);
    await saveServer({
      id: 'secondary',
      displayName: 'Secondary Kavita',
      baseUrl: 'https://secondary.example.com',
      credentialRef: 'cred-secondary',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });

    await saveServerLibraries(testServer.id, [
      { id: 1, name: 'Fiction', type: 2 },
      { id: 2, name: 'Non-Fiction', type: 2 },
    ]);
    await saveWantToReadShelf(testServer.id, [10, 20]);
    await saveReadingListShelves(testServer.id, [
      {
        id: 7,
        title: 'Hugo Winners',
        promoted: true,
        items: [
          { order: 0, seriesId: 10, chapterId: 101 },
          { order: 1, seriesId: 20, chapterId: 201 },
        ],
      },
    ]);
    await saveCollectionShelves(testServer.id, [
      { id: 3, title: 'Space Opera', promoted: false, seriesIds: [10] },
    ]);

    await saveServerLibraries('secondary', [{ id: 9, name: 'Reference', type: 2 }]);
    await saveCollectionShelves('secondary', [
      { id: 4, title: 'Manuals', promoted: false, seriesIds: [99] },
    ]);

    // Foreign key constraints reject orphan server_libraries, shelves, and shelf_items.
    await expect(
      saveServerLibraries('nonexistent-server', [{ id: 1, name: 'Orphan', type: 2 }]),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
    expect(() =>
      db
        .prepare(
          `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
           VALUES ('orphan:collection:1', 'nonexistent-server', 'collection', 1, 'Orphan', 0, 0, '2026-09-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/i);
    expect(() =>
      db
        .prepare(
          `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
           VALUES ('missing-shelf', 0, 10, 101)`,
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/i);

    // Mid-transaction failure rolls back the preceding DELETE so existing reading lists & libraries survive.
    connState.failStatementMatching = 'INSERT INTO shelf_items';
    await expect(
      saveReadingListShelves(testServer.id, [
        {
          id: 8,
          title: 'Replacement List',
          promoted: false,
          items: [{ order: 0, seriesId: 30, chapterId: 301 }],
        },
      ]),
    ).rejects.toThrow('SQLITE_IOERR');

    connState.failStatementMatching = 'INSERT INTO server_libraries';
    await expect(
      saveServerLibraries(testServer.id, [{ id: 5, name: 'Broken Update', type: 2 }]),
    ).rejects.toThrow('SQLITE_IOERR');

    const preserved = await getServerShelves(testServer.id);
    expect(preserved.libraries.map((lib) => lib.name)).toEqual(['Fiction', 'Non-Fiction']);
    expect(preserved.readingLists).toEqual([
      {
        id: 7,
        title: 'Hugo Winners',
        promoted: true,
        items: [
          { order: 0, seriesId: 10, chapterId: 101 },
          { order: 1, seriesId: 20, chapterId: 201 },
        ],
      },
    ]);
    expect(preserved.wantToReadSeriesIds).toEqual([10, 20]);
    expect(preserved.collections.map((c) => c.title)).toEqual(['Space Opera']);

    // Retry succeeds cleanly and replaces only reading-list shelves while keeping other kinds intact.
    await saveReadingListShelves(testServer.id, [
      {
        id: 8,
        title: 'Replacement List',
        promoted: false,
        items: [{ order: 0, seriesId: 30, chapterId: 301 }],
      },
    ]);
    const retried = await getServerShelves(testServer.id);
    expect(retried.readingLists).toEqual([
      {
        id: 8,
        title: 'Replacement List',
        promoted: false,
        items: [{ order: 0, seriesId: 30, chapterId: 301 }],
      },
    ]);
    expect(retried.collections.map((c) => c.title)).toEqual(['Space Opera']);

    // Removing primary server cascades to its libraries, shelves, and shelf_items without touching secondary.
    await removeServer(testServer.id);
    await expect(getServerShelves(testServer.id)).resolves.toEqual({
      libraries: [],
      wantToReadSynced: false,
      wantToReadSeriesIds: [],
      readingLists: [],
      collections: [],
    });
    const secondarySnapshot = await getServerShelves('secondary');
    expect(secondarySnapshot.libraries.map((lib) => lib.name)).toEqual(['Reference']);
    expect(secondarySnapshot.collections.map((c) => c.title)).toEqual(['Manuals']);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back an on-disk WAL openDatabase() v11 -> v12 upgrade failure and completes cleanly on retry', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'turnleaf-v12-wal-'));
    const databasePath = join(tempDir, 'turnleafSQLite.db');
    try {
      const seedDb = new DatabaseSync(databasePath);
      seedDb.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations) {
        if (migration.version > STUDY_STORAGE_MIGRATION_VERSION) break;
        seedDb.exec(migration.statements);
        seedDb.exec(`PRAGMA user_version = ${migration.version};`);
      }
      const ts = '2026-09-01T00:00:00.000Z';
      seedDb
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          testServer.id,
          testServer.displayName,
          testServer.baseUrl,
          testServer.credentialRef,
          testServer.kavitaVersion,
          ts,
        );
      seedDb
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status,
             file_size, pages, pages_read, created_at, last_read_at, remote_available,
             remote_file_size, downloaded_bytes, downloaded_pages, chapter_key,
             file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
             sort_order, min_number, volume_number)
            VALUES ('server:42:100', ?, 1, 42, 10, 100, 'Dune', 'Frank Herbert', 'Dune Chronicles',
             '<p>Arrakis</p>', 'epub', ?, 'books/dune.epub', 'available', 512000, 200, 80, ?, ?, 1,
             512000, 512000, 200, 'isbn:9780441172719', 2114, 'Dune.epub', 0, 0, 1, 1, 1, 1)`,
        )
        .run(testServer.id, ts, ts, ts);
      seedDb
        .prepare(
          `INSERT INTO annotations
            (id, book_id, remote_id, cfi, xpath, page_number, slot_index, contains_spoiler,
             excerpt, note, created_at, updated_at, sync_state, sync_revision)
            VALUES ('ann-disk-1', 'server:42:100', 77, 'epubcfi(/6/6!/4/2)', '/body/p[2]',
             12, 1, 0, 'Fear is the mind-killer.', 'Litany', ?, ?, 'synced', 1)`,
        )
        .run(ts, ts);
      seedDb
        .prepare(
          `INSERT INTO bookmarks
            (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
             saved_at, updated_at, sync_state, sync_revision)
            VALUES ('bm-disk-1', 'server:42:100', 88, 'epubcfi(/6/6!/4/2)', '/body/p[2]',
             'ch1.xhtml', 0.4, 80, 'Gom Jabbar', ?, ?, 'pending_create', 1)`,
        )
        .run(ts, ts);
      seedDb
        .prepare(
          `INSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at)
            VALUES ('server:42:100', 'hist-disk-1', 'epubcfi(/6/6!/4/2)', 'ch1.xhtml', 0.4, '40%', ?)`,
        )
        .run(ts);
      seedDb
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
            VALUES ('server:42:100', 'epubcfi(/6/6!/4/2)', '/body/p[2]', 0.4, ?, 1, 2)`,
        )
        .run(ts);
      seedDb
        .prepare(
          `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at, revision)
            VALUES ('server:42:100', '{"libraryId":1,"seriesId":42,"volumeId":10,"chapterId":100,"pageNum":80}', ?, ?, 2)`,
        )
        .run(ts, ts);
      seedDb.close();

      state = {
        databasePath,
        database: null,
        isOpen: false,
      };
      const base = createSqliteTestAdapter(state);
      nativeHarness.adapter = {
        ...base,
        async open() {
          await base.open();
          state?.database?.exec('PRAGMA foreign_keys = ON;');
        },
      };
      nativeHarness.enabled = true;

      for (const failPattern of [
        'ALTER TABLE books ADD COLUMN writers_json',
        'CREATE TABLE IF NOT EXISTS server_libraries',
        'CREATE TABLE IF NOT EXISTS shelves',
        'CREATE TABLE IF NOT EXISTS shelf_items',
        'CREATE INDEX IF NOT EXISTS shelves_server_kind_idx',
        'PRAGMA user_version = 12',
      ]) {
        state.failStatementMatching = failPattern;
        await expect(openDatabase()).rejects.toThrow('SQLITE_IOERR');
        await base.close();

        const inspectRolledBack = new DatabaseSync(databasePath);
        expect(
          (inspectRolledBack.prepare('PRAGMA user_version').get() as { user_version: number })
            .user_version,
        ).toBe(STUDY_STORAGE_MIGRATION_VERSION);
        expect(
          (
            inspectRolledBack.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
          ).map((col) => col.name),
        ).not.toContain('writers_json');
        expect(
          inspectRolledBack
            .prepare(
              "SELECT name FROM sqlite_master WHERE name IN ('server_libraries', 'shelves', 'shelf_items', 'shelves_server_kind_idx')",
            )
            .all(),
        ).toEqual([]);
        expect(inspectRolledBack.prepare('SELECT id FROM annotations').all()).toEqual([
          { id: 'ann-disk-1' },
        ]);
        expect(inspectRolledBack.prepare('SELECT id FROM bookmarks').all()).toEqual([
          { id: 'bm-disk-1' },
        ]);
        expect(inspectRolledBack.prepare('SELECT id FROM reading_history').all()).toEqual([
          { id: 'hist-disk-1' },
        ]);
        expect(inspectRolledBack.prepare('SELECT revision FROM sync_queue').all()).toEqual([
          { revision: 2 },
        ]);
        expect(inspectRolledBack.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        inspectRolledBack.close();
      }

      await openDatabase();
      sqliteDb = state.database;
      expect(sqliteDb).not.toBeNull();
      expect(
        (sqliteDb!.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      ).toBe(V12_MIGRATION_VERSION);
      expect(
        String(
          (sqliteDb!.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode,
        ).toLowerCase(),
      ).toBe('wal');
      expect(sqliteDb!.prepare('SELECT id FROM annotations').all()).toEqual([{ id: 'ann-disk-1' }]);
      expect(sqliteDb!.prepare('SELECT id FROM bookmarks').all()).toEqual([{ id: 'bm-disk-1' }]);
      expect(sqliteDb!.prepare('SELECT id FROM reading_history').all()).toEqual([
        { id: 'hist-disk-1' },
      ]);
      expect(sqliteDb!.prepare('SELECT revision FROM sync_queue').all()).toEqual([{ revision: 2 }]);

      await saveServerLibraries(testServer.id, [{ id: 1, name: 'Sci-Fi', type: 2 }]);
      await saveWantToReadShelf(testServer.id, [42]);
      await expect(getBookById('server:42:100')).resolves.toMatchObject({
        id: 'server:42:100',
        title: 'Dune',
        author: 'Frank Herbert',
      });
      await expect(getServerShelves(testServer.id)).resolves.toMatchObject({
        libraries: [{ id: 1, name: 'Sci-Fi', type: 2 }],
        wantToReadSynced: true,
        wantToReadSeriesIds: [42],
      });
      expect(sqliteDb!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      if (state?.isOpen) {
        state.database?.close();
        state.database = null;
        state.isOpen = false;
      }
      sqliteDb = null;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
