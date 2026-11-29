// @vitest-environment node

import { SQLiteDBConnection } from '@capacitor-community/sqlite';
import type * as CapacitorSQLiteModule from '@capacitor-community/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openDatabase,
  reconcileBooksInTransaction,
  replaceBooksInTransaction,
  resetLocalDatabase,
  saveServer,
} from './database';
import { createTestBook, testServer } from './fixtures/test-records';
import { migrations } from './schema';
import type { SQLiteTestBridge } from './sqlite-test-bridge';

const hoisted = vi.hoisted(() => ({
  bridge: null as SQLiteTestBridge | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
  },
  registerPlugin: () => ({}),
}));

vi.mock('@capacitor-community/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorSQLiteModule>();
  const { createSQLiteTestBridge } = await import('./sqlite-test-bridge');
  hoisted.bridge ??= createSQLiteTestBridge('turnleaf-meta-');
  return {
    ...actual,
    CapacitorSQLite: hoisted.bridge.plugin as unknown as typeof actual.CapacitorSQLite,
  };
});

function getBridge(): SQLiteTestBridge {
  if (!hoisted.bridge) {
    throw new Error('SQLite test bridge was not initialized');
  }
  return hoisted.bridge;
}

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

async function createDatabase(): Promise<SQLiteDBConnection> {
  const db = await openDatabase();
  expect(db).toBeInstanceOf(SQLiteDBConnection);
  await saveServer(testServer);
  return db;
}

async function readBook(
  db: SQLiteDBConnection,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await db.query('SELECT * FROM books WHERE id=?', [id]);
  return result.values?.[0] as Record<string, unknown> | undefined;
}

