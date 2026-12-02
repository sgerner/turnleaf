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
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';
import {
  BOOKS_SERVER_FILE_INDEX_NAME,
  migrations,
  V8_BOOK_COLUMNS,
  V9_BOOK_COLUMNS,
  V10_BOOK_COLUMNS,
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
  ];

  function seedDatabaseAtVersion(startVersion: 7 | 8 | 9 | 10): DatabaseSync {
    const seeded = new DatabaseSync(':memory:');
    activeDb = seeded;
    seeded.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.filter((item) => item.version <= startVersion)) {
      seeded.exec(migration.statements);
      seeded.exec(`PRAGMA user_version = ${migration.version};`);
    }
    seeded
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
        baseBook.createdAt,
      );
    seeded
      .prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           description_html, format, download_path, download_status, file_size, pages, pages_read,
           created_at, last_read_at, metadata_refreshed_at, remote_available)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        baseBook.id,
        baseBook.serverId,
        baseBook.libraryId,
        baseBook.seriesId,
        baseBook.volumeId,
        baseBook.chapterId,
        baseBook.title,
        baseBook.author,
        baseBook.series,
        baseBook.descriptionHtml,
        baseBook.format,
        baseBook.downloadPath,
        baseBook.downloadStatus,
        baseBook.fileSize,
        baseBook.pages,
        baseBook.pagesRead,
        baseBook.createdAt,
        baseBook.lastReadAt,
        baseBook.createdAt,
      );
    if (startVersion >= 8) {
      seeded
        .prepare(
          `UPDATE books
           SET remote_file_size = ?, downloaded_bytes = ?, downloaded_pages = ?, chapter_key = ?
           WHERE id = ?`,
        )
        .run(2048, 1234, 100, 'vol-1.epub', baseBook.id);
    }
    if (startVersion >= 9) {
      seeded
        .prepare(
          `UPDATE books
           SET file_id = ?, file_name = ?, chapter_epub_index = ?, multi_file_chapter = ?, sync_progress = ?
           WHERE id = ?`,
        )
        .run(501, 'vol-1-part-1.epub', 1, 1, 0, baseBook.id);
    }
    if (startVersion >= 10) {
      seeded
        .prepare('UPDATE books SET sort_order = ?, min_number = ?, volume_number = ? WHERE id = ?')
        .run(1.5, 1, 1, baseBook.id);
    }
    seeded
      .prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
          VALUES (?, ?, ?, ?, ?, 1, 3)`,
      )
      .run(baseBook.id, 'epubcfi(/6/2!/4/2/1:0)', '/body/div[1]/p[1]', 0.4, baseBook.createdAt);
    seeded
      .prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, attempt_count, created_at, updated_at, revision)
          VALUES (?, ?, 0, ?, ?, 3)`,
      )
      .run(baseBook.id, '{"pageNum":40}', baseBook.createdAt, baseBook.createdAt);
    seeded
      .prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)')
      .run('librarySort', 'title', baseBook.createdAt);
    return seeded;
  }

  it.each([7, 8, 9, 10] as const)(
    'upgrades a populated v%i database to v10 and asserts the exact final column set and preserved state',
    async (startVersion) => {
      const db = seedDatabaseAtVersion(startVersion);
      const adapter = createSqliteTestAdapter(db);

      await migrateDatabase(adapter);

      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 });
      const columns = (
        db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(columns).toEqual(expectedFinalBookColumns);
      const indexes = (
        db.prepare("PRAGMA index_list('books')").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining(['books_server_title_idx', BOOKS_SERVER_FILE_INDEX_NAME]),
      );

      expect(readBook(db, baseBook.id)).toMatchObject({
        download_path: baseBook.downloadPath,
        download_status: 'available',
        file_size: baseBook.fileSize,
        remote_file_size: startVersion >= 8 ? 2048 : null,
        downloaded_bytes: startVersion >= 8 ? 1234 : null,
        downloaded_pages: startVersion >= 8 ? 100 : null,
        chapter_key: startVersion >= 8 ? 'vol-1.epub' : null,
        file_id: startVersion >= 9 ? 501 : null,
        file_name: startVersion >= 9 ? 'vol-1-part-1.epub' : null,
        chapter_epub_index: startVersion >= 9 ? 1 : 0,
        multi_file_chapter: startVersion >= 9 ? 1 : 0,
        sync_progress: startVersion >= 9 ? 0 : 1,
        sort_order: startVersion >= 10 ? 1.5 : null,
        min_number: startVersion >= 10 ? 1 : null,
        volume_number: startVersion >= 10 ? 1 : null,
      });
      expect(
        db
          .prepare('SELECT cfi, pending_sync, sync_revision FROM reading_state WHERE book_id=?')
          .get(baseBook.id),
      ).toEqual({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        pending_sync: 1,
        sync_revision: 3,
      });
      expect(
        db
          .prepare('SELECT payload_json, revision FROM sync_queue WHERE book_id=?')
          .get(baseBook.id),
      ).toEqual({
        payload_json: '{"pageNum":40}',
        revision: 3,
      });
      expect(db.prepare('SELECT value FROM preferences WHERE key=?').get('librarySort')).toEqual({
        value: 'title',
      });

      await replaceBooksInTransaction(adapter, 'server', [
        { ...baseBook, sortOrder: 2.5, minNumber: 2, volumeNumber: 2 },
      ]);
      expect(readBook(db, baseBook.id)).toMatchObject({
        download_path: baseBook.downloadPath,
        file_size: baseBook.fileSize,
        sort_order: 2.5,
        min_number: 2,
        volume_number: 2,
      });

      let repeatTransactions = 0;
      await migrateDatabase(
        createSqliteTestAdapter({
          databasePath: ':memory:',
          database: db,
          isOpen: true,
          onTransactionTask: () => {
            repeatTransactions += 1;
          },
        }),
      );
      expect(repeatTransactions).toBe(0);
    },
  );

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const)(
    'upgrades a v%i schema to v10 with the exact final books column set',
    async (startVersion) => {
      const db = new DatabaseSync(':memory:');
      activeDb = db;
      db.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations.filter((item) => item.version <= startVersion)) {
        db.exec(migration.statements);
        db.exec(`PRAGMA user_version = ${migration.version};`);
      }

      await migrateDatabase(createSqliteTestAdapter(db));

      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 });
      const columns = (
        db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(columns).toEqual(expectedFinalBookColumns);
    },
  );

  it('skips already-existing columns via PRAGMA table_info when migrations re-run from earlier user_version states', async () => {
    const db = seedDatabaseAtVersion(7);
    db.exec(`
      ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
      ALTER TABLE books ADD COLUMN file_id INTEGER;
      ALTER TABLE books ADD COLUMN sort_order REAL;
    `);
    db.prepare(
      'UPDATE books SET remote_file_size = ?, file_id = ?, sort_order = ? WHERE id = ?',
    ).run(4096, 77, 3.5, baseBook.id);

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 });
    const columnsAfterFirstUpgrade = (
      db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(new Set(columnsAfterFirstUpgrade)).toEqual(new Set(expectedFinalBookColumns));
    expect(columnsAfterFirstUpgrade).toHaveLength(expectedFinalBookColumns.length);
    expect(readBook(db, baseBook.id)).toMatchObject({
      remote_file_size: 4096,
      file_id: 77,
      sort_order: 3.5,
      min_number: null,
      volume_number: null,
    });

    // Resetting user_version back to 7 on a fully migrated v10 database must re-run v8..v10 idempotently.
    db.exec('PRAGMA user_version = 7;');
    await migrateDatabase(adapter);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 });
    const columnsAfterReplay = (
      db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(columnsAfterReplay).toEqual(columnsAfterFirstUpgrade);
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

    expect((await adapter.getVersion()).version).toBe(10);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });

  it('defines non-overlapping v8, v9, and v10 book migrations and indexes server file lookups', async () => {
    expect(migrations.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);

    const columnsByVersion = new Map(
      migrations.map((migration) => [
        migration.version,
        Array.from(
          migration.statements.matchAll(/ALTER TABLE books ADD COLUMN (\w+)/g),
          (match) => match[1]!,
        ),
      ]),
    );
    expect(columnsByVersion.get(8)).toEqual([
      'remote_file_size',
      'downloaded_bytes',
      'downloaded_pages',
      'chapter_key',
    ]);
    expect(columnsByVersion.get(9)).toEqual([
      'file_id',
      'file_name',
      'chapter_epub_index',
      'multi_file_chapter',
      'sync_progress',
    ]);
    expect(columnsByVersion.get(10)).toEqual(['sort_order', 'min_number', 'volume_number']);

    const addedBookColumns = [...columnsByVersion.values()].flat();
    expect(new Set(addedBookColumns).size).toBe(addedBookColumns.length);
    expect(addedBookColumns.filter((column) => column === 'remote_file_size')).toHaveLength(1);

    const { db } = await setupDatabase();

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining(['books_server_title_idx', BOOKS_SERVER_FILE_INDEX_NAME]),
    );

    const filePlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? AND file_id=?')
      .all(testServer.id, 42) as Array<{ detail: string }>;
    expect(filePlan.some((row) => row.detail.includes(BOOKS_SERVER_FILE_INDEX_NAME))).toBe(true);
  });
});

