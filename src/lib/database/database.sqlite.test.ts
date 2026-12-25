// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import * as databaseModule from './database';
import {
  migrateDatabase,
  planBookFileReconciliation,
  queryPreferencesByPrefixOnConnection,
  reconcileBooksInTransaction,
  replaceBooksInTransaction,
  type BookRecord,
  type SeriesFingerprint,
  type SeriesSyncState,
} from './database';
import { partitionSeriesDelta, toSeriesFingerprint } from '../kavita/mapper';
import type { KavitaSeries } from '../kavita/types';
import { readingNotePreferencePrefixesForServer } from '../reader/notes-backup';
import {
  GET_SERVER_LIBRARIES_SQL,
  GET_SERVER_SHELF_ITEMS_SQL,
  GET_SERVER_SHELVES_SQL,
  getServerShelves,
  saveServerShelves,
} from './shelves';
import {
  createMemorySqliteDatabase,
  createSqliteTestAdapter,
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';
import {
  BOOKMARK_METADATA_MIGRATION_VERSION,
  BOOKS_SERIES_SERVER_INDEX_NAME,
  BOOKS_SERVER_FILE_INDEX_NAME,
  migrations,
  SERIES_FINGERPRINTS_MIGRATION_VERSION,
  SHELVES_MIGRATION_VERSION,
  STAGED_READING_NOTES_MIGRATION_VERSION,
  STAGED_READING_NOTES_SERVER_INDEX_NAME,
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
  V16_MIGRATION_VERSION,
  V17_BOOKMARK_COLUMNS,
  V17_MIGRATION_VERSION,
  SYNC_CONFLICT_HOLD_MIGRATION_VERSION,
  V17_READING_HISTORY_COLUMNS,
  V18_MIGRATION_VERSION,
  V18_SYNC_QUEUE_COLUMNS,
  STAGED_READING_STATE_MIGRATION_VERSION,
  TAXONOMY_MIGRATION_VERSION,
  V19_MIGRATION_VERSION,
  V20_MIGRATION_VERSION,
  V20_STAGED_READING_NOTES_COLUMNS,
  V21_BOOK_COLUMNS,
  V21_MIGRATION_VERSION,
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

  it('persists normalized book writers in the v12 SQLite column', async () => {
    const { db, adapter } = await setupDatabase();
    await replaceBooksInTransaction(adapter, testServer.id, [
      {
        ...baseBook,
        author: 'Frank Herbert, Beverly Herbert',
        writers: [' Frank Herbert ', 'Beverly Herbert', 'Frank Herbert'],
      },
    ]);

    expect(
      db.prepare('SELECT author, writers_json FROM books WHERE id=?').get(baseBook.id),
    ).toEqual({
      author: 'Frank Herbert, Beverly Herbert',
      writers_json: '["Frank Herbert","Beverly Herbert"]',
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

  it('persists progressive batches with series_fingerprints atomically, bounds delta SQL parameters, and cleans up 404 series', async () => {
    const { db, adapter } = await setupDatabase();

    const fp1: SeriesFingerprint = {
      seriesId: 1,
      libraryId: 1,
      name: 'Series 1',
      format: 3,
      pages: 100,
      pagesRead: 10,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '2026-01-02T00:00:00Z',
      lastChapterAddedUtc: '2026-01-03T00:00:00Z',
    };
    const fp2: SeriesFingerprint = { ...fp1, seriesId: 2, name: 'Series 2' };
    const fp3: SeriesFingerprint = { ...fp1, seriesId: 3, name: 'Series 3' };

    const s1Active: BookRecord = { ...baseBook, id: 'server:1:10', seriesId: 1 };
    const s1OldDownloaded: BookRecord = {
      ...baseBook,
      id: 'server:1:99',
      seriesId: 1,
      chapterId: 99,
      remoteAvailable: false,
    };
    const s2Unretained: BookRecord = {
      ...baseBook,
      id: 'server:2:20',
      seriesId: 2,
      chapterId: 20,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    const s2Downloaded: BookRecord = {
      ...baseBook,
      id: 'server:2:21',
      seriesId: 2,
      chapterId: 21,
    };
    const s3Unretained: BookRecord = {
      ...baseBook,
      id: 'server:3:30',
      seriesId: 3,
      chapterId: 30,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    await replaceBooksInTransaction(adapter, 'server', [s1Active, s1OldDownloaded]);
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [s1Active, s2Unretained, s2Downloaded, s3Unretained],
      '2026-09-10T00:00:00.000Z',
      true,
      null,
      {
        reconciledSeriesIds: new Set([1, 2, 3]),
        seriesFingerprints: [fp1, fp2, fp3],
      },
    );

    expect(db.prepare('SELECT COUNT(*) AS count FROM series_fingerprints').get()).toEqual({
      count: 3,
    });

    // Verify atomic rollback when a transaction task fails mid-write
    const failingAdapter = createSqliteTestAdapter({
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      failTransactionAt: 1,
    });
    await expect(
      reconcileBooksInTransaction(
        failingAdapter,
        'server',
        [{ ...s1Active, title: 'Should Roll Back' }],
        '2026-09-10T00:00:00.000Z',
        true,
        null,
        {
          reconciledSeriesIds: new Set([1]),
          seriesFingerprints: [{ ...fp1, pages: 999 }],
        },
      ),
    ).rejects.toThrow('injected transaction failure at 1');

    expect(readBook(db, s1Active.id)).toMatchObject({ title: baseBook.title });
    expect(db.prepare('SELECT pages FROM series_fingerprints WHERE series_id = 1').get()).toEqual({
      pages: 100,
    });

    // Targeted 404 cleanup for series 2 under preserveMissing: true
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [],
      '2026-09-10T00:00:00.000Z',
      true,
      null,
      {
        missingSeriesIds: new Set([2]),
      },
    );

    expect(readBook(db, s2Unretained.id)).toBeUndefined();
    expect(readBook(db, s2Downloaded.id)).toMatchObject({ remote_available: 0 });
    expect(readBook(db, s3Unretained.id)).toMatchObject({ remote_available: 1 });
    expect(
      db.prepare('SELECT series_id FROM series_fingerprints ORDER BY series_id').all(),
    ).toEqual([{ series_id: 1 }, { series_id: 3 }]);

    // Complete delta sweep with >1,001 retainedSeriesIds and >1,001 keptFingerprintSeriesIds
    const largeRetainedSeries = new Set<number>(
      Array.from({ length: 1_200 }, (_, idx) => (idx === 0 ? 1 : idx + 100)),
    );
    await reconcileBooksInTransaction(
      {
        executeSet(tasks) {
          expect(Math.max(...tasks.map((task) => task.values?.length ?? 0))).toBeLessThan(999);
          return adapter.executeSet(tasks);
        },
      },
      'server',
      [],
      '2026-09-10T00:00:00.000Z',
      false,
      null,
      {
        retainedSeriesIds: largeRetainedSeries,
        retainedBookIds: new Set<string>(),
        keptFingerprintSeriesIds: largeRetainedSeries,
      },
    );

    // Series 3 was neither retained nor fetched, so its unretained book & fingerprint are deleted
    expect(readBook(db, s3Unretained.id)).toBeUndefined();
    expect(
      db.prepare('SELECT series_id FROM series_fingerprints ORDER BY series_id').all(),
    ).toEqual([{ series_id: 1 }]);
    // Series 1 active book stays remote_available=1 while its previously unavailable downloaded chapter stays remote_available=0
    expect(readBook(db, s1Active.id)).toMatchObject({ remote_available: 1 });
    expect(readBook(db, s1OldDownloaded.id)).toMatchObject({ remote_available: 0 });

    // Repeating the sweep writes no rows because retained books and fingerprints are left alone
    const totalChanges = () => db.prepare('SELECT total_changes() AS count').get()?.count;
    const changesBefore = totalChanges();
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [],
      '2026-09-11T00:00:00.000Z',
      false,
      null,
      {
        retainedSeriesIds: largeRetainedSeries,
        retainedBookIds: new Set<string>(),
        keptFingerprintSeriesIds: largeRetainedSeries,
      },
    );
    expect(totalChanges()).toBe(changesBefore);

    // Deleting the server cascades to series_fingerprints
    db.prepare('DELETE FROM server_config WHERE id = ?').run('server');
    expect(db.prepare('SELECT COUNT(*) AS count FROM series_fingerprints').get()).toEqual({
      count: 0,
    });
  });

  it('rekeys multi-file EPUB chapters during progressive batches and preserves secondary EPUB progress and reading_history books across delta sweeps', async () => {
    const { db, adapter } = await setupDatabase();
    const legacyVol3: BookRecord = {
      ...baseBook,
      id: 'server:82:1406',
      seriesId: 82,
      volumeId: 188,
      chapterId: 1406,
      title: 'Vol 3',
    };
    const historyOnlyBook: BookRecord = {
      ...baseBook,
      id: 'server:90:900',
      seriesId: 90,
      volumeId: 90,
      chapterId: 900,
      title: 'Visited Chapter',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    await replaceBooksInTransaction(adapter, 'server', [legacyVol3, historyOnlyBook]);
    db.prepare(
      `INSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at)
       VALUES (?, 'hist-1', 'epubcfi(/6/2)', 'ch1.xhtml', 0.25, 'Chapter 1', '2026-09-09T00:00:00.000Z')`,
    ).run(historyOnlyBook.id);

    const fp82: SeriesFingerprint = {
      seriesId: 82,
      libraryId: 1,
      name: 'Ancient World',
      format: 3,
      pages: 9,
      pagesRead: 3,
      created: '2026-01-01T00:00:00Z',
      latestReadDate: '2026-01-02T00:00:00Z',
      lastChapterAddedUtc: '2026-01-03T00:00:00Z',
    };
    const primaryEpub: BookRecord = {
      ...legacyVol3,
      id: 'server:82:1406:2114',
      fileId: 2114,
      fileName: 'vol3-part1.epub',
      pages: 5,
      pagesRead: 3,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 1955734,
      remoteFileSize: 1955734,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    };
    const secondaryEpub: BookRecord = {
      ...legacyVol3,
      id: 'server:82:1406:2115',
      fileId: 2115,
      fileName: 'vol3-part2.epub',
      title: 'Vol 3 (vol3-part2)',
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

    const batchRemap = await reconcileBooksInTransaction(
      adapter,
      'server',
      [primaryEpub, secondaryEpub],
      '2026-09-10T00:00:00.000Z',
      true,
      null,
      {
        reconciledSeriesIds: new Set([82]),
        seriesFingerprints: [fp82],
      },
    );
    expect(batchRemap).toEqual(new Map([['server:82:1406', 'server:82:1406:2114']]));
    expect(readBook(db, legacyVol3.id)).toBeUndefined();

    // Record local progress on secondary EPUB, then run a complete delta sweep where series 82 is unchanged and series 90 vanished remotely
    db.prepare('UPDATE books SET pages_read = 2, last_read_at = ? WHERE id = ?').run(
      '2026-09-11T00:00:00.000Z',
      secondaryEpub.id,
    );
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [],
      '2026-09-12T00:00:00.000Z',
      false,
      null,
      {
        retainedSeriesIds: new Set([82]),
        retainedBookIds: new Set(),
        keptFingerprintSeriesIds: new Set([82]),
      },
    );

    expect(readBook(db, primaryEpub.id)).toMatchObject({
      download_path: baseBook.downloadPath,
      remote_available: 1,
      sync_progress: 1,
    });
    expect(readBook(db, secondaryEpub.id)).toMatchObject({
      pages_read: 2,
      remote_available: 1,
      sync_progress: 0,
    });
    expect(readBook(db, historyOnlyBook.id)).toMatchObject({
      remote_available: 0,
    });
  });

  it('upgrades a v7 SQLite database through v8..v16 preserving downloads and reading_state while defaulting has_cover_image to NULL', async () => {
    const db = new DatabaseSync(':memory:');
    activeDb = db;
    db.exec('PRAGMA foreign_keys = ON;');
    const v7Migrations = migrations.filter((migration) => migration.version <= 7);
    for (const migration of v7Migrations) db.exec(migration.statements);
    db.exec('PRAGMA user_version = 7;');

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
      baseBook.createdAt,
    );

    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         description_html, format, pages, pages_read, created_at, last_read_at, download_path,
         download_status, file_size, metadata_refreshed_at, remote_available)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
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
      baseBook.pages,
      baseBook.pagesRead,
      baseBook.createdAt,
      baseBook.lastReadAt,
      baseBook.downloadPath,
      baseBook.downloadStatus,
      baseBook.fileSize,
      '2026-09-01T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at,
         server_updated_at, pending_sync, sync_revision)
        VALUES (?, 'epubcfi(/6/2)', '/body/p[1]', 0.5, '2026-09-02T00:00:00.000Z', NULL, NULL, 1, 2)`,
    ).run(baseBook.id);

    const adapter = createSqliteTestAdapter(db);
    expect((await adapter.getVersion()).version).toBe(7);
    await migrateDatabase(adapter);
    expect((await adapter.getVersion()).version).toBe(V21_MIGRATION_VERSION);

    expect(readBook(db, baseBook.id)).toMatchObject({
      download_path: baseBook.downloadPath,
      download_status: baseBook.downloadStatus,
      file_size: baseBook.fileSize,
      pages_read: baseBook.pagesRead,
      has_cover_image: null,
    });
    expect(
      db.prepare('SELECT cfi, sync_revision FROM reading_state WHERE book_id=?').get(baseBook.id),
    ).toEqual({
      cfi: 'epubcfi(/6/2)',
      sync_revision: 2,
    });

    // Refreshing with hasCoverImage: false persists 0 while keeping local download columns intact.
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        {
          ...baseBook,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          hasCoverImage: false,
        },
      ],
      '2026-09-03T00:00:00.000Z',
    );
    expect(readBook(db, baseBook.id)).toMatchObject({
      download_path: baseBook.downloadPath,
      download_status: baseBook.downloadStatus,
      file_size: baseBook.fileSize,
      has_cover_image: 0,
    });

    // An omitted hasCoverImage keeps the saved 0 rather than erasing it.
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [{ ...baseBook, downloadPath: null, downloadStatus: 'none', fileSize: null }],
      '2026-09-04T00:00:00.000Z',
      true,
    );
    expect(readBook(db, baseBook.id)).toMatchObject({
      has_cover_image: 0,
    });

    // Adding a cover on Kavita flips has_cover_image from 0 to 1.
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        {
          ...baseBook,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          chapterKey: 'isbn:9780000000001',
          hasCoverImage: false,
        },
      ],
      '2026-09-05T00:00:00.000Z',
    );
    // Same-series chapter remap with omitted hasCoverImage keeps saved cover presence (0).
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        {
          ...baseBook,
          id: 'server:1:11',
          chapterId: 11,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          chapterKey: 'isbn:9780000000001',
        },
      ],
      '2026-09-06T00:00:00.000Z',
    );
    expect(readBook(db, 'server:1:11')).toMatchObject({
      download_path: baseBook.downloadPath,
      has_cover_image: 0,
    });

    // Cross-series remap with omitted hasCoverImage resets cover presence to NULL for the new seriesId.
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        {
          ...baseBook,
          id: 'server:2:12',
          seriesId: 2,
          chapterId: 12,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          chapterKey: 'isbn:9780000000001',
        },
      ],
      '2026-09-07T00:00:00.000Z',
    );
    expect(readBook(db, 'server:2:12')).toMatchObject({
      download_path: baseBook.downloadPath,
      has_cover_image: null,
    });

    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        {
          ...baseBook,
          id: 'server:2:12',
          seriesId: 2,
          chapterId: 12,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
          chapterKey: 'isbn:9780000000001',
          hasCoverImage: true,
        },
      ],
      '2026-09-08T00:00:00.000Z',
    );
    expect(readBook(db, 'server:2:12')).toMatchObject({
      download_path: baseBook.downloadPath,
      has_cover_image: 1,
    });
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

  it('remaps SQLite lineage across progressive batch persistence followed by a complete delta sweep', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const updatedAt = '2026-09-08T12:00:00.000Z';
    const unchangedBook: BookRecord = {
      ...baseBook,
      id: 'primary:1:10',
      serverId: 'primary',
      seriesId: 1,
      chapterId: 10,
      title: 'Unchanged Series Book',
    };
    const replacedBook: BookRecord = {
      ...baseBook,
      id: 'primary:42:100',
      serverId: 'primary',
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'Hyperion',
      author: 'Dan Simmons',
      pages: 480,
      pagesRead: 120,
      lastReadAt: updatedAt,
      downloadPath: 'epubs/hyperion-v1.epub',
      downloadStatus: 'available',
      fileSize: 200_000,
      remoteFileSize: 200_000,
      downloadedBytes: 200_000,
      downloadedPages: 480,
      chapterKey: 'isbn:9780553283686',
    };
    await replaceBooksInTransaction(adapter, 'primary', [unchangedBook, replacedBook], updatedAt);
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
        VALUES (?, 'epubcfi(/6/6)', '/p[1]', 0.25, ?, 1, 2)`,
    ).run(replacedBook.id, updatedAt);
    db.prepare(
      `INSERT INTO sync_queue
        (book_id, payload_json, created_at, updated_at, revision)
        VALUES (?, '{"libraryId":1,"seriesId":42,"volumeId":420,"chapterId":100,"pageNum":120}', ?, ?, 2)`,
    ).run(replacedBook.id, updatedAt, updatedAt);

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

    // Progressive batch persists incomingReplacement provisionally with preserveMissing: true
    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [incomingReplacement],
      '2026-09-09T00:00:00.000Z',
      true,
      '2026-09-09T00:00:00.000Z',
    );

    // Final complete delta sweep remaps primary:42:100 -> primary:43:102 while keeping unchanged series 1
    const remapped = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [incomingReplacement],
      '2026-09-09T00:00:01.000Z',
      false,
      '2026-09-09T00:00:00.000Z',
      {
        retainedSeriesIds: new Set([1]),
        retainedBookIds: new Set(['primary:43:102']),
        keptFingerprintSeriesIds: new Set([1, 43]),
        preSweepBookIds: new Set(['primary:1:10', 'primary:42:100']),
      },
    );

    expect(remapped).toEqual(new Map([['primary:42:100', 'primary:43:102']]));
    expect(readBook(db, 'primary:42:100')).toBeUndefined();
    expect(readBook(db, 'primary:1:10')).toMatchObject({ remote_available: 1 });
    expect(readBook(db, 'primary:43:102')).toMatchObject({
      remote_available: 1,
      download_path: 'epubs/hyperion-v1.epub',
      download_status: 'available',
      file_size: 200_000,
      remote_file_size: 240_000,
      downloaded_bytes: 200_000,
      downloaded_pages: 480,
      pages_read: 128,
    });
    expect(db.prepare('SELECT book_id FROM reading_state').all()).toEqual([
      { book_id: 'primary:43:102' },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('reconciles complete progressive batches atomically on WAL SQLite, rolls back mid-batch failures, skips reconciled series on retry, and remaps cleanly after restart', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'turnleaf-wal-batch-'));
    const databasePath = join(tempDir, 'turnleafSQLite.db');
    const state: SqliteTestConnectionState = {
      databasePath,
      database: null,
      isOpen: false,
    };
    const adapter = createSqliteTestAdapter(state);

    try {
      await adapter.open();
      await adapter.execute('PRAGMA journal_mode = WAL;', false);
      await adapter.execute('PRAGMA foreign_keys = ON;', false);
      await migrateDatabase(adapter);
      expect((await adapter.getVersion()).version).toBe(V21_MIGRATION_VERSION);
      expect(state.database!.prepare('PRAGMA journal_mode').get()).toEqual({
        journal_mode: 'wal',
      });

      await adapter.run(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          'primary',
          'Primary server',
          'https://primary.example.com',
          'primary-credential',
          '0.8.4',
          '2026-09-01T00:00:00.000Z',
        ],
      );

      const makeRemoteSeries = (
        id: number,
        pages = 300,
        lastAdded = '2026-09-10T00:00:00.000Z',
      ): KavitaSeries => ({
        id,
        libraryId: 1,
        name: `Series ${id}`,
        format: 3,
        pages,
        pagesRead: 0,
        created: '2026-09-01T00:00:00.000Z',
        latestReadDate: '0001-01-01T00:00:00',
        lastChapterAddedUtc: lastAdded,
      });

      const oldS1Rescanned: BookRecord = {
        ...baseBook,
        id: 'primary:1:10:f100',
        serverId: 'primary',
        seriesId: 1,
        volumeId: 100,
        chapterId: 10,
        fileId: 100,
        title: 'Hyperion',
        author: 'Dan Simmons',
        series: 'Series 1',
        pages: 480,
        pagesRead: 120,
        lastReadAt: '2026-09-05T00:00:00.000Z',
        downloadPath: 'epubs/hyperion.epub',
        downloadStatus: 'available',
        fileSize: 210_000,
        remoteFileSize: 210_000,
        downloadedBytes: 210_000,
        downloadedPages: 480,
      };
      const oldS1DeletedDownloaded: BookRecord = {
        ...baseBook,
        id: 'primary:1:18:f180',
        serverId: 'primary',
        seriesId: 1,
        volumeId: 100,
        chapterId: 18,
        fileId: 180,
        title: 'Hyperion Appendix',
        author: 'Dan Simmons',
        series: 'Series 1',
        pages: 40,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: 'epubs/hyperion-appendix.epub',
        downloadStatus: 'available',
        fileSize: 50_000,
      };
      const oldS1DeletedUnretained: BookRecord = {
        ...baseBook,
        id: 'primary:1:19:f190',
        serverId: 'primary',
        seriesId: 1,
        volumeId: 100,
        chapterId: 19,
        fileId: 190,
        title: 'Hyperion Preview',
        author: 'Dan Simmons',
        series: 'Series 1',
        pages: 15,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      };
      const oldRemovedSeriesMovedBook: BookRecord = {
        ...baseBook,
        id: 'primary:42:420:f420',
        serverId: 'primary',
        seriesId: 42,
        volumeId: 420,
        chapterId: 420,
        fileId: 420,
        title: 'Endymion',
        author: 'Dan Simmons',
        series: 'Old Series 42',
        pages: 400,
        pagesRead: 200,
        lastReadAt: '2026-09-06T00:00:00.000Z',
        downloadPath: 'epubs/endymion.epub',
        downloadStatus: 'available',
        fileSize: 190_000,
        remoteFileSize: 190_000,
        downloadedBytes: 190_000,
        downloadedPages: 400,
      };
      const oldRemovedSeriesDeletedBook: BookRecord = {
        ...baseBook,
        id: 'primary:42:421:f421',
        serverId: 'primary',
        seriesId: 42,
        volumeId: 420,
        chapterId: 421,
        fileId: 421,
        title: 'Deleted Side Story',
        author: 'Dan Simmons',
        series: 'Old Series 42',
        pages: 30,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      };
      const oldSeries2To8Books: BookRecord[] = [2, 3, 4, 5, 6, 7, 8].map((seriesId) => ({
        ...baseBook,
        id: `primary:${seriesId}:${seriesId * 10}:f${seriesId * 100}`,
        serverId: 'primary',
        seriesId,
        volumeId: seriesId * 10,
        chapterId: seriesId * 10,
        fileId: seriesId * 100,
        title: `Series ${seriesId} Main Book`,
        author: 'Dan Simmons',
        series: `Series ${seriesId}`,
        pages: 300,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      }));
      const oldSeries9Book: BookRecord = {
        ...baseBook,
        id: 'primary:9:90:f900',
        serverId: 'primary',
        seriesId: 9,
        volumeId: 90,
        chapterId: 90,
        fileId: 900,
        title: 'Series 9 Untouched Book',
        author: 'Dan Simmons',
        series: 'Series 9',
        pages: 310,
        pagesRead: 31,
        lastReadAt: '2026-09-04T00:00:00.000Z',
        downloadPath: 'epubs/series-9.epub',
        downloadStatus: 'available',
        fileSize: 160_000,
      };

      const oldSeries9Summary = makeRemoteSeries(9, 310, '2026-09-01T00:00:00.000Z');
      const oldSeries42Summary = makeRemoteSeries(42, 430, '2026-09-01T00:00:00.000Z');

      await reconcileBooksInTransaction(
        adapter,
        'primary',
        [
          oldS1Rescanned,
          oldS1DeletedDownloaded,
          oldS1DeletedUnretained,
          ...oldSeries2To8Books,
          oldSeries9Book,
          oldRemovedSeriesMovedBook,
          oldRemovedSeriesDeletedBook,
        ],
        '2026-09-05T00:00:00.000Z',
        false,
        '2026-09-05T00:00:00.000Z',
        {
          seriesFingerprints: [
            toSeriesFingerprint(oldSeries9Summary),
            toSeriesFingerprint(oldSeries42Summary),
          ],
        },
      );

      const db = state.database!;
      db.prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, server_updated_at, pending_sync, sync_revision)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, 3)`,
      ).run(
        oldS1Rescanned.id,
        'epubcfi(/6/8!/4/2)',
        '//body/DocFragment[4]/body/p[2]',
        0.25,
        '2026-09-07T00:00:00.000Z',
      );
      db.prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, attempt_count, created_at, updated_at)
         VALUES (?, ?, 1, '2026-09-07T00:00:00.000Z', '2026-09-07T00:00:00.000Z')`,
      ).run(
        oldS1Rescanned.id,
        JSON.stringify({
          libraryId: 1,
          seriesId: 1,
          volumeId: 100,
          chapterId: 10,
          pageNum: 120,
          bookScrollId: '//body/DocFragment[4]/body/p[2]',
        }),
      );
      db.prepare(
        `INSERT INTO bookmarks (id, book_id, cfi, href, label, excerpt, saved_at, updated_at)
         VALUES ('bm-s1', ?, 'epubcfi(/6/8!/4/2)', 'ch4.xhtml', 'Chapter 4', 'Shrike passage', '2026-09-07T00:00:00.000Z', '2026-09-07T00:00:00.000Z')`,
      ).run(oldS1Rescanned.id);
      db.prepare(
        `INSERT INTO annotations (id, book_id, cfi, excerpt, note, created_at, updated_at)
         VALUES ('ann-s1', ?, 'epubcfi(/6/8!/4/4)', 'Highlighted', 'Important note', '2026-09-07T00:00:00.000Z', '2026-09-07T00:00:00.000Z')`,
      ).run(oldS1Rescanned.id);
      db.prepare(
        `INSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at)
         VALUES (?, 'hist-s1', 'epubcfi(/6/8!/4/2)', 'ch4.xhtml', 0.25, 'Jump 1', '2026-09-07T00:00:00.000Z')`,
      ).run(oldS1Rescanned.id);
      for (const [key, val] of [
        [`readerBookmarks:${oldS1Rescanned.id}`, '[{"id":"bm-s1"}]'],
        [`readerAnnotations:${oldS1Rescanned.id}`, '[{"id":"ann-s1"}]'],
        [`readerHistory:${oldS1Rescanned.id}`, '[{"cfi":"epubcfi(/6/8!/4/2)"}]'],
        [`readerReturnStack:${oldS1Rescanned.id}`, '["epubcfi(/6/2!/4/2)"]'],
        [`readerHistory:${oldS1DeletedUnretained.id}`, '[]'],
        [`readerReturnStack:${oldS1DeletedUnretained.id}`, '[]'],
        [`readerBookmarks:${oldRemovedSeriesMovedBook.id}`, '[{"id":"bm-42"}]'],
        [`readerAnnotations:${oldRemovedSeriesMovedBook.id}`, '[{"id":"ann-42"}]'],
      ] as const) {
        db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
          key,
          val,
          '2026-09-07T00:00:00.000Z',
        );
      }

      db.prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, server_updated_at, pending_sync, sync_revision)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, 2)`,
      ).run(
        oldRemovedSeriesMovedBook.id,
        'epubcfi(/6/12!/4/6)',
        '//body/DocFragment[6]/body/p[3]',
        0.5,
        '2026-09-07T01:00:00.000Z',
      );
      db.prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, attempt_count, created_at, updated_at)
         VALUES (?, ?, 0, '2026-09-07T01:00:00.000Z', '2026-09-07T01:00:00.000Z')`,
      ).run(
        oldRemovedSeriesMovedBook.id,
        JSON.stringify({
          libraryId: 1,
          seriesId: 42,
          volumeId: 420,
          chapterId: 420,
          pageNum: 200,
          bookScrollId: '//body/DocFragment[6]/body/p[3]',
        }),
      );

      // Remote 9-series catalog after Kavita rescans Series 1 and moves Endymion from removed Series 42 into Series 3
      const remoteSeries = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) =>
        makeRemoteSeries(id, id === 1 ? 500 : id === 3 ? 720 : 350, '2026-09-10T00:00:00.000Z'),
      );
      const remoteSeriesIds = new Set(remoteSeries.map((item) => item.id));
      const batch1SeriesIds = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
      const batch1Fingerprints = remoteSeries
        .filter((item) => batch1SeriesIds.has(item.id))
        .map((item) => toSeriesFingerprint(item));

      const incomingS1Rescanned: BookRecord = {
        ...oldS1Rescanned,
        id: 'primary:1:11:f101',
        chapterId: 11,
        fileId: 101,
        pages: 500,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 230_000,
        remoteFileSize: 230_000,
        downloadedBytes: null,
        downloadedPages: null,
      };
      const incomingMovedIntoS3: BookRecord = {
        ...oldRemovedSeriesMovedBook,
        id: 'primary:3:320:f320',
        seriesId: 3,
        volumeId: 30,
        chapterId: 320,
        fileId: 320,
        series: 'Series 3',
        pages: 420,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 195_000,
        remoteFileSize: 195_000,
        downloadedBytes: null,
        downloadedPages: null,
      };
      const batch1Books: BookRecord[] = [
        incomingS1Rescanned,
        ...oldSeries2To8Books,
        incomingMovedIntoS3,
      ];

      // Guardrail: preserveMissing=true without covering reconciledSeriesIds must NOT save fingerprints
      await reconcileBooksInTransaction(
        adapter,
        'primary',
        [],
        '2026-09-10T00:00:00.000Z',
        true,
        '2026-09-10T00:00:00.000Z',
        {
          seriesFingerprints: batch1Fingerprints,
        },
      );
      expect(
        db
          .prepare(
            "SELECT series_id FROM series_fingerprints WHERE server_id='primary' ORDER BY series_id",
          )
          .all(),
      ).toEqual([{ series_id: 9 }, { series_id: 42 }]);

      // Failure injection: crashing right before fingerprint upsert rolls back Batch 1 atomically
      state.failStatementMatching = 'INSERT INTO series_fingerprints';
      await expect(
        reconcileBooksInTransaction(
          adapter,
          'primary',
          batch1Books,
          '2026-09-10T00:00:00.000Z',
          true,
          '2026-09-10T00:00:00.000Z',
          {
            reconciledSeriesIds: batch1SeriesIds,
            remoteSeriesIds,
            seriesFingerprints: batch1Fingerprints,
          },
        ),
      ).rejects.toThrow('SQLITE_IOERR: INSERT INTO series_fingerprints');

      expect(readBook(state.database!, oldS1Rescanned.id)).toBeDefined();
      expect(readBook(state.database!, incomingS1Rescanned.id)).toBeUndefined();
      expect(readBook(state.database!, oldS1DeletedUnretained.id)).toBeDefined();
      expect(readBook(state.database!, oldRemovedSeriesMovedBook.id)).toBeDefined();
      expect(
        state
          .database!.prepare(
            "SELECT series_id FROM series_fingerprints WHERE server_id='primary' ORDER BY series_id",
          )
          .all(),
      ).toEqual([{ series_id: 9 }, { series_id: 42 }]);

      // Commit Batch 1 (Series 1..8) and verify missing-chapter sweeps execute BEFORE fingerprint upserts
      const executedStatements: string[] = [];
      const recordingAdapter = {
        ...adapter,
        executeSet(tasks: capSQLiteSet[], transaction?: boolean) {
          for (const task of tasks) {
            executedStatements.push(task.statement ?? '');
          }
          return adapter.executeSet(tasks, transaction);
        },
      };

      const batch1Remap = await reconcileBooksInTransaction(
        recordingAdapter,
        'primary',
        batch1Books,
        '2026-09-10T00:00:00.000Z',
        true,
        '2026-09-10T00:00:00.000Z',
        {
          reconciledSeriesIds: batch1SeriesIds,
          remoteSeriesIds,
          seriesFingerprints: batch1Fingerprints,
        },
      );

      expect(batch1Remap).toEqual(
        new Map([
          [oldS1Rescanned.id, incomingS1Rescanned.id],
          [oldRemovedSeriesMovedBook.id, incomingMovedIntoS3.id],
        ]),
      );

      let lastDeleteUnretainedIndex = -1;
      executedStatements.forEach((sql, idx) => {
        if (sql.includes('DELETE FROM books WHERE server_id=? AND remote_available=0')) {
          lastDeleteUnretainedIndex = idx;
        }
      });
      const firstFingerprintInsertIndex = executedStatements.findIndex((sql) =>
        sql.includes('INSERT INTO series_fingerprints'),
      );
      expect(lastDeleteUnretainedIndex).toBeGreaterThan(-1);
      expect(firstFingerprintInsertIndex).toBeGreaterThan(lastDeleteUnretainedIndex);

      // Interrupted after Batch 1: Series 1 & moved Series 42->3 data transferred, deleted S1 chapters swept, Series 9 untouched
      expect(readBook(state.database!, oldS1Rescanned.id)).toBeUndefined();
      expect(readBook(state.database!, incomingS1Rescanned.id)).toMatchObject({
        remote_available: 1,
        download_path: 'epubs/hyperion.epub',
        download_status: 'available',
        pages: 500,
        pages_read: 125,
      });
      expect(readBook(state.database!, oldS1DeletedDownloaded.id)).toMatchObject({
        remote_available: 0,
      });
      expect(readBook(state.database!, oldS1DeletedUnretained.id)).toBeUndefined();
      expect(
        state
          .database!.prepare('SELECT key FROM preferences WHERE key LIKE ?')
          .all(`%${oldS1DeletedUnretained.id}`),
      ).toEqual([]);

      expect(readBook(state.database!, oldRemovedSeriesMovedBook.id)).toBeUndefined();
      expect(readBook(state.database!, incomingMovedIntoS3.id)).toMatchObject({
        series_id: 3,
        remote_available: 1,
        download_path: 'epubs/endymion.epub',
        download_status: 'available',
        pages: 420,
        pages_read: 210,
      });
      // Unfetched Series 9 local book and prior fingerprint remain untouched across the Batch 1 interruption
      expect(readBook(state.database!, oldSeries9Book.id)).toMatchObject({
        remote_available: 1,
        pages_read: 31,
      });

      expect(state.database!.prepare('SELECT book_id FROM bookmarks ORDER BY id').all()).toEqual([
        { book_id: incomingS1Rescanned.id },
      ]);
      expect(state.database!.prepare('SELECT book_id FROM annotations ORDER BY id').all()).toEqual([
        { book_id: incomingS1Rescanned.id },
      ]);
      expect(
        state.database!.prepare('SELECT book_id FROM reading_history ORDER BY id').all(),
      ).toEqual([{ book_id: incomingS1Rescanned.id }]);
      expect(
        state
          .database!.prepare('SELECT value FROM preferences WHERE key=?')
          .get(`readerReturnStack:${incomingS1Rescanned.id}`),
      ).toEqual({ value: '["epubcfi(/6/2!/4/2)"]' });
      expect(
        state
          .database!.prepare('SELECT value FROM preferences WHERE key=?')
          .get(`readerBookmarks:${incomingMovedIntoS3.id}`),
      ).toEqual({ value: '[{"id":"bm-42"}]' });

      // Simulate force-stop / cold app restart on WAL SQLite after interrupted Batch 1
      await adapter.close();
      expect(state.database).toBeNull();
      await adapter.open();
      await adapter.execute('PRAGMA journal_mode = WAL;', false);
      await adapter.execute('PRAGMA foreign_keys = ON;', false);
      expect((await adapter.getVersion()).version).toBe(V21_MIGRATION_VERSION);

      const reopenedDb = state.database!;
      const savedFingerprintRows = reopenedDb
        .prepare("SELECT * FROM series_fingerprints WHERE server_id='primary'")
        .all() as Array<Record<string, unknown>>;
      const fingerprints = new Map<number, SeriesFingerprint>();
      for (const row of savedFingerprintRows) {
        const coverToken = row.cover_token ? String(row.cover_token) : '';
        fingerprints.set(Number(row.series_id), {
          seriesId: Number(row.series_id),
          libraryId: Number(row.library_id),
          name: row.name == null ? null : String(row.name),
          format: Number(row.format),
          pages: Number(row.pages),
          pagesRead: row.pages_read == null ? null : Number(row.pages_read),
          created: String(row.created),
          latestReadDate: String(row.latest_read_date),
          lastChapterAddedUtc: String(row.last_chapter_added_utc),
          ...(coverToken ? { coverToken } : {}),
        });
      }
      const activeSeriesRows = reopenedDb
        .prepare(
          "SELECT DISTINCT series_id FROM books WHERE server_id='primary' AND remote_available=1",
        )
        .all() as Array<{ series_id: number }>;
      const syncStateAfterRestart: SeriesSyncState = {
        fingerprints,
        seriesIdsWithBooks: new Set(activeSeriesRows.map((row) => Number(row.series_id))),
      };

      // Retrying without further Kavita changes skips reconciled Batch 1 series (1..8) and fetches only Series 9
      const retryPartition = partitionSeriesDelta(remoteSeries, syncStateAfterRestart);
      expect(retryPartition.unchangedSeriesIds).toEqual(batch1SeriesIds);
      expect(retryPartition.seriesToFetch.map((item) => item.id)).toEqual([9]);

      // Now simulate another Kavita edit to Series 1 & Series 3 after the restart before completing the refresh
      const editedSeries1Summary = makeRemoteSeries(1, 520, '2026-09-11T00:00:00.000Z');
      const editedSeries3Summary = makeRemoteSeries(3, 720, '2026-09-11T00:00:00.000Z');
      const editedS1Book: BookRecord = {
        ...incomingS1Rescanned,
        id: 'primary:1:12:f102',
        chapterId: 12,
        fileId: 102,
        pages: 520,
        fileSize: 235_000,
        remoteFileSize: 235_000,
      };
      const editedS3MovedBook: BookRecord = {
        ...incomingMovedIntoS3,
        id: 'primary:3:321:f320',
        chapterId: 321,
        fileId: 320,
      };
      const postRestartEditRemap = await reconcileBooksInTransaction(
        adapter,
        'primary',
        [editedS1Book, oldSeries2To8Books[1]!, editedS3MovedBook],
        '2026-09-11T00:00:00.000Z',
        true,
        '2026-09-11T00:00:00.000Z',
        {
          reconciledSeriesIds: new Set([1, 3]),
          remoteSeriesIds,
          seriesFingerprints: [
            toSeriesFingerprint(editedSeries1Summary),
            toSeriesFingerprint(editedSeries3Summary),
          ],
        },
      );
      expect(postRestartEditRemap).toEqual(
        new Map([
          [incomingS1Rescanned.id, editedS1Book.id],
          [incomingMovedIntoS3.id, editedS3MovedBook.id],
        ]),
      );

      // No duplicate rows exist in Series 1 or Series 3, and queued uploads stay joined to remote_available = 1 books
      expect(
        reopenedDb
          .prepare(
            "SELECT id FROM books WHERE server_id='primary' AND series_id IN (1, 3) AND remote_available=1 ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: editedS1Book.id },
        { id: oldSeries2To8Books[1]!.id },
        { id: editedS3MovedBook.id },
      ]);
      const activeQueuedUploads = reopenedDb
        .prepare(
          `SELECT sync_queue.book_id, sync_queue.payload_json
           FROM sync_queue
           INNER JOIN books ON books.id = sync_queue.book_id
           WHERE books.server_id='primary' AND books.remote_available=1
           ORDER BY sync_queue.book_id`,
        )
        .all() as Array<{ book_id: string; payload_json: string }>;
      expect(activeQueuedUploads.map((row) => row.book_id)).toEqual([
        editedS1Book.id,
        editedS3MovedBook.id,
      ]);
      expect(JSON.parse(activeQueuedUploads[0]!.payload_json)).toMatchObject({
        seriesId: 1,
        chapterId: 12,
      });
      expect(JSON.parse(activeQueuedUploads[1]!.payload_json)).toMatchObject({
        seriesId: 3,
        chapterId: 321,
      });

      // Complete the remaining Series 9 refresh & final sweep without preSweepBookIds
      const refreshedSeries9Book: BookRecord = {
        ...oldSeries9Book,
        pages: 350,
      };
      await reconcileBooksInTransaction(
        adapter,
        'primary',
        [refreshedSeries9Book],
        '2026-09-11T00:01:00.000Z',
        false,
        '2026-09-11T00:01:00.000Z',
        {
          retainedSeriesIds: batch1SeriesIds,
          retainedBookIds: new Set([refreshedSeries9Book.id]),
          seriesFingerprints: [toSeriesFingerprint(remoteSeries[8]!)],
          keptFingerprintSeriesIds: remoteSeriesIds,
        },
      );

      // Remaining removed Series 42 unretained book & stale fingerprint are pruned cleanly
      expect(readBook(reopenedDb, oldRemovedSeriesDeletedBook.id)).toBeUndefined();
      expect(
        reopenedDb
          .prepare(
            "SELECT series_id FROM series_fingerprints WHERE server_id='primary' ORDER BY series_id",
          )
          .all(),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((series_id) => ({ series_id })));
      expect(reopenedDb.prepare('PRAGMA user_version').get()).toEqual({
        user_version: V21_MIGRATION_VERSION,
      });
      expect(reopenedDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      await adapter.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('adds a server-scoped title index for ordered library reads', async () => {
    const { db, adapter } = await setupDatabase();

    expect((await adapter.getVersion()).version).toBe(V21_MIGRATION_VERSION);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');
    expect(indexes.map((index) => index.name)).toContain(BOOKS_SERVER_FILE_INDEX_NAME);
    expect(indexes.map((index) => index.name)).toContain(BOOKS_SERIES_SERVER_INDEX_NAME);

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });

  it('scopes progressive batch books, reading_state, and sync_queue reads to indexed keys with identical SQLite state across cross-series file_id and legacyChapterBookId rekeys', async () => {
    async function seedEquivalenceDatabase() {
      const opened = await createMemorySqliteDatabase({
        id: 'primary',
        displayName: 'Primary server',
        baseUrl: 'https://primary.example.com',
        credentialRef: 'primary-credential',
        kavitaVersion: null,
        lastConnectedAt: baseBook.createdAt,
      });
      const { db } = opened;
      db.prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
         VALUES ('secondary', 'Secondary server', 'https://secondary.example.com', 'secondary-credential', NULL, ?)`,
      ).run(baseBook.createdAt);

      const insertBook = db.prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           description_html, format, metadata_refreshed_at, download_path, download_status,
           file_size, pages, pages_read, created_at, last_read_at, remote_available,
           remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, has_cover_image,
           file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, '<p>Desc</p>', 'epub', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1)`,
      );
      const insertReading = db.prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
         VALUES (?, 'epubcfi(/6/4)', '/p[1]', 0.4, '2026-09-08T12:00:00.000Z', 1, 2)`,
      );
      const insertQueue = db.prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, created_at, updated_at, revision)
         VALUES (?, ?, '2026-09-08T12:00:00.000Z', '2026-09-08T12:00:00.000Z', 2)`,
      );
      const insertPref = db.prepare(
        'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
      );

      const initialTs = '2026-09-08T12:00:00.000Z';
      db.exec('BEGIN');
      for (let idx = 0; idx < 600; idx += 1) {
        const seriesId = 100 + Math.floor(idx / 2);
        const chapterId = 1_000 + idx;
        const bookId = `primary:${seriesId}:${chapterId}`;
        insertBook.run(
          bookId,
          'primary',
          seriesId,
          seriesId * 10,
          chapterId,
          `Background Book ${idx}`,
          'Background Author',
          `Background Series ${seriesId}`,
          initialTs,
          idx % 10 === 0 ? `books/bg-${idx}.epub` : null,
          idx % 10 === 0 ? 'available' : 'none',
          idx % 10 === 0 ? 150_000 : null,
          240,
          idx % 5 === 0 ? 96 : 0,
          baseBook.createdAt,
          idx % 5 === 0 ? initialTs : null,
          150_000,
          idx % 10 === 0 ? 150_000 : null,
          idx % 10 === 0 ? 240 : null,
          `isbn:97800001${String(idx).padStart(5, '0')}`,
          1,
          20_000 + idx,
          `bg-${idx}.epub`,
        );
        if (idx % 5 === 0) {
          insertReading.run(bookId);
          insertQueue.run(
            bookId,
            JSON.stringify({
              libraryId: 1,
              seriesId,
              volumeId: seriesId * 10,
              chapterId,
              pageNum: 96,
              pageCount: 240,
            }),
          );
        }
      }

      // Secondary server row to verify server_id isolation
      insertBook.run(
        'secondary:10:100',
        'secondary',
        10,
        100,
        100,
        'Secondary Book',
        'Other Author',
        'Other Series',
        initialTs,
        null,
        'none',
        null,
        180,
        72,
        baseBook.createdAt,
        initialTs,
        120_000,
        null,
        null,
        null,
        1,
        5_001,
        'secondary.epub',
      );
      insertReading.run('secondary:10:100');
      insertQueue.run(
        'secondary:10:100',
        '{"libraryId":1,"seriesId":10,"volumeId":100,"chapterId":100,"pageNum":72,"pageCount":180}',
      );

      // 1. Cross-series file_id move source (series 10 -> series 25, fileId 5001)
      insertBook.run(
        'primary:10:100',
        'primary',
        10,
        100,
        100,
        'Moved Across Series',
        'Ursula K. Le Guin',
        'Old Shelf Series',
        initialTs,
        'books/moved-5001.epub',
        'available',
        310_000,
        200,
        80,
        baseBook.createdAt,
        initialTs,
        310_000,
        310_000,
        200,
        'isbn:9780000905001',
        1,
        5_001,
        'moved-5001.epub',
      );
      insertReading.run('primary:10:100');
      insertQueue.run(
        'primary:10:100',
        '{"libraryId":1,"seriesId":10,"volumeId":100,"chapterId":100,"pageNum":80,"pageCount":200}',
      );
      insertPref.run('readerBookmarks:primary:10:100', '[{"id":"bm-move"}]', initialTs);
      db.prepare(
        `INSERT INTO annotations (id, book_id, excerpt, created_at, updated_at)
         VALUES ('ann-move', 'primary:10:100', 'Passage', ?, ?)`,
      ).run(initialTs, initialTs);
      db.prepare(
        `INSERT INTO bookmarks (id, book_id, label, saved_at, updated_at)
         VALUES ('bm-move-row', 'primary:10:100', 'Ch 4', ?, ?)`,
      ).run(initialTs, initialTs);
      db.prepare(
        `INSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at)
         VALUES ('primary:10:100', 'hist-move', 'epubcfi(/6/4)', 'ch4.xhtml', 0.4, 'Ch 4', ?)`,
      ).run(initialTs);

      // 2. Legacy null-file_id chapter upgraded via legacyChapterBookId to multi-file EPUB
      insertBook.run(
        'primary:11:110',
        'primary',
        11,
        110,
        110,
        'Legacy Chapter',
        'Octavia E. Butler',
        'Patternist',
        initialTs,
        'books/legacy-110.epub',
        'available',
        280_000,
        150,
        60,
        baseBook.createdAt,
        initialTs,
        280_000,
        280_000,
        150,
        null,
        0,
        null,
        null,
      );
      insertReading.run('primary:11:110');
      insertQueue.run(
        'primary:11:110',
        '{"libraryId":1,"seriesId":11,"volumeId":110,"chapterId":110,"pageNum":60,"pageCount":150}',
      );
      insertPref.run('readerAnnotations:primary:11:110', '[{"id":"ann-legacy"}]', initialTs);

      // 3. In-place page-count change book
      insertBook.run(
        'primary:12:120',
        'primary',
        12,
        120,
        120,
        'In-Place Updated',
        'Gene Wolfe',
        'New Sun',
        initialTs,
        null,
        'none',
        null,
        200,
        80,
        baseBook.createdAt,
        initialTs,
        220_000,
        null,
        null,
        null,
        1,
        5_004,
        'in-place.epub',
      );
      insertReading.run('primary:12:120');
      insertQueue.run(
        'primary:12:120',
        '{"libraryId":1,"seriesId":12,"volumeId":120,"chapterId":120,"pageNum":80,"pageCount":200}',
      );
      db.exec('COMMIT');

      return opened;
    }

    const scoped = await seedEquivalenceDatabase();
    activeDb = scoped.db;
    const reference = await seedEquivalenceDatabase();
    try {
      const legacyServerWideAdapter: Parameters<typeof reconcileBooksInTransaction>[0] = {
        ...reference.adapter,
        query(statement, values) {
          if (
            statement.includes('FROM books WHERE server_id=? AND') ||
            statement.includes('\nUNION\n')
          ) {
            return reference.adapter.query(
              `SELECT id, library_id, series_id, volume_id, chapter_id, file_id, multi_file_chapter, sync_progress,
                title, author, series, pages, pages_read, created_at, last_read_at,
                download_path, download_status, file_size, remote_file_size,
                downloaded_bytes, downloaded_pages, chapter_key, remote_available, has_cover_image
              FROM books WHERE server_id=?`,
              ['primary'],
            );
          }
          if (statement.includes('FROM reading_state WHERE book_id IN (')) {
            return reference.adapter.query(
              `SELECT book_id, local_updated_at, local_synced_at, pending_sync, percentage
              FROM reading_state WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
              ['primary'],
            );
          }
          if (statement.includes('FROM sync_queue WHERE book_id IN (')) {
            return reference.adapter.query(
              `SELECT book_id, payload_json
              FROM sync_queue WHERE book_id IN (SELECT id FROM books WHERE server_id=?)`,
              ['primary'],
            );
          }
          return reference.adapter.query(statement, values);
        },
      };

      let scopedDataRowsRead = 0;
      const queryPlanDetails: string[] = [];
      const instrumentedScopedAdapter: Parameters<typeof reconcileBooksInTransaction>[0] = {
        ...scoped.adapter,
        async query(statement, values = []) {
          const result = await scoped.adapter.query(statement, values);
          if (
            statement.includes('FROM books ') ||
            statement.includes('FROM reading_state ') ||
            statement.includes('FROM sync_queue ')
          ) {
            scopedDataRowsRead += result.values.length;
            const planRows = scoped.db
              .prepare(`EXPLAIN QUERY PLAN ${statement}`)
              .all(...(values as SQLInputValue[])) as Array<{ detail: string }>;
            for (const row of planRows) {
              queryPlanDetails.push(row.detail);
            }
          }
          return result;
        },
      };

      const batchOneBooks: BookRecord[] = [
        {
          ...baseBook,
          id: 'primary:25:250',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 25,
          volumeId: 250,
          chapterId: 250,
          fileId: 5_001,
          fileName: 'moved-5001.epub',
          title: 'Moved Across Series',
          author: 'Ursula K. Le Guin',
          series: 'New Shelf Series',
          pages: 250,
          pagesRead: 0,
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 320_000,
          remoteFileSize: 320_000,
          chapterKey: 'isbn:9780000905001',
        },
        {
          ...baseBook,
          id: 'primary:11:110:5002',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 11,
          volumeId: 110,
          chapterId: 110,
          fileId: 5_002,
          fileName: 'legacy-part1.epub',
          title: 'Legacy Chapter',
          author: 'Octavia E. Butler',
          series: 'Patternist',
          pages: 180,
          pagesRead: 0,
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 280_000,
          remoteFileSize: 280_000,
          chapterEpubIndex: 0,
          multiFileChapter: true,
          syncProgress: true,
        },
        {
          ...baseBook,
          id: 'primary:11:110:5003',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 11,
          volumeId: 110,
          chapterId: 110,
          fileId: 5_003,
          fileName: 'legacy-part2.epub',
          title: 'Legacy Chapter (Part 2)',
          author: 'Octavia E. Butler',
          series: 'Patternist',
          pages: 120,
          pagesRead: 0,
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 190_000,
          remoteFileSize: 190_000,
          chapterEpubIndex: 1,
          multiFileChapter: true,
          syncProgress: false,
        },
        {
          ...baseBook,
          id: 'primary:12:120',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 12,
          volumeId: 120,
          chapterId: 120,
          fileId: 5_004,
          fileName: 'in-place.epub',
          title: 'In-Place Updated',
          author: 'Gene Wolfe',
          series: 'New Sun',
          pages: 250,
          pagesRead: 100,
          lastReadAt: '2026-09-09T00:00:00.000Z',
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 230_000,
          remoteFileSize: 230_000,
          hasCoverImage: true,
        },
      ];
      delete batchOneBooks[0]!.hasCoverImage;
      delete batchOneBooks[1]!.hasCoverImage;
      delete batchOneBooks[2]!.hasCoverImage;

      const batchTwoBooks: BookRecord[] = [
        {
          ...baseBook,
          id: 'primary:13:130',
          serverId: 'primary',
          libraryId: 1,
          seriesId: 13,
          volumeId: 130,
          chapterId: 130,
          title: 'Brand New Chapter Without FileId',
          author: 'Lois McMaster Bujold',
          series: 'Vorkosigan',
          pages: 310,
          pagesRead: 0,
          lastReadAt: null,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: null,
        },
      ];

      const fp25: SeriesFingerprint = {
        seriesId: 25,
        libraryId: 1,
        name: 'New Shelf Series',
        format: 3,
        pages: 250,
        pagesRead: 100,
        created: '2026-01-01T00:00:00.000Z',
        latestReadDate: '2026-09-09T00:00:00.000Z',
        lastChapterAddedUtc: '2026-09-09T00:00:00.000Z',
      };

      const snapshotStartedAt = '2026-09-10T00:00:00.000Z';
      const refreshedAt = '2026-09-10T00:00:05.000Z';

      const [scopedRemap1, referenceRemap1] = await Promise.all([
        reconcileBooksInTransaction(
          instrumentedScopedAdapter,
          'primary',
          batchOneBooks,
          refreshedAt,
          true,
          snapshotStartedAt,
          { seriesFingerprints: [fp25] },
        ),
        reconcileBooksInTransaction(
          legacyServerWideAdapter,
          'primary',
          batchOneBooks,
          refreshedAt,
          true,
          snapshotStartedAt,
          { seriesFingerprints: [fp25] },
        ),
      ]);
      expect(scopedRemap1).toEqual(referenceRemap1);
      expect(scopedRemap1).toEqual(
        new Map([
          ['primary:10:100', 'primary:25:250'],
          ['primary:11:110', 'primary:11:110:5002'],
        ]),
      );

      // Brand-new non-fileId book batch + empty fingerprint-only batch
      await Promise.all([
        reconcileBooksInTransaction(
          instrumentedScopedAdapter,
          'primary',
          batchTwoBooks,
          refreshedAt,
          true,
          snapshotStartedAt,
        ),
        reconcileBooksInTransaction(
          legacyServerWideAdapter,
          'primary',
          batchTwoBooks,
          refreshedAt,
          true,
          snapshotStartedAt,
        ),
      ]);
      const rowsBeforeEmptyBatch = scopedDataRowsRead;
      await Promise.all([
        reconcileBooksInTransaction(
          instrumentedScopedAdapter,
          'primary',
          [],
          refreshedAt,
          true,
          snapshotStartedAt,
          { seriesFingerprints: [{ ...fp25, seriesId: 13, name: 'Vorkosigan' }] },
        ),
        reconcileBooksInTransaction(
          legacyServerWideAdapter,
          'primary',
          [],
          refreshedAt,
          true,
          snapshotStartedAt,
          { seriesFingerprints: [{ ...fp25, seriesId: 13, name: 'Vorkosigan' }] },
        ),
      ]);
      expect(scopedDataRowsRead).toBe(rowsBeforeEmptyBatch);

      // Scoped queries use indexes and read only matched rows rather than the 600+ background catalog
      expect(scopedDataRowsRead).toBeLessThan(20);
      expect(
        queryPlanDetails.some((detail) => detail.includes(BOOKS_SERIES_SERVER_INDEX_NAME)),
      ).toBe(true);
      expect(queryPlanDetails.some((detail) => detail.includes(BOOKS_SERVER_FILE_INDEX_NAME))).toBe(
        true,
      );
      expect(queryPlanDetails.some((detail) => detail.includes('sqlite_autoindex_books_1'))).toBe(
        true,
      );
      expect(
        queryPlanDetails.some((detail) => detail.includes('sqlite_autoindex_reading_state_1')),
      ).toBe(true);
      expect(
        queryPlanDetails.some((detail) => detail.includes('sqlite_autoindex_sync_queue_1')),
      ).toBe(true);
      expect(
        queryPlanDetails.some((detail) => /\bSCAN (books|reading_state|sync_queue)\b/.test(detail)),
      ).toBe(false);

      const snapshotAllTables = (target: DatabaseSync) => ({
        books: target.prepare('SELECT * FROM books ORDER BY id').all(),
        readingState: target.prepare('SELECT * FROM reading_state ORDER BY book_id').all(),
        syncQueue: target.prepare('SELECT * FROM sync_queue ORDER BY book_id').all(),
        preferences: target.prepare('SELECT * FROM preferences ORDER BY key').all(),
        annotations: target.prepare('SELECT * FROM annotations ORDER BY id').all(),
        bookmarks: target.prepare('SELECT * FROM bookmarks ORDER BY id').all(),
        readingHistory: target.prepare('SELECT * FROM reading_history ORDER BY book_id, id').all(),
        seriesFingerprints: target
          .prepare('SELECT * FROM series_fingerprints ORDER BY server_id, series_id')
          .all(),
      });

      expect(snapshotAllTables(scoped.db)).toEqual(snapshotAllTables(reference.db));
      expect(readBook(scoped.db, 'primary:25:250')).toMatchObject({
        has_cover_image: null,
        download_path: 'books/moved-5001.epub',
        pages_read: 100,
      });

      // Follow up with a complete delta sweep (preserveMissing: false) and confirm state stays identical
      const retainedSeries = new Set<number>(
        Array.from({ length: 300 }, (_, index) => 100 + index),
      );
      const allFetched = [...batchOneBooks, ...batchTwoBooks];
      const sweepOptions = {
        retainedSeriesIds: retainedSeries,
        retainedBookIds: new Set(allFetched.map((book) => book.id)),
        keptFingerprintSeriesIds: new Set([13, 25]),
      };
      await Promise.all([
        reconcileBooksInTransaction(
          scoped.adapter,
          'primary',
          allFetched,
          '2026-09-10T00:00:10.000Z',
          false,
          snapshotStartedAt,
          sweepOptions,
        ),
        reconcileBooksInTransaction(
          reference.adapter,
          'primary',
          allFetched,
          '2026-09-10T00:00:10.000Z',
          false,
          snapshotStartedAt,
          sweepOptions,
        ),
      ]);

      expect(snapshotAllTables(scoped.db)).toEqual(snapshotAllTables(reference.db));
      expect(scoped.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      reference.db.close();
    }
  });

  it('chunks partial-batch books, reading_state, and sync_queue IN clauses within 500 parameters for snapshots over 500 books', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const initialTs = '2026-09-08T00:00:00.000Z';
    const insertBook = db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         format, metadata_refreshed_at, download_status, pages, pages_read, created_at,
         last_read_at, remote_available, file_id, file_name)
       VALUES (?, 'primary', 1, ?, ?, ?, ?, 'Author', ?, 'epub', ?, 'none', 200, 50, ?, ?, 1, ?, ?)`,
    );
    const insertReading = db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
       VALUES (?, 'epubcfi(/6/2)', '/p[1]', 0.25, ?, 1, 1)`,
    );
    const insertQueue = db.prepare(
      `INSERT INTO sync_queue
        (book_id, payload_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, 1)`,
    );

    const totalBooks = 620;
    db.exec('BEGIN');
    for (let idx = 0; idx < totalBooks; idx += 1) {
      const seriesId = idx + 1;
      const chapterId = 1_000 + idx;
      const bookId = `primary:${seriesId}:${chapterId}`;
      const fileId = idx < 560 ? 30_000 + idx : null;
      insertBook.run(
        bookId,
        seriesId,
        seriesId * 10,
        chapterId,
        `Book ${idx}`,
        `Series ${seriesId}`,
        initialTs,
        baseBook.createdAt,
        initialTs,
        fileId,
        fileId == null ? null : `book-${idx}.epub`,
      );
      if (idx < 540) {
        insertReading.run(bookId, initialTs);
        insertQueue.run(
          bookId,
          JSON.stringify({
            libraryId: 1,
            seriesId,
            volumeId: seriesId * 10,
            chapterId,
            pageNum: 50,
            pageCount: 200,
          }),
          initialTs,
          initialTs,
        );
      }
    }
    db.exec('COMMIT');

    const incomingBatch: BookRecord[] = Array.from({ length: totalBooks }, (_, idx) => {
      const seriesId = idx === 0 ? 9_999 : idx + 1;
      const chapterId = 1_000 + idx;
      const isLegacyUpgrade = idx >= 560;
      const fileId = 30_000 + idx;
      const id = isLegacyUpgrade
        ? `primary:${seriesId}:${chapterId}:${fileId}`
        : `primary:${seriesId}:${chapterId}`;
      return {
        ...baseBook,
        id,
        serverId: 'primary',
        libraryId: 1,
        seriesId,
        volumeId: seriesId * 10,
        chapterId,
        fileId,
        fileName: `book-${idx}.epub`,
        title: `Book ${idx} Refreshed`,
        series: `Series ${seriesId}`,
        pages: 240,
        pagesRead: 60,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
        ...(isLegacyUpgrade ? { multiFileChapter: true, chapterEpubIndex: 0 } : {}),
      };
    });

    const queryParamCounts: number[] = [];
    const unionQueryCount = { count: 0 };
    const checkingAdapter: Parameters<typeof reconcileBooksInTransaction>[0] = {
      async query(statement, values = []) {
        queryParamCounts.push(values.length);
        expect(values.length).toBeLessThanOrEqual(500);
        if (
          statement.includes('\nUNION\n') ||
          statement.includes('FROM books WHERE server_id=? AND')
        ) {
          unionQueryCount.count += 1;
        }
        return adapter.query(statement, values);
      },
      executeSet(tasks) {
        expect(Math.max(...tasks.map((task) => task.values?.length ?? 0))).toBeLessThan(999);
        return adapter.executeSet(tasks);
      },
    };

    const remapped = await reconcileBooksInTransaction(
      checkingAdapter,
      'primary',
      incomingBatch,
      '2026-09-10T00:00:00.000Z',
      true,
      '2026-09-10T00:00:00.000Z',
    );

    // 1 cross-series file_id move (idx 0) + 60 legacyChapterBookId upgrades (idx 560..619)
    expect(remapped.size).toBe(61);
    expect(remapped.get('primary:1:1000')).toBe('primary:9999:1000');
    expect(remapped.get('primary:561:1560')).toBe('primary:561:1560:30560');
    expect(unionQueryCount.count).toBeGreaterThan(1);
    expect(Math.max(...queryParamCounts)).toBeLessThanOrEqual(500);
    expect(db.prepare('SELECT COUNT(*) AS count FROM books').get()).toEqual({ count: totalBooks });

    const movedQueue = db
      .prepare('SELECT payload_json FROM sync_queue WHERE book_id=?')
      .get('primary:9999:1000') as { payload_json: string } | undefined;
    expect(movedQueue).toBeDefined();
    expect(JSON.parse(movedQueue!.payload_json)).toMatchObject({
      seriesId: 9_999,
      pageNum: 60,
      pageCount: 240,
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('keeps row reads and latency bounded across 25 progressive 8-series batches from 500 to 10,000 books', async () => {
    const datasetSizes = [500, 5_000, 10_000] as const;
    const batchCount = 25;
    const seriesPerBatch = 8;
    const booksPerSeries = 2;
    const metrics: Array<{
      bookCount: number;
      rowsRead: number;
      unscopedEquivalentRows: number;
      elapsedMs: number;
    }> = [];

    for (const bookCount of datasetSizes) {
      const { db, adapter } = await createMemorySqliteDatabase({
        id: 'primary',
        displayName: 'Primary server',
        baseUrl: 'https://primary.example.com',
        credentialRef: 'primary-credential',
        kavitaVersion: null,
        lastConnectedAt: baseBook.createdAt,
      });
      try {
        const initialTs = '2026-09-01T00:00:00.000Z';
        const insertBook = db.prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             format, metadata_refreshed_at, download_status, pages, pages_read, created_at,
             last_read_at, remote_available, file_id, file_name)
           VALUES (?, 'primary', 1, ?, ?, ?, ?, ?, ?, 'epub', ?, 'none', 200, ?, ?, ?, 1, ?, ?)`,
        );
        const insertReading = db.prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
           VALUES (?, 'epubcfi(/6/4)', '/p[1]', 0.25, ?, 1, 1)`,
        );
        const insertQueue = db.prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, created_at, updated_at, revision)
           VALUES (?, ?, ?, ?, 1)`,
        );

        let readingAndQueueCount = 0;
        db.exec('BEGIN');
        for (let idx = 0; idx < bookCount; idx += 1) {
          const seriesId = Math.floor(idx / booksPerSeries) + 1;
          const chapterId = idx + 1;
          const bookId = `primary:${seriesId}:${chapterId}`;
          const hasState = idx % 5 === 0;
          insertBook.run(
            bookId,
            seriesId,
            seriesId * 10,
            chapterId,
            `Book ${idx}`,
            `Author ${seriesId % 50}`,
            `Series ${seriesId}`,
            initialTs,
            hasState ? 50 : 0,
            baseBook.createdAt,
            hasState ? initialTs : null,
            10_000 + idx,
            `book-${idx}.epub`,
          );
          if (hasState) {
            readingAndQueueCount += 2;
            insertReading.run(bookId, initialTs);
            insertQueue.run(
              bookId,
              JSON.stringify({
                libraryId: 1,
                seriesId,
                volumeId: seriesId * 10,
                chapterId,
                pageNum: 50,
                pageCount: 200,
              }),
              initialTs,
              initialTs,
            );
          }
        }
        db.exec('COMMIT');

        let rowsRead = 0;
        const countingAdapter: Parameters<typeof reconcileBooksInTransaction>[0] = {
          ...adapter,
          async query(statement, values = []) {
            expect(values.length).toBeLessThanOrEqual(500);
            const res = await adapter.query(statement, values);
            rowsRead += res.values.length;
            return res;
          },
        };

        const started = performance.now();
        for (let batchIdx = 0; batchIdx < batchCount; batchIdx += 1) {
          const firstSeries = batchIdx * seriesPerBatch + 1;
          const batchBooks: BookRecord[] = [];
          const batchFingerprints: SeriesFingerprint[] = [];
          for (let offset = 0; offset < seriesPerBatch; offset += 1) {
            const seriesId = firstSeries + offset;
            batchFingerprints.push({
              seriesId,
              libraryId: 1,
              name: `Series ${seriesId}`,
              format: 3,
              pages: 420,
              pagesRead: 50,
              created: '2026-01-01T00:00:00.000Z',
              latestReadDate: initialTs,
              lastChapterAddedUtc: initialTs,
            });
            for (let b = 0; b < booksPerSeries; b += 1) {
              const idx = (seriesId - 1) * booksPerSeries + b;
              const chapterId = idx + 1;
              batchBooks.push({
                ...baseBook,
                id: `primary:${seriesId}:${chapterId}`,
                serverId: 'primary',
                libraryId: 1,
                seriesId,
                volumeId: seriesId * 10,
                chapterId,
                fileId: 10_000 + idx,
                fileName: `book-${idx}.epub`,
                title: `Book ${idx} Refreshed`,
                author: `Author ${seriesId % 50}`,
                series: `Series ${seriesId}`,
                pages: b === 0 ? 220 : 200,
                pagesRead: idx % 5 === 0 ? 55 : 0,
                lastReadAt: idx % 5 === 0 ? initialTs : null,
                downloadPath: null,
                downloadStatus: 'none',
                fileSize: null,
              });
            }
          }
          await reconcileBooksInTransaction(
            countingAdapter,
            'primary',
            batchBooks,
            '2026-09-10T00:00:00.000Z',
            true,
            '2026-09-10T00:00:00.000Z',
            { seriesFingerprints: batchFingerprints },
          );
        }
        const elapsedMs = performance.now() - started;
        metrics.push({
          bookCount,
          rowsRead,
          unscopedEquivalentRows: batchCount * (bookCount + readingAndQueueCount),
          elapsedMs,
        });
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }
    }

    // All three dataset tiers (500, 5,000, 10,000) read the exact same O(batch) row count (560 rows)
    expect(metrics.map((entry) => entry.rowsRead)).toEqual([560, 560, 560]);
    for (const entry of metrics) {
      expect(entry.rowsRead).toBeLessThan(entry.unscopedEquivalentRows / 25);
      expect(entry.elapsedMs).toBeLessThan(2_500);
    }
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

    expect(migrations.at(-1)?.version).toBe(V21_MIGRATION_VERSION);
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
    for (const column of V12_BOOK_COLUMNS) expect(columns).toContain(column.name);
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

  it('rotates overlapping ISBN shifts (10, 11 -> 11, 12) and swaps (10 <-> 11) in SQLite without ON DELETE CASCADE loss or user_version changes', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const ts = '2026-09-10T00:00:00.000Z';

    const bookA = createTestBook({
      id: 'primary:1:10',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 100,
      chapterId: 10,
      fileId: 500,
      title: 'Hyperion',
      author: 'Dan Simmons',
      series: 'Hyperion Cantos',
      pages: 100,
      pagesRead: 35,
      lastReadAt: ts,
      downloadPath: 'books/primary-1-10.epub',
      downloadStatus: 'available',
      fileSize: 400_000,
      remoteFileSize: 400_000,
      downloadedBytes: 400_000,
      downloadedPages: 100,
      chapterKey: 'isbn:9780553283686',
    });
    const bookB = createTestBook({
      id: 'primary:1:11',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 101,
      chapterId: 11,
      fileId: 501,
      title: 'The Fall of Hyperion',
      author: 'Dan Simmons',
      series: 'Hyperion Cantos',
      pages: 200,
      pagesRead: 140,
      lastReadAt: ts,
      downloadPath: 'books/primary-1-11.epub',
      downloadStatus: 'available',
      fileSize: 520_000,
      remoteFileSize: 520_000,
      downloadedBytes: 520_000,
      downloadedPages: 200,
      chapterKey: 'isbn:9780553288209',
    });

    await reconcileBooksInTransaction(adapter, 'primary', [bookA, bookB], ts);

    const insertReading = db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
    );
    insertReading.run('primary:1:10', 'epubcfi(/6/2!/4/2)', '/body/p[2]', 0.35, ts, 2);
    insertReading.run('primary:1:11', 'epubcfi(/6/8!/4/4)', '/body/p[9]', 0.7, ts, 4);

    const insertQueue = db.prepare(
      `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertQueue.run(
      'primary:1:10',
      JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 100,
        chapterId: 10,
        pageNum: 35,
        bookScrollId: '/body/p[2]',
      }),
      ts,
      ts,
      2,
    );
    insertQueue.run(
      'primary:1:11',
      JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 101,
        chapterId: 11,
        pageNum: 140,
        bookScrollId: '/body/p[9]',
      }),
      ts,
      ts,
      4,
    );

    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    insertPref.run('readerBookmarks:primary:1:10', '[{"id":"bm-hyperion"}]', ts);
    insertPref.run('readerAnnotations:primary:1:10', '[{"id":"ann-hyperion"}]', ts);
    insertPref.run('readerBookmarks:primary:1:11', '[{"id":"bm-fall"}]', ts);
    insertPref.run('readerAnnotations:primary:1:11', '[{"id":"ann-fall"}]', ts);

    // Phase A: Shift chapters 10, 11 -> 11, 12 with newly assigned Kavita fileIds (600, 601).
    const shiftedA: BookRecord = {
      ...bookA,
      id: 'primary:1:11',
      volumeId: 111,
      chapterId: 11,
      fileId: 600,
      downloadPath: null,
      downloadStatus: 'none',
      pagesRead: 0,
      lastReadAt: null,
    };
    const shiftedB: BookRecord = {
      ...bookB,
      id: 'primary:1:12',
      volumeId: 112,
      chapterId: 12,
      fileId: 601,
      downloadPath: null,
      downloadStatus: 'none',
      pagesRead: 0,
      lastReadAt: null,
    };

    const shiftRemaps = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [shiftedA, shiftedB],
      '2026-09-11T00:00:00.000Z',
    );
    expect(shiftRemaps).toEqual(
      new Map([
        ['primary:1:10', 'primary:1:11'],
        ['primary:1:11', 'primary:1:12'],
      ]),
    );
    expect(readBook(db, 'primary:1:10')).toBeUndefined();
    expect(readBook(db, 'primary:1:11')).toMatchObject({
      title: 'Hyperion',
      chapter_id: 11,
      volume_id: 111,
      file_id: 600,
      download_path: 'books/primary-1-10.epub',
      download_status: 'available',
      pages_read: 35,
      remote_available: 1,
    });
    expect(readBook(db, 'primary:1:12')).toMatchObject({
      title: 'The Fall of Hyperion',
      chapter_id: 12,
      volume_id: 112,
      file_id: 601,
      download_path: 'books/primary-1-11.epub',
      download_status: 'available',
      pages_read: 140,
      remote_available: 1,
    });

    // Phase B: Swap chapter IDs 11 <-> 12.
    const swappedBAt11: BookRecord = {
      ...shiftedB,
      id: 'primary:1:11',
      volumeId: 211,
      chapterId: 11,
      fileId: 701,
      pagesRead: 0,
      lastReadAt: null,
    };
    const swappedAAt12: BookRecord = {
      ...shiftedA,
      id: 'primary:1:12',
      volumeId: 212,
      chapterId: 12,
      fileId: 700,
      pagesRead: 0,
      lastReadAt: null,
    };

    const swapRemaps = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [swappedBAt11, swappedAAt12],
      '2026-09-12T00:00:00.000Z',
    );
    expect(swapRemaps).toEqual(
      new Map([
        ['primary:1:11', 'primary:1:12'],
        ['primary:1:12', 'primary:1:11'],
      ]),
    );

    expect(readBook(db, 'primary:1:11')).toMatchObject({
      title: 'The Fall of Hyperion',
      chapter_id: 11,
      volume_id: 211,
      download_path: 'books/primary-1-11.epub',
      download_status: 'available',
      pages_read: 140,
    });
    expect(readBook(db, 'primary:1:12')).toMatchObject({
      title: 'Hyperion',
      chapter_id: 12,
      volume_id: 212,
      download_path: 'books/primary-1-10.epub',
      download_status: 'available',
      pages_read: 35,
    });

    expect(
      db
        .prepare('SELECT cfi, percentage, sync_revision FROM reading_state WHERE book_id=?')
        .get('primary:1:11'),
    ).toEqual({
      cfi: 'epubcfi(/6/8!/4/4)',
      percentage: 0.7,
      sync_revision: 4,
    });
    expect(
      db
        .prepare('SELECT cfi, percentage, sync_revision FROM reading_state WHERE book_id=?')
        .get('primary:1:12'),
    ).toEqual({
      cfi: 'epubcfi(/6/2!/4/2)',
      percentage: 0.35,
      sync_revision: 2,
    });

    const queue11 = db
      .prepare('SELECT payload_json, revision FROM sync_queue WHERE book_id=?')
      .get('primary:1:11') as { payload_json: string; revision: number };
    const queue12 = db
      .prepare('SELECT payload_json, revision FROM sync_queue WHERE book_id=?')
      .get('primary:1:12') as { payload_json: string; revision: number };
    expect(queue11.revision).toBe(4);
    expect(JSON.parse(queue11.payload_json)).toMatchObject({
      chapterId: 11,
      volumeId: 211,
      pageNum: 140,
      bookScrollId: '/body/p[9]',
    });
    expect(queue12.revision).toBe(2);
    expect(JSON.parse(queue12.payload_json)).toMatchObject({
      chapterId: 12,
      volumeId: 212,
      pageNum: 35,
      bookScrollId: '/body/p[2]',
    });

    const prefs = new Map(
      (
        db.prepare('SELECT key, value FROM preferences').all() as Array<{
          key: string;
          value: string;
        }>
      ).map((row) => [row.key, row.value]),
    );
    expect(prefs.get('readerBookmarks:primary:1:11')).toBe('[{"id":"bm-fall"}]');
    expect(prefs.get('readerAnnotations:primary:1:11')).toBe('[{"id":"ann-fall"}]');
    expect(prefs.get('readerBookmarks:primary:1:12')).toBe('[{"id":"bm-hyperion"}]');
    expect(prefs.get('readerAnnotations:primary:1:12')).toBe('[{"id":"ann-hyperion"}]');

    expect((await adapter.getVersion()).version).toBe(V21_MIGRATION_VERSION);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('retains displaced offline SQLite books at remote_available=0 without merging state when Kavita recycles chapter IDs', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
    const ts = '2026-09-10T00:00:00.000Z';

    const offlineWork = createTestBook({
      id: 'primary:1:10',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 100,
      chapterId: 10,
      fileId: 500,
      title: 'Deleted Downloaded Novel',
      author: 'Author Alpha',
      series: 'Shared Series',
      pages: 180,
      pagesRead: 90,
      lastReadAt: ts,
      downloadPath: 'books/primary-1-10.epub',
      downloadStatus: 'available',
      fileSize: 310_000,
      remoteFileSize: 310_000,
      downloadedBytes: 310_000,
      downloadedPages: 180,
      chapterKey: 'number:1',
    });
    const unretainedWork = createTestBook({
      id: 'primary:1:11',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 101,
      chapterId: 11,
      fileId: 501,
      title: 'Deleted Cloud-Only Novel',
      author: 'Author Alpha',
      series: 'Shared Series',
      pages: 120,
      pagesRead: 40,
      lastReadAt: ts,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 200_000,
      remoteFileSize: 200_000,
      chapterKey: 'number:2',
    });

    await reconcileBooksInTransaction(adapter, 'primary', [offlineWork, unretainedWork], ts);
    db.prepare(
      `INSERT INTO reading_state
        (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
       VALUES ('primary:1:10', 'epubcfi(/6/4!/4/2)', '/body/p[5]', 0.5, ?, 1, 1)`,
    ).run(ts);
    db.prepare(
      `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at, revision)
       VALUES ('primary:1:10', ?, ?, ?, 1)`,
    ).run(
      JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 100,
        chapterId: 10,
        pageNum: 90,
        bookScrollId: '/body/p[5]',
      }),
      ts,
      ts,
    );
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      'readerAnnotations:primary:1:10',
      '[{"id":"saved-note"}]',
      ts,
    );

    const usurper10 = createTestBook({
      id: 'primary:1:10',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 200,
      chapterId: 10,
      fileId: 500,
      title: 'Recycled Chapter Novel',
      author: 'Author Beta',
      series: 'Shared Series',
      pages: 260,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 450_000,
      remoteFileSize: 450_000,
      chapterKey: 'number:1',
    });
    const usurper11 = createTestBook({
      id: 'primary:1:11',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 201,
      chapterId: 11,
      fileId: 501,
      title: 'Recycled Cloud Novel',
      author: 'Author Beta',
      series: 'Shared Series',
      pages: 300,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 490_000,
      remoteFileSize: 490_000,
      chapterKey: 'number:2',
    });

    const remaps = await reconcileBooksInTransaction(
      adapter,
      'primary',
      [usurper10, usurper11],
      '2026-09-12T00:00:00.000Z',
    );
    expect(remaps.size).toBe(0);

    const allIds = (
      db.prepare('SELECT id FROM books WHERE server_id=? ORDER BY id ASC').all('primary') as Array<{
        id: string;
      }>
    ).map((row) => row.id);
    expect(allIds).toEqual(['primary:1:10', 'primary:1:10:offline', 'primary:1:11']);

    expect(readBook(db, 'primary:1:10')).toMatchObject({
      title: 'Recycled Chapter Novel',
      author: 'Author Beta',
      remote_available: 1,
      download_path: null,
      download_status: 'none',
      pages_read: 0,
      last_read_at: null,
    });
    expect(readBook(db, 'primary:1:11')).toMatchObject({
      title: 'Recycled Cloud Novel',
      author: 'Author Beta',
      remote_available: 1,
      download_path: null,
      download_status: 'none',
      pages_read: 0,
      last_read_at: null,
    });
    expect(readBook(db, 'primary:1:10:offline')).toMatchObject({
      title: 'Deleted Downloaded Novel',
      author: 'Author Alpha',
      remote_available: 0,
      download_path: 'books/primary-1-10.epub',
      download_status: 'available',
      pages_read: 90,
    });

    expect(
      db.prepare('SELECT * FROM reading_state WHERE book_id=?').get('primary:1:10'),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT cfi, percentage FROM reading_state WHERE book_id=?')
        .get('primary:1:10:offline'),
    ).toEqual({
      cfi: 'epubcfi(/6/4!/4/2)',
      percentage: 0.5,
    });
    expect(
      db
        .prepare('SELECT value FROM preferences WHERE key=?')
        .get('readerAnnotations:primary:1:10:offline'),
    ).toEqual({ value: '[{"id":"saved-note"}]' });
    expect(
      db.prepare('SELECT value FROM preferences WHERE key=?').get('readerAnnotations:primary:1:10'),
    ).toBeUndefined();

    // Active sync query excludes remote_available=0 rows so usurper10 never receives offlineWork's progress.
    const activePending = db
      .prepare(
        `SELECT sync_queue.book_id
         FROM sync_queue CROSS JOIN books ON books.id=sync_queue.book_id
         WHERE books.server_id='primary' AND books.remote_available=1 AND books.sync_progress=1`,
      )
      .all();
    expect(activePending).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('reconciles scopedSeriesIds atomically without disturbing other series or locally retained chapters', async () => {
    const { db, adapter } = await setupPrimaryDatabase();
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
      title: 'Vol 7 (Deleted With Annotation)',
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

    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [ch1407Ghost, ch1408Downloaded, ch1410Noted, ch1409Active, otherSeriesBook],
      '2026-09-10T00:00:00.000Z',
      false,
      null,
      { seriesFingerprints: [fp82, fp99] },
    );

    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?), (?, ?, ?)').run(
      'readerReturnStack:primary:82:1407',
      '[]',
      '2026-09-10T00:00:00Z',
      'readerBookmarks:primary:82:1407',
      '[]',
      '2026-09-10T00:00:00Z',
    );
    db.prepare(
      `INSERT INTO annotations (id, book_id, cfi, excerpt, created_at, updated_at, sync_state)
       VALUES ('ann-1', 'primary:82:1410', 'epubcfi(/6/4)', 'Highlighted passage', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z', 'local')`,
    ).run();

    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [{ ...ch1409Active, title: 'Vol 6 (Revised)' }],
      '2026-09-11T00:00:00.000Z',
      true,
      null,
      {
        reconciledSeriesIds: new Set([82]),
        seriesFingerprints: [{ ...fp82, pages: 30 }],
      },
    );

    expect(readBook(db, 'primary:82:1407')).toBeUndefined();
    expect(readBook(db, 'primary:82:1408')).toMatchObject({
      remote_available: 0,
      download_status: 'available',
    });
    expect(readBook(db, 'primary:82:1410')).toMatchObject({
      remote_available: 0,
    });
    expect(readBook(db, 'primary:82:1409')).toMatchObject({
      title: 'Vol 6 (Revised)',
      remote_available: 1,
    });
    expect(readBook(db, 'primary:99:2001')).toMatchObject({
      title: 'Untouched Series Book',
      remote_available: 1,
    });
    expect(
      db.prepare("SELECT key FROM preferences WHERE key LIKE '%primary:82:1407'").all(),
    ).toEqual([]);
    expect(
      db.prepare('SELECT series_id, pages FROM series_fingerprints ORDER BY series_id').all(),
    ).toEqual([
      { series_id: 82, pages: 30 },
      { series_id: 99, pages: 100 },
    ]);

    // Empty scoped reconciliation removes fingerprint 82 and unretained 1409 while leaving series 99 intact.
    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [],
      '2026-09-12T00:00:00.000Z',
      true,
      null,
      { reconciledSeriesIds: new Set([82]) },
    );
    expect(readBook(db, 'primary:82:1409')).toBeUndefined();
    expect(readBook(db, 'primary:82:1408')).toMatchObject({ remote_available: 0 });
    expect(readBook(db, 'primary:99:2001')).toMatchObject({ remote_available: 1 });
    expect(
      db.prepare('SELECT series_id FROM series_fingerprints ORDER BY series_id').all(),
    ).toEqual([{ series_id: 99 }]);
  });
});

