// @vitest-environment node

import { writeFileSync } from 'node:fs';
import { SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import type * as CapacitorSQLiteModule from '@capacitor-community/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KavitaClient } from '../kavita/client';
import { mapSeriesToBooks } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';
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
  hoisted.bridge ??= createSQLiteTestBridge('turnleaf-r2-');
  return {
    ...actual,
    CapacitorSQLite: hoisted.bridge.plugin as unknown as typeof actual.CapacitorSQLite,
  };
});

import * as database from './database';

function getBridge(): SQLiteTestBridge {
  if (!hoisted.bridge) {
    throw new Error('SQLite test bridge was not initialized');
  }
  return hoisted.bridge;
}

function withDirectDb<T>(run: (db: ReturnType<SQLiteTestBridge['openDirect']>) => T): T {
  const raw = getBridge().openDirect();
  try {
    return run(raw);
  } finally {
    raw.close();
  }
}

const server = testServer;
const book = createTestBook();

async function reopenDatabase() {
  const conn = await database.openDatabase();
  expect(conn).toBeInstanceOf(SQLiteDBConnection);
  await conn.close();
  return database;
}

async function seedDatabase() {
  await database.saveServer(server);
  await database.reconcileBooks(server.id, [book]);
  await database.saveLocalProgress(book, 'old-cfi', '/old', 0.25);
}