describe('native metadata transactions against SQLite', () => {
  beforeEach(() => {
    getBridge().useNewDirectory('turnleaf-meta-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    getBridge().clearFaults();
    await resetLocalDatabase().catch(() => undefined);
    getBridge().cleanup();
  });

  it('commits a refresh while retaining local download columns', async () => {
    const db = await createDatabase();
    await replaceBooksInTransaction(db, 'server', [baseBook], '2026-09-08T00:00:00.000Z');
    const refreshed = {
      ...baseBook,
      title: 'Updated title',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    await replaceBooksInTransaction(db, 'server', [refreshed], '2026-09-09T00:00:00.000Z');

    expect(await readBook(db, baseBook.id)).toMatchObject({
      title: 'Updated title',
      download_path: baseBook.downloadPath,
      download_status: baseBook.downloadStatus,
      file_size: baseBook.fileSize,
      metadata_refreshed_at: '2026-09-09T00:00:00.000Z',
    });
  });

  it('preserves SQLite progress when a remote snapshot omits it, but applies a known zero', async () => {
    const db = await createDatabase();
    await replaceBooksInTransaction(db, 'server', [baseBook]);

    await replaceBooksInTransaction(db, 'server', [
      {
        ...baseBook,
        title: 'Updated with incomplete progress',
        pagesRead: 0,
        lastReadAt: null,
        remoteProgressKnown: false,
      },
    ]);

    expect(await readBook(db, baseBook.id)).toMatchObject({
      title: 'Updated with incomplete progress',
      pages_read: baseBook.pagesRead,
      last_read_at: baseBook.lastReadAt,
    });

    await replaceBooksInTransaction(db, 'server', [
      {
        ...baseBook,
        pagesRead: 0,
        lastReadAt: '2026-02-02T00:00:00.000Z',
        remoteProgressKnown: true,
      },
    ]);

    expect(await readBook(db, baseBook.id)).toMatchObject({
      pages_read: 0,
      last_read_at: '2026-02-02T00:00:00.000Z',
    });

    await replaceBooksInTransaction(db, 'server', [
      {
        ...baseBook,
        pagesRead: 7,
        lastReadAt: null,
        remoteProgressKnown: true,
        remoteReadDateKnown: false,
      },
    ]);

    expect(await readBook(db, baseBook.id)).toMatchObject({
      pages_read: 7,
      last_read_at: '2026-02-02T00:00:00.000Z',
    });
  });

  it('rolls back every task when a later metadata row violates SQLite constraints', async () => {
    const db = await createDatabase();
    await replaceBooksInTransaction(db, 'server', [baseBook], '2026-09-08T00:00:00.000Z');
    const invalid = {
      ...baseBook,
      id: 'server:1:11',
      chapterId: 11,
      title: null as unknown as string,
    };

    await expect(
      replaceBooksInTransaction(db, 'server', [{ ...baseBook, title: 'First update' }, invalid]),
    ).rejects.toEqual(expect.stringMatching(/NOT NULL constraint failed: books\.title/i));

    expect(await readBook(db, baseBook.id)).toMatchObject({ title: 'Book' });
    expect(await readBook(db, invalid.id)).toBeUndefined();
  });

  it('marks retained removals unavailable and deletes unretained removals atomically', async () => {
    const db = await createDatabase();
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
    await replaceBooksInTransaction(db, 'server', [retained, removable, withSyncedProgress]);
    await db.run(
      `INSERT INTO reading_state
      (book_id,cfi,kavita_xpath,percentage,local_updated_at,synced_local_updated_at,
       server_updated_at,pending_sync)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        withSyncedProgress.id,
        cfi,
        '/html/body/p[2]',
        0.25,
        '2026-09-07T00:00:00.000Z',
        '2026-09-07T00:00:00.000Z',
        '2026-09-07T00:00:00.000Z',
      ],
    );

    await reconcileBooksInTransaction(db, 'server', [], '2026-09-10T00:00:00.000Z');

    expect(await readBook(db, retained.id)).toMatchObject({ remote_available: 0 });
    expect(await readBook(db, withSyncedProgress.id)).toMatchObject({ remote_available: 0 });
    expect(
      (await db.query('SELECT cfi FROM reading_state WHERE book_id=?', [withSyncedProgress.id]))
        .values,
    ).toEqual([{ cfi }]);
    expect(await readBook(db, removable.id)).toBeUndefined();
  });

  it('updates incoming SQLite books while preserving unmatched rows from a partial snapshot', async () => {
    const db = await createDatabase();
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
    await replaceBooksInTransaction(db, 'server', [baseBook, unmatched]);

    await reconcileBooksInTransaction(
      db,
      'server',
      [{ ...baseBook, title: 'Updated from partial snapshot' }],
      '2026-09-10T00:00:00.000Z',
      true,
    );

    expect(await readBook(db, baseBook.id)).toMatchObject({
      title: 'Updated from partial snapshot',
    });
    expect(await readBook(db, unmatched.id)).toMatchObject({
      title: 'Unmatched saved book',
      remote_available: 0,
    });
  });

  it('reconciles a large snapshot with bounded SQL parameter counts', async () => {
    const db = await createDatabase();
    const downloaded = { ...baseBook, remoteAvailable: false };
    await replaceBooksInTransaction(db, 'server', [downloaded]);
    const snapshot = Array.from({ length: 1_001 }, (_, index) => ({
      ...baseBook,
      id: `server:2:${index}`,
      chapterId: index,
      downloadPath: null,
    }));

    const txSpy = vi.spyOn(db, 'executeTransaction');
    await reconcileBooksInTransaction(db, 'server', [downloaded, ...snapshot]);

    expect(txSpy).toHaveBeenCalledOnce();
    const [tasks] = txSpy.mock.calls[0]!;
    expect(Math.max(...tasks.map((task) => task.values?.length ?? 0))).toBeLessThan(999);
    expect(await readBook(db, downloaded.id)).toMatchObject({ remote_available: 1 });
    expect((await db.query('SELECT COUNT(*) AS total FROM books')).values).toEqual([
      { total: 1_002 },
    ]);
  });

  it('preserves every SQLite row and availability when a partial snapshot is empty', async () => {
    const db = await createDatabase();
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
    await replaceBooksInTransaction(db, 'server', [baseBook, unmatched]);
    const before = [await readBook(db, baseBook.id), await readBook(db, unmatched.id)];

    await reconcileBooksInTransaction(db, 'server', [], '2026-09-10T00:00:00.000Z', true);

    expect([await readBook(db, baseBook.id), await readBook(db, unmatched.id)]).toEqual(before);
  });

  it('adds a server-scoped title index for ordered library reads', async () => {
    const db = await createDatabase();

    expect((await db.getVersion()).version).toBe(migrations.at(-1)!.version);

    const indexes = (await db.query("PRAGMA index_list('books')")).values as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toContain('books_server_title_idx');

    const plan = (
      await db.query('EXPLAIN QUERY PLAN SELECT * FROM books WHERE server_id=? ORDER BY title', [
        testServer.id,
      ])
    ).values as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('books_server_title_idx'))).toBe(true);
  });
});