const EXPECTED_FINAL_V16_BOOK_COLUMNS = [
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
  'genres_json',
  'tags_json',
  'taxonomy_synced',
] as const;

const createMigrationAdapter = createSqliteTestAdapter;

function createLegacyMultiFileDatabaseAtVersion(targetVersion: number): DatabaseSync {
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
  if (targetVersion >= 10) {
    db.prepare(
      `UPDATE books
       SET sort_order = 3, min_number = 3, volume_number = 188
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

describe('idempotent v1-to-v16 SQLite schema upgrades and final column set', () => {
  let db: DatabaseSync | undefined;

  afterEach(() => db?.close());

  it.each([7, 8, 9, 10])(
    'upgrades a populated database from version %i to version 16 and asserts the exact final column set',
    async (startVersion) => {
      db = createLegacyMultiFileDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V16_BOOK_COLUMNS]);
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining([
          'books_server_title_idx',
          'books_server_file_idx',
          BOOKS_SERIES_SERVER_INDEX_NAME,
        ]),
      );

      // Re-running migrateDatabase at v16 is a clean idempotent no-op.
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V16_BOOK_COLUMNS]);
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
    'upgrades earlier version %i databases cleanly through version 16 with the exact final column set',
    async (startVersion) => {
      db = createLegacyMultiFileDatabaseAtVersion(startVersion);
      const adapter = createMigrationAdapter(db);

      await migrateDatabase(adapter);

      expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
      expect(listColumnNames(db, 'books')).toEqual([...EXPECTED_FINAL_V16_BOOK_COLUMNS]);
      expect(listColumnNames(db, 'sync_queue')).toContain('revision');
      expect(listColumnNames(db, 'reading_state')).toContain('sync_revision');
      expect(listIndexNames(db, 'books')).toEqual(
        expect.arrayContaining([
          'books_server_title_idx',
          'books_server_file_idx',
          BOOKS_SERIES_SERVER_INDEX_NAME,
        ]),
      );
    },
  );

  it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN when columns already exist in v1..v10', async () => {
    db = createLegacyMultiFileDatabaseAtVersion(1);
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

    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    const finalBookColumns = listColumnNames(db, 'books');
    expect(finalBookColumns).toHaveLength(EXPECTED_FINAL_V16_BOOK_COLUMNS.length);
    expect(new Set(finalBookColumns)).toEqual(new Set(EXPECTED_FINAL_V16_BOOK_COLUMNS));
    expect(finalBookColumns.filter((name) => name === 'remote_file_size')).toHaveLength(1);
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining([
        'books_server_title_idx',
        'books_server_file_idx',
        BOOKS_SERIES_SERVER_INDEX_NAME,
      ]),
    );
  });
});

describe('idempotent v16 schema upgrades, rollback, retry, and restart across earlier versions', () => {
  let db: DatabaseSync | null = null;
  let tempDir: string | null = null;

  afterEach(() => {
    db?.close();
    db = null;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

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
    'genres_json',
    'tags_json',
    'taxonomy_synced',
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
    'conflict_hold',
    'conflict_remote_json',
    'conflict_baseline_page_num',
    'conflict_baseline_xpath',
    'conflict_baseline_updated_at',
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
    'chapter_title',
  ];

  const EXPECTED_READING_HISTORY_COLUMNS = [
    'book_id',
    'id',
    'cfi',
    'href',
    'percentage',
    'label',
    'saved_at',
    'chapter_title',
    'excerpt',
  ];

  const EXPECTED_SERIES_FINGERPRINTS_COLUMNS = [
    'server_id',
    'series_id',
    'library_id',
    'name',
    'format',
    'pages',
    'pages_read',
    'created',
    'latest_read_date',
    'last_chapter_added_utc',
    'cover_token',
    'updated_at',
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

  function assertExactV16Schema(
    target: DatabaseSync,
    options?: { allowOutOfOrderBookColumns?: boolean },
  ): void {
    expect(STUDY_STORAGE_MIGRATION_VERSION).toBe(V11_MIGRATION_VERSION);
    expect(SHELVES_MIGRATION_VERSION).toBe(V12_MIGRATION_VERSION);
    expect(SERIES_FINGERPRINTS_MIGRATION_VERSION).toBe(V16_MIGRATION_VERSION);
    expect(BOOKMARK_METADATA_MIGRATION_VERSION).toBe(V17_MIGRATION_VERSION);
    expect(SYNC_CONFLICT_HOLD_MIGRATION_VERSION).toBe(V18_MIGRATION_VERSION);
    expect(STAGED_READING_NOTES_MIGRATION_VERSION).toBe(V19_MIGRATION_VERSION);
    expect(STAGED_READING_STATE_MIGRATION_VERSION).toBe(V20_MIGRATION_VERSION);
    expect(TAXONOMY_MIGRATION_VERSION).toBe(V21_MIGRATION_VERSION);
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
      V16_MIGRATION_VERSION,
      V17_MIGRATION_VERSION,
      V18_MIGRATION_VERSION,
      V19_MIGRATION_VERSION,
      V20_MIGRATION_VERSION,
      V21_MIGRATION_VERSION,
    ]);
    expect(migrations.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);

    const booksColumns = readTableColumnNames(target, 'books');
    if (options?.allowOutOfOrderBookColumns) {
      expect(booksColumns).toHaveLength(EXPECTED_FINAL_BOOK_COLUMNS.length);
      expect(new Set(booksColumns)).toEqual(new Set(EXPECTED_FINAL_BOOK_COLUMNS));
    } else {
      expect(booksColumns).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    }
    expect(new Set(booksColumns).size).toBe(EXPECTED_FINAL_BOOK_COLUMNS.length);
    for (const col of [
      ...V8_BOOK_COLUMNS,
      ...V9_BOOK_COLUMNS,
      ...V10_BOOK_COLUMNS,
      ...V12_BOOK_COLUMNS,
      ...V14_BOOK_COLUMNS,
      ...V21_BOOK_COLUMNS,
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
    for (const col of [...V13_SYNC_QUEUE_COLUMNS, ...V18_SYNC_QUEUE_COLUMNS]) {
      expect(syncQueueColumns).toContain(col.name);
    }

    expect(readTableColumnNames(target, 'preferences')).toEqual(['key', 'value', 'updated_at']);
    expect(readTableColumnNames(target, 'annotations')).toEqual(EXPECTED_ANNOTATIONS_COLUMNS);
    const bookmarkColumns = readTableColumnNames(target, 'bookmarks');
    expect(bookmarkColumns).toEqual(EXPECTED_BOOKMARKS_COLUMNS);
    for (const col of V17_BOOKMARK_COLUMNS) {
      expect(bookmarkColumns).toContain(col.name);
    }
    const readingHistoryColumns = readTableColumnNames(target, 'reading_history');
    expect(readingHistoryColumns).toEqual(EXPECTED_READING_HISTORY_COLUMNS);
    for (const col of V17_READING_HISTORY_COLUMNS) {
      expect(readingHistoryColumns).toContain(col.name);
    }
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
    expect(readTableColumnNames(target, 'series_fingerprints')).toEqual(
      EXPECTED_SERIES_FINGERPRINTS_COLUMNS,
    );
    expect(readTableColumnNames(target, 'staged_reading_notes')).toEqual([
      'staged_id',
      'server_id',
      'source_book_id',
      'title',
      'author',
      'series',
      'chapter_key',
      'file_name',
      'library_id',
      'series_id',
      'chapter_id',
      'file_id',
      'bookmarks_json',
      'annotations_json',
      'updated_at',
      'reading_state_json',
    ]);
    for (const col of V20_STAGED_READING_NOTES_COLUMNS) {
      expect(readTableColumnNames(target, 'staged_reading_notes')).toContain(col.name);
    }

    expect(readIndexNames(target, 'books')).toEqual([
      BOOKS_SERIES_SERVER_INDEX_NAME,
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
    expect(readIndexNames(target, 'staged_reading_notes')).toEqual([
      STAGED_READING_NOTES_SERVER_INDEX_NAME,
    ]);
  }

  function populateDatabaseAtVersion(target: DatabaseSync, version: number): void {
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
      if (version >= 16) {
        target
          .prepare(
            `INSERT INTO series_fingerprints
              (server_id, series_id, library_id, name, format, pages, pages_read, created,
               latest_read_date, last_chapter_added_utc, updated_at)
              VALUES ('primary', 77, 1, 'Hainish Cycle', 3, 300, 150, ?, ?, ?, ?)`,
          )
          .run(ts, retainedSkewedServerAt, ts, ts);
      }
    }
  }

  function createDatabaseAtVersion(version: number): DatabaseSync {
    const target = new DatabaseSync(':memory:');
    populateDatabaseAtVersion(target, version);
    return target;
  }

  it('coordinates sequential migrations v1..v16 with has_cover_image exclusively in v14 and zero duplicate column additions', () => {
    expect(migrations.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
    expect({
      V8_MIGRATION_VERSION,
      V9_MIGRATION_VERSION,
      V10_MIGRATION_VERSION,
      STUDY_STORAGE_MIGRATION_VERSION,
      V12_MIGRATION_VERSION,
      V13_MIGRATION_VERSION,
      V14_MIGRATION_VERSION,
      V15_MIGRATION_VERSION,
      V16_MIGRATION_VERSION,
      V17_MIGRATION_VERSION,
      V18_MIGRATION_VERSION,
      V19_MIGRATION_VERSION,
      V20_MIGRATION_VERSION,
      V21_MIGRATION_VERSION,
    }).toEqual({
      V8_MIGRATION_VERSION: 8,
      V9_MIGRATION_VERSION: 9,
      V10_MIGRATION_VERSION: 10,
      STUDY_STORAGE_MIGRATION_VERSION: 11,
      V12_MIGRATION_VERSION: 12,
      V13_MIGRATION_VERSION: 13,
      V14_MIGRATION_VERSION: 14,
      V15_MIGRATION_VERSION: 15,
      V16_MIGRATION_VERSION: 16,
      V17_MIGRATION_VERSION: 17,
      V18_MIGRATION_VERSION: 18,
      V19_MIGRATION_VERSION: 19,
      V20_MIGRATION_VERSION: 20,
      V21_MIGRATION_VERSION: 21,
    });

    const seenColumns = new Set<string>();
    const hasCoverMigrations: number[] = [];
    const alterRegex =
      /ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
    for (const migration of migrations) {
      for (const match of migration.statements.matchAll(alterRegex)) {
        const key = `${match[1]!.toLowerCase()}.${match[2]!.toLowerCase()}`;
        expect(seenColumns.has(key)).toBe(false);
        seenColumns.add(key);
        if (key === 'books.has_cover_image') {
          hasCoverMigrations.push(migration.version);
        }
      }
    }
    expect(hasCoverMigrations).toEqual([14]);
  });

  it('upgrades populated v9 books idempotently and repairs the #328 file index', async () => {
    const target = createDatabaseAtVersion(9);
    db = target;
    target.exec(`
      ALTER TABLE books ADD COLUMN sort_order REAL;
      ALTER TABLE books ADD COLUMN min_number REAL;
      UPDATE books SET sort_order = 4.5, min_number = 4 WHERE id = 'primary:42:100';
      DROP INDEX books_server_file_idx;
    `);
    const adapter = createSqliteTestAdapter(target);

    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(
      target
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
      expect.arrayContaining([
        'books_server_title_idx',
        'books_server_file_idx',
        BOOKS_SERIES_SERVER_INDEX_NAME,
      ]),
    );

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(
      readIndexNames(target, 'books').filter((name) => name === 'books_server_file_idx'),
    ).toHaveLength(1);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])(
    'upgrades a populated database from v%i to v21, preserves predecessor rows (including #328 v9 installations), and produces the exact final schema',
    async (startVersion) => {
      const target = createDatabaseAtVersion(startVersion);
      db = target;
      const baseAdapter = createSqliteTestAdapter(target);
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
      const firstRunQueries = [...queriedStatements];
      // Re-running migrateDatabase at v21 must be a zero-query no-op.
      const queriesBeforeNoop = queriedStatements.length;
      await migrateDatabase(adapter);
      expect(queriedStatements.length).toBe(queriesBeforeNoop);

      const userVersion = Number(
        (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      expect(userVersion).toBe(V21_MIGRATION_VERSION);
      const nonLegacyPrefQueries = firstRunQueries.filter(
        (sql) => !sql.includes('FROM preferences'),
      );
      if (startVersion < V14_MIGRATION_VERSION) {
        expect(nonLegacyPrefQueries.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      } else if (startVersion === V14_MIGRATION_VERSION) {
        expect(nonLegacyPrefQueries).toEqual([
          "PRAGMA table_info('reading_state');",
          "PRAGMA table_info('bookmarks');",
          "PRAGMA table_info('reading_history');",
          "PRAGMA table_info('sync_queue');",
          "PRAGMA table_info('staged_reading_notes');",
          "PRAGMA table_info('books');",
        ]);
      } else {
        expect(nonLegacyPrefQueries.some((sql) => sql.includes("PRAGMA table_info('books')"))).toBe(
          true,
        );
      }
      if (startVersion < V18_MIGRATION_VERSION) {
        expect(
          nonLegacyPrefQueries.some((sql) => sql.includes("PRAGMA table_info('sync_queue')")),
        ).toBe(true);
      } else {
        expect(
          nonLegacyPrefQueries.some((sql) => sql.includes("PRAGMA table_info('sync_queue')")),
        ).toBe(false);
      }
      if (startVersion < V15_MIGRATION_VERSION) {
        expect(
          nonLegacyPrefQueries.some((sql) => sql.includes("PRAGMA table_info('reading_state')")),
        ).toBe(true);
      } else if (startVersion < V17_MIGRATION_VERSION) {
        expect(nonLegacyPrefQueries).toEqual([
          "PRAGMA table_info('bookmarks');",
          "PRAGMA table_info('reading_history');",
          "PRAGMA table_info('sync_queue');",
          "PRAGMA table_info('staged_reading_notes');",
          "PRAGMA table_info('books');",
        ]);
      } else if (startVersion < V18_MIGRATION_VERSION) {
        expect(nonLegacyPrefQueries).toEqual([
          "PRAGMA table_info('sync_queue');",
          "PRAGMA table_info('staged_reading_notes');",
          "PRAGMA table_info('books');",
        ]);
      } else if (startVersion < V20_MIGRATION_VERSION) {
        expect(nonLegacyPrefQueries).toEqual([
          "PRAGMA table_info('staged_reading_notes');",
          "PRAGMA table_info('books');",
        ]);
      } else {
        expect(nonLegacyPrefQueries).toEqual(["PRAGMA table_info('books');"]);
      }

      assertExactV16Schema(db);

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
        if (startVersion >= 16) {
          expect(
            db
              .prepare(
                "SELECT series_id, name, pages, pages_read FROM series_fingerprints WHERE server_id='primary'",
              )
              .get(),
          ).toEqual({
            series_id: 77,
            name: 'Hainish Cycle',
            pages: 300,
            pages_read: 150,
          });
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
          false,
          null,
          {
            seriesFingerprints: [
              {
                seriesId: 42,
                libraryId: 1,
                name: 'Dune Chronicles',
                format: 3,
                pages: 260,
                pagesRead: 120,
                created: '2026-08-01T00:00:00.000Z',
                latestReadDate: '2026-08-01T00:00:00.000Z',
                lastChapterAddedUtc: '2026-08-02T00:00:00.000Z',
              },
            ],
            retainedSeriesIds: new Set([77]),
            keptFingerprintSeriesIds: new Set([42, 77]),
          },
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
        expect(
          db
            .prepare(
              "SELECT series_id, pages FROM series_fingerprints WHERE server_id='primary' AND series_id=42",
            )
            .get(),
        ).toEqual({
          series_id: 42,
          pages: 260,
        });
        if (startVersion >= 3) {
          expect(
            db
              .prepare('SELECT key FROM preferences WHERE key=?')
              .get('readerBookmarks:primary:42:101'),
          ).toEqual({ key: 'readerBookmarks:primary:42:101' });
        }
      }

      expect(target.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('rolls back failed v9 migration atomically at v8 and upgrades cleanly on retry', async () => {
    const target = createDatabaseAtVersion(8);
    db = target;
    const baseAdapter = createSqliteTestAdapter(target);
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
      (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(rolledBackVersion).toBe(8);
    expect(readTableColumnNames(target, 'books')).not.toContain('file_id');
    expect(readTableColumnNames(target, 'books')).not.toContain('sync_progress');
    expect(readIndexNames(target, 'books')).not.toContain('books_server_file_idx');
    expect(readBook(target, 'primary:42:100')).toMatchObject({
      download_path: 'books/dune-1.epub',
      remote_file_size: 512000,
      downloaded_bytes: 512000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780441172719',
      pages_read: 120,
    });

    await migrateDatabase(flakyAdapter);

    const retriedVersion = Number(
      (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(retriedVersion).toBe(V21_MIGRATION_VERSION);
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(listIndexNames(db, 'books')).toEqual(
      expect.arrayContaining([
        'books_server_title_idx',
        'books_server_file_idx',
        BOOKS_SERIES_SERVER_INDEX_NAME,
      ]),
    );
    expect(readBook(target, 'primary:42:100')).toMatchObject({
      download_path: 'books/dune-1.epub',
      remote_file_size: 512000,
      downloaded_bytes: 512000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780441172719',
      pages_read: 120,
      sync_progress: 1,
      has_cover_image: null,
    });
  });

  it('rolls back a partial v10 upgrade on populated v9 storage and retries cleanly', async () => {
    const target = createDatabaseAtVersion(9);
    db = target;
    const adapter = createSqliteTestAdapter(target);
    const savedBook = readBook(target, 'primary:42:100');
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
    expect(readTableColumnNames(target, 'books')).not.toContain('sort_order');
    expect(readBook(target, 'primary:42:100')).toEqual(savedBook);

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    expect(readTableColumnNames(db, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(readBook(db, 'primary:42:100')).toMatchObject(savedBook!);
  });

  it.each([
    {
      name: 'v1 with subset of v2..v9 columns already present',
      startVersion: 1,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN pages INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE books ADD COLUMN remote_available INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE sync_queue ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE reading_state ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN file_id INTEGER;
          ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
        `);
        target.prepare("UPDATE books SET remote_file_size=512000 WHERE id='primary:42:100'").run();
      },
    },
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
      name: 'v8 with v9 file_id and has_cover_image already present',
      startVersion: 8,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE books ADD COLUMN file_id INTEGER;
          ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
        `);
        target
          .prepare("UPDATE books SET file_id=777, has_cover_image=0 WHERE id='primary:42:100'")
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare("SELECT file_id, has_cover_image FROM books WHERE id='primary:42:100'")
            .get(),
        ).toEqual({
          file_id: 777,
          has_cover_image: 0,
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
      name: 'v12 with v13 sync_queue error columns and v14 has_cover_image already present',
      startVersion: 12,
      setup: (target: DatabaseSync) => {
        target.exec(`
          ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;
          ALTER TABLE sync_queue ADD COLUMN last_error_params TEXT;
          ALTER TABLE books ADD COLUMN has_cover_image INTEGER;
        `);
        target.prepare("UPDATE books SET has_cover_image=1 WHERE id='primary:42:100'").run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target.prepare("SELECT has_cover_image FROM books WHERE id='primary:42:100'").get(),
        ).toEqual({ has_cover_image: 1 });
      },
    },
    {
      name: 'v15 with pre-existing series_fingerprints rows preserved idempotently',
      startVersion: 15,
      setup: (target: DatabaseSync) => {
        target.exec(
          migrations.find((migration) => migration.version === V16_MIGRATION_VERSION)!.statements,
        );
        target
          .prepare(
            `INSERT INTO series_fingerprints
              (server_id, series_id, library_id, name, format, pages, pages_read, created,
               latest_read_date, last_chapter_added_utc, updated_at)
              VALUES ('primary', 42, 1, 'Dune Chronicles', 3, 200, 120,
               '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z',
               '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
          )
          .run();
      },
      verify: (target: DatabaseSync) => {
        expect(
          target
            .prepare(
              "SELECT series_id, name, pages, pages_read FROM series_fingerprints WHERE server_id='primary' AND series_id=42",
            )
            .get(),
        ).toEqual({
          series_id: 42,
          name: 'Dune Chronicles',
          pages: 200,
          pages_read: 120,
        });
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
      expect(userVersion).toBe(V21_MIGRATION_VERSION);
      assertExactV16Schema(db, { allowOutOfOrderBookColumns: true });
      verify?.(db);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it.each([1, 2])(
    'rolls back v15 -> v16 atomically when statement %i fails after CREATE TABLE series_fingerprints and succeeds on retry',
    async (failStatementIndex) => {
      db = createDatabaseAtVersion(15);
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
      ).toBe(V15_MIGRATION_VERSION);
      expect(readTableColumnNames(db, 'series_fingerprints')).toEqual([]);
      expect(readIndexNames(db, 'books')).not.toContain(BOOKS_SERIES_SERVER_INDEX_NAME);

      await migrateDatabase(adapter);

      expect(
        Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(V21_MIGRATION_VERSION);
      assertExactV16Schema(db);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('replays populated #328 v9 -> v16 upgrade, rolls back interrupted migrations, retries cleanly, and survives on-disk restart', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'turnleaf-v16-replay-'));
    const databasePath = join(tempDir, 'turnleaf.sqlite');

    // Seed an on-disk database already upgraded by #328 (user_version = 9, without series_fingerprints)
    const seeded = new DatabaseSync(databasePath);
    populateDatabaseAtVersion(seeded, V9_MIGRATION_VERSION);
    expect(
      Number(
        (seeded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      ),
    ).toBe(V9_MIGRATION_VERSION);
    expect(readTableColumnNames(seeded, 'series_fingerprints')).toEqual([]);
    seeded.close();

    // Reopen on disk and inject an interrupted multi-step upgrade failure at v12, then at v16
    const state = {
      databasePath,
      database: null as DatabaseSync | null,
      isOpen: false,
      failTransactionAt: null as number | null,
    };
    const baseAdapter = createSqliteTestAdapter(state);
    await baseAdapter.open();

    let failV12Once = true;
    let failV16Once = true;
    const faultAdapter: Parameters<typeof migrateDatabase>[0] = {
      ...baseAdapter,
      async executeSet(set) {
        if (
          failV12Once &&
          set.some((item) => item.statement?.includes('PRAGMA user_version = 12;'))
        ) {
          failV12Once = false;
          const injected: capSQLiteSet[] = [];
          for (const item of set) {
            if (item.statement?.includes('PRAGMA user_version = 12;')) {
              injected.push({
                statement: 'INSERT INTO nonexistent_v12_failure VALUES (1);',
                values: [],
              });
            }
            injected.push(item);
          }
          return baseAdapter.executeSet(injected);
        }
        return baseAdapter.executeSet(set);
      },
      async execute(statements, transaction) {
        if (failV16Once && statements.includes('PRAGMA user_version = 16;')) {
          failV16Once = false;
          state.failTransactionAt = 1;
        }
        return baseAdapter.execute(statements, transaction);
      },
    };

    // First attempt commits v10..v11 and rolls back v12 cleanly
    await expect(migrateDatabase(faultAdapter)).rejects.toThrow(
      'no such table: nonexistent_v12_failure',
    );
    expect(
      Number(
        (state.database!.prepare('PRAGMA user_version').get() as { user_version: number })
          .user_version,
      ),
    ).toBe(V11_MIGRATION_VERSION);
    expect(readTableColumnNames(state.database!, 'books')).not.toContain('writers_json');
    expect(readTableColumnNames(state.database!, 'series_fingerprints')).toEqual([]);

    // Second attempt commits v12..v15 and rolls back v16 cleanly after CREATE TABLE series_fingerprints
    await expect(migrateDatabase(faultAdapter)).rejects.toThrow(
      'injected transaction failure at 1',
    );
    expect(
      Number(
        (state.database!.prepare('PRAGMA user_version').get() as { user_version: number })
          .user_version,
      ),
    ).toBe(V15_MIGRATION_VERSION);
    expect(readTableColumnNames(state.database!, 'series_fingerprints')).toEqual([]);
    expect(readIndexNames(state.database!, 'books')).not.toContain(BOOKS_SERIES_SERVER_INDEX_NAME);

    // Third attempt (retry) finishes v16 cleanly
    await migrateDatabase(faultAdapter);
    expect(
      Number(
        (state.database!.prepare('PRAGMA user_version').get() as { user_version: number })
          .user_version,
      ),
    ).toBe(V21_MIGRATION_VERSION);
    assertExactV16Schema(state.database!);

    // Persist series fingerprints via delta reconcile before restart
    const fp77: SeriesFingerprint = {
      seriesId: 77,
      libraryId: 1,
      name: 'Hainish Cycle',
      format: 3,
      pages: 300,
      pagesRead: 150,
      created: '2026-08-01T00:00:00.000Z',
      latestReadDate: '2026-08-01T09:05:00.000Z',
      lastChapterAddedUtc: '2026-08-01T00:00:00.000Z',
    };
    await reconcileBooksInTransaction(
      baseAdapter,
      'primary',
      [],
      '2026-08-03T00:00:00.000Z',
      false,
      null,
      {
        retainedSeriesIds: new Set([42, 77, 88]),
        seriesFingerprints: [fp77],
        keptFingerprintSeriesIds: new Set([77]),
      },
    );

    // Simulate app restart: close connection completely and reopen from disk
    await baseAdapter.close();
    expect(state.database).toBeNull();

    await baseAdapter.open();
    const restartQueries: string[] = [];
    const restartAdapter: Parameters<typeof migrateDatabase>[0] &
      Parameters<typeof reconcileBooksInTransaction>[0] = {
      ...baseAdapter,
      query(statement, values) {
        restartQueries.push(statement);
        return baseAdapter.query(statement, values);
      },
    };
    await migrateDatabase(restartAdapter);
    expect(restartQueries).toEqual([]);
    expect((await restartAdapter.getVersion()).version).toBe(V21_MIGRATION_VERSION);
    assertExactV16Schema(state.database!);

    // Verify #328 v9 columns, v15 backfill, and v16 series_fingerprints all survived restart
    expect(
      state
        .database!.prepare(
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
    expect(
      state
        .database!.prepare(
          "SELECT series_id, name, pages, pages_read FROM series_fingerprints WHERE server_id='primary'",
        )
        .all(),
    ).toEqual([
      {
        series_id: 77,
        name: 'Hainish Cycle',
        pages: 300,
        pages_read: 150,
      },
    ]);

    // Delta sweep after restart keeps unchanged series 77 active without re-fetching its books
    await reconcileBooksInTransaction(
      restartAdapter,
      'primary',
      [],
      '2026-08-04T00:00:00.000Z',
      false,
      null,
      {
        retainedSeriesIds: new Set([77]),
        keptFingerprintSeriesIds: new Set([77]),
      },
    );
    expect(readBook(state.database!, 'primary:77:200')).toMatchObject({
      remote_available: 1,
      file_id: 770,
    });
    expect(state.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    await baseAdapter.close();
  });

  it('rolls back a failed v14 migration step atomically and completes cleanly to v16 on retry', async () => {
    const target = createDatabaseAtVersion(13);
    db = target;
    const baseAdapter = createSqliteTestAdapter(target);
    let failOnce = true;
    const flakyAdapter: Parameters<typeof migrateDatabase>[0] = {
      ...baseAdapter,
      execute(statements, transaction) {
        if (failOnce && statements.includes('has_cover_image')) {
          failOnce = false;
          target.exec('BEGIN');
          try {
            target.exec('ALTER TABLE books ADD COLUMN has_cover_image INTEGER;');
            throw new Error('simulated v14 disk full');
          } catch (error) {
            target.exec('ROLLBACK');
            throw error;
          }
        }
        return baseAdapter.execute(statements, transaction);
      },
    };

    await expect(migrateDatabase(flakyAdapter)).rejects.toThrow('simulated v14 disk full');
    expect(
      (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    ).toBe(13);
    expect(readTableColumnNames(target, 'books')).not.toContain('has_cover_image');

    await migrateDatabase(flakyAdapter);
    expect(
      (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    ).toBe(V21_MIGRATION_VERSION);
    expect(readTableColumnNames(target, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(readBook(target, 'primary:77:200')).toMatchObject({
      has_cover_image: null,
      writers_json: '["Ursula K. Le Guin"]',
    });
    expect(target.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back a multi-ALTER predecessor step without poisoning staged column tracking and completes to v16 on retry', async () => {
    const target = createDatabaseAtVersion(12);
    db = target;
    const baseAdapter = createSqliteTestAdapter(target);
    let failSecondAlterOnce = true;
    const flakyAdapter: Parameters<typeof migrateDatabase>[0] = {
      ...baseAdapter,
      execute(statements, transaction) {
        if (failSecondAlterOnce && statements.includes('last_error_params')) {
          failSecondAlterOnce = false;
          target.exec('BEGIN');
          try {
            target.exec('ALTER TABLE sync_queue ADD COLUMN last_error_key TEXT;');
            throw new Error('simulated second ALTER failure');
          } catch (error) {
            target.exec('ROLLBACK');
            throw error;
          }
        }
        return baseAdapter.execute(statements, transaction);
      },
    };

    await expect(migrateDatabase(flakyAdapter)).rejects.toThrow('simulated second ALTER failure');
    expect(
      (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    ).toBe(12);
    expect(readTableColumnNames(target, 'sync_queue')).not.toContain('last_error_key');
    expect(readTableColumnNames(target, 'books')).not.toContain('has_cover_image');

    await migrateDatabase(flakyAdapter);
    expect(
      (target.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    ).toBe(V21_MIGRATION_VERSION);
    expect(readTableColumnNames(target, 'sync_queue')).toEqual(EXPECTED_SYNC_QUEUE_COLUMNS);
    expect(readTableColumnNames(target, 'books')).toEqual(EXPECTED_FINAL_BOOK_COLUMNS);
    expect(target.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back v13 when the second column fails, then retries without changing queued progress', async () => {
    db = createDatabaseAtVersion(V12_MIGRATION_VERSION);
    const adapter = createSqliteTestAdapter(db);
    const prior = db.prepare('SELECT * FROM sync_queue').all();
    const failingAdapter: Parameters<typeof migrateDatabase>[0] = {
      ...adapter,
      async execute(statements, transaction) {
        return adapter.execute(
          statements.replace('ADD COLUMN last_error_params TEXT', 'ADD COLUMN last_error_key TEXT'),
          transaction,
        );
      },
    };

    await expect(migrateDatabase(failingAdapter)).rejects.toThrow(/duplicate column/i);
    expect(await adapter.getVersion()).toEqual({ version: V12_MIGRATION_VERSION });
    expect(listColumnNames(db, 'sync_queue')).not.toContain('last_error_key');
    expect(db.prepare('SELECT * FROM sync_queue').all()).toEqual(prior);

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    expect(listColumnNames(db, 'sync_queue')).toEqual(
      expect.arrayContaining(['last_error_key', 'last_error_params']),
    );
    expect(db.prepare('SELECT book_id, payload_json, revision FROM sync_queue').all()).toEqual(
      prior.map(({ book_id, payload_json, revision }) => ({ book_id, payload_json, revision })),
    );
  });
});

describe('populated v11-to-v12 shelf migration', () => {
  let state: SqliteTestConnectionState | undefined;
  let tempDirectory: string | undefined;

  afterEach(() => {
    state?.database?.close();
    state = undefined;
    if (tempDirectory) rmSync(tempDirectory, { recursive: true, force: true });
    tempDirectory = undefined;
  });

  it('rolls back v12 atomically, retries, and reopens with v11 data and v12 shelves intact', async () => {
    tempDirectory = mkdtempSync(join(tmpdir(), 'turnleaf-v12-'));
    state = {
      databasePath: join(tempDirectory, 'turnleaf.sqlite'),
      database: null,
      isOpen: false,
    };
    const adapter = createSqliteTestAdapter(state);
    await adapter.open();
    const initialDb = state.database!;
    initialDb.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations) {
      if (migration.version > STUDY_STORAGE_MIGRATION_VERSION) break;
      initialDb.exec(migration.statements);
      initialDb.exec(`PRAGMA user_version = ${migration.version};`);
    }

    const savedAt = '2026-12-01T12:00:00.000Z';
    initialDb
      .prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
         VALUES ('primary', 'Primary', 'https://books.example', 'credential', '0.8.8', ?)`,
      )
      .run(savedAt);
    initialDb
      .prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           format, metadata_refreshed_at, download_path, download_status, file_size,
           pages, pages_read, created_at, last_read_at, remote_file_size, downloaded_bytes)
         VALUES ('primary:42:100', 'primary', 1, 42, 10, 100, 'Dune', 'Frank Herbert',
           'Dune Chronicles', 'epub', ?, 'books/dune.epub', 'available', 512000,
           200, 120, ?, ?, 512000, 512000)`,
      )
      .run(savedAt, savedAt, savedAt);
    initialDb
      .prepare(
        `INSERT INTO reading_state (book_id, cfi, percentage, local_updated_at, pending_sync)
         VALUES ('primary:42:100', 'epubcfi(/6/4!/4/2)', 0.6, ?, 1)`,
      )
      .run(savedAt);
    initialDb
      .prepare(
        `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at)
         VALUES ('primary:42:100', '{"chapterId":100}', ?, ?)`,
      )
      .run(savedAt, savedAt);
    initialDb
      .prepare(
        `INSERT INTO annotations (id, book_id, excerpt, created_at, updated_at)
         VALUES ('ann-1', 'primary:42:100', 'Arrakis', ?, ?)`,
      )
      .run(savedAt, savedAt);
    initialDb
      .prepare(
        `INSERT INTO bookmarks (id, book_id, label, saved_at, updated_at)
         VALUES ('bm-1', 'primary:42:100', 'Chapter 2', ?, ?)`,
      )
      .run(savedAt, savedAt);
    initialDb
      .prepare(
        `INSERT INTO reading_history (book_id, id, cfi, href, percentage, label, saved_at)
         VALUES ('primary:42:100', 'hist-1', 'epubcfi(/6/4!/4/2)', 'chapter2.xhtml', 0.6, 'Chapter 2', ?)`,
      )
      .run(savedAt);
    initialDb
      .prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)')
      .run('uiTheme', 'eink', savedAt);
    await adapter.close();

    state.failStatementMatching = 'CREATE TABLE IF NOT EXISTS shelves';
    await adapter.open();
    await expect(migrateDatabase(adapter)).rejects.toThrow('SQLITE_IOERR');
    const rolledBackDb = state.database!;
    expect(await adapter.getVersion()).toEqual({ version: STUDY_STORAGE_MIGRATION_VERSION });
    expect(listColumnNames(rolledBackDb, 'books')).not.toContain('writers_json');
    expect(
      rolledBackDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('server_libraries', 'shelves', 'shelf_items')",
        )
        .all(),
    ).toEqual([]);
    expect(readBook(rolledBackDb, 'primary:42:100')).toMatchObject({
      download_path: 'books/dune.epub',
      pages_read: 120,
      remote_file_size: 512000,
    });
    expect(rolledBackDb.prepare('SELECT id FROM annotations').all()).toEqual([{ id: 'ann-1' }]);
    expect(rolledBackDb.prepare('SELECT id FROM bookmarks').all()).toEqual([{ id: 'bm-1' }]);
    expect(rolledBackDb.prepare('SELECT id FROM reading_history').all()).toEqual([
      { id: 'hist-1' },
    ]);

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    expect(listColumnNames(state.database!, 'books')).toContain('writers_json');
    expect(listIndexNames(state.database!, 'shelves')).toContain('shelves_server_kind_idx');
    expect(state.database!.prepare('SELECT cfi, pending_sync FROM reading_state').all()).toEqual([
      { cfi: 'epubcfi(/6/4!/4/2)', pending_sync: 1 },
    ]);
    expect(state.database!.prepare('SELECT payload_json FROM sync_queue').all()).toEqual([
      { payload_json: '{"chapterId":100}' },
    ]);
    expect(state.database!.prepare('SELECT key, value FROM preferences').all()).toEqual([
      { key: 'uiTheme', value: 'eink' },
    ]);

    state
      .database!.prepare('UPDATE books SET writers_json=? WHERE id=?')
      .run('["Frank Herbert","Beverly Herbert"]', 'primary:42:100');
    state
      .database!.prepare(
        `INSERT INTO server_libraries (server_id, library_id, name, library_type)
         VALUES ('primary', 1, 'Fiction', 2)`,
      )
      .run();
    state
      .database!.prepare(
        `INSERT INTO shelves (id, server_id, kind, remote_id, title, updated_at)
         VALUES ('primary:reading-list:7', 'primary', 'reading-list', 7, 'Favorites', ?)`,
      )
      .run(savedAt);
    state
      .database!.prepare(
        `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
         VALUES ('primary:reading-list:7', 0, 42, 100)`,
      )
      .run();
    await adapter.close();
    await adapter.open();

    const reopenedDb = state.database!;
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    expect(readBook(reopenedDb, 'primary:42:100')).toMatchObject({
      download_path: 'books/dune.epub',
      pages_read: 120,
      writers_json: '["Frank Herbert","Beverly Herbert"]',
    });
    expect(reopenedDb.prepare('SELECT library_id, name FROM server_libraries').all()).toEqual([
      { library_id: 1, name: 'Fiction' },
    ]);
    expect(reopenedDb.prepare('SELECT shelf_id, series_id FROM shelf_items').all()).toEqual([
      { shelf_id: 'primary:reading-list:7', series_id: 42 },
    ]);
    expect(reopenedDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});

describe('indexed book reconciliation and scoped preserveMissing SQLite queries', () => {
  let activeDb: DatabaseSync | null = null;

  afterEach(() => {
    activeDb?.close();
    activeDb = null;
  });

  it('reconciles 10,000 incoming EPUBs in O(N) time while preserving fileId, legacy chapter, and ISBN conflict rules', () => {
    const existing: BookRecord[] = [];
    const incoming: BookRecord[] = [];

    for (let i = 1; i <= 9_997; i += 1) {
      const isLegacy = i % 10 === 0;
      const existingRow = createTestBook({
        id: `server:${i}:${i * 10}`,
        serverId: 'server',
        seriesId: i,
        volumeId: i,
        chapterId: i * 10,
        ...(isLegacy ? {} : { fileId: i * 100 }),
        title: `Book ${i}`,
        chapterKey: `number:${i}`,
      });
      if (isLegacy) delete existingRow.fileId;
      existing.push(existingRow);
      incoming.push(
        createTestBook({
          id: `server:${i}:${i * 10}`,
          serverId: 'server',
          seriesId: i,
          volumeId: i,
          chapterId: i * 10,
          fileId: i * 100,
          title: `Book ${i}`,
          chapterKey: `number:${i}`,
        }),
      );
    }

    // Legacy chapter row promoted into a multi-file chapter pair + ISBN conflict candidate
    existing.push(
      (() => {
        const legacyMulti = createTestBook({
          id: 'server:9998:99980',
          serverId: 'server',
          seriesId: 9998,
          volumeId: 9998,
          chapterId: 99980,
          title: 'Anthology Part 1',
          author: 'Editor',
          series: 'Anthology',
        });
        delete legacyMulti.fileId;
        return legacyMulti;
      })(),
      createTestBook({
        id: 'server:9998:99980:file:999802',
        serverId: 'server',
        seriesId: 9998,
        volumeId: 9998,
        chapterId: 99980,
        fileId: 999802,
        multiFileChapter: true,
        chapterEpubIndex: 1,
        title: 'Anthology Part 2',
        author: 'Editor',
        series: 'Anthology',
      }),
      (() => {
        const isbnRow = createTestBook({
          id: 'server:9999:99990',
          serverId: 'server',
          seriesId: 9999,
          volumeId: 9999,
          chapterId: 99990,
          title: 'Original ISBN Work',
          chapterKey: 'isbn:9780000000001',
        });
        delete isbnRow.fileId;
        return isbnRow;
      })(),
    );

    incoming.push(
      createTestBook({
        id: 'server:9998:99980:file:999801',
        serverId: 'server',
        seriesId: 9998,
        volumeId: 9998,
        chapterId: 99980,
        fileId: 999801,
        multiFileChapter: true,
        chapterEpubIndex: 0,
        title: 'Anthology Part 1',
        author: 'Editor',
        series: 'Anthology',
      }),
      createTestBook({
        id: 'server:9998:99980:file:999802',
        serverId: 'server',
        seriesId: 9998,
        volumeId: 9998,
        chapterId: 99980,
        fileId: 999802,
        multiFileChapter: true,
        chapterEpubIndex: 1,
        title: 'Anthology Part 2',
        author: 'Editor',
        series: 'Anthology',
      }),
      createTestBook({
        id: 'server:9999:99990',
        serverId: 'server',
        seriesId: 9999,
        volumeId: 9999,
        chapterId: 99990,
        fileId: 999900,
        title: 'Conflicting ISBN Work',
        chapterKey: 'isbn:9780000000999',
      }),
    );

    const startedAt = performance.now();
    const plan = planBookFileReconciliation('server', existing, incoming);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(plan.matchedOldIdByIncomingId.size).toBe(9_999);
    expect(plan.matchedOldIdByIncomingId.get('server:10:100')).toBe('server:10:100');
    expect(plan.matchedOldIdByIncomingId.get('server:9998:99980:file:999801')).toBe(
      'server:9998:99980',
    );
    expect(plan.rekeys).toEqual([
      {
        oldId: 'server:9998:99980',
        newId: 'server:9998:99980:file:999801',
      },
    ]);
    expect(plan.matchedOldIdByIncomingId.has('server:9999:99990')).toBe(false);
    expect(plan.claimedExistingIds.has('server:9999:99990')).toBe(false);
  });

  it('scopes preserveMissing SQLite book reads to incoming IDs and file_ids in bounded parameter chunks', async () => {
    const opened = await createMemorySqliteDatabase();
    activeDb = opened.db;
    const { db, adapter } = opened;

    const seededBooks = Array.from({ length: 700 }, (_, idx) => {
      const n = idx + 1;
      return createTestBook({
        id: `server:${n}:${n * 10}:file:${n * 100}`,
        serverId: 'server',
        seriesId: n,
        volumeId: n,
        chapterId: n * 10,
        fileId: n * 100,
        title: `Initial ${n}`,
      });
    });
    await replaceBooksInTransaction(adapter, 'server', seededBooks, '2026-09-01T00:00:00.000Z');

    const querySpy = vi.spyOn(adapter, 'query');

    // Small progressive batch (2 books) uses a single scoped query without full-table scan
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [
        { ...seededBooks[0]!, title: 'Updated 1' },
        { ...seededBooks[1]!, title: 'Updated 2' },
      ],
      '2026-09-02T00:00:00.000Z',
      true,
    );

    const smallBatchBookQueries = querySpy.mock.calls.filter(([sql]) =>
      sql.includes('FROM books WHERE'),
    );
    expect(smallBatchBookQueries).toHaveLength(1);
    expect(smallBatchBookQueries[0]![0]).toContain('id IN (');
    expect(smallBatchBookQueries[0]![0]).toContain('file_id IN (');

    // Larger progressive batch (600 books -> >500 IDs + >500 fileIds) chunks parameters safely below 999
    querySpy.mockClear();
    const largeBatch = seededBooks.slice(0, 600).map((book, idx) => ({
      ...book,
      title: `Chunked ${idx + 1}`,
    }));
    await reconcileBooksInTransaction(
      adapter,
      'server',
      largeBatch,
      '2026-09-03T00:00:00.000Z',
      true,
    );

    const largeBatchBookQueries = querySpy.mock.calls.filter(([sql]) =>
      sql.includes('FROM books WHERE'),
    );
    expect(largeBatchBookQueries.length).toBeGreaterThanOrEqual(4);
    for (const [sql, params] of querySpy.mock.calls) {
      expect(sql).not.toMatch(/FROM books WHERE server_id=\?\s*$/);
      expect((params ?? []).length).toBeLessThanOrEqual(501);
    }

    const totalCount = db.prepare('SELECT COUNT(*) AS count FROM books').get() as { count: number };
    expect(totalCount.count).toBe(700);
    expect(readBook(db, seededBooks[0]!.id)?.title).toBe('Chunked 1');
    expect(readBook(db, seededBooks[699]!.id)?.title).toBe('Initial 700');
  });
});

describe('SQLite shelf query plans and diffed batched multi-row persistence', () => {
  let activeDb: DatabaseSync | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    activeDb?.close();
    activeDb = null;
  });

  it('executes getServerShelves queries without temporary B-tree sorts while preserving V19_MIGRATION_VERSION', async () => {
    const { db, adapter } = await createMemorySqliteDatabase();
    activeDb = db;

    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });

    for (const sql of [
      GET_SERVER_LIBRARIES_SQL,
      GET_SERVER_SHELVES_SQL,
      GET_SERVER_SHELF_ITEMS_SQL,
    ]) {
      const planRows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
        detail?: string;
      }>;
      expect(planRows.length).toBeGreaterThan(0);
      for (const row of planRows) {
        expect(String(row.detail ?? '')).not.toContain('USE TEMP B-TREE');
      }
    }
  });

  it('commits changed shelf sections in one transaction with <900 bound parameters per statement and skips unchanged writes', async () => {
    const { db, adapter } = await createMemorySqliteDatabase(testServer);
    activeDb = db;

    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const txSpy = vi
      .spyOn(databaseModule, 'runNativeShelfTransaction')
      .mockImplementation(async (tasks) => {
        for (const task of tasks) {
          expect((task.values ?? []).length).toBeLessThan(900);
        }
        await adapter.executeSet(
          tasks.map((task) => ({
            statement: task.statement,
            values: task.values ?? [],
          })),
        );
      });
    const querySpy = vi
      .spyOn(databaseModule, 'runNativeShelfQuery')
      .mockImplementation(async (statement, values) => {
        const result = await adapter.query(statement, values);
        return result.values;
      });

    const libraries = Array.from({ length: 240 }, (_, index) => ({
      id: 240 - index,
      name: `Library ${240 - index}`,
      type: 2,
    }));
    const readingLists = Array.from({ length: 130 }, (_, index) => ({
      id: index + 1,
      title: `Reading List ${index + 1}`,
      promoted: index % 2 === 0,
      ...(index % 3 === 0 ? { remoteItemCount: 5 } : {}),
      items: Array.from({ length: 5 }, (__, itemIndex) => ({
        order: itemIndex,
        seriesId: index * 10 + itemIndex + 1,
        chapterId: index * 100 + itemIndex + 1,
      })),
    }));
    const collections = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      title: `Collection ${index + 1}`,
      promoted: false,
      ...(index % 2 === 0 ? { remoteItemCount: 3 } : {}),
      seriesIds: [index + 1, index + 2, index + 3],
    }));

    const first = await saveServerShelves(
      testServer.id,
      {
        libraries,
        wantToReadSeriesIds: [10, 20, 30],
        readingLists,
        collections,
      },
      null,
    );

    expect(first.changed).toBe(true);
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(querySpy).not.toHaveBeenCalled();

    // Cold-start readback matches the in-memory snapshot identically
    const coldStart = await getServerShelves(testServer.id);
    expect(coldStart).toEqual(first.snapshot);
    expect(querySpy).toHaveBeenCalledTimes(3);

    txSpy.mockClear();
    querySpy.mockClear();

    // Unchanged refresh skips SQLite writes and readback queries completely
    const unchanged = await saveServerShelves(
      testServer.id,
      {
        libraries,
        wantToReadSeriesIds: [10, 20, 30, 10],
        readingLists,
        collections,
      },
      first.snapshot,
    );
    expect(unchanged.changed).toBe(false);
    expect(unchanged.snapshot).toBe(first.snapshot);
    expect(txSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();

    // Modifying two sections commits both in a single transaction while leaving unchanged tables untouched
    const updatedCollections = collections.slice(0, 2);
    const partial = await saveServerShelves(
      testServer.id,
      {
        libraries,
        wantToReadSeriesIds: [99],
        readingLists,
        collections: updatedCollections,
      },
      first.snapshot,
    );
    expect(partial.changed).toBe(true);
    expect(txSpy).toHaveBeenCalledTimes(1);
    const partialStatements = txSpy.mock.calls[0]![0].map((task) => task.statement);
    expect(partialStatements.some((sql) => sql.includes('server_libraries'))).toBe(false);
    expect(txSpy.mock.calls[0]![0][0]?.values).toEqual([
      testServer.id,
      'want-to-read',
      'collection',
    ]);
    expect(await getServerShelves(testServer.id)).toEqual(partial.snapshot);
  });

  it('uses primary-key and leading book_id index range plans without full table scans', async () => {
    const { db } = await createMemorySqliteDatabase({
      id: 'primary',
      displayName: 'Primary',
      baseUrl: 'https://primary.example',
      credentialRef: 'cred-primary',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-01T00:00:00.000Z',
    });
    activeDb = db;

    const capturedQueries: Array<{ statement: string; values: unknown[] }> = [];
    const adapter = createSqliteTestAdapter({
      databasePath: ':memory:',
      database: db,
      isOpen: true,
      beforeQuery(statement, values = []) {
        capturedQueries.push({ statement, values });
      },
    });

    await queryPreferencesByPrefixOnConnection(
      adapter,
      readingNotePreferencePrefixesForServer('primary'),
    );

    expect(capturedQueries).toHaveLength(3);
    for (const { statement, values } of capturedQueries) {
      expect(statement).not.toContain('LIKE');
      const planDetails = (
        db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(values as SQLInputValue[])) as Array<{
          detail: string;
        }>
      ).map((row) => row.detail);

      expect(planDetails.some((detail) => detail.startsWith('SCAN '))).toBe(false);
      if (statement.startsWith('SELECT key, value FROM preferences WHERE')) {
        expect(
          planDetails.some((detail) =>
            detail.includes('SEARCH preferences USING INDEX sqlite_autoindex_preferences_1'),
          ),
        ).toBe(true);
      } else if (statement.includes('FROM annotations')) {
        expect(
          planDetails.some((detail) =>
            detail.includes('SEARCH annotations USING INDEX annotations_book_created_idx'),
          ),
        ).toBe(true);
        expect(
          planDetails.some((detail) =>
            detail.includes(
              'SEARCH preferences USING COVERING INDEX sqlite_autoindex_preferences_1',
            ),
          ),
        ).toBe(true);
      } else if (statement.includes('FROM bookmarks')) {
        expect(
          planDetails.some((detail) =>
            detail.includes('SEARCH bookmarks USING INDEX bookmarks_book_saved_idx'),
          ),
        ).toBe(true);
        expect(
          planDetails.some((detail) =>
            detail.includes(
              'SEARCH preferences USING COVERING INDEX sqlite_autoindex_preferences_1',
            ),
          ),
        ).toBe(true);
      }
    }

    const bookMetaPlan = (
      db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT id, title, author, series FROM books WHERE server_id = ? AND id IN (?, ?)',
        )
        .all('primary', 'primary:1:1', 'primary:1:2') as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      bookMetaPlan.some((detail) =>
        detail.includes('SEARCH books USING INDEX sqlite_autoindex_books_1'),
      ),
    ).toBe(true);
  });

  it('keeps [] in preferences authoritative over study rows, serializes table-only rows, and isolates servers', async () => {
    const { db, adapter } = await createMemorySqliteDatabase({
      id: 'primary',
      displayName: 'Primary',
      baseUrl: 'https://primary.example',
      credentialRef: 'cred-primary',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-01T00:00:00.000Z',
    });
    activeDb = db;
    const now = '2026-10-01T00:00:00.000Z';

    db.prepare(
      `INSERT INTO server_config
        (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
       VALUES ('secondary', 'Secondary', 'https://secondary.example', 'cred-secondary', '0.8.8', ?)`,
    ).run(now);

    const insertBook = db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         format, metadata_refreshed_at, download_status, pages, pages_read, created_at)
       VALUES (?, ?, 1, 1, 1, ?, ?, 'Author', 'Series', 'epub', ?, 'none', 100, 0, ?)`,
    );
    insertBook.run('primary:1:1', 'primary', 1, 'Cleared Book', now, now);
    insertBook.run('primary:1:2', 'primary', 2, 'Table Only Book', now, now);
    insertBook.run('secondary:1:3', 'secondary', 3, 'Foreign Server Book', now, now);

    // Book 1 has authoritative empty '[]' in preferences AND stale study rows in tables
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      'readerBookmarks:primary:1:1',
      '[]',
      now,
    );
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      'readerAnnotations:primary:1:1',
      '[]',
      now,
    );
    db.prepare(
      `INSERT INTO bookmarks (id, book_id, cfi, href, percentage, label, saved_at, updated_at, sync_state)
       VALUES ('primary:1:1:stale-bm', 'primary:1:1', 'cfi-stale', 'ch1.xhtml', 0.1, 'Stale', ?, ?, 'synced')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO annotations (id, book_id, cfi, excerpt, note, created_at, updated_at, sync_state)
       VALUES ('primary:1:1:stale-ann', 'primary:1:1', 'cfi-stale', 'Stale', 'Note', ?, ?, 'synced')`,
    ).run(now, now);

    // Book 2 has NO preference keys, one synced row, and one pending_delete row in each study table
    db.prepare(
      `INSERT INTO bookmarks (id, book_id, cfi, href, percentage, label, saved_at, updated_at, sync_state)
       VALUES ('primary:1:2:bm-keep', 'primary:1:2', 'cfi-keep', 'ch2.xhtml', 0.4, 'Keep', ?, ?, 'synced')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO bookmarks (id, book_id, cfi, href, percentage, label, saved_at, updated_at, sync_state)
       VALUES ('primary:1:2:bm-del', 'primary:1:2', 'cfi-del', 'ch2.xhtml', 0.5, 'Deleted', ?, ?, 'pending_delete')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO annotations (id, book_id, cfi, href, percentage, chapter_title, excerpt, note, created_at, updated_at, sync_state)
       VALUES ('primary:1:2:ann-keep', 'primary:1:2', 'cfi-ann', 'ch2.xhtml', 0.4, 'Chapter 2', 'Excerpt', 'My note', ?, ?, 'synced')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO annotations (id, book_id, cfi, excerpt, note, created_at, updated_at, sync_state)
       VALUES ('primary:1:2:ann-del', 'primary:1:2', 'cfi-ann-del', 'Deleted', '', ?, ?, 'pending_delete')`,
    ).run(now, now);

    // Secondary server has both preferences and table-only rows that must not leak into primary reads
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      'readerNoteMeta:secondary:1:3',
      '{"title":"Foreign"}',
      now,
    );
    db.prepare(
      `INSERT INTO bookmarks (id, book_id, cfi, href, percentage, label, saved_at, updated_at, sync_state)
       VALUES ('secondary:1:3:bm-foreign', 'secondary:1:3', 'cfi-f', 'ch1.xhtml', 0.2, 'Foreign', ?, ?, 'synced')`,
    ).run(now, now);

    const primaryValues = await queryPreferencesByPrefixOnConnection(
      adapter,
      readingNotePreferencePrefixesForServer('primary'),
    );

    expect(primaryValues.get('readerBookmarks:primary:1:1')).toBe('[]');
    expect(primaryValues.get('readerAnnotations:primary:1:1')).toBe('[]');
    expect(JSON.parse(primaryValues.get('readerBookmarks:primary:1:2') ?? '[]')).toEqual([
      {
        id: 'bm-keep',
        cfi: 'cfi-keep',
        href: 'ch2.xhtml',
        percentage: 0.4,
        label: 'Keep',
        savedAt: now,
      },
    ]);
    expect(JSON.parse(primaryValues.get('readerAnnotations:primary:1:2') ?? '[]')).toEqual([
      {
        id: 'ann-keep',
        cfi: 'cfi-ann',
        href: 'ch2.xhtml',
        percentage: 0.4,
        chapter: 'Chapter 2',
        excerpt: 'Excerpt',
        note: 'My note',
        createdAt: now,
      },
    ]);
    expect([...primaryValues.keys()].some((key) => key.includes('secondary:'))).toBe(false);
  });

  it('handles literal % and _ characters and high Unicode code points in prefix range bounds', async () => {
    const { db, adapter } = await createMemorySqliteDatabase(null);
    activeDb = db;
    const now = '2026-10-01T00:00:00.000Z';
    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );

    // Literal % and _ must not behave as LIKE wildcards
    insertPref.run('ns%1_a:match', 'yes', now);
    insertPref.run('nsX1Ya:wildcard-trap', 'no', now);
    insertPref.run('ns%1_b:neighbor', 'no', now);

    // High BMP (\uD7FF, \uFFFF), astral plane emoji (U+1F4DA), and max Unicode scalar (\u{10FFFF})
    insertPref.run('hi\uD7FF:match', 'd7ff', now);
    insertPref.run('hi\uE000:after', 'e000', now);
    insertPref.run('bmp\uFFFF:match', 'ffff', now);
    insertPref.run('bmp\u{10000}:after', '10000', now);
    insertPref.run('astral📚:match', 'emoji', now);
    insertPref.run('astral📝:after', 'next-emoji', now);
    insertPref.run('max\u{10FFFF}tail', 'max-with-prefix', now);
    insertPref.run('may', 'after-max-prefix', now);
    insertPref.run('\u{10FFFF}:top', 'top-scalar', now);

    expect(
      Object.fromEntries(await queryPreferencesByPrefixOnConnection(adapter, ['ns%1_a:'])),
    ).toEqual({ 'ns%1_a:match': 'yes' });
    expect(
      Object.fromEntries(await queryPreferencesByPrefixOnConnection(adapter, ['hi\uD7FF'])),
    ).toEqual({ 'hi\uD7FF:match': 'd7ff' });
    expect(
      Object.fromEntries(await queryPreferencesByPrefixOnConnection(adapter, ['bmp\uFFFF'])),
    ).toEqual({ 'bmp\uFFFF:match': 'ffff' });
    expect(
      Object.fromEntries(await queryPreferencesByPrefixOnConnection(adapter, ['astral📚'])),
    ).toEqual({ 'astral📚:match': 'emoji' });
    expect(
      Object.fromEntries(await queryPreferencesByPrefixOnConnection(adapter, ['max\u{10FFFF}'])),
    ).toEqual({ 'max\u{10FFFF}tail': 'max-with-prefix' });
    expect(
      Object.fromEntries(await queryPreferencesByPrefixOnConnection(adapter, ['\u{10FFFF}'])),
    ).toEqual({ '\u{10FFFF}:top': 'top-scalar' });
  });

  it('migrates orphaned :offline and :staged preferences into staged_reading_notes on v17 -> v19 upgrade without disturbing active retained :offline books', async () => {
    const db = new DatabaseSync(':memory:');
    activeDb = db;
    const adapter = createSqliteTestAdapter(db);

    // Build a v17 database directly
    db.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations) {
      if (migration.version > V17_MIGRATION_VERSION) break;
      db.exec(migration.statements);
      db.exec(`PRAGMA user_version = ${migration.version};`);
    }

    const now = '2026-10-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO server_config (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('primary', 'Primary', 'https://kavita.example', 'cred_primary', '0.8.2', now);

    // Seed an active retained :offline row in books — its preferences MUST NOT be migrated
    db.prepare(
      `INSERT INTO books (
        id, server_id, library_id, series_id, volume_id, chapter_id,
        title, author, series, description_html, format, pages, pages_read,
        created_at, last_read_at, download_path, download_status, file_size,
        remote_available, metadata_refreshed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'primary:1:2:offline',
      'primary',
      1,
      1,
      1,
      2,
      'Active Retained Offline Book',
      'Author One',
      null,
      null,
      'epub',
      100,
      10,
      now,
      null,
      'books/offline.epub',
      'available',
      1024,
      0,
      now,
    );

    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    // 1. Active retained :offline book preference — must stay in preferences
    insertPref.run(
      'readerBookmarks:primary:1:2:offline',
      JSON.stringify([
        {
          id: 'bm-active',
          cfi: 'epubcfi(/6/2!/4/2)',
          href: 'ch1.xhtml',
          percentage: 0.1,
          label: 'Active offline bookmark',
          savedAt: now,
        },
      ]),
      now,
    );
    // 2. Orphaned :offline preference WITHOUT readerNoteMeta (partial legacy set)
    insertPref.run(
      'readerBookmarks:primary:10:20:500:offline',
      JSON.stringify([
        {
          id: 'bm-orphan-off',
          cfi: 'epubcfi(/6/4!/4/2)',
          href: 'ch2.xhtml',
          percentage: 0.2,
          label: 'Orphan offline bookmark',
          savedAt: now,
        },
      ]),
      now,
    );
    // 3. Orphaned :staged preference WITH readerNoteMeta + annotations only
    insertPref.run(
      'readerAnnotations:primary:30:40:staged',
      JSON.stringify([
        {
          id: 'ann-orphan-staged',
          cfi: 'epubcfi(/6/6!/4/2)',
          excerpt: 'Orphaned excerpt',
          note: 'Orphaned staged note',
          createdAt: now,
        },
      ]),
      now,
    );
    insertPref.run(
      'readerNoteMeta:primary:30:40:staged',
      JSON.stringify({
        title: 'Staged Novel',
        author: 'Staged Author',
        series: 'Staged Series',
        chapterKey: 'isbn:9780441478125',
        fileName: 'staged.epub',
        libraryId: 2,
        seriesId: 30,
        chapterId: 40,
        fileId: 600,
      }),
      now,
    );
    // 4. Orphaned :staged-2 colliding suffix
    insertPref.run(
      'readerBookmarks:primary:30:40:staged-2',
      JSON.stringify([
        {
          id: 'bm-orphan-staged-2',
          cfi: 'epubcfi(/6/8!/4/2)',
          href: 'ch4.xhtml',
          percentage: 0.5,
          label: 'Second staged bookmark',
          savedAt: now,
        },
      ]),
      now,
    );
    insertPref.run(
      'readerNoteMeta:primary:30:40:staged-2',
      JSON.stringify({ title: 'Colliding Staged Novel', author: 'Other Author' }),
      now,
    );
    // 5. Orphaned preference for a removed server not in server_config — skipped cleanly, no FK error
    insertPref.run(
      'readerBookmarks:ghost:99:100:staged',
      JSON.stringify([
        {
          id: 'bm-ghost',
          cfi: 'epubcfi(/6/10!/4/2)',
          href: 'ch5.xhtml',
          percentage: 0.6,
          label: 'Ghost bookmark',
          savedAt: now,
        },
      ]),
      now,
    );

    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });

    // Re-running migrateDatabase must be idempotent
    await migrateDatabase(adapter);

    const stagedRows = db
      .prepare(
        `SELECT staged_id, server_id, source_book_id, title, author, series, chapter_key, file_name,
                library_id, series_id, chapter_id, file_id, bookmarks_json, annotations_json
         FROM staged_reading_notes
         ORDER BY source_book_id`,
      )
      .all() as Array<Record<string, unknown>>;
    expect(stagedRows).toHaveLength(3);
    expect(stagedRows.map((r) => r.source_book_id)).toEqual([
      'primary:10:20:500:offline',
      'primary:30:40:staged',
      'primary:30:40:staged-2',
    ]);
    expect(stagedRows[0]).toMatchObject({
      server_id: 'primary',
      source_book_id: 'primary:10:20:500:offline',
      title: '',
      series_id: 10,
      chapter_id: 20,
      file_id: 500,
    });
    expect(JSON.parse(String(stagedRows[0]!.bookmarks_json))).toEqual([
      expect.objectContaining({ id: 'bm-orphan-off' }),
    ]);
    expect(stagedRows[1]).toMatchObject({
      server_id: 'primary',
      source_book_id: 'primary:30:40:staged',
      title: 'Staged Novel',
      author: 'Staged Author',
      series: 'Staged Series',
      chapter_key: 'isbn:9780441478125',
      file_name: 'staged.epub',
      library_id: 2,
      series_id: 30,
      chapter_id: 40,
      file_id: 600,
    });
    expect(JSON.parse(String(stagedRows[1]!.annotations_json))).toEqual([
      expect.objectContaining({ id: 'ann-orphan-staged' }),
    ]);
    expect(stagedRows[2]).toMatchObject({
      server_id: 'primary',
      source_book_id: 'primary:30:40:staged-2',
      title: 'Colliding Staged Novel',
      author: 'Other Author',
    });

    // Migrated preference keys were deleted; active retained :offline book preference and ghost-server key are intact
    const remainingPrefKeys = (
      db.prepare('SELECT key FROM preferences ORDER BY key').all() as Array<{ key: string }>
    ).map((row) => row.key);
    expect(remainingPrefKeys).toEqual([
      'readerBookmarks:ghost:99:100:staged',
      'readerBookmarks:primary:1:2:offline',
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('upgrades a populated v19 database through v20 staged-state to v21 without data loss and persists/preserves series taxonomy', async () => {
    const db = new DatabaseSync(':memory:');
    activeDb = db;
    db.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.filter((entry) => entry.version <= V19_MIGRATION_VERSION)) {
      db.exec(migration.statements);
      db.exec(`PRAGMA user_version = ${migration.version};`);
    }

    db.prepare(
      `INSERT INTO server_config
        (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
        VALUES ('primary', 'Kavita', 'https://kavita.example', 'cred-1', '0.8.8', '2026-01-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         description_html, format, metadata_refreshed_at, download_status, pages, pages_read,
         created_at, remote_available)
        VALUES
        ('primary:10:101', 'primary', 1, 10, 100, 101, 'Dune', 'Frank Herbert', 'Dune Chronicles',
         NULL, 'epub', '2026-01-01T00:00:00Z', 'available', 412, 120, '2026-01-01T00:00:00Z', 1),
        ('primary:20:201', 'primary', 1, 20, 200, 201, 'Earthsea', 'Ursula K. Le Guin', 'Earthsea',
         NULL, 'epub', '2026-01-01T00:00:00Z', 'none', 240, 0, '2026-01-01T00:00:00Z', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO annotations
        (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at)
        VALUES ('ann-v19', 'primary:10:101', 'epubcfi(/6/2!/4/2)', '/body/p[1]', 'Spice', 'Key quote',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO staged_reading_notes
        (staged_id, server_id, source_book_id, title, bookmarks_json, annotations_json, updated_at)
        VALUES ('staged-v19', 'primary', 'primary:99:999', 'Unmatched V19 Book', '[]', '[]',
                '2026-01-01T00:00:00Z')`,
    ).run();

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    const stagedCols = (
      db.prepare("PRAGMA table_info('staged_reading_notes')").all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(stagedCols).toContain('reading_state_json');
    expect(
      db
        .prepare('SELECT title, reading_state_json FROM staged_reading_notes WHERE staged_id=?')
        .get('staged-v19'),
    ).toEqual({
      title: 'Unmatched V19 Book',
      reading_state_json: null,
    });
    const migratedCols = (
      db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(migratedCols).toEqual(
      expect.arrayContaining(['genres_json', 'tags_json', 'taxonomy_synced']),
    );
    expect(
      db
        .prepare('SELECT pages_read, genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:10:101'),
    ).toEqual({
      pages_read: 120,
      genres_json: null,
      tags_json: null,
      taxonomy_synced: 0,
    });
    expect(db.prepare('SELECT id FROM annotations WHERE id=?').get('ann-v19')).toEqual({
      id: 'ann-v19',
    });

    // Incremental taxonomy backfill updates series 10 without touching series 20
    const { buildSeriesTaxonomyUpdateTasks } = await import('./taxonomy-storage');
    const tasks = buildSeriesTaxonomyUpdateTasks(
      'primary',
      [{ seriesId: 10, genres: ['Sci-Fi', 'Classic'], tags: ['Space Opera'] }],
      (values) => (values && values.length > 0 ? JSON.stringify([...new Set(values)]) : null),
    );
    await adapter.executeSet(tasks);

    expect(
      db
        .prepare('SELECT genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:10:101'),
    ).toEqual({
      genres_json: '["Sci-Fi","Classic"]',
      tags_json: '["Space Opera"]',
      taxonomy_synced: 1,
    });
    expect(
      db
        .prepare('SELECT genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:20:201'),
    ).toEqual({
      genres_json: null,
      tags_json: null,
      taxonomy_synced: 0,
    });

    // Subsequent reconcile without taxonomySynced preserves existing same-series taxonomy
    const baseBook = createTestBook({
      id: 'primary:10:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 10,
      volumeId: 100,
      chapterId: 101,
      title: 'Dune',
      author: 'Frank Herbert',
      series: 'Dune Chronicles',
      pages: 412,
      pagesRead: 120,
    });
    await reconcileBooksInTransaction(adapter, 'primary', [baseBook], '2026-01-02T00:00:00Z', true);
    expect(
      db
        .prepare('SELECT genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:10:101'),
    ).toEqual({
      genres_json: '["Sci-Fi","Classic"]',
      tags_json: '["Space Opera"]',
      taxonomy_synced: 1,
    });

    // Reconcile with taxonomySynced: true overwrites with updated genres/tags
    await reconcileBooksInTransaction(
      adapter,
      'primary',
      [{ ...baseBook, genres: ['Sci-Fi'], tags: ['Desert'], taxonomySynced: true }],
      '2026-01-03T00:00:00Z',
      true,
    );
    expect(
      db
        .prepare('SELECT genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:10:101'),
    ).toEqual({
      genres_json: '["Sci-Fi"]',
      tags_json: '["Desert"]',
      taxonomy_synced: 1,
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('upgrades a populated v20 staged-state database to v21 without data loss and persists/preserves series taxonomy', async () => {
    const db = new DatabaseSync(':memory:');
    activeDb = db;
    db.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.filter((entry) => entry.version <= V20_MIGRATION_VERSION)) {
      db.exec(migration.statements);
      db.exec(`PRAGMA user_version = ${migration.version};`);
    }

    const stagedReadingState = JSON.stringify({
      cfi: 'epubcfi(/6/6!/4/2)',
      xpath: '/body/p[6]',
      percentage: 0.42,
      localUpdatedAt: '2026-01-05T00:00:00Z',
    });
    db.prepare(
      `INSERT INTO server_config
        (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
        VALUES ('primary', 'Kavita', 'https://kavita.example', 'cred-1', '0.8.8', '2026-01-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
         description_html, format, metadata_refreshed_at, download_status, pages, pages_read,
         created_at, remote_available)
        VALUES
        ('primary:10:101', 'primary', 1, 10, 100, 101, 'Dune', 'Frank Herbert', 'Dune Chronicles',
         NULL, 'epub', '2026-01-01T00:00:00Z', 'available', 412, 120, '2026-01-01T00:00:00Z', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO annotations
        (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at)
        VALUES ('ann-v20', 'primary:10:101', 'epubcfi(/6/2!/4/2)', '/body/p[1]', 'Spice', 'Key quote',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO staged_reading_notes
        (staged_id, server_id, source_book_id, title, bookmarks_json, annotations_json, reading_state_json, updated_at)
        VALUES ('staged-v20', 'primary', 'primary:99:999', 'Staged V20 Book', '[]', '[]', ?,
                '2026-01-05T00:00:00Z')`,
    ).run(stagedReadingState);

    const adapter = createSqliteTestAdapter(db);
    await migrateDatabase(adapter);

    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });
    const migratedCols = (
      db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(migratedCols).toEqual(
      expect.arrayContaining(['genres_json', 'tags_json', 'taxonomy_synced']),
    );
    expect(
      db
        .prepare('SELECT title, reading_state_json FROM staged_reading_notes WHERE staged_id=?')
        .get('staged-v20'),
    ).toEqual({
      title: 'Staged V20 Book',
      reading_state_json: stagedReadingState,
    });
    expect(
      db
        .prepare('SELECT pages_read, genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:10:101'),
    ).toEqual({
      pages_read: 120,
      genres_json: null,
      tags_json: null,
      taxonomy_synced: 0,
    });
    expect(db.prepare('SELECT id FROM annotations WHERE id=?').get('ann-v20')).toEqual({
      id: 'ann-v20',
    });

    // Re-running migration from v20 when taxonomy columns already exist must be idempotent
    db.exec(`PRAGMA user_version = ${V20_MIGRATION_VERSION};`);
    await migrateDatabase(adapter);
    expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });

    const { buildSeriesTaxonomyUpdateTasks } = await import('./taxonomy-storage');
    const tasks = buildSeriesTaxonomyUpdateTasks(
      'primary',
      [{ seriesId: 10, genres: ['Sci-Fi'], tags: ['Classic'] }],
      (values) => (values && values.length > 0 ? JSON.stringify([...new Set(values)]) : null),
    );
    await adapter.executeSet(tasks);
    expect(
      db
        .prepare('SELECT genres_json, tags_json, taxonomy_synced FROM books WHERE id=?')
        .get('primary:10:101'),
    ).toEqual({
      genres_json: '["Sci-Fi"]',
      tags_json: '["Classic"]',
      taxonomy_synced: 1,
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
