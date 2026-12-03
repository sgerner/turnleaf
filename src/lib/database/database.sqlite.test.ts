// @vitest-environment node

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getBookAnnotations,
  getBookBookmarks,
  getBookHistory,
  getPreferences,
  getServerAnnotations,
  migrateDatabase,
  reconcileBooksInTransaction,
  replaceBooksInTransaction,
  type BookRecord,
} from './database';
import {
  mapAnnotationRow,
  mapBookmarkRow,
  toStoredAnnotation,
  toStoredBookmark,
} from './study-records';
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
    const withAnnotation = {
      ...baseBook,
      id: 'server:1:13',
      chapterId: 13,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const withBookmark = {
      ...baseBook,
      id: 'server:1:14',
      chapterId: 14,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const cfi = 'epubcfi(/6/4!/4/2/1:12)';
    await replaceBooksInTransaction(adapter, 'server', [
      retained,
      removable,
      withSyncedProgress,
      withAnnotation,
      withBookmark,
    ]);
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
    db.prepare(
      `INSERT INTO annotations (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at)
       VALUES ('ann-1', ?, 'epubcfi(/6/2!/4/2)', '//body/DocFragment[1]/body/p[1]', 'Saved quote', 'Saved note', '2026-09-07T00:00:00.000Z', '2026-09-07T00:00:00.000Z')`,
    ).run(withAnnotation.id);
    db.prepare(
      `INSERT INTO bookmarks (id, book_id, cfi, href, percentage, label, saved_at, updated_at)
       VALUES ('bm-1', ?, 'epubcfi(/6/2!/4/2)', 'ch1.xhtml', 0.1, 'Saved bookmark', '2026-09-07T00:00:00.000Z', '2026-09-07T00:00:00.000Z')`,
    ).run(withBookmark.id);

    await reconcileBooksInTransaction(adapter, 'server', [], '2026-09-10T00:00:00.000Z');

    expect(readBook(db, retained.id)).toMatchObject({ remote_available: 0 });
    expect(readBook(db, withSyncedProgress.id)).toMatchObject({ remote_available: 0 });
    expect(readBook(db, withAnnotation.id)).toMatchObject({ remote_available: 0 });
    expect(readBook(db, withBookmark.id)).toMatchObject({ remote_available: 0 });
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

    expect((await adapter.getVersion()).version).toBe(STUDY_STORAGE_MIGRATION_VERSION);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });

  it('defines sequential v1-v11 migrations without duplicate ALTER TABLE ADD COLUMN definitions', () => {
    expect(STUDY_STORAGE_MIGRATION_VERSION).toBe(11);
    expect(migrations.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);

    const addedColumnsByTable = new Map<string, string[]>();
    for (const migration of migrations) {
      const matches = migration.statements.matchAll(
        /ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)\b/gi,
      );
      for (const match of matches) {
        const table = match[1]!;
        const column = match[2]!;
        const list = addedColumnsByTable.get(table) ?? [];
        expect(list, `duplicate column ${table}.${column} in v${migration.version}`).not.toContain(
          column,
        );
        list.push(column);
        addedColumnsByTable.set(table, list);
      }
    }

    const v8 = migrations.find((migration) => migration.version === V8_MIGRATION_VERSION)!;
    const v9 = migrations.find((migration) => migration.version === V9_MIGRATION_VERSION)!;
    const v10 = migrations.find((migration) => migration.version === V10_MIGRATION_VERSION)!;
    for (const col of V8_BOOK_COLUMNS) {
      expect(v8.statements).toContain(`ADD COLUMN ${col.name}`);
    }
    expect(v9.statements).not.toContain('remote_file_size');
    for (const col of V9_BOOK_COLUMNS) {
      expect(v9.statements).toContain(`ADD COLUMN ${col.name}`);
    }
    expect(v9.statements).toContain('books_server_file_idx');
    for (const col of V10_BOOK_COLUMNS) {
      expect(v10.statements).toContain(`ADD COLUMN ${col.name}`);
    }
  });

  it('adds study table indexes and cascades server deletion to annotations, bookmarks, and history', async () => {
    const { db } = await setupDatabase();

    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
    expect(listIndexNames(db, 'annotations')).toContain('annotations_book_created_idx');
    expect(listIndexNames(db, 'bookmarks')).toContain('bookmarks_book_saved_idx');
    expect(listIndexNames(db, 'reading_history')).toContain('reading_history_book_saved_idx');

    db.prepare(
      `INSERT INTO server_config (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
       VALUES ('srv_a', 'Server A', 'https://a.example', 'server_srv_a_api_key', '0.8.8', '2026-01-01T00:00:00.000Z'),
              ('srv_b', 'Server B', 'https://b.example', 'server_srv_b_api_key', '0.8.8', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO books (id, server_id, library_id, series_id, volume_id, chapter_id, title, format, metadata_refreshed_at, download_status, created_at)
       VALUES ('srv_a:1:10', 'srv_a', 1, 1, 10, 10, 'Book A', 'epub', '2026-01-01T00:00:00.000Z', 'none', '2026-01-01T00:00:00.000Z'),
              ('srv_b:1:10', 'srv_b', 1, 1, 10, 10, 'Book B', 'epub', '2026-01-01T00:00:00.000Z', 'none', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO annotations (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at)
       VALUES ('ann_a', 'srv_a:1:10', 'epubcfi(/6/2!/4/2)', '//body/DocFragment[1]/body/p[1]', 'Quote A', 'Note A', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
              ('ann_b', 'srv_b:1:10', 'epubcfi(/6/2!/4/2)', '//body/DocFragment[1]/body/p[1]', 'Quote B', 'Note B', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO bookmarks (id, book_id, cfi, href, percentage, label, saved_at, updated_at)
       VALUES ('bm_a', 'srv_a:1:10', 'epubcfi(/6/2!/4/2)', 'ch1.xhtml', 0.2, 'Mark A', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
              ('bm_b', 'srv_b:1:10', 'epubcfi(/6/2!/4/2)', 'ch1.xhtml', 0.2, 'Mark B', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at)
       VALUES ('srv_a:1:10', 'h_a', 'epubcfi(/6/2!/4/2)', 'ch1.xhtml', 0.2, '20%', '2026-01-01T00:00:00.000Z'),
              ('srv_b:1:10', 'h_b', 'epubcfi(/6/2!/4/2)', 'ch1.xhtml', 0.2, '20%', '2026-01-01T00:00:00.000Z')`,
    ).run();

    db.prepare('DELETE FROM server_config WHERE id=?').run('srv_a');

    expect(db.prepare("SELECT COUNT(*) AS total FROM books WHERE server_id='srv_a'").get()).toEqual(
      { total: 0 },
    );
    expect(
      db.prepare("SELECT COUNT(*) AS total FROM annotations WHERE book_id='srv_a:1:10'").get(),
    ).toEqual({ total: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS total FROM bookmarks WHERE book_id='srv_a:1:10'").get(),
    ).toEqual({ total: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS total FROM reading_history WHERE book_id='srv_a:1:10'").get(),
    ).toEqual({ total: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS total FROM annotations WHERE book_id='srv_b:1:10'").get(),
    ).toEqual({ total: 1 });
  });

  it('transfers relational annotations, bookmarks, and reading_history across lineage remaps before deleting replaced books', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const original: BookRecord = {
      ...baseBook,
      id: 'primary:42:100',
      serverId: 'primary',
      seriesId: 42,
      chapterId: 100,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: 'isbn:9780441478125',
    };
    await replaceBooksInTransaction(adapter, 'primary', [original], '2026-09-01T00:00:00.000Z');

    db.prepare(
      `INSERT INTO annotations
        (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index, contains_spoiler, context, chapter_title, excerpt, note, created_at, updated_at, sync_state, sync_revision)
        VALUES ('ann-1', 'primary:42:100', 55, 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body/p[1]', '//body/DocFragment[2]/body/p[1]', 1, 0, 0, 'Light is the left hand of darkness', 'Chapter 1', 'Light is the left hand of darkness', 'Key theme', '2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z', 'pending_update', 2)`,
    ).run();
    db.prepare(
      `INSERT INTO bookmarks
        (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label, excerpt, remote_title, remote_page_number, saved_at, updated_at, sync_state, sync_revision)
        VALUES ('bm-1', 'primary:42:100', 88, 'epubcfi(/6/6!/4/2)', '//body/DocFragment[3]/body/h1[1]', 'ch3.xhtml', 0.35, 2, 'Winter Parade', 'Erhenrang', 'Winter Parade', 2, '2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z', 'synced', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO reading_history
        (book_id, id, cfi, href, percentage, label, saved_at)
        VALUES ('primary:42:100', 'hist-1', 'epubcfi(/6/6!/4/2)', 'ch3.xhtml', 0.35, '35%', '2026-09-02T00:00:00.000Z')`,
    ).run();

    const remapped = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        {
          ...original,
          id: 'primary:43:102',
          seriesId: 43,
          volumeId: 430,
          chapterId: 102,
          pages: 320,
          pagesRead: 0,
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 280_000,
          remoteFileSize: 280_000,
        },
      ],
      '2026-09-03T00:00:00.000Z',
    );

    expect(remapped).toEqual(new Map([['primary:42:100', 'primary:43:102']]));
    expect(readBook(db, 'primary:42:100')).toBeUndefined();
    expect(
      db.prepare('SELECT id, book_id, remote_id, note, sync_state FROM annotations').all(),
    ).toEqual([
      {
        id: 'ann-1',
        book_id: 'primary:43:102',
        remote_id: 55,
        note: 'Key theme',
        sync_state: 'pending_update',
      },
    ]);
    expect(db.prepare('SELECT id, book_id, remote_id, label FROM bookmarks').all()).toEqual([
      {
        id: 'bm-1',
        book_id: 'primary:43:102',
        remote_id: 88,
        label: 'Winter Parade',
      },
    ]);
    expect(db.prepare('SELECT book_id, id, label FROM reading_history').all()).toEqual([
      {
        book_id: 'primary:43:102',
        id: 'hist-1',
        label: '35%',
      },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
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
});

function createMigrationAdapter(db: DatabaseSync) {
  return createSqliteTestAdapter(db);
}

function createV7Database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of migrations.slice(0, 7)) {
    db.exec(migration.statements);
    db.exec(`PRAGMA user_version = ${migration.version};`);
  }
  return db;
}

