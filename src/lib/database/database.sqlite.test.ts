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
  V13_MIGRATION_VERSION,
  V13_SYNC_QUEUE_COLUMNS,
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

    expect((await adapter.getVersion()).version).toBe(V13_MIGRATION_VERSION);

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

    expect(migrations.at(-1)?.version).toBe(V13_MIGRATION_VERSION);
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

const EXPECTED_FINAL_V13_BOOK_COLUMNS = [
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

function createMultiEpubDatabaseAtVersion(targetVersion: number): DatabaseSync {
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

describe('idempotent v1-to-v13 SQLite schema upgrades and final column set', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  it.each([7, 8, 9, 10, 11, 12, 13])(
    'upgrades a populated database from version %i to version 13 and asserts the exact final column set',
    async (startVersion) => {
      db = createMultiEpubDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V13_BOOK_COLUMNS]);
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );

      // Re-running migrateDatabase at v13 is a clean idempotent no-op.
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V13_BOOK_COLUMNS]);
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
    'upgrades earlier version %i databases cleanly through version 13 with the exact final column set',
    async (startVersion) => {
      db = createMultiEpubDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);

      expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V13_BOOK_COLUMNS]);
      expect(listColumnNames(db, 'sync_queue')).toContain('revision');
      expect(listColumnNames(db, 'reading_state')).toContain('sync_revision');
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );
    },
  );

  it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN when columns already exist in v1..v13', async () => {
    db = createMultiEpubDatabaseAtVersion(1);
    // Pre-add a subset of columns from v2, v4, v6, v7, v8, v9, and v10 before running migrations.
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
    `);

    const adapter = createMigrationAdapter(db);
    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
    const finalBookColumns = listColumnNames(db, 'books');
    expect(finalBookColumns).toHaveLength(EXPECTED_FINAL_V13_BOOK_COLUMNS.length);
    expect(new Set(finalBookColumns)).toEqual(new Set(EXPECTED_FINAL_V13_BOOK_COLUMNS));
    expect(finalBookColumns.filter((name) => name === 'remote_file_size')).toHaveLength(1);
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
  });
});

describe('idempotent v13 schema upgrades, data preservation, and rollback recovery across v0..v13', () => {
  let db: DatabaseSync;

  afterEach(() => db.close());

  const EXPECTED_V13_BOOK_COLUMNS = [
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

  const EXPECTED_V12_SYNC_QUEUE_COLUMNS = [
    'book_id',
    'payload_json',
    'attempt_count',
    'last_attempt_at',
    'last_error',
    'created_at',
    'updated_at',
    'revision',
  ];

  const EXPECTED_SYNC_QUEUE_COLUMNS = [
    ...EXPECTED_V12_SYNC_QUEUE_COLUMNS,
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

  const EXPECTED_SERVER_LIBRARIES_COLUMNS = ['server_id', 'library_id', 'name', 'library_type'];

  const EXPECTED_SHELVES_COLUMNS = [
    'id',
    'server_id',
    'kind',
    'remote_id',
    'title',
    'promoted',
    'sort_order',
    'updated_at',
  ];

  const EXPECTED_SHELF_ITEMS_COLUMNS = ['shelf_id', 'item_order', 'series_id', 'chapter_id'];

  const FAILED_PAYLOAD_JSON = JSON.stringify({
    libraryId: 1,
    seriesId: 42,
    volumeId: 10,
    chapterId: 100,
    pageNum: 120,
    bookScrollId: '/body/p[4]',
  });

  const PENDING_PAYLOAD_JSON = JSON.stringify({
    libraryId: 1,
    seriesId: 42,
    volumeId: 10,
    chapterId: 200,
    pageNum: 45,
    bookScrollId: '/body/p[2]',
  });

  const LEGACY_ERROR_TEXT = 'Kavita returned an error (502).';
  const FAILED_ATTEMPT_TS = '2026-08-01T01:15:00.000Z';
  const SEEDED_TS = '2026-08-01T00:00:00.000Z';

  function readTableColumnNames(target: DatabaseSync, table: string): string[] {
    return (target.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map(
      (col) => col.name,
    );
  }

  function readIndexNames(target: DatabaseSync, table: string): string[] {
    return (target.prepare(`PRAGMA index_list('${table}')`).all() as Array<{ name: string }>).map(
      (idx) => idx.name,
    );
  }

  function assertCanonicalV13Schema(
    target: DatabaseSync,
    options: { allowReorderedColumns?: boolean } = {},
  ): void {
    const tableNames = (
      target
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tableNames).toEqual([
      'annotations',
      'bookmarks',
      'books',
      'preferences',
      'reading_history',
      'reading_state',
      'server_config',
      'server_libraries',
      'shelf_items',
      'shelves',
      'sync_queue',
    ]);

    const explicitIndexNames = (
      target
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(explicitIndexNames).toEqual([
      'annotations_book_created_idx',
      'annotations_sync_state_idx',
      'bookmarks_book_saved_idx',
      'bookmarks_sync_state_idx',
      'books_server_file_idx',
      'books_server_title_idx',
      'reading_history_book_saved_idx',
      'shelves_server_kind_idx',
    ]);

    const booksColumns = readTableColumnNames(target, 'books');
    expect(new Set(booksColumns).size).toBe(EXPECTED_V13_BOOK_COLUMNS.length);
    if (options.allowReorderedColumns) {
      expect([...booksColumns].sort()).toEqual([...EXPECTED_V13_BOOK_COLUMNS].sort());
    } else {
      expect(booksColumns).toEqual(EXPECTED_V13_BOOK_COLUMNS);
    }
    for (const col of [
      ...V8_BOOK_COLUMNS,
      ...V9_BOOK_COLUMNS,
      ...V10_BOOK_COLUMNS,
      ...V12_BOOK_COLUMNS,
    ]) {
      expect(booksColumns).toContain(col.name);
    }

    const syncQueueColumns = readTableColumnNames(target, 'sync_queue');
    expect(new Set(syncQueueColumns).size).toBe(EXPECTED_SYNC_QUEUE_COLUMNS.length);
    if (options.allowReorderedColumns) {
      expect([...syncQueueColumns].sort()).toEqual([...EXPECTED_SYNC_QUEUE_COLUMNS].sort());
    } else {
      expect(syncQueueColumns).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
    }
    for (const col of V13_SYNC_QUEUE_COLUMNS) {
      expect(syncQueueColumns).toContain(col.name);
    }

    expect(readTableColumnNames(target, 'server_config')).toEqual([
      'id',
      'display_name',
      'base_url',
      'credential_ref',
      'kavita_version',
      'last_connected_at',
    ]);
    expect(readTableColumnNames(target, 'reading_state')).toEqual(EXPECTED_READING_STATE_COLUMNS);
    expect(readTableColumnNames(target, 'preferences')).toEqual(['key', 'value', 'updated_at']);
    expect(readTableColumnNames(target, 'annotations')).toEqual(EXPECTED_ANNOTATIONS_COLUMNS);
    expect(readTableColumnNames(target, 'bookmarks')).toEqual(EXPECTED_BOOKMARKS_COLUMNS);
    expect(readTableColumnNames(target, 'reading_history')).toEqual(
      EXPECTED_READING_HISTORY_COLUMNS,
    );
    expect(readTableColumnNames(target, 'server_libraries')).toEqual(
      EXPECTED_SERVER_LIBRARIES_COLUMNS,
    );
    expect(readTableColumnNames(target, 'shelves')).toEqual(EXPECTED_SHELVES_COLUMNS);
    expect(readTableColumnNames(target, 'shelf_items')).toEqual(EXPECTED_SHELF_ITEMS_COLUMNS);

    expect(readIndexNames(target, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
    expect(readIndexNames(target, 'annotations')).toEqual(
      expect.arrayContaining(['annotations_book_created_idx', 'annotations_sync_state_idx']),
    );
    expect(readIndexNames(target, 'bookmarks')).toEqual(
      expect.arrayContaining(['bookmarks_book_saved_idx', 'bookmarks_sync_state_idx']),
    );
    expect(readIndexNames(target, 'reading_history')).toEqual(
      expect.arrayContaining(['reading_history_book_saved_idx']),
    );
    expect(readIndexNames(target, 'shelves')).toEqual(
      expect.arrayContaining(['shelves_server_kind_idx']),
    );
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
      target
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES ('primary', 'Primary Kavita', 'https://primary.example.com', 'cred-1', '0.8.4', ?)`,
        )
        .run(SEEDED_TS);
      target
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status, file_size)
            VALUES
            ('primary:42:100', 'primary', 1, 42, 10, 100, 'Dune', 'Frank Herbert',
             'Dune Chronicles', '<p>Arrakis</p>', 'epub', ?, 'books/dune-1.epub', 'available', 512000),
            ('primary:42:200', 'primary', 1, 42, 10, 200, 'Dune Messiah', 'Frank Herbert',
             'Dune Chronicles', '<p>Messiah</p>', 'epub', ?, null, 'none', 384000)`,
        )
        .run(SEEDED_TS, SEEDED_TS);
      if (version >= 2) {
        target
          .prepare(
            'UPDATE books SET pages=200, pages_read=120, created_at=?, last_read_at=? WHERE id=?',
          )
          .run(SEEDED_TS, SEEDED_TS, 'primary:42:100');
        target
          .prepare(
            'UPDATE books SET pages=180, pages_read=45, created_at=?, last_read_at=? WHERE id=?',
          )
          .run(SEEDED_TS, SEEDED_TS, 'primary:42:200');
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
              savedAt: SEEDED_TS,
            },
          ]),
          SEEDED_TS,
        );
        target
          .prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)')
          .run('uiLocale', 'es', SEEDED_TS);
      }
      target
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync)
            VALUES
            ('primary:42:100', 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.6, ?, 1),
            ('primary:42:200', 'epubcfi(/6/6!/4/2)', '/body/p[2]', 0.25, ?, 1)`,
        )
        .run(SEEDED_TS, SEEDED_TS);
      target
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, attempt_count, last_attempt_at, last_error, created_at, updated_at)
            VALUES
            ('primary:42:100', ?, 3, ?, ?, ?, ?),
            ('primary:42:200', ?, 0, NULL, NULL, ?, ?)`,
        )
        .run(
          FAILED_PAYLOAD_JSON,
          FAILED_ATTEMPT_TS,
          LEGACY_ERROR_TEXT,
          SEEDED_TS,
          FAILED_ATTEMPT_TS,
          PENDING_PAYLOAD_JSON,
          SEEDED_TS,
          SEEDED_TS,
        );
      if (version >= 6) {
        target.prepare('UPDATE sync_queue SET revision=4 WHERE book_id=?').run('primary:42:100');
        target.prepare('UPDATE sync_queue SET revision=2 WHERE book_id=?').run('primary:42:200');
      }
      if (version >= 7) {
        target
          .prepare('UPDATE reading_state SET sync_revision=4 WHERE book_id=?')
          .run('primary:42:100');
        target
          .prepare('UPDATE reading_state SET sync_revision=2 WHERE book_id=?')
          .run('primary:42:200');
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
              SET file_id=501, file_name='dune.epub', chapter_epub_index=0,
                  multi_file_chapter=0, sync_progress=1
              WHERE id='primary:42:100'`,
          )
          .run();
      }
      if (version >= V10_MIGRATION_VERSION) {
        target
          .prepare(
            `UPDATE books
              SET sort_order=1.0, min_number=1.0, volume_number=1.0
              WHERE id='primary:42:100'`,
          )
          .run();
      }
      if (version >= STUDY_STORAGE_MIGRATION_VERSION) {
        target
          .prepare(
            `INSERT INTO annotations
              (id, book_id, cfi, xpath, page_number, excerpt, note, created_at, updated_at, sync_state)
              VALUES ('ann-1', 'primary:42:100', 'epubcfi(/6/4!/4/2)', '/body/p[4]', 120,
               'Fear is the mind-killer', 'Bene Gesserit litany', ?, ?, 'synced')`,
          )
          .run(SEEDED_TS, SEEDED_TS);
        target
          .prepare(
            `INSERT INTO bookmarks
              (id, book_id, cfi, xpath, href, percentage, page_number, label, saved_at, updated_at, sync_state)
              VALUES ('bm-1', 'primary:42:100', 'epubcfi(/6/4!/4/2)', '/body/p[4]', 'ch2.xhtml',
               0.6, 120, 'Chapter 2', ?, ?, 'synced')`,
          )
          .run(SEEDED_TS, SEEDED_TS);
        target
          .prepare(
            `INSERT INTO reading_history
              (book_id, id, cfi, href, percentage, label, saved_at)
              VALUES ('primary:42:100', 'hist-1', 'epubcfi(/6/2!/4/2)', 'ch1.xhtml', 0.1, 'Chapter 1', ?)`,
          )
          .run(SEEDED_TS);
      }
      if (version >= V12_MIGRATION_VERSION) {
        target
          .prepare(`UPDATE books SET writers_json=? WHERE id='primary:42:100'`)
          .run(JSON.stringify(['Frank Herbert']));
        target
          .prepare(
            `INSERT INTO server_libraries
              (server_id, library_id, name, library_type)
              VALUES ('primary', 1, 'Sci-Fi Classics', 2)`,
          )
          .run();
        target
          .prepare(
            `INSERT INTO shelves
              (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
              VALUES ('primary:collection:7', 'primary', 'collection', 7, 'Hugo Winners', 1, 0, ?)`,
          )
          .run(SEEDED_TS);
        target
          .prepare(
            `INSERT INTO shelf_items
              (shelf_id, item_order, series_id, chapter_id)
              VALUES ('primary:collection:7', 0, 42, 0)`,
          )
          .run();
      }
      if (version >= V13_MIGRATION_VERSION) {
        target
          .prepare(
            `UPDATE sync_queue
              SET last_error_key='kavita.error.httpStatus', last_error_params=?
              WHERE book_id='primary:42:100'`,
          )
          .run(JSON.stringify({ status: 502 }));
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

    expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V13_BOOK_COLUMNS);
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
    expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V13_BOOK_COLUMNS);
    expect(
      listIndexNames(db, 'books').filter((name) => name === 'books_server_file_idx'),
    ).toHaveLength(1);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])(
    'upgrades a database from v%i to v13, preserves populated rows, and produces the exact final schema',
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
      // Re-running migrateDatabase at v13 must be a no-op.
      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V13_MIGRATION_VERSION);

      if (startVersion < V12_MIGRATION_VERSION) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
        expect(
          queriedStatements.some((sql) => sql.includes("PRAGMA table_info('sync_queue')")),
        ).toBe(true);
      } else if (startVersion < V13_MIGRATION_VERSION) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          false,
        );
        expect(
          queriedStatements.some((sql) => sql.includes("PRAGMA table_info('sync_queue')")),
        ).toBe(true);
      } else {
        expect(queriedStatements).toEqual([]);
      }

      assertCanonicalV13Schema(db);

      if (startVersion >= 1) {
        const expectedFailedRevision = startVersion >= 6 ? 4 : 0;
        const expectedPendingRevision = startVersion >= 6 ? 2 : 0;
        const syncRows = db
          .prepare(
            `SELECT book_id, payload_json, attempt_count, last_attempt_at, last_error,
                    created_at, updated_at, revision, last_error_key, last_error_params
             FROM sync_queue ORDER BY book_id`,
          )
          .all();
        expect(syncRows).toEqual([
          {
            book_id: 'primary:42:100',
            payload_json: FAILED_PAYLOAD_JSON,
            attempt_count: 3,
            last_attempt_at: FAILED_ATTEMPT_TS,
            last_error: LEGACY_ERROR_TEXT,
            created_at: SEEDED_TS,
            updated_at: FAILED_ATTEMPT_TS,
            revision: expectedFailedRevision,
            last_error_key:
              startVersion >= V13_MIGRATION_VERSION ? 'kavita.error.httpStatus' : null,
            last_error_params:
              startVersion >= V13_MIGRATION_VERSION ? JSON.stringify({ status: 502 }) : null,
          },
          {
            book_id: 'primary:42:200',
            payload_json: PENDING_PAYLOAD_JSON,
            attempt_count: 0,
            last_attempt_at: null,
            last_error: null,
            created_at: SEEDED_TS,
            updated_at: SEEDED_TS,
            revision: expectedPendingRevision,
            last_error_key: null,
            last_error_params: null,
          },
        ]);

        expect(
          db.prepare('SELECT book_id, sync_revision FROM reading_state ORDER BY book_id').all(),
        ).toEqual([
          { book_id: 'primary:42:100', sync_revision: expectedFailedRevision },
          { book_id: 'primary:42:200', sync_revision: expectedPendingRevision },
        ]);

        if (startVersion >= 3) {
          expect(db.prepare("SELECT value FROM preferences WHERE key='uiLocale'").get()).toEqual({
            value: 'es',
          });
        }
        if (startVersion >= V9_MIGRATION_VERSION) {
          expect(
            db
              .prepare(
                "SELECT file_id, file_name, sync_progress FROM books WHERE id='primary:42:100'",
              )
              .get(),
          ).toEqual({ file_id: 501, file_name: 'dune.epub', sync_progress: 1 });
        }
        if (startVersion >= V10_MIGRATION_VERSION) {
          expect(
            db
              .prepare(
                "SELECT sort_order, min_number, volume_number FROM books WHERE id='primary:42:100'",
              )
              .get(),
          ).toEqual({ sort_order: 1, min_number: 1, volume_number: 1 });
        }
        if (startVersion >= STUDY_STORAGE_MIGRATION_VERSION) {
          expect(db.prepare('SELECT id, note FROM annotations').all()).toEqual([
            { id: 'ann-1', note: 'Bene Gesserit litany' },
          ]);
          expect(db.prepare('SELECT id, label FROM bookmarks').all()).toEqual([
            { id: 'bm-1', label: 'Chapter 2' },
          ]);
          expect(db.prepare('SELECT id, label FROM reading_history').all()).toEqual([
            { id: 'hist-1', label: 'Chapter 1' },
          ]);
        }
        if (startVersion >= V12_MIGRATION_VERSION) {
          expect(
            db.prepare("SELECT writers_json FROM books WHERE id='primary:42:100'").get(),
          ).toEqual({ writers_json: JSON.stringify(['Frank Herbert']) });
          expect(db.prepare('SELECT name FROM server_libraries').all()).toEqual([
            { name: 'Sci-Fi Classics' },
          ]);
          expect(db.prepare('SELECT title FROM shelves').all()).toEqual([
            { title: 'Hugo Winners' },
          ]);
          expect(db.prepare('SELECT series_id FROM shelf_items').all()).toEqual([
            { series_id: 42 },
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
              createdAt: SEEDED_TS,
              lastReadAt: null,
              downloadPath: null,
              downloadStatus: 'none',
              fileSize: 640000,
              remoteFileSize: 640000,
              chapterKey: 'isbn:9780441172719',
            },
            {
              id: 'primary:42:200',
              serverId: 'primary',
              libraryId: 1,
              seriesId: 42,
              volumeId: 10,
              chapterId: 200,
              title: 'Dune Messiah',
              author: 'Frank Herbert',
              series: 'Dune Chronicles',
              descriptionHtml: '<p>Messiah</p>',
              format: 'epub',
              pages: 180,
              pagesRead: 45,
              createdAt: SEEDED_TS,
              lastReadAt: SEEDED_TS,
              downloadPath: null,
              downloadStatus: 'none',
              fileSize: 384000,
            },
          ],
          '2026-08-02T00:00:00.000Z',
        );
        expect(remapped).toEqual(new Map([['primary:42:100', 'primary:42:101']]));
        expect(db.prepare('SELECT book_id FROM reading_state ORDER BY book_id').all()).toEqual([
          { book_id: 'primary:42:101' },
          { book_id: 'primary:42:200' },
        ]);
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
    expect(retriedVersion).toBe(V13_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V13_BOOK_COLUMNS);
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
    expect(await adapter.getVersion()).toEqual({ version: V13_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V13_BOOK_COLUMNS);
    expect(readBook(db, 'primary:42:100')).toMatchObject(savedBook!);
  });

  it.each([
    {
      name: 'v7 with pre-existing remote_file_size and downloaded_bytes',
      startVersion: 7,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
        `);
        target
          .prepare(
            "UPDATE books SET remote_file_size=512000, downloaded_bytes=512000 WHERE id='primary:42:100'",
          )
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT remote_file_size, downloaded_bytes FROM books WHERE id='primary:42:100'",
            )
            .get(),
        ).toEqual({ remote_file_size: 512000, downloaded_bytes: 512000 });
      },
    },
    {
      name: 'v8 with pre-existing v9 file_id and sync_progress columns',
      startVersion: 8,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN file_id INTEGER;
          ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
        `);
        target
          .prepare("UPDATE books SET file_id=777, sync_progress=0 WHERE id='primary:42:100'")
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare("SELECT file_id, sync_progress FROM books WHERE id='primary:42:100'")
            .get(),
        ).toEqual({ file_id: 777, sync_progress: 0 });
      },
    },
    {
      name: 'v9 with pre-existing v10 sort_order and volume_number columns',
      startVersion: 9,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN sort_order REAL;
          ALTER TABLE books ADD COLUMN volume_number REAL;
        `);
        target
          .prepare("UPDATE books SET sort_order=2.5, volume_number=3.0 WHERE id='primary:42:100'")
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare("SELECT sort_order, volume_number FROM books WHERE id='primary:42:100'")
            .get(),
        ).toEqual({ sort_order: 2.5, volume_number: 3.0 });
      },
    },
    {
      name: 'v11 with pre-existing v12 writers_json column',
      startVersion: 11,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE books ADD COLUMN writers_json TEXT;');
        target
          .prepare("UPDATE books SET writers_json=? WHERE id='primary:42:100'")
          .run(JSON.stringify(['Frank Herbert', 'Brian Herbert']));
      },
      verify: (target: DatabaseSync) => {
        expect(
          target.prepare("SELECT writers_json FROM books WHERE id='primary:42:100'").get(),
        ).toEqual({ writers_json: JSON.stringify(['Frank Herbert', 'Brian Herbert']) });
      },
    },
    {
      name: 'v12 with pre-existing sync_queue.last_error_key only',
      startVersion: 12,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;');
        target
          .prepare(
            "UPDATE sync_queue SET last_error_key='kavita.error.network' WHERE book_id='primary:42:100'",
          )
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT payload_json, revision, attempt_count, last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
            )
            .get(),
        ).toEqual({
          payload_json: FAILED_PAYLOAD_JSON,
          revision: 4,
          attempt_count: 3,
          last_error: LEGACY_ERROR_TEXT,
          last_error_key: 'kavita.error.network',
          last_error_params: null,
        });
      },
    },
    {
      name: 'v12 with pre-existing sync_queue.last_error_params only',
      startVersion: 12,
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE sync_queue ADD COLUMN last_error_params TEXT;');
        target
          .prepare("UPDATE sync_queue SET last_error_params=? WHERE book_id='primary:42:100'")
          .run(JSON.stringify({ status: 502 }));
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT payload_json, revision, attempt_count, last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
            )
            .get(),
        ).toEqual({
          payload_json: FAILED_PAYLOAD_JSON,
          revision: 4,
          attempt_count: 3,
          last_error: LEGACY_ERROR_TEXT,
          last_error_key: null,
          last_error_params: JSON.stringify({ status: 502 }),
        });
      },
    },
    {
      name: 'v12 with both sync_queue.last_error_key and last_error_params already populated',
      startVersion: 12,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;
          ALTER TABLE sync_queue ADD COLUMN last_error_params TEXT;
        `);
        target
          .prepare(
            "UPDATE sync_queue SET last_error_key='kavita.error.httpStatus', last_error_params=? WHERE book_id='primary:42:100'",
          )
          .run(JSON.stringify({ status: 503 }));
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT payload_json, revision, attempt_count, last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
            )
            .get(),
        ).toEqual({
          payload_json: FAILED_PAYLOAD_JSON,
          revision: 4,
          attempt_count: 3,
          last_error: LEGACY_ERROR_TEXT,
          last_error_key: 'kavita.error.httpStatus',
          last_error_params: JSON.stringify({ status: 503 }),
        });
      },
    },
  ])(
    'checks PRAGMA table_info idempotently and preserves pre-existing column values when upgrading $name',
    async ({ startVersion, setup, verify }) => {
      db = createDatabaseAtVersion(startVersion);
      setup(db);
      const adapter = createSqliteTestAdapter(db);

      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V13_MIGRATION_VERSION);
      assertCanonicalV13Schema(db, { allowReorderedColumns: true });
      verify(db);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('rolls back both first ALTER and user_version when the second v13 ALTER fails, preserving sync_queue rows, then succeeds on retry', async () => {
    db = createDatabaseAtVersion(V12_MIGRATION_VERSION);
    const state = {
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      failTransactionAt: 1 as number | null,
    };
    const adapter = createSqliteTestAdapter(state);

    // Statement 0 (ADD COLUMN last_error_key) runs inside BEGIN; statement 1 (ADD COLUMN last_error_params) throws.
    await expect(migrateDatabase(adapter)).rejects.toThrow('injected transaction failure at 1');

    const rolledBackVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(rolledBackVersion).toBe(V12_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_V12_SYNC_QUEUE_COLUMNS);
    expect(
      db
        .prepare(
          `SELECT book_id, payload_json, attempt_count, last_attempt_at, last_error, revision
           FROM sync_queue ORDER BY book_id`,
        )
        .all(),
    ).toEqual([
      {
        book_id: 'primary:42:100',
        payload_json: FAILED_PAYLOAD_JSON,
        attempt_count: 3,
        last_attempt_at: FAILED_ATTEMPT_TS,
        last_error: LEGACY_ERROR_TEXT,
        revision: 4,
      },
      {
        book_id: 'primary:42:200',
        payload_json: PENDING_PAYLOAD_JSON,
        attempt_count: 0,
        last_attempt_at: null,
        last_error: null,
        revision: 2,
      },
    ]);

    // Retrying migrateDatabase on the rolled-back v12 database succeeds cleanly, and a subsequent reopen is a no-op.
    await migrateDatabase(adapter);
    const reopenQueries: string[] = [];
    await migrateDatabase({
      ...adapter,
      query(statement, values) {
        reopenQueries.push(statement);
        return adapter.query(statement, values);
      },
    });
    expect(reopenQueries).toEqual([]);

    const upgradedVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(upgradedVersion).toBe(V13_MIGRATION_VERSION);
    assertCanonicalV13Schema(db);
    expect(
      db
        .prepare(
          `SELECT book_id, payload_json, attempt_count, last_attempt_at, last_error, revision,
                  last_error_key, last_error_params
           FROM sync_queue ORDER BY book_id`,
        )
        .all(),
    ).toEqual([
      {
        book_id: 'primary:42:100',
        payload_json: FAILED_PAYLOAD_JSON,
        attempt_count: 3,
        last_attempt_at: FAILED_ATTEMPT_TS,
        last_error: LEGACY_ERROR_TEXT,
        revision: 4,
        last_error_key: null,
        last_error_params: null,
      },
      {
        book_id: 'primary:42:200',
        payload_json: PENDING_PAYLOAD_JSON,
        attempt_count: 0,
        last_attempt_at: null,
        last_error: null,
        revision: 2,
        last_error_key: null,
        last_error_params: null,
      },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('keeps v8..v12 committed at user_version 12 when a multi-step v7 -> v13 upgrade fails on the second v13 ALTER, then finishes v12 -> v13 on retry', async () => {
    db = createDatabaseAtVersion(7);
    const state = {
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      failStatementMatching: 'ADD COLUMN last_error_params' as string | null,
    };
    const adapter = createSqliteTestAdapter(state);

    await expect(migrateDatabase(adapter)).rejects.toThrow(
      'SQLITE_IOERR: ADD COLUMN last_error_params',
    );

    const intermediateVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(intermediateVersion).toBe(V12_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V13_BOOK_COLUMNS);
    expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_V12_SYNC_QUEUE_COLUMNS);

    await migrateDatabase(adapter);

    const finalVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(finalVersion).toBe(V13_MIGRATION_VERSION);
    assertCanonicalV13Schema(db);
    expect(
      db
        .prepare(
          "SELECT payload_json, attempt_count, last_error, revision, last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
        )
        .get(),
    ).toEqual({
      payload_json: FAILED_PAYLOAD_JSON,
      attempt_count: 3,
      last_error: LEGACY_ERROR_TEXT,
      revision: 4,
      last_error_key: null,
      last_error_params: null,
    });
  });

  it('preserves pre-existing sync_queue.last_error_key at v12 when adding last_error_params fails and succeeds on retry', async () => {
    db = createDatabaseAtVersion(V12_MIGRATION_VERSION);
    db.exec('ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;');
    db.prepare(
      "UPDATE sync_queue SET last_error_key='kavita.error.timeout' WHERE book_id='primary:42:100'",
    ).run();

    const state = {
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      failStatementMatching: 'ADD COLUMN last_error_params' as string | null,
    };
    const adapter = createSqliteTestAdapter(state);

    await expect(migrateDatabase(adapter)).rejects.toThrow(
      'SQLITE_IOERR: ADD COLUMN last_error_params',
    );
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(V12_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'sync_queue')).toEqual([
      ...EXPECTED_V12_SYNC_QUEUE_COLUMNS,
      'last_error_key',
    ]);

    await migrateDatabase(adapter);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(V13_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
    expect(
      db
        .prepare(
          "SELECT last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id='primary:42:100'",
        )
        .get(),
    ).toEqual({
      last_error: LEGACY_ERROR_TEXT,
      last_error_key: 'kavita.error.timeout',
      last_error_params: null,
    });
  });
});
