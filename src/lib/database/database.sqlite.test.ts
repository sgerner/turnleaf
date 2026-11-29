// @vitest-environment node

import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  reconcileBooksInTransaction,
  replaceBooksInTransaction,
  type BookRecord,
  type SeriesFingerprint,
} from './database';
import {
  createMemorySqliteDatabase,
  createSqliteTestAdapter,
} from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';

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
        executeTransaction(tasks) {
          expect(Math.max(...tasks.map((task) => task.values?.length ?? 0))).toBeLessThan(999);
          return adapter.executeTransaction(tasks);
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

    await replaceBooksInTransaction(adapter, 'server', [s1OldDownloaded]);
    await reconcileBooksInTransaction(
      adapter,
      'server',
      [s1Active, s2Unretained, s2Downloaded, s3Unretained],
      '2026-09-10T00:00:00.000Z',
      true,
      null,
      {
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
        executeTransaction(tasks) {
          expect(Math.max(...tasks.map((task) => task.values?.length ?? 0))).toBeLessThan(999);
          return adapter.executeTransaction(tasks);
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

    // Deleting the server cascades to series_fingerprints
    db.prepare('DELETE FROM server_config WHERE id = ?').run('server');
    expect(db.prepare('SELECT COUNT(*) AS count FROM series_fingerprints').get()).toEqual({
      count: 0,
    });
  });

  it('adds a server-scoped title index for ordered library reads', async () => {
    const { db, adapter } = await setupDatabase();

    expect((await adapter.getVersion()).version).toBe(8);

    const indexes = db.prepare("PRAGMA index_list('books')").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');
    expect(indexes.map((index) => index.name)).toContain('books_server_series_idx');

    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title')
      .all(testServer.id) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });
});
