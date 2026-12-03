// @vitest-environment node

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  migrateDatabase,
  reconcileBooksInTransaction,
  replaceBooksInTransaction,
  type BookRecord,
} from './database';
import {
  createMemorySqliteDatabase,
  createSqliteTestAdapter,
} from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';
import {
  BOOKS_SERVER_FILE_INDEX_NAME,
  migrations,
  SHELVES_MIGRATION_VERSION,
  STUDY_STORAGE_MIGRATION_VERSION,
  V8_BOOK_COLUMNS,
  V8_MIGRATION_VERSION,
  V9_BOOK_COLUMNS,
  V9_MIGRATION_VERSION,
  V10_BOOK_COLUMNS,
  V10_MIGRATION_VERSION,
  V11_MIGRATION_VERSION,
  V12_BOOK_COLUMNS,
  V12_MIGRATION_VERSION,
  V13_MIGRATION_VERSION,
  V13_SYNC_QUEUE_COLUMNS,
  V14_BOOK_COLUMNS,
  V14_MIGRATION_VERSION,
  V15_MIGRATION_VERSION,
  V15_READING_STATE_COLUMNS,
} from './schema';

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
      pages_read: 10,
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
      pageNum: 10,
      bookScrollId: null,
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

    expect((await adapter.getVersion()).version).toBe(V15_MIGRATION_VERSION);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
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

    expect(migrations.at(-1)?.version).toBe(V15_MIGRATION_VERSION);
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

