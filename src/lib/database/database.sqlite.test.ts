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
import { mapSeriesToBooks } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';
import { parseAnnotations } from '../reader/annotations';
import { parseBookmarks, parseLocationHistory } from '../reader/bookmarks';
import {
  BOOKS_SERVER_FILE_INDEX_SQL,
  migrations,
  V8_BOOK_COLUMNS,
  V9_BOOK_COLUMNS,
  V9_MIGRATION_VERSION,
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

    expect((await adapter.getVersion()).version).toBe(V9_MIGRATION_VERSION);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });

  it('defines #330 v8 and #328 v9 books migrations sequentially without re-adding remote_file_size', async () => {
    const { db } = await setupDatabase();

    expect(migrations.at(-1)?.version).toBe(9);
    const v8Statements = migrations.find((migration) => migration.version === 8)?.statements ?? '';
    const v9Statements = migrations.find((migration) => migration.version === 9)?.statements ?? '';
    expect(v8Statements).toContain('remote_file_size');
    expect(v9Statements).not.toContain('remote_file_size');

    const columns = (db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    for (const column of [...V8_BOOK_COLUMNS, ...V9_BOOK_COLUMNS]) {
      expect(columns).toContain(column.name);
    }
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

const STUDY_STORAGE_MIGRATION_VERSION = 11;

const EXPECTED_FINAL_V9_BOOK_COLUMNS = [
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
] as const;

const LEGACY_PR328_ONLY_V8_STATEMENTS = `
  ALTER TABLE books ADD COLUMN file_id INTEGER;
  ALTER TABLE books ADD COLUMN file_name TEXT;
  ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
  ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);
`;

const PR330_V8_STATEMENTS = `
  ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
  ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
  ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
  ALTER TABLE books ADD COLUMN chapter_key TEXT;
`;

const PR339_V10_STATEMENTS = `
  ALTER TABLE books ADD COLUMN sort_order REAL;
  ALTER TABLE books ADD COLUMN min_number REAL;
  ALTER TABLE books ADD COLUMN volume_number REAL;
`;

const PR345_V11_STATEMENTS = `
  CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY NOT NULL,
    book_id TEXT NOT NULL,
    remote_id INTEGER,
    cfi TEXT NOT NULL DEFAULT '',
    xpath TEXT NOT NULL DEFAULT '',
    ending_xpath TEXT,
    page_number INTEGER NOT NULL DEFAULT 0,
    slot_index INTEGER NOT NULL DEFAULT 0,
    contains_spoiler INTEGER NOT NULL DEFAULT 0,
    context TEXT,
    chapter_title TEXT,
    excerpt TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    remote_updated_at TEXT,
    sync_state TEXT NOT NULL DEFAULT 'synced',
    sync_revision INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TEXT,
    last_error TEXT,
    FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS annotations_book_created_idx
    ON annotations(book_id, created_at, id);
  CREATE INDEX IF NOT EXISTS annotations_sync_state_idx
    ON annotations(sync_state, book_id);

  CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT PRIMARY KEY NOT NULL,
    book_id TEXT NOT NULL,
    remote_id INTEGER,
    cfi TEXT NOT NULL DEFAULT '',
    xpath TEXT,
    href TEXT NOT NULL DEFAULT '',
    percentage REAL NOT NULL DEFAULT 0,
    page_number INTEGER NOT NULL DEFAULT 0,
    label TEXT NOT NULL,
    excerpt TEXT NOT NULL DEFAULT '',
    remote_title TEXT,
    remote_page_number INTEGER,
    saved_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sync_state TEXT NOT NULL DEFAULT 'synced',
    sync_revision INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TEXT,
    last_error TEXT,
    FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS bookmarks_book_saved_idx
    ON bookmarks(book_id, saved_at DESC, id);
  CREATE INDEX IF NOT EXISTS bookmarks_sync_state_idx
    ON bookmarks(sync_state, book_id);

  CREATE TABLE IF NOT EXISTS reading_history (
    book_id TEXT NOT NULL,
    id TEXT NOT NULL,
    cfi TEXT NOT NULL,
    href TEXT NOT NULL,
    percentage REAL NOT NULL,
    label TEXT NOT NULL,
    saved_at TEXT NOT NULL,
    PRIMARY KEY(book_id, id),
    FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS reading_history_book_saved_idx
    ON reading_history(book_id, saved_at DESC);

  CREATE TABLE IF NOT EXISTS preferences (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

const DELETE_LEGACY_STUDY_PREFERENCES_SQL = `
  DELETE FROM preferences
    WHERE key LIKE 'readerAnnotations:%'
       OR key LIKE 'readerBookmarks:%'
       OR key LIKE 'readerHistory:%';
`;

const PR432_V12_STATEMENTS = `
  ALTER TABLE books ADD COLUMN writers_json TEXT;

  CREATE TABLE IF NOT EXISTS server_libraries (
    server_id TEXT NOT NULL,
    library_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    library_type INTEGER NOT NULL DEFAULT 2,
    PRIMARY KEY(server_id, library_id),
    FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS shelves (
    id TEXT PRIMARY KEY NOT NULL,
    server_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    remote_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    promoted INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(server_id) REFERENCES server_config(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS shelf_items (
    shelf_id TEXT NOT NULL,
    item_order INTEGER NOT NULL,
    series_id INTEGER NOT NULL,
    chapter_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(shelf_id, item_order, series_id, chapter_id),
    FOREIGN KEY(shelf_id) REFERENCES shelves(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS shelves_server_kind_idx
    ON shelves(server_id, kind, sort_order);
`;

const PR447_V13_STATEMENTS = `
  ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;
  ALTER TABLE sync_queue ADD COLUMN last_error_params TEXT;
`;

const PR393_V14_STATEMENTS = `
  ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
`;

const PR392_V15_STATEMENTS = `
  ALTER TABLE reading_state ADD COLUMN local_synced_at TEXT;
  UPDATE reading_state SET local_synced_at=synced_local_updated_at
    WHERE synced_local_updated_at IS NOT NULL AND local_synced_at IS NULL;
`;

const EXPECTED_V8_TO_V10_BOOK_COLUMNS = [
  ...V8_BOOK_COLUMNS.map((column) => column.name),
  ...V9_BOOK_COLUMNS.map((column) => column.name),
  'sort_order',
  'min_number',
  'volume_number',
] as const;

const EXPECTED_FINAL_V14_BOOK_COLUMNS = [
  ...EXPECTED_FINAL_V9_BOOK_COLUMNS,
  'sort_order',
  'min_number',
  'volume_number',
  'writers_json',
  'has_cover_image',
] as const;

const EXPECTED_V14_TABLES = [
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
] as const;

const EXPECTED_V14_EXPLICIT_INDEXES = [
  'annotations_book_created_idx',
  'annotations_sync_state_idx',
  'bookmarks_book_saved_idx',
  'bookmarks_sync_state_idx',
  'books_server_file_idx',
  'books_server_title_idx',
  'reading_history_book_saved_idx',
  'shelves_server_kind_idx',
] as const;

const createMigrationAdapter = createSqliteTestAdapter;

function createDatabaseAtVersion(targetVersion: number): DatabaseSync {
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

function createPopulatedV7Database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of migrations.slice(0, 7)) {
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
       format, metadata_refreshed_at, download_path, download_status, file_size, pages,
       pages_read, created_at, last_read_at, remote_available)
      VALUES
        ('srv_active:82:1406', 'srv_active', 1, 82, 188, 1406, 'Vol 3', 'Rawlinson', 'Ancient World',
         'epub', '2026-01-01T00:00:00.000Z', 'books/legacy-vol3.epub', 'available', 1955734, 9,
         3, '2026-01-01T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 1),
        ('srv_active:1:10', 'srv_active', 1, 1, 10, 10, 'Book Ten', 'Author Ten', 'Series One',
         'epub', '2026-01-01T00:00:00.000Z', 'books/srv-active-10.epub', 'available', 20480, 100,
         35, '2026-01-01T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 1),
        ('srv_active:1:11', 'srv_active', 1, 1, 11, 11, 'Book Eleven', 'Author Eleven', 'Series One',
         'epub', '2026-01-01T00:00:00.000Z', NULL, 'none', NULL, 80,
         0, '2026-01-01T00:00:00.000Z', NULL, 1)`,
  ).run();

  db.prepare(
    `INSERT INTO reading_state
      (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, server_updated_at, pending_sync, sync_revision)
      VALUES
        ('srv_active:82:1406', 'epubcfi(/6/2!/4/8)', '//body/DocFragment[1]/body/p[8]', 0.6, '2026-01-05T00:00:00.000Z', '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z', 1, 3),
        ('srv_active:1:10', 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body/p[1]', 0.35, '2026-01-05T00:00:00.000Z', '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z', 1, 2)`,
  ).run();

  db.prepare(
    `INSERT INTO sync_queue
      (book_id, payload_json, attempt_count, created_at, updated_at, revision)
      VALUES
        ('srv_active:82:1406', '{"libraryId":1,"seriesId":82,"volumeId":188,"chapterId":1406,"pageNum":3}', 0, '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 3),
        ('srv_active:1:10', '{"libraryId":1,"seriesId":1,"volumeId":10,"chapterId":10,"pageNum":35}', 0, '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 2)`,
  ).run();

  const insertPref = db.prepare(
    'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
  );
  insertPref.run('uiTheme', 'eink', '2026-01-01T00:00:00.000Z');
  insertPref.run('readerFontScale', '1.15', '2026-01-01T00:00:00.000Z');

  insertPref.run(
    'readerAnnotations:srv_active:82:1406',
    JSON.stringify([
      {
        id: 'ann-vol3',
        cfi: 'epubcfi(/6/2!/4/8/1:0)',
        excerpt: 'Media and Babylon',
        note: 'Primary edition note',
        createdAt: '2026-01-03T00:00:00.000Z',
      },
    ]),
    '2026-01-03T00:00:00.000Z',
  );
  insertPref.run(
    'readerBookmarks:srv_active:82:1406',
    JSON.stringify([
      {
        id: 'bm-vol3',
        cfi: 'epubcfi(/6/2!/4/8)',
        href: 'Text/ch1.xhtml',
        percentage: 0.6,
        label: 'Vol 3 Bookmark',
        savedAt: '2026-01-03T01:00:00.000Z',
      },
    ]),
    '2026-01-03T01:00:00.000Z',
  );
  insertPref.run(
    'readerHistory:srv_active:82:1406',
    JSON.stringify([
      {
        id: 'hist-vol3',
        cfi: 'epubcfi(/6/2!/4/4)',
        href: 'Text/ch1.xhtml',
        percentage: 0.3,
        label: '30% · ch1.xhtml',
        savedAt: '2026-01-03T00:30:00.000Z',
      },
    ]),
    '2026-01-03T00:30:00.000Z',
  );

  insertPref.run(
    'readerAnnotations:srv_active:1:10',
    JSON.stringify([
      {
        id: 'ann-10',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        excerpt: 'Book Ten highlight',
        note: 'Book Ten note',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]),
    '2026-01-02T00:00:00.000Z',
  );
  insertPref.run(
    'readerBookmarks:srv_active:1:10',
    JSON.stringify([
      {
        id: 'bm-10',
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'Text/ch2.xhtml',
        percentage: 0.35,
        label: 'Chapter Two',
        savedAt: '2026-01-02T10:00:00.000Z',
      },
    ]),
    '2026-01-02T10:00:00.000Z',
  );
  insertPref.run(
    'readerHistory:srv_active:1:11',
    JSON.stringify([
      {
        id: 'hist-11-1',
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'Text/ch2.xhtml',
        percentage: 0.2,
        label: '20% · ch2.xhtml',
        savedAt: '2026-01-04T00:00:00.000Z',
      },
      {
        id: 'hist-11-2',
        cfi: 'epubcfi(/6/6!/4/2)',
        href: 'Text/ch3.xhtml',
        percentage: 0.5,
        label: '50% · ch3.xhtml',
        savedAt: '2026-01-05T00:00:00.000Z',
      },
    ]),
    '2026-01-05T00:00:00.000Z',
  );

  insertPref.run(
    'readerAnnotations:srv_deleted:9:99',
    JSON.stringify([
      {
        id: 'orphan-ann',
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'Deleted server highlight',
        note: 'Must not copy',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]),
    '2026-01-01T00:00:00.000Z',
  );
  insertPref.run(
    'readerBookmarks:srv_deleted:9:99',
    JSON.stringify([
      {
        id: 'orphan-bm',
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'ch1.xhtml',
        percentage: 0.1,
        label: 'Orphan bookmark',
        savedAt: '2026-01-01T00:00:00.000Z',
      },
    ]),
    '2026-01-01T00:00:00.000Z',
  );
  insertPref.run(
    'readerHistory:srv_deleted:9:99',
    JSON.stringify([
      {
        id: 'orphan-hist',
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'ch1.xhtml',
        percentage: 0.1,
        label: '10%',
        savedAt: '2026-01-01T00:00:00.000Z',
      },
    ]),
    '2026-01-01T00:00:00.000Z',
  );

  return db;
}

async function runSimpleMigrations(
  adapter: ReturnType<typeof createMigrationAdapter>,
  customMigrations: ReadonlyArray<{ version: number; statements: string }>,
): Promise<void> {
  const current = await adapter.getVersion();
  const currentVersion = current.version ?? 0;
  for (const migration of customMigrations) {
    if (migration.version <= currentVersion) continue;
    await adapter.execute(
      `${migration.statements.trim()}\nPRAGMA user_version = ${migration.version};`,
      true,
    );
  }
}

async function runDownstreamV10AndV11Upgrade(
  adapter: ReturnType<typeof createMigrationAdapter>,
  options: { omitPr328V9?: boolean } = {},
): Promise<void> {
  const current = await adapter.getVersion();
  const currentVersion = current.version ?? 0;
  const tableInfoRows = (await adapter.query("PRAGMA table_info('books')")).values ?? [];
  const existingColumns = new Set(tableInfoRows.map((row) => String(row.name)));

  if (currentVersion < 8) {
    const missingV8 = V8_BOOK_COLUMNS.filter((column) => !existingColumns.has(column.name));
    await adapter.execute(
      [
        ...missingV8.map(
          (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
        ),
        'PRAGMA user_version = 8;',
      ].join('\n'),
      true,
    );
    for (const column of missingV8) existingColumns.add(column.name);
  }

  if (currentVersion < 9 && !options.omitPr328V9) {
    const missingV9 = V9_BOOK_COLUMNS.filter((column) => !existingColumns.has(column.name));
    await adapter.execute(
      [
        ...missingV9.map(
          (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
        ),
        BOOKS_SERVER_FILE_INDEX_SQL,
        'PRAGMA user_version = 9;',
      ].join('\n'),
      true,
    );
    for (const column of missingV9) existingColumns.add(column.name);
  }

  if (currentVersion < 10) {
    const v10Columns = [
      { name: 'sort_order', definition: 'REAL' },
      { name: 'min_number', definition: 'REAL' },
      { name: 'volume_number', definition: 'REAL' },
    ].filter((column) => !existingColumns.has(column.name));
    await adapter.execute(
      [
        ...v10Columns.map(
          (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
        ),
        'PRAGMA user_version = 10;',
      ].join('\n'),
      true,
    );
    for (const column of v10Columns) existingColumns.add(column.name);
  }

  if (currentVersion < STUDY_STORAGE_MIGRATION_VERSION) {
    const missingPreV11 = [
      ...V8_BOOK_COLUMNS,
      ...(options.omitPr328V9 ? [] : V9_BOOK_COLUMNS),
      { name: 'sort_order', definition: 'REAL' },
      { name: 'min_number', definition: 'REAL' },
      { name: 'volume_number', definition: 'REAL' },
    ].filter((column) => !existingColumns.has(column.name));

    const prefRows =
      (
        await adapter.query(
          `SELECT key, value FROM preferences
           WHERE key LIKE 'readerAnnotations:%'
              OR key LIKE 'readerBookmarks:%'
              OR key LIKE 'readerHistory:%'`,
        )
      ).values ?? [];
    const hasSyncProgressColumn = existingColumns.has('sync_progress') || !options.omitPr328V9;
    const activeBookRows =
      (
        await adapter.query(
          existingColumns.has('sync_progress')
            ? `SELECT books.id, books.sync_progress FROM books
               WHERE books.server_id = (
                 SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1
               )`
            : `SELECT books.id, 1 AS sync_progress FROM books
               WHERE books.server_id = (
                 SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1
               )`,
        )
      ).values ?? [];
    const syncEnabledByBookId = new Map<string, boolean>(
      activeBookRows.map((row) => [
        String(row.id),
        hasSyncProgressColumn ? Number(row.sync_progress ?? 1) !== 0 : true,
      ]),
    );

    const copyTasks: capSQLiteSet[] = [];
    for (const row of prefRows) {
      const key = String(row.key);
      const raw = String(row.value);
      const sep = key.indexOf(':');
      if (sep < 0) continue;
      const prefix = key.slice(0, sep);
      const bookId = key.slice(sep + 1);
      const syncEnabled = syncEnabledByBookId.get(bookId);
      if (syncEnabled === undefined) continue;
      const syncState = syncEnabled ? 'pending_create' : 'synced';
      const syncRevision = 1;

      if (prefix === 'readerAnnotations') {
        for (const item of parseAnnotations(raw)) {
          copyTasks.push({
            statement: `INSERT INTO annotations
              (id, book_id, cfi, xpath, ending_xpath, page_number, excerpt, note, created_at, updated_at, sync_state, sync_revision)
              VALUES (?, ?, ?, '//body/DocFragment[1]/body', '//body/DocFragment[1]/body', 0, ?, ?, ?, ?, ?, ?)`,
            values: [
              `${bookId}:${item.id}`,
              bookId,
              item.cfi,
              item.excerpt,
              item.note,
              item.createdAt,
              item.createdAt,
              syncState,
              syncRevision,
            ],
          });
        }
      } else if (prefix === 'readerBookmarks') {
        for (const item of parseBookmarks(raw)) {
          copyTasks.push({
            statement: `INSERT INTO bookmarks
              (id, book_id, cfi, xpath, href, percentage, page_number, label, saved_at, updated_at, sync_state, sync_revision)
              VALUES (?, ?, ?, '//body/DocFragment[1]/body', ?, ?, 0, ?, ?, ?, ?, ?)`,
            values: [
              `${bookId}:${item.id}`,
              bookId,
              item.cfi,
              item.href,
              item.percentage,
              item.label,
              item.savedAt,
              item.savedAt,
              syncState,
              syncRevision,
            ],
          });
        }
      } else if (prefix === 'readerHistory') {
        for (const entry of parseLocationHistory(raw)) {
          copyTasks.push({
            statement: `INSERT INTO reading_history
              (book_id, id, cfi, href, percentage, label, saved_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
            values: [
              bookId,
              entry.id,
              entry.cfi,
              entry.href,
              entry.percentage,
              entry.label,
              entry.savedAt,
            ],
          });
        }
      }
    }

    await adapter.execute(
      [
        ...missingPreV11.map(
          (column) => `ALTER TABLE books ADD COLUMN ${column.name} ${column.definition};`,
        ),
        ...(options.omitPr328V9 ? [] : [BOOKS_SERVER_FILE_INDEX_SQL]),
        PR345_V11_STATEMENTS.trim(),
      ].join('\n'),
      true,
    );
    if (copyTasks.length > 0) {
      await adapter.executeSet(copyTasks, true);
    }
    await adapter.execute(
      `${DELETE_LEGACY_STUDY_PREFERENCES_SQL.trim()}\nPRAGMA user_version = ${STUDY_STORAGE_MIGRATION_VERSION};`,
      true,
    );
  }
}

async function runOrderedDownstreamUpgrade(
  adapter: ReturnType<typeof createMigrationAdapter>,
  options: { omitPr328V9?: boolean; targetVersion?: 14 | 15 } = {},
): Promise<void> {
  const targetVersion = options.targetVersion ?? 14;
  await runDownstreamV10AndV11Upgrade(adapter, options.omitPr328V9 ? { omitPr328V9: true } : {});
  await runSimpleMigrations(adapter, [
    { version: 12, statements: PR432_V12_STATEMENTS },
    { version: 13, statements: PR447_V13_STATEMENTS },
    { version: 14, statements: PR393_V14_STATEMENTS },
    ...(targetVersion >= 15 ? [{ version: 15, statements: PR392_V15_STATEMENTS }] : []),
  ]);
}

function listExplicitIndexNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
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

function listTableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

describe('idempotent v1-to-v9 SQLite schema upgrades and final column set', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  it.each([7, 8, 9])(
    'upgrades a populated database from version %i to version 9 and asserts the exact final column set',
    async (startVersion) => {
      db = createDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: 9 });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V9_BOOK_COLUMNS]);
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );

      // Re-running migrateDatabase at v9 is a clean idempotent no-op.
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: 9 });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V9_BOOK_COLUMNS]);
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
    'upgrades earlier version %i databases cleanly through version 9 with the exact final column set',
    async (startVersion) => {
      db = createDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);

      expect(await adapter.getVersion()).toEqual({ version: 9 });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V9_BOOK_COLUMNS]);
      expect(listColumnNames(db, 'sync_queue')).toContain('revision');
      expect(listColumnNames(db, 'reading_state')).toContain('sync_revision');
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
      );
    },
  );

  it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN when columns already exist in v1..v9', async () => {
    db = createDatabaseAtVersion(1);
    // Pre-add a subset of columns from v2, v4, v6, v7, v8, and v9 before running migrations.
    db.exec(`
      ALTER TABLE books ADD COLUMN pages INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN remote_available INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE sync_queue ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE reading_state ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
    `);

    const adapter = createMigrationAdapter(db);
    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: 9 });
    const finalBookColumns = listColumnNames(db, 'books');
    expect(finalBookColumns).toHaveLength(EXPECTED_FINAL_V9_BOOK_COLUMNS.length);
    expect(new Set(finalBookColumns)).toEqual(new Set(EXPECTED_FINAL_V9_BOOK_COLUMNS));
    expect(finalBookColumns.filter((name) => name === 'remote_file_size')).toHaveLength(1);
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
  });
});

describe('sequenced v7-to-v11 SQLite schema upgrades across #330 (v8), #328 (v9), #339 (v10), and #345 (v11)', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  function attachLegacyPreferenceDeleteGuard(targetDb: DatabaseSync): void {
    targetDb.exec(`
      CREATE TRIGGER assert_study_rows_copied_before_preference_delete
      BEFORE DELETE ON preferences
      WHEN OLD.key LIKE 'readerAnnotations:%'
        OR OLD.key LIKE 'readerBookmarks:%'
        OR OLD.key LIKE 'readerHistory:%'
      BEGIN
        SELECT CASE
          WHEN (SELECT COUNT(*) FROM annotations) < 2
            OR (SELECT COUNT(*) FROM bookmarks) < 2
            OR (SELECT COUNT(*) FROM reading_history) < 3
          THEN RAISE(ABORT, 'legacy study preference deleted before relational copy completed')
        END;
      END;
    `);
  }

  function assertCompleteV11Schema(targetDb: DatabaseSync): void {
    const bookColumns = listColumnNames(targetDb, 'books');
    for (const column of EXPECTED_V8_TO_V10_BOOK_COLUMNS) {
      expect(bookColumns).toContain(column);
    }
    expect(bookColumns.filter((name) => name === 'remote_file_size')).toHaveLength(1);
    expect(listIndexNames(targetDb, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
    expect(listTableNames(targetDb)).toEqual(
      expect.arrayContaining(['annotations', 'bookmarks', 'reading_history']),
    );
    expect(targetDb.prepare('SELECT key, value FROM preferences ORDER BY key ASC').all()).toEqual([
      { key: 'readerFontScale', value: '1.15' },
      { key: 'uiTheme', value: 'eink' },
    ]);
  }

  it('upgrades populated v7 databases with a legacy #328-only v8 shape through v9, v10, and v11 without duplicate columns or data loss', async () => {
    // Path A: legacy #328-only v8 -> #328 v9 migrateDatabase -> #339 v10 -> #345 v11
    const orderADb = createPopulatedV7Database();
    try {
      const adapter = createMigrationAdapter(orderADb);
      await runSimpleMigrations(adapter, [
        ...migrations.slice(0, 7),
        { version: 8, statements: LEGACY_PR328_ONLY_V8_STATEMENTS },
      ]);
      expect(await adapter.getVersion()).toEqual({ version: 8 });
      orderADb
        .prepare(
          `UPDATE books
           SET file_id = 2114, file_name = 'pg16163-images-3.epub', remote_file_size = 1955734,
               chapter_epub_index = 0, multi_file_chapter = 1, sync_progress = 1
           WHERE id = 'srv_active:82:1406'`,
        )
        .run();

      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: 9 });
      expect(new Set(listColumnNames(orderADb, 'books'))).toEqual(
        new Set(EXPECTED_FINAL_V9_BOOK_COLUMNS),
      );
      orderADb
        .prepare(
          `UPDATE books
           SET downloaded_bytes = 1955734, downloaded_pages = 5, chapter_key = 'number:3'
           WHERE id = 'srv_active:82:1406'`,
        )
        .run();

      await runSimpleMigrations(adapter, [{ version: 10, statements: PR339_V10_STATEMENTS }]);
      expect(await adapter.getVersion()).toEqual({ version: 10 });
      orderADb
        .prepare(
          `UPDATE books SET sort_order = 3, min_number = 3, volume_number = 3
           WHERE id = 'srv_active:82:1406'`,
        )
        .run();

      attachLegacyPreferenceDeleteGuard(orderADb);
      await runDownstreamV10AndV11Upgrade(adapter);
      await migrateDatabase(adapter);

      expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
      assertCompleteV11Schema(orderADb);
      expect(readBook(orderADb, 'srv_active:82:1406')).toMatchObject({
        download_path: 'books/legacy-vol3.epub',
        download_status: 'available',
        file_size: 1955734,
        file_id: 2114,
        file_name: 'pg16163-images-3.epub',
        remote_file_size: 1955734,
        downloaded_bytes: 1955734,
        downloaded_pages: 5,
        chapter_key: 'number:3',
        multi_file_chapter: 1,
        sync_progress: 1,
        sort_order: 3,
        min_number: 3,
        volume_number: 3,
        pages_read: 3,
      });
      expect(orderADb.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({
        total: 2,
      });
      expect(orderADb.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({
        total: 2,
      });
      expect(orderADb.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
        total: 3,
      });
    } finally {
      orderADb.close();
    }

    // Path B: legacy #328-only v8 -> #339 v10 -> #345 v11 -> #328 migrateDatabase heals missing #330 v8 columns at v11
    db = createPopulatedV7Database();
    const adapterB = createMigrationAdapter(db);
    await runSimpleMigrations(adapterB, [
      ...migrations.slice(0, 7),
      { version: 8, statements: LEGACY_PR328_ONLY_V8_STATEMENTS },
    ]);
    db.prepare(
      `UPDATE books
       SET file_id = 2114, file_name = 'pg16163-images-3.epub', remote_file_size = 1955734,
           multi_file_chapter = 1, sync_progress = 1
       WHERE id = 'srv_active:82:1406'`,
    ).run();
    await runSimpleMigrations(adapterB, [{ version: 10, statements: PR339_V10_STATEMENTS }]);
    db.prepare(
      `UPDATE books SET sort_order = 3, min_number = 3, volume_number = 3
       WHERE id = 'srv_active:82:1406'`,
    ).run();

    attachLegacyPreferenceDeleteGuard(db);
    await runSimpleMigrations(adapterB, [
      {
        version: STUDY_STORAGE_MIGRATION_VERSION,
        statements: `${PR345_V11_STATEMENTS}\nINSERT INTO annotations (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at, sync_state, sync_revision) VALUES ('srv_active:82:1406:ann-vol3', 'srv_active:82:1406', 'epubcfi(/6/2!/4/8/1:0)', '//body/DocFragment[1]/body', 'Media and Babylon', 'Primary edition note', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'pending_create', 1), ('srv_active:1:10:ann-10', 'srv_active:1:10', 'epubcfi(/6/4!/4/2/1:0)', '//body/DocFragment[2]/body', 'Book Ten highlight', 'Book Ten note', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'pending_create', 1);\nINSERT INTO bookmarks (id, book_id, cfi, xpath, href, percentage, label, saved_at, updated_at, sync_state, sync_revision) VALUES ('srv_active:82:1406:bm-vol3', 'srv_active:82:1406', 'epubcfi(/6/2!/4/8)', '//body/DocFragment[1]/body', 'Text/ch1.xhtml', 0.6, 'Vol 3 Bookmark', '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z', 'pending_create', 1), ('srv_active:1:10:bm-10', 'srv_active:1:10', 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body', 'Text/ch2.xhtml', 0.35, 'Chapter Two', '2026-01-02T10:00:00.000Z', '2026-01-02T10:00:00.000Z', 'pending_create', 1);\nINSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at) VALUES ('srv_active:82:1406', 'hist-vol3', 'epubcfi(/6/2!/4/4)', 'Text/ch1.xhtml', 0.3, '30% · ch1.xhtml', '2026-01-03T00:30:00.000Z'), ('srv_active:1:11', 'hist-11-1', 'epubcfi(/6/4!/4/2)', 'Text/ch2.xhtml', 0.2, '20% · ch2.xhtml', '2026-01-04T00:00:00.000Z'), ('srv_active:1:11', 'hist-11-2', 'epubcfi(/6/6!/4/2)', 'Text/ch3.xhtml', 0.5, '50% · ch3.xhtml', '2026-01-05T00:00:00.000Z');\n${DELETE_LEGACY_STUDY_PREFERENCES_SQL}`,
      },
    ]);
    expect(await adapterB.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    expect(listColumnNames(db, 'books')).not.toContain('downloaded_bytes');

    // Running #328's migrateDatabase at v11 reconciles missing #330 v8 columns without downgrading user_version.
    await migrateDatabase(adapterB);
    await migrateDatabase(adapterB);

    expect(await adapterB.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    assertCompleteV11Schema(db);
    expect(readBook(db, 'srv_active:82:1406')).toMatchObject({
      file_id: 2114,
      file_name: 'pg16163-images-3.epub',
      remote_file_size: 1955734,
      sort_order: 3,
      min_number: 3,
      volume_number: 3,
    });
  });

  it('upgrades populated v7 databases through #330 v8 -> #328 v9 -> #339 v10 -> #345 v11 and preserves v8/v9/v10/v11 data across multi-EPUB re-keying', async () => {
    const multiEpubBooks: BookRecord[] = [
      {
        id: 'srv_active:82:1406:2114',
        serverId: 'srv_active',
        libraryId: 1,
        seriesId: 82,
        volumeId: 188,
        chapterId: 1406,
        fileId: 2114,
        fileName: 'pg16163-images-3.epub',
        title: 'Vol 3 (pg16163-images-3)',
        author: 'Rawlinson',
        series: 'Ancient World',
        descriptionHtml: null,
        format: 'epub',
        pages: 5,
        pagesRead: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastReadAt: '2026-01-02T00:00:00.000Z',
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 1955734,
        remoteFileSize: 1955734,
        chapterEpubIndex: 0,
        multiFileChapter: true,
        syncProgress: true,
      },
      {
        id: 'srv_active:82:1406:2115',
        serverId: 'srv_active',
        libraryId: 1,
        seriesId: 82,
        volumeId: 188,
        chapterId: 1406,
        fileId: 2115,
        fileName: 'vol3-secondary.epub',
        title: 'Vol 3 (vol3-secondary)',
        author: 'Rawlinson',
        series: 'Ancient World',
        descriptionHtml: null,
        format: 'epub',
        pages: 4,
        pagesRead: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 2169759,
        remoteFileSize: 2169759,
        chapterEpubIndex: 1,
        multiFileChapter: true,
        syncProgress: false,
      },
    ];

    // Canonical sequence: #330 v8 -> #328 v9 migrateDatabase + multi-EPUB reconcile -> #339 v10 -> #345 v11
    const orderADb = createPopulatedV7Database();
    try {
      const adapter = createMigrationAdapter(orderADb);
      await runSimpleMigrations(adapter, [
        ...migrations.slice(0, 7),
        { version: 8, statements: PR330_V8_STATEMENTS },
      ]);
      expect(await adapter.getVersion()).toEqual({ version: 8 });
      orderADb
        .prepare(
          `UPDATE books
           SET remote_file_size = 1955734, downloaded_bytes = 1955734, downloaded_pages = 5, chapter_key = 'number:3'
           WHERE id = 'srv_active:82:1406'`,
        )
        .run();

      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: 9 });
      expect(listColumnNames(orderADb, 'books')).toEqual([...EXPECTED_FINAL_V9_BOOK_COLUMNS]);
      expect(listIndexNames(orderADb, 'books')).toContain('books_server_file_idx');

      await reconcileBooksInTransaction(adapter, 'srv_active', multiEpubBooks, undefined, true);
      expect(readBook(orderADb, 'srv_active:82:1406')).toBeUndefined();
      expect(readBook(orderADb, 'srv_active:82:1406:2114')).toMatchObject({
        file_id: 2114,
        download_path: 'books/legacy-vol3.epub',
        download_status: 'available',
        file_size: 1955734,
        remote_file_size: 1955734,
        downloaded_bytes: 1955734,
        downloaded_pages: 5,
        chapter_key: 'number:3',
        pages_read: 3,
      });

      attachLegacyPreferenceDeleteGuard(orderADb);
      await runDownstreamV10AndV11Upgrade(adapter);
      expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
      assertCompleteV11Schema(orderADb);
      expect(
        orderADb
          .prepare('SELECT book_id, excerpt FROM annotations WHERE book_id = ?')
          .get('srv_active:82:1406:2114'),
      ).toEqual({
        book_id: 'srv_active:82:1406:2114',
        excerpt: 'Media and Babylon',
      });
      expect(
        orderADb
          .prepare('SELECT book_id, label FROM bookmarks WHERE book_id = ?')
          .get('srv_active:82:1406:2114'),
      ).toEqual({
        book_id: 'srv_active:82:1406:2114',
        label: 'Vol 3 Bookmark',
      });
      expect(
        orderADb
          .prepare('SELECT book_id, id FROM reading_history WHERE book_id = ?')
          .get('srv_active:82:1406:2114'),
      ).toEqual({
        book_id: 'srv_active:82:1406:2114',
        id: 'hist-vol3',
      });
    } finally {
      orderADb.close();
    }

    // Recovery sequence: v11 DB missing #328 v9 columns -> #328 migrateDatabase + multi-EPUB reconcile at v11
    db = createPopulatedV7Database();
    const adapterB = createMigrationAdapter(db);
    await runDownstreamV10AndV11Upgrade(adapterB, { omitPr328V9: true });
    expect(await adapterB.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    expect(listColumnNames(db, 'books')).not.toContain('file_id');

    db.prepare(
      `UPDATE books
       SET remote_file_size = 1955734, downloaded_bytes = 1955734, downloaded_pages = 5,
           chapter_key = 'number:3', sort_order = 3, min_number = 3, volume_number = 3
       WHERE id = 'srv_active:82:1406'`,
    ).run();

    await migrateDatabase(adapterB);
    await migrateDatabase(adapterB);
    expect(await adapterB.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    assertCompleteV11Schema(db);

    await reconcileBooksInTransaction(adapterB, 'srv_active', multiEpubBooks, undefined, true);
    expect(readBook(db, 'srv_active:82:1406')).toBeUndefined();
    expect(readBook(db, 'srv_active:82:1406:2114')).toMatchObject({
      file_id: 2114,
      file_name: 'pg16163-images-3.epub',
      download_path: 'books/legacy-vol3.epub',
      download_status: 'available',
      file_size: 1955734,
      remote_file_size: 1955734,
      downloaded_bytes: 1955734,
      downloaded_pages: 5,
      chapter_key: 'number:3',
      sort_order: 3,
      min_number: 3,
      volume_number: 3,
      pages_read: 3,
    });
    expect(
      db
        .prepare('SELECT cfi, sync_revision FROM reading_state WHERE book_id = ?')
        .get('srv_active:82:1406:2114'),
    ).toEqual({
      cfi: 'epubcfi(/6/2!/4/8)',
      sync_revision: 3,
    });
    expect(
      db
        .prepare('SELECT revision FROM sync_queue WHERE book_id = ?')
        .get('srv_active:82:1406:2114'),
    ).toEqual({ revision: 3 });
    expect(
      db
        .prepare('SELECT book_id, excerpt FROM annotations WHERE book_id = ?')
        .get('srv_active:82:1406:2114'),
    ).toEqual({
      book_id: 'srv_active:82:1406:2114',
      excerpt: 'Media and Babylon',
    });
    expect(
      db
        .prepare('SELECT book_id, label FROM bookmarks WHERE book_id = ?')
        .get('srv_active:82:1406:2114'),
    ).toEqual({
      book_id: 'srv_active:82:1406:2114',
      label: 'Vol 3 Bookmark',
    });
    expect(
      db
        .prepare('SELECT book_id, id FROM reading_history WHERE book_id = ?')
        .get('srv_active:82:1406:2114'),
    ).toEqual({
      book_id: 'srv_active:82:1406:2114',
      id: 'hist-vol3',
    });
  });

  it('upgrades populated v7 databases cleanly through v9 and downstream v10/v11 migrations', async () => {
    const firstOrderDb = createPopulatedV7Database();
    try {
      const adapter = createMigrationAdapter(firstOrderDb);
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: 9 });
      expect(listColumnNames(firstOrderDb, 'books')).toEqual([...EXPECTED_FINAL_V9_BOOK_COLUMNS]);

      attachLegacyPreferenceDeleteGuard(firstOrderDb);
      await runDownstreamV10AndV11Upgrade(adapter);

      expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
      assertCompleteV11Schema(firstOrderDb);
      expect(firstOrderDb.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({
        total: 2,
      });
      expect(firstOrderDb.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({
        total: 2,
      });
      expect(firstOrderDb.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
        total: 3,
      });
    } finally {
      firstOrderDb.close();
    }

    db = createPopulatedV7Database();
    const adapter2 = createMigrationAdapter(db);
    attachLegacyPreferenceDeleteGuard(db);
    await runDownstreamV10AndV11Upgrade(adapter2);
    await migrateDatabase(adapter2);

    expect(await adapter2.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    assertCompleteV11Schema(db);
  });
});

describe('idempotent v8 and v9 schema upgrades across earlier versions', () => {
  let db: DatabaseSync;

  afterEach(() => db.close());

  const EXPECTED_V9_BOOK_COLUMNS = [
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

  function readTableColumnNames(target: DatabaseSync, table: string): string[] {
    return (target.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map(
      (col) => col.name,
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
      if (version >= 8) {
        target
          .prepare(
            `UPDATE books
              SET remote_file_size=512000, downloaded_bytes=512000, downloaded_pages=200,
                  chapter_key='isbn:9780441172719'
              WHERE id='primary:42:100'`,
          )
          .run();
      }
    }
    return target;
  }

  it.each([7, 8, 9, 0, 1, 2, 3, 4, 5, 6])(
    'upgrades a database from v%i to v9 and produces the exact final column set',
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
      // Re-running migrateDatabase at v9 must also be idempotent.
      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V9_MIGRATION_VERSION);
      if (startVersion < V9_MIGRATION_VERSION) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      } else {
        expect(queriedStatements).toEqual([]);
      }

      const booksColumns = readTableColumnNames(db, 'books');
      expect(booksColumns).toEqual(EXPECTED_V9_BOOK_COLUMNS);
      expect(booksColumns.filter((col) => col === 'remote_file_size')).toHaveLength(1);
      for (const col of [...V8_BOOK_COLUMNS, ...V9_BOOK_COLUMNS]) {
        expect(booksColumns).toContain(col.name);
      }
      expect(readTableColumnNames(db, 'reading_state')).toEqual(EXPECTED_READING_STATE_COLUMNS);
      expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
      expect(readTableColumnNames(db, 'preferences')).toEqual(['key', 'value', 'updated_at']);

      if (startVersion >= 1) {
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
        expect(db.prepare('SELECT book_id FROM reading_state').all()).toEqual([
          { book_id: 'primary:42:101' },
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
    expect(retriedVersion).toBe(V9_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V9_BOOK_COLUMNS);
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

  it('defines exactly one v9 migration without duplicate remote_file_size and preserves downstream has_cover_image across fileId re-keying', async () => {
    expect(migrations.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(migrations.filter((m) => m.version === 9)).toHaveLength(1);
    expect(migrations[8]!.statements).not.toContain('remote_file_size');

    db = createDatabaseAtVersion(8);
    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: 9 });

    // Replay the ordered downstream chain (#339 v10 -> #345 v11 -> #432 v12 -> #447 v13 -> #393 v14)
    // and verify multi-EPUB fileId re-keying + migrateDatabase preserve has_cover_image and all v10-v14 columns.
    await runOrderedDownstreamUpgrade(adapter, { targetVersion: 14 });
    db.prepare("UPDATE books SET has_cover_image = 0 WHERE id = 'primary:42:100'").run();

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: 14 });

    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        {
          id: 'primary:42:100:3001',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 42,
          volumeId: 10,
          chapterId: 100,
          fileId: 3001,
          fileName: 'dune-primary.epub',
          title: 'Dune (dune-primary)',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          descriptionHtml: '<p>Arrakis</p>',
          format: 'epub',
          pages: 200,
          pagesRead: 120,
          createdAt: '2026-08-01T00:00:00.000Z',
          lastReadAt: '2026-08-01T00:00:00.000Z',
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 512000,
          remoteFileSize: 512000,
          chapterEpubIndex: 0,
          multiFileChapter: true,
          syncProgress: true,
        },
        {
          id: 'primary:42:100:3002',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 42,
          volumeId: 10,
          chapterId: 100,
          fileId: 3002,
          fileName: 'dune-appendix.epub',
          title: 'Dune (dune-appendix)',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          descriptionHtml: '<p>Appendix</p>',
          format: 'epub',
          pages: 40,
          pagesRead: 0,
          createdAt: '2026-08-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 128000,
          remoteFileSize: 128000,
          chapterEpubIndex: 1,
          multiFileChapter: true,
          syncProgress: false,
        },
      ],
      '2026-08-03T00:00:00.000Z',
    );

    expect(readBook(db, 'primary:42:100')).toBeUndefined();
    expect(readBook(db, 'primary:42:100:3001')).toMatchObject({
      file_id: 3001,
      download_path: 'books/dune-1.epub',
      has_cover_image: 0,
      pages_read: 120,
    });
  });

  it.each([
    {
      name: 'v7 with pre-existing remote_file_size',
      setup: (target: DatabaseSync) => {
        target.exec('ALTER TABLE books ADD COLUMN remote_file_size INTEGER;');
        target.prepare("UPDATE books SET remote_file_size=512000 WHERE id='primary:42:100'").run();
      },
    },
    {
      name: 'v7 with all v8 columns already present',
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
      name: 'v7 with pre-existing remote_file_size and downloaded_bytes',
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
    },
  ])('checks PRAGMA table_info idempotently when upgrading $name', async ({ setup }) => {
    db = createDatabaseAtVersion(7);
    setup(db);
    const adapter = createSqliteTestAdapter(db);

    await migrateDatabase(adapter);

    const userVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(userVersion).toBe(V9_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_V9_BOOK_COLUMNS);
    expect(
      db.prepare("SELECT remote_file_size FROM books WHERE id='primary:42:100'").get(),
    ).toEqual({ remote_file_size: 512000 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});

describe('populated cumulative migration chain across #330 (v8) -> #328 (v9) -> #339 (v10) -> #345 (v11) -> #432 (v12) -> #447 (v13) -> #393 (v14) -> #392 (v15)', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  function assertCompleteIntegratedV14Schema(
    targetDb: DatabaseSync,
    expectedVersion: 14 | 15 = 14,
  ): void {
    const userVersion = Number(
      (targetDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(userVersion).toBe(expectedVersion);
    expect(listTableNames(targetDb)).toEqual([...EXPECTED_V14_TABLES]);
    expect(listExplicitIndexNames(targetDb)).toEqual([...EXPECTED_V14_EXPLICIT_INDEXES]);

    const bookColumns = listColumnNames(targetDb, 'books');
    expect(bookColumns).toEqual([...EXPECTED_FINAL_V14_BOOK_COLUMNS]);
    expect(bookColumns.filter((name) => name === 'remote_file_size')).toHaveLength(1);

    expect(listColumnNames(targetDb, 'sync_queue')).toEqual([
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
    ]);
    expect(listColumnNames(targetDb, 'reading_state')).toEqual([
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
      ...(expectedVersion >= 15 ? ['local_synced_at'] : []),
    ]);
    expect(listColumnNames(targetDb, 'server_libraries')).toEqual([
      'server_id',
      'library_id',
      'name',
      'library_type',
    ]);
    expect(listColumnNames(targetDb, 'shelves')).toEqual([
      'id',
      'server_id',
      'kind',
      'remote_id',
      'title',
      'promoted',
      'sort_order',
      'updated_at',
    ]);
    expect(listColumnNames(targetDb, 'shelf_items')).toEqual([
      'shelf_id',
      'item_order',
      'series_id',
      'chapter_id',
    ]);
    expect(targetDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  }

  function createMultiEpubChapterBooks(order: 'normal' | 'reversed' = 'normal'): BookRecord[] {
    const series = normalizeSeriesPage([
      {
        id: 82,
        libraryId: 1,
        name: 'Ancient World',
        format: 3,
        pages: 9,
        pagesRead: 3,
        created: '2026-01-01T00:00:00.000Z',
      },
    ])[0]!;
    const file2114 = {
      id: 2114,
      fileName: '/library/Ancient World/pg16163-images-3.epub',
      pages: 5,
      bytes: 1955734,
      format: 3,
      extension: '.epub',
    };
    const file2115 = {
      id: 2115,
      fileName: '/library/Ancient World/vol3-secondary.epub',
      pages: 4,
      bytes: 2169759,
      format: 3,
      extension: '.epub',
    };
    const detail = normalizeSeriesDetail({
      chapters: [
        {
          id: 1406,
          volumeId: 188,
          number: '3',
          range: '3',
          title: 'Vol 3',
          titleName: 'Vol 3',
          pages: 9,
          pagesRead: 3,
          lastReadingProgressUtc: '2026-01-05T00:00:00.000Z',
          hasMultipleFiles: true,
          writers: [{ id: 1, name: 'Rawlinson' }],
          files: order === 'normal' ? [file2114, file2115] : [file2115, file2114],
        },
      ],
    });
    return mapSeriesToBooks('srv_active', series, detail);
  }

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    'replays populated v%i databases through #328 v9 and ordered v10 -> v11 -> v12 -> v13 -> v14 -> v15 migrations',
    async (startVersion) => {
      db = new DatabaseSync(':memory:');
      db.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations) {
        if (migration.version > startVersion) break;
        db.exec(migration.statements);
        db.exec(`PRAGMA user_version = ${migration.version};`);
      }

      if (startVersion >= 1) {
        const ts = '2026-01-05T00:00:00.000Z';
        db.prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES ('srv_active', 'Active Kavita', 'https://active.example', 'cred', '0.8.8', ?)`,
        ).run(ts);
        db.prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             format, metadata_refreshed_at, download_path, download_status, file_size)
            VALUES ('srv_active:82:1406', 'srv_active', 1, 82, 188, 1406, 'Vol 3', 'Rawlinson',
             'Ancient World', 'epub', ?, 'books/legacy-vol3.epub', 'available', 1955734)`,
        ).run(ts);
        db.prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, pending_sync)
            VALUES ('srv_active:82:1406', 'epubcfi(/6/2!/4/8)', '//body/DocFragment[1]/body/p[8]', 0.6, ?, '2026-01-04T00:00:00.000Z', 1)`,
        ).run(ts);
        if (startVersion >= 3) {
          db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
            'readerBookmarks:srv_active:82:1406',
            JSON.stringify([
              {
                id: 'bm-vol3',
                cfi: 'epubcfi(/6/2!/4/8)',
                href: 'Text/ch1.xhtml',
                percentage: 0.6,
                label: 'Vol 3 Bookmark',
                savedAt: ts,
              },
            ]),
            ts,
          );
        }
        if (startVersion >= 8) {
          db.prepare(
            `UPDATE books
               SET remote_file_size = 1955734, downloaded_bytes = 1955734,
                   downloaded_pages = 9, chapter_key = 'number:3'
             WHERE id = 'srv_active:82:1406'`,
          ).run();
        }
        if (startVersion >= 9) {
          db.prepare(
            `UPDATE books
               SET file_id = 2114, file_name = 'pg16163-images-3.epub',
                   chapter_epub_index = 0, multi_file_chapter = 1, sync_progress = 1
             WHERE id = 'srv_active:82:1406'`,
          ).run();
        }
      }

      const adapter = createMigrationAdapter(db);
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V9_MIGRATION_VERSION });

      await runOrderedDownstreamUpgrade(adapter, { targetVersion: 14 });
      await migrateDatabase(adapter);
      assertCompleteIntegratedV14Schema(db, 14);

      await runSimpleMigrations(adapter, [{ version: 15, statements: PR392_V15_STATEMENTS }]);
      await migrateDatabase(adapter);
      assertCompleteIntegratedV14Schema(db, 15);

      if (startVersion >= 1) {
        expect(
          db
            .prepare('SELECT local_synced_at FROM reading_state WHERE book_id = ?')
            .get('srv_active:82:1406'),
        ).toEqual({ local_synced_at: '2026-01-04T00:00:00.000Z' });
      }
      if (startVersion >= 3) {
        expect(
          db
            .prepare('SELECT id, sync_state, sync_revision FROM bookmarks WHERE book_id = ?')
            .get('srv_active:82:1406'),
        ).toEqual({
          id: 'srv_active:82:1406:bm-vol3',
          sync_state: 'pending_create',
          sync_revision: 1,
        });
      }
    },
  );

  it('preserves v9 multi-EPUB primary and secondary local state when replaying v10 -> v11 -> v12 -> v13 -> v14 -> v15 and reversing chapter.files order', async () => {
    db = createPopulatedV7Database();
    const adapter = createMigrationAdapter(db);

    // Step 1: Landed #330 v8 with populated download baseline and chapter_key.
    await runSimpleMigrations(adapter, [
      ...migrations.slice(0, 7),
      { version: 8, statements: PR330_V8_STATEMENTS },
    ]);
    db.prepare(
      `UPDATE books
         SET remote_file_size = 1955734, downloaded_bytes = 1955734,
             downloaded_pages = 5, chapter_key = 'number:3'
       WHERE id = 'srv_active:82:1406'`,
    ).run();

    // Step 2: #328 v9 migration + multi-EPUB chapter expansion.
    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: 9 });
    await reconcileBooksInTransaction(
      adapter,
      'srv_active',
      createMultiEpubChapterBooks('normal'),
      '2026-01-06T00:00:00.000Z',
      true,
    );
    expect(readBook(db, 'srv_active:82:1406')).toBeUndefined();

    // Populate local reading state + legacy study preferences on the secondary EPUB (sync_progress = 0)
    // before v11 runs so v11 migrates both primary (pending_create) and secondary (synced local-only) study rows.
    db.prepare(
      `UPDATE books
         SET download_path = 'books/vol3-secondary.epub', download_status = 'available',
             downloaded_bytes = 2169759, downloaded_pages = 4, pages_read = 2
       WHERE id = 'srv_active:82:1406:2115'`,
    ).run();
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, pending_sync, sync_revision)
        VALUES ('srv_active:82:1406:2115', 'epubcfi(/6/4!/4/6)', '//body/DocFragment[2]/body/p[3]', 0.5,
                '2026-01-06T01:00:00.000Z', NULL, 0, 0)`,
    ).run();
    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    insertPref.run(
      'readerAnnotations:srv_active:82:1406:2115',
      JSON.stringify([
        {
          id: 'ann-sec',
          cfi: 'epubcfi(/6/4!/4/6/1:0)',
          excerpt: 'Secondary companion note',
          note: 'Device-only highlight',
          createdAt: '2026-01-06T01:05:00.000Z',
        },
      ]),
      '2026-01-06T01:05:00.000Z',
    );
    insertPref.run(
      'readerBookmarks:srv_active:82:1406:2115',
      JSON.stringify([
        {
          id: 'bm-sec',
          cfi: 'epubcfi(/6/4!/4/6)',
          href: 'Text/companion.xhtml',
          percentage: 0.5,
          label: 'Companion Bookmark',
          savedAt: '2026-01-06T01:06:00.000Z',
        },
      ]),
      '2026-01-06T01:06:00.000Z',
    );
    insertPref.run(
      'readerHistory:srv_active:82:1406:2115',
      JSON.stringify([
        {
          id: 'hist-sec',
          cfi: 'epubcfi(/6/4!/4/2)',
          href: 'Text/companion.xhtml',
          percentage: 0.25,
          label: '25% · companion.xhtml',
          savedAt: '2026-01-06T01:02:00.000Z',
        },
      ]),
      '2026-01-06T01:02:00.000Z',
    );

    // Step 3: Replay #339 v10 -> #345 v11 -> #432 v12 -> #447 v13 -> #393 v14 and populate each layer.
    await runOrderedDownstreamUpgrade(adapter, { targetVersion: 14 });
    assertCompleteIntegratedV14Schema(db, 14);

    // Verify #345 v11 differentiated primary (sync_progress = 1) vs secondary (sync_progress = 0) EPUB study rows.
    expect(
      db
        .prepare('SELECT book_id, sync_state, sync_revision FROM annotations ORDER BY book_id ASC')
        .all(),
    ).toEqual([
      { book_id: 'srv_active:1:10', sync_state: 'pending_create', sync_revision: 1 },
      { book_id: 'srv_active:82:1406:2114', sync_state: 'pending_create', sync_revision: 1 },
      { book_id: 'srv_active:82:1406:2115', sync_state: 'synced', sync_revision: 1 },
    ]);
    expect(
      db
        .prepare('SELECT book_id, sync_state, sync_revision FROM bookmarks ORDER BY book_id ASC')
        .all(),
    ).toEqual([
      { book_id: 'srv_active:1:10', sync_state: 'pending_create', sync_revision: 1 },
      { book_id: 'srv_active:82:1406:2114', sync_state: 'pending_create', sync_revision: 1 },
      { book_id: 'srv_active:82:1406:2115', sync_state: 'synced', sync_revision: 1 },
    ]);
    expect(db.prepare('SELECT key, value FROM preferences ORDER BY key ASC').all()).toEqual([
      { key: 'readerFontScale', value: '1.15' },
      { key: 'uiTheme', value: 'eink' },
    ]);

    // Populate v10/v12/v13/v14 columns and tables on the integrated v14 database.
    db.prepare(
      `UPDATE books
         SET sort_order = 3, min_number = 3, volume_number = 188,
             writers_json = '["Rawlinson"]', has_cover_image = 1
       WHERE chapter_id = 1406`,
    ).run();
    db.prepare(
      `INSERT INTO server_libraries (server_id, library_id, name, library_type)
       VALUES ('srv_active', 1, 'Ancient History', 2)`,
    ).run();
    db.prepare(
      `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
       VALUES ('srv_active:collection:7', 'srv_active', 'collection', 7, 'Classics', 1, 0, '2026-01-06T02:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
       VALUES ('srv_active:collection:7', 0, 82, 1406)`,
    ).run();
    db.prepare(
      `UPDATE sync_queue
         SET last_error_key = 'sync.error.unreachable', last_error_params = '{"retryInSec":30}'
       WHERE book_id = 'srv_active:82:1406:2114'`,
    ).run();

    // Step 4: Re-reconcile at v14 with reversed chapter.files order ([2115, 2114]) and re-run migrateDatabase.
    const reversedSnapshot = createMultiEpubChapterBooks('reversed');
    expect(reversedSnapshot.map((book) => book.fileId)).toEqual([2115, 2114]);
    await reconcileBooksInTransaction(
      adapter,
      'srv_active',
      reversedSnapshot,
      '2026-01-07T00:00:00.000Z',
      true,
      '2026-01-07T00:00:00.000Z',
    );
    await migrateDatabase(adapter);
    assertCompleteIntegratedV14Schema(db, 14);

    expect(readBook(db, 'srv_active:82:1406:2114')).toMatchObject({
      file_id: 2114,
      file_name: 'pg16163-images-3.epub',
      download_path: 'books/legacy-vol3.epub',
      downloaded_bytes: 1955734,
      downloaded_pages: 5,
      pages_read: 3,
      chapter_key: 'number:3',
      chapter_epub_index: 0,
      multi_file_chapter: 1,
      sync_progress: 1,
      sort_order: 3,
      min_number: 3,
      volume_number: 188,
      writers_json: '["Rawlinson"]',
      has_cover_image: 1,
    });
    expect(readBook(db, 'srv_active:82:1406:2115')).toMatchObject({
      file_id: 2115,
      file_name: 'vol3-secondary.epub',
      download_path: 'books/vol3-secondary.epub',
      downloaded_bytes: 2169759,
      downloaded_pages: 4,
      pages_read: 2,
      chapter_key: 'number:3',
      chapter_epub_index: 1,
      multi_file_chapter: 1,
      sync_progress: 0,
      sort_order: 3,
      min_number: 3,
      volume_number: 188,
      writers_json: '["Rawlinson"]',
      has_cover_image: 1,
    });
    expect(db.prepare('SELECT * FROM shelf_items').all()).toEqual([
      {
        shelf_id: 'srv_active:collection:7',
        item_order: 0,
        series_id: 82,
        chapter_id: 1406,
      },
    ]);

    // Step 5: Replay #392 v15 on top and verify reading_state.local_synced_at backfill + migrateDatabase idempotency.
    await runSimpleMigrations(adapter, [{ version: 15, statements: PR392_V15_STATEMENTS }]);
    await migrateDatabase(adapter);
    assertCompleteIntegratedV14Schema(db, 15);
    expect(
      db
        .prepare(
          'SELECT book_id, local_synced_at FROM reading_state WHERE book_id LIKE ? ORDER BY book_id ASC',
        )
        .all('srv_active:82:1406:%'),
    ).toEqual([
      { book_id: 'srv_active:82:1406:2114', local_synced_at: '2026-01-04T00:00:00.000Z' },
      { book_id: 'srv_active:82:1406:2115', local_synced_at: null },
    ]);
  });

  it('verifies #328 v9 file mapping, fileId replacement eviction, lineage remaps, and study-row retention after v10 through v14 are integrated', async () => {
    db = createPopulatedV7Database();
    const adapter = createMigrationAdapter(db);

    // Build a fully populated v14 database through the exact ordered chain (#330 v8 -> #328 v9 -> #339 v10 -> #345 v11 -> #432 v12 -> #447 v13 -> #393 v14)
    // while legacy pre-v9 rows still have file_id = NULL prior to their first multi-file Kavita refresh.
    await runSimpleMigrations(adapter, [
      ...migrations.slice(0, 7),
      { version: 8, statements: PR330_V8_STATEMENTS },
    ]);
    db.prepare(
      `UPDATE books
         SET remote_file_size = 1955734, downloaded_bytes = 1955734,
             downloaded_pages = 5, chapter_key = 'number:3'
       WHERE id = 'srv_active:82:1406'`,
    ).run();
    db.prepare(
      `UPDATE books
         SET remote_file_size = 20480, downloaded_bytes = 20480,
             downloaded_pages = 100, chapter_key = 'number:10'
       WHERE id = 'srv_active:1:10'`,
    ).run();

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: 9 });

    await runOrderedDownstreamUpgrade(adapter, { targetVersion: 14 });
    assertCompleteIntegratedV14Schema(db, 14);

    // Populate v10, v12, v13, and v14 state across legacy rows before running #328's file reconciliation.
    db.prepare(
      `UPDATE books
         SET sort_order = 3, min_number = 3, volume_number = 188,
             writers_json = '["Rawlinson"]', has_cover_image = 0
       WHERE id = 'srv_active:82:1406'`,
    ).run();
    db.prepare(
      `UPDATE books
         SET file_id = 9001, file_name = 'book-ten-v1.epub',
             sort_order = 10, min_number = 10, volume_number = 10,
             writers_json = '["Author Ten"]', has_cover_image = 1
       WHERE id = 'srv_active:1:10'`,
    ).run();
    db.prepare(
      `INSERT INTO server_libraries (server_id, library_id, name, library_type)
       VALUES ('srv_active', 1, 'Main Library', 2)`,
    ).run();
    db.prepare(
      `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
       VALUES ('srv_active:reading_list:4', 'srv_active', 'reading_list', 4, 'Weekend Reading', 0, 0, '2026-01-06T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
       VALUES
         ('srv_active:reading_list:4', 0, 82, 1406),
         ('srv_active:reading_list:4', 1, 1, 10)`,
    ).run();
    db.prepare(
      `UPDATE sync_queue
         SET attempt_count = 2, last_error = 'HTTP 503',
             last_error_key = 'sync.error.httpStatus', last_error_params = '{"status":503}'
       WHERE book_id = 'srv_active:82:1406'`,
    ).run();

    // Add a pending_delete bookmark on srv_active:1:11 (which also has 2 reading_history rows and no download)
    // so full catalog reconciliation verifies #345 retention rules at v14.
    db.prepare(
      `INSERT INTO bookmarks
        (id, book_id, cfi, xpath, href, percentage, page_number, label, saved_at, updated_at, sync_state, sync_revision)
        VALUES ('srv_active:1:11:bm-del', 'srv_active:1:11', 'epubcfi(/6/2!/4/2)', '//body/DocFragment[1]/body',
                'Text/ch1.xhtml', 0.1, 0, 'Deleted Bookmark', '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z',
                'pending_delete', 2)`,
    ).run();

    // 1) Reconcile on integrated v14:
    //    - srv_active:82:1406 (file_id = NULL) expands into multi-EPUB 2114 + 2115
    //    - srv_active:1:10 replaces fileId 9001 -> 9002 (evicting stale 9001 state & study rows)
    //    - srv_active:1:11 is omitted from server snapshot and has only pending_delete bookmark + reading_history, so it is pruned
    const remapped = await reconcileBooksInTransaction(
      adapter,
      'srv_active',
      [
        ...createMultiEpubChapterBooks('normal'),
        {
          id: 'srv_active:1:10',
          serverId: 'srv_active',
          libraryId: 1,
          seriesId: 1,
          volumeId: 10,
          chapterId: 10,
          fileId: 9002,
          fileName: 'book-ten-v2.epub',
          title: 'Book Ten',
          author: 'Author Ten',
          series: 'Series One',
          descriptionHtml: null,
          format: 'epub',
          pages: 110,
          pagesRead: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 24576,
          remoteFileSize: 24576,
          chapterKey: 'number:10',
          chapterEpubIndex: 0,
          multiFileChapter: false,
          syncProgress: true,
        },
      ],
      '2026-01-07T00:00:00.000Z',
      false,
    );

    expect(remapped).toEqual(new Map([['srv_active:82:1406', 'srv_active:82:1406:2114']]));
    expect(readBook(db, 'srv_active:82:1406')).toBeUndefined();
    expect(readBook(db, 'srv_active:1:11')).toBeUndefined();

    // Primary multi-EPUB row inherited legacy download, reading_state, sync_queue (with v13 error keys),
    // v11 study rows, and all v10/v12/v14 book columns (including has_cover_image = 0).
    expect(readBook(db, 'srv_active:82:1406:2114')).toMatchObject({
      file_id: 2114,
      file_name: 'pg16163-images-3.epub',
      download_path: 'books/legacy-vol3.epub',
      download_status: 'available',
      downloaded_bytes: 1955734,
      downloaded_pages: 5,
      chapter_key: 'number:3',
      sort_order: 3,
      min_number: 3,
      volume_number: 188,
      writers_json: '["Rawlinson"]',
      has_cover_image: 0,
    });
    expect(
      db
        .prepare(
          'SELECT revision, last_error_key, last_error_params FROM sync_queue WHERE book_id = ?',
        )
        .get('srv_active:82:1406:2114'),
    ).toEqual({
      revision: 3,
      last_error_key: 'sync.error.httpStatus',
      last_error_params: '{"status":503}',
    });
    expect(
      db
        .prepare('SELECT excerpt FROM annotations WHERE book_id = ?')
        .get('srv_active:82:1406:2114'),
    ).toEqual({ excerpt: 'Media and Babylon' });
    expect(
      db.prepare('SELECT label FROM bookmarks WHERE book_id = ?').get('srv_active:82:1406:2114'),
    ).toEqual({ label: 'Vol 3 Bookmark' });
    expect(
      db.prepare('SELECT id FROM reading_history WHERE book_id = ?').get('srv_active:82:1406:2114'),
    ).toEqual({ id: 'hist-vol3' });

    // Single-EPUB fileId replacement (9001 -> 9002) evicted stale download, reading_state, sync_queue, and v11 study rows.
    expect(readBook(db, 'srv_active:1:10')).toMatchObject({
      file_id: 9002,
      file_name: 'book-ten-v2.epub',
      download_path: null,
      download_status: 'none',
    });
    expect(
      db
        .prepare('SELECT COUNT(*) AS total FROM annotations WHERE book_id = ?')
        .get('srv_active:1:10'),
    ).toEqual({ total: 0 });
    expect(
      db
        .prepare('SELECT COUNT(*) AS total FROM bookmarks WHERE book_id = ?')
        .get('srv_active:1:10'),
    ).toEqual({ total: 0 });
    expect(db.prepare('SELECT * FROM shelf_items ORDER BY item_order ASC').all()).toEqual([
      { shelf_id: 'srv_active:reading_list:4', item_order: 0, series_id: 82, chapter_id: 1406 },
      { shelf_id: 'srv_active:reading_list:4', item_order: 1, series_id: 1, chapter_id: 10 },
    ]);

    // 2) Same-series lineage remap on v14 (chapterId 1406 -> 1499, fileId 2114 -> 3114) preserves has_cover_image = 0
    //    and clears v13 last_error_key / last_error_params when rewriting sync_queue routing.
    const sameSeriesRemap = await reconcileBooksInTransaction(
      adapter,
      'srv_active',
      [
        {
          id: 'srv_active:82:1499:3114',
          serverId: 'srv_active',
          libraryId: 1,
          seriesId: 82,
          volumeId: 189,
          chapterId: 1499,
          fileId: 3114,
          fileName: 'pg16163-images-3-reindexed.epub',
          title: 'Vol 3 (pg16163-images-3)',
          author: 'Rawlinson',
          series: 'Ancient World',
          descriptionHtml: null,
          format: 'epub',
          pages: 5,
          pagesRead: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 1955734,
          remoteFileSize: 1955734,
          chapterKey: 'number:3',
          chapterEpubIndex: 0,
          multiFileChapter: false,
          syncProgress: true,
        },
      ],
      '2026-01-08T00:00:00.000Z',
      false,
    );
    expect(sameSeriesRemap).toEqual(
      new Map([['srv_active:82:1406:2114', 'srv_active:82:1499:3114']]),
    );
    expect(readBook(db, 'srv_active:82:1499:3114')).toMatchObject({
      sort_order: 3,
      min_number: 3,
      volume_number: 188,
      writers_json: '["Rawlinson"]',
      has_cover_image: 0,
      download_path: 'books/legacy-vol3.epub',
    });
    expect(
      db
        .prepare(
          'SELECT attempt_count, last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id = ?',
        )
        .get('srv_active:82:1499:3114'),
    ).toEqual({
      attempt_count: 0,
      last_error: null,
      last_error_key: null,
      last_error_params: null,
    });

    // 3) Cross-series lineage remap on v14 (seriesId 82 -> 999) preserves writers_json & study rows
    //    while resetting series-scoped has_cover_image to NULL.
    const crossSeriesRemap = await reconcileBooksInTransaction(
      adapter,
      'srv_active',
      [
        {
          id: 'srv_active:999:2499:4114',
          serverId: 'srv_active',
          libraryId: 2,
          seriesId: 999,
          volumeId: 289,
          chapterId: 2499,
          fileId: 4114,
          fileName: 'pg16163-images-3-reimported.epub',
          title: 'Vol 3 (pg16163-images-3)',
          author: 'Rawlinson',
          series: 'Ancient World',
          descriptionHtml: null,
          format: 'epub',
          pages: 5,
          pagesRead: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 1955734,
          remoteFileSize: 1955734,
          chapterKey: 'number:3',
          chapterEpubIndex: 0,
          multiFileChapter: false,
          syncProgress: true,
        },
      ],
      '2026-01-09T00:00:00.000Z',
      false,
    );
    expect(crossSeriesRemap).toEqual(
      new Map([['srv_active:82:1499:3114', 'srv_active:999:2499:4114']]),
    );
    expect(readBook(db, 'srv_active:999:2499:4114')).toMatchObject({
      writers_json: '["Rawlinson"]',
      has_cover_image: null,
      download_path: 'books/legacy-vol3.epub',
    });
    expect(
      db
        .prepare('SELECT excerpt FROM annotations WHERE book_id = ?')
        .get('srv_active:999:2499:4114'),
    ).toEqual({ excerpt: 'Media and Babylon' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('heals missing #328 v9 columns and index on a populated v14 database without lowering user_version or duplicating columns', async () => {
    db = createPopulatedV7Database();
    const adapter = createMigrationAdapter(db);

    await runOrderedDownstreamUpgrade(adapter, { omitPr328V9: true, targetVersion: 14 });
    expect(await adapter.getVersion()).toEqual({ version: 14 });
    expect(listColumnNames(db, 'books')).not.toContain('file_id');
    expect(listIndexNames(db, 'books')).not.toContain('books_server_file_idx');

    db.prepare(
      `UPDATE books
         SET remote_file_size = 1955734, downloaded_bytes = 1955734, downloaded_pages = 5,
             chapter_key = 'number:3', sort_order = 3, min_number = 3, volume_number = 188,
             writers_json = '["Rawlinson"]', has_cover_image = 1
       WHERE id = 'srv_active:82:1406'`,
    ).run();

    await migrateDatabase(adapter);
    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: 14 });
    expect(new Set(listColumnNames(db, 'books'))).toEqual(new Set(EXPECTED_FINAL_V14_BOOK_COLUMNS));
    expect(listColumnNames(db, 'books').filter((name) => name === 'remote_file_size')).toHaveLength(
      1,
    );
    expect(listExplicitIndexNames(db)).toEqual([...EXPECTED_V14_EXPLICIT_INDEXES]);

    await replaceBooksInTransaction(
      adapter,
      'srv_active',
      createMultiEpubChapterBooks('normal'),
      '2026-01-08T00:00:00.000Z',
    );
    expect(readBook(db, 'srv_active:82:1406')).toBeUndefined();
    expect(readBook(db, 'srv_active:82:1406:2114')).toMatchObject({
      file_id: 2114,
      download_path: 'books/legacy-vol3.epub',
      writers_json: '["Rawlinson"]',
      has_cover_image: 1,
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
