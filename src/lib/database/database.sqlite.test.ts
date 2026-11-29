// @vitest-environment node

import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { capTask } from '@capacitor-community/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  reconcileBooksInTransaction,
  replaceBooksInTransaction,
  type BookRecord,
  type SeriesFingerprint,
} from './database';
import { migrations } from './schema';

const baseBook: BookRecord = {
  id: 'server:1:10',
  serverId: 'server',
  libraryId: 1,
  seriesId: 1,
  volumeId: 10,
  chapterId: 10,
  title: 'Book',
  author: 'Author',
  series: 'Series',
  descriptionHtml: '<p>Description</p>',
  format: 'epub',
  pages: 100,
  pagesRead: 10,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/book.epub',
  downloadStatus: 'available',
  fileSize: 1234,
};

function createDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const migration of migrations) db.exec(migration.statements);
  db.prepare(
    `INSERT INTO server_config
      (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    'server',
    'Test server',
    'https://books.example.com',
    'credential',
    null,
    baseBook.createdAt,
  );
  return db;
}

function createAdapter(
  db: DatabaseSync,
): Pick<Parameters<typeof replaceBooksInTransaction>[0], 'executeTransaction'> {
  return {
    executeTransaction(tasks: capTask[]): Promise<{ changes: { changes: number } }> {
      db.exec('BEGIN');
      try {
        for (const task of tasks) {
          const statement = db.prepare(task.statement);
          statement.run(...((task.values ?? []) as SQLInputValue[]));
        }
        db.exec('COMMIT');
        return Promise.resolve({ changes: { changes: tasks.length } });
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function readBook(db: DatabaseSync, id: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM books WHERE id=?').get(id) as
    Record<string, unknown> | undefined;
}

describe('native metadata transactions against SQLite', () => {
  let db: DatabaseSync;

  afterEach(() => db.close());

  it('commits a refresh while retaining local download columns', async () => {
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);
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
    db = createDatabase();
    const adapter = createAdapter(db);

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
    await expect(
      reconcileBooksInTransaction(
        {
          executeTransaction(tasks) {
            db.exec('BEGIN');
            try {
              tasks.forEach((task, idx) => {
                if (idx === tasks.length - 1) throw new Error('simulated disk full');
                db.prepare(task.statement).run(...((task.values ?? []) as SQLInputValue[]));
              });
              db.exec('COMMIT');
              return Promise.resolve({ changes: { changes: tasks.length } });
            } catch (err) {
              db.exec('ROLLBACK');
              return Promise.reject(err);
            }
          },
        },
        'server',
        [{ ...s1Active, title: 'Should Roll Back' }],
        '2026-09-10T00:00:00.000Z',
        true,
        null,
        {
          seriesFingerprints: [{ ...fp1, pages: 999 }],
        },
      ),
    ).rejects.toThrow('simulated disk full');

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
});