describe('idempotent v15 schema upgrades across earlier versions', () => {
  let db: DatabaseSync;

  afterEach(() => db.close());

  const EXPECTED_FINAL_BOOK_COLUMNS = [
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
    'has_cover_image',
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
    'local_synced_at',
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
    'last_error_key',
    'last_error_params',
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

  function readIndexNames(target: DatabaseSync, table: string): string[] {
    return (
      target.prepare(`PRAGMA index_list('${table}')`).all() as Array<{
        name: string;
        origin: string;
      }>
    )
      .filter((idx) => idx.origin === 'c')
      .map((idx) => idx.name)
      .sort();
  }

  function assertExactV15Schema(target: DatabaseSync): void {
    expect(STUDY_STORAGE_MIGRATION_VERSION).toBe(V11_MIGRATION_VERSION);
    expect(SHELVES_MIGRATION_VERSION).toBe(V12_MIGRATION_VERSION);
    expect(migrations.map((migration) => migration.version)).toEqual([
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      V8_MIGRATION_VERSION,
      V9_MIGRATION_VERSION,
      V10_MIGRATION_VERSION,
      V11_MIGRATION_VERSION,
      V12_MIGRATION_VERSION,
      V13_MIGRATION_VERSION,
      V14_MIGRATION_VERSION,
      V15_MIGRATION_VERSION,
    ]);
    expect(migrations.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    const booksColumns = readTableColumnNames(target, 'books');
    expect(booksColumns).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(new Set(booksColumns).size).toBe(EXPECTED_FINAL_BOOK_COLUMNS.length);
    for (const col of [
      ...V8_BOOK_COLUMNS,
      ...V9_BOOK_COLUMNS,
      ...V10_BOOK_COLUMNS,
      ...V12_BOOK_COLUMNS,
      ...V14_BOOK_COLUMNS,
    ]) {
      expect(booksColumns).toContain(col.name);
    }

    const readingStateColumns = readTableColumnNames(target, 'reading_state');
    expect(readingStateColumns).toEqual(EXPECTED_READING_STATE_COLUMNS);
    for (const col of V15_READING_STATE_COLUMNS) {
      expect(readingStateColumns).toContain(col.name);
    }

    const syncQueueColumns = readTableColumnNames(target, 'sync_queue');
    expect(syncQueueColumns).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
    for (const col of V13_SYNC_QUEUE_COLUMNS) {
      expect(syncQueueColumns).toContain(col.name);
    }

    expect(readTableColumnNames(target, 'preferences')).toEqual(['key', 'value', 'updated_at']);
    expect(readTableColumnNames(target, 'annotations')).toEqual(EXPECTED_ANNOTATIONS_COLUMNS);
    expect(readTableColumnNames(target, 'bookmarks')).toEqual(EXPECTED_BOOKMARKS_COLUMNS);
    expect(readTableColumnNames(target, 'reading_history')).toEqual(
      EXPECTED_READING_HISTORY_COLUMNS,
    );
    expect(readTableColumnNames(target, 'server_libraries')).toEqual([
      'server_id',
      'library_id',
      'name',
      'library_type',
    ]);
    expect(readTableColumnNames(target, 'shelves')).toEqual([
      'id',
      'server_id',
      'kind',
      'remote_id',
      'title',
      'promoted',
      'sort_order',
      'updated_at',
    ]);
    expect(readTableColumnNames(target, 'shelf_items')).toEqual([
      'shelf_id',
      'item_order',
      'series_id',
      'chapter_id',
    ]);

    expect(readIndexNames(target, 'books')).toEqual([
      BOOKS_SERVER_FILE_INDEX_NAME,
      'books_server_title_idx',
    ]);
    expect(readIndexNames(target, 'annotations')).toEqual([
      'annotations_book_created_idx',
      'annotations_sync_state_idx',
    ]);
    expect(readIndexNames(target, 'bookmarks')).toEqual([
      'bookmarks_book_saved_idx',
      'bookmarks_sync_state_idx',
    ]);
    expect(readIndexNames(target, 'reading_history')).toEqual(['reading_history_book_saved_idx']);
    expect(readIndexNames(target, 'shelves')).toEqual(['shelves_server_kind_idx']);
  }

  function createDatabaseAtVersion(version: number): DatabaseSync {
    const target = new DatabaseSync(':memory:');
    target.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations) {
      if (migration.version > version) break;
      target.exec(migration.statements);
      target.exec(`PRAGMA user_version = ${migration.version};`);
    }
    if (version >= 1) {
      const ts = '2026-08-01T00:00:00.000Z';
      const priorSyncedAt = '2026-07-31T18:00:00.000Z';
      const skewedServerAt = '2026-07-31T18:05:00.000Z';
      const retainedSyncedAt = '2026-08-01T09:00:00.000Z';
      const retainedSkewedServerAt = '2026-08-01T09:05:00.000Z';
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
            VALUES
              ('primary:42:100', 'primary', 1, 42, 10, 100, 'Dune', 'Frank Herbert',
               'Dune Chronicles', '<p>Arrakis</p>', 'epub', ?, 'books/dune-1.epub', 'available', 512000),
              ('primary:77:200', 'primary', 1, 77, 20, 200, 'The Left Hand of Darkness', 'Ursula K. Le Guin',
               'Hainish Cycle', '<p>Gethen</p>', 'epub', ?, 'books/gethen.epub', 'available', 384000),
              ('primary:88:300', 'primary', 1, 88, 30, 300, 'Hyperion', 'Dan Simmons',
               'Hyperion Cantos', '<p>Shrike</p>', 'epub', ?, 'books/hyperion.epub', 'available', 448000)`,
        )
        .run(ts, ts, ts);
      if (version >= 2) {
        target
          .prepare(
            'UPDATE books SET pages=200, pages_read=120, created_at=?, last_read_at=? WHERE id=?',
          )
          .run(ts, ts, 'primary:42:100');
        target
          .prepare(
            'UPDATE books SET pages=300, pages_read=150, created_at=?, last_read_at=? WHERE id=?',
          )
          .run(ts, retainedSkewedServerAt, 'primary:77:200');
        target
          .prepare(
            'UPDATE books SET pages=400, pages_read=80, created_at=?, last_read_at=? WHERE id=?',
          )
          .run(ts, ts, 'primary:88:300');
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
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at,
             server_page_num, server_xpath, server_updated_at, pending_sync)
            VALUES
              ('primary:42:100', 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.6, ?, ?, 90, '/body/p[2]', ?, 1),
              ('primary:77:200', 'epubcfi(/6/8!/4/2)', '/body/p[8]', 0.5, ?, ?, 150, '/body/p[8]', ?, 0),
              ('primary:88:300', 'epubcfi(/6/2!/4/2)', '/body/p[1]', 0.2, ?, NULL, NULL, NULL, NULL, 1)`,
        )
        .run(
          ts,
          priorSyncedAt,
          skewedServerAt,
          retainedSyncedAt,
          retainedSyncedAt,
          retainedSkewedServerAt,
          ts,
        );
      target
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, attempt_count, last_attempt_at, last_error, created_at, updated_at)
            VALUES (?, ?, 1, ?, 'HTTP 502', ?, ?)`,
        )
        .run(
          'primary:42:100',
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
          ts,
        );
      if (version >= 6) {
        target.prepare('UPDATE sync_queue SET revision=3 WHERE book_id=?').run('primary:42:100');
      }
      if (version >= 7) {
        target
          .prepare('UPDATE reading_state SET sync_revision=3 WHERE book_id=?')
          .run('primary:42:100');
        target
          .prepare('UPDATE reading_state SET sync_revision=2 WHERE book_id=?')
          .run('primary:77:200');
      }
      if (version >= 8) {
        target
          .prepare(
            `UPDATE books
              SET remote_file_size=512000, downloaded_bytes=512000, downloaded_pages=200,
                  chapter_key='isbn:9780441172719'
              WHERE id='primary:42:100'`,
          )
          .run();
        target
          .prepare(
            `UPDATE books
              SET remote_file_size=384000, downloaded_bytes=384000, downloaded_pages=300,
                  chapter_key='isbn:9780441478125'
              WHERE id='primary:77:200'`,
          )
          .run();
      }
      if (version >= 9) {
        target
          .prepare(
            `UPDATE books
              SET file_id=770, file_name='gethen-part-2.epub', chapter_epub_index=1,
                  multi_file_chapter=1, sync_progress=0
              WHERE id='primary:77:200'`,
          )
          .run();
      }
      if (version >= 10) {
        target
          .prepare(
            `UPDATE books
              SET sort_order=4.5, min_number=4, volume_number=1
              WHERE id='primary:77:200'`,
          )
          .run();
      }
      if (version >= 11) {
        target
          .prepare(
            `INSERT INTO annotations
              (id, book_id, remote_id, cfi, xpath, page_number, excerpt, note, created_at, updated_at)
              VALUES ('ann-gethen', 'primary:77:200', 501, 'epubcfi(/6/8!/4/2)', '/body/p[8]',
                      150, 'Light is the left hand of darkness', 'Key quote', ?, ?)`,
          )
          .run(ts, ts);
        target
          .prepare(
            `INSERT INTO bookmarks
              (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label, excerpt, saved_at, updated_at)
              VALUES ('bm-gethen', 'primary:77:200', 601, 'epubcfi(/6/8!/4/2)', '/body/p[8]',
                      'ch8.xhtml', 0.5, 150, 'Chapter 8', 'Estraven', ?, ?)`,
          )
          .run(ts, ts);
        target
          .prepare(
            `INSERT INTO reading_history
              (book_id, id, cfi, href, percentage, label, saved_at)
              VALUES ('primary:77:200', 'hist-1', 'epubcfi(/6/6!/4/2)', 'ch6.xhtml', 0.35, 'Chapter 6', ?)`,
          )
          .run(ts);
      }
      if (version >= 12) {
        target
          .prepare('UPDATE books SET writers_json=? WHERE id=?')
          .run('["Ursula K. Le Guin"]', 'primary:77:200');
        target
          .prepare(
            `INSERT INTO server_libraries (server_id, library_id, name, library_type)
              VALUES ('primary', 1, 'Sci-Fi Classics', 2)`,
          )
          .run();
        target
          .prepare(
            `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
              VALUES ('primary:collection:9', 'primary', 'collection', 9, 'Hugo Winners', 1, 0, ?)`,
          )
          .run(ts);
        target
          .prepare(
            `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
              VALUES ('primary:collection:9', 0, 77, 200)`,
          )
          .run();
      }
      if (version >= 13) {
        target
          .prepare(
            `UPDATE sync_queue
              SET last_error_key='sync.error.serverStatus', last_error_params='{"status":502}'
              WHERE book_id='primary:42:100'`,
          )
          .run();
      }
      if (version >= 14) {
        target.prepare("UPDATE books SET has_cover_image=1 WHERE id='primary:42:100'").run();
        target.prepare("UPDATE books SET has_cover_image=0 WHERE id='primary:77:200'").run();
      }
      if (version >= 15) {
        target
          .prepare("UPDATE reading_state SET local_synced_at=? WHERE book_id='primary:42:100'")
          .run(priorSyncedAt);
        target
          .prepare("UPDATE reading_state SET local_synced_at=? WHERE book_id='primary:77:200'")
          .run(retainedSyncedAt);
      }
    }
    return target;
  }

  it('upgrades populated v9 books idempotently and repairs the #328 file index', async () => {
    db = createDatabaseAtVersion(9);
    db.exec(`
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      UPDATE books SET sort_order = 4.5, min_number = 4 WHERE id = 'primary:42:100';
      DROP INDEX books_server_file_idx;
    `);
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V15_MIGRATION_VERSION });
    assertExactV15Schema(db);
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
    expect(readIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V15_MIGRATION_VERSION });
    assertExactV15Schema(db);
    expect(
      readIndexNames(db, 'books').filter((name) => name === 'books_server_file_idx'),
    ).toHaveLength(1);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])(
    'upgrades a database from v%i to v15, preserves predecessor rows and synced_local_updated_at backfill, and produces the exact final schema',
    async (startVersion) => {
      db = createDatabaseAtVersion(startVersion);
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
      // Re-running migrateDatabase at v15 must be a zero-query no-op.
      const queriesBeforeNoop = queriedStatements.length;
      await migrateDatabase(adapter);
      expect(queriedStatements.length).toBe(queriesBeforeNoop);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V15_MIGRATION_VERSION);
      if (startVersion < V14_MIGRATION_VERSION) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      } else {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          false,
        );
      }
      if (startVersion < V13_MIGRATION_VERSION) {
        expect(
          queriedStatements.some((sql) => sql.includes("PRAGMA table_info('sync_queue')")),
        ).toBe(true);
      } else {
        expect(
          queriedStatements.some((sql) => sql.includes("PRAGMA table_info('sync_queue')")),
        ).toBe(false);
      }
      if (startVersion < V15_MIGRATION_VERSION) {
        expect(
          queriedStatements.some((sql) => sql.includes("PRAGMA table_info('reading_state')")),
        ).toBe(true);
      } else {
        expect(queriedStatements).toEqual([]);
      }

      assertExactV15Schema(db);

      if (startVersion >= 1) {
        const backfilledRows = db
          .prepare(
            `SELECT book_id, synced_local_updated_at, server_updated_at, local_synced_at
              FROM reading_state ORDER BY book_id`,
          )
          .all();
        expect(backfilledRows).toEqual([
          {
            book_id: 'primary:42:100',
            synced_local_updated_at: '2026-07-31T18:00:00.000Z',
            server_updated_at: '2026-07-31T18:05:00.000Z',
            local_synced_at: '2026-07-31T18:00:00.000Z',
          },
          {
            book_id: 'primary:77:200',
            synced_local_updated_at: '2026-08-01T09:00:00.000Z',
            server_updated_at: '2026-08-01T09:05:00.000Z',
            local_synced_at: '2026-08-01T09:00:00.000Z',
          },
          {
            book_id: 'primary:88:300',
            synced_local_updated_at: null,
            server_updated_at: null,
            local_synced_at: null,
          },
        ]);

        if (startVersion >= 9) {
          expect(
            db
              .prepare(
                `SELECT file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress
                  FROM books WHERE id='primary:77:200'`,
              )
              .get(),
          ).toEqual({
            file_id: 770,
            file_name: 'gethen-part-2.epub',
            chapter_epub_index: 1,
            multi_file_chapter: 1,
            sync_progress: 0,
          });
        }
        if (startVersion >= 10) {
          expect(
            db
              .prepare(
                "SELECT sort_order, min_number, volume_number FROM books WHERE id='primary:77:200'",
              )
              .get(),
          ).toEqual({
            sort_order: 4.5,
            min_number: 4,
            volume_number: 1,
          });
        }
        if (startVersion >= 11) {
          expect(db.prepare('SELECT id, book_id FROM annotations').all()).toEqual([
            { id: 'ann-gethen', book_id: 'primary:77:200' },
          ]);
          expect(db.prepare('SELECT id, book_id FROM bookmarks').all()).toEqual([
            { id: 'bm-gethen', book_id: 'primary:77:200' },
          ]);
          expect(db.prepare('SELECT id, book_id FROM reading_history').all()).toEqual([
            { id: 'hist-1', book_id: 'primary:77:200' },
          ]);
        }
        if (startVersion >= 12) {
          expect(
            db.prepare("SELECT writers_json FROM books WHERE id='primary:77:200'").get(),
          ).toEqual({ writers_json: '["Ursula K. Le Guin"]' });
          expect(
            db.prepare('SELECT server_id, library_id, name FROM server_libraries').all(),
          ).toEqual([{ server_id: 'primary', library_id: 1, name: 'Sci-Fi Classics' }]);
          expect(db.prepare('SELECT id, title FROM shelves').all()).toEqual([
            { id: 'primary:collection:9', title: 'Hugo Winners' },
          ]);
          expect(
            db.prepare('SELECT shelf_id, series_id, chapter_id FROM shelf_items').all(),
          ).toEqual([{ shelf_id: 'primary:collection:9', series_id: 77, chapter_id: 200 }]);
        }
        if (startVersion >= 13) {
          expect(
            db
              .prepare(
                "SELECT last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
              )
              .get(),
          ).toEqual({
            last_error_key: 'sync.error.serverStatus',
            last_error_params: '{"status":502}',
          });
        }
        if (startVersion >= 14) {
          expect(
            db
              .prepare(
                "SELECT id, has_cover_image FROM books WHERE id IN ('primary:42:100', 'primary:77:200') ORDER BY id",
              )
              .all(),
          ).toEqual([
            { id: 'primary:42:100', has_cover_image: 1 },
            { id: 'primary:77:200', has_cover_image: 0 },
          ]);
        }
        const remapped = await reconcileBooksInTransaction(
          adapter,
          'primary',
          [
            {
              id: 'primary:42:101',
              serverId: 'primary',
              libraryId: 1,
              seriesId: 42,
              volumeId: 10,
              chapterId: 101,
              title: 'Dune',
              author: 'Frank Herbert',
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
          ],
          '2026-08-02T00:00:00.000Z',
        );
        expect(remapped).toEqual(new Map([['primary:42:100', 'primary:42:101']]));
        expect(
          db
            .prepare(
              "SELECT book_id, local_synced_at FROM reading_state WHERE book_id='primary:42:101'",
            )
            .get(),
        ).toEqual({
          book_id: 'primary:42:101',
          local_synced_at: '2026-07-31T18:00:00.000Z',
        });
        expect(
          db
            .prepare(
              "SELECT book_id, last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:101'",
            )
            .get(),
        ).toEqual({
          book_id: 'primary:42:101',
          last_error: null,
          last_error_key: null,
          last_error_params: null,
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

  it('rolls back failed v9 migration atomically at v8 and upgrades cleanly on retry', async () => {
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
    expect(readIndexNames(db, 'books')).not.toContain('books_server_file_idx');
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
    expect(retriedVersion).toBe(V15_MIGRATION_VERSION);
    assertExactV15Schema(db);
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
    expect(await adapter.getVersion()).toEqual({ version: V15_MIGRATION_VERSION });
    assertExactV15Schema(db);
    expect(readBook(db, 'primary:42:100')).toMatchObject(savedBook!);
  });

  it.each([
    {
      name: 'v7 with pre-existing remote_file_size',
      startVersion: 7,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE books ADD COLUMN remote_file_size INTEGER;');
        target.prepare("UPDATE books SET remote_file_size=512000 WHERE id='primary:42:100'").run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target.prepare("SELECT remote_file_size FROM books WHERE id='primary:42:100'").get(),
        ).toEqual({ remote_file_size: 512000 });
      },
    },
    {
      name: 'v7 with all v8 through v14 book columns already present',
      startVersion: 7,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
          ALTER TABLE books ADD COLUMN chapter_key TEXT;
          ALTER TABLE books ADD COLUMN file_id INTEGER;
          ALTER TABLE books ADD COLUMN file_name TEXT;
          ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE books ADD COLUMN sort_order REAL;
          ALTER TABLE books ADD COLUMN min_number REAL;
          ALTER TABLE books ADD COLUMN volume_number REAL;
          ALTER TABLE books ADD COLUMN writers_json TEXT;
          ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
        `);
        target
          .prepare(
            `UPDATE books
              SET remote_file_size=512000, downloaded_bytes=512000, downloaded_pages=200,
                  chapter_key='isbn:9780441172719', file_id=420, sort_order=1.0,
                  writers_json='["Frank Herbert"]', has_cover_image=1
              WHERE id='primary:42:100'`,
          )
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT remote_file_size, file_id, sort_order, writers_json, has_cover_image FROM books WHERE id='primary:42:100'",
            )
            .get(),
        ).toEqual({
          remote_file_size: 512000,
          file_id: 420,
          sort_order: 1,
          writers_json: '["Frank Herbert"]',
          has_cover_image: 1,
        });
      },
    },
    {
      name: 'v12 with pre-existing last_error_key on sync_queue',
      startVersion: 12,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;');
        target
          .prepare(
            "UPDATE sync_queue SET last_error_key='sync.error.network' WHERE book_id='primary:42:100'",
          )
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
            )
            .get(),
        ).toEqual({
          last_error_key: 'sync.error.network',
          last_error_params: null,
        });
      },
    },
    {
      name: 'v13 with pre-existing has_cover_image on books',
      startVersion: 13,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE books ADD COLUMN has_cover_image INTEGER;');
        target.prepare("UPDATE books SET has_cover_image=0 WHERE id='primary:77:200'").run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target.prepare("SELECT has_cover_image FROM books WHERE id='primary:77:200'").get(),
        ).toEqual({ has_cover_image: 0 });
      },
    },
    {
      name: 'v14 with pre-existing local_synced_at preserving non-null values and backfilling nulls',
      startVersion: 14,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE reading_state ADD COLUMN local_synced_at TEXT;');
        target
          .prepare(
            "UPDATE reading_state SET local_synced_at='2026-08-01T11:30:00.000Z' WHERE book_id='primary:42:100'",
          )
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare('SELECT book_id, local_synced_at FROM reading_state ORDER BY book_id')
            .all(),
        ).toEqual([
          { book_id: 'primary:42:100', local_synced_at: '2026-08-01T11:30:00.000Z' },
          { book_id: 'primary:77:200', local_synced_at: '2026-08-01T09:00:00.000Z' },
          { book_id: 'primary:88:300', local_synced_at: null },
        ]);
      },
    },
  ])(
    'checks PRAGMA table_info idempotently when upgrading $name',
    async ({ startVersion, setup, verify }) => {
      db = createDatabaseAtVersion(startVersion);
      setup(db);
      const adapter = createSqliteTestAdapter(db);

      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V15_MIGRATION_VERSION);
      assertExactV15Schema(db);
      verify(db);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it.each([1, 2])(
    'rolls back v14 -> v15 atomically when statement %i fails after ALTER TABLE and succeeds on retry',
    async (failStatementIndex) => {
      db = createDatabaseAtVersion(14);
      const state = {
        databasePath: ':memory:',
        database: db,
        isOpen: true,
        failTransactionAt: failStatementIndex,
      };
      const adapter = createSqliteTestAdapter(state);

      await expect(migrateDatabase(adapter)).rejects.toThrow(
        `injected transaction failure at ${failStatementIndex}`,
      );

      expect(
        Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(V14_MIGRATION_VERSION);
      expect(readTableColumnNames(db, 'reading_state')).not.toContain('local_synced_at');
      expect(
        db.prepare("SELECT has_cover_image FROM books WHERE id='primary:77:200'").get(),
      ).toEqual({ has_cover_image: 0 });

      await migrateDatabase(adapter);

      expect(
        Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(V15_MIGRATION_VERSION);
      assertExactV15Schema(db);
      expect(
        db.prepare('SELECT book_id, local_synced_at FROM reading_state ORDER BY book_id').all(),
      ).toEqual([
        { book_id: 'primary:42:100', local_synced_at: '2026-07-31T18:00:00.000Z' },
        { book_id: 'primary:77:200', local_synced_at: '2026-08-01T09:00:00.000Z' },
        { book_id: 'primary:88:300', local_synced_at: null },
      ]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('rolls back v14 -> v15 DDL and user_version when the SQLite backfill UPDATE raises an error and succeeds on retry', async () => {
    db = createDatabaseAtVersion(14);
    db.exec(`
      CREATE TEMP TRIGGER fail_v15_backfill
      BEFORE UPDATE ON reading_state
      BEGIN
        SELECT RAISE(ABORT, 'simulated v15 backfill failure');
      END;
    `);
    const adapter = createSqliteTestAdapter(db);

    await expect(migrateDatabase(adapter)).rejects.toThrow('simulated v15 backfill failure');

    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(V14_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'reading_state')).not.toContain('local_synced_at');

    db.exec('DROP TRIGGER fail_v15_backfill;');
    await migrateDatabase(adapter);

    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(V15_MIGRATION_VERSION);
    assertExactV15Schema(db);
    expect(
      db.prepare('SELECT book_id, local_synced_at FROM reading_state ORDER BY book_id').all(),
    ).toEqual([
      { book_id: 'primary:42:100', local_synced_at: '2026-07-31T18:00:00.000Z' },
      { book_id: 'primary:77:200', local_synced_at: '2026-08-01T09:00:00.000Z' },
      { book_id: 'primary:88:300', local_synced_at: null },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back an interrupted multi-step v7 -> v15 upgrade at v12 and completes v12..v15 cleanly on retry', async () => {
    db = createDatabaseAtVersion(7);
    const baseAdapter = createSqliteTestAdapter(db);
    let failV12Once = true;
    const adapter: Parameters<typeof migrateDatabase>[0] = {
      ...baseAdapter,
      async execute(statements, transaction) {
        if (failV12Once && statements.includes('PRAGMA user_version = 12;')) {
          failV12Once = false;
          const brokenStatements = statements.replace(
            'PRAGMA user_version = 12;',
            'INSERT INTO nonexistent_v12_failure VALUES (1);\nPRAGMA user_version = 12;',
          );
          return baseAdapter.execute(brokenStatements, transaction);
        }
        return baseAdapter.execute(statements, transaction);
      },
    };

    await expect(migrateDatabase(adapter)).rejects.toThrow(
      'no such table: nonexistent_v12_failure',
    );

    // v8..v11 committed, v12 rolled back cleanly (writers_json & shelves absent, user_version = 11)
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(STUDY_STORAGE_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).not.toContain('writers_json');
    expect(readTableColumnNames(db, 'reading_state')).not.toContain('local_synced_at');

    await migrateDatabase(adapter);

    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(V15_MIGRATION_VERSION);
    assertExactV15Schema(db);
    expect(
      db.prepare('SELECT book_id, local_synced_at FROM reading_state ORDER BY book_id').all(),
    ).toEqual([
      { book_id: 'primary:42:100', local_synced_at: '2026-07-31T18:00:00.000Z' },
      { book_id: 'primary:77:200', local_synced_at: '2026-08-01T09:00:00.000Z' },
      { book_id: 'primary:88:300', local_synced_at: null },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