async function runSimpleMigrations(
  adapter: Parameters<typeof migrateDatabase>[0],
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

function seedV7StudyPreferencesFixture(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO server_config
      (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
      VALUES ('srv_active', 'Active Kavita', 'https://active.example', 'server_srv_active_api_key', '0.8.8', '2026-01-01T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO books
      (id, server_id, library_id, series_id, volume_id, chapter_id, title, format, metadata_refreshed_at, download_path, download_status, file_size, pages, pages_read, created_at)
      VALUES ('srv_active:1:10', 'srv_active', 1, 1, 10, 10, 'Book Ten', 'epub', '2026-01-01T00:00:00.000Z', 'books/srv-active-10.epub', 'available', 20480, 100, 35, '2026-01-01T00:00:00.000Z'),
             ('srv_active:1:11', 'srv_active', 1, 1, 11, 11, 'Book Eleven', 'epub', '2026-01-01T00:00:00.000Z', NULL, 'none', NULL, 80, 0, '2026-01-01T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO reading_state
      (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, server_updated_at, pending_sync, sync_revision)
      VALUES ('srv_active:1:10', 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body/p[1]', 0.35, '2026-01-05T00:00:00.000Z', '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z', 1, 2)`,
  ).run();
  db.prepare(
    `INSERT INTO sync_queue
      (book_id, payload_json, attempt_count, created_at, updated_at, revision)
      VALUES ('srv_active:1:10', '{"chapterId":10,"pageNum":35}', 0, '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 2)`,
  ).run();

  const insertPref = db.prepare(
    'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
  );
  insertPref.run('uiTheme', 'eink', '2026-01-01T00:00:00.000Z');
  insertPref.run('readerFontScale', '1.15', '2026-01-01T00:00:00.000Z');

  insertPref.run(
    'readerAnnotations:srv_active:1:10',
    JSON.stringify([
      {
        id: 'ann-minimal',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        excerpt: 'Minimal legacy highlight',
        note: 'Minimal note',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'ann-extended',
        cfi: 'epubcfi(/6/6!/4/8/1:4)',
        excerpt: 'Extended legacy highlight',
        note: 'Extended note',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-04T00:00:00.000Z',
        remoteId: 77,
        xpath: '//body/DocFragment[3]/body/p[4]',
        endingXPath: '//body/DocFragment[3]/body/p[5]',
        pageNumber: 2,
        context: 'Extended surrounding context',
        chapterTitle: 'Chapter Three',
        slotIndex: 2,
        containsSpoiler: true,
        syncState: 'synced',
      },
    ]),
    '2026-01-04T00:00:00.000Z',
  );

  insertPref.run(
    'readerBookmarks:srv_active:1:10',
    JSON.stringify([
      {
        id: 'bm-minimal',
        cfi: 'epubcfi(/6/4!/4/2)',
        href: 'Text/ch2.xhtml',
        percentage: 0.25,
        label: 'Chapter Two',
        savedAt: '2026-01-02T10:00:00.000Z',
      },
      {
        id: 'bm-duplicate-label',
        cfi: 'epubcfi(/6/4!/4/6)',
        href: 'Text/ch2.xhtml',
        percentage: 0.3,
        label: 'Chapter Two',
        savedAt: '2026-01-02T11:00:00.000Z',
      },
      {
        id: 'bm-extended',
        cfi: 'epubcfi(/6/8!/4/2)',
        href: 'Text/ch4.xhtml',
        percentage: 0.75,
        label: 'Synced PToC Mark',
        savedAt: '2026-01-03T10:00:00.000Z',
        updatedAt: '2026-01-03T12:00:00.000Z',
        remoteId: 91,
        xpath: '//body/DocFragment[4]/body/h2[1]',
        pageNumber: 3,
        excerpt: 'Heading excerpt',
        remoteTitle: 'Synced PToC Mark',
        remotePageNumber: 3,
        syncState: 'synced',
      },
    ]),
    '2026-01-04T00:00:00.000Z',
  );

  const historyEntries = Array.from({ length: 14 }, (_, index) => ({
    id: `hist-${index + 1}`,
    cfi: `epubcfi(/6/4!/4/${(index + 1) * 2})`,
    href: 'Text/ch2.xhtml',
    percentage: (index + 1) / 20,
    label: `${(index + 1) * 5}% · ch2.xhtml`,
    savedAt: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
  insertPref.run(
    'readerHistory:srv_active:1:11',
    JSON.stringify(historyEntries),
    '2026-01-14T00:00:00.000Z',
  );

  insertPref.run(
    'readerAnnotations:srv_deleted:9:99',
    JSON.stringify([
      {
        id: 'orphan-ann',
        cfi: 'epubcfi(/6/2!/4/2)',
        excerpt: 'Unmatched server highlight',
        note: 'Must be preserved',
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
        label: 'Unmatched server bookmark',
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
}

describe('coordinated schema v8-v11 migrations and legacy study-data rollback against SQLite', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  const expectedFinalBookColumns = [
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
  ] as const;

  const expectedAnnotationColumns = [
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
  ] as const;

  const expectedBookmarkColumns = [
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
  ] as const;

  const expectedReadingHistoryColumns = [
    'book_id',
    'id',
    'cfi',
    'href',
    'percentage',
    'label',
    'saved_at',
  ] as const;

  const pr330V8Migration = {
    version: 8,
    statements: `
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
      ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
      ALTER TABLE books ADD COLUMN chapter_key TEXT;
    `,
  } as const;

  const pr328V9Migration = {
    version: 9,
    statements: `
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN file_name TEXT;
      ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);
    `,
  } as const;

  const pr339V10Migration = {
    version: 10,
    statements: `
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      ALTER TABLE books ADD COLUMN volume_number REAL;
    `,
  } as const;

  const pr328LegacyV8Migration = {
    version: 8,
    statements: `
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN file_name TEXT;
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);
    `,
  } as const;

  const pr328And330CombinedV8Migration = {
    version: 8,
    statements: `
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN file_name TEXT;
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
      ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
      ALTER TABLE books ADD COLUMN chapter_key TEXT;
      CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);
    `,
  } as const;

  const pr339LegacyV9Migration = {
    version: 9,
    statements: pr339V10Migration.statements,
  } as const;

  const pr330OnlyMigrations = [...migrations.slice(0, 7), pr330V8Migration] as const;
  const pr330And328OrderedMigrations = [
    ...migrations.slice(0, 7),
    pr330V8Migration,
    pr328V9Migration,
  ] as const;
  const pr330And328And339OrderedMigrations = [
    ...migrations.slice(0, 7),
    pr330V8Migration,
    pr328V9Migration,
    pr339V10Migration,
  ] as const;

  const pr328OnlyMigrations = [...migrations.slice(0, 7), pr328LegacyV8Migration] as const;
  const pr328And330CombinedV8Migrations = [
    ...migrations.slice(0, 7),
    pr328And330CombinedV8Migration,
  ] as const;
  const pr328And339SequentialMigrations = [
    ...migrations.slice(0, 7),
    pr328LegacyV8Migration,
    pr339LegacyV9Migration,
  ] as const;
  const pr330And339SequentialMigrations = [
    ...migrations.slice(0, 7),
    pr330V8Migration,
    pr339LegacyV9Migration,
  ] as const;
  const pr328And330And339CombinedMigrations = [
    ...migrations.slice(0, 7),
    pr328And330CombinedV8Migration,
    pr339LegacyV9Migration,
  ] as const;

  const pr330And339CombinedV8Migrations = [
    ...migrations.slice(0, 7),
    {
      version: 8,
      statements: `
        ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
        ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
        ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
        ALTER TABLE books ADD COLUMN chapter_key TEXT;
        ALTER TABLE books ADD COLUMN sort_order REAL;
        ALTER TABLE books ADD COLUMN min_number REAL;
        ALTER TABLE books ADD COLUMN volume_number REAL;
      `,
    },
  ] as const;

  const pr339OnlyV8Migrations = [
    ...migrations.slice(0, 7),
    {
      version: 8,
      statements: pr339V10Migration.statements,
    },
  ] as const;

  const expectedCoordinatedBookColumns = [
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
  ] as const;

  function assertV7StatePreserved(targetDb: DatabaseSync): void {
    expect(
      targetDb
        .prepare(
          'SELECT download_path, download_status, file_size, pages, pages_read FROM books WHERE id = ?',
        )
        .get('srv_active:1:10'),
    ).toEqual({
      download_path: 'books/srv-active-10.epub',
      download_status: 'available',
      file_size: 20480,
      pages: 100,
      pages_read: 35,
    });
    expect(
      targetDb
        .prepare(
          'SELECT cfi, percentage, pending_sync, sync_revision FROM reading_state WHERE book_id = ?',
        )
        .get('srv_active:1:10'),
    ).toEqual({
      cfi: 'epubcfi(/6/4!/4/2)',
      percentage: 0.35,
      pending_sync: 1,
      sync_revision: 2,
    });
    expect(
      targetDb
        .prepare('SELECT payload_json, revision FROM sync_queue WHERE book_id = ?')
        .get('srv_active:1:10'),
    ).toEqual({
      payload_json: '{"chapterId":10,"pageNum":35}',
      revision: 2,
    });
  }

  function assertCoordinatedBookSchemaAndIndex(targetDb: DatabaseSync): void {
    const bookColumns = listColumnNames(targetDb, 'books');
    for (const column of expectedCoordinatedBookColumns) {
      expect(bookColumns).toContain(column);
    }
    expect(bookColumns.filter((column) => column === 'remote_file_size')).toHaveLength(1);
    expect(listIndexNames(targetDb, 'books')).toEqual(
      expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
    );
  }

  function seedPopulatedPredecessorFields(
    targetDb: DatabaseSync,
    options: { has328: boolean; has330: boolean; has339: boolean },
  ): void {
    if (options.has328) {
      targetDb
        .prepare(
          `UPDATE books
           SET file_id = 1001,
               file_name = 'book-ten.epub',
               remote_file_size = 24576,
               chapter_epub_index = 0,
               multi_file_chapter = 0,
               sync_progress = 1
           WHERE id = 'srv_active:1:10'`,
        )
        .run();
      targetDb
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, file_id, file_name, remote_file_size, chapter_epub_index, multi_file_chapter, sync_progress, title, format, metadata_refreshed_at, download_path, download_status, file_size, pages, pages_read, created_at)
            VALUES ('srv_active:1:11:2115', 'srv_active', 1, 1, 11, 11, 2115, 'book-eleven-part2.epub', 65536, 1, 1, 0, 'Book Eleven (Part 2)', 'epub', '2026-01-01T00:00:00.000Z', NULL, 'none', NULL, 64, 12, '2026-01-01T00:00:00.000Z')`,
        )
        .run();

      const insertPref = targetDb.prepare(
        'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
      );
      insertPref.run(
        'readerAnnotations:srv_active:1:11:2115',
        JSON.stringify([
          {
            id: 'ann-multifile',
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            excerpt: 'Multi-file chapter highlight',
            note: 'Multi-file note',
            createdAt: '2026-01-06T00:00:00.000Z',
          },
        ]),
        '2026-01-06T00:00:00.000Z',
      );
      insertPref.run(
        'readerBookmarks:srv_active:1:11:2115',
        JSON.stringify([
          {
            id: 'bm-multifile',
            cfi: 'epubcfi(/6/2!/4/4)',
            href: 'Text/part2.xhtml',
            percentage: 0.5,
            label: 'Part Two Midpoint',
            savedAt: '2026-01-06T01:00:00.000Z',
          },
        ]),
        '2026-01-06T01:00:00.000Z',
      );
      insertPref.run(
        'readerHistory:srv_active:1:11:2115',
        JSON.stringify([
          {
            id: 'hist-multifile',
            cfi: 'epubcfi(/6/2!/4/6)',
            href: 'Text/part2.xhtml',
            percentage: 0.55,
            label: '55% · part2.xhtml',
            savedAt: '2026-01-06T02:00:00.000Z',
          },
        ]),
        '2026-01-06T02:00:00.000Z',
      );
    }

    if (options.has330) {
      targetDb
        .prepare(
          `UPDATE books
           SET remote_file_size = 24576,
               downloaded_bytes = 20480,
               downloaded_pages = 100,
               chapter_key = '10:24576'
           WHERE id = 'srv_active:1:10'`,
        )
        .run();
    }

    if (options.has339) {
      targetDb
        .prepare(
          `UPDATE books
           SET sort_order = 1.5,
               min_number = 1,
               volume_number = 2
           WHERE id = 'srv_active:1:10'`,
        )
        .run();
    }
  }

  function installReconciliationAndCopyOrderTrigger(
    targetDb: DatabaseSync,
    counts: { annotations: number; bookmarks: number; history: number },
  ): void {
    const quotedColumns = expectedCoordinatedBookColumns.map((name) => `'${name}'`).join(', ');
    targetDb.exec(`
      CREATE TRIGGER assert_reconciled_and_copied_before_preference_delete
      BEFORE DELETE ON preferences
      WHEN OLD.key LIKE 'readerAnnotations:%'
        OR OLD.key LIKE 'readerBookmarks:%'
        OR OLD.key LIKE 'readerHistory:%'
      BEGIN
        SELECT CASE
          WHEN (
            SELECT COUNT(*) FROM pragma_table_info('books')
            WHERE name IN (${quotedColumns})
          ) < ${expectedCoordinatedBookColumns.length}
          THEN RAISE(ABORT, 'legacy preference deleted before coordinated books columns were reconciled')
          WHEN (
            SELECT COUNT(*) FROM pragma_index_list('books')
            WHERE name = 'books_server_file_idx'
          ) < 1
          THEN RAISE(ABORT, 'legacy preference deleted before books_server_file_idx was reconciled')
          WHEN OLD.key LIKE '%:srv_deleted:%'
          THEN RAISE(ABORT, 'unmatched legacy preference was deleted')
          WHEN (SELECT COUNT(*) FROM annotations) < ${counts.annotations}
            OR (SELECT COUNT(*) FROM bookmarks) < ${counts.bookmarks}
            OR (SELECT COUNT(*) FROM reading_history) < ${counts.history}
          THEN RAISE(ABORT, 'legacy preference deleted before all study records were copied')
        END;
      END;
    `);
  }

  function createOrderRecordingAdapter(
    baseAdapter: ReturnType<typeof createSqliteTestAdapter>,
    executedStatements: string[],
  ): Parameters<typeof migrateDatabase>[0] {
    return {
      ...baseAdapter,
      execute(statements, transaction) {
        for (const stmt of statements
          .split(';')
          .map((item) => item.trim())
          .filter(Boolean)) {
          executedStatements.push(`${stmt};`);
        }
        return baseAdapter.execute(statements, transaction);
      },
      executeSet(tasks, transaction) {
        for (const task of tasks) executedStatements.push((task.statement ?? '').trim());
        return baseAdapter.executeSet(tasks, transaction);
      },
    };
  }

  function assertReconciliationPrecededStudyCopyAndDelete(executedStatements: string[]): void {
    const firstStudyCopyIndex = executedStatements.findIndex(
      (sql) =>
        sql.startsWith('INSERT INTO annotations') ||
        sql.startsWith('INSERT INTO bookmarks') ||
        sql.startsWith('INSERT INTO reading_history'),
    );
    const deleteLegacyPrefsIndex = executedStatements.findIndex((sql) =>
      sql.startsWith('DELETE FROM preferences'),
    );
    expect(firstStudyCopyIndex).toBeGreaterThan(-1);
    expect(deleteLegacyPrefsIndex).toBeGreaterThan(firstStudyCopyIndex);

    for (let index = 0; index < executedStatements.length; index += 1) {
      const sql = executedStatements[index] ?? '';
      if (
        sql.includes('ALTER TABLE books ADD COLUMN') ||
        sql.includes('CREATE INDEX IF NOT EXISTS books_server_file_idx')
      ) {
        expect(index).toBeLessThan(firstStudyCopyIndex);
        expect(index).toBeLessThan(deleteLegacyPrefsIndex);
      }
    }
  }

  it('upgrades a database from every earlier version (v7 through v11, and v1 through v6) and asserts the final column set and idempotent PRAGMA table_info checks', async () => {
    for (let startVersion = 1; startVersion <= STUDY_STORAGE_MIGRATION_VERSION; startVersion += 1) {
      const candidateDb = new DatabaseSync(':memory:');
      try {
        candidateDb.exec('PRAGMA foreign_keys = ON;');
        for (const migration of migrations.slice(0, startVersion)) {
          candidateDb.exec(migration.statements);
          candidateDb.exec(`PRAGMA user_version = ${migration.version};`);
        }

        if (startVersion >= 7 && startVersion < STUDY_STORAGE_MIGRATION_VERSION) {
          seedV7StudyPreferencesFixture(candidateDb);
          seedPopulatedPredecessorFields(candidateDb, {
            has330: startVersion >= 8,
            has328: startVersion >= 9,
            has339: startVersion >= 10,
          });
        }

        const adapter = createMigrationAdapter(candidateDb);
        await migrateDatabase(adapter);
        // Re-running migrateDatabase at v11 is an idempotent no-op.
        await migrateDatabase(adapter);

        expect(await adapter.getVersion(), `startVersion=v${startVersion}`).toEqual({
          version: STUDY_STORAGE_MIGRATION_VERSION,
        });
        expect(
          listColumnNames(candidateDb, 'books'),
          `books columns from v${startVersion}`,
        ).toEqual([...expectedFinalBookColumns]);
        expect(
          listColumnNames(candidateDb, 'annotations'),
          `annotations columns from v${startVersion}`,
        ).toEqual([...expectedAnnotationColumns]);
        expect(
          listColumnNames(candidateDb, 'bookmarks'),
          `bookmarks columns from v${startVersion}`,
        ).toEqual([...expectedBookmarkColumns]);
        expect(
          listColumnNames(candidateDb, 'reading_history'),
          `reading_history columns from v${startVersion}`,
        ).toEqual([...expectedReadingHistoryColumns]);
        expect(listIndexNames(candidateDb, 'books')).toEqual(
          expect.arrayContaining(['books_server_title_idx', 'books_server_file_idx']),
        );

        if (startVersion >= 7 && startVersion < STUDY_STORAGE_MIGRATION_VERSION) {
          assertV7StatePreserved(candidateDb);
          const has328 = startVersion >= 9;
          expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({
            total: has328 ? 3 : 2,
          });
          expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({
            total: has328 ? 4 : 3,
          });
          expect(
            candidateDb.prepare('SELECT COUNT(*) AS total FROM reading_history').get(),
          ).toEqual({
            total: has328 ? 13 : 12,
          });
          expect(candidateDb.prepare('SELECT key FROM preferences ORDER BY key ASC').all()).toEqual(
            [
              { key: 'readerAnnotations:srv_deleted:9:99' },
              { key: 'readerBookmarks:srv_deleted:9:99' },
              { key: 'readerFontScale' },
              { key: 'readerHistory:srv_deleted:9:99' },
              { key: 'uiTheme' },
            ],
          );
        }
      } finally {
        candidateDb.close();
      }
    }

    // Verify idempotent PRAGMA table_info checks when target columns ALREADY exist before v2..v10 run.
    for (const startVersion of [1, 7, 8, 9, 10] as const) {
      const preAddedDb = new DatabaseSync(':memory:');
      try {
        preAddedDb.exec('PRAGMA foreign_keys = ON;');
        for (const migration of migrations.slice(0, startVersion)) {
          preAddedDb.exec(migration.statements);
          preAddedDb.exec(`PRAGMA user_version = ${migration.version};`);
        }
        if (startVersion === 1) {
          preAddedDb.exec('ALTER TABLE books ADD COLUMN pages INTEGER NOT NULL DEFAULT 0;');
          preAddedDb.exec('ALTER TABLE sync_queue ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;');
          preAddedDb.exec(
            'ALTER TABLE reading_state ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0;',
          );
        }
        if (startVersion <= 8) {
          if (!listColumnNames(preAddedDb, 'books').includes('remote_file_size')) {
            preAddedDb.exec('ALTER TABLE books ADD COLUMN remote_file_size INTEGER;');
          }
          if (!listColumnNames(preAddedDb, 'books').includes('downloaded_bytes')) {
            preAddedDb.exec('ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;');
          }
        }
        if (startVersion <= 9 && !listColumnNames(preAddedDb, 'books').includes('file_id')) {
          preAddedDb.exec('ALTER TABLE books ADD COLUMN file_id INTEGER;');
        }
        if (startVersion <= 10 && !listColumnNames(preAddedDb, 'books').includes('sort_order')) {
          preAddedDb.exec('ALTER TABLE books ADD COLUMN sort_order REAL;');
        }

        const adapter = createMigrationAdapter(preAddedDb);
        await migrateDatabase(adapter);
        expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
        expect(new Set(listColumnNames(preAddedDb, 'books'))).toEqual(
          new Set(expectedFinalBookColumns),
        );
        expect(listColumnNames(preAddedDb, 'books')).toHaveLength(expectedFinalBookColumns.length);
      } finally {
        preAddedDb.close();
      }
    }
    db = undefined;
  });

  it('upgrades populated v7 databases cleanly across the #330 v8 -> #328 v9 -> #339 v10 -> #345 v11 merge sequence and compatibility matrix, reconciling before copying/deleting legacy study preferences', async () => {
    const scenarios = [
      {
        label: 'ordered #330 v8',
        priorMigrations: pr330OnlyMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: false,
        has330: true,
        has339: false,
      },
      {
        label: 'ordered #330 v8 + #328 v9',
        priorMigrations: pr330And328OrderedMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: true,
        has339: false,
      },
      {
        label: 'ordered #330 v8 + #328 v9 + #339 v10',
        priorMigrations: pr330And328And339OrderedMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: true,
        has339: true,
      },
      {
        label: '#328-only v8',
        priorMigrations: pr328OnlyMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: false,
        has339: false,
      },
      {
        label: 'combined #328+#330 v8',
        priorMigrations: pr328And330CombinedV8Migrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: true,
        has339: false,
      },
      {
        label: '#328 v8 + #339 v9',
        priorMigrations: pr328And339SequentialMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: false,
        has339: true,
      },
      {
        label: '#330 v8 + #339 v9',
        priorMigrations: pr330And339SequentialMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: false,
        has330: true,
        has339: true,
      },
      {
        label: 'combined #328+#330 v8 + #339 v9',
        priorMigrations: pr328And330And339CombinedMigrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: true,
        has339: true,
      },
      {
        label: 'uncoordinated #330+#339 combined v8',
        priorMigrations: pr330And339CombinedV8Migrations,
        followupMigrations: pr330And328And339OrderedMigrations,
        has328: false,
        has330: true,
        has339: true,
      },
    ] as const;

    for (const scenario of scenarios) {
      const candidateDb = createV7Database();
      try {
        seedV7StudyPreferencesFixture(candidateDb);
        const baseAdapter = createMigrationAdapter(candidateDb);

        await runSimpleMigrations(baseAdapter, scenario.priorMigrations);
        seedPopulatedPredecessorFields(candidateDb, scenario);

        const expectedAnnotations = scenario.has328 ? 3 : 2;
        const expectedBookmarks = scenario.has328 ? 4 : 3;
        const expectedHistory = scenario.has328 ? 13 : 12;
        installReconciliationAndCopyOrderTrigger(candidateDb, {
          annotations: expectedAnnotations,
          bookmarks: expectedBookmarks,
          history: expectedHistory,
        });

        const executedStatements: string[] = [];
        const recordingAdapter = createOrderRecordingAdapter(baseAdapter, executedStatements);
        await migrateDatabase(recordingAdapter);
        assertReconciliationPrecededStudyCopyAndDelete(executedStatements);

        // Any subsequent #328/#330/#339 migration sets are safe no-ops once at v11.
        await runSimpleMigrations(baseAdapter, scenario.followupMigrations);

        expect(await baseAdapter.getVersion(), scenario.label).toEqual({
          version: STUDY_STORAGE_MIGRATION_VERSION,
        });
        assertCoordinatedBookSchemaAndIndex(candidateDb);
        expect(listTableNames(candidateDb)).toEqual(
          expect.arrayContaining(['annotations', 'bookmarks', 'reading_history']),
        );
        assertV7StatePreserved(candidateDb);

        expect(
          candidateDb
            .prepare(
              `SELECT file_id, file_name, remote_file_size, chapter_epub_index, multi_file_chapter, sync_progress,
                      downloaded_bytes, downloaded_pages, chapter_key, sort_order, min_number, volume_number
               FROM books WHERE id = ?`,
            )
            .get('srv_active:1:10'),
          scenario.label,
        ).toEqual({
          file_id: scenario.has328 ? 1001 : null,
          file_name: scenario.has328 ? 'book-ten.epub' : null,
          remote_file_size: scenario.has328 || scenario.has330 ? 24576 : null,
          chapter_epub_index: 0,
          multi_file_chapter: 0,
          sync_progress: 1,
          downloaded_bytes: scenario.has330 ? 20480 : null,
          downloaded_pages: scenario.has330 ? 100 : null,
          chapter_key: scenario.has330 ? '10:24576' : null,
          sort_order: scenario.has339 ? 1.5 : null,
          min_number: scenario.has339 ? 1 : null,
          volume_number: scenario.has339 ? 2 : null,
        });

        if (scenario.has328) {
          expect(
            candidateDb
              .prepare(
                `SELECT file_id, file_name, remote_file_size, chapter_epub_index, multi_file_chapter, sync_progress
                 FROM books WHERE server_id = ? AND file_id = ?`,
              )
              .get('srv_active', 2115),
            scenario.label,
          ).toEqual({
            file_id: 2115,
            file_name: 'book-eleven-part2.epub',
            remote_file_size: 65536,
            chapter_epub_index: 1,
            multi_file_chapter: 1,
            sync_progress: 0,
          });
          expect(
            candidateDb
              .prepare('SELECT id FROM annotations WHERE book_id = ?')
              .get('srv_active:1:11:2115'),
          ).toEqual({ id: 'srv_active:1:11:2115:ann-multifile' });
          expect(
            candidateDb
              .prepare('SELECT id FROM bookmarks WHERE book_id = ?')
              .get('srv_active:1:11:2115'),
          ).toEqual({ id: 'srv_active:1:11:2115:bm-multifile' });
          expect(
            candidateDb
              .prepare('SELECT id FROM reading_history WHERE book_id = ?')
              .get('srv_active:1:11:2115'),
          ).toEqual({ id: 'hist-multifile' });
        }

        expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({
          total: expectedAnnotations,
        });
        expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({
          total: expectedBookmarks,
        });
        expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
          total: expectedHistory,
        });
        expect(candidateDb.prepare('SELECT key FROM preferences ORDER BY key ASC').all()).toEqual([
          { key: 'readerAnnotations:srv_deleted:9:99' },
          { key: 'readerBookmarks:srv_deleted:9:99' },
          { key: 'readerFontScale' },
          { key: 'readerHistory:srv_deleted:9:99' },
          { key: 'uiTheme' },
        ]);
      } finally {
        candidateDb.close();
      }
    }
    db = undefined;
  });

  it('upgrades populated v7 databases cleanly when #345 lands first (reconciling v8-v10 before copying/deleting legacy preferences) and #328/#330/#339 migrations run afterward', async () => {
    db = createV7Database();
    seedV7StudyPreferencesFixture(db);
    const baseAdapter = createMigrationAdapter(db);

    installReconciliationAndCopyOrderTrigger(db, {
      annotations: 2,
      bookmarks: 3,
      history: 12,
    });
    const executedStatements: string[] = [];
    const recordingAdapter = createOrderRecordingAdapter(baseAdapter, executedStatements);

    await migrateDatabase(recordingAdapter);
    assertReconciliationPrecededStudyCopyAndDelete(executedStatements);

    for (const subsequentMigrations of [
      pr330OnlyMigrations,
      pr330And328OrderedMigrations,
      pr330And328And339OrderedMigrations,
      pr328OnlyMigrations,
      pr328And330CombinedV8Migrations,
      pr328And339SequentialMigrations,
      pr330And339SequentialMigrations,
      pr328And330And339CombinedMigrations,
    ]) {
      await runSimpleMigrations(baseAdapter, subsequentMigrations);
    }
    await migrateDatabase(baseAdapter);

    expect(await baseAdapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    assertCoordinatedBookSchemaAndIndex(db);
    expect(listTableNames(db)).toEqual(
      expect.arrayContaining(['annotations', 'bookmarks', 'reading_history']),
    );
    assertV7StatePreserved(db);
    expect(
      db
        .prepare(
          `SELECT file_id, file_name, remote_file_size, chapter_epub_index, multi_file_chapter, sync_progress,
                  downloaded_bytes, downloaded_pages, chapter_key, sort_order, min_number, volume_number
           FROM books WHERE id = ?`,
        )
        .get('srv_active:1:10'),
    ).toEqual({
      file_id: null,
      file_name: null,
      remote_file_size: null,
      chapter_epub_index: 0,
      multi_file_chapter: 0,
      sync_progress: 1,
      downloaded_bytes: null,
      downloaded_pages: null,
      chapter_key: null,
      sort_order: null,
      min_number: null,
      volume_number: null,
    });
    expect(db.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({ total: 2 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({ total: 3 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
      total: 12,
    });
  });

  it('reconciles missing #328 and #330 v8 books columns and index if an uncoordinated v8 migration added only #339 columns before #345 runs', async () => {
    db = createV7Database();
    seedV7StudyPreferencesFixture(db);
    const baseAdapter = createMigrationAdapter(db);

    await runSimpleMigrations(baseAdapter, pr339OnlyV8Migrations);
    seedPopulatedPredecessorFields(db, { has328: false, has330: false, has339: true });
    expect(await baseAdapter.getVersion()).toEqual({ version: 8 });

    installReconciliationAndCopyOrderTrigger(db, {
      annotations: 2,
      bookmarks: 3,
      history: 12,
    });
    const executedStatements: string[] = [];
    await migrateDatabase(createOrderRecordingAdapter(baseAdapter, executedStatements));
    assertReconciliationPrecededStudyCopyAndDelete(executedStatements);

    expect(await baseAdapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    assertCoordinatedBookSchemaAndIndex(db);
    expect(
      db
        .prepare(
          'SELECT chapter_epub_index, multi_file_chapter, sync_progress, sort_order, min_number, volume_number FROM books WHERE id = ?',
        )
        .get('srv_active:1:10'),
    ).toEqual({
      chapter_epub_index: 0,
      multi_file_chapter: 0,
      sync_progress: 1,
      sort_order: 1.5,
      min_number: 1,
      volume_number: 2,
    });
    expect(db.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({ total: 2 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({ total: 3 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
      total: 12,
    });
  });

  it('copies every supported legacy annotation, bookmark, and history record into study tables before deleting legacy preferences', async () => {
    db = createV7Database();
    seedV7StudyPreferencesFixture(db);
    const adapter = createMigrationAdapter(db);

    // SQLite trigger proves inside the database engine that when any legacy preference row is
    // deleted, all coordinated books columns, index, and active-server study records ALREADY exist.
    installReconciliationAndCopyOrderTrigger(db, {
      annotations: 2,
      bookmarks: 3,
      history: 12,
    });

    await migrateDatabase(adapter);

    const annotations = db
      .prepare('SELECT * FROM annotations ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    expect(annotations).toEqual([
      expect.objectContaining({
        id: 'srv_active:1:10:ann-minimal',
        book_id: 'srv_active:1:10',
        remote_id: null,
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        xpath: '//body/DocFragment[2]/body',
        ending_xpath: '//body/DocFragment[2]/body',
        page_number: 1,
        slot_index: 0,
        contains_spoiler: 0,
        context: 'Minimal legacy highlight',
        chapter_title: null,
        excerpt: 'Minimal legacy highlight',
        note: 'Minimal note',
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        sync_state: 'pending_create',
      }),
      expect.objectContaining({
        id: 'srv_active:1:10:ann-extended',
        book_id: 'srv_active:1:10',
        remote_id: 77,
        cfi: 'epubcfi(/6/6!/4/8/1:4)',
        xpath: '//body/DocFragment[3]/body/p[4]',
        ending_xpath: '//body/DocFragment[3]/body/p[5]',
        page_number: 2,
        slot_index: 2,
        contains_spoiler: 1,
        context: 'Extended surrounding context',
        chapter_title: 'Chapter Three',
        excerpt: 'Extended legacy highlight',
        note: 'Extended note',
        created_at: '2026-01-03T00:00:00.000Z',
        updated_at: '2026-01-04T00:00:00.000Z',
        sync_state: 'synced',
      }),
    ]);

    const bookmarks = db
      .prepare('SELECT * FROM bookmarks ORDER BY saved_at ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    expect(bookmarks).toEqual([
      expect.objectContaining({
        id: 'srv_active:1:10:bm-minimal',
        book_id: 'srv_active:1:10',
        remote_id: null,
        cfi: 'epubcfi(/6/4!/4/2)',
        xpath: '//body/DocFragment[2]/body',
        href: 'Text/ch2.xhtml',
        percentage: 0.25,
        page_number: 1,
        label: 'Chapter Two',
        excerpt: '',
        sync_state: 'pending_create',
      }),
      expect.objectContaining({
        id: 'srv_active:1:10:bm-duplicate-label',
        book_id: 'srv_active:1:10',
        page_number: 1,
        label: 'Chapter Two (2)',
        sync_state: 'pending_create',
      }),
      expect.objectContaining({
        id: 'srv_active:1:10:bm-extended',
        book_id: 'srv_active:1:10',
        remote_id: 91,
        xpath: '//body/DocFragment[4]/body/h2[1]',
        page_number: 3,
        label: 'Synced PToC Mark',
        excerpt: 'Heading excerpt',
        remote_title: 'Synced PToC Mark',
        remote_page_number: 3,
        sync_state: 'synced',
      }),
    ]);

    const history = db
      .prepare('SELECT book_id, id FROM reading_history ORDER BY id ASC')
      .all() as Array<{ book_id: string; id: string }>;
    expect(history).toHaveLength(12);
    expect(history.every((entry) => entry.book_id === 'srv_active:1:11')).toBe(true);

    const remainingPrefs = db
      .prepare('SELECT key FROM preferences ORDER BY key ASC')
      .all() as Array<{ key: string }>;
    expect(remainingPrefs).toEqual([
      { key: 'readerAnnotations:srv_deleted:9:99' },
      { key: 'readerBookmarks:srv_deleted:9:99' },
      { key: 'readerFontScale' },
      { key: 'readerHistory:srv_deleted:9:99' },
      { key: 'uiTheme' },
    ]);
  });

  it('rolls back the v11 migration and leaves all source preferences intact if any query or study insert fails across #330/#328/#339 v8-v10 predecessors, then succeeds on retry', async () => {
    for (const priorCase of [
      { migrations: pr330OnlyMigrations, has328: false, has330: true, has339: false },
      { migrations: pr330And328OrderedMigrations, has328: true, has330: true, has339: false },
      {
        migrations: pr330And328And339OrderedMigrations,
        has328: true,
        has330: true,
        has339: true,
      },
      { migrations: pr328OnlyMigrations, has328: true, has330: false, has339: false },
    ] as const) {
      const candidateDb = createV7Database();
      try {
        seedV7StudyPreferencesFixture(candidateDb);
        const adapter = createMigrationAdapter(candidateDb);

        await runSimpleMigrations(adapter, priorCase.migrations);
        const has328 = priorCase.has328;
        seedPopulatedPredecessorFields(candidateDb, {
          has328: priorCase.has328,
          has330: priorCase.has330,
          has339: priorCase.has339,
        });

        const preferencesBefore = candidateDb
          .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
          .all();

        // 1. Transient query error while reading legacy preferences aborts before touching preferences.
        const failingQueryAdapter: Parameters<typeof migrateDatabase>[0] = {
          ...adapter,
          query(statement, values) {
            if (statement.includes('FROM preferences')) {
              return Promise.reject(new Error('SQLITE_BUSY: database is locked'));
            }
            return adapter.query(statement, values);
          },
        };
        await expect(migrateDatabase(failingQueryAdapter)).rejects.toThrow(/SQLITE_BUSY/);
        expect(
          candidateDb
            .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
            .all(),
        ).toEqual(preferencesBefore);
        expect(await adapter.getVersion()).toEqual({ version: 10 });

        // 2. Inject NOT NULL violations on annotations, bookmarks, and reading_history inserts in turn.
        for (const targetInsert of [
          'INSERT INTO annotations',
          'INSERT INTO bookmarks',
          'INSERT INTO reading_history',
        ]) {
          const failingInsertAdapter: Parameters<typeof migrateDatabase>[0] = {
            ...adapter,
            executeSet(tasks, transaction) {
              let injected = false;
              const injectedTasks = tasks.map((task) => {
                if (!injected && task.statement?.includes(targetInsert)) {
                  injected = true;
                  const values = [...(task.values ?? [])];
                  values[values.length - 1] =
                    targetInsert === 'INSERT INTO reading_history'
                      ? null
                      : values[values.length - 1];
                  if (targetInsert !== 'INSERT INTO reading_history') {
                    // Null out a NOT NULL column (created_at on annotations, saved_at on bookmarks)
                    const nullIndex = targetInsert === 'INSERT INTO annotations' ? 13 : 12;
                    values[nullIndex] = null;
                  }
                  return { statement: task.statement, values };
                }
                return task;
              });
              return adapter.executeSet(injectedTasks, transaction);
            },
          };

          await expect(migrateDatabase(failingInsertAdapter)).rejects.toThrow(/NOT NULL/i);

          const preferencesAfterRollback = candidateDb
            .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
            .all();
          expect(preferencesAfterRollback).toEqual(preferencesBefore);
          expect(await adapter.getVersion()).toEqual({ version: 10 });
          expect(listTableNames(candidateDb)).not.toContain('annotations');
          expect(listTableNames(candidateDb)).not.toContain('bookmarks');
          expect(listTableNames(candidateDb)).not.toContain('reading_history');
        }

        // 3. Inject a FOREIGN KEY violation on the final reading_history insert.
        const failingFinalFkAdapter: Parameters<typeof migrateDatabase>[0] = {
          ...adapter,
          executeSet(tasks, transaction) {
            const lastHistoryIndex = tasks.reduce(
              (found, task, index) =>
                task.statement?.includes('INSERT INTO reading_history') ? index : found,
              -1,
            );
            const injectedTasks = tasks.map((task, index) => {
              if (index !== lastHistoryIndex) return task;
              const values = [...(task.values ?? [])];
              values[0] = 'srv_missing:999:999';
              return { ...task, values };
            });
            return adapter.executeSet(injectedTasks, transaction);
          },
        };
        await expect(migrateDatabase(failingFinalFkAdapter)).rejects.toThrow(/FOREIGN KEY/i);
        expect(
          candidateDb
            .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
            .all(),
        ).toEqual(preferencesBefore);
        expect(await adapter.getVersion()).toEqual({ version: 10 });
        expect(listTableNames(candidateDb)).not.toContain('annotations');
        expect(listTableNames(candidateDb)).not.toContain('bookmarks');
        expect(listTableNames(candidateDb)).not.toContain('reading_history');

        // 4. Retrying once the failure is cleared reconciles missing columns and migrates every supported record cleanly.
        await migrateDatabase(adapter);
        expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
        assertCoordinatedBookSchemaAndIndex(candidateDb);
        expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({
          total: has328 ? 3 : 2,
        });
        expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({
          total: has328 ? 4 : 3,
        });
        expect(candidateDb.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
          total: has328 ? 13 : 12,
        });
        expect(
          candidateDb
            .prepare(
              "SELECT key FROM preferences WHERE key LIKE 'readerAnnotations:%' OR key LIKE 'readerBookmarks:%' OR key LIKE 'readerHistory:%' ORDER BY key ASC",
            )
            .all(),
        ).toEqual([
          { key: 'readerAnnotations:srv_deleted:9:99' },
          { key: 'readerBookmarks:srv_deleted:9:99' },
          { key: 'readerHistory:srv_deleted:9:99' },
        ]);
      } finally {
        candidateDb.close();
      }
    }
    db = undefined;
  });

  function createActualV10Database(): DatabaseSync {
    const target = new DatabaseSync(':memory:');
    target.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.slice(0, 10)) {
      target.exec(migration.statements);
      target.exec(`PRAGMA user_version = ${migration.version};`);
    }
    return target;
  }

  it('preserves malformed, unmatched, and no-active-book preference entries and proves rollback/retry on the actual v10->v11 predecessor', async () => {
    // 1. No-active-book on actual v10 -> v11 predecessor (both empty server_config and empty active books).
    for (const hasServerRow of [false, true] as const) {
      const noActiveDb = createActualV10Database();
      try {
        if (hasServerRow) {
          noActiveDb
            .prepare(
              `INSERT INTO server_config
                (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
                VALUES ('srv_active', 'Active Kavita', 'https://active.example', 'srv_active_key', '0.8.8', '2026-02-01T00:00:00.000Z')`,
            )
            .run();
        }
        const insertPref = noActiveDb.prepare(
          'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
        );
        insertPref.run('uiTheme', 'eink', '2026-02-01T00:00:00.000Z');
        insertPref.run(
          'readerAnnotations:srv_active:1:10',
          JSON.stringify([
            {
              id: 'ann-no-active',
              cfi: 'epubcfi(/6/4!/4/2/1:0)',
              excerpt: 'No active book highlight',
              note: 'Keep until books sync',
              createdAt: '2026-02-01T00:00:00.000Z',
            },
          ]),
          '2026-02-01T00:00:00.000Z',
        );
        insertPref.run('readerBookmarks:srv_active:1:10', '{broken', '2026-02-01T00:00:00.000Z');
        insertPref.run('readerHistory:srv_active:1:10', '[]', '2026-02-01T00:00:00.000Z');

        const prefsBefore = noActiveDb
          .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
          .all();
        noActiveDb.exec(`
          CREATE TRIGGER forbid_any_preference_delete_when_no_active_book
          BEFORE DELETE ON preferences
          BEGIN
            SELECT RAISE(ABORT, 'preferences must not be deleted when no active book exists');
          END;
        `);

        const adapter = createMigrationAdapter(noActiveDb);
        expect(await adapter.getVersion()).toEqual({ version: 10 });
        await migrateDatabase(adapter);
        expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
        expect(
          noActiveDb
            .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
            .all(),
        ).toEqual(prefsBefore);
        expect(noActiveDb.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({
          total: 0,
        });
        expect(noActiveDb.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({
          total: 0,
        });
        expect(noActiveDb.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
          total: 0,
        });
      } finally {
        noActiveDb.close();
      }
    }

    // 2. Populated actual v10 -> v11 predecessor with valid, malformed, and unmatched entries + rollback/retry.
    db = createActualV10Database();
    seedV7StudyPreferencesFixture(db);
    seedPopulatedPredecessorFields(db, { has328: true, has330: true, has339: true });
    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, format, metadata_refreshed_at, download_status, pages, pages_read, created_at)
        VALUES ('srv_active:1:12', 'srv_active', 1, 1, 12, 12, 'Book Twelve', 'epub', '2026-01-01T00:00:00.000Z', 'none', 90, 0, '2026-01-01T00:00:00.000Z')`,
    ).run();

    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    // Valid empty array on active book (safe to remove)
    insertPref.run('readerHistory:srv_active:1:10', '[]', '2026-01-07T00:00:00.000Z');
    // Malformed entries on active books (must all be preserved)
    insertPref.run(
      'readerAnnotations:srv_active:1:11',
      '{corrupt-json',
      '2026-01-07T00:00:00.000Z',
    );
    insertPref.run(
      'readerBookmarks:srv_active:1:11',
      JSON.stringify([
        {
          id: 'valid-bm',
          cfi: 'epubcfi(/6/4!/4/2)',
          href: 'ch2.xhtml',
          percentage: 0.25,
          label: 'Valid Part',
          savedAt: '2026-01-07T00:00:00.000Z',
        },
        { id: 'malformed-part-missing-fields' },
      ]),
      '2026-01-07T00:00:00.000Z',
    );
    insertPref.run(
      'readerAnnotations:srv_active:1:12',
      '{"not":"array"}',
      '2026-01-07T00:00:00.000Z',
    );
    insertPref.run('readerBookmarks:srv_active:1:12', '', '2026-01-07T00:00:00.000Z');
    insertPref.run(
      'readerHistory:srv_active:1:12',
      JSON.stringify([
        { id: 'bad-hist', cfi: 'epubcfi(/6/2)', href: 'c.xhtml', percentage: 'NaN' },
      ]),
      '2026-01-07T00:00:00.000Z',
    );
    insertPref.run('readerAnnotations:', '[]', '2026-01-07T00:00:00.000Z');
    // Unmatched book ID on active server (must be preserved)
    insertPref.run(
      'readerAnnotations:srv_active:9:999',
      JSON.stringify([
        {
          id: 'unmatched-active-server-book',
          cfi: 'epubcfi(/6/2!/4/2)',
          excerpt: 'Missing book row',
          note: 'Preserve me',
          createdAt: '2026-01-07T00:00:00.000Z',
        },
      ]),
      '2026-01-07T00:00:00.000Z',
    );

    const adapter = createMigrationAdapter(db);
    expect(await adapter.getVersion()).toEqual({ version: 10 });
    const preferencesBefore = db
      .prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC')
      .all();

    // Fault 1: query error reading books aborts cleanly at v10.
    await expect(
      migrateDatabase({
        ...adapter,
        query(statement, values) {
          if (statement.includes('SELECT books.id FROM books')) {
            return Promise.reject(new Error('SQLITE_BUSY: books locked'));
          }
          return adapter.query(statement, values);
        },
      }),
    ).rejects.toThrow(/SQLITE_BUSY/);
    expect(await adapter.getVersion()).toEqual({ version: 10 });
    expect(
      db.prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC').all(),
    ).toEqual(preferencesBefore);

    // Fault 2: failure during DELETE FROM preferences rolls back table creation and all inserts.
    await expect(
      migrateDatabase({
        ...adapter,
        executeSet(tasks, transaction) {
          const patched = tasks.map((task) =>
            task.statement?.includes('DELETE FROM preferences')
              ? {
                  statement:
                    'INSERT INTO reading_history VALUES (NULL, NULL, NULL, NULL, NULL, NULL, NULL);',
                  values: [],
                }
              : task,
          );
          return adapter.executeSet(patched, transaction);
        },
      }),
    ).rejects.toThrow(/NOT NULL/i);
    expect(await adapter.getVersion()).toEqual({ version: 10 });
    expect(listTableNames(db)).not.toContain('annotations');
    expect(listTableNames(db)).not.toContain('bookmarks');
    expect(listTableNames(db)).not.toContain('reading_history');
    expect(
      db.prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC').all(),
    ).toEqual(preferencesBefore);

    // Install trigger guarding preserved keys and copy-before-delete order on the actual v10->v11 run.
    const expectedDeletedKeys = [
      'readerAnnotations:srv_active:1:10',
      'readerBookmarks:srv_active:1:10',
      'readerHistory:srv_active:1:10',
      'readerHistory:srv_active:1:11',
      'readerAnnotations:srv_active:1:11:2115',
      'readerBookmarks:srv_active:1:11:2115',
      'readerHistory:srv_active:1:11:2115',
    ];
    const quotedAllowedDeletes = expectedDeletedKeys.map((key) => `'${key}'`).join(', ');
    db.exec(`
      CREATE TRIGGER guard_v10_to_v11_preference_deletes
      BEFORE DELETE ON preferences
      BEGIN
        SELECT CASE
          WHEN OLD.key NOT IN (${quotedAllowedDeletes})
          THEN RAISE(ABORT, 'preserved malformed, unmatched, or non-study preference was deleted')
          WHEN (SELECT COUNT(*) FROM annotations) < 3
            OR (SELECT COUNT(*) FROM bookmarks) < 4
            OR (SELECT COUNT(*) FROM reading_history) < 13
          THEN RAISE(ABORT, 'active preference deleted before study rows were copied')
        END;
      END;
    `);

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    expect(db.prepare('SELECT COUNT(*) AS total FROM annotations').get()).toEqual({ total: 3 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM bookmarks').get()).toEqual({ total: 4 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM reading_history').get()).toEqual({
      total: 13,
    });

    const expectedPreservedPreferences = preferencesBefore.filter(
      (row) => !expectedDeletedKeys.includes((row as { key: string }).key),
    );
    expect(
      db.prepare('SELECT key, value, updated_at FROM preferences ORDER BY key ASC').all(),
    ).toEqual(expectedPreservedPreferences);
  });

  it('proves native SQLite v10->v11 and browser localStorage parity across valid, malformed, unmatched, and no-active-book preferences including rollback and retry', async () => {
    const BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';
    class NodeMemoryStorage implements Storage {
      private readonly map = new Map<string, string>();
      failWrites = false;
      get length(): number {
        return this.map.size;
      }
      clear(): void {
        this.map.clear();
      }
      getItem(key: string): string | null {
        return this.map.get(key) ?? null;
      }
      key(index: number): string | null {
        return [...this.map.keys()][index] ?? null;
      }
      removeItem(key: string): void {
        this.map.delete(key);
      }
      setItem(key: string, value: string): void {
        if (this.failWrites) throw new Error('QuotaExceededError');
        this.map.set(key, value);
      }
    }

    const previousWindow = (globalThis as { window?: unknown }).window;
    const storage = new NodeMemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: storage },
    });

    const serverConfig = {
      id: 'srv_active',
      displayName: 'Active Kavita',
      baseUrl: 'https://active.example',
      credentialRef: 'server_srv_active_api_key',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-02-01T00:00:00.000Z',
    };
    const activeBooks: BookRecord[] = [
      {
        ...baseBook,
        id: 'srv_active:1:10',
        serverId: 'srv_active',
        libraryId: 1,
        seriesId: 1,
        volumeId: 10,
        chapterId: 10,
        title: 'Book Ten',
      },
      {
        ...baseBook,
        id: 'srv_active:1:11:2115',
        serverId: 'srv_active',
        libraryId: 1,
        seriesId: 1,
        volumeId: 11,
        chapterId: 11,
        title: 'Book Eleven (Part 2)',
      },
      {
        ...baseBook,
        id: 'srv_active:1:12',
        serverId: 'srv_active',
        libraryId: 1,
        seriesId: 1,
        volumeId: 12,
        chapterId: 12,
        title: 'Book Twelve',
      },
    ];
    const sharedPreferences: Record<string, string> = {
      uiTheme: 'eink',
      readerFontScale: '1.15',
      'readerAnnotations:srv_active:1:10': JSON.stringify([
        {
          id: 'ann-1',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          excerpt: 'Highlight one',
          note: 'Note one',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'ann-2',
          cfi: 'epubcfi(/6/6!/4/8/1:4)',
          excerpt: 'Highlight two',
          note: 'Note two',
          createdAt: '2026-01-03T00:00:00.000Z',
          updatedAt: '2026-01-04T00:00:00.000Z',
          remoteId: 77,
          xpath: '//body/DocFragment[3]/body/p[4]',
          endingXPath: '//body/DocFragment[3]/body/p[5]',
          pageNumber: 2,
          context: 'Surrounding context',
          chapterTitle: 'Chapter Three',
          slotIndex: 2,
          containsSpoiler: true,
          syncState: 'synced',
        },
      ]),
      'readerBookmarks:srv_active:1:10': JSON.stringify([
        {
          id: 'bm-1',
          cfi: 'epubcfi(/6/4!/4/2)',
          href: 'Text/ch2.xhtml',
          percentage: 0.25,
          label: 'Same Label',
          savedAt: '2026-01-02T10:00:00.000Z',
        },
        {
          id: 'bm-2',
          cfi: 'epubcfi(/6/4!/4/6)',
          href: 'Text/ch2.xhtml',
          percentage: 0.3,
          label: 'Same Label',
          savedAt: '2026-01-02T11:00:00.000Z',
        },
      ]),
      'readerHistory:srv_active:1:11:2115': JSON.stringify(
        Array.from({ length: 14 }, (_, idx) => ({
          id: `hist-${idx + 1}`,
          cfi: `epubcfi(/6/2!/4/${(idx + 1) * 2})`,
          href: 'Text/part2.xhtml',
          percentage: (idx + 1) / 20,
          label: `${(idx + 1) * 5}%`,
          savedAt: `2026-01-${String(idx + 1).padStart(2, '0')}T00:00:00.000Z`,
          extraFieldIgnoredInSqlite: 'ignored',
        })),
      ),
      'readerBookmarks:srv_active:1:11:2115': '[]',
      // Malformed active-book entries
      'readerAnnotations:srv_active:1:12': '{malformed',
      'readerBookmarks:srv_active:1:12': JSON.stringify([
        {
          id: 'valid-item',
          cfi: 'epubcfi(/6/2!/4/2)',
          href: 'ch1.xhtml',
          percentage: 0.1,
          label: 'Valid',
          savedAt: '2026-01-05T00:00:00.000Z',
        },
        { id: 'invalid-item' },
      ]),
      'readerHistory:srv_active:1:12': '{"bad":true}',
      'readerAnnotations:': '[]',
      // Unmatched entries
      'readerAnnotations:srv_active:9:999': JSON.stringify([
        {
          id: 'unmatched-book',
          cfi: 'epubcfi(/6/2!/4/2)',
          excerpt: 'Unmatched',
          note: 'Preserved',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]),
      'readerBookmarks:srv_other:1:10': JSON.stringify([
        {
          id: 'other-server-bm',
          cfi: 'epubcfi(/6/2!/4/2)',
          href: 'ch1.xhtml',
          percentage: 0.2,
          label: 'Other Server',
          savedAt: '2026-01-01T00:00:00.000Z',
        },
      ]),
    };

    const readNativeSnapshot = (targetDb: DatabaseSync, bookIds: readonly string[]) => ({
      annotationsByBook: Object.fromEntries(
        bookIds.map((bookId) => [
          bookId,
          (
            targetDb
              .prepare(
                "SELECT * FROM annotations WHERE book_id=? AND sync_state!='pending_delete' ORDER BY created_at ASC, id ASC",
              )
              .all(bookId) as Array<Record<string, unknown>>
          ).map((row) => toStoredAnnotation(mapAnnotationRow(row))),
        ]),
      ),
      bookmarksByBook: Object.fromEntries(
        bookIds.map((bookId) => [
          bookId,
          (
            targetDb
              .prepare(
                "SELECT * FROM bookmarks WHERE book_id=? AND sync_state!='pending_delete' ORDER BY saved_at DESC, id ASC",
              )
              .all(bookId) as Array<Record<string, unknown>>
          ).map((row) => toStoredBookmark(mapBookmarkRow(row))),
        ]),
      ),
      historyByBook: Object.fromEntries(
        bookIds.map((bookId) => [
          bookId,
          (
            targetDb
              .prepare(
                'SELECT id, cfi, href, percentage, label, saved_at FROM reading_history WHERE book_id=? ORDER BY saved_at DESC, id ASC LIMIT 15',
              )
              .all(bookId) as Array<Record<string, unknown>>
          ).map((row) => ({
            id: String(row.id),
            cfi: String(row.cfi),
            href: String(row.href),
            percentage: Number(row.percentage),
            label: String(row.label),
            savedAt: String(row.saved_at),
          })),
        ]),
      ),
      preferences: Object.fromEntries(
        (
          targetDb.prepare('SELECT key, value FROM preferences ORDER BY key ASC').all() as Array<{
            key: string;
            value: string;
          }>
        ).map((row) => [row.key, row.value]),
      ),
    });

    const readBrowserSnapshot = async (
      bookIds: readonly string[],
      allPreferenceKeys: readonly string[],
    ) => {
      const prefMap = await getPreferences(allPreferenceKeys);
      return {
        annotationsByBook: Object.fromEntries(
          await Promise.all(
            bookIds.map(async (bookId) => [bookId, await getBookAnnotations(bookId)] as const),
          ),
        ),
        bookmarksByBook: Object.fromEntries(
          await Promise.all(
            bookIds.map(async (bookId) => [bookId, await getBookBookmarks(bookId)] as const),
          ),
        ),
        historyByBook: Object.fromEntries(
          await Promise.all(
            bookIds.map(async (bookId) => [bookId, await getBookHistory(bookId)] as const),
          ),
        ),
        preferences: Object.fromEntries(
          [...prefMap.entries()].sort(([keyA], [keyB]) => keyA.localeCompare(keyB)),
        ),
      };
    };

    try {
      const allPrefKeys = Object.keys(sharedPreferences);
      const bookIds = activeBooks.map((book) => book.id);

      // Parity A: No-active-book state on v10 -> v11 SQLite vs Browser localStorage.
      const noActiveSqlite = createActualV10Database();
      try {
        noActiveSqlite
          .prepare(
            `INSERT INTO server_config
              (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            serverConfig.id,
            serverConfig.displayName,
            serverConfig.baseUrl,
            serverConfig.credentialRef,
            serverConfig.kavitaVersion,
            serverConfig.lastConnectedAt,
          );
        const insPref = noActiveSqlite.prepare(
          'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
        );
        for (const [key, value] of Object.entries(sharedPreferences)) {
          insPref.run(key, value, '2026-02-01T00:00:00.000Z');
        }
        await migrateDatabase(createMigrationAdapter(noActiveSqlite));

        storage.setItem(
          BROWSER_STORAGE_KEY,
          JSON.stringify({
            serverConfig,
            books: [],
            readingState: {},
            syncQueue: {},
            preferences: sharedPreferences,
          }),
        );
        const browserNoActive = await readBrowserSnapshot(bookIds, allPrefKeys);
        const nativeNoActive = readNativeSnapshot(noActiveSqlite, bookIds);
        expect(browserNoActive).toEqual(nativeNoActive);
      } finally {
        noActiveSqlite.close();
      }

      // Parity B: Populated v10 -> v11 SQLite vs Browser localStorage across rollback and retry.
      db = createActualV10Database();
      db.prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        serverConfig.id,
        serverConfig.displayName,
        serverConfig.baseUrl,
        serverConfig.credentialRef,
        serverConfig.kavitaVersion,
        serverConfig.lastConnectedAt,
      );
      const insBook = db.prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, format, metadata_refreshed_at, download_status, pages, pages_read, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'epub', '2026-02-01T00:00:00.000Z', 'none', 100, 0, '2026-02-01T00:00:00.000Z')`,
      );
      for (const book of activeBooks) {
        insBook.run(
          book.id,
          book.serverId,
          book.libraryId,
          book.seriesId,
          book.volumeId,
          book.chapterId,
          book.title,
        );
      }
      const insPref = db.prepare(
        'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
      );
      for (const [key, value] of Object.entries(sharedPreferences)) {
        insPref.run(key, value, '2026-02-01T00:00:00.000Z');
      }

      storage.setItem(
        BROWSER_STORAGE_KEY,
        JSON.stringify({
          serverConfig,
          books: activeBooks,
          readingState: {},
          syncQueue: {},
          preferences: sharedPreferences,
        }),
      );

      // Inject rollback on both Native v10 -> v11 and Browser write, and prove parity of rolled-back state.
      const baseAdapter = createMigrationAdapter(db);
      await expect(
        migrateDatabase({
          ...baseAdapter,
          executeSet(tasks, transaction) {
            const broken = tasks.map((task) =>
              task.statement?.includes('INSERT INTO bookmarks')
                ? {
                    statement: task.statement,
                    values: (task.values ?? []).map((val, i) => (i === 12 ? null : val)),
                  }
                : task,
            );
            return baseAdapter.executeSet(broken, transaction);
          },
        }),
      ).rejects.toThrow(/NOT NULL/i);

      storage.failWrites = true;
      const browserRolledBack = await readBrowserSnapshot(bookIds, allPrefKeys);
      const nativeRolledBackPrefs = Object.fromEntries(
        (
          db.prepare('SELECT key, value FROM preferences ORDER BY key ASC').all() as Array<{
            key: string;
            value: string;
          }>
        ).map((row) => [row.key, row.value]),
      );
      expect(browserRolledBack.preferences).toEqual(nativeRolledBackPrefs);
      expect(await baseAdapter.getVersion()).toEqual({ version: 10 });

      // Clear faults and retry both Native v10 -> v11 and Browser migration, proving exact parity.
      storage.failWrites = false;
      await migrateDatabase(baseAdapter);
      expect(await baseAdapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });

      const nativeMigrated = readNativeSnapshot(db, bookIds);
      const browserMigrated = await readBrowserSnapshot(bookIds, allPrefKeys);
      expect(browserMigrated).toEqual(nativeMigrated);
      await expect(getServerAnnotations(serverConfig.id)).resolves.toHaveLength(1);
    } finally {
      if (previousWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: previousWindow,
        });
      }
    }
  });

  it('keeps v10->v11 migrated annotations and bookmarks local-only for sync_progress=0 sibling EPUBs with exact SQLite and browser parity', async () => {
    const BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';
    const previousWindow = (globalThis as { window?: unknown }).window;
    const map = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (key) => map.get(key) ?? null,
      key: (index) => [...map.keys()][index] ?? null,
      removeItem: (key) => {
        map.delete(key);
      },
      setItem: (key, value) => {
        map.set(key, value);
      },
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: storage },
    });

    const serverConfig = {
      id: 'srv_active',
      displayName: 'Active Kavita',
      baseUrl: 'https://active.example',
      credentialRef: 'server_srv_active_api_key',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-02-01T00:00:00.000Z',
    };
    const primaryBook: BookRecord = {
      ...baseBook,
      id: 'srv_active:1:11',
      serverId: 'srv_active',
      libraryId: 1,
      seriesId: 1,
      volumeId: 11,
      chapterId: 11,
      title: 'Book Eleven (Part 1)',
      syncProgress: true,
    };
    const siblingBook: BookRecord = {
      ...baseBook,
      id: 'srv_active:1:11:2115',
      serverId: 'srv_active',
      libraryId: 1,
      seriesId: 1,
      volumeId: 11,
      chapterId: 11,
      title: 'Book Eleven (Part 2)',
      syncProgress: false,
    };
    const legacyPreferences: Record<string, string> = {
      'readerAnnotations:srv_active:1:11': JSON.stringify([
        {
          id: 'ann-primary',
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          excerpt: 'Primary quote',
          note: 'Needs remote upload',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ]),
      'readerAnnotations:srv_active:1:11:2115': JSON.stringify([
        {
          id: 'ann-sibling',
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          excerpt: 'Sibling local quote',
          note: 'Stays local',
          createdAt: '2026-01-03T00:00:00.000Z',
        },
        {
          id: 'ann-sibling-deleted',
          cfi: 'epubcfi(/6/4!/4/4/1:0)',
          excerpt: 'Deleted local tombstone',
          note: '',
          createdAt: '2026-01-03T01:00:00.000Z',
          syncState: 'pending_delete',
        },
      ]),
      'readerBookmarks:srv_active:1:11:2115': JSON.stringify([
        {
          id: 'bm-sibling',
          cfi: 'epubcfi(/6/4!/4/2)',
          href: 'Text/part2.xhtml',
          percentage: 0.5,
          label: 'Sibling Bookmark',
          savedAt: '2026-01-03T02:00:00.000Z',
        },
        {
          id: 'bm-sibling-deleted',
          cfi: 'epubcfi(/6/4!/4/6)',
          href: 'Text/part2.xhtml',
          percentage: 0.6,
          label: 'Deleted Sibling Bookmark',
          savedAt: '2026-01-03T03:00:00.000Z',
          syncState: 'pending_delete',
        },
      ]),
    };

    try {
      db = createActualV10Database();
      db.prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        serverConfig.id,
        serverConfig.displayName,
        serverConfig.baseUrl,
        serverConfig.credentialRef,
        serverConfig.kavitaVersion,
        serverConfig.lastConnectedAt,
      );
      const insBook = db.prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, format, metadata_refreshed_at, download_status, pages, pages_read, created_at, sync_progress)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'epub', '2026-02-01T00:00:00.000Z', 'none', 100, 0, '2026-02-01T00:00:00.000Z', ?)`,
      );
      insBook.run(
        primaryBook.id,
        primaryBook.serverId,
        primaryBook.libraryId,
        primaryBook.seriesId,
        primaryBook.volumeId,
        primaryBook.chapterId,
        primaryBook.title,
        1,
      );
      insBook.run(
        siblingBook.id,
        siblingBook.serverId,
        siblingBook.libraryId,
        siblingBook.seriesId,
        siblingBook.volumeId,
        siblingBook.chapterId,
        siblingBook.title,
        0,
      );
      const insPref = db.prepare(
        'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
      );
      for (const [key, value] of Object.entries(legacyPreferences)) {
        insPref.run(key, value, '2026-02-01T00:00:00.000Z');
      }

      await migrateDatabase(createMigrationAdapter(db));

      expect(
        db.prepare('SELECT id, book_id, sync_state FROM annotations ORDER BY id ASC').all(),
      ).toEqual([
        {
          id: 'srv_active:1:11:2115:ann-sibling',
          book_id: siblingBook.id,
          sync_state: 'synced',
        },
        {
          id: 'srv_active:1:11:ann-primary',
          book_id: primaryBook.id,
          sync_state: 'pending_create',
        },
      ]);
      expect(
        db.prepare('SELECT id, book_id, sync_state FROM bookmarks ORDER BY id ASC').all(),
      ).toEqual([
        {
          id: 'srv_active:1:11:2115:bm-sibling',
          book_id: siblingBook.id,
          sync_state: 'synced',
        },
      ]);

      storage.setItem(
        BROWSER_STORAGE_KEY,
        JSON.stringify({
          serverConfig,
          books: [primaryBook, siblingBook],
          readingState: {},
          syncQueue: {},
          preferences: legacyPreferences,
        }),
      );

      const browserPrimaryAnnotations = await getBookAnnotations(primaryBook.id);
      const browserSiblingAnnotations = await getBookAnnotations(siblingBook.id);
      const browserSiblingBookmarks = await getBookBookmarks(siblingBook.id);
      const nativePrimaryAnnotations = (
        db
          .prepare('SELECT * FROM annotations WHERE book_id=? ORDER BY created_at ASC, id ASC')
          .all(primaryBook.id) as Array<Record<string, unknown>>
      ).map((row) => toStoredAnnotation(mapAnnotationRow(row)));
      const nativeSiblingAnnotations = (
        db
          .prepare('SELECT * FROM annotations WHERE book_id=? ORDER BY created_at ASC, id ASC')
          .all(siblingBook.id) as Array<Record<string, unknown>>
      ).map((row) => toStoredAnnotation(mapAnnotationRow(row)));
      const nativeSiblingBookmarks = (
        db
          .prepare('SELECT * FROM bookmarks WHERE book_id=? ORDER BY saved_at DESC, id ASC')
          .all(siblingBook.id) as Array<Record<string, unknown>>
      ).map((row) => toStoredBookmark(mapBookmarkRow(row)));

      expect(browserPrimaryAnnotations).toEqual(nativePrimaryAnnotations);
      expect(browserSiblingAnnotations).toEqual(nativeSiblingAnnotations);
      expect(browserSiblingBookmarks).toEqual(nativeSiblingBookmarks);
      expect(browserSiblingAnnotations[0]?.syncState).toBe('synced');
      expect(browserSiblingBookmarks[0]?.syncState).toBe('synced');
    } finally {
      if (previousWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: previousWindow,
        });
      }
    }
  });
});

describe('idempotent v8 schema upgrades across earlier versions', () => {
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
      if (version >= 9) {
        target
          .prepare(
            `UPDATE books
              SET file_id=1000, file_name='dune-1.epub', chapter_epub_index=0,
                  multi_file_chapter=0, sync_progress=1
              WHERE id='primary:42:100'`,
          )
          .run();
      }
      if (version >= 10) {
        target
          .prepare(
            `UPDATE books
              SET sort_order=1, min_number=1, volume_number=1
              WHERE id='primary:42:100'`,
          )
          .run();
      }
    }
    return target;
  }

  it.each([7, 8, 9, 10, 11, 0, 1, 2, 3, 4, 5, 6])(
    'upgrades a database from v%i to v11 and produces the exact final column set',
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
      // Re-running migrateDatabase at v11 must also be idempotent.
      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(STUDY_STORAGE_MIGRATION_VERSION);
      if (startVersion > 0 && startVersion < STUDY_STORAGE_MIGRATION_VERSION) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      } else if (startVersion >= STUDY_STORAGE_MIGRATION_VERSION) {
        expect(queriedStatements).toEqual([]);
      }

      const booksColumns = readTableColumnNames(db, 'books');
      expect(booksColumns).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
      expect(booksColumns.filter((col) => col === 'remote_file_size')).toHaveLength(1);
      for (const v8Col of V8_BOOK_COLUMNS) {
        expect(booksColumns).toContain(v8Col.name);
      }
      expect(readTableColumnNames(db, 'reading_state')).toEqual(EXPECTED_READING_STATE_COLUMNS);
      expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
      expect(readTableColumnNames(db, 'preferences')).toEqual(['key', 'value', 'updated_at']);

      if (startVersion >= 1) {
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
        if (startVersion >= 3 && startVersion < STUDY_STORAGE_MIGRATION_VERSION) {
          expect(db.prepare('SELECT book_id, label FROM bookmarks').all()).toEqual([
            { book_id: 'primary:42:101', label: 'Chapter 2' },
          ]);
        }
      }

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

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
    expect(userVersion).toBe(STUDY_STORAGE_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(
      db.prepare("SELECT remote_file_size FROM books WHERE id='primary:42:100'").get(),
    ).toEqual({ remote_file_size: 512000 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('upgrades a populated v9 database through v10 to v11 while preserving #328 multi-EPUB fields and isolating secondary sibling study data', async () => {
    db = createDatabaseAtVersion(9);
    const ts = '2026-08-15T12:00:00.000Z';

    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         description_html, format, pages, pages_read, created_at, last_read_at, metadata_refreshed_at,
         download_path, download_status, file_size, remote_file_size, downloaded_bytes, downloaded_pages,
         chapter_key, file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress)
       VALUES
        ('primary:42:200', 'primary', 1, 42, 20, 200, 'Dune Messiah', 'Frank Herbert',
         'Dune Chronicles', '<p>Primary omnibus</p>', 'epub', 320, 40, ?, ?, ?,
         'books/dune-messiah.epub', 'available', 640000, 640000, 640000, 320,
         'number:2', 2001, 'dune-messiah.epub', 0, 1, 1),
        ('primary:42:200:file:2002', 'primary', 1, 42, 20, 200, 'Dune Messiah — Appendix', 'Frank Herbert',
         'Dune Chronicles', '<p>Secondary sibling</p>', 'epub', 80, 10, ?, ?, ?,
         'books/dune-appendix.epub', 'available', 180000, 180000, 180000, 80,
         'number:2', 2002, 'dune-appendix.epub', 1, 1, 0)`,
    ).run(ts, ts, ts, ts, ts, ts);

    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    insertPref.run(
      'readerAnnotations:primary:42:200',
      JSON.stringify([
        {
          id: 'ann-primary-v9',
          cfi: 'epubcfi(/6/6!/4/2:0)',
          xpath: '//body/DocFragment[2]/body/p[1]',
          excerpt: 'Primary v9 highlight',
          note: 'Upload after upgrade',
          createdAt: ts,
          updatedAt: ts,
        },
      ]),
      ts,
    );
    insertPref.run(
      'readerAnnotations:primary:42:200:file:2002',
      JSON.stringify([
        {
          id: 'ann-sibling-v9',
          cfi: 'epubcfi(/6/2!/4/2:0)',
          xpath: '//body/DocFragment[1]/body/p[1]',
          excerpt: 'Secondary sibling highlight',
          note: 'Keep strictly local',
          createdAt: ts,
          updatedAt: ts,
        },
        {
          id: 'ann-sibling-tombstone',
          remoteId: 999,
          cfi: 'epubcfi(/6/2!/4/4:0)',
          xpath: '//body/DocFragment[1]/body/p[2]',
          excerpt: 'Deleted tombstone',
          note: '',
          syncState: 'pending_delete',
          createdAt: ts,
          updatedAt: ts,
        },
      ]),
      ts,
    );
    insertPref.run(
      'readerBookmarks:primary:42:200:file:2002',
      JSON.stringify([
        {
          id: 'bm-sibling-v9',
          cfi: 'epubcfi(/6/2!/4/6:0)',
          href: 'appendix.xhtml',
          percentage: 0.25,
          label: 'Appendix Map',
          savedAt: ts,
        },
      ]),
      ts,
    );
    insertPref.run(
      'readerHistory:primary:42:200:file:2002',
      JSON.stringify([
        {
          id: 'hist-sibling-v9',
          cfi: 'epubcfi(/6/2!/4/6:0)',
          href: 'appendix.xhtml',
          percentage: 0.25,
          label: 'Appendix Jump',
          savedAt: ts,
        },
      ]),
      ts,
    );
    insertPref.run(
      'readerAnnotations:other-server:9:9',
      JSON.stringify([{ id: 'keep-other' }]),
      ts,
    );
    insertPref.run('readerBookmarks:primary:42:200', '{broken-json', ts);

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    const userVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(userVersion).toBe(STUDY_STORAGE_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='books_server_file_idx'",
        )
        .get(),
    ).toEqual({ name: 'books_server_file_idx' });

    expect(
      db
        .prepare(
          `SELECT id, file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
                  remote_file_size, downloaded_bytes, downloaded_pages, sort_order, min_number, volume_number
           FROM books WHERE id IN ('primary:42:200', 'primary:42:200:file:2002') ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 'primary:42:200',
        file_id: 2001,
        file_name: 'dune-messiah.epub',
        chapter_epub_index: 0,
        multi_file_chapter: 1,
        sync_progress: 1,
        remote_file_size: 640000,
        downloaded_bytes: 640000,
        downloaded_pages: 320,
        sort_order: null,
        min_number: null,
        volume_number: null,
      },
      {
        id: 'primary:42:200:file:2002',
        file_id: 2002,
        file_name: 'dune-appendix.epub',
        chapter_epub_index: 1,
        multi_file_chapter: 1,
        sync_progress: 0,
        remote_file_size: 180000,
        downloaded_bytes: 180000,
        downloaded_pages: 80,
        sort_order: null,
        min_number: null,
        volume_number: null,
      },
    ]);

    expect(db.prepare('SELECT id, book_id, sync_state FROM annotations ORDER BY id').all()).toEqual(
      [
        {
          id: 'primary:42:200:ann-primary-v9',
          book_id: 'primary:42:200',
          sync_state: 'pending_create',
        },
        {
          id: 'primary:42:200:file:2002:ann-sibling-v9',
          book_id: 'primary:42:200:file:2002',
          sync_state: 'synced',
        },
      ],
    );
    expect(db.prepare('SELECT id, book_id, sync_state FROM bookmarks ORDER BY id').all()).toEqual([
      {
        id: 'primary:42:100:bm-dune',
        book_id: 'primary:42:100',
        sync_state: 'pending_create',
      },
      {
        id: 'primary:42:200:file:2002:bm-sibling-v9',
        book_id: 'primary:42:200:file:2002',
        sync_state: 'synced',
      },
    ]);
    expect(db.prepare('SELECT id, book_id FROM reading_history').all()).toEqual([
      { id: 'hist-sibling-v9', book_id: 'primary:42:200:file:2002' },
    ]);
    expect(db.prepare('SELECT key FROM preferences ORDER BY key').all()).toEqual([
      { key: 'readerAnnotations:other-server:9:9' },
      { key: 'readerBookmarks:primary:42:200' },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