describe('idempotent v10 schema upgrades across earlier versions', () => {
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
    }
    return target;
  }

  it.each([7, 8, 9, 10, 0, 1, 2, 3, 4, 5, 6])(
    'upgrades a database from v%i to v10 and produces the exact final column set',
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
      // Re-running migrateDatabase at v10 must also be idempotent.
      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(10);
      if (startVersion < 10) {
        expect(queriedStatements.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      } else {
        expect(queriedStatements).toEqual([]);
      }

      const booksColumns = readTableColumnNames(db, 'books');
      expect(booksColumns).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
      expect(booksColumns.filter((col) => col === 'remote_file_size')).toHaveLength(1);
      for (const v8Col of V8_BOOK_COLUMNS) {
        expect(booksColumns).toContain(v8Col.name);
      }
      for (const v9Col of V9_BOOK_COLUMNS) {
        expect(booksColumns).toContain(v9Col.name);
      }
      for (const v10Col of V10_BOOK_COLUMNS) {
        expect(booksColumns).toContain(v10Col.name);
      }
      const indexNames = (
        db.prepare("PRAGMA index_list('books')").all() as Array<{ name: string }>
      ).map((idx) => idx.name);
      expect(indexNames).toContain('books_server_title_idx');
      expect(indexNames).toContain(BOOKS_SERVER_FILE_INDEX_NAME);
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
    expect(userVersion).toBe(10);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(
      db.prepare("SELECT remote_file_size FROM books WHERE id='primary:42:100'").get(),
    ).toEqual({ remote_file_size: 512000 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  function readNormalizedColumnSpecs(target: DatabaseSync, table: string) {
    return (
      target.prepare(`PRAGMA table_info('${table}')`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>
    )
      .map(({ name, type, notnull, dflt_value, pk }) => ({
        name,
        type,
        notnull,
        dflt_value,
        pk,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function readBookIndexNames(target: DatabaseSync): string[] {
    return (target.prepare("PRAGMA index_list('books')").all() as Array<{ name: string }>)
      .map((row) => row.name)
      .filter((name) => !name.startsWith('sqlite_autoindex_'))
      .sort();
  }

  function createPredecessorV8Database(predecessor: 'pr330' | 'pr328'): DatabaseSync {
    const target = createDatabaseAtVersion(7);
    if (predecessor === 'pr330') {
      target.exec(migrations[7]!.statements);
      target.exec('PRAGMA user_version = 8;');
      target
        .prepare(
          `UPDATE books
            SET remote_file_size=512000, downloaded_bytes=512000, downloaded_pages=200,
                chapter_key='isbn:9780441172719'
            WHERE id='primary:42:100'`,
        )
        .run();
    } else {
      target.exec(`
        ALTER TABLE books ADD COLUMN file_id INTEGER;
        ALTER TABLE books ADD COLUMN file_name TEXT;
        ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
        ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
        CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);
        PRAGMA user_version = 8;
      `);
      target
        .prepare(
          `UPDATE books
            SET file_id=2114, file_name='dune-v1.epub', remote_file_size=512000,
                chapter_epub_index=0, multi_file_chapter=1, sync_progress=1
            WHERE id='primary:42:100'`,
        )
        .run();
      target
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status,
             file_size, pages, pages_read, created_at, last_read_at, remote_available,
             file_id, file_name, remote_file_size, chapter_epub_index, multi_file_chapter, sync_progress)
            VALUES ('primary:42:100:2115', 'primary', 1, 42, 10, 100, 'Dune (Appendix)', 'Frank Herbert',
             'Dune Chronicles', '<p>Appendix</p>', 'epub', '2026-08-01T00:00:00.000Z', NULL, 'none',
             128000, 48, 0, '2026-08-01T00:00:00.000Z', NULL, 1,
             2115, 'dune-appendix.epub', 128000, 1, 1, 0)`,
        )
        .run();
    }
    return target;
  }

  it.each(['pr330', 'pr328'] as const)(
    'upgrades populated %s v8 -> v9 -> v10 with exact schema, preserved values, and downstream v11-v14 compatibility',
    async (predecessor) => {
      const referenceDb = createDatabaseAtVersion(10);
      const expectedSpecs = readNormalizedColumnSpecs(referenceDb, 'books');
      referenceDb.close();

      db = createPredecessorV8Database(predecessor);

      if (predecessor === 'pr330') {
        // Step through #328's v9 first, populate v9 multi-file columns, then upgrade v9 -> v10
        db.exec(migrations[8]!.statements);
        db.exec('PRAGMA user_version = 9;');
        db.prepare(
          `UPDATE books
            SET file_id=2114, file_name='dune-v1.epub', chapter_epub_index=0,
                multi_file_chapter=1, sync_progress=1
            WHERE id='primary:42:100'`,
        ).run();
      }

      const adapter = createSqliteTestAdapter(db);
      await migrateDatabase(adapter);
      await migrateDatabase(adapter);

      const userVersion = Number(
        (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(10);

      const booksColumns = readTableColumnNames(db, 'books');
      expect(booksColumns).toHaveLength(EXPECTED_FINAL_BOOK_COLUMNS.length);
      expect(booksColumns.filter((col) => col === 'remote_file_size')).toHaveLength(1);
      if (predecessor === 'pr330') {
        expect(booksColumns).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
      } else {
        expect([...booksColumns].sort()).toEqual([...EXPECTED_FINAL_BOOK_COLUMNS].sort());
      }
      expect(readNormalizedColumnSpecs(db, 'books')).toEqual(expectedSpecs);
      expect(readBookIndexNames(db)).toEqual(['books_server_file_idx', 'books_server_title_idx']);
      expect(readTableColumnNames(db, 'reading_state')).toEqual(EXPECTED_READING_STATE_COLUMNS);
      expect(readTableColumnNames(db, 'sync_queue')).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
      expect(readTableColumnNames(db, 'preferences')).toEqual(['key', 'value', 'updated_at']);

      const primaryRow = db
        .prepare(
          `SELECT title, author, series, pages, pages_read, download_path, download_status,
                  file_size, remote_file_size, downloaded_bytes, downloaded_pages, chapter_key,
                  file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
                  sort_order, min_number, volume_number
           FROM books WHERE id='primary:42:100'`,
        )
        .get();
      expect(primaryRow).toEqual({
        title: 'Dune',
        author: 'Frank Herbert',
        series: 'Dune Chronicles',
        pages: 200,
        pages_read: 120,
        download_path: 'books/dune-1.epub',
        download_status: 'available',
        file_size: 512000,
        remote_file_size: 512000,
        downloaded_bytes: predecessor === 'pr330' ? 512000 : null,
        downloaded_pages: predecessor === 'pr330' ? 200 : null,
        chapter_key: predecessor === 'pr330' ? 'isbn:9780441172719' : null,
        file_id: 2114,
        file_name: 'dune-v1.epub',
        chapter_epub_index: 0,
        multi_file_chapter: 1,
        sync_progress: 1,
        sort_order: null,
        min_number: null,
        volume_number: null,
      });

      if (predecessor === 'pr328') {
        expect(
          db
            .prepare(
              `SELECT file_id, file_name, remote_file_size, chapter_epub_index, multi_file_chapter, sync_progress
               FROM books WHERE id='primary:42:100:2115'`,
            )
            .get(),
        ).toEqual({
          file_id: 2115,
          file_name: 'dune-appendix.epub',
          remote_file_size: 128000,
          chapter_epub_index: 1,
          multi_file_chapter: 1,
          sync_progress: 0,
        });
      }

      expect(
        db
          .prepare(
            'SELECT cfi, kavita_xpath, percentage, pending_sync, sync_revision FROM reading_state WHERE book_id=?',
          )
          .get('primary:42:100'),
      ).toEqual({
        cfi: 'epubcfi(/6/4!/4/2)',
        kavita_xpath: '/body/p[4]',
        percentage: 0.6,
        pending_sync: 1,
        sync_revision: 3,
      });
      expect(
        db.prepare('SELECT revision FROM sync_queue WHERE book_id=?').get('primary:42:100'),
      ).toEqual({ revision: 3 });
      expect(
        db.prepare('SELECT key FROM preferences WHERE key=?').get('readerBookmarks:primary:42:100'),
      ).toEqual({ key: 'readerBookmarks:primary:42:100' });

      // Persist v10 sequence metadata through reconcileBooksInTransaction and verify round-trip
      await reconcileBooksInTransaction(
        adapter,
        'primary',
        [
          {
            id: 'primary:42:100',
            serverId: 'primary',
            libraryId: 1,
            seriesId: 42,
            volumeId: 10,
            chapterId: 100,
            title: 'Dune',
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
            chapterKey: 'isbn:9780441172719',
            sortOrder: 1,
            minNumber: 1,
            volumeNumber: 1,
          },
        ],
        '2026-08-02T00:00:00.000Z',
      );
      expect(
        db
          .prepare(
            'SELECT sort_order, min_number, volume_number, download_path, download_status FROM books WHERE id=?',
          )
          .get('primary:42:100'),
      ).toEqual({
        sort_order: 1,
        min_number: 1,
        volume_number: 1,
        download_path: 'books/dune-1.epub',
        download_status: 'available',
      });

      // Verify clean downstream schedule compatibility (#345 v11 -> #432 v12 -> #447 v13 -> #393 v14 has_cover_image)
      db.exec(`
        CREATE TABLE IF NOT EXISTS reader_annotations (id TEXT PRIMARY KEY NOT NULL, book_id TEXT NOT NULL);
        PRAGMA user_version = 11;
        CREATE TABLE IF NOT EXISTS shelves (id TEXT PRIMARY KEY NOT NULL, server_id TEXT NOT NULL);
        PRAGMA user_version = 12;
        ALTER TABLE sync_queue ADD COLUMN last_error_code TEXT;
        PRAGMA user_version = 13;
        ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
        PRAGMA user_version = 14;
      `);
      expect(readTableColumnNames(db, 'books')).toContain('has_cover_image');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('reconciles missing v8 and v9 columns and books_server_file_idx when upgrading non-#328 v9 predecessors to v10', async () => {
    db = createDatabaseAtVersion(8);
    // Simulate a database previously migrated to user_version = 9 with v10 sequence columns instead of #328's v9
    db.exec(`
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      ALTER TABLE books ADD COLUMN volume_number REAL;
      PRAGMA user_version = 9;
    `);
    db.prepare(
      "UPDATE books SET sort_order=2.5, min_number=2, volume_number=2 WHERE id='primary:42:100'",
    ).run();

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    const userVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(userVersion).toBe(10);
    const booksColumns = readTableColumnNames(db, 'books');
    expect(booksColumns).toHaveLength(EXPECTED_FINAL_BOOK_COLUMNS.length);
    expect([...booksColumns].sort()).toEqual([...EXPECTED_FINAL_BOOK_COLUMNS].sort());
    expect(readBookIndexNames(db)).toEqual(['books_server_file_idx', 'books_server_title_idx']);
    expect(
      db
        .prepare(
          `SELECT remote_file_size, downloaded_bytes, downloaded_pages, chapter_key,
                  file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
                  sort_order, min_number, volume_number
           FROM books WHERE id='primary:42:100'`,
        )
        .get(),
    ).toEqual({
      remote_file_size: 512000,
      downloaded_bytes: 512000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780441172719',
      file_id: null,
      file_name: null,
      chapter_epub_index: 0,
      multi_file_chapter: 0,
      sync_progress: 1,
      sort_order: 2.5,
      min_number: 2,
      volume_number: 2,
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it.each(['pr330', 'pr328'] as const)(
    'rolls back failed v9 and v10 migration transactions cleanly for %s v8 predecessors and completes on retry',
    async (predecessor) => {
      db = createPredecessorV8Database(predecessor);
      const initialColumns = readTableColumnNames(db, 'books');
      const state: SqliteTestConnectionState = {
        databasePath: ':memory:',
        database: db,
        isOpen: true,
        // Fail mid-v9 transaction after the first ALTER TABLE statement
        failTransactionAt: 1,
      };
      const adapter = createSqliteTestAdapter(state);

      await expect(migrateDatabase(adapter)).rejects.toThrow('injected transaction failure at 1');

      expect(
        Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(8);
      expect(readTableColumnNames(db, 'books')).toEqual(initialColumns);

      // Now let v9 commit, then fail mid-v10 transaction after adding sort_order
      let executeCalls = 0;
      const baseExecute = adapter.execute.bind(adapter);
      const failingV10Adapter: Parameters<typeof migrateDatabase>[0] = {
        ...adapter,
        async execute(statements, transaction) {
          executeCalls += 1;
          if (executeCalls === 2) {
            state.failTransactionAt = 1;
          }
          return baseExecute(statements, transaction);
        },
      };

      await expect(migrateDatabase(failingV10Adapter)).rejects.toThrow(
        'injected transaction failure at 1',
      );

      expect(
        Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(9);
      const v9Columns = readTableColumnNames(db, 'books');
      expect(v9Columns).not.toContain('sort_order');
      expect(v9Columns).not.toContain('min_number');
      expect(v9Columns).not.toContain('volume_number');
      for (const col of [...V8_BOOK_COLUMNS, ...V9_BOOK_COLUMNS]) {
        expect(v9Columns).toContain(col.name);
      }

      // Retry migrateDatabase with healthy adapter: resumes cleanly from v9 -> v10
      await migrateDatabase(adapter);

      expect(
        Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(10);
      const finalColumns = readTableColumnNames(db, 'books');
      expect(finalColumns).toHaveLength(EXPECTED_FINAL_BOOK_COLUMNS.length);
      expect([...finalColumns].sort()).toEqual([...EXPECTED_FINAL_BOOK_COLUMNS].sort());
      expect(readBookIndexNames(db)).toEqual(['books_server_file_idx', 'books_server_title_idx']);
      expect(
        db
          .prepare('SELECT title, remote_file_size, pages_read FROM books WHERE id=?')
          .get('primary:42:100'),
      ).toEqual({
        title: 'Dune',
        remote_file_size: 512000,
        pages_read: 120,
      });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('upgrades a populated multi-EPUB v9 database to v10 preserving sibling downloads, local-only progress, sync_queue, and sequence metadata on subsequent refresh', async () => {
    db = createDatabaseAtVersion(9);
    const ts = '2026-08-18T12:00:00.000Z';
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      `UPDATE books
       SET id='primary:42:100:2114', file_id=2114, file_name='dune-main.epub',
           chapter_epub_index=0, multi_file_chapter=1, sync_progress=1
       WHERE id='primary:42:100'`,
    ).run();
    db.prepare(
      "UPDATE reading_state SET book_id='primary:42:100:2114' WHERE book_id='primary:42:100'",
    ).run();
    db.prepare(
      "UPDATE sync_queue SET book_id='primary:42:100:2114' WHERE book_id='primary:42:100'",
    ).run();
    db.exec('PRAGMA foreign_keys = ON;');
    // Insert the secondary EPUB sibling row at v9 with local-only reading_state and no sync_queue entry
    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
         pages, pages_read, created_at, last_read_at, remote_available,
         remote_file_size, downloaded_bytes, downloaded_pages, chapter_key,
         file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress)
       VALUES ('primary:42:100:2115', 'primary', 1, 42, 10, 100, 'Dune (Appendix)', 'Frank Herbert',
               'Dune Chronicles', '<p>Appendix</p>', 'epub', ?, 'books/dune-appendix.epub', 'available',
               128000, 40, 20, ?, ?, 1,
               128000, 128000, 40, 'isbn:9780441172719',
               2115, 'dune-appendix.epub', 1, 1, 0)`,
    ).run(ts, ts, ts);
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
       VALUES ('primary:42:100:2115', 'epubcfi(/6/10!/4/2)', '/body/p[10]', 0.5, ?, 0, 1)`,
    ).run(ts);

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(10);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(readBookIndexNames(db)).toEqual(['books_server_file_idx', 'books_server_title_idx']);

    const rowsAfterUpgrade = db
      .prepare(
        `SELECT id, file_id, file_name, download_path, download_status, pages_read,
                chapter_epub_index, multi_file_chapter, sync_progress,
                sort_order, min_number, volume_number
         FROM books ORDER BY id`,
      )
      .all();
    expect(rowsAfterUpgrade).toEqual([
      {
        id: 'primary:42:100:2114',
        file_id: 2114,
        file_name: 'dune-main.epub',
        download_path: 'books/dune-1.epub',
        download_status: 'available',
        pages_read: 120,
        chapter_epub_index: 0,
        multi_file_chapter: 1,
        sync_progress: 1,
        sort_order: null,
        min_number: null,
        volume_number: null,
      },
      {
        id: 'primary:42:100:2115',
        file_id: 2115,
        file_name: 'dune-appendix.epub',
        download_path: 'books/dune-appendix.epub',
        download_status: 'available',
        pages_read: 20,
        chapter_epub_index: 1,
        multi_file_chapter: 1,
        sync_progress: 0,
        sort_order: null,
        min_number: null,
        volume_number: null,
      },
    ]);
    expect(
      db
        .prepare('SELECT book_id, pending_sync, sync_revision FROM reading_state ORDER BY book_id')
        .all(),
    ).toEqual([
      { book_id: 'primary:42:100:2114', pending_sync: 1, sync_revision: 3 },
      { book_id: 'primary:42:100:2115', pending_sync: 0, sync_revision: 1 },
    ]);
    expect(db.prepare('SELECT book_id, revision FROM sync_queue').all()).toEqual([
      { book_id: 'primary:42:100:2114', revision: 3 },
    ]);

    // Subsequent v10 catalog refresh populates sequence fields while keeping both per-file downloads & sibling progress
    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        {
          id: 'primary:42:100:2114',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 42,
          volumeId: 10,
          chapterId: 100,
          fileId: 2114,
          fileName: 'dune-main.epub',
          title: 'Dune (Main)',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          descriptionHtml: '<p>Arrakis</p>',
          format: 'epub',
          pages: 200,
          pagesRead: 120,
          createdAt: ts,
          lastReadAt: ts,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 512000,
          remoteFileSize: 512000,
          chapterKey: 'isbn:9780441172719',
          chapterEpubIndex: 0,
          multiFileChapter: true,
          syncProgress: true,
          sortOrder: 1,
          minNumber: 1,
          volumeNumber: 1,
        },
        {
          id: 'primary:42:100:2115',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 42,
          volumeId: 10,
          chapterId: 100,
          fileId: 2115,
          fileName: 'dune-appendix.epub',
          title: 'Dune (Appendix)',
          author: 'Frank Herbert',
          series: 'Dune Chronicles',
          descriptionHtml: '<p>Appendix</p>',
          format: 'epub',
          pages: 40,
          pagesRead: 0,
          createdAt: ts,
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 128000,
          remoteFileSize: 128000,
          chapterKey: 'isbn:9780441172719',
          chapterEpubIndex: 1,
          multiFileChapter: true,
          syncProgress: false,
          sortOrder: 1,
          minNumber: 1,
          volumeNumber: 1,
        },
      ],
      '2026-08-19T00:00:00.000Z',
    );

    expect(
      db
        .prepare(
          `SELECT id, download_path, pages_read, sync_progress, sort_order, min_number, volume_number
           FROM books ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 'primary:42:100:2114',
        download_path: 'books/dune-1.epub',
        pages_read: 120,
        sync_progress: 1,
        sort_order: 1,
        min_number: 1,
        volume_number: 1,
      },
      {
        id: 'primary:42:100:2115',
        download_path: 'books/dune-appendix.epub',
        pages_read: 20,
        sync_progress: 0,
        sort_order: 1,
        min_number: 1,
        volume_number: 1,
      },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back a mid-migration v9 -> v10 failure atomically on a populated multi-EPUB v9 database and upgrades cleanly on retry', async () => {
    db = createDatabaseAtVersion(9);
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      `UPDATE books
       SET id='primary:42:100:2114', file_id=2114, file_name='dune-main.epub',
           chapter_epub_index=0, multi_file_chapter=1, sync_progress=1
       WHERE id='primary:42:100'`,
    ).run();
    db.prepare(
      "UPDATE reading_state SET book_id='primary:42:100:2114' WHERE book_id='primary:42:100'",
    ).run();
    db.prepare(
      "UPDATE sync_queue SET book_id='primary:42:100:2114' WHERE book_id='primary:42:100'",
    ).run();
    db.exec('PRAGMA foreign_keys = ON;');
    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         format, metadata_refreshed_at, download_path, download_status, file_size,
         pages, pages_read, created_at, remote_available, remote_file_size,
         file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress)
       VALUES ('primary:42:100:2115', 'primary', 1, 42, 10, 100, 'Dune (Appendix)', 'Frank Herbert',
               'Dune Chronicles', 'epub', '2026-08-01T00:00:00.000Z', 'books/dune-appendix.epub',
               'available', 128000, 40, 20, '2026-08-01T00:00:00.000Z', 1, 128000,
               2115, 'dune-appendix.epub', 1, 1, 0)`,
    ).run();
    const initialV9Columns = readTableColumnNames(db, 'books');

    const state: SqliteTestConnectionState = {
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      // Fail mid-v10 after adding sort_order and min_number, before volume_number / PRAGMA user_version = 10
      failTransactionAt: 2,
    };
    const adapter = createSqliteTestAdapter(state);

    await expect(migrateDatabase(adapter)).rejects.toThrow('injected transaction failure at 2');

    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(9);
    expect(readTableColumnNames(db, 'books')).toEqual(initialV9Columns);
    expect(readTableColumnNames(db, 'books')).not.toContain('sort_order');
    expect(readTableColumnNames(db, 'books')).not.toContain('min_number');
    expect(readTableColumnNames(db, 'books')).not.toContain('volume_number');
    expect(db.prepare('SELECT id, file_id, sync_progress FROM books ORDER BY id').all()).toEqual([
      { id: 'primary:42:100:2114', file_id: 2114, sync_progress: 1 },
      { id: 'primary:42:100:2115', file_id: 2115, sync_progress: 0 },
    ]);

    // Retry with healthy state: upgrades cleanly from v9 -> v10
    await migrateDatabase(adapter);

    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(10);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('migrates legacy single-row multi-EPUB downloads to the primary file book and preserves per-file downloads across refreshes and reversed file order', async () => {
    db = createDatabaseAtVersion(10);
    const adapter = createSqliteTestAdapter(db);
    const legacyMultiChapter: BookRecord = {
      id: 'primary:82:1406',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 82,
      volumeId: 188,
      chapterId: 1406,
      fileId: null,
      title: 'Seven Great Monarchies Vol 3',
      author: 'George Rawlinson',
      series: 'Seven Great Monarchies',
      descriptionHtml: null,
      format: 'EPUB',
      pages: 9,
      pagesRead: 4,
      createdAt: '2026-09-05',
      lastReadAt: '2026-09-06T00:00:00.000Z',
      downloadPath: 'books/primary-82-1406.epub',
      downloadStatus: 'available',
      fileSize: 1955734,
      remoteFileSize: 1955734,
    };
    await replaceBooksInTransaction(adapter, 'primary', [legacyMultiChapter]);
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
        VALUES (?, ?, ?, ?, ?, 1, 2)`,
    ).run('primary:82:1406', 'epubcfi(/6/2)', '/body/p[2]', 0.5, '2026-09-06T00:00:00.000Z');
    db.prepare(
      `INSERT INTO sync_queue
        (book_id, payload_json, attempt_count, created_at, updated_at, revision)
        VALUES (?, '{"pageNum":4}', 0, ?, ?, 2)`,
    ).run('primary:82:1406', '2026-09-06T00:00:00.000Z', '2026-09-06T00:00:00.000Z');
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      'readerBookmarks:primary:82:1406',
      '[{"id":"legacy-bm"}]',
      '2026-09-06T00:00:00.000Z',
    );

    const primaryFile: BookRecord = {
      ...legacyMultiChapter,
      id: 'primary:82:1406:2114',
      fileId: 2114,
      fileName: 'pg16163-images-3.epub',
      title: 'Seven Great Monarchies Vol 3 (pg16163-images-3)',
      pages: 5,
      pagesRead: 0,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 1955734,
      remoteFileSize: 1955734,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
      sortOrder: 3,
      minNumber: 3,
      volumeNumber: 3,
    };
    const secondaryFile: BookRecord = {
      ...primaryFile,
      id: 'primary:82:1406:2115',
      fileId: 2115,
      fileName: 'Seven-Great-Monarchies-Vol-3-Media.epub',
      title: 'Seven Great Monarchies Vol 3 (Media)',
      pages: 4,
      fileSize: 2169759,
      remoteFileSize: 2169759,
      chapterEpubIndex: 1,
      syncProgress: false,
    };

    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [primaryFile, secondaryFile],
      '2026-09-07T00:00:00.000Z',
    );

    expect(db.prepare('SELECT id FROM books WHERE id=?').get('primary:82:1406')).toBeUndefined();
    expect(
      db
        .prepare(
          `SELECT id, file_id, download_path, download_status, pages_read, sync_progress, sort_order
           FROM books WHERE chapter_id=1406 ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 'primary:82:1406:2114',
        file_id: 2114,
        download_path: 'books/primary-82-1406.epub',
        download_status: 'available',
        pages_read: 4,
        sync_progress: 1,
        sort_order: 3,
      },
      {
        id: 'primary:82:1406:2115',
        file_id: 2115,
        download_path: null,
        download_status: 'none',
        pages_read: 0,
        sync_progress: 0,
        sort_order: 3,
      },
    ]);
    expect(
      db.prepare('SELECT cfi FROM reading_state WHERE book_id=?').get('primary:82:1406:2114'),
    ).toEqual({ cfi: 'epubcfi(/6/2)' });
    expect(
      db.prepare('SELECT revision FROM sync_queue WHERE book_id=?').get('primary:82:1406:2114'),
    ).toEqual({ revision: 2 });
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get('readerBookmarks:primary:82:1406:2114'),
    ).toEqual({ value: '[{"id":"legacy-bm"}]' });

    db.prepare(
      "UPDATE books SET download_path = ?, download_status = 'available', file_size = 2169759 WHERE id = ?",
    ).run('books/primary-82-1406-2115.epub', 'primary:82:1406:2115');
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
        VALUES (?, ?, ?, ?, ?, 0, 1)`,
    ).run('primary:82:1406:2115', 'epubcfi(/6/6)', '/body/p[6]', 0.75, '2026-09-07T01:00:00.000Z');
    db.prepare('UPDATE books SET pages_read = 3, last_read_at = ? WHERE id = ?').run(
      '2026-09-07T01:00:00.000Z',
      'primary:82:1406:2115',
    );

    // Reverse Kavita's chapter.files order: per-file downloads and local progress remain with their file_id
    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        { ...secondaryFile, chapterEpubIndex: 0, syncProgress: true, pagesRead: 1 },
        { ...primaryFile, chapterEpubIndex: 1, syncProgress: false, pagesRead: 0 },
      ],
      '2026-09-08T00:00:00.000Z',
    );

    expect(
      db
        .prepare(
          `SELECT id, file_id, download_path, pages_read, chapter_epub_index, sync_progress
           FROM books WHERE chapter_id=1406 ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 'primary:82:1406:2114',
        file_id: 2114,
        download_path: 'books/primary-82-1406.epub',
        pages_read: 4,
        chapter_epub_index: 1,
        sync_progress: 0,
      },
      {
        id: 'primary:82:1406:2115',
        file_id: 2115,
        download_path: 'books/primary-82-1406-2115.epub',
        pages_read: 3,
        chapter_epub_index: 0,
        sync_progress: 1,
      },
    ]);
  });

  it('evicts local download paths when a chapter replaces its single EPUB fileId in place', async () => {
    db = createDatabaseAtVersion(10);
    const adapter = createSqliteTestAdapter(db);
    const initialSingle: BookRecord = {
      id: 'primary:50:500',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 50,
      volumeId: 5,
      chapterId: 500,
      fileId: 5001,
      fileName: 'edition-1.epub',
      title: 'Revised Novel',
      author: 'Author',
      series: 'Series',
      descriptionHtml: null,
      format: 'EPUB',
      pages: 100,
      pagesRead: 25,
      createdAt: '2026-09-05',
      lastReadAt: '2026-09-06T00:00:00.000Z',
      downloadPath: 'books/primary-50-500.epub',
      downloadStatus: 'available',
      fileSize: 300000,
      remoteFileSize: 300000,
    };
    await replaceBooksInTransaction(adapter, 'primary', [initialSingle]);
    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        {
          ...initialSingle,
          fileId: 5002,
          fileName: 'edition-2.epub',
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 340000,
          remoteFileSize: 340000,
        },
      ],
      '2026-09-07T00:00:00.000Z',
    );
    expect(
      db
        .prepare('SELECT file_id, download_path, download_status, file_size FROM books WHERE id=?')
        .get('primary:50:500'),
    ).toEqual({
      file_id: 5002,
      download_path: null,
      download_status: 'none',
      file_size: 340000,
    });
  });

  it('preserves downstream v11-v14 study tables, sync_queue error keys, and same-series has_cover_image during lineage remaps and unmapped retention', async () => {
    const opened = await createMemorySqliteDatabase({
      id: 'primary',
      displayName: 'Primary server',
      baseUrl: 'https://primary.example.com',
      credentialRef: 'primary-credential',
      kavitaVersion: null,
      lastConnectedAt: baseBook.createdAt,
    });
    db = opened.db;
    const { adapter } = opened;
    db.exec(`
      CREATE TABLE annotations (
        id TEXT PRIMARY KEY NOT NULL,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        sync_state TEXT NOT NULL DEFAULT 'synced'
      );
      CREATE TABLE bookmarks (
        id TEXT PRIMARY KEY NOT NULL,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        sync_state TEXT NOT NULL DEFAULT 'synced'
      );
      ALTER TABLE books ADD COLUMN writers_json TEXT;
      ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
      ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;
      ALTER TABLE sync_queue ADD COLUMN last_error_params TEXT;
    `);

    const sameSeriesOld: BookRecord = {
      id: 'primary:60:600',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 60,
      volumeId: 6,
      chapterId: 600,
      fileId: 6001,
      fileName: 'vol1.epub',
      title: 'Hyperion',
      author: 'Dan Simmons',
      series: 'Hyperion Cantos',
      descriptionHtml: null,
      format: 'EPUB',
      pages: 300,
      pagesRead: 120,
      createdAt: '2026-09-05',
      lastReadAt: '2026-09-06T00:00:00.000Z',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 400000,
      remoteFileSize: 400000,
      chapterKey: 'isbn:9780553283686',
      sortOrder: 1,
      minNumber: 1,
      volumeNumber: 1,
    };
    const crossSeriesOld: BookRecord = {
      ...sameSeriesOld,
      id: 'primary:61:610',
      seriesId: 61,
      volumeId: 7,
      chapterId: 610,
      fileId: 6101,
      fileName: 'fall.epub',
      title: 'The Fall of Hyperion',
      chapterKey: 'isbn:9780553288209',
      sortOrder: 2,
      minNumber: 2,
      volumeNumber: 2,
    };
    const retainedByAnnotation: BookRecord = {
      ...sameSeriesOld,
      id: 'primary:62:620',
      seriesId: 62,
      chapterId: 620,
      fileId: 6201,
      title: 'Endymion',
      chapterKey: 'isbn:9780553572940',
    };
    const prunedPendingDelete: BookRecord = {
      ...sameSeriesOld,
      id: 'primary:63:630',
      seriesId: 63,
      chapterId: 630,
      fileId: 6301,
      title: 'The Rise of Endymion',
      chapterKey: 'isbn:9780553572988',
    };

    await replaceBooksInTransaction(adapter, 'primary', [
      sameSeriesOld,
      crossSeriesOld,
      retainedByAnnotation,
      prunedPendingDelete,
    ]);
    db.prepare('UPDATE books SET writers_json = ?, has_cover_image = 1 WHERE id IN (?, ?)').run(
      '["Dan Simmons"]',
      sameSeriesOld.id,
      crossSeriesOld.id,
    );
    db.prepare(
      `INSERT INTO sync_queue
        (book_id, payload_json, attempt_count, last_error, last_error_key, last_error_params, created_at, updated_at, revision)
        VALUES (?, '{"pageNum":120}', 2, 'Network error', 'sync.err', '{"code":1}', '2026-09-06T00:00:00.000Z', '2026-09-06T00:00:00.000Z', 1)`,
    ).run(sameSeriesOld.id);
    db.prepare('INSERT INTO annotations (id, book_id, sync_state) VALUES (?, ?, ?)').run(
      'ann-same',
      sameSeriesOld.id,
      'synced',
    );
    db.prepare('INSERT INTO annotations (id, book_id, sync_state) VALUES (?, ?, ?)').run(
      'ann-retained',
      retainedByAnnotation.id,
      'synced',
    );
    db.prepare('INSERT INTO annotations (id, book_id, sync_state) VALUES (?, ?, ?)').run(
      'ann-deleted',
      prunedPendingDelete.id,
      'pending_delete',
    );

    const remapped = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [
        { ...sameSeriesOld, id: 'primary:60:601', chapterId: 601, fileId: 6002 },
        { ...crossSeriesOld, id: 'primary:70:710', seriesId: 70, chapterId: 710, fileId: 7102 },
      ],
      '2026-09-07T00:00:00.000Z',
    );

    expect(remapped).toEqual(
      new Map([
        ['primary:60:600', 'primary:60:601'],
        ['primary:61:610', 'primary:70:710'],
      ]),
    );
    expect(
      db
        .prepare(
          'SELECT id, writers_json, has_cover_image, sort_order, remote_available FROM books ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 'primary:60:601',
        writers_json: '["Dan Simmons"]',
        has_cover_image: 1,
        sort_order: 1,
        remote_available: 1,
      },
      {
        id: 'primary:62:620',
        writers_json: null,
        has_cover_image: null,
        sort_order: 1,
        remote_available: 0,
      },
      {
        id: 'primary:70:710',
        writers_json: '["Dan Simmons"]',
        has_cover_image: null,
        sort_order: 2,
        remote_available: 1,
      },
    ]);
    expect(
      db
        .prepare(
          'SELECT attempt_count, last_error, last_error_key, last_error_params FROM sync_queue WHERE book_id=?',
        )
        .get('primary:60:601'),
    ).toEqual({
      attempt_count: 0,
      last_error: null,
      last_error_key: null,
      last_error_params: null,
    });
    expect(db.prepare('SELECT id, book_id FROM annotations ORDER BY id').all()).toEqual([
      { id: 'ann-retained', book_id: 'primary:62:620' },
      { id: 'ann-same', book_id: 'primary:60:601' },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