describe('native progress transactions against SQLite', () => {
  beforeEach(() => {
    getBridge().useNewDirectory('turnleaf-r2-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    getBridge().clearFaults();
    await database.resetLocalDatabase().catch(() => undefined);
    getBridge().cleanup();
  });

  it('reuses a single SQLiteConnection, retrieves closed connections on reopen, and cleans up on reset', async () => {
    const bridge = getBridge();
    const consistencySpy = vi.spyOn(SQLiteConnection.prototype, 'checkConnectionsConsistency');
    const createSpy = vi.spyOn(SQLiteConnection.prototype, 'createConnection');
    const retrieveSpy = vi.spyOn(SQLiteConnection.prototype, 'retrieveConnection');
    const closeConnectionSpy = vi.spyOn(SQLiteConnection.prototype, 'closeConnection');

    const first = await database.openDatabase();
    expect(first).toBeInstanceOf(SQLiteDBConnection);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).toHaveBeenCalledTimes(0);
    expect(bridge.isNativeHandleOpen('turnleaf')).toBe(true);

    await first.close();
    expect(bridge.hasNativeConnection('turnleaf')).toBe(true);
    expect(bridge.isNativeHandleOpen('turnleaf')).toBe(false);

    const second = await database.openDatabase();
    expect(second).toBe(first);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    expect(bridge.isNativeHandleOpen('turnleaf')).toBe(true);

    await database.resetLocalDatabase();
    expect(closeConnectionSpy).toHaveBeenCalledWith('turnleaf', false);
    expect(bridge.hasNativeConnection('turnleaf')).toBe(false);

    const third = await database.openDatabase();
    expect(third).toBeInstanceOf(SQLiteDBConnection);
    expect(third).not.toBe(first);
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(new Set(consistencySpy.mock.instances).size).toBe(1);

    await database.resetLocalDatabase();
    writeFileSync(bridge.databasePath('turnleaf'), 'seed');
    await database.resetLocalDatabase();
    expect(bridge.hasNativeConnection('turnleaf')).toBe(false);
  });

  it('enables WAL and NORMAL modes on SQLite open and reads single books via getBookById', async () => {
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [
      { ...book, descriptionHtml: '<p>Saved summary</p>' },
      { ...book, id: 'server:1:11', chapterId: 11, title: 'Second Book' },
    ]);

    const conn = await database.openDatabase();
    expect((await conn.query('PRAGMA journal_mode;')).values).toEqual([{ journal_mode: 'wal' }]);
    expect((await conn.query('PRAGMA synchronous;')).values).toEqual([{ synchronous: 1 }]);
    expect((await conn.query('PRAGMA foreign_keys;')).values).toEqual([{ foreign_keys: 1 }]);

    await expect(
      database.getBookById(book.id, { includeDescription: false }),
    ).resolves.toMatchObject({
      id: book.id,
      title: book.title,
      descriptionHtml: null,
    });
    await expect(database.getBookById(book.id)).resolves.toMatchObject({
      id: book.id,
      descriptionHtml: '<p>Saved summary</p>',
    });
    await expect(database.getBookById('server:missing')).resolves.toBeNull();
  });

  it('persists a remote-only position across reopen without scheduling an upload', async () => {
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    const remote = { ...book, pageNum: 41, bookScrollId: '/remote' };

    expect(await database.saveRemoteProgress(book, remote, null)).toBe(true);
    const reopened = await reopenDatabase();
    const saved = await reopened.getReadingState(book.id);
    expect(saved).toMatchObject({ xpath: '/remote', percentage: 0.41, pendingSync: false });
    expect((await reopened.getBooks(server.id))[0]?.pagesRead).toBe(41);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);

    expect(await reopened.saveRemoteProgress(book, { ...remote, pageNum: 52 }, saved)).toBe(true);
    await reopened.saveLocalProgress(book, 'local-cfi', '/local', 0.63);
    expect(await reopened.saveRemoteProgress(book, remote, saved)).toBe(false);
    expect(await reopened.getReadingState(book.id)).toMatchObject({
      cfi: 'local-cfi',
      pendingSync: true,
    });
  });

  it('updates server_config in place without cascading deletes until removeServer runs', async () => {
    await seedDatabase();
    await database.markDownloaded(book.id, 'books/server-1-10.epub', 4096);

    const baselineBook = (await database.getBooks(server.id))[0];
    const baselineReading = await database.getReadingState(book.id);
    const baselineQueue = await database.getPendingSync(server.id);
    expect(baselineBook).toMatchObject({
      downloadPath: 'books/server-1-10.epub',
      downloadStatus: 'available',
      fileSize: 4096,
    });
    expect(baselineReading).toMatchObject({ cfi: 'old-cfi', pendingSync: true });
    expect(baselineQueue).toHaveLength(1);

    const updatedServer = {
      ...server,
      displayName: 'Moved server',
      baseUrl: 'https://moved.example.com',
      credentialRef: 'credential_rotated',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-03T00:00:00.000Z',
    };
    await database.saveServer(updatedServer);

    const reopened = await reopenDatabase();
    expect(await reopened.getServer()).toEqual(updatedServer);
    expect(await reopened.getBooks(server.id)).toEqual([baselineBook]);
    expect(await reopened.getReadingState(book.id)).toEqual(baselineReading);
    expect(await reopened.getPendingSync(server.id)).toEqual(baselineQueue);

    const clearedVersionServer = {
      ...updatedServer,
      kavitaVersion: null,
      lastConnectedAt: '2026-01-04T00:00:00.000Z',
    };
    await reopened.saveServer(clearedVersionServer);
    expect(await reopened.getServer()).toEqual(clearedVersionServer);

    await reopened.removeServer(server.id);
    expect(await reopened.getServer()).toBeNull();
    expect(await reopened.getBooks(server.id)).toEqual([]);
    expect(await reopened.getReadingState(book.id)).toBeNull();
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    const raw = getBridge().openDirect('turnleaf');
    try {
      expect(
        raw
          .prepare(
            `SELECT
              (SELECT COUNT(*) FROM books) AS books_count,
              (SELECT COUNT(*) FROM reading_state) AS reading_state_count,
              (SELECT COUNT(*) FROM sync_queue) AS sync_queue_count`,
          )
          .get(),
      ).toEqual({
        books_count: 0,
        reading_state_count: 0,
        sync_queue_count: 0,
      });
    } finally {
      raw.close();
    }
  });

  it.each([0, 1, 2])(
    'rolls back every progress write when task %i fails and preserves the prior retryable state after reopen',
    async (failAt) => {
      await seedDatabase();
      const baselineReading = await database.getReadingState(book.id);
      const baselineQueue = await database.getPendingSync(server.id);
      const baselineBook = (await database.getBooks(server.id))[0];

      getBridge().failTransactionAt(failAt);
      await expect(database.saveLocalProgress(book, 'new-cfi', '/new', 0.8)).rejects.toThrow(
        `injected transaction failure at ${failAt}`,
      );

      const reopened = await reopenDatabase();
      expect(await reopened.getReadingState(book.id)).toEqual(baselineReading);
      expect(await reopened.getPendingSync(server.id)).toEqual(baselineQueue);
      expect((await reopened.getBooks(server.id))[0]).toEqual(baselineBook);
    },
  );

  it('rolls back a failed completion transaction without losing its retryable queue row', async () => {
    await seedDatabase();
    const baselineReading = await database.getReadingState(book.id);
    const baselineQueue = await database.getPendingSync(server.id);
    const baselineBook = (await database.getBooks(server.id))[0];

    getBridge().failTransactionAt(2);
    await expect(database.markBookCompleted(book)).rejects.toThrow(
      'injected transaction failure at 2',
    );

    const reopened = await reopenDatabase();
    expect(await reopened.getReadingState(book.id)).toEqual(baselineReading);
    expect(await reopened.getPendingSync(server.id)).toEqual(baselineQueue);
    expect((await reopened.getBooks(server.id))[0]).toEqual(baselineBook);
  });

  it('rolls back a failed acknowledgement so the queue can be retried after reopen', async () => {
    await seedDatabase();
    const pending = (await database.getPendingSync(server.id))[0];
    const before = await database.getReadingState(book.id);
    expect(pending).toBeDefined();

    getBridge().failTransactionAt(1);
    await expect(
      database.confirmSync(
        book.id,
        '2026-01-02T00:00:00.000Z',
        pending!.revision,
        pending!.updatedAt,
      ),
    ).rejects.toThrow('injected transaction failure at 1');

    const reopened = await reopenDatabase();
    expect(await reopened.getReadingState(book.id)).toEqual(before);
    expect(await reopened.getPendingSync(server.id)).toEqual([pending]);

    await reopened.confirmSync(
      book.id,
      '2026-01-02T00:00:00.000Z',
      pending!.revision,
      pending!.updatedAt,
    );
    const afterRetry = await reopenDatabase();
    expect(await afterRetry.getPendingSync(server.id)).toEqual([]);
    expect(await afterRetry.getReadingState(book.id)).toMatchObject({
      pendingSync: false,
      syncedLocalUpdatedAt: pending!.updatedAt,
      serverUpdatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it('keeps pending SQLite progress ahead of a known remote snapshot', async () => {
    await seedDatabase();
    await database.saveLocalProgress(book, 'local-cfi', '/local', 0.4);
    const localProgress = (await database.getBooks(server.id))[0];
    expect(localProgress).toBeDefined();

    await database.reconcileBooks(server.id, [
      {
        ...book,
        title: 'Updated metadata',
        pagesRead: 0,
        lastReadAt: null,
        remoteProgressKnown: true,
      },
    ]);

    expect((await database.getBooks(server.id))[0]).toMatchObject({
      title: 'Updated metadata',
      pagesRead: localProgress!.pagesRead,
      lastReadAt: localProgress!.lastReadAt,
    });
    expect(await database.getPendingSync(server.id)).toHaveLength(1);
  });

  it('keeps progress acknowledged while an older catalog snapshot was in flight', async () => {
    await seedDatabase();
    await database.saveLocalProgress(book, 'local-cfi', '/local', 0.4);
    const pending = (await database.getPendingSync(server.id))[0]!;
    const startedAt = new Date(Date.parse(pending.updatedAt) + 1000).toISOString();
    const acknowledgedAt = new Date(Date.parse(startedAt) + 1000).toISOString();
    await database.confirmSync(book.id, acknowledgedAt, pending.revision, pending.updatedAt);
    expect(await database.getPendingSync(server.id)).toEqual([]);

    await database.reconcileBooks(server.id, [{ ...book, pagesRead: 0 }], {
      snapshotStartedAt: startedAt,
    });
    expect((await database.getBooks(server.id))[0]?.pagesRead).toBe(40);

    await database.reconcileBooks(server.id, [{ ...book, pagesRead: 60 }], {
      snapshotStartedAt: new Date(Date.parse(acknowledgedAt) + 1000).toISOString(),
    });
    expect((await database.getBooks(server.id))[0]?.pagesRead).toBe(60);
  });

  it('filters SQLite sync work by its owning server', async () => {
    const otherServer = { ...server, id: 'other', baseUrl: 'https://other.example.com' };
    const otherBook = { ...book, id: 'other:1:10', serverId: otherServer.id };
    await database.saveServer(server);
    await database.saveServer(otherServer);
    await database.reconcileBooks(server.id, [book]);
    await database.reconcileBooks(otherServer.id, [otherBook]);
    await database.saveLocalProgress(book, 'main-cfi', '/main', 0.2);
    await database.saveLocalProgress(otherBook, 'other-cfi', '/other', 0.8);

    expect(await database.getPendingSync(server.id)).toHaveLength(1);
    expect(await database.getPendingSync(otherServer.id)).toHaveLength(1);
    expect(await database.getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
    });
  });

  it('routes queued SQLite progress through refreshed book IDs', async () => {
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(book, 'local-cfi', '/local', 0.4);

    await database.reconcileBooks(server.id, [{ ...book, libraryId: 2, volumeId: 22 }]);

    const pending = (await database.getPendingSync(server.id))[0];
    expect(pending).toBeDefined();
    expect(JSON.parse(pending!.payload)).toMatchObject({
      libraryId: 2,
      seriesId: book.seriesId,
      volumeId: 22,
      chapterId: book.chapterId,
      pageNum: 40,
      bookScrollId: '/local',
    });
    expect((await database.getBooks(server.id))[0]).toMatchObject({
      libraryId: 2,
      volumeId: 22,
    });
  });

  it('clears native retry errors when a new local revision replaces the failed payload', async () => {
    await seedDatabase();
    const failed = (await database.getPendingSync(server.id))[0];
    expect(failed).toBeDefined();
    await database.markSyncFailure(book.id, 'expired key', failed!.revision, failed!.updatedAt);
    expect(await database.getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 1,
      lastError: 'expired key',
    });

    await database.saveLocalProgress(book, 'new-cfi', '/new', 0.75);

    expect(await database.getPendingSync(server.id)).toMatchObject([
      { revision: failed!.revision + 1 },
    ]);
    expect(await database.getSyncStatus(server.id)).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });
  });

  it('adopts a selected server location and clears only the displayed SQLite revision', async () => {
    await seedDatabase();
    const initial = await database.getReadingState(book.id);
    expect(initial?.syncRevision).toBe(1);
    const remote = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 80,
      bookScrollId: '/remote',
      lastModifiedUtc: '2026-01-02T00:00:00.000Z',
    };

    expect(
      await database.acceptRemoteProgress(
        book,
        remote,
        initial!.syncRevision!,
        initial!.localUpdatedAt,
      ),
    ).toBe(true);
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: '',
      xpath: '/remote',
      percentage: 0.8,
      pendingSync: false,
    });
    expect((await database.getBooks(server.id))[0]).toMatchObject({
      pagesRead: 80,
      lastReadAt: remote.lastModifiedUtc,
    });

    await database.saveLocalProgress(book, 'newer-cfi', '/newer', 0.9);
    expect(
      await database.acceptRemoteProgress(
        book,
        remote,
        initial!.syncRevision!,
        initial!.localUpdatedAt,
      ),
    ).toBe(false);
    expect(await database.getPendingSync(server.id)).toHaveLength(1);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'newer-cfi',
      pendingSync: true,
    });
  });

  it('keeps progress for removed books locally and resumes uploads when they return', async () => {
    await seedDatabase();
    await database.reconcileBooks(server.id, []);
    await database.saveLocalProgress(book, 'offline-cfi', '/offline', 0.5);

    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getSyncStatus(server.id)).toMatchObject({ pendingCount: 0 });
    expect(await database.getReadingState(book.id)).toMatchObject({ cfi: 'offline-cfi' });

    await database.reconcileBooks(server.id, [book]);
    expect(await database.getPendingSync(server.id)).toMatchObject([{ bookId: book.id }]);
  });

  it('marks and clears SQLite download metadata across reopen without touching other books', async () => {
    const sibling = { ...book, id: 'server:1:11', chapterId: 11, title: 'Sibling' };
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book, sibling]);

    await database.markDownloaded(book.id, 'books/server-1-10.epub', 4096);
    const afterMark = await reopenDatabase();
    expect(await afterMark.getBooks(server.id)).toEqual([
      expect.objectContaining({
        id: book.id,
        downloadPath: 'books/server-1-10.epub',
        downloadStatus: 'available',
        fileSize: 4096,
      }),
      expect.objectContaining({
        id: sibling.id,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      }),
    ]);

    await afterMark.removeDownload(book.id);
    const afterRemove = await reopenDatabase();
    expect(await afterRemove.getBooks(server.id)).toEqual([
      expect.objectContaining({
        id: book.id,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      }),
      expect.objectContaining({
        id: sibling.id,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      }),
    ]);
    const raw = getBridge().openDirect('turnleaf');
    try {
      const rawRow = raw
        .prepare('SELECT download_path, download_status, file_size FROM books WHERE id=?')
        .get(book.id);
      expect(rawRow).toEqual({
        download_path: null,
        download_status: 'none',
        file_size: null,
      });
    } finally {
      raw.close();
    }
  });

  it('normalizes zero-page remote progress to zero percent while storing raw server_page_num', async () => {
    const zeroPageBook = { ...book, pages: 0 };
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [zeroPageBook]);
    const remote = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 17,
      bookScrollId: '/zero',
      lastModifiedUtc: '2026-01-03T00:00:00.000Z',
    };

    expect(await database.saveRemoteProgress(zeroPageBook, remote, null)).toBe(true);
    expect(await database.getReadingState(zeroPageBook.id)).toMatchObject({
      cfi: '',
      xpath: '/zero',
      percentage: 0,
      pendingSync: false,
    });
    expect((await database.getBooks(server.id))[0]?.pagesRead).toBe(0);
    const raw = getBridge().openDirect('turnleaf');
    try {
      expect(
        raw
          .prepare('SELECT percentage, server_page_num FROM reading_state WHERE book_id=?')
          .get(zeroPageBook.id),
      ).toEqual({
        percentage: 0,
        server_page_num: 17,
      });
    } finally {
      raw.close();
    }
  });

  it('upgrades a populated version-1 database sequentially through version 7, preserving getBooks, syncRevision, and cascades', async () => {
    const updatedAt = '2026-01-01T00:00:00.000Z';
    const syncedBookId = 'server:1:11';
    const otherServerId = 'legacy-other';
    const otherBookId = 'legacy-other:2:20';

    const raw = getBridge().openDirect('turnleaf');
    try {
      const v1 = migrations.find((entry) => entry.version === 1)!;
      raw.exec(v1.statements);
      raw.exec('PRAGMA user_version = 1;');

      raw
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          server.id,
          server.displayName,
          server.baseUrl,
          server.credentialRef,
          '0.8.0',
          updatedAt,
        );
      raw
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          otherServerId,
          'Other server',
          'https://other.example.com',
          'other-cred',
          null,
          updatedAt,
        );

      const insertV1Book = raw.prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           description_html, cover_path, format, metadata_refreshed_at, download_path,
           download_status, file_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertV1Book.run(
        book.id,
        server.id,
        1,
        1,
        10,
        10,
        'Alpha Book',
        'Jane Roe',
        'Series A',
        '<p>Alpha summary</p>',
        null,
        'epub',
        updatedAt,
        'books/alpha.epub',
        'available',
        4096,
      );
      insertV1Book.run(
        syncedBookId,
        server.id,
        1,
        2,
        11,
        11,
        'Beta Book',
        null,
        null,
        null,
        null,
        'epub',
        updatedAt,
        null,
        'none',
        null,
      );
      insertV1Book.run(
        otherBookId,
        otherServerId,
        2,
        3,
        20,
        20,
        'Other Server Book',
        null,
        null,
        null,
        null,
        'epub',
        updatedAt,
        null,
        'none',
        null,
      );

      const insertV1Reading = raw.prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at,
           server_updated_at, pending_sync)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertV1Reading.run(book.id, 'legacy-cfi', '/legacy', 0.25, updatedAt, null, null, 1);
      insertV1Reading.run(
        syncedBookId,
        'synced-cfi',
        '/synced',
        0.5,
        updatedAt,
        updatedAt,
        updatedAt,
        0,
      );
      insertV1Reading.run(otherBookId, 'other-cfi', '/other', 0.1, updatedAt, null, null, 1);

      const insertV1Queue = raw.prepare(
        `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      insertV1Queue.run(book.id, '{"pageNum":25}', updatedAt, updatedAt);
      insertV1Queue.run(otherBookId, '{"pageNum":10}', updatedAt, updatedAt);

      const latestVersion = migrations.at(-1)!.version;
      for (const migration of migrations) {
        if (migration.version <= 1 || migration.version >= latestVersion) continue;
        raw.exec(migration.statements);
        raw.exec(`PRAGMA user_version = ${migration.version};`);
        if (migration.version === 2) {
          raw
            .prepare(
              'UPDATE books SET pages = 100, pages_read = 25, created_at = ?, last_read_at = ? WHERE id = ?',
            )
            .run(updatedAt, updatedAt, book.id);
        }
        if (migration.version === 3) {
          raw
            .prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)')
            .run('uiTheme', 'paper', updatedAt);
        }
        if (migration.version === 6) {
          raw.prepare('UPDATE sync_queue SET revision = 7 WHERE book_id = ?').run(book.id);
          raw.prepare('UPDATE sync_queue SET revision = 3 WHERE book_id = ?').run(otherBookId);
        }
      }
    } finally {
      raw.close();
    }

    const latestVersion = migrations.at(-1)!.version;
    const conn = await database.openDatabase();
    expect((await conn.getVersion()).version).toBe(latestVersion);

    const migratedBooks = await database.getBooks(server.id);
    expect(migratedBooks).toMatchObject([
      {
        id: book.id,
        serverId: server.id,
        libraryId: 1,
        seriesId: 1,
        volumeId: 10,
        chapterId: 10,
        title: 'Alpha Book',
        author: 'Jane Roe',
        series: 'Series A',
        descriptionHtml: '<p>Alpha summary</p>',
        format: 'epub',
        pages: 100,
        pagesRead: 25,
        createdAt: updatedAt,
        lastReadAt: updatedAt,
        downloadPath: 'books/alpha.epub',
        downloadStatus: 'available',
        fileSize: 4096,
        remoteAvailable: true,
      },
      {
        id: syncedBookId,
        serverId: server.id,
        libraryId: 1,
        seriesId: 2,
        volumeId: 11,
        chapterId: 11,
        title: 'Beta Book',
        author: null,
        series: null,
        descriptionHtml: null,
        format: 'epub',
        pages: 0,
        pagesRead: 0,
        createdAt: '',
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
        remoteAvailable: true,
      },
    ]);

    expect((await database.getReadingState(book.id))?.syncRevision).toBe(7);
    expect((await database.getReadingState(syncedBookId))?.syncRevision).toBe(0);
    expect((await database.getPreferences(['uiTheme'])).get('uiTheme')).toBe('paper');

    await database.saveLocalProgress(
      { ...book, title: 'Alpha Book', pages: 100 },
      'next-cfi',
      '/next',
      0.5,
    );
    expect(await database.getPendingSync(server.id)).toMatchObject([
      { bookId: book.id, revision: 8 },
    ]);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'next-cfi',
      syncRevision: 8,
      pendingSync: true,
    });

    // Updating server_config in place (e.g. API key rotation) must not cascade-delete child rows.
    await database.saveServer({ ...server, kavitaVersion: '0.8.4' });
    expect((await database.getServer())?.kavitaVersion).toBe('0.8.4');
    expect(await database.getBooks(server.id)).toHaveLength(2);
    expect(await database.getPendingSync(server.id)).toHaveLength(1);

    // Verify ON DELETE CASCADE from server_config -> books -> reading_state / sync_queue.
    await database.removeServer(otherServerId);
    expect(await database.getBooks(otherServerId)).toEqual([]);
    expect(await database.getReadingState(otherBookId)).toBeNull();
    expect(await database.getPendingSync(otherServerId)).toEqual([]);

    // Verify ON DELETE CASCADE directly from books -> reading_state / sync_queue.
    await conn.run('DELETE FROM books WHERE id = ?', [book.id]);
    expect(await database.getReadingState(book.id)).toBeNull();
    expect(await database.getPendingSync(server.id)).toEqual([]);
  });

  it('migrates a populated version-1 database directly through openDatabase()', async () => {
    const updatedAt = '2026-01-01T00:00:00.000Z';
    const raw = getBridge().openDirect('turnleaf');
    try {
      raw.exec(migrations[0]!.statements);
      raw.exec('PRAGMA user_version = 1;');
      raw
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(server.id, server.displayName, server.baseUrl, server.credentialRef, null, updatedAt);
      raw
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, format, metadata_refreshed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(book.id, server.id, 1, 1, 10, 10, 'Legacy V1 Book', 'epub', updatedAt);
      raw
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync)
           VALUES (?, ?, ?, ?, ?, 1)`,
        )
        .run(book.id, 'v1-cfi', '/v1', 0.3, updatedAt);
      raw
        .prepare(
          `INSERT INTO sync_queue (book_id, payload_json, created_at, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(book.id, '{"pageNum":30}', updatedAt, updatedAt);
    } finally {
      raw.close();
    }

    const conn = await database.openDatabase();
    expect((await conn.getVersion()).version).toBe(migrations.at(-1)!.version);
    expect(await database.getBooks(server.id)).toMatchObject([
      {
        id: book.id,
        title: 'Legacy V1 Book',
        pages: 0,
        pagesRead: 0,
        remoteAvailable: true,
      },
    ]);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'v1-cfi',
      syncRevision: 0,
      pendingSync: true,
    });

    await database.saveLocalProgress(book, 'v7-cfi', '/v7', 0.6);
    expect(await database.getPendingSync(server.id)).toMatchObject([
      { bookId: book.id, revision: 1 },
    ]);
  });

  it('retries an interrupted migration after reopening the same database file', async () => {
    const retrieveSpy = vi.spyOn(SQLiteConnection.prototype, 'retrieveConnection');
    getBridge().failTransactionAt(1);
    await expect(database.openDatabase()).rejects.toThrow('injected transaction failure at 1');
    expect(getBridge().isNativeHandleOpen('turnleaf')).toBe(false);

    const conn = await database.openDatabase();
    expect(conn).toBeInstanceOf(SQLiteDBConnection);
    expect(retrieveSpy).toHaveBeenCalledWith('turnleaf', false);
    await expect(database.saveServer(server)).resolves.toBeUndefined();
  });

  it('routes queued progress across changing book.id values and uploads replacement seriesId and chapterId via saveProgress', async () => {
    const { flushProgress } = await import('../sync/sync');
    const primaryServer = { ...server, id: 'primary' };
    const initialBook = {
      ...book,
      id: 'primary:42:100',
      serverId: 'primary',
      libraryId: 3,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'A Wizard of Earthsea',
      author: 'Ursula K. Le Guin',
      series: 'Earthsea Cycle',
      chapterKey: 'isbn:9780547773742',
    };
    await database.saveServer(primaryServer);
    await database.reconcileBooks('primary', [initialBook]);
    await database.saveLocalProgress(
      initialBook,
      'epubcfi(/6/6!/4/2)',
      '//body/DocFragment[3]/body/p[4]',
      0.35,
    );

    const firstPending = (await database.getPendingSync('primary'))[0]!;
    await database.markSyncFailure(
      initialBook.id,
      'Chapter 100 missing',
      firstPending.revision,
      firstPending.updatedAt,
    );

    const chapterRemap = await database.reconcileBooks('primary', [
      {
        ...initialBook,
        id: 'primary:42:101',
        volumeId: 421,
        chapterId: 101,
      },
    ]);
    expect(chapterRemap).toEqual(new Map([['primary:42:100', 'primary:42:101']]));

    const seriesRemap = await database.reconcileBooks('primary', [
      {
        ...initialBook,
        id: 'primary:43:102',
        libraryId: 4,
        seriesId: 43,
        volumeId: 430,
        chapterId: 102,
      },
    ]);
    expect(seriesRemap).toEqual(new Map([['primary:42:101', 'primary:43:102']]));
    expect(await database.getSyncStatus('primary')).toMatchObject({
      pendingCount: 1,
      failedCount: 0,
      lastError: null,
    });

    const saveProgress = vi.fn(async () => undefined);
    await flushProgress({ saveProgress } as unknown as KavitaClient, 'primary');

    expect(saveProgress).toHaveBeenCalledExactlyOnceWith({
      libraryId: 4,
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      pageNum: 35,
      bookScrollId: '//body/DocFragment[3]/body/p[4]',
    });
    expect(await database.getPendingSync('primary')).toEqual([]);
    expect(await database.getReadingState('primary:43:102')).toMatchObject({
      cfi: 'epubcfi(/6/6!/4/2)',
      pendingSync: false,
      syncRevision: 1,
    });
  });

  it('retains unmapped non-downloaded books with bookmarks or annotations and exposes hasLocalData', async () => {
    await database.saveServer(server);
    const bookmarkedOnly = {
      ...book,
      id: 'server:9:90',
      seriesId: 9,
      chapterId: 90,
      title: 'Bookmarked Book',
    };
    const annotatedOnly = {
      ...book,
      id: 'server:9:91',
      seriesId: 9,
      chapterId: 91,
      title: 'Annotated Book',
    };
    const untouched = {
      ...book,
      id: 'server:9:92',
      seriesId: 9,
      chapterId: 92,
      title: 'Untouched Book',
    };
    await database.reconcileBooks(server.id, [bookmarkedOnly, annotatedOnly, untouched]);
    await database.setPreference(
      `readerBookmarks:${bookmarkedOnly.id}`,
      '[{"id":"bm-1","cfi":"epubcfi(/6/2)","href":"ch1.xhtml","percentage":0.1,"label":"10%","savedAt":"2026-01-01T00:00:00.000Z"}]',
    );
    await database.setPreference(
      `readerAnnotations:${annotatedOnly.id}`,
      '[{"id":"an-1","cfi":"epubcfi(/6/4)","excerpt":"Passage","note":"Saved note","createdAt":"2026-01-01T00:00:00.000Z"}]',
    );

    await database.reconcileBooks(server.id, []);

    const saved = await database.getBooks(server.id);
    expect(saved.map((item) => item.id)).toEqual(['server:9:91', 'server:9:90']);
    expect(saved).toEqual([
      expect.objectContaining({
        id: 'server:9:91',
        remoteAvailable: false,
        downloadPath: null,
        hasLocalData: true,
      }),
      expect.objectContaining({
        id: 'server:9:90',
        remoteAvailable: false,
        downloadPath: null,
        hasLocalData: true,
      }),
    ]);
  });

  it('flags a 10-page, 150 KB downloaded EPUB upgraded in place to 25 pages as downloadOutdated and avoids 10 / 25 truncation', async () => {
    await database.saveServer(server);
    const originalEpub = {
      ...book,
      id: 'server:12:120',
      seriesId: 12,
      chapterId: 120,
      title: 'Expanded Edition',
      pages: 10,
      fileSize: 153_600,
    };
    await database.reconcileBooks(server.id, [originalEpub]);
    await database.markDownloaded(originalEpub.id, 'epubs/server-12-120.epub', 153_600, {
      downloadedBytes: 153_600,
      downloadedPages: 10,
    });

    expect((await database.getBooks(server.id))[0]).toMatchObject({
      downloadOutdated: false,
      downloadedBytes: 153_600,
      downloadedPages: 10,
      remoteFileSize: 153_600,
    });

    await database.reconcileBooks(server.id, [
      {
        ...originalEpub,
        pages: 25,
        fileSize: 235_520,
      },
    ]);

    const upgraded = (await database.getBooks(server.id))[0]!;
    expect(upgraded).toMatchObject({
      pages: 25,
      fileSize: 153_600,
      remoteFileSize: 235_520,
      downloadedBytes: 153_600,
      downloadedPages: 10,
      downloadOutdated: true,
    });

    // Navigating to the final spine item (spineIndex 9) of the 10-page local copy scales across 25 pages instead of truncating at 10 / 25
    await database.saveLocalProgress(
      upgraded,
      'epubcfi(/6/20!/4/2/1:0)',
      '//body/DocFragment[10]/body/p[1]',
      0.98,
      9,
    );

    const afterRead = (await database.getBooks(server.id))[0]!;
    expect(afterRead.pagesRead).toBe(24);
    const queued = (await database.getPendingSync(server.id))[0]!;
    expect(JSON.parse(queued.payload)).toMatchObject({
      chapterId: 120,
      pageNum: 24,
    });

    // Updating the local download clears downloadOutdated
    await database.markDownloaded(upgraded.id, 'epubs/server-12-120.epub', 235_520, {
      downloadedBytes: 235_520,
      downloadedPages: 25,
    });
    expect((await database.getBooks(server.id))[0]).toMatchObject({
      pages: 25,
      downloadedBytes: 235_520,
      downloadedPages: 25,
      downloadOutdated: false,
    });
  });

  it('passes PRAGMA foreign_key_check with zero errors and user_version = 8 across Migration 8, failed writes, and confirmSync reopen', async () => {
    await database.saveServer(server);
    const initial = {
      ...book,
      id: 'server:42:100',
      seriesId: 42,
      chapterId: 100,
      title: 'Integrity Check Book',
      chapterKey: 'isbn:9780000000088',
    };
    await database.reconcileBooks(server.id, [initial]);
    await database.saveLocalProgress(initial, 'epubcfi(/6/4)', '/body/p[1]', 0.3);
    await database.setPreference(`readerBookmarks:${initial.id}`, '[{"id":"bm-1"}]');

    // Inject failed lineage transaction write
    getBridge().failStatement(
      (statement) =>
        !statement.trimStart().toUpperCase().startsWith('SELECT') &&
        statement.includes('sync_queue'),
      Object.assign(new Error('SQLITE_IOERR: sync_queue'), { code: 'SQLITE_IOERR' }),
    );
    await expect(
      database.reconcileBooks(server.id, [
        { ...initial, id: 'server:43:102', seriesId: 43, chapterId: 102 },
      ]),
    ).rejects.toThrow('SQLITE_IOERR: sync_queue');

    // Succeed on retry, then confirmSync
    await database.reconcileBooks(server.id, [
      { ...initial, id: 'server:43:102', seriesId: 43, chapterId: 102 },
    ]);
    const pending = (await database.getPendingSync(server.id))[0]!;
    expect(pending.bookId).toBe('server:43:102');
    await database.confirmSync(
      pending.bookId,
      '2026-01-03T00:00:00.000Z',
      pending.revision,
      pending.updatedAt,
    );

    const reopened = await reopenDatabase();
    await reopened.openDatabase();
    const { versionRow, fkErrors } = withDirectDb((raw) => ({
      versionRow: raw.prepare('PRAGMA user_version').get() as { user_version: number } | undefined,
      fkErrors: raw.prepare('PRAGMA foreign_key_check').all(),
    }));

    expect(versionRow?.user_version).toBe(8);
    expect(fkErrors).toEqual([]);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(await reopened.getReadingState('server:43:102')).toMatchObject({
      cfi: 'epubcfi(/6/4)',
      pendingSync: false,
    });
  });

  it('serializes reads behind reconcileBooks so mid-transaction remote_available=0 is hidden', async () => {
    await seedDatabase();

    const captured: {
      pending?: ReturnType<typeof database.getPendingSync>;
      status?: ReturnType<typeof database.getSyncStatus>;
      books?: ReturnType<typeof database.getBooks>;
    } = {};
    getBridge().onTransactionTask(async (index) => {
      if (index !== 0) return;
      getBridge().onTransactionTask(null);
      captured.pending = database.getPendingSync(server.id);
      captured.status = database.getSyncStatus(server.id);
      captured.books = database.getBooks(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await database.reconcileBooks(server.id, [{ ...book, title: 'Refreshed during sync' }]);

    expect(captured.pending).toBeDefined();
    expect(await captured.pending).toMatchObject([{ bookId: book.id, revision: 1 }]);
    expect(await captured.status).toMatchObject({ pendingCount: 1, failedCount: 0 });
    expect(await captured.books).toMatchObject([
      { id: book.id, title: 'Refreshed during sync', remoteAvailable: true },
    ]);
  });

  it('hides uncommitted progress rows when saveLocalProgress rolls back mid-transaction', async () => {
    await seedDatabase();
    const baselineReading = await database.getReadingState(book.id);
    const baselineQueue = await database.getPendingSync(server.id);

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      queue?: ReturnType<typeof database.getPendingSync>;
    } = {};
    getBridge().failTransactionAt(2);
    getBridge().onTransactionTask(async (index) => {
      if (index !== 1) return;
      getBridge().onTransactionTask(null);
      captured.reading = database.getReadingState(book.id);
      captured.queue = database.getPendingSync(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await expect(
      database.saveLocalProgress(book, 'rolled-back-cfi', '/rolled-back', 0.8),
    ).rejects.toThrow('injected transaction failure at 2');

    expect(await captured.reading).toEqual(baselineReading);
    expect(await captured.queue).toEqual(baselineQueue);
    expect(await database.getServer()).toEqual(server);
  });

  it('prevents torn reads across reading_state and sync_queue during confirmSync', async () => {
    await seedDatabase();
    const pending = (await database.getPendingSync(server.id))[0]!;

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      queue?: ReturnType<typeof database.getPendingSync>;
    } = {};
    getBridge().onTransactionTask(async (index) => {
      if (index !== 0) return;
      getBridge().onTransactionTask(null);
      captured.reading = database.getReadingState(book.id);
      captured.queue = database.getPendingSync(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await database.confirmSync(
      book.id,
      '2026-01-02T00:00:00.000Z',
      pending.revision,
      pending.updatedAt,
    );

    expect(await captured.reading).toMatchObject({
      pendingSync: false,
      syncedLocalUpdatedAt: pending.updatedAt,
      serverUpdatedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(await captured.queue).toEqual([]);
  });

  it('keeps internal reads unqueued in saveRemoteProgress while serializing concurrent reads', async () => {
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    const remote = { ...book, pageNum: 41, bookScrollId: '/remote' };

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      books?: ReturnType<typeof database.getBooks>;
    } = {};
    getBridge().onTransactionTask(async (index) => {
      if (index !== 0) return;
      getBridge().onTransactionTask(null);
      captured.reading = database.getReadingState(book.id);
      captured.books = database.getBooks(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(await database.saveRemoteProgress(book, remote, null)).toBe(true);
    expect(await captured.reading).toMatchObject({
      xpath: '/remote',
      percentage: 0.41,
      pendingSync: false,
    });
    expect((await captured.books)?.[0]?.pagesRead).toBe(41);
  });

  it('keeps acceptRemoteProgress transaction and verification atomic ahead of queued reads and writes', async () => {
    await seedDatabase();
    const initial = (await database.getReadingState(book.id))!;
    const remote = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 80,
      bookScrollId: '/remote',
      lastModifiedUtc: '2026-01-02T00:00:00.000Z',
    };

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      queue?: ReturnType<typeof database.getPendingSync>;
      books?: ReturnType<typeof database.getBooks>;
      queuedLocalSave?: Promise<void>;
    } = {};
    getBridge().onTransactionTask(async (index) => {
      if (index !== 0) return;
      getBridge().onTransactionTask(null);
      captured.reading = database.getReadingState(book.id);
      captured.queue = database.getPendingSync(server.id);
      captured.books = database.getBooks(server.id);
      captured.queuedLocalSave = database.saveLocalProgress(book, 'newer-cfi', '/newer', 0.9);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      await database.acceptRemoteProgress(
        book,
        remote,
        initial.syncRevision!,
        initial.localUpdatedAt,
      ),
    ).toBe(true);

    expect(await captured.reading).toMatchObject({
      cfi: '',
      xpath: '/remote',
      percentage: 0.8,
      pendingSync: false,
    });
    expect(await captured.queue).toEqual([]);
    expect((await captured.books)?.[0]).toMatchObject({
      pagesRead: 80,
      lastReadAt: remote.lastModifiedUtc,
    });

    await captured.queuedLocalSave;
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'newer-cfi',
      pendingSync: true,
    });
  });

  function stubMockLocalStorage() {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => void store.clear(),
    };
    vi.stubGlobal('window', { localStorage: mockStorage });
    return { store, mockStorage };
  }

  it('clears the boot theme cache and serializes concurrent openDatabase calls across resetLocalDatabase', async () => {
    const { store } = stubMockLocalStorage();
    try {
      const { BOOT_THEME_STORAGE_KEY } = await import('../themes/themes');
      await seedDatabase();
      await database.setPreferences(
        new Map([
          ['uiTheme', 'eink'],
          ['uiMode', 'light'],
        ]),
      );
      expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(true);

      const [, reopenedConn] = await Promise.all([
        database.resetLocalDatabase(),
        database.openDatabase(),
      ]);

      expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
      expect(reopenedConn).toBeInstanceOf(SQLiteDBConnection);
      expect(getBridge().isNativeHandleOpen('turnleaf')).toBe(true);
      expect(await database.getServer()).toBeNull();
      expect(await database.getPreferences(['uiTheme', 'uiMode'])).toEqual(new Map());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('interleaves native progress writes with localStorage.clear(), removeServer, and resetLocalDatabase so no stale row survives and nothing is lost', async () => {
    const { store, mockStorage } = stubMockLocalStorage();
    const staleCompletedBook = {
      ...book,
      id: 'server:1:11',
      volumeId: 11,
      chapterId: 11,
      title: 'Completed Stale Book',
    };
    const staleRemote = { ...book, pageNum: 48, bookScrollId: '/stale-remote' };
    const keptServer = { ...server, id: 'kept-server', displayName: 'Kept server' };
    const keptBook = {
      ...book,
      id: 'kept-server:1:20',
      serverId: keptServer.id,
      volumeId: 20,
      chapterId: 20,
      title: 'Kept Book',
    };
    const freshServer = {
      ...server,
      id: 'fresh-server',
      displayName: 'Fresh server',
      lastConnectedAt: '2026-01-03T00:00:00.000Z',
    };
    const freshBook = {
      ...book,
      id: 'fresh-server:2:30',
      serverId: freshServer.id,
      libraryId: 2,
      seriesId: 3,
      volumeId: 30,
      chapterId: 30,
      title: 'Fresh Post-Reset Book',
    };

    try {
      const { BOOT_THEME_STORAGE_KEY } = await import('../themes/themes');
      await database.saveServer(server);
      await database.saveServer(keptServer);
      await database.reconcileBooks(server.id, [book, staleCompletedBook]);
      await database.reconcileBooks(keptServer.id, [keptBook]);
      await database.setPreferences(
        new Map([
          ['uiTheme', 'eink'],
          ['uiMode', 'light'],
        ]),
      );

      // Interleave localStorage.clear() with a single-key native preference update.
      mockStorage.clear();
      expect(store.size).toBe(0);
      await database.setPreference('uiTheme', 'cerberus');
      expect(JSON.parse(store.get(BOOT_THEME_STORAGE_KEY) ?? '{}')).toMatchObject({
        theme: 'cerberus',
        mode: 'light',
      });

      // Interleave removeServer with pre-remove, post-remove stale, and sibling-server writes.
      const [, , keptWrite, lateLocalAfterRemove, lateCompletedAfterRemove, lateRemoteAfterRemove] =
        await Promise.all([
          database.saveLocalProgress(book, 'stale-cfi', '/stale', 0.35, 1),
          database.removeServer(server.id),
          database.saveLocalProgress(keptBook, 'kept-cfi', '/kept', 0.45, 1),
          database.saveLocalProgress(book, 'late-after-remove', '/late-remove', 0.7, 1),
          database.markBookCompleted(staleCompletedBook),
          database.saveRemoteProgress(book, staleRemote, null),
          database.markDownloaded(book.id, 'books/orphan.epub', 1024),
        ]);
      expect(keptWrite).toBeUndefined();
      expect(lateLocalAfterRemove).toBeUndefined();
      expect(lateCompletedAfterRemove).toBeUndefined();
      expect(lateRemoteAfterRemove).toBe(false);
      expect(await database.getBooks(server.id)).toEqual([]);
      expect(await database.getReadingState(book.id)).toBeNull();
      expect(await database.getReadingState(staleCompletedBook.id)).toBeNull();
      expect(await database.getPendingSync(server.id)).toEqual([]);
      expect(await database.getReadingState(keptBook.id)).toMatchObject({
        cfi: 'kept-cfi',
        pendingSync: true,
      });

      // Capture a pre-reset SQLiteDBConnection handle, then fire unawaited writes before and after reset.
      const staleConn = await database.openDatabase();
      const preResetWrites = [
        database.saveServer(server),
        database.reconcileBooks(server.id, [book, staleCompletedBook]),
        database.saveLocalProgress(book, 'pre-reset-cfi', '/pre-reset', 0.42, 1),
        database.markBookCompleted(staleCompletedBook),
        database.setPreference('uiTheme', 'eink'),
      ];
      mockStorage.clear();
      const resetOp = database.resetLocalDatabase();
      const lateStaleRemoteAfterReset = database.saveRemoteProgress(book, staleRemote, null);
      const postResetWrites = [
        database.saveLocalProgress(book, 'late-post-reset-cfi', '/late-post-reset', 0.9, 1),
        database.markBookCompleted(staleCompletedBook),
        lateStaleRemoteAfterReset,
        database.saveServer(freshServer),
        database.reconcileBooks(freshServer.id, [freshBook]),
        database.saveLocalProgress(freshBook, 'post-reset-cfi', '/post-reset', 0.64, 2),
        database.setPreferences(
          new Map([
            ['uiTheme', 'pine'],
            ['uiMode', 'light'],
          ]),
        ),
      ];
      await Promise.all([...preResetWrites, resetOp, ...postResetWrites]);
      expect(await lateStaleRemoteAfterReset).toBe(false);

      // Stale pre-reset SQLiteDBConnection handles must not mutate or close the post-reset database.
      await expect(staleConn.close()).resolves.toBeUndefined();
      expect(getBridge().isNativeHandleOpen('turnleaf')).toBe(true);
      await expect(staleConn.run('DELETE FROM books WHERE id = ?', [freshBook.id])).rejects.toThrow(
        'resetLocalDatabase',
      );
      await expect(
        database.replaceBooksInTransaction(staleConn, server.id, [book]),
      ).rejects.toThrow('resetLocalDatabase');
      await expect(
        database.reconcileBooksInTransaction(staleConn, server.id, [book]),
      ).rejects.toThrow('resetLocalDatabase');

      const reopened = await reopenDatabase();
      expect(await reopened.getServer()).toEqual(freshServer);
      expect(await reopened.getBooks(server.id)).toEqual([]);
      expect(await reopened.getBooks(keptServer.id)).toEqual([]);
      expect(await reopened.getReadingState(book.id)).toBeNull();
      expect(await reopened.getReadingState(staleCompletedBook.id)).toBeNull();
      expect(await reopened.getReadingState(keptBook.id)).toBeNull();
      expect(await reopened.getPendingSync(server.id)).toEqual([]);
      expect(await reopened.getPendingSync(keptServer.id)).toEqual([]);

      expect(await reopened.getBooks(freshServer.id)).toMatchObject([
        { id: freshBook.id, pagesRead: 3, remoteAvailable: true },
      ]);
      expect(await reopened.getReadingState(freshBook.id)).toMatchObject({
        cfi: 'post-reset-cfi',
        xpath: '/post-reset',
        percentage: 0.64,
        pendingSync: true,
        syncRevision: 1,
      });
      const pending = await reopened.getPendingSync(freshServer.id);
      expect(pending).toHaveLength(1);
      expect(JSON.parse(pending[0]!.payload)).toMatchObject({
        chapterId: freshBook.chapterId,
        pageNum: 3,
        bookScrollId: '/post-reset',
      });
      expect(await reopened.getPreferences(['uiTheme', 'uiMode'])).toEqual(
        new Map([
          ['uiTheme', 'pine'],
          ['uiMode', 'light'],
        ]),
      );
      expect(JSON.parse(store.get(BOOT_THEME_STORAGE_KEY) ?? '{}')).toMatchObject({
        theme: 'pine',
        mode: 'light',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fences mid-transaction saveLocalProgress interleaved with localStorage.clear() and resetLocalDatabase', async () => {
    const { store, mockStorage } = stubMockLocalStorage();
    const freshServer = { ...server, id: 'after-mid-tx', displayName: 'After Mid-Tx Reset' };
    const freshBook = {
      ...book,
      id: 'after-mid-tx:1:99',
      serverId: freshServer.id,
      chapterId: 99,
      title: 'Saved After Mid-Transaction Reset',
    };

    try {
      const { BOOT_THEME_STORAGE_KEY } = await import('../themes/themes');
      await seedDatabase();
      await database.setPreferences(
        new Map([
          ['uiTheme', 'eink'],
          ['uiMode', 'dark'],
        ]),
      );

      let queuedDuringTx: Promise<unknown> | null = null;
      getBridge().onTransactionTask(async (index) => {
        if (index !== 1) return;
        getBridge().onTransactionTask(null);
        mockStorage.clear();
        const resetPromise = database.resetLocalDatabase();
        const afterReset = Promise.all([
          database.saveLocalProgress(book, 'late-after-mid-tx', '/late', 0.91, 2),
          database.saveServer(freshServer),
          database.reconcileBooks(freshServer.id, [freshBook]),
          database.saveLocalProgress(freshBook, 'after-cfi', '/after', 0.52, 1),
        ]);
        queuedDuringTx = Promise.all([resetPromise, afterReset]);
      });

      await database.saveLocalProgress(book, 'in-flight-cfi', '/in-flight', 0.88, 2);
      expect(queuedDuringTx).not.toBeNull();
      await queuedDuringTx;

      const reopened = await reopenDatabase();
      expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
      expect(await reopened.getServer()).toEqual(freshServer);
      expect(await reopened.getBooks(server.id)).toEqual([]);
      expect(await reopened.getReadingState(book.id)).toBeNull();
      expect(await reopened.getPendingSync(server.id)).toEqual([]);
      expect(await reopened.getReadingState(freshBook.id)).toMatchObject({
        cfi: 'after-cfi',
        xpath: '/after',
        percentage: 0.52,
        pendingSync: true,
        syncRevision: 1,
      });
      expect(await reopened.getPendingSync(freshServer.id)).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('redirects concurrent saveLocalProgress calls queued with a stale book.id during reconcileBooks to the remapped row', async () => {
    const primaryServer = { ...server, id: 'primary' };
    const initialBook = {
      ...book,
      id: 'primary:42:100',
      serverId: 'primary',
      libraryId: 3,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'The Tombs of Atuan',
      author: 'Ursula K. Le Guin',
      series: 'Earthsea Cycle',
      pages: 200,
      chapterKey: 'isbn:9780689845369',
    };
    await database.saveServer(primaryServer);
    await database.reconcileBooks('primary', [initialBook]);
    await database.saveLocalProgress(initialBook, 'epubcfi(/6/4)', '/body/p[1]', 0.2);

    let concurrentSave: Promise<void> | undefined;
    getBridge().onTransactionTask(async (index) => {
      if (index !== 0) return;
      getBridge().onTransactionTask(null);
      // Reader turns a page with the pre-remap BookRecord while reconcileBooks is mid-transaction
      concurrentSave = database.saveLocalProgress(
        initialBook,
        'epubcfi(/6/14)',
        '//body/DocFragment[7]/body/p[3]',
        0.75,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const remapped = await database.reconcileBooks('primary', [
      {
        ...initialBook,
        id: 'primary:43:102',
        libraryId: 5,
        seriesId: 43,
        volumeId: 430,
        chapterId: 102,
      },
    ]);
    expect(remapped).toEqual(new Map([['primary:42:100', 'primary:43:102']]));
    expect(concurrentSave).toBeDefined();
    await concurrentSave;

    expect(await database.getReadingState('primary:42:100')).toBeNull();
    expect(await database.getReadingState('primary:43:102')).toMatchObject({
      cfi: 'epubcfi(/6/14)',
      xpath: '//body/DocFragment[7]/body/p[3]',
      percentage: 0.75,
      pendingSync: true,
      syncRevision: 2,
    });
    const pending = await database.getPendingSync('primary');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.bookId).toBe('primary:43:102');
    expect(JSON.parse(pending[0]!.payload)).toMatchObject({
      libraryId: 5,
      seriesId: 43,
      volumeId: 430,
      chapterId: 102,
      pageNum: 150,
      bookScrollId: '//body/DocFragment[7]/body/p[3]',
    });
    expect(withDirectDb((raw) => raw.prepare('PRAGMA foreign_key_check').all())).toEqual([]);
  });

  it('redirects stale-ID markDownloaded to remapped rows and prunes only unretained removed books on removeDownload', async () => {
    const primaryServer = { ...server, id: 'primary' };
    const downloadable = {
      ...book,
      id: 'primary:42:100',
      serverId: 'primary',
      seriesId: 42,
      chapterId: 100,
      title: 'A Wizard of Earthsea',
      author: 'Ursula K. Le Guin',
      pages: 180,
      fileSize: 200_000,
      remoteFileSize: 200_000,
      chapterKey: 'isbn:9780547773742',
    };
    const annotatedVanished = {
      ...book,
      id: 'primary:77:700',
      serverId: 'primary',
      seriesId: 77,
      chapterId: 700,
      title: 'Tehanu',
      author: 'Ursula K. Le Guin',
      pages: 250,
      downloadPath: 'books/tehanu.epub',
      downloadStatus: 'available',
      fileSize: 300_000,
      remoteFileSize: 300_000,
      downloadedBytes: 300_000,
      downloadedPages: 250,
      chapterKey: 'isbn:9780689845376',
    };
    await database.saveServer(primaryServer);
    await database.reconcileBooks('primary', [downloadable, annotatedVanished]);
    await database.setPreference(
      `readerAnnotations:${annotatedVanished.id}`,
      '[{"id":"ann-1","cfi":"epubcfi(/6/4)","text":"Tenar","note":"Saved","createdAt":"2026-09-01T00:00:00.000Z"}]',
    );

    // Remap primary:42:100 -> primary:42:101 and drop primary:77:700 from remote catalog
    const remapped = await database.reconcileBooks('primary', [
      {
        ...downloadable,
        id: 'primary:42:101',
        chapterId: 101,
        pages: 210,
        fileSize: 240_000,
        remoteFileSize: 240_000,
      },
    ]);
    expect(remapped).toEqual(new Map([['primary:42:100', 'primary:42:101']]));

    // Stale-ID markDownloaded from an in-flight download updates primary:42:101
    await database.markDownloaded('primary:42:100', 'books/earthsea.epub', 200_000, {
      downloadedBytes: 200_000,
      downloadedPages: 180,
    });
    const afterMark = await database.getBooks('primary');
    expect(afterMark.find((b) => b.id === 'primary:42:101')).toMatchObject({
      downloadPath: 'books/earthsea.epub',
      downloadStatus: 'available',
      downloadedBytes: 200_000,
      downloadedPages: 180,
      downloadOutdated: true,
    });

    // Make primary:42:101 vanish remotely as well (retained only by its download), then remove both downloads
    await database.reconcileBooks('primary', []);
    await database.removeDownload('primary:42:101');
    await database.removeDownload(annotatedVanished.id);

    const remaining = await database.getBooks('primary');
    expect(remaining.map((b) => b.id)).toEqual([annotatedVanished.id]);
    expect(remaining[0]).toMatchObject({
      id: annotatedVanished.id,
      remoteAvailable: false,
      downloadPath: null,
      downloadStatus: 'none',
      hasLocalData: true,
    });
    expect(withDirectDb((raw) => raw.prepare('PRAGMA foreign_key_check').all())).toEqual([]);
  });

  it('upgrades a populated v7 SQLite file (including pre-existing remote_file_size) idempotently to v8 during openDatabase and syncs remapped progress', async () => {
    const ts = '2026-08-15T00:00:00.000Z';
    withDirectDb((seeded) => {
      for (const migration of migrations.slice(0, 7)) {
        seeded.exec(migration.statements);
        seeded.exec(`PRAGMA user_version = ${migration.version};`);
      }
      seeded.exec('ALTER TABLE books ADD COLUMN remote_file_size INTEGER;');
      seeded
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(server.id, server.displayName, server.baseUrl, server.credentialRef, null, ts);
      seeded
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
             pages, pages_read, created_at, last_read_at, remote_available, remote_file_size)
            VALUES ('server:42:100', ?, 1, 42, 10, 100, 'Earthsea', 'Ursula K. Le Guin', 'Earthsea Cycle',
             NULL, 'epub', ?, 'books/earthsea-1.epub', 'available', 220000,
             200, 90, ?, ?, 1, 220000)`,
        )
        .run(server.id, ts, ts, ts);
      seeded
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
            VALUES ('server:42:100', 'epubcfi(/6/4)', '/body/p[9]', 0.45, ?, 1, 2)`,
        )
        .run(ts);
      seeded
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, created_at, updated_at, revision)
            VALUES ('server:42:100', ?, ?, ?, 2)`,
        )
        .run(
          JSON.stringify({
            libraryId: 1,
            seriesId: 42,
            volumeId: 10,
            chapterId: 100,
            pageNum: 90,
            bookScrollId: '/body/p[9]',
          }),
          ts,
          ts,
        );
    });

    const { flushProgress } = await import('../sync/sync');
    const remapped = await database.reconcileBooks(server.id, [
      {
        ...book,
        id: 'server:42:101',
        seriesId: 42,
        volumeId: 10,
        chapterId: 101,
        title: 'Earthsea',
        author: 'Ursula K. Le Guin',
        series: 'Earthsea Cycle',
        pages: 240,
        pagesRead: 0,
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 260000,
        remoteFileSize: 260000,
        chapterKey: 'isbn:9780547773742',
      },
    ]);
    expect(remapped).toEqual(new Map([['server:42:100', 'server:42:101']]));

    const uploaded: unknown[] = [];
    const client = {
      saveProgress: vi.fn(async (payload: unknown) => {
        uploaded.push(payload);
      }),
    } as unknown as KavitaClient;
    await flushProgress(client, server.id);

    expect(uploaded).toEqual([
      expect.objectContaining({
        seriesId: 42,
        chapterId: 101,
        pageNum: 90,
        bookScrollId: '/body/p[9]',
      }),
    ]);

    const { columns, rawRow, versionRow, fkErrors } = withDirectDb((raw) => ({
      columns: (raw.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>).map(
        (col) => col.name,
      ),
      rawRow: raw
        .prepare(
          `SELECT remote_file_size, downloaded_bytes, downloaded_pages, chapter_key
           FROM books WHERE id='server:42:101'`,
        )
        .get(),
      versionRow: raw.prepare('PRAGMA user_version').get() as {
        user_version: number;
      },
      fkErrors: raw.prepare('PRAGMA foreign_key_check').all(),
    }));
    expect(columns).toEqual([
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
    ]);
    expect(rawRow).toEqual({
      remote_file_size: 260000,
      downloaded_bytes: 220000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780547773742',
    });
    expect(versionRow.user_version).toBe(8);
    expect(fkErrors).toEqual([]);
  });

  it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
    'normalizes zoneless and sentinel timestamps across SQLite progress and reconciliation in %s',
    async (timeZone) => {
      const previousTz = process.env.TZ;
      process.env.TZ = timeZone;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-07T10:30:00.000Z'));
      try {
        const unreadSibling = {
          ...book,
          id: 'server:1:11',
          chapterId: 11,
          title: 'Sibling',
          pagesRead: 0,
          lastReadAt: '0001-01-01T00:00:00',
        };
        await database.saveServer(server);
        await database.reconcileBooks(server.id, [
          { ...book, pagesRead: 15, lastReadAt: '2026-09-07T10:00:00.1234567' },
          unreadSibling,
        ]);

        expect(await database.getBooks(server.id)).toMatchObject([
          { id: book.id, pagesRead: 15, lastReadAt: '2026-09-07T10:00:00.123Z' },
          { id: unreadSibling.id, pagesRead: 0, lastReadAt: null },
        ]);

        // Save zoneless 7-tick remote progress and verify canonical UTC storage and reconciliation.
        expect(
          await database.saveRemoteProgress(
            book,
            {
              libraryId: 1,
              seriesId: 1,
              volumeId: 10,
              chapterId: 10,
              pageNum: 48,
              bookScrollId: '/remote/48',
              lastModifiedUtc: '2026-09-07T11:00:00.7654321',
            },
            null,
          ),
        ).toBe(true);
        expect(await database.getReadingState(book.id)).toMatchObject({
          serverUpdatedAt: '2026-09-07T11:00:00.765Z',
        });
        expect((await database.getBooks(server.id)).find((b) => b.id === book.id)).toMatchObject({
          pagesRead: 48,
          lastReadAt: '2026-09-07T11:00:00.765Z',
        });

        // Older in-flight snapshot keeps 48; newer snapshot applies 65 in both UTC-8 and UTC+9.
        await database.reconcileBooks(
          server.id,
          [{ ...book, pagesRead: 10, lastReadAt: '2026-09-07T09:00:00' }],
          { preserveMissing: true, snapshotStartedAt: '2026-09-07T10:59:00.000Z' },
        );
        expect((await database.getBooks(server.id)).find((b) => b.id === book.id)?.pagesRead).toBe(
          48,
        );

        await database.reconcileBooks(
          server.id,
          [{ ...book, pagesRead: 65, lastReadAt: '2026-09-07T12:00:00' }],
          { preserveMissing: true, snapshotStartedAt: '2026-09-07T11:05:00.000Z' },
        );
        expect((await database.getBooks(server.id)).find((b) => b.id === book.id)).toMatchObject({
          pagesRead: 65,
          lastReadAt: '2026-09-07T12:00:00.000Z',
        });

        // Accepting unread remote progress with 0001-01-01 clears last_read_at to null and sets server_updated_at to now.
        await database.saveLocalProgress(unreadSibling, 'local-cfi', '/local/5', 0.05);
        const pendingSibling = (await database.getReadingState(unreadSibling.id))!;
        expect(
          await database.acceptRemoteProgress(
            unreadSibling,
            {
              libraryId: 1,
              seriesId: 1,
              volumeId: 10,
              chapterId: 11,
              pageNum: 0,
              bookScrollId: null,
              lastModifiedUtc: '0001-01-01T00:00:00',
            },
            pendingSibling.syncRevision!,
            pendingSibling.localUpdatedAt,
          ),
        ).toBe(true);
        const adoptedSibling = await database.getReadingState(unreadSibling.id);
        expect(adoptedSibling?.serverUpdatedAt).toMatch(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        );
        expect(
          (await database.getBooks(server.id)).find((b) => b.id === unreadSibling.id),
        ).toMatchObject({
          pagesRead: 0,
          lastReadAt: null,
        });

        // Legacy unnormalized SQLite columns normalize on read and lineage remaps without a schema migration.
        withDirectDb((raw) => {
          raw
            .prepare('UPDATE books SET last_read_at=? WHERE id=?')
            .run('2026-09-07T13:45:00.1234567', book.id);
          raw
            .prepare('UPDATE books SET last_read_at=? WHERE id=?')
            .run('0001-01-01T00:00:00', unreadSibling.id);
          raw
            .prepare('UPDATE reading_state SET server_updated_at=? WHERE book_id=?')
            .run('2026-09-07T13:45:00', book.id);
          raw
            .prepare('UPDATE reading_state SET server_updated_at=? WHERE book_id=?')
            .run('0001-01-01T00:00:00', unreadSibling.id);
        });

        expect(await database.getBooks(server.id)).toMatchObject([
          { id: book.id, lastReadAt: '2026-09-07T13:45:00.123Z' },
          { id: unreadSibling.id, lastReadAt: null },
        ]);
        expect(await database.getBookById(book.id)).toMatchObject({
          id: book.id,
          lastReadAt: '2026-09-07T13:45:00.123Z',
        });
        expect(await database.getBookById(unreadSibling.id)).toMatchObject({
          id: unreadSibling.id,
          lastReadAt: null,
        });
        expect(await database.getReadingState(book.id)).toMatchObject({
          serverUpdatedAt: '2026-09-07T13:45:00.000Z',
        });
        expect(await database.getReadingState(unreadSibling.id)).toMatchObject({
          serverUpdatedAt: null,
        });

        // Lineage remap with incoming 0001-01-01 sentinel preserves existing progress and normalized read date.
        const remapped = await database.reconcileBooks(server.id, [
          {
            ...book,
            id: 'server:1:100',
            chapterId: 100,
            pagesRead: 0,
            lastReadAt: '0001-01-01T00:00:00',
          },
          unreadSibling,
        ]);
        expect(remapped).toEqual(new Map([[book.id, 'server:1:100']]));
        expect(await database.getBookById('server:1:100')).toMatchObject({
          id: 'server:1:100',
          pagesRead: 65,
          lastReadAt: '2026-09-07T13:45:00.123Z',
        });

        // End-to-end API parsing + SQLite reconciliation: preserve leap dates and explicit offsets,
        // reject February 30 without rolling forward or wiping prior read dates, and honor unread sentinels.
        const [apiSeries] = normalizeSeriesPage([{ id: 42, libraryId: 1, format: 3, pages: 120 }]);
        const initialMapped = mapSeriesToBooks(
          server.id,
          apiSeries!,
          normalizeSeriesDetail({
            chapters: [
              {
                id: 201,
                volumeId: 42,
                pages: 120,
                pagesRead: 30,
                lastReadingProgressUtc: '2024-02-29T14:30:00.1234567',
                files: [{ id: 201, format: 3, bytes: 2048 }],
              },
              {
                id: 202,
                volumeId: 42,
                pages: 120,
                pagesRead: 40,
                lastReadingProgressUtc: '2024-03-01T01:45:00+02:00',
                files: [{ id: 202, format: 3, bytes: 2048 }],
              },
              {
                id: 203,
                volumeId: 42,
                pages: 120,
                pagesRead: 12,
                lastReadingProgressUtc: '2026-02-30T10:00:00Z',
                files: [{ id: 203, format: 3, bytes: 2048 }],
              },
            ],
          }),
        );
        await database.reconcileBooks(server.id, initialMapped);
        expect(await database.getBookById('server:42:201')).toMatchObject({
          pagesRead: 30,
          lastReadAt: '2024-02-29T14:30:00.123Z',
        });
        expect(await database.getBookById('server:42:202')).toMatchObject({
          pagesRead: 40,
          lastReadAt: '2024-02-29T23:45:00.000Z',
        });
        expect(await database.getBookById('server:42:203')).toMatchObject({
          pagesRead: 12,
          lastReadAt: null,
        });

        const followupMapped = mapSeriesToBooks(
          server.id,
          apiSeries!,
          normalizeSeriesDetail({
            chapters: [
              {
                id: 201,
                volumeId: 42,
                pages: 120,
                pagesRead: 35,
                lastReadingProgressUtc: '2026-02-30T10:00:00',
                files: [{ id: 201, format: 3, bytes: 2048 }],
              },
              {
                id: 202,
                volumeId: 42,
                pages: 120,
                pagesRead: 0,
                lastReadingProgressUtc: '0001-01-01T00:00:00',
                files: [{ id: 202, format: 3, bytes: 2048 }],
              },
            ],
          }),
        );
        await database.reconcileBooks(server.id, followupMapped);
        expect(await database.getBookById('server:42:201')).toMatchObject({
          pagesRead: 35,
          lastReadAt: '2024-02-29T14:30:00.123Z',
        });
        expect(await database.getBookById('server:42:202')).toMatchObject({
          pagesRead: 0,
          lastReadAt: null,
        });
      } finally {
        vi.useRealTimers();
        if (previousTz === undefined) delete process.env.TZ;
        else process.env.TZ = previousTz;
      }
    },
  );

  it('commits rotated server_config, durable staleCredentialRefs, and replaced-server cleanup atomically in SQLite and rolls back on failure', async () => {
    await seedDatabase();
    await database.setPreferences(
      new Map([
        ['uiTheme', 'eink'],
        [`readerBookmarks:${book.id}`, '[{"cfi":"epubcfi(/6/2)"}]'],
      ]),
    );

    const rotatedServer = {
      ...server,
      id: 'server_rotated',
      baseUrl: 'https://replacement.example',
      credentialRef: 'cred-rotated',
      lastConnectedAt: '2026-09-02T00:00:00.000Z',
    };

    // Inject mid-transaction failure while persisting staleCredentialRefs / deleting replaced server
    getBridge().failTransactionAt(2);
    await expect(
      database.saveServer(rotatedServer, {
        staleCredentialRefs: [server.credentialRef],
        replaceServerId: server.id,
      }),
    ).rejects.toThrow('injected transaction failure at 2');

    // Entire rotation rolled back: original server, queued progress, books, and preferences remain intact
    expect(await database.getServer()).toEqual(server);
    expect((await database.getBooks(server.id)).length).toBe(1);
    expect((await database.getPendingSync(server.id)).length).toBe(1);
    const rolledBackPrefs = await database.getPreferences([
      'staleCredentialRefs',
      `readerBookmarks:${book.id}`,
    ]);
    expect(rolledBackPrefs.has('staleCredentialRefs')).toBe(false);
    expect(rolledBackPrefs.get(`readerBookmarks:${book.id}`)).toBe('[{"cfi":"epubcfi(/6/2)"}]');

    // Commit succeeds atomically: old credentialRef is durably persisted at the exact saveServer commit
    await database.saveServer(rotatedServer, {
      staleCredentialRefs: [server.credentialRef, rotatedServer.credentialRef],
      replaceServerId: server.id,
    });

    const reopened = await reopenDatabase();
    expect(await reopened.getServer()).toEqual(rotatedServer);
    expect(await reopened.getBooks(server.id)).toEqual([]);
    expect(await reopened.getBooks(rotatedServer.id)).toEqual([]);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(await reopened.getReadingState(book.id)).toBeNull();
    const committedPrefs = await reopened.getPreferences([
      'uiTheme',
      'staleCredentialRefs',
      `readerBookmarks:${book.id}`,
    ]);
    expect(committedPrefs.get('uiTheme')).toBe('eink');
    expect(committedPrefs.get('staleCredentialRefs')).toBe(JSON.stringify([server.credentialRef]));
    expect(committedPrefs.has(`readerBookmarks:${book.id}`)).toBe(false);

    // Persist pendingServerIdentityGate atomically in SQLite; rollback leaves gate unset on mid-transaction failure
    getBridge().failTransactionAt(2);
    await expect(
      reopened.saveServer(
        { ...rotatedServer, baseUrl: 'https://replacement.example/kavita' },
        {
          serverIdentityBinding: '{"serverId":"server_rotated","accountKey":"1:reader"}',
          pendingIdentityGate: '{"serverId":"server_rotated","expectedAccountKey":"1:reader"}',
        },
      ),
    ).rejects.toThrow('injected transaction failure at 2');
    expect(await reopened.getServer()).toEqual(rotatedServer);
    expect(
      (await reopened.getPreferences(['pendingServerIdentityGate'])).has(
        'pendingServerIdentityGate',
      ),
    ).toBe(false);

    await reopened.saveServer(
      { ...rotatedServer, baseUrl: 'https://replacement.example/kavita' },
      {
        serverIdentityBinding: '{"serverId":"server_rotated","accountKey":"1:reader"}',
        pendingIdentityGate: '{"serverId":"server_rotated","expectedAccountKey":"1:reader"}',
      },
    );
    const gatePrefs = await reopened.getPreferences([
      'serverIdentityBinding',
      'pendingServerIdentityGate',
    ]);
    expect(gatePrefs.get('serverIdentityBinding')).toBe(
      '{"serverId":"server_rotated","accountKey":"1:reader"}',
    );
    expect(gatePrefs.get('pendingServerIdentityGate')).toBe(
      '{"serverId":"server_rotated","expectedAccountKey":"1:reader"}',
    );

    await reopened.removeServer(rotatedServer.id);
    expect(
      (await reopened.getPreferences(['serverIdentityBinding', 'pendingServerIdentityGate'])).size,
    ).toBe(0);
    expect(withDirectDb((raw) => raw.prepare('PRAGMA foreign_key_check').all())).toEqual([]);
  });

  it('enforces saveServer CAS against stale writers and fences resetLocalDatabase through nativeTransactionQueue and databaseEpoch', async () => {
    await seedDatabase();

    const replacementServer = {
      ...server,
      id: 'server_next',
      baseUrl: 'https://next.example.com',
      credentialRef: 'cred-next',
    };
    await database.saveServer(replacementServer, {
      replaceServerId: server.id,
      expectedCurrentServerId: server.id,
      expectedCurrentCredentialRef: server.credentialRef,
    });
    expect(await database.getServer()).toEqual(replacementServer);

    // Stale refresh writer targeting the superseded server/credential must reject with ServerCasMismatchError
    await expect(
      database.saveServer(server, {
        serverIdentityBinding: '{"serverId":"server","accountKey":"1:alice"}',
        pendingIdentityGate: null,
        expectedCurrentServerId: server.id,
        expectedCurrentCredentialRef: server.credentialRef,
      }),
    ).rejects.toBeInstanceOf(database.ServerCasMismatchError);
    expect(await database.getServer()).toEqual(replacementServer);

    // Fence resetLocalDatabase against a queued native write holding an older connection epoch
    let releaseBlockingTask!: () => void;
    const enteredBlockingTask = new Promise<void>((resolve) => {
      getBridge().onTransactionTask(async (index: number) => {
        if (index === 0) {
          getBridge().onTransactionTask(null);
          resolve();
          await new Promise<void>((done) => {
            releaseBlockingTask = done;
          });
        }
      });
    });

    const replacementBook = {
      ...book,
      id: `${replacementServer.id}:1:10`,
      serverId: replacementServer.id,
    };
    const blockingReconcile = database.reconcileBooks(replacementServer.id, [replacementBook]);
    await enteredBlockingTask;

    // Queue a second write BEFORE resetLocalDatabase starts, plus resetLocalDatabase itself
    const staleWriteAfterBlocking = database.setPreference('staleEpochPref', 'must-not-land');
    const resetPromise = database.resetLocalDatabase();

    releaseBlockingTask();
    await blockingReconcile;
    await resetPromise;

    // Wait if staleWriteAfterBlocking ran before reset (in queue order) vs a write captured on old db handle after reset
    await staleWriteAfterBlocking.catch(() => {});

    // Fresh database opened after resetLocalDatabase is completely empty
    expect(await database.getServer()).toBeNull();
    expect(await database.getBooks(replacementServer.id)).toEqual([]);
    expect((await database.getPreferences(['staleEpochPref'])).has('staleEpochPref')).toBe(false);
  });
});
