// @vitest-environment node

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KavitaClient } from '../kavita/client';
import { mapSeriesToBooks, partitionSeriesDelta, toSeriesFingerprint } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';
import type { KavitaSeries } from '../kavita/types';
import { resolveContinueReading } from '../library/continue-reading';
import { createSqliteTestAdapter } from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';

const native = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios',
  enforceNativePluginContracts: false,
  hasRegisteredConnection: false,
  createConnectionCalls: 0,
  retrieveConnectionCalls: 0,
  closeConnectionCalls: 0,
  deletedIosSidecars: [] as string[],
  databasePath: '',
  database: null as DatabaseSync | null,
  isOpen: false,
  failPragmaContains: null as string | null,
  failTransactionAt: null as number | null,
  failStatementMatching: null as string | null,
  onTransactionTask: null as ((index: number) => void | Promise<void>) | null,
  beforeQuery: null as ((statement: string) => void | Promise<void>) | null,
  beforeCreateConnection: null as (() => void | Promise<void>) | null,
  beforeOpenDatabase: null as (() => void | Promise<void>) | null,
  beforeDeleteDatabase: null as (() => void | Promise<void>) | null,
  createAdapter: null as (() => unknown) | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isNativePlatform: () => true,
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: {
    Data: 'DATA',
    Documents: 'DOCUMENTS',
  },
  Filesystem: {
    deleteFile: async ({ path, directory }: { path: string; directory?: string }) => {
      if (directory === undefined) {
        const targetPath = fileURLToPath(path);
        if (!existsSync(targetPath)) {
          throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
        }
        rmSync(targetPath, { force: true });
        return;
      }
      if (directory !== 'DOCUMENTS') {
        throw new Error(`Unexpected directory ${String(directory)}`);
      }
      native.deletedIosSidecars.push(path);
      const suffix = path.startsWith('turnleafSQLite.db')
        ? path.slice('turnleafSQLite.db'.length)
        : null;
      const targetPath =
        suffix !== null
          ? `${native.databasePath}${suffix}`
          : join(dirname(native.databasePath), path);
      if (!existsSync(targetPath)) {
        throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
      }
      rmSync(targetPath, { force: true });
    },
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    isDatabase: async () => ({ result: existsSync(native.databasePath) }),
    deleteDatabase: async () => {
      if (native.enforceNativePluginContracts && !native.hasRegisteredConnection) {
        throw new Error(
          native.platform === 'ios'
            ? 'Connection to turnleaf not available'
            : 'No available connection for database turnleaf',
        );
      }
      await native.beforeDeleteDatabase?.();
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      rmSync(native.databasePath, { force: true });
      if (native.enforceNativePluginContracts && native.platform === 'android') {
        for (const suffix of ['-wal', '-shm', '-journal']) {
          rmSync(`${native.databasePath}${suffix}`, { force: true });
        }
      }
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection && native.isOpen };
    }

    async isConnection(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection && native.isOpen };
    }

    async retrieveConnection(): Promise<unknown> {
      native.retrieveConnectionCalls += 1;
      await native.beforeCreateConnection?.();
      return native.createAdapter?.();
    }

    async createConnection(): Promise<unknown> {
      native.createConnectionCalls += 1;
      await native.beforeCreateConnection?.();
      native.hasRegisteredConnection = true;
      return native.createAdapter?.();
    }

    async closeConnection(): Promise<void> {
      native.closeConnectionCalls += 1;
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      native.hasRegisteredConnection = false;
    }
  },
}));

const server = testServer;
const book = createTestBook();

native.createAdapter = () => createSqliteTestAdapter(native);

async function importDatabase() {
  vi.resetModules();
  return import('./database');
}

async function reopenDatabase(database: Awaited<ReturnType<typeof importDatabase>>) {
  const connection = await database.openDatabase();
  await connection.close();
  return importDatabase();
}

async function seedDatabase(database: Awaited<ReturnType<typeof importDatabase>>) {
  await database.saveServer(server);
  await database.reconcileBooks(server.id, [book]);
  await database.saveLocalProgress(book, 'old-cfi', '/old', 0.25);
}

describe('native progress transactions against SQLite', () => {
  let directory = '';

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'turnleaf-r2-'));
    native.platform = 'android';
    native.enforceNativePluginContracts = false;
    native.hasRegisteredConnection = false;
    native.createConnectionCalls = 0;
    native.retrieveConnectionCalls = 0;
    native.closeConnectionCalls = 0;
    native.deletedIosSidecars = [];
    native.databasePath = join(directory, 'turnleafSQLite.db');
    native.database = null;
    native.isOpen = false;
    native.failPragmaContains = null;
    native.failTransactionAt = null;
    native.failStatementMatching = null;
    native.onTransactionTask = null;
    native.beforeQuery = null;
    native.beforeCreateConnection = null;
    native.beforeOpenDatabase = null;
    native.beforeDeleteDatabase = null;
    native.createAdapter = () => createSqliteTestAdapter(native);
  });

  afterEach(() => {
    if (native.database) native.database.close();
    native.database = null;
    native.isOpen = false;
    native.hasRegisteredConnection = false;
    native.enforceNativePluginContracts = false;
    native.platform = 'android';
    native.deletedIosSidecars = [];
    native.failPragmaContains = null;
    native.failTransactionAt = null;
    native.failStatementMatching = null;
    native.onTransactionTask = null;
    native.beforeQuery = null;
    native.beforeCreateConnection = null;
    native.beforeOpenDatabase = null;
    native.beforeDeleteDatabase = null;
    native.createAdapter = () => createSqliteTestAdapter(native);
    rmSync(directory, { recursive: true, force: true });
  });

  it('enables WAL and NORMAL modes on SQLite open and reads single books via getBookById', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [
      { ...book, descriptionHtml: '<p>Saved summary</p>' },
      { ...book, id: 'server:1:11', chapterId: 11, title: 'Second Book' },
    ]);

    expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({
      journal_mode: 'wal',
    });
    expect(native.database?.prepare('PRAGMA synchronous').get()).toEqual({
      synchronous: 1,
    });
    expect(native.database?.prepare('PRAGMA foreign_keys').get()).toEqual({
      foreign_keys: 1,
    });
    expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({
      timeout: 5000,
    });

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
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    const remote = { ...book, pageNum: 41, bookScrollId: '/remote' };

    expect(await database.saveRemoteProgress(book, remote, null, 'resolved-cfi')).toBe(true);
    const reopened = await reopenDatabase(database);
    const saved = await reopened.getReadingState(book.id);
    expect(saved).toMatchObject({
      cfi: 'resolved-cfi',
      xpath: '/remote',
      percentage: 0.41,
      pendingSync: false,
    });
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
    const database = await importDatabase();
    await seedDatabase(database);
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

    const reopened = await reopenDatabase(database);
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
    expect(
      native.database
        ?.prepare(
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
  });

  it.each([0, 1, 2])(
    'rolls back every progress write when task %i fails and preserves the prior retryable state after reopen',
    async (failAt) => {
      const database = await importDatabase();
      await seedDatabase(database);
      const baselineReading = await database.getReadingState(book.id);
      const baselineQueue = await database.getPendingSync(server.id);
      const baselineBook = (await database.getBooks(server.id))[0];

      native.failTransactionAt = failAt;
      await expect(database.saveLocalProgress(book, 'new-cfi', '/new', 0.8)).rejects.toThrow(
        `injected transaction failure at ${failAt}`,
      );

      const reopened = await reopenDatabase(database);
      expect(await reopened.getReadingState(book.id)).toEqual(baselineReading);
      expect(await reopened.getPendingSync(server.id)).toEqual(baselineQueue);
      expect((await reopened.getBooks(server.id))[0]).toEqual(baselineBook);
    },
  );

  it('rolls back a failed completion transaction without losing its retryable queue row', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const baselineReading = await database.getReadingState(book.id);
    const baselineQueue = await database.getPendingSync(server.id);
    const baselineBook = (await database.getBooks(server.id))[0];

    native.failTransactionAt = 2;
    await expect(database.markBookCompleted(book)).rejects.toThrow(
      'injected transaction failure at 2',
    );

    const reopened = await reopenDatabase(database);
    expect(await reopened.getReadingState(book.id)).toEqual(baselineReading);
    expect(await reopened.getPendingSync(server.id)).toEqual(baselineQueue);
    expect((await reopened.getBooks(server.id))[0]).toEqual(baselineBook);
  });

  it('rolls back a failed acknowledgement so the queue can be retried after reopen', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const pending = (await database.getPendingSync(server.id))[0];
    const before = await database.getReadingState(book.id);
    expect(pending).toBeDefined();

    native.failTransactionAt = 1;
    await expect(
      database.confirmSync(
        book.id,
        '2026-01-02T00:00:00.000Z',
        pending!.revision,
        pending!.updatedAt,
      ),
    ).rejects.toThrow('injected transaction failure at 1');

    const reopened = await reopenDatabase(database);
    expect(await reopened.getReadingState(book.id)).toEqual(before);
    expect(await reopened.getPendingSync(server.id)).toEqual([pending]);

    await reopened.confirmSync(
      book.id,
      '2026-01-02T00:00:00.000Z',
      pending!.revision,
      pending!.updatedAt,
    );
    const afterRetry = await reopenDatabase(reopened);
    expect(await afterRetry.getPendingSync(server.id)).toEqual([]);
    expect(await afterRetry.getReadingState(book.id)).toMatchObject({
      pendingSync: false,
      syncedLocalUpdatedAt: pending!.updatedAt,
      serverUpdatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it('keeps pending SQLite progress ahead of a known remote snapshot', async () => {
    const database = await importDatabase();
    const sharedIsbn = 'isbn:9780000000010';
    const isbnBook = { ...book, chapterKey: sharedIsbn };
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [isbnBook]);
    await database.saveLocalProgress(isbnBook, 'local-cfi', '/local', 0.4);
    const localProgress = (await database.getBooks(server.id))[0];
    expect(localProgress).toBeDefined();

    await database.reconcileBooks(server.id, [
      {
        ...isbnBook,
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
    const database = await importDatabase();
    await seedDatabase(database);
    await database.saveLocalProgress(book, 'local-cfi', '/local', 0.4);
    const pending = (await database.getPendingSync(server.id))[0]!;
    const startedAt = new Date(Date.parse(pending.updatedAt) + 1000).toISOString();
    const acknowledgedAt = new Date(Date.parse(startedAt) + 1000).toISOString();
    const fastServerTime = '2099-01-01T00:00:00.000Z';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(acknowledgedAt);
      await database.confirmSync(book.id, fastServerTime, pending.revision, pending.updatedAt);
    } finally {
      vi.useRealTimers();
    }
    expect(await database.getReadingState(book.id)).toMatchObject({
      localSyncedAt: acknowledgedAt,
      serverUpdatedAt: fastServerTime,
    });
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
    const database = await importDatabase();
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
    const database = await importDatabase();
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
    const database = await importDatabase();
    await seedDatabase(database);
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
    const database = await importDatabase();
    await seedDatabase(database);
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
    const database = await importDatabase();
    await seedDatabase(database);
    await database.reconcileBooks(server.id, []);
    await database.saveLocalProgress(book, 'offline-cfi', '/offline', 0.5);

    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getSyncStatus(server.id)).toMatchObject({ pendingCount: 0 });
    expect(await database.getReadingState(book.id)).toMatchObject({ cfi: 'offline-cfi' });

    await database.reconcileBooks(server.id, [book]);
    expect(await database.getPendingSync(server.id)).toMatchObject([{ bookId: book.id }]);
  });

  it('marks and clears SQLite download metadata across reopen without touching other books', async () => {
    const database = await importDatabase();
    const sibling = { ...book, id: 'server:1:11', chapterId: 11, title: 'Sibling' };
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book, sibling]);

    await database.markDownloaded(book.id, 'books/server-1-10.epub', 4096);
    const afterMark = await reopenDatabase(database);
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
    const afterRemove = await reopenDatabase(afterMark);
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
    const rawRow = native.database
      ?.prepare('SELECT download_path, download_status, file_size FROM books WHERE id=?')
      .get(book.id);
    expect(rawRow).toEqual({
      download_path: null,
      download_status: 'none',
      file_size: null,
    });
  });

  it('normalizes zero-page remote progress to zero percent while storing raw server_page_num', async () => {
    const database = await importDatabase();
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
    expect(
      native.database
        ?.prepare('SELECT percentage, server_page_num FROM reading_state WHERE book_id=?')
        .get(zeroPageBook.id),
    ).toEqual({
      percentage: 0,
      server_page_num: 17,
    });
  });

  it('seeds the persistent progress revision when upgrading a pending version-6 queue', async () => {
    const updatedAt = '2026-01-01T00:00:00.000Z';
    native.database = new DatabaseSync(native.databasePath);
    native.database.exec(`
      CREATE TABLE books (
        id TEXT PRIMARY KEY NOT NULL,
        server_id TEXT NOT NULL,
        library_id INTEGER NOT NULL DEFAULT 0,
        series_id INTEGER NOT NULL DEFAULT 0,
        volume_id INTEGER NOT NULL DEFAULT 0,
        chapter_id INTEGER NOT NULL DEFAULT 0,
        pages_read INTEGER NOT NULL DEFAULT 0,
        last_read_at TEXT,
        remote_available INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE reading_state (
        book_id TEXT PRIMARY KEY NOT NULL,
        cfi TEXT NOT NULL,
        kavita_xpath TEXT,
        percentage REAL NOT NULL,
        local_updated_at TEXT NOT NULL,
        synced_local_updated_at TEXT,
        server_page_num INTEGER,
        server_xpath TEXT,
        server_updated_at TEXT,
        pending_sync INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE sync_queue (
        book_id TEXT PRIMARY KEY NOT NULL,
        payload_json TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO books(id,server_id,library_id,series_id,volume_id,chapter_id,pages_read,last_read_at)
        VALUES ('server:1:10','server',1,1,10,10,25,'${updatedAt}');
      INSERT INTO reading_state(
        book_id,cfi,kavita_xpath,percentage,local_updated_at,pending_sync
      ) VALUES ('server:1:10','legacy-cfi','/legacy',0.25,'${updatedAt}',1);
      INSERT INTO sync_queue(
        book_id,payload_json,created_at,updated_at,revision
      ) VALUES ('server:1:10','{"pageNum":25}','${updatedAt}','${updatedAt}',7);
      PRAGMA user_version = 6;
    `);

    const database = await importDatabase();
    const legacy = await database.getReadingState(book.id);
    expect(legacy?.syncRevision).toBe(7);

    await database.saveLocalProgress(book, 'next-cfi', '/next', 0.5);

    expect(await database.getPendingSync(server.id)).toMatchObject([{ revision: 8 }]);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'next-cfi',
      syncRevision: 8,
      pendingSync: true,
    });
  });

  it('retries an interrupted migration after reopening the same database file', async () => {
    const database = await importDatabase();
    native.failTransactionAt = 1;
    await expect(database.openDatabase()).rejects.toThrow('injected transaction failure at 1');

    if (native.database) native.database.close();
    native.database = null;
    native.isOpen = false;

    const reopened = await importDatabase();
    await expect(reopened.openDatabase()).resolves.toBeDefined();
    await expect(reopened.saveServer(server)).resolves.toBeUndefined();
  });

  it('persists secondary EPUB reading positions and completion locally without queuing remote sync', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    const primaryBook = {
      ...book,
      id: 'server:1:10:2114',
      fileId: 2114,
      fileName: 'vol3-primary.epub',
      pages: 5,
      fileSize: 1955734,
      remoteFileSize: 1955734,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
    };
    const siblingBook = {
      ...book,
      id: 'server:1:10:2115',
      fileId: 2115,
      fileName: 'vol3-secondary.epub',
      title: 'Book (vol3-secondary)',
      pages: 4,
      fileSize: 2169759,
      remoteFileSize: 2169759,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
      remoteProgressKnown: false,
      remoteReadDateKnown: false,
    };
    await database.reconcileBooks(server.id, [primaryBook, siblingBook]);

    await database.saveLocalProgress(siblingBook, 'epubcfi(/6/4)', '/html/body/p[3]', 0.5, 1);

    const reopened = await reopenDatabase(database);
    expect(await reopened.getReadingState(siblingBook.id)).toMatchObject({
      cfi: 'epubcfi(/6/4)',
      xpath: '/html/body/p[3]',
      percentage: 0.5,
      pendingSync: false,
    });
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(await reopened.getSyncStatus(server.id)).toMatchObject({ pendingCount: 0 });

    await reopened.reconcileBooks(server.id, [primaryBook, siblingBook]);
    const savedSibling = (await reopened.getBooks(server.id)).find(
      (item) => item.id === siblingBook.id,
    );
    expect(savedSibling).toMatchObject({
      fileId: 2115,
      fileName: 'vol3-secondary.epub',
      remoteFileSize: 2169759,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
      pagesRead: 1,
    });

    await reopened.markBookCompleted(siblingBook);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(
      (await reopened.getBooks(server.id)).find((item) => item.id === siblingBook.id)?.pagesRead,
    ).toBe(4);
  });

  it('upgrades a version-7 SQLite database to version 10 and preserves per-file downloads and progress across reversed file order', async () => {
    const updatedAt = '2026-09-05T12:00:00.000Z';
    native.database = new DatabaseSync(native.databasePath);
    native.database.exec('PRAGMA foreign_keys = ON;');
    const { migrations } = await import('./schema');
    for (const migration of migrations) {
      if (migration.version <= 7) {
        native.database.exec(migration.statements);
      }
    }
    native.database.exec('PRAGMA user_version = 7;');
    native.database
      .prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(server.id, server.displayName, server.baseUrl, server.credentialRef, '0.8.4', updatedAt);
    native.database
      .prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           description_html, format, metadata_refreshed_at, download_path, download_status,
           file_size, pages, pages_read, created_at, last_read_at, remote_available)
          VALUES (?, ?, 1, 82, 188, 1406, 'Vol 3', 'Rawlinson', 'Ancient World', NULL, 'epub',
                  ?, 'books/legacy-vol3.epub', 'available', 1955734, 9, 3, ?, ?, 1)`,
      )
      .run('server:82:1406', server.id, updatedAt, updatedAt, updatedAt);
    native.database
      .prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
          VALUES ('server:82:1406', 'epubcfi(/6/2!/4/8)', '/body/p[8]', 0.6, ?, 1, 3)`,
      )
      .run(updatedAt);
    native.database
      .prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, created_at, updated_at, revision)
          VALUES ('server:82:1406', '{"libraryId":1,"seriesId":82,"volumeId":188,"chapterId":1406,"pageNum":3}', ?, ?, 3)`,
      )
      .run(updatedAt, updatedAt);
    native.database
      .prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)')
      .run('readerBookmarks:server:82:1406', '["legacy-bm"]', updatedAt);

    const database = await importDatabase();
    const { mapSeriesToBooks } = await import('../kavita/mapper');
    const seriesMeta = {
      id: 82,
      name: 'Ancient World',
      libraryId: 1,
      format: 3,
      pages: 9,
      pagesRead: 1,
      created: updatedAt,
      latestReadDate: updatedAt,
      coverImage: null,
    };
    const file2114 = {
      id: 2114,
      bytes: 1955734,
      pages: 5,
      extension: '.epub',
      format: 3,
      fileName: 'pg16163-images-3.epub',
    };
    const file2115 = {
      id: 2115,
      bytes: 2169759,
      pages: 4,
      extension: '.epub',
      format: 3,
      fileName: 'vol3-media.epub',
    };
    const detailFor = (files: Array<typeof file2114>) => ({
      chapters: [],
      specials: [],
      storylineChapters: [],
      volumes: [
        {
          id: 188,
          chapters: [
            {
              id: 1406,
              volumeId: 188,
              title: 'Vol 3',
              titleName: 'Vol 3',
              pages: 9,
              pagesRead: 1,
              summary: '',
              format: 3,
              files,
              writers: [{ name: 'Rawlinson' }],
              lastReadingProgressUtc: updatedAt,
              hasMultipleFiles: files.length > 1,
            },
          ],
        },
      ],
    });

    // Upgrade reconcile even when Kavita returns reversed order [2115, 2114] on first v9 scan!
    const firstScan = mapSeriesToBooks(server.id, seriesMeta, detailFor([file2115, file2114]));
    await database.reconcileBooks(server.id, firstScan);

    expect(
      native.database.prepare('PRAGMA user_version').get() as { user_version: number },
    ).toEqual({ user_version: 21 });

    let saved = await database.getBooks(server.id);
    expect(saved).toHaveLength(2);
    const upgraded2114 = saved.find((item) => item.fileId === 2114)!;
    const upgraded2115 = saved.find((item) => item.fileId === 2115)!;
    expect(upgraded2114).toMatchObject({
      id: 'server:82:1406:2114',
      downloadPath: 'books/legacy-vol3.epub',
      downloadStatus: 'available',
      fileSize: 1955734,
      pagesRead: 3,
      syncProgress: false,
    });
    expect(upgraded2115).toMatchObject({
      id: 'server:82:1406:2115',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 2169759,
      pagesRead: 0,
      syncProgress: false,
    });
    expect(await database.getReadingState(upgraded2114.id)).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/8)',
      pendingSync: false,
      syncRevision: 3,
    });
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(
      await database.getPreferences([
        'readerBookmarks:server:82:1406',
        `readerBookmarks:${upgraded2114.id}`,
      ]),
    ).toEqual(new Map([[`readerBookmarks:${upgraded2114.id}`, '["legacy-bm"]']]));

    // Download and read sibling 2115, then reconcile with reversed file order [2114, 2115].
    await database.markDownloaded(upgraded2115.id, 'books/vol3-2115.epub', 2169759);
    await database.saveLocalProgress(upgraded2115, 'epubcfi(/6/8!/4/2)', '/body/p[2]', 0.75, 2);
    await database.setPreference(`readerBookmarks:${upgraded2115.id}`, '["sibling-bm"]');

    const secondScan = mapSeriesToBooks(server.id, seriesMeta, detailFor([file2114, file2115]));
    await database.reconcileBooks(server.id, secondScan);

    saved = await database.getBooks(server.id);
    expect(saved.find((item) => item.fileId === 2114)).toMatchObject({
      id: 'server:82:1406:2114',
      downloadPath: 'books/legacy-vol3.epub',
      pagesRead: 3,
      chapterEpubIndex: 0,
      syncProgress: false,
    });
    expect(saved.find((item) => item.fileId === 2115)).toMatchObject({
      id: 'server:82:1406:2115',
      downloadPath: 'books/vol3-2115.epub',
      pagesRead: 2,
      chapterEpubIndex: 1,
      syncProgress: false,
    });
    expect(
      await database.getPreferences([
        `readerBookmarks:${upgraded2114.id}`,
        `readerBookmarks:${upgraded2115.id}`,
      ]),
    ).toEqual(
      new Map([
        [`readerBookmarks:${upgraded2114.id}`, '["legacy-bm"]'],
        [`readerBookmarks:${upgraded2115.id}`, '["sibling-bm"]'],
      ]),
    );

    // Collapse to single EPUB 2114 ('server:82:1406'), then replace 2114 with 2199:
    // the v7 NULL upgrade was one-time, so 2199 must NOT inherit 2114's download or reading state.
    await database.reconcileBooks(
      server.id,
      mapSeriesToBooks(server.id, seriesMeta, detailFor([file2114])),
    );
    expect((await database.getBooks(server.id)).find((item) => item.fileId === 2114)).toMatchObject(
      {
        id: 'server:82:1406',
        downloadPath: 'books/legacy-vol3.epub',
        pagesRead: 3,
      },
    );

    const replacement2199 = {
      id: 2199,
      bytes: 777777,
      pages: 12,
      extension: '.epub',
      format: 3,
      fileName: 'vol3-replaced.epub',
    };
    await database.reconcileBooks(
      server.id,
      mapSeriesToBooks(server.id, seriesMeta, detailFor([replacement2199])),
    );
    expect((await database.getBooks(server.id)).find((item) => item.fileId === 2199)).toMatchObject(
      {
        id: 'server:82:1406',
        fileId: 2199,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 777777,
        pagesRead: 1,
        lastReadAt: updatedAt,
      },
    );
    expect(await database.getReadingState('server:82:1406')).toBeNull();
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getPreferences(['readerBookmarks:server:82:1406'])).toEqual(new Map());
  });

  it('enables WAL, NORMAL sync, foreign keys, and busy timeout outside transactions on open', async () => {
    const database = await importDatabase();
    await seedDatabase(database);

    expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({
      journal_mode: 'wal',
    });
    expect(native.database?.prepare('PRAGMA synchronous').get()).toEqual({
      synchronous: 1,
    });
    expect(native.database?.prepare('PRAGMA foreign_keys').get()).toEqual({
      foreign_keys: 1,
    });
    expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({
      timeout: 5000,
    });

    await database.removeServer(server.id);
    expect(await database.getBooks(server.id)).toEqual([]);
    expect(await database.getReadingState(book.id)).toBeNull();
    expect(await database.getPendingSync(server.id)).toEqual([]);
  });

  it('moves an excursion stack with the book and purges it when removing the server', async () => {
    const database = await importDatabase();
    const original = { ...book, fileId: 123 };
    const remapped = { ...original, id: 'server:1:11', chapterId: 11 };
    const oldKey = `readerReturnStack:${original.id}`;
    const newKey = `readerReturnStack:${remapped.id}`;
    const stack = JSON.stringify([{ cfi: 'epubcfi(/6/2!/4/4)', href: 'chapter.xhtml' }]);
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [original]);
    await database.setPreference(oldKey, stack);
    await database.reconcileBooks(server.id, [remapped]);

    expect(await database.getPreferences([oldKey, newKey])).toEqual(new Map([[newKey, stack]]));
    await database.removeServer(server.id);
    expect(await database.getPreferences([oldKey, newKey])).toEqual(new Map());
  });

  it('allows concurrent getBooks, getReadingState, and getPreferences reads during writes without SQLITE_BUSY', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    await database.setPreferences(
      new Map([
        ['uiTheme', 'eink'],
        ['uiMode', 'dark'],
      ]),
    );

    const reader = new DatabaseSync(native.databasePath, { timeout: 0 });
    try {
      const operations: Promise<unknown>[] = [];
      for (let step = 1; step <= 10; step += 1) {
        const percentage = step / 20;
        operations.push(
          database.saveLocalProgress(book, `cfi-${step}`, `/p[${step}]`, percentage),
          database.getBooks(server.id),
          database.getReadingState(book.id),
          database.getPreferences(['uiTheme', 'uiMode']),
        );
      }
      await Promise.all(operations);

      const pending = (await database.getPendingSync(server.id))[0];
      expect(pending).toBeDefined();

      const [, booksSnapshot, readingSnapshot, preferencesSnapshot] = await Promise.all([
        database.confirmSync(
          book.id,
          '2026-01-03T00:00:00.000Z',
          pending!.revision,
          pending!.updatedAt,
        ),
        database.getBooks(server.id),
        database.getReadingState(book.id),
        database.getPreferences(['uiTheme', 'uiMode']),
      ]);

      expect(booksSnapshot).toHaveLength(1);
      expect(readingSnapshot?.cfi).toBe('cfi-10');
      expect(preferencesSnapshot.get('uiTheme')).toBe('eink');

      // Verify a separate connection with zero busy timeout can read a WAL snapshot mid-write.
      native.database?.exec('BEGIN IMMEDIATE');
      native.database?.prepare('UPDATE books SET pages_read=? WHERE id=?').run(99, book.id);
      expect(
        reader.prepare('SELECT id, pages_read FROM books WHERE server_id=?').all(server.id),
      ).toEqual([{ id: book.id, pages_read: 50 }]);
      expect(reader.prepare('SELECT cfi FROM reading_state WHERE book_id=?').get(book.id)).toEqual({
        cfi: 'cfi-10',
      });
      expect(reader.prepare("SELECT value FROM preferences WHERE key='uiTheme'").get()).toEqual({
        value: 'eink',
      });
      native.database?.exec('COMMIT');
    } finally {
      reader.close();
    }
  });

  it('checkpoints WAL, reverts journal mode to DELETE, and leaves no -wal or -shm files on reset', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
    expect(existsSync(`${native.databasePath}-shm`)).toBe(true);

    await Promise.all([
      database.saveLocalProgress(book, 'final-cfi', '/final', 0.9),
      database.resetLocalDatabase(),
    ]);

    expect(readdirSync(directory)).toEqual([]);

    await database.saveServer(server);
    expect(await database.getServer()).toEqual(server);
    expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({
      journal_mode: 'wal',
    });
  });

  it('routes queued progress across changing book.id values and uploads replacement seriesId and chapterId via saveProgress', async () => {
    const database = await importDatabase();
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

    expect(saveProgress).toHaveBeenCalledExactlyOnceWith(
      {
        libraryId: 4,
        seriesId: 43,
        volumeId: 430,
        chapterId: 102,
        pageNum: 35,
        bookScrollId: '//body/p[4]',
      },
      expect.any(AbortSignal),
    );
    expect(await database.getPendingSync('primary')).toEqual([]);
    expect(await database.getReadingState('primary:43:102')).toMatchObject({
      cfi: 'epubcfi(/6/6!/4/2)',
      pendingSync: false,
      syncRevision: 1,
    });
  });

  it('retains unmapped non-downloaded books with bookmarks or annotations and exposes hasLocalData', async () => {
    const database = await importDatabase();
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

    const saved = [...(await database.getBooks(server.id))].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    expect(saved.map((item) => item.id)).toEqual(['server:9:90', 'server:9:91']);
    expect(saved).toEqual([
      expect.objectContaining({
        id: 'server:9:90',
        remoteAvailable: false,
        downloadPath: null,
        hasLocalData: true,
      }),
      expect.objectContaining({
        id: 'server:9:91',
        remoteAvailable: false,
        downloadPath: null,
        hasLocalData: true,
      }),
    ]);
  });

  it('flags a 10-page, 150 KB downloaded EPUB upgraded in place to 25 pages as downloadOutdated and avoids 10 / 25 truncation', async () => {
    const database = await importDatabase();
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

  it('passes PRAGMA foreign_key_check with zero errors and user_version = 16 across migrations, failed writes, and confirmSync reopen', async () => {
    const database = await importDatabase();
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
    native.failStatementMatching = 'sync_queue';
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

    const reopened = await reopenDatabase(database);
    await reopened.openDatabase();
    const versionRow = native.database?.prepare('PRAGMA user_version').get() as
      { user_version: number } | undefined;
    const fkErrors = native.database?.prepare('PRAGMA foreign_key_check').all() ?? [];

    expect(versionRow?.user_version).toBe(21);
    expect(fkErrors).toEqual([]);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(await reopened.getReadingState('server:43:102')).toMatchObject({
      cfi: 'epubcfi(/6/4)',
      pendingSync: false,
    });
  });

  it('serializes reads behind reconcileBooks so mid-transaction remote_available=0 is hidden', async () => {
    const database = await importDatabase();
    const isbnBook = { ...book, chapterKey: 'isbn:9780000000010' };
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [isbnBook]);
    await database.saveLocalProgress(isbnBook, 'old-cfi', '/old', 0.25);

    const captured: {
      pending?: ReturnType<typeof database.getPendingSync>;
      status?: ReturnType<typeof database.getSyncStatus>;
      books?: ReturnType<typeof database.getBooks>;
    } = {};
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      captured.pending = database.getPendingSync(server.id);
      captured.status = database.getSyncStatus(server.id);
      captured.books = database.getBooks(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    await database.reconcileBooks(server.id, [{ ...isbnBook, title: 'Refreshed during sync' }]);

    expect(captured.pending).toBeDefined();
    expect(await captured.pending).toMatchObject([{ bookId: book.id, revision: 1 }]);
    expect(await captured.status).toMatchObject({ pendingCount: 1, failedCount: 0 });
    expect(await captured.books).toMatchObject([
      { id: book.id, title: 'Refreshed during sync', remoteAvailable: true },
    ]);
  });

  it('hides uncommitted progress rows when saveLocalProgress rolls back mid-transaction', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const baselineReading = await database.getReadingState(book.id);
    const baselineQueue = await database.getPendingSync(server.id);

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      queue?: ReturnType<typeof database.getPendingSync>;
    } = {};
    native.failTransactionAt = 2;
    native.onTransactionTask = async (index) => {
      if (index !== 1) return;
      native.onTransactionTask = null;
      captured.reading = database.getReadingState(book.id);
      captured.queue = database.getPendingSync(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    await expect(
      database.saveLocalProgress(book, 'rolled-back-cfi', '/rolled-back', 0.8),
    ).rejects.toThrow('injected transaction failure at 2');

    expect(await captured.reading).toEqual(baselineReading);
    expect(await captured.queue).toEqual(baselineQueue);
    expect(await database.getServer()).toEqual(server);
  });

  it('prevents torn reads across reading_state and sync_queue during confirmSync', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const pending = (await database.getPendingSync(server.id))[0]!;

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      queue?: ReturnType<typeof database.getPendingSync>;
    } = {};
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      captured.reading = database.getReadingState(book.id);
      captured.queue = database.getPendingSync(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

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
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    const remote = { ...book, pageNum: 41, bookScrollId: '/remote' };

    const captured: {
      reading?: ReturnType<typeof database.getReadingState>;
      books?: ReturnType<typeof database.getBooks>;
    } = {};
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      captured.reading = database.getReadingState(book.id);
      captured.books = database.getBooks(server.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    expect(await database.saveRemoteProgress(book, remote, null)).toBe(true);
    expect(await captured.reading).toMatchObject({
      xpath: '/remote',
      percentage: 0.41,
      pendingSync: false,
    });
    expect((await captured.books)?.[0]?.pagesRead).toBe(41);
  });

  it('keeps acceptRemoteProgress transaction and verification atomic ahead of queued reads and writes', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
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
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      captured.reading = database.getReadingState(book.id);
      captured.queue = database.getPendingSync(server.id);
      captured.books = database.getBooks(server.id);
      captured.queuedLocalSave = database.saveLocalProgress(book, 'newer-cfi', '/newer', 0.9);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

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

  it('reconciles on-disk SQLite databases through openDatabase() across #330 v8, #328 v9, #339 v10, #345 v11, #393 v14, and #392 v15 without downgrading user_version', async () => {
    const updatedAt = '2026-09-05T12:00:00.000Z';
    const { migrations, V8_BOOK_COLUMNS, V9_BOOK_COLUMNS, V10_BOOK_COLUMNS, V14_BOOK_COLUMNS } =
      await import('./schema');

    for (const mode of [
      'pr330-v8-then-open-then-v15',
      'pr330-v8-then-v11-then-pr328',
      'pr328-only-v8-then-open-then-v15',
      'pr330-v8-then-v17-then-pr328-and-pr393',
    ] as const) {
      const modePath = join(directory, `${mode}.sqlite`);
      native.databasePath = modePath;
      native.database = new DatabaseSync(modePath);
      native.isOpen = false;
      native.database.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations.slice(0, 7)) {
        native.database.exec(migration.statements);
      }

      if (mode === 'pr330-v8-then-open-then-v15') {
        native.database.exec(`
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
          ALTER TABLE books ADD COLUMN chapter_key TEXT;
          PRAGMA user_version = 8;
        `);
      } else if (
        mode === 'pr330-v8-then-v11-then-pr328' ||
        mode === 'pr330-v8-then-v17-then-pr328-and-pr393'
      ) {
        native.database.exec(`
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;
          ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;
          ALTER TABLE books ADD COLUMN chapter_key TEXT;
          ALTER TABLE books ADD COLUMN sort_order REAL;
          ALTER TABLE books ADD COLUMN min_number REAL;
          ALTER TABLE books ADD COLUMN volume_number REAL;
          CREATE TABLE annotations (
            id TEXT PRIMARY KEY NOT NULL,
            book_id TEXT NOT NULL,
            cfi TEXT NOT NULL DEFAULT '',
            xpath TEXT NOT NULL DEFAULT '',
            excerpt TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sync_state TEXT NOT NULL DEFAULT 'synced',
            sync_revision INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
          );
          CREATE TABLE bookmarks (
            id TEXT PRIMARY KEY NOT NULL,
            book_id TEXT NOT NULL,
            cfi TEXT NOT NULL DEFAULT '',
            href TEXT NOT NULL DEFAULT '',
            percentage REAL NOT NULL DEFAULT 0,
            label TEXT NOT NULL,
            saved_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sync_state TEXT NOT NULL DEFAULT 'synced',
            sync_revision INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
          );
          CREATE TABLE reading_history (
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
          ${mode === 'pr330-v8-then-v17-then-pr328-and-pr393' ? 'ALTER TABLE reading_state ADD COLUMN local_synced_at TEXT;' : ''}
          PRAGMA user_version = ${mode === 'pr330-v8-then-v17-then-pr328-and-pr393' ? 22 : 11};
        `);
      } else {
        native.database.exec(`
          ALTER TABLE books ADD COLUMN file_id INTEGER;
          ALTER TABLE books ADD COLUMN file_name TEXT;
          ALTER TABLE books ADD COLUMN remote_file_size INTEGER;
          ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;
          CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);
          PRAGMA user_version = 8;
        `);
      }

      native.database
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES (?, ?, ?, ?, '0.8.8', ?)`,
        )
        .run(server.id, server.displayName, server.baseUrl, server.credentialRef, updatedAt);
      native.database
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             format, metadata_refreshed_at, download_path, download_status, file_size,
             remote_file_size, pages, pages_read, created_at, last_read_at, remote_available)
            VALUES ('server:82:1406', ?, 1, 82, 188, 1406, 'Vol 3', 'Rawlinson', 'Ancient World',
                    'epub', ?, 'books/legacy-vol3.epub', 'available', 1955734, 1955734, 9, 3, ?, ?, 1)`,
        )
        .run(server.id, updatedAt, updatedAt, updatedAt);
      native.database
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
            VALUES ('server:82:1406', 'epubcfi(/6/2!/4/8)', '/body/p[8]', 0.6, ?, 1, 3)`,
        )
        .run(updatedAt);
      native.database
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, created_at, updated_at, revision)
            VALUES ('server:82:1406', '{"libraryId":1,"seriesId":82,"volumeId":188,"chapterId":1406,"pageNum":3}', ?, ?, 3)`,
        )
        .run(updatedAt, updatedAt);

      if (
        mode === 'pr330-v8-then-v11-then-pr328' ||
        mode === 'pr330-v8-then-v17-then-pr328-and-pr393'
      ) {
        native.database
          .prepare(
            `UPDATE books SET downloaded_bytes = 1955734, downloaded_pages = 5,
             chapter_key = 'number:3', sort_order = 3, min_number = 3, volume_number = 3
             WHERE id = 'server:82:1406'`,
          )
          .run();
        native.database
          .prepare(
            `INSERT INTO annotations (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at)
             VALUES ('ann-1', 'server:82:1406', 'epubcfi(/6/2!/4/8)', '/body/p[8]', 'Quote', 'Note', ?, ?)`,
          )
          .run(updatedAt, updatedAt);
      }

      native.database.close();
      native.database = null;

      const database = await importDatabase();
      await database.openDatabase();

      const columns = (
        native.database!.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
      ).map((row) => row.name);
      for (const column of [
        ...V8_BOOK_COLUMNS,
        ...V9_BOOK_COLUMNS,
        ...V10_BOOK_COLUMNS,
        ...V14_BOOK_COLUMNS,
      ]) {
        expect(columns).toContain(column.name);
      }
      expect(columns.filter((name) => name === 'remote_file_size')).toHaveLength(1);

      if (
        mode === 'pr330-v8-then-v11-then-pr328' ||
        mode === 'pr330-v8-then-v17-then-pr328-and-pr393'
      ) {
        expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({
          user_version: mode === 'pr330-v8-then-v17-then-pr328-and-pr393' ? 22 : 21,
        });
        await database.reconcileBooks(server.id, [
          {
            ...book,
            id: 'server:82:1406:2114',
            sortOrder: 3,
            seriesId: 82,
            volumeId: 188,
            chapterId: 1406,
            fileId: 2114,
            fileName: 'pg16163-images-3.epub',
            pages: 5,
            pagesRead: 1,
            fileSize: 1955734,
            remoteFileSize: 1955734,
            chapterEpubIndex: 0,
            multiFileChapter: true,
            syncProgress: true,
            hasCoverImage: false,
          },
          {
            ...book,
            id: 'server:82:1406:2115',
            seriesId: 82,
            volumeId: 188,
            chapterId: 1406,
            fileId: 2115,
            fileName: 'vol3-secondary.epub',
            pages: 4,
            pagesRead: 0,
            fileSize: 2169759,
            remoteFileSize: 2169759,
            chapterEpubIndex: 1,
            multiFileChapter: true,
            syncProgress: false,
            hasCoverImage: false,
          },
        ]);
        expect(
          native
            .database!.prepare(
              'SELECT downloaded_bytes, downloaded_pages, chapter_key, sort_order, has_cover_image FROM books WHERE id = ?',
            )
            .get('server:82:1406:2114'),
        ).toEqual({
          downloaded_bytes: 1955734,
          downloaded_pages: 5,
          chapter_key: 'number:3',
          sort_order: 3,
          has_cover_image: 0,
        });
        expect(
          native
            .database!.prepare('SELECT book_id, note FROM annotations WHERE id = ?')
            .get('ann-1'),
        ).toEqual({
          book_id: 'server:82:1406:2114',
          note: 'Note',
        });
      } else {
        expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
        native.database!.exec('PRAGMA user_version = 22;');
        const reopened = await reopenDatabase(database);
        await reopened.openDatabase();
        expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 22 });
        expect(await reopened.getBooks(server.id)).toMatchObject([
          {
            id: 'server:82:1406',
            downloadPath: 'books/legacy-vol3.epub',
            pagesRead: 3,
          },
        ]);
      }

      native.database!.close();
      native.database = null;
      native.isOpen = false;
    }
  });

  it('coalesces unawaited preference writes ahead of reopen getPreferences across SQLite', async () => {
    const database = await importDatabase();
    await seedDatabase(database);

    let reopenRead: Promise<Map<string, string>> | undefined;
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      void database.setPreferences(new Map([['readerHistory:server:1:10', '[{"cfi":"h1"}]']]));
      void database.setPreferences(new Map([['readerBookmarks:server:1:10', '[{"cfi":"b1"}]']]));
      void database.setPreferences(
        new Map([['readerAnnotations:server:1:10', '[{"cfi":"a1","note":"kept"}]']]),
      );
      void database.setPreferences(new Map([['appearance', '{"mode":"light","fontSize":22}']]));
      reopenRead = database.getPreferences([
        'appearance',
        'readerBookmarks:server:1:10',
        'readerHistory:server:1:10',
        'readerAnnotations:server:1:10',
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    await database.saveLocalProgress(book, 'page-2-cfi', '/page-2', 0.5);
    expect(reopenRead).toBeDefined();

    const expected = new Map([
      ['appearance', '{"mode":"light","fontSize":22}'],
      ['readerBookmarks:server:1:10', '[{"cfi":"b1"}]'],
      ['readerHistory:server:1:10', '[{"cfi":"h1"}]'],
      ['readerAnnotations:server:1:10', '[{"cfi":"a1","note":"kept"}]'],
    ]);
    expect(await reopenRead).toEqual(expected);

    const reopened = await reopenDatabase(database);
    expect(
      await reopened.getPreferences([
        'appearance',
        'readerBookmarks:server:1:10',
        'readerHistory:server:1:10',
        'readerAnnotations:server:1:10',
      ]),
    ).toEqual(expected);
  });

  it('overlays pending preferences and retries SQLITE_BUSY lock errors after unmount', async () => {
    const database = await importDatabase();
    await database.openDatabase();
    native.database?.exec('PRAGMA busy_timeout = 0');

    const lockHolder = new DatabaseSync(native.databasePath);
    lockHolder.exec('BEGIN IMMEDIATE');
    try {
      const unmountWrite = database.setPreferences(
        new Map([
          ['appearance', '{"mode":"dark","fontSize":24}'],
          ['readerBookmarks:server:1:10', '[{"id":"bm-1"}]'],
          ['readerHistory:server:1:10', '[{"id":"hist-1"}]'],
          ['readerAnnotations:server:1:10', '[{"id":"ann-1","note":"busy retry"}]'],
        ]),
      );

      // Let the first write attempt hit SQLITE_BUSY while lockHolder holds RESERVED lock
      await new Promise((resolve) => setTimeout(resolve, 2));

      // Reopen read while SQLite is still write-locked receives overlaid pending values
      const duringLock = await database.getPreferences([
        'appearance',
        'readerBookmarks:server:1:10',
        'readerHistory:server:1:10',
        'readerAnnotations:server:1:10',
      ]);
      expect(duringLock).toEqual(
        new Map([
          ['appearance', '{"mode":"dark","fontSize":24}'],
          ['readerBookmarks:server:1:10', '[{"id":"bm-1"}]'],
          ['readerHistory:server:1:10', '[{"id":"hist-1"}]'],
          ['readerAnnotations:server:1:10', '[{"id":"ann-1","note":"busy retry"}]'],
        ]),
      );

      // Release external write lock so background retry commits to SQLite
      lockHolder.exec('ROLLBACK');
      lockHolder.close();

      await unmountWrite;
    } finally {
      if (lockHolder.isOpen) lockHolder.close();
    }

    const reopened = await reopenDatabase(database);
    expect(
      await reopened.getPreferences([
        'appearance',
        'readerBookmarks:server:1:10',
        'readerHistory:server:1:10',
        'readerAnnotations:server:1:10',
      ]),
    ).toEqual(
      new Map([
        ['appearance', '{"mode":"dark","fontSize":24}'],
        ['readerBookmarks:server:1:10', '[{"id":"bm-1"}]'],
        ['readerHistory:server:1:10', '[{"id":"hist-1"}]'],
        ['readerAnnotations:server:1:10', '[{"id":"ann-1","note":"busy retry"}]'],
      ]),
    );
  });

  it('advances reset counter and drops queued or retrying preferences when resetLocalDatabase runs', async () => {
    const database = await importDatabase();
    await seedDatabase(database);

    let queuedWrite: Promise<void> | undefined;
    let resetPromise: Promise<void> | undefined;
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      queuedWrite = database.setPreferences(
        new Map([
          ['uiTheme', 'eink'],
          ['readerAnnotations:server:1:10', '[{"id":"stale"}]'],
        ]),
      );
      resetPromise = database.resetLocalDatabase();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    await database.saveLocalProgress(book, 'before-reset-cfi', '/before-reset', 0.3);
    await Promise.all([queuedWrite, resetPromise]);

    expect(await database.getPreferences(['uiTheme', 'readerAnnotations:server:1:10'])).toEqual(
      new Map(),
    );

    // Also verify resetLocalDatabase cancels an active SQLITE_BUSY retry timer
    native.database?.exec('PRAGMA busy_timeout = 0');
    const lockHolder = new DatabaseSync(native.databasePath);
    lockHolder.exec('BEGIN IMMEDIATE');
    const retryingWrite = database.setPreferences(
      new Map([['readerBookmarks:server:1:10', '[{"id":"dropped-on-reset"}]']]),
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
    lockHolder.exec('ROLLBACK');
    lockHolder.close();

    await Promise.all([retryingWrite, database.resetLocalDatabase()]);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(await database.getPreferences(['readerBookmarks:server:1:10'])).toEqual(new Map());
  });

  it('pauses deletion during resetLocalDatabase, gates new opens and writes, and persists only to the recreated SQLite database', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    await database.setPreferences(
      new Map([
        ['uiTheme', 'eink'],
        ['readerAnnotations:server:1:10', '[{"id":"pre-reset-note"}]'],
      ]),
    );
    expect(existsSync(native.databasePath)).toBe(true);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

    let markDeleteEntered!: () => void;
    let releaseDelete!: () => void;
    const deleteEntered = new Promise<void>((resolve) => {
      markDeleteEntered = resolve;
    });
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    native.beforeDeleteDatabase = async () => {
      native.beforeDeleteDatabase = null;
      markDeleteEntered();
      await deleteGate;
    };

    const resetting = database.resetLocalDatabase();
    await deleteEntered;

    // Connection has been checkpointed, reverted from WAL, and closed, while the old file is still awaiting deletion
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(existsSync(native.databasePath)).toBe(true);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(false);
    expect(existsSync(`${native.databasePath}-shm`)).toBe(false);

    const freshServer = {
      ...server,
      id: 'fresh-server',
      displayName: 'Fresh Server',
      baseUrl: 'https://fresh.example.com',
    };
    const freshBook = {
      ...book,
      id: 'fresh-server:2:20',
      serverId: freshServer.id,
      libraryId: 2,
      seriesId: 2,
      volumeId: 20,
      chapterId: 20,
      title: 'Recreated Database Book',
    };

    let openSettled = false;
    let prefWriteSettled = false;
    let serverWriteSettled = false;
    const reopenDuringDelete = database.openDatabase().then((conn) => {
      openSettled = true;
      return conn;
    });
    const prefWrite1 = database
      .setPreferences(
        new Map([
          ['uiTheme', 'fennec'],
          ['readerAnnotations:fresh-server:2:20', '[{"id":"post-reset-note"}]'],
        ]),
      )
      .then(() => {
        prefWriteSettled = true;
      });
    const prefWrite2 = database.setPreferences(new Map([['uiMode', 'dark']]));
    const serverWrite = database.saveServer(freshServer).then(() => {
      serverWriteSettled = true;
    });
    const booksWrite = database.reconcileBooks(freshServer.id, [freshBook]);
    const progressWrite = database.saveLocalProgress(
      freshBook,
      'post-reset-cfi',
      '/post-reset',
      0.65,
    );
    const prefsRead = database.getPreferences([
      'uiTheme',
      'uiMode',
      'readerAnnotations:server:1:10',
      'readerAnnotations:fresh-server:2:20',
    ]);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(openSettled).toBe(false);
    expect(prefWriteSettled).toBe(false);
    expect(serverWriteSettled).toBe(false);

    releaseDelete();
    const [, reopenedConn, , , , , , resolvedPrefs] = await Promise.all([
      resetting,
      reopenDuringDelete,
      prefWrite1,
      prefWrite2,
      serverWrite,
      booksWrite,
      progressWrite,
      prefsRead,
    ]);

    expect(native.isOpen).toBe(true);
    expect(native.database).not.toBeNull();
    expect(await reopenedConn.getVersion()).toEqual({ version: 21 });

    const expectedPrefs = new Map([
      ['uiTheme', 'fennec'],
      ['uiMode', 'dark'],
      ['readerAnnotations:fresh-server:2:20', '[{"id":"post-reset-note"}]'],
    ]);
    expect(resolvedPrefs).toEqual(expectedPrefs);
    expect(await database.getServer()).toEqual(freshServer);
    expect(await database.getBooks(server.id)).toEqual([]);
    expect(await database.getReadingState(book.id)).toBeNull();
    expect(await database.getReadingState(freshBook.id)).toMatchObject({
      cfi: 'post-reset-cfi',
      xpath: '/post-reset',
      percentage: 0.65,
      pendingSync: true,
    });

    // Reopen from disk to prove all writes persisted to the recreated SQLite file and pre-reset data is gone
    const reopened = await reopenDatabase(database);
    expect(await reopened.getServer()).toEqual(freshServer);
    expect(await reopened.getBooks(server.id)).toEqual([]);
    expect(await reopened.getBooks(freshServer.id)).toMatchObject([
      { id: freshBook.id, pagesRead: 65 },
    ]);
    expect(await reopened.getReadingState(freshBook.id)).toMatchObject({
      cfi: 'post-reset-cfi',
      xpath: '/post-reset',
      percentage: 0.65,
      pendingSync: true,
    });
    expect(
      await reopened.getPreferences([
        'uiTheme',
        'uiMode',
        'readerAnnotations:server:1:10',
        'readerAnnotations:fresh-server:2:20',
      ]),
    ).toEqual(expectedPrefs);

    // Partial mid-migration failure after WAL creation also cleans up -wal/-shm and gates concurrent writes
    await reopened.resetLocalDatabase();
    expect(readdirSync(directory)).toEqual([]);

    let migrationSteps = 0;
    native.onTransactionTask = () => {
      migrationSteps += 1;
      if (migrationSteps === 3) {
        native.onTransactionTask = null;
        throw new Error('injected mid-migration failure');
      }
    };
    await expect(reopened.openDatabase()).rejects.toThrow('injected mid-migration failure');
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(native.hasRegisteredConnection).toBe(false);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(false);

    let markPartialDeleteEntered!: () => void;
    let releasePartialDelete!: () => void;
    const partialDeleteEntered = new Promise<void>((resolve) => {
      markPartialDeleteEntered = resolve;
    });
    const partialDeleteGate = new Promise<void>((resolve) => {
      releasePartialDelete = resolve;
    });
    native.beforeDeleteDatabase = async () => {
      native.beforeDeleteDatabase = null;
      markPartialDeleteEntered();
      await partialDeleteGate;
    };

    const partialReset = reopened.resetLocalDatabase();
    await partialDeleteEntered;
    expect(native.isOpen).toBe(false);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(false);

    const postPartialPref = reopened.setPreferences(new Map([['afterPartialReset', 'persisted']]));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(native.isOpen).toBe(false);

    releasePartialDelete();
    await Promise.all([partialReset, postPartialPref]);

    const afterPartialReopen = await reopenDatabase(reopened);
    expect(await afterPartialReopen.getPreferences(['afterPartialReset'])).toEqual(
      new Map([['afterPartialReset', 'persisted']]),
    );
  });

  function pauseNextHook(
    key: 'beforeCreateConnection' | 'beforeDeleteDatabase' | 'beforeOpenDatabase',
  ) {
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    native[key] = async () => {
      native[key] = null;
      markEntered();
      await gate;
    };
    return { entered, release };
  }

  it('gates concurrent SQLite opens and writes while resetLocalDatabase is paused, including partial open failures', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

    const deletePause = pauseNextHook('beforeDeleteDatabase');
    const otherServer = { ...server, id: 'fresh-server', displayName: 'Fresh server' };
    const resetting = database.resetLocalDatabase();
    await deletePause.entered;

    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(existsSync(`${native.databasePath}-wal`)).toBe(false);
    expect(existsSync(`${native.databasePath}-shm`)).toBe(false);

    const pendingSave = database.saveServer(otherServer);
    const pendingBooks = database.getBooks(server.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();

    deletePause.release();
    const [, , oldBooks] = await Promise.all([resetting, pendingSave, pendingBooks]);
    expect(oldBooks).toEqual([]);
    expect(await database.getServer()).toEqual(otherServer);
    expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });

    // Partial startup PRAGMA failure after db.open() also cleans up and gates concurrent opens.
    await database.resetLocalDatabase();
    expect(readdirSync(directory)).toEqual([]);

    native.failPragmaContains = 'PRAGMA synchronous';
    await expect(database.openDatabase()).rejects.toThrow('injected pragma failure');
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(native.hasRegisteredConnection).toBe(false);

    const partialDelete = pauseNextHook('beforeDeleteDatabase');
    const partialReset = database.resetLocalDatabase();
    await partialDelete.entered;
    expect(native.isOpen).toBe(false);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(false);

    const postPartialSave = database.saveServer(server);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(native.isOpen).toBe(false);

    partialDelete.release();
    await Promise.all([partialReset, postPartialSave]);
    expect(await database.getServer()).toEqual(server);

    // Partial mid-migration failure closes the handle deterministically and reset cleans up all files.
    await database.resetLocalDatabase();
    let migrationCount = 0;
    native.onTransactionTask = () => {
      migrationCount += 1;
      if (migrationCount === 3) {
        native.onTransactionTask = null;
        throw new Error('injected migration failure after WAL write');
      }
    };
    await expect(database.openDatabase()).rejects.toThrow(
      'injected migration failure after WAL write',
    );
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    await database.resetLocalDatabase();
    expect(readdirSync(directory)).toEqual([]);
  });

  it('interleaves write paths with clear and reset so no stale row survives and nothing is lost', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        clear: () => store.clear(),
        getItem: (key: string) => store.get(key) ?? null,
        removeItem: (key: string) => void store.delete(key),
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    });
    try {
      const database = await importDatabase();
      const { BOOT_THEME_STORAGE_KEY } = await import('../themes/themes');

      // Phase 1: Interleave writes with server/cache clear (removeServer + localStorage.clear).
      await seedDatabase(database);
      const freshServer = {
        ...server,
        id: 'fresh-server',
        displayName: 'Fresh Kavita',
        baseUrl: 'https://fresh.example.com',
      };
      const freshBook = {
        ...book,
        id: 'fresh-server:2:20',
        serverId: freshServer.id,
        libraryId: 2,
        volumeId: 20,
        chapterId: 20,
        title: 'Fresh Book',
      };

      await Promise.all([
        database.saveLocalProgress(book, 'pre-clear-cfi', '/pre-clear', 0.45),
        database.setPreferences(new Map([['uiTheme', 'eink']])),
        database.removeServer(server.id),
        database.saveLocalProgress(book, 'post-clear-orphan-cfi', '/orphan', 0.9),
        database.markBookCompleted(book),
        database.saveServer(freshServer),
        database.reconcileBooks(freshServer.id, [freshBook]),
        database.saveLocalProgress(freshBook, 'after-clear-cfi', '/after-clear', 0.35),
      ]);
      window.localStorage.clear();
      await database.setPreferences(
        new Map([
          ['uiTheme', 'fennec'],
          ['uiMode', 'dark'],
        ]),
      );

      expect(await database.getBooks(server.id)).toEqual([]);
      expect(await database.getReadingState(book.id)).toBeNull();
      expect(await database.getPendingSync(server.id)).toEqual([]);
      expect(await database.getServer()).toEqual(freshServer);
      expect(await database.getReadingState(freshBook.id)).toMatchObject({
        cfi: 'after-clear-cfi',
        percentage: 0.35,
        pendingSync: true,
      });

      // Phase 2: Cold-open pre-reset writes + reset + mid-reset writes + post-reset writes.
      await database.resetLocalDatabase();
      expect(readdirSync(directory)).toEqual([]);
      expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);

      const coldOpenPause = pauseNextHook('beforeOpenDatabase');
      const deletePause = pauseNextHook('beforeDeleteDatabase');

      const coldStaleServer = database.saveServer(server);
      const coldStaleProgress = database.saveLocalProgress(book, 'cold-stale-cfi', '/stale', 0.5);
      const coldStaleTheme = database.setPreferences(
        new Map([
          ['uiTheme', 'eink'],
          ['uiMode', 'light'],
        ]),
      );
      await coldOpenPause.entered;

      const resetting = database.resetLocalDatabase();
      const midResetServer = database.saveServer(freshServer);
      const midResetBooks = database.reconcileBooks(freshServer.id, [freshBook]);
      const midResetProgress = database.saveLocalProgress(freshBook, 'mid-reset-cfi', '/mid', 0.55);

      coldOpenPause.release();
      await deletePause.entered;
      deletePause.release();

      await Promise.all([
        coldStaleServer,
        coldStaleProgress,
        coldStaleTheme,
        resetting,
        midResetServer,
        midResetBooks,
        midResetProgress,
      ]);

      await Promise.all([
        database.saveLocalProgress(book, 'late-stale-cfi', '/late-stale', 0.8),
        database.saveLocalProgress(freshBook, 'post-reset-cfi', '/post', 0.75),
        database.setPreferences(
          new Map([
            ['uiTheme', 'fennec'],
            ['uiMode', 'dark'],
          ]),
        ),
      ]);

      const reopened = await reopenDatabase(database);
      expect(await reopened.getServer()).toEqual(freshServer);
      expect(await reopened.getBooks(server.id)).toEqual([]);
      expect(await reopened.getReadingState(book.id)).toBeNull();
      expect(await reopened.getBooks(freshServer.id)).toMatchObject([
        { id: freshBook.id, pagesRead: 75 },
      ]);
      expect(await reopened.getReadingState(freshBook.id)).toMatchObject({
        cfi: 'post-reset-cfi',
        xpath: '/post',
        percentage: 0.75,
        pendingSync: true,
        syncRevision: 2,
      });
      expect(await reopened.getPendingSync(freshServer.id)).toMatchObject([
        { bookId: freshBook.id, revision: 2 },
      ]);
      expect(await reopened.getPreferences(['uiTheme', 'uiMode'])).toEqual(
        new Map([
          ['uiTheme', 'fennec'],
          ['uiMode', 'dark'],
        ]),
      );
      expect(JSON.parse(store.get(BOOT_THEME_STORAGE_KEY) ?? '{}')).toMatchObject({
        theme: 'fennec',
        mode: 'dark',
      });
      expect(
        native.database
          ?.prepare(
            `SELECT
              (SELECT COUNT(*) FROM server_config) AS servers,
              (SELECT COUNT(*) FROM books) AS books,
              (SELECT COUNT(*) FROM reading_state) AS reading_states,
              (SELECT COUNT(*) FROM sync_queue) AS sync_rows`,
          )
          .get(),
      ).toEqual({ servers: 1, books: 1, reading_states: 1, sync_rows: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('holds pre-reset non-preference writes awaiting a populated old SQLite database across reset, deletion, and new-generation writes without restoring stale state or affecting the new connection', async () => {
    // Seed a populated pre-reset SQLite database on disk, then reopen cold so pre-reset
    // non-preference writes must open the old database file.
    const initial = await importDatabase();
    const staleDistinctServer = {
      ...server,
      id: 'stale-server',
      displayName: 'Stale Pre-Reset Distinct',
      baseUrl: 'https://stale.example.com',
    };
    const staleBook = {
      ...book,
      id: 'stale-server:1:10',
      serverId: staleDistinctServer.id,
      title: 'Stale Pre-Reset Book',
    };
    await initial.saveServer(staleDistinctServer);
    await initial.reconcileBooks(staleDistinctServer.id, [staleBook]);
    await initial.saveLocalProgress(staleBook, 'seeded-old-cfi', '/seeded-old', 0.25);
    await initial.setPreferences(new Map([['uiTheme', 'eink']]));
    expect(existsSync(native.databasePath)).toBe(true);

    const database = await reopenDatabase(initial);
    expect(native.isOpen).toBe(false);
    expect(existsSync(native.databasePath)).toBe(true);

    const preResetConnect = pauseNextHook('beforeCreateConnection');
    const deletePause = pauseNextHook('beforeDeleteDatabase');

    const freshServer = {
      ...server,
      id: 'fresh-server',
      displayName: 'Fresh Mid-Reset Kavita',
      baseUrl: 'https://fresh.example.com',
    };
    const staleOverwriteServer = {
      ...freshServer,
      displayName: 'Stale Pre-Reset Overwrite',
      baseUrl: 'https://stale-overwrite.example.com',
    };
    const freshBook = {
      ...book,
      id: 'fresh-server:2:20',
      serverId: freshServer.id,
      libraryId: 2,
      seriesId: 2,
      volumeId: 20,
      chapterId: 20,
      title: 'Fresh Mid-Reset Book',
    };
    const staleRemote = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 45,
      bookScrollId: '/stale-remote',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    };

    // 1. Hold pre-reset non-preference writes while they await opening the populated old database.
    const staleWrites = Promise.all([
      database.saveServer(staleOverwriteServer),
      database.saveServer(staleDistinctServer),
      database.reconcileBooks(staleDistinctServer.id, [
        { ...staleBook, title: 'Updated Stale Pre-Reset Book' },
      ]),
      database.saveLocalProgress(staleBook, 'stale-cfi', '/stale', 0.4),
      database.markBookCompleted(staleBook),
      database.saveRemoteProgress(staleBook, staleRemote, null),
    ]);
    await preResetConnect.entered;

    // 2. Reset waits for connection acquisition to settle before it deletes the old database.
    const resetting = database.resetLocalDatabase();
    let resettingSettled = false;
    void resetting.then(
      () => {
        resettingSettled = true;
      },
      () => {
        resettingSettled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resettingSettled).toBe(false);
    expect(native.isOpen).toBe(false);
    preResetConnect.release();
    await deletePause.entered;
    expect(native.isOpen).toBe(false);

    // 3. Issue new-generation writes, finish deletion, and commit on a fresh SQLite connection.
    const newGenWrites = Promise.all([
      database.saveServer(freshServer),
      database.reconcileBooks(freshServer.id, [freshBook]),
      database.saveLocalProgress(freshBook, 'mid-reset-cfi', '/mid-reset', 0.7),
      database.setPreferences(new Map([['uiTheme', 'fennec']])),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(native.isOpen).toBe(false);

    deletePause.release();
    await Promise.all([resetting, newGenWrites]);

    const liveNewDb = native.database;
    expect(liveNewDb?.isOpen).toBe(true);
    const closeCallsBeforeRelease = native.closeConnectionCalls;
    const createCallsBeforeRelease = native.createConnectionCalls;

    // 4. Prove the pre-reset writes cannot restore stale state or affect the live connection.
    const [, , staleRemap, , , staleRemoteSaved] = await staleWrites;
    expect(staleRemap).toEqual(new Map());
    expect(staleRemoteSaved).toBe(false);
    expect(native.database).toBe(liveNewDb);
    expect(liveNewDb?.isOpen).toBe(true);
    expect(native.closeConnectionCalls).toBe(closeCallsBeforeRelease);
    expect(native.createConnectionCalls).toBe(createCallsBeforeRelease);

    // Prove the live new connection continues executing writes without reopening.
    await database.saveLocalProgress(freshBook, 'after-release-cfi', '/after-release', 0.85);
    expect(native.database).toBe(liveNewDb);
    expect(native.createConnectionCalls).toBe(createCallsBeforeRelease);

    // A post-reset saveRemoteProgress for the vanished pre-reset book also affects zero rows and returns false.
    expect(await database.saveRemoteProgress(staleBook, staleRemote, null)).toBe(false);
    expect(await database.getServer()).toEqual(freshServer);
    expect(await database.getBooks(staleDistinctServer.id)).toEqual([]);
    expect(await database.getReadingState(staleBook.id)).toBeNull();
    expect(await database.getPendingSync(staleDistinctServer.id)).toEqual([]);
    expect(await database.getBooks(freshServer.id)).toMatchObject([
      { id: freshBook.id, pagesRead: 85 },
    ]);
    expect(await database.getReadingState(freshBook.id)).toMatchObject({
      cfi: 'after-release-cfi',
      xpath: '/after-release',
      percentage: 0.85,
      pendingSync: true,
      syncRevision: 2,
    });
    expect(native.database?.prepare('SELECT id, display_name FROM server_config').all()).toEqual([
      { id: freshServer.id, display_name: freshServer.displayName },
    ]);
    expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const reopened = await reopenDatabase(database);
    expect(await reopened.getServer()).toEqual(freshServer);
    expect(await reopened.getBooks(staleDistinctServer.id)).toEqual([]);
    expect(await reopened.getReadingState(staleBook.id)).toBeNull();
    expect(await reopened.getBooks(freshServer.id)).toMatchObject([
      { id: freshBook.id, pagesRead: 85 },
    ]);
    expect(await reopened.getReadingState(freshBook.id)).toMatchObject({
      cfi: 'after-release-cfi',
      xpath: '/after-release',
      percentage: 0.85,
      pendingSync: true,
      syncRevision: 2,
    });
    expect(await reopened.getPreferences(['uiTheme'])).toEqual(new Map([['uiTheme', 'fennec']]));

    // Phase 2: Shared-open resolution on a populated SQLite database where reset + deletion begin
    // and new-generation writes queue right before held pre-reset non-preference writes resume,
    // plus direct retired-handle transaction calls after the new connection is active.
    const coldPopulated = await reopenDatabase(reopened);
    const sharedOpenPause = pauseNextHook('beforeOpenDatabase');
    const sharedDeletePause = pauseNextHook('beforeDeleteDatabase');

    const warmOpen = coldPopulated.openDatabase();
    await sharedOpenPause.entered;
    const heldSharedStaleWrites = Promise.all([
      coldPopulated.saveServer(staleOverwriteServer),
      coldPopulated.saveServer(staleDistinctServer),
      coldPopulated.reconcileBooks(staleDistinctServer.id, [staleBook]),
      coldPopulated.saveLocalProgress(staleBook, 'shared-stale-cfi', '/shared-stale', 0.55),
      coldPopulated.markBookCompleted(staleBook),
      coldPopulated.saveRemoteProgress(staleBook, staleRemote, null),
    ]);

    const nextServer = {
      ...server,
      id: 'next-gen-server',
      displayName: 'Next Generation Kavita',
      baseUrl: 'https://next-gen.example.com',
    };
    const nextBook = {
      ...book,
      id: 'next-gen-server:3:30',
      serverId: nextServer.id,
      libraryId: 3,
      seriesId: 3,
      volumeId: 30,
      chapterId: 30,
      title: 'Next Generation Book',
    };
    let retiredHandle!: Awaited<ReturnType<typeof coldPopulated.openDatabase>>;
    let sharedReset!: Promise<void>;
    let sharedNextGenWrites!: Promise<[void, Map<string, string>, void]>;
    const triggerSharedReset = warmOpen.then((openedHandle) => {
      retiredHandle = openedHandle;
      sharedReset = coldPopulated.resetLocalDatabase();
      sharedNextGenWrites = Promise.all([
        coldPopulated.saveServer(nextServer),
        coldPopulated.reconcileBooks(nextServer.id, [nextBook]),
        coldPopulated.saveLocalProgress(nextBook, 'next-gen-cfi', '/next-gen', 0.8),
      ]);
    });

    sharedOpenPause.release();
    await triggerSharedReset;
    await sharedDeletePause.entered;
    const [, , sharedStaleRemap, , , sharedStaleRemote] = await heldSharedStaleWrites;
    expect(sharedStaleRemap).toEqual(new Map());
    expect(sharedStaleRemote).toBe(false);
    expect(native.isOpen).toBe(false);

    sharedDeletePause.release();
    await Promise.all([sharedReset, sharedNextGenWrites]);

    // Retired pre-reset connection handle cannot restore stale rows or touch the new connection.
    await coldPopulated.replaceBooksInTransaction(retiredHandle, staleDistinctServer.id, [
      staleBook,
    ]);
    expect(
      await coldPopulated.reconcileBooksInTransaction(retiredHandle, staleDistinctServer.id, [
        staleBook,
      ]),
    ).toEqual(new Map());
    expect(await coldPopulated.getServer()).toEqual(nextServer);
    expect(await coldPopulated.getBooks(freshServer.id)).toEqual([]);
    expect(await coldPopulated.getBooks(staleDistinctServer.id)).toEqual([]);
    expect(await coldPopulated.getBooks(nextServer.id)).toMatchObject([
      { id: nextBook.id, pagesRead: 80 },
    ]);
    expect(await coldPopulated.getReadingState(nextBook.id)).toMatchObject({
      cfi: 'next-gen-cfi',
      xpath: '/next-gen',
      percentage: 0.8,
      pendingSync: true,
    });

    // Direct openDatabase() retry without resetLocalDatabase() after a mid-migration failure closes the partial handle cleanly.
    await coldPopulated.resetLocalDatabase();
    let migrationCount = 0;
    native.onTransactionTask = () => {
      migrationCount += 1;
      if (migrationCount === 2) {
        native.onTransactionTask = null;
        throw new Error('injected startup migration failure before direct retry');
      }
    };
    await expect(coldPopulated.openDatabase()).rejects.toThrow(
      'injected startup migration failure before direct retry',
    );
    expect(native.database).toBeNull();
    expect(native.isOpen).toBe(false);

    const recoveredConn = await coldPopulated.openDatabase();
    expect(native.isOpen).toBe(true);
    expect(await recoveredConn.getVersion()).toEqual({ version: 21 });
  });

  it('drops exhausted SQLITE_BUSY revisions from getPreferences and does not commit them on a later unrelated write', async () => {
    const database = await importDatabase();
    await database.setPreferences(
      new Map([
        ['keepKey', 'baseline'],
        ['overwrittenKey', 'committed-old'],
      ]),
    );
    native.database?.exec('PRAGMA busy_timeout = 0');

    const lockHolder = new DatabaseSync(native.databasePath);
    lockHolder.exec('BEGIN IMMEDIATE');
    try {
      await expect(
        database.setPreferences(
          new Map([
            ['overwrittenKey', 'rejected-new'],
            ['exhaustedOnlyKey', 'rejected-only'],
          ]),
        ),
      ).rejects.toThrow(/database is locked|sqlite_busy/i);

      expect(
        await database.getPreferences(['keepKey', 'overwrittenKey', 'exhaustedOnlyKey']),
      ).toEqual(
        new Map([
          ['keepKey', 'baseline'],
          ['overwrittenKey', 'committed-old'],
        ]),
      );
    } finally {
      if (lockHolder.isOpen) {
        lockHolder.exec('ROLLBACK');
        lockHolder.close();
      }
    }

    await database.setPreferences(new Map([['unrelatedKey', 'committed-later']]));

    const expected = new Map([
      ['keepKey', 'baseline'],
      ['overwrittenKey', 'committed-old'],
      ['unrelatedKey', 'committed-later'],
    ]);
    expect(
      await database.getPreferences([
        'keepKey',
        'overwrittenKey',
        'exhaustedOnlyKey',
        'unrelatedKey',
      ]),
    ).toEqual(expected);

    const reopened = await reopenDatabase(database);
    expect(
      await reopened.getPreferences([
        'keepKey',
        'overwrittenKey',
        'exhaustedOnlyKey',
        'unrelatedKey',
      ]),
    ).toEqual(expected);
  });

  it('drops only failed revisions still owned by an exhausted SQLITE_BUSY batch while preserving and scheduling newer values', async () => {
    let preferenceRunAttempts = 0;
    let onMidRetryLockError: (() => void) | null = null;
    let onTerminalLockError: (() => void) | null = null;
    native.createAdapter = () => {
      const base = createSqliteTestAdapter(native);
      return {
        ...base,
        async run(statement: string, values: unknown[] = []) {
          if (!statement.includes('INSERT INTO preferences')) {
            return base.run(statement, values);
          }
          preferenceRunAttempts += 1;
          try {
            return await base.run(statement, values);
          } catch (error) {
            if (preferenceRunAttempts === 3 && onMidRetryLockError) {
              const hook = onMidRetryLockError;
              onMidRetryLockError = null;
              hook();
            }
            if (preferenceRunAttempts === 6 && onTerminalLockError) {
              const hook = onTerminalLockError;
              onTerminalLockError = null;
              hook();
            }
            throw error;
          }
        },
      };
    };

    const database = await importDatabase();
    await database.openDatabase();
    native.database?.exec('PRAGMA busy_timeout = 0');

    const lockHolder = new DatabaseSync(native.databasePath);
    lockHolder.exec('BEGIN IMMEDIATE');
    let newerWrite: Promise<void> | undefined;
    let terminalNewerWrite: Promise<void> | undefined;
    onMidRetryLockError = () => {
      newerWrite = database.setPreferences(
        new Map([
          ['sharedKey', 'newer-value'],
          ['newerOnlyKey', 'fresh-value'],
        ]),
      );
    };
    onTerminalLockError = () => {
      if (lockHolder.isOpen) {
        lockHolder.exec('ROLLBACK');
        lockHolder.close();
      }
      terminalNewerWrite = database.setPreferences(new Map([['terminalNewerKey', 'latest-value']]));
    };

    try {
      const exhaustedWrite = database.setPreferences(
        new Map([
          ['staleFailedKey', 'dropped-value'],
          ['sharedKey', 'stale-rejected-value'],
        ]),
      );

      await expect(exhaustedWrite).rejects.toThrow(/database is locked|sqlite_busy/i);
      expect(newerWrite).toBeDefined();
      expect(terminalNewerWrite).toBeDefined();
      await expect(newerWrite).resolves.toBeUndefined();
      await expect(terminalNewerWrite).resolves.toBeUndefined();
      expect(preferenceRunAttempts).toBe(7);
    } finally {
      if (lockHolder.isOpen) {
        lockHolder.exec('ROLLBACK');
        lockHolder.close();
      }
    }

    await database.setPreferences(new Map([['unrelatedLaterKey', 'unrelated-value']]));

    const expected = new Map([
      ['sharedKey', 'newer-value'],
      ['newerOnlyKey', 'fresh-value'],
      ['terminalNewerKey', 'latest-value'],
      ['unrelatedLaterKey', 'unrelated-value'],
    ]);
    expect(
      await database.getPreferences([
        'staleFailedKey',
        'sharedKey',
        'newerOnlyKey',
        'terminalNewerKey',
        'unrelatedLaterKey',
      ]),
    ).toEqual(expected);

    const reopened = await reopenDatabase(database);
    expect(
      await reopened.getPreferences([
        'staleFailedKey',
        'sharedKey',
        'newerOnlyKey',
        'terminalNewerKey',
        'unrelatedLaterKey',
      ]),
    ).toEqual(expected);
  });

  it('drops exhausted SQLITE_BUSY revisions during database open before a subsequent read and unrelated write', async () => {
    const database = await importDatabase();
    await database.setPreferences(
      new Map([
        ['keepKey', 'baseline'],
        ['overwrittenKey', 'committed-old'],
      ]),
    );

    // Close the active connection and import a fresh module instance so setPreferences must openDatabase()
    const coldDatabase = await reopenDatabase(database);
    const lockHolder = new DatabaseSync(native.databasePath);
    lockHolder.exec('BEGIN EXCLUSIVE');
    native.createAdapter = () => {
      const base = createSqliteTestAdapter(native);
      return {
        ...base,
        async query(statement: string, values: unknown[] = []) {
          if (lockHolder.isOpen && statement.startsWith('PRAGMA busy_timeout')) {
            return base.query('PRAGMA busy_timeout = 0;');
          }
          return base.query(statement, values);
        },
      };
    };
    try {
      await expect(
        coldDatabase.setPreferences(
          new Map([
            ['overwrittenKey', 'rejected-during-open'],
            ['exhaustedOpenKey', 'rejected-open-only'],
          ]),
        ),
      ).rejects.toThrow(/database is locked|sqlite_busy/i);
    } finally {
      if (lockHolder.isOpen) {
        lockHolder.exec('ROLLBACK');
        lockHolder.close();
      }
    }

    expect(
      await coldDatabase.getPreferences(['keepKey', 'overwrittenKey', 'exhaustedOpenKey']),
    ).toEqual(
      new Map([
        ['keepKey', 'baseline'],
        ['overwrittenKey', 'committed-old'],
      ]),
    );

    await coldDatabase.setPreferences(new Map([['unrelatedKey', 'committed-after-open-recovery']]));

    const expected = new Map([
      ['keepKey', 'baseline'],
      ['overwrittenKey', 'committed-old'],
      ['unrelatedKey', 'committed-after-open-recovery'],
    ]);
    expect(
      await coldDatabase.getPreferences([
        'keepKey',
        'overwrittenKey',
        'exhaustedOpenKey',
        'unrelatedKey',
      ]),
    ).toEqual(expected);

    const verifiedAfterReopen = await reopenDatabase(coldDatabase);
    expect(
      await verifiedAfterReopen.getPreferences([
        'keepKey',
        'overwrittenKey',
        'exhaustedOpenKey',
        'unrelatedKey',
      ]),
    ).toEqual(expected);
  });

  it('merges concurrent setPreferences calls queued with a stale book.id during reconcileBooks onto the remapped row', async () => {
    const database = await importDatabase();
    const primaryServer = { ...server, id: 'primary' };
    const initialBook = {
      ...book,
      id: 'primary:42:100',
      serverId: 'primary',
      libraryId: 3,
      seriesId: 42,
      volumeId: 420,
      chapterId: 100,
      title: 'The Farthest Shore',
      author: 'Ursula K. Le Guin',
      series: 'Earthsea Cycle',
      pages: 210,
      chapterKey: 'isbn:9780689845352',
    };
    await database.saveServer(primaryServer);
    await database.reconcileBooks('primary', [initialBook]);
    await database.setPreference(
      'readerAnnotations:primary:42:100',
      '[{"id":"ann-existing","cfi":"epubcfi(/6/2!/4/2/1:0)","excerpt":"Existing","note":"First","createdAt":"2026-09-01T00:00:00.000Z","updatedAt":"2026-09-01T00:00:00.000Z"}]',
    );

    let concurrentPrefWrite: Promise<void> | undefined;
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      concurrentPrefWrite = database.setPreferences(
        new Map([
          [
            'readerAnnotations:primary:42:100',
            '[{"id":"ann-concurrent","cfi":"epubcfi(/6/4!/4/2/1:0)","excerpt":"Concurrent","note":"Saved during refresh","createdAt":"2026-09-02T00:00:00.000Z","updatedAt":"2026-09-02T00:00:00.000Z"}]',
          ],
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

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
    expect(concurrentPrefWrite).toBeDefined();
    await concurrentPrefWrite;

    const prefs = await database.getPreferences([
      'readerAnnotations:primary:42:100',
      'readerAnnotations:primary:43:102',
    ]);
    expect(prefs.has('readerAnnotations:primary:42:100')).toBe(false);
    const mergedAnnotations = JSON.parse(
      prefs.get('readerAnnotations:primary:43:102') ?? '[]',
    ) as Array<{ id: string; note: string }>;
    expect(mergedAnnotations.map((entry) => entry.id)).toEqual(['ann-existing', 'ann-concurrent']);
  });

  it('redirects concurrent saveLocalProgress calls queued with a stale book.id during reconcileBooks to the remapped row', async () => {
    const database = await importDatabase();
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
    native.onTransactionTask = async (index) => {
      if (index !== 0) return;
      native.onTransactionTask = null;
      // Reader turns a page with the pre-remap BookRecord while reconcileBooks is mid-transaction
      concurrentSave = database.saveLocalProgress(
        initialBook,
        'epubcfi(/6/14)',
        '//body/DocFragment[7]/body/p[3]',
        0.75,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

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
      bookScrollId: '//body/p[3]',
    });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
  });

  it('redirects stale-ID markDownloaded to remapped rows and prunes only unretained removed books on removeDownload', async () => {
    const database = await importDatabase();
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
    await database.removeDownloads(['primary:42:101', annotatedVanished.id]);

    const remaining = await database.getBooks('primary');
    expect(remaining.map((b) => b.id)).toEqual([annotatedVanished.id]);
    expect(remaining[0]).toMatchObject({
      id: annotatedVanished.id,
      remoteAvailable: false,
      downloadPath: null,
      downloadStatus: 'none',
      hasLocalData: true,
    });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
  });

  it('upgrades a populated v7 SQLite file (including pre-existing remote_file_size) idempotently to v16 during openDatabase and syncs remapped progress', async () => {
    const { migrations } = await import('./schema');
    const seeded = new DatabaseSync(native.databasePath);
    seeded.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.slice(0, 7)) {
      seeded.exec(migration.statements);
      seeded.exec(`PRAGMA user_version = ${migration.version};`);
    }
    seeded.exec('ALTER TABLE books ADD COLUMN remote_file_size INTEGER;');
    const ts = '2026-08-15T00:00:00.000Z';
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
    seeded.close();

    const database = await importDatabase();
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
        pageNum: 108,
        bookScrollId: null,
      }),
    ]);

    const columns = (
      native.database?.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>
    ).map((col) => col.name);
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
    ]);

    const rawRow = native.database
      ?.prepare(
        `SELECT remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, has_cover_image
         FROM books WHERE id='server:42:101'`,
      )
      .get();
    expect(rawRow).toEqual({
      remote_file_size: 260000,
      downloaded_bytes: 220000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780547773742',
      has_cover_image: null,
    });
    const versionRow = native.database?.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(versionRow.user_version).toBe(21);
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
  });

  it('replays a populated on-disk SQLite file through #330 v8 -> #328 v9 -> #339 v10 -> #345 v11 -> #432 v12 -> #447 v13 -> #393 v14 -> #392 v15 -> v16 and verifies multi-EPUB progress isolation and retention via openDatabase()', async () => {
    const { migrations } = await import('./schema');
    const seeded = new DatabaseSync(native.databasePath);
    seeded.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.slice(0, 8)) {
      seeded.exec(migration.statements);
      seeded.exec(`PRAGMA user_version = ${migration.version};`);
    }
    const ts = '2026-09-01T00:00:00.000Z';
    seeded
      .prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
          VALUES (?, ?, ?, ?, '0.8.8', ?)`,
      )
      .run(server.id, server.displayName, server.baseUrl, server.credentialRef, ts);
    seeded
      .prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           format, metadata_refreshed_at, download_path, download_status, file_size,
           remote_file_size, downloaded_bytes, downloaded_pages, chapter_key,
           pages, pages_read, created_at, last_read_at, remote_available)
          VALUES
            ('server:82:1406', ?, 1, 82, 188, 1406, 'Vol 3', 'Rawlinson', 'Ancient World',
             'epub', ?, 'books/legacy-vol3.epub', 'available', 1955734,
             1955734, 1955734, 5, 'number:3', 9, 3, ?, ?, 1),
            ('server:77:700', ?, 1, 77, 70, 700, 'Annotated Classic', 'Rawlinson', 'Ancient World',
             'epub', ?, 'books/classic.epub', 'available', 40960,
             40960, 40960, 60, 'number:700', 60, 10, ?, ?, 1)`,
      )
      .run(server.id, ts, ts, ts, server.id, ts, ts, ts);
    seeded
      .prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, synced_local_updated_at, pending_sync, sync_revision)
          VALUES ('server:82:1406', 'epubcfi(/6/2!/4/8)', '/body/p[8]', 0.6, ?, '2026-08-31T00:00:00.000Z', 1, 2)`,
      )
      .run(ts);
    seeded
      .prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, created_at, updated_at, revision)
          VALUES ('server:82:1406', '{"libraryId":1,"seriesId":82,"volumeId":188,"chapterId":1406,"pageNum":3}', ?, ?, 2)`,
      )
      .run(ts, ts);
    seeded.close();

    // 1) Open at v8 -> upgrades seamlessly through #328 v9 .. v16 via openDatabase().
    const database = await importDatabase();
    await database.openDatabase();
    expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });

    // 2) Populate downstream v10..v14 tables/columns on disk and reopen via openDatabase().
    native
      .database!.prepare(
        `UPDATE books
           SET sort_order = 3, min_number = 3, volume_number = 188,
               writers_json = '["Rawlinson"]', has_cover_image = 0
         WHERE id = 'server:82:1406'`,
      )
      .run();
    native
      .database!.prepare(
        `INSERT INTO annotations (id, book_id, cfi, xpath, excerpt, note, created_at, updated_at, sync_state, sync_revision)
         VALUES
           ('ann-vol3', 'server:82:1406', 'epubcfi(/6/2!/4/8)', '/body/p[8]', 'Babylon', 'Primary note', ?, ?, 'pending_create', 1),
           ('ann-classic', 'server:77:700', 'epubcfi(/6/4!/4/2)', '/body/p[2]', 'Classic quote', 'Retain me', ?, ?, 'synced', 0)`,
      )
      .run(ts, ts, ts, ts);
    native
      .database!.prepare(
        `INSERT INTO server_libraries (server_id, library_id, name, library_type)
         VALUES (?, 1, 'Ancient Library', 2)`,
      )
      .run(server.id);
    native
      .database!.prepare(
        `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
         VALUES ('server:collection:1', ?, 'collection', 1, 'Ancient', 1, 0, ?)`,
      )
      .run(server.id, ts);
    native
      .database!.prepare(
        `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
         VALUES ('server:collection:1', 0, 82, 1406)`,
      )
      .run();

    const v16Db = await reopenDatabase(database);
    await v16Db.openDatabase();
    expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });

    // 3) Reconcile multi-EPUB chapter on integrated v16 via mapSeriesToBooks (reversed chapter.files order)
    //    while dropping server:77:700 remotely, then refresh again in normal order after local secondary progress.
    const mapMultiEpubSnapshot = (order: 'normal' | 'reversed') => {
      const seriesMeta = normalizeSeriesPage([
        {
          id: 82,
          libraryId: 1,
          name: 'Ancient World',
          format: 3,
          pages: 9,
          pagesRead: 3,
          created: ts,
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
            sortOrder: 3,
            pages: 9,
            pagesRead: 3,
            lastReadingProgressUtc: ts,
            hasMultipleFiles: true,
            writers: [{ id: 1, name: 'Rawlinson' }],
            files: order === 'normal' ? [file2114, file2115] : [file2115, file2114],
          },
        ],
      });
      return mapSeriesToBooks(server.id, seriesMeta, detail);
    };

    const reversedMapped = mapMultiEpubSnapshot('reversed');
    expect(reversedMapped.map((entry) => entry.fileId)).toEqual([2115, 2114]);
    const secondaryEpub = reversedMapped.find((entry) => entry.fileId === 2115)!;
    const remapped = await v16Db.reconcileBooks(server.id, reversedMapped);
    expect(remapped).toEqual(new Map([['server:82:1406', 'server:82:1406:2114']]));

    // Secondary EPUB saves local progress without enqueuing remote sync; annotated vanished book survives removeDownload.
    await v16Db.saveLocalProgress(secondaryEpub, 'epubcfi(/6/4!/4/6)', '/body/p[4]', 0.5);
    await v16Db.reconcileBooks(server.id, mapMultiEpubSnapshot('normal'), {
      snapshotStartedAt: '2099-01-01T00:00:00.000Z',
    });
    await v16Db.removeDownload('server:77:700');

    const pending = await v16Db.getPendingSync(server.id);
    expect(pending.map((item) => item.bookId)).toEqual([]);
    expect(
      native
        .database!.prepare(
          'SELECT sort_order, writers_json, has_cover_image, download_path, chapter_epub_index, sync_progress FROM books WHERE id = ?',
        )
        .get('server:82:1406:2114'),
    ).toEqual({
      sort_order: 3,
      writers_json: '["Rawlinson"]',
      has_cover_image: 0,
      download_path: 'books/legacy-vol3.epub',
      chapter_epub_index: 0,
      sync_progress: 0,
    });
    expect(
      native
        .database!.prepare(
          'SELECT pages_read, chapter_epub_index, sync_progress FROM books WHERE id = ?',
        )
        .get('server:82:1406:2115'),
    ).toEqual({
      pages_read: 2,
      chapter_epub_index: 1,
      sync_progress: 0,
    });
    expect(
      native
        .database!.prepare('SELECT id, remote_available, download_path FROM books WHERE id = ?')
        .get('server:77:700'),
    ).toEqual({
      id: 'server:77:700',
      remote_available: 0,
      download_path: null,
    });

    // 4) Reopen via openDatabase() and verify user_version = 16 and backfilled local_synced_at are preserved.
    const reopenedFinalDb = await reopenDatabase(v16Db);
    await reopenedFinalDb.openDatabase();
    expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
    expect(
      native
        .database!.prepare('SELECT local_synced_at FROM reading_state WHERE book_id = ?')
        .get('server:82:1406:2114'),
    ).toEqual({ local_synced_at: '2026-08-31T00:00:00.000Z' });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
  });

  it('replays v8..v13 in order and upgrades a populated v13 SQLite file through v14..v16 across rollback, retry, and reopen while preserving cover and progress data', async () => {
    const { migrations, V13_MIGRATION_VERSION, V21_MIGRATION_VERSION } = await import('./schema');
    const ts = '2026-08-20T00:00:00.000Z';
    const seeded = new DatabaseSync(native.databasePath);
    seeded.exec('PRAGMA foreign_keys = ON;');
    for (const migration of migrations.filter((entry) => entry.version <= 8)) {
      seeded.exec(migration.statements);
      seeded.exec(`PRAGMA user_version = ${migration.version};`);
    }

    seeded
      .prepare(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(server.id, server.displayName, server.baseUrl, server.credentialRef, '0.8.4', ts);
    seeded
      .prepare(
        `INSERT INTO books
          (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
           description_html, cover_path, format, metadata_refreshed_at, download_path,
           download_status, file_size, pages, pages_read, created_at, last_read_at,
           remote_available, remote_file_size, downloaded_bytes, downloaded_pages, chapter_key)
          VALUES
          ('server:42:100', ?, 1, 42, 10, 100, 'Earthsea', 'Ursula K. Le Guin', 'Earthsea Cycle',
           '<p>Ged</p>', 'covers/server/42.jpg', 'epub', ?, 'books/server-42-100.epub',
           'available', 220000, 200, 90, ?, ?, 1, 220000, 220000, 200, 'isbn:9780547773742'),
          ('server:43:101', ?, 1, 43, 11, 101, 'Tehanu', 'Ursula K. Le Guin', 'Earthsea Cycle',
           '<p>Tenar</p>', NULL, 'epub', ?, NULL,
           'none', 180000, 180, 45, ?, ?, 1, 180000, NULL, NULL, 'isbn:9780689845376')`,
      )
      .run(server.id, ts, ts, ts, server.id, ts, ts, ts);
    seeded
      .prepare(
        `INSERT INTO reading_state
          (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync, sync_revision)
          VALUES ('server:42:100', 'epubcfi(/6/4!/4/2)', '/body/p[9]', 0.45, ?, 1, 3)`,
      )
      .run(ts);
    seeded
      .prepare(
        `INSERT INTO sync_queue
          (book_id, payload_json, attempt_count, last_attempt_at, last_error, created_at, updated_at, revision)
          VALUES ('server:42:100', ?, 1, ?, 'HTTP 503', ?, ?, 3)`,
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
        ts,
      );

    // Ordered replay through v9 -> v10 -> v11 -> v12 -> v13 (#328 -> #339 -> #345 -> #432 -> #447).
    const orderedPredecessors = migrations.filter(
      (entry) => entry.version >= 9 && entry.version <= V13_MIGRATION_VERSION,
    );
    expect(orderedPredecessors.map((entry) => entry.version)).toEqual([9, 10, 11, 12, 13]);
    for (const migration of orderedPredecessors) {
      seeded.exec(migration.statements);
      seeded.exec(`PRAGMA user_version = ${migration.version};`);
      if (migration.version === 9) {
        seeded
          .prepare(
            `UPDATE books
              SET file_id=777, file_name='earthsea.epub', chapter_epub_index=0,
                  multi_file_chapter=0, sync_progress=1
              WHERE id='server:42:100'`,
          )
          .run();
      } else if (migration.version === 10) {
        seeded
          .prepare(
            "UPDATE books SET sort_order=1, min_number=1, volume_number=1 WHERE id='server:42:100'",
          )
          .run();
      } else if (migration.version === 11) {
        seeded
          .prepare(
            `INSERT INTO annotations
              (id, book_id, remote_id, cfi, xpath, excerpt, note, created_at, updated_at)
              VALUES ('ann-42', 'server:42:100', 501, 'epubcfi(/6/4!/4/2)', '/body/p[9]',
                      'Silence must be kept', 'Roke', ?, ?)`,
          )
          .run(ts, ts);
        seeded
          .prepare(
            `INSERT INTO bookmarks
              (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label, saved_at, updated_at)
              VALUES ('bm-42', 'server:42:100', 601, 'epubcfi(/6/4!/4/2)', '/body/p[9]',
                      'ch3.xhtml', 0.45, 90, 'Chapter 3', ?, ?)`,
          )
          .run(ts, ts);
        seeded
          .prepare(
            `INSERT INTO reading_history
              (book_id, id, cfi, href, percentage, label, saved_at)
              VALUES ('server:42:100', 'hist-42', 'epubcfi(/6/4!/4/2)', 'ch3.xhtml', 0.45, '45%', ?)`,
          )
          .run(ts);
      } else if (migration.version === 12) {
        seeded
          .prepare("UPDATE books SET writers_json=? WHERE id='server:42:100'")
          .run('["Ursula K. Le Guin"]');
        seeded
          .prepare(
            `INSERT INTO server_libraries (server_id, library_id, name, library_type)
              VALUES (?, 1, 'Fantasy', 2)`,
          )
          .run(server.id);
        seeded
          .prepare(
            `INSERT INTO shelves (id, server_id, kind, remote_id, title, promoted, sort_order, updated_at)
              VALUES ('shelf-earthsea', ?, 'collection', 12, 'Earthsea', 1, 0, ?)`,
          )
          .run(server.id, ts);
        seeded
          .prepare(
            `INSERT INTO shelf_items (shelf_id, item_order, series_id, chapter_id)
              VALUES ('shelf-earthsea', 0, 42, 100)`,
          )
          .run();
      } else if (migration.version === 13) {
        seeded
          .prepare(
            `UPDATE sync_queue
              SET last_error_key='sync.error.httpStatus', last_error_params='{"status":503}'
              WHERE book_id='server:42:100'`,
          )
          .run();
      }
    }
    seeded.close();

    const currentDatabase = (): DatabaseSync | null => native.database;
    function inspectDiskDatabase<T>(inspect: (inspector: DatabaseSync) => T): T {
      const inspector = new DatabaseSync(native.databasePath);
      try {
        return inspect(inspector);
      } finally {
        inspector.close();
      }
    }

    // 1. Fail mid-v14 upgrade after ALTER TABLE and verify complete rollback to v13 + closed handle.
    const failedAttempt = await importDatabase();
    native.failTransactionAt = 1;
    await expect(failedAttempt.openDatabase()).rejects.toThrow('injected transaction failure at 1');
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(inspectDiskDatabase((db) => db.prepare('PRAGMA user_version').get())).toEqual({
      user_version: V13_MIGRATION_VERSION,
    });
    const rolledBackColumns = inspectDiskDatabase(
      (db) => db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>,
    ).map((col) => col.name);
    expect(rolledBackColumns).not.toContain('has_cover_image');

    // 2. Retry openDatabase() on the rolled-back v13 file and verify v14..v16 upgrade preserves all rows.
    const retried = await importDatabase();
    await retried.openDatabase();
    expect(
      (currentDatabase()?.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
    ).toBe(V21_MIGRATION_VERSION);
    expect(currentDatabase()?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);

    const upgradedCovered = await retried.getBookById('server:42:100');
    const upgradedCoverless = await retried.getBookById('server:43:101');
    expect(upgradedCovered).toMatchObject({
      id: 'server:42:100',
      downloadPath: 'books/server-42-100.epub',
      downloadStatus: 'available',
      pagesRead: 90,
      lastReadAt: ts,
    });
    expect(upgradedCovered?.hasCoverImage).toBeUndefined();
    expect(upgradedCoverless?.hasCoverImage).toBeUndefined();
    expect(
      currentDatabase()
        ?.prepare(
          `SELECT cover_path, file_id, sort_order, writers_json, has_cover_image
           FROM books WHERE id='server:42:100'`,
        )
        .get(),
    ).toEqual({
      cover_path: 'covers/server/42.jpg',
      file_id: 777,
      sort_order: 1,
      writers_json: '["Ursula K. Le Guin"]',
      has_cover_image: null,
    });
    expect(
      currentDatabase()
        ?.prepare('SELECT last_error_key, last_error_params FROM sync_queue WHERE book_id=?')
        .get('server:42:100'),
    ).toEqual({
      last_error_key: 'sync.error.httpStatus',
      last_error_params: '{"status":503}',
    });
    expect(await retried.getReadingState('server:42:100')).toMatchObject({
      cfi: 'epubcfi(/6/4!/4/2)',
      xpath: '/body/p[9]',
      percentage: 0.45,
      pendingSync: true,
      syncRevision: 3,
    });
    expect(await retried.getPendingSync(server.id)).toMatchObject([
      { bookId: 'server:42:100', revision: 3 },
    ]);

    // 3. Persist cover presence + local progress and reopen the v14 database file.
    await retried.reconcileBooks(server.id, [
      {
        ...upgradedCovered!,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 220000,
        hasCoverImage: true,
      },
      {
        ...upgradedCoverless!,
        hasCoverImage: false,
      },
    ]);
    await retried.saveLocalProgress(upgradedCoverless!, 'epubcfi(/6/8!/4/2)', '/body/p[12]', 0.5);

    const reopened = await reopenDatabase(retried);
    await reopened.openDatabase();
    expect(
      (currentDatabase()?.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
    ).toBe(V21_MIGRATION_VERSION);
    expect(currentDatabase()?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);

    const reopenedBooks = [...(await reopened.getBooks(server.id))].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    expect(
      reopenedBooks.map((item) => [item.id, item.hasCoverImage, item.pagesRead, item.downloadPath]),
    ).toEqual([
      ['server:42:100', true, 90, 'books/server-42-100.epub'],
      ['server:43:101', false, 90, null],
    ]);
    expect((await reopened.getBookById('server:42:100'))?.hasCoverImage).toBe(true);
    expect((await reopened.getBookById('server:43:101'))?.hasCoverImage).toBe(false);
    expect(
      currentDatabase()
        ?.prepare("SELECT cover_path, has_cover_image FROM books WHERE id='server:42:100'")
        .get(),
    ).toEqual({
      cover_path: 'covers/server/42.jpg',
      has_cover_image: 1,
    });
    expect(await reopened.getReadingState('server:42:100')).toMatchObject({
      cfi: 'epubcfi(/6/4!/4/2)',
      pendingSync: true,
      syncRevision: 3,
    });
    expect(await reopened.getReadingState('server:43:101')).toMatchObject({
      cfi: 'epubcfi(/6/8!/4/2)',
      pendingSync: true,
      syncRevision: 1,
    });
    expect(await reopened.getPendingSync(server.id)).toHaveLength(2);
  });

  it('rolls back failed populated v6-to-v8 upgrades cleanly, succeeds on in-process and reopened retries, and cleans up WAL files on reset after migration-setup failure', async () => {
    const { migrations } = await import('./schema');
    const ts = '2026-08-20T00:00:00.000Z';
    const bookmarkValue = JSON.stringify([
      {
        id: 'bm-1',
        cfi: 'epubcfi(/6/4)',
        href: 'ch1.xhtml',
        percentage: 0.45,
        label: '45%',
        savedAt: ts,
      },
    ]);

    function writePopulatedV6File(): void {
      const seeded = new DatabaseSync(native.databasePath);
      seeded.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations.slice(0, 6)) {
        seeded.exec(migration.statements);
        seeded.exec(`PRAGMA user_version = ${migration.version};`);
      }
      seeded
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES (?, ?, ?, ?, '0.8.4', ?)`,
        )
        .run(server.id, server.displayName, server.baseUrl, server.credentialRef, ts);
      seeded
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
             pages, pages_read, created_at, last_read_at, remote_available)
            VALUES ('server:42:100', ?, 1, 42, 10, 100, 'Left Hand of Darkness', 'Ursula K. Le Guin',
             'Hainish Cycle', '<p>Gethen</p>', 'epub', ?, 'books/gethen.epub', 'available', 220000,
             200, 90, ?, ?, 1)`,
        )
        .run(server.id, ts, ts, ts);
      seeded
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync)
            VALUES ('server:42:100', 'epubcfi(/6/4)', '/body/p[9]', 0.45, ?, 1)`,
        )
        .run(ts);
      seeded
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, created_at, updated_at, revision)
            VALUES ('server:42:100', ?, ?, ?, 5)`,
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
      const insertPref = seeded.prepare(
        'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
      );
      insertPref.run('readerBookmarks:server:42:100', bookmarkValue, ts);
      insertPref.run('uiTheme', 'eink', ts);
      seeded.close();
    }

    writePopulatedV6File();
    const database = await importDatabase();

    function inspectDiskDatabase<T>(inspect: (inspector: DatabaseSync) => T): T {
      const inspector = new DatabaseSync(native.databasePath);
      try {
        return inspect(inspector);
      } finally {
        inspector.close();
      }
    }

    // Step 1: Migration setup (PRAGMA table_info) fails after WAL is enabled; partial handle closes and v6 data stays untouched.
    native.failPragmaContains = 'PRAGMA table_info';
    await expect(database.openDatabase()).rejects.toThrow(
      'injected pragma failure for PRAGMA table_info',
    );
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(native.hasRegisteredConnection).toBe(false);
    expect(inspectDiskDatabase((db) => db.prepare('PRAGMA user_version').get())).toEqual({
      user_version: 6,
    });

    // Step 2: Retry opens a fresh connection, advances v6 -> v7, fails mid-v8 DDL, closes handle, and rolls back v8 atomically.
    let taskCount = 0;
    native.onTransactionTask = () => {
      taskCount += 1;
      if (taskCount === 5) {
        native.onTransactionTask = null;
        throw new Error('injected mid-v8 DDL failure');
      }
    };
    await expect(database.openDatabase()).rejects.toThrow('injected mid-v8 DDL failure');
    expect(native.isOpen).toBe(false);
    expect(native.database).toBeNull();
    expect(native.hasRegisteredConnection).toBe(false);
    expect(native.retrieveConnectionCalls).toBe(0);
    expect(inspectDiskDatabase((db) => db.prepare('PRAGMA user_version').get())).toEqual({
      user_version: 7,
    });
    const v7BookCols = inspectDiskDatabase(
      (db) => db.prepare("PRAGMA table_info('books')").all() as Array<{ name: string }>,
    ).map((col) => col.name);
    expect(v7BookCols).not.toContain('remote_file_size');
    expect(v7BookCols).not.toContain('downloaded_bytes');
    expect(inspectDiskDatabase((db) => db.prepare('PRAGMA foreign_key_check').all())).toEqual([]);

    // Step 3: In-process retry completes v7 -> v14 on a fresh connection and preserves all populated state across reopen.
    await expect(database.openDatabase()).resolves.toBeDefined();
    expect(native.createConnectionCalls).toBe(3);
    const reopened = await reopenDatabase(database);
    expect(await reopened.getServer()).toMatchObject({ id: server.id, kavitaVersion: '0.8.4' });
    expect(await reopened.getBooks(server.id)).toEqual([
      expect.objectContaining({
        id: 'server:42:100',
        pages: 200,
        pagesRead: 90,
        downloadPath: 'books/gethen.epub',
        downloadedBytes: 220000,
        downloadedPages: 200,
        hasLocalData: true,
      }),
    ]);
    expect(await reopened.getReadingState('server:42:100')).toMatchObject({
      cfi: 'epubcfi(/6/4)',
      xpath: '/body/p[9]',
      percentage: 0.45,
      pendingSync: true,
      syncRevision: 5,
    });
    expect(await reopened.getPendingSync(server.id)).toMatchObject([
      { bookId: 'server:42:100', revision: 5 },
    ]);
    expect(await reopened.getPreferences(['readerBookmarks:server:42:100', 'uiTheme'])).toEqual(
      new Map([
        ['readerBookmarks:server:42:100', bookmarkValue],
        ['uiTheme', 'eink'],
      ]),
    );
    expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Step 4: Reset after a populated migration-setup failure cleans up storage while gating opens.
    await reopened.resetLocalDatabase();
    expect(readdirSync(directory)).toEqual([]);
    writePopulatedV6File();

    native.failPragmaContains = 'PRAGMA table_info';
    await expect(reopened.openDatabase()).rejects.toThrow(
      'injected pragma failure for PRAGMA table_info',
    );
    expect(native.isOpen).toBe(false);

    const deletePause = pauseNextHook('beforeDeleteDatabase');
    const freshServer = { ...server, id: 'post-reset-server', displayName: 'Post Reset' };
    const resetting = reopened.resetLocalDatabase();
    await deletePause.entered;
    expect(native.isOpen).toBe(false);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(false);
    expect(existsSync(`${native.databasePath}-shm`)).toBe(false);

    const gatedWrite = reopened.saveServer(freshServer);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(native.isOpen).toBe(false);

    deletePause.release();
    await Promise.all([resetting, gatedWrite]);
    expect(await reopened.getServer()).toEqual(freshServer);
    expect(await reopened.getBooks(server.id)).toEqual([]);
    expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
  });

  it('returns false from saveRemoteProgress when the book has vanished and expected state is null', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    const remote = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 55,
      bookScrollId: '/vanished-remote',
      lastModifiedUtc: '2026-02-01T00:00:00.000Z',
    };

    const missingBook = { ...book, id: 'server:99:999', seriesId: 99, chapterId: 999 };
    expect(await database.saveRemoteProgress(missingBook, remote, null)).toBe(false);
    expect(await database.getReadingState(missingBook.id)).toBeNull();

    await database.reconcileBooks(server.id, []);
    expect(await database.getBooks(server.id)).toEqual([]);
    expect(await database.saveRemoteProgress(book, remote, null)).toBe(false);
    expect(await database.getReadingState(book.id)).toBeNull();
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(
      native.database
        ?.prepare(
          'SELECT (SELECT COUNT(*) FROM books) AS books_count, (SELECT COUNT(*) FROM reading_state) AS reading_count',
        )
        .get(),
    ).toEqual({ books_count: 0, reading_count: 0 });
  });

  it('aborts repeated resetLocalDatabase calls without unlinking main DB when an active SQLite reader blocks WAL checkpoint/transition, preserves #296 busy timeout and reset-generation checks, then succeeds once released', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    expect(existsSync(native.databasePath)).toBe(true);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
    expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });

    // Hold a real SQLite read snapshot on an older WAL frame, then commit a newer WAL frame so
    // PRAGMA wal_checkpoint(TRUNCATE) genuinely returns busy=1 in C SQLite across repeated resets.
    const reader = new DatabaseSync(native.databasePath, { timeout: 0 });
    let releaseHeldQuery: () => void = () => undefined;
    let staleProgressAcrossRefusedResets: Promise<void> | undefined;
    try {
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT COUNT(*) AS count FROM books').get()).toEqual({ count: 1 });

      await database.saveLocalProgress(book, 'uncheckpointed-cfi', '/uncheckpointed', 0.85);
      native.closeConnectionCalls = 0;

      // First reset while reader holds the lock: aborts before deletion and retains open WAL handle + registry + 5000ms busy_timeout.
      await expect(database.resetLocalDatabase()).rejects.toThrow(
        /Could not reset local storage:.*(WAL checkpoint busy|journal_mode=DELETE|locked)/,
      );
      expect(native.isOpen).toBe(true);
      expect(native.closeConnectionCalls).toBe(0);
      expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

      // Hold startup configuration after reusing the open wrapper to verify reset waits for the
      // active open and still drops pre-second-reset writes across repeated resets.
      let markHeldEntered!: () => void;
      const heldEntered = new Promise<void>((resolve) => {
        markHeldEntered = resolve;
      });
      native.beforeQuery = (statement) => {
        if (statement === 'PRAGMA journal_mode = WAL;') {
          native.beforeQuery = null;
          return new Promise<void>((resolve) => {
            releaseHeldQuery = resolve;
            markHeldEntered();
          });
        }
      };
      staleProgressAcrossRefusedResets = database.saveLocalProgress(
        book,
        'stale-between-refused-resets',
        '/stale-between',
        0.99,
      );
      await heldEntered;

      // Reset waits for the in-flight open before checking the still-held WAL reader.
      const repeatedReset = database.resetLocalDatabase();
      let repeatedResetSettled = false;
      void repeatedReset.then(
        () => {
          repeatedResetSettled = true;
        },
        () => {
          repeatedResetSettled = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(repeatedResetSettled).toBe(false);
      expect(native.isOpen).toBe(true);
      expect(native.closeConnectionCalls).toBe(0);
      expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      releaseHeldQuery();
      await expect(repeatedReset).rejects.toThrow(
        /Could not reset local storage:.*(WAL checkpoint busy|journal_mode=DELETE|locked)/,
      );
    } finally {
      try {
        reader.exec('ROLLBACK');
      } catch {
        // Already ended.
      }
      reader.close();
    }

    releaseHeldQuery();
    await staleProgressAcrossRefusedResets;

    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'uncheckpointed-cfi',
      percentage: 0.85,
      pendingSync: true,
    });
    expect(native.database?.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });

    await expect(database.resetLocalDatabase()).resolves.toBeUndefined();
    expect(readdirSync(directory)).toEqual([]);
  }, 25_000);

  it.each(['android', 'ios'] as const)(
    'upgrades populated v6 storage to v8 and removes all SQLite sidecars across active, failed-startup, corrupt, and crashed-WAL resets on %s',
    async (platform) => {
      native.platform = platform;
      native.enforceNativePluginContracts = true;
      const { migrations } = await import('./schema');
      const ts = '2026-09-01T00:00:00.000Z';

      const seeded = new DatabaseSync(native.databasePath);
      seeded.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations.slice(0, 6)) {
        seeded.exec(migration.statements);
        seeded.exec(`PRAGMA user_version = ${migration.version};`);
      }
      seeded
        .prepare(
          `INSERT INTO server_config
            (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
            VALUES (?, ?, ?, ?, '0.8.4', ?)`,
        )
        .run(server.id, server.displayName, server.baseUrl, server.credentialRef, ts);
      seeded
        .prepare(
          `INSERT INTO books
            (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series,
             description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
             pages, pages_read, created_at, last_read_at, remote_available)
            VALUES (?, ?, 1, 1, 10, 10, ?, 'Ursula K. Le Guin', 'Hainish Cycle',
             NULL, 'epub', ?, 'books/dispossessed.epub', 'available', 180000,
             100, 40, ?, ?, 1)`,
        )
        .run(book.id, server.id, book.title, ts, ts, ts);
      seeded
        .prepare(
          `INSERT INTO reading_state
            (book_id, cfi, kavita_xpath, percentage, local_updated_at, pending_sync)
            VALUES (?, 'epubcfi(/6/8)', '/body/p[4]', 0.4, ?, 1)`,
        )
        .run(book.id, ts);
      seeded
        .prepare(
          `INSERT INTO sync_queue
            (book_id, payload_json, created_at, updated_at, revision)
            VALUES (?, '{"pageNum":40}', ?, ?, 3)`,
        )
        .run(book.id, ts, ts);
      seeded.close();

      // 1. Populated v6 -> v14 upgrade in WAL mode + active reset.
      const database = await importDatabase();
      expect(await database.getReadingState(book.id)).toMatchObject({
        cfi: 'epubcfi(/6/8)',
        syncRevision: 3,
        pendingSync: true,
      });
      expect(await database.getBooks(server.id)).toMatchObject([
        {
          id: book.id,
          downloadedBytes: 180000,
          downloadedPages: 100,
        },
      ]);
      expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({
        journal_mode: 'wal',
      });
      expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      if (platform === 'ios') {
        writeFileSync(
          join(dirname(native.databasePath), 'backup-turnleafSQLite.db'),
          'stale backup',
        );
      }

      await database.resetLocalDatabase();
      expect(readdirSync(directory)).toEqual([]);
      expect(native.hasRegisteredConnection).toBe(false);

      // 2. Cold-boot / post-crash reset when RW_turnleaf is unregistered and orphaned -wal/-shm/-journal exist on disk.
      writeFileSync(native.databasePath, 'corrupt-or-crashed-db');
      writeFileSync(`${native.databasePath}-wal`, 'orphaned-wal-frames');
      writeFileSync(`${native.databasePath}-shm`, 'orphaned-shm-index');
      writeFileSync(`${native.databasePath}-journal`, 'orphaned-rollback-journal');
      native.deletedIosSidecars = [];

      await database.resetLocalDatabase();
      expect(readdirSync(directory)).toEqual([]);
      expect(native.hasRegisteredConnection).toBe(false);
      if (platform === 'ios') {
        expect(native.deletedIosSidecars).toEqual([
          'turnleafSQLite.db-wal',
          'turnleafSQLite.db-shm',
          'turnleafSQLite.db-journal',
          'backup-turnleafSQLite.db',
          'turnleafSQLite.db',
        ]);
      } else {
        expect(native.deletedIosSidecars).toEqual([]);
      }

      // 3. Reopen after reset creates a clean v16 WAL database ready for writes.
      await database.saveServer(server);
      expect(await database.getServer()).toEqual(server);
      expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
      expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({
        journal_mode: 'wal',
      });
    },
  );
  it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
    'normalizes zoneless and sentinel timestamps across SQLite progress and reconciliation in %s',
    async (timeZone) => {
      const previousTz = process.env.TZ;
      process.env.TZ = timeZone;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-07T10:30:00.000Z'));
      try {
        const database = await importDatabase();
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

        const accepted = await database.getReadingState(book.id);
        const acceptedAt = Date.parse(accepted!.localSyncedAt!);

        // Older in-flight snapshot keeps 48; newer snapshot applies 65 in both UTC-8 and UTC+9.
        await database.reconcileBooks(
          server.id,
          [{ ...book, pagesRead: 10, lastReadAt: '2026-09-07T09:00:00' }],
          { preserveMissing: true, snapshotStartedAt: new Date(acceptedAt - 1000).toISOString() },
        );
        expect((await database.getBooks(server.id)).find((b) => b.id === book.id)?.pagesRead).toBe(
          48,
        );

        await database.reconcileBooks(
          server.id,
          [{ ...book, pagesRead: 65, lastReadAt: '2026-09-07T12:00:00' }],
          { preserveMissing: true, snapshotStartedAt: new Date(acceptedAt + 1000).toISOString() },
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
        native.database
          ?.prepare('UPDATE books SET last_read_at=? WHERE id=?')
          .run('2026-09-07T13:45:00.1234567', book.id);
        native.database
          ?.prepare('UPDATE books SET last_read_at=? WHERE id=?')
          .run('0001-01-01T00:00:00', unreadSibling.id);
        native.database
          ?.prepare('UPDATE reading_state SET server_updated_at=? WHERE book_id=?')
          .run('2026-09-07T13:45:00', book.id);
        native.database
          ?.prepare('UPDATE reading_state SET server_updated_at=? WHERE book_id=?')
          .run('0001-01-01T00:00:00', unreadSibling.id);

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
    const database = await importDatabase();
    await seedDatabase(database);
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
    native.failTransactionAt = 2;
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

    const reopened = await reopenDatabase(database);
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
    native.failTransactionAt = 2;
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
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
  });

  it('probes cold and repeated resets while a SQLite reader holds the WAL checkpoint lock', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const appHandle = await database.openDatabase();
    const reader = new DatabaseSync(native.databasePath);
    reader.exec('PRAGMA journal_mode = WAL; BEGIN; SELECT id FROM books LIMIT 1;');

    try {
      await database.saveLocalProgress(book, 'locked-cfi', '/locked', 0.5);
      await appHandle.close();
      const coldDatabase = await importDatabase();

      await expect(coldDatabase.resetLocalDatabase()).rejects.toThrow(
        /WAL checkpoint busy or incomplete/,
      );
      expect(existsSync(native.databasePath)).toBe(true);

      await expect(coldDatabase.resetLocalDatabase()).rejects.toThrow(
        /WAL checkpoint busy or incomplete/,
      );
      expect(existsSync(native.databasePath)).toBe(true);

      reader.exec('ROLLBACK;');
      reader.close();
      await coldDatabase.resetLocalDatabase();
      expect(existsSync(native.databasePath)).toBe(false);
    } finally {
      try {
        reader.exec('ROLLBACK;');
      } catch {
        // The reader transaction was already released before the successful retry.
      }
      try {
        reader.close();
      } catch {
        // The reader was already closed before the successful retry.
      }
    }
  });

  it('enforces saveServer CAS against stale writers and fences resetLocalDatabase through nativeTransactionQueue and databaseEpoch', async () => {
    const database = await importDatabase();
    await seedDatabase(database);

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
      native.onTransactionTask = async (index) => {
        if (index === 0) {
          native.onTransactionTask = null;
          resolve();
          await new Promise<void>((done) => {
            releaseBlockingTask = done;
          });
        }
      };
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

  it('persists chapterLabel, serverPageNum, and serverXpath across flushProgress, saveLocalProgress, and acceptRemoteProgress in SQLite', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);

    await database.saveLocalProgress(
      book,
      'epubcfi(/6/4!/4/2)',
      '//body/DocFragment[2]/body/p[4]',
      0.24,
      1,
      'Chapter 2: Harbor',
    );
    expect(await database.getReadingState(book.id)).toMatchObject({
      chapterLabel: 'Chapter 2: Harbor',
      serverPageNum: null,
      serverXpath: null,
      pendingSync: true,
    });

    const saveProgress = vi.fn().mockResolvedValue(undefined);
    await flushProgress({ saveProgress } as unknown as KavitaClient, server.id);

    const reopened = await reopenDatabase(database);
    const confirmed = await reopened.getReadingState(book.id);
    expect(confirmed).toMatchObject({
      chapterLabel: 'Chapter 2: Harbor',
      serverPageNum: 1,
      serverXpath: '//body/p[4]',
      pendingSync: false,
    });

    await reopened.saveLocalProgress(
      book,
      'epubcfi(/6/6!/4/8)',
      '//body/DocFragment[3]/body/p[9]',
      0.41,
      2,
      'Chapter 3: Beacon',
    );
    const pendingAfterConfirm = await reopened.getReadingState(book.id);
    expect(pendingAfterConfirm).toMatchObject({
      chapterLabel: 'Chapter 3: Beacon',
      serverPageNum: 1,
      serverXpath: '//body/p[4]',
      pendingSync: true,
    });
    expect(await reopened.getBookById(book.id)).toMatchObject({
      localPercentage: 0.41,
      hasActiveLocator: true,
    });

    const accepted = await reopened.acceptRemoteProgress(
      book,
      {
        libraryId: book.libraryId,
        seriesId: book.seriesId,
        volumeId: book.volumeId,
        chapterId: book.chapterId,
        pageNum: 68,
        bookScrollId: '//body/DocFragment[7]/body/p[2]',
        lastModifiedUtc: '2026-09-08T15:00:00Z',
      },
      pendingAfterConfirm!.syncRevision!,
      pendingAfterConfirm!.localUpdatedAt,
    );
    expect(accepted).toBe(true);
    expect(await reopened.getReadingState(book.id)).toMatchObject({
      cfi: '',
      chapterLabel: null,
      serverPageNum: 68,
      serverXpath: '//body/DocFragment[7]/body/p[2]',
      pendingSync: false,
    });
  });

  it('bootstraps a legacy SQLite baseline only while the probed reading revision is unchanged', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);

    const xpath = '//body/DocFragment[2]/body/p[4]';
    const remote = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: 20,
      bookScrollId: xpath,
      lastModifiedUtc: '2026-09-08T15:00:00Z',
    };
    await database.saveRemoteProgress(book, remote, null, 'epubcfi(/6/4!/4/2/1:12)');
    native.database
      ?.prepare('UPDATE reading_state SET server_page_num=NULL, server_xpath=NULL WHERE book_id=?')
      .run(book.id);

    const legacy = await database.getReadingState(book.id);
    expect(legacy).toMatchObject({ serverPageNum: null, serverXpath: null, pendingSync: false });
    expect(
      await database.bootstrapReadingBaseline(book, remote, {
        ...legacy!,
        localUpdatedAt: 'stale-read-revision',
      }),
    ).toBe(false);
    expect(await database.getReadingState(book.id)).toMatchObject({
      serverPageNum: null,
      serverXpath: null,
    });

    expect(await database.bootstrapReadingBaseline(book, remote, legacy!)).toBe(true);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'epubcfi(/6/4!/4/2/1:12)',
      serverPageNum: 20,
      serverXpath: xpath,
      serverUpdatedAt: '2026-09-08T15:00:00.000Z',
      pendingSync: false,
    });
  });

  it('syncs live baselines, preserves recovery catalog baselines, scales completions and in-progress sync_queue rows, and strips remote XPaths on outdated copies in SQLite', async () => {
    const database = await importDatabase();
    await database.saveServer(server);

    // 1. Live download of 220 KB, 25-chapter EPUB over stale 150 KB, 10-page catalog entry
    const staleCatalogBook = {
      ...book,
      id: 'server:50:500',
      seriesId: 50,
      chapterId: 500,
      title: 'Stale Catalog EPUB',
      pages: 10,
      fileSize: 150_000,
      remoteFileSize: 150_000,
    };
    await database.reconcileBooks(server.id, [staleCatalogBook]);
    await database.markDownloaded(staleCatalogBook.id, 'books/server-50-500.epub', 220_000, {
      downloadedBytes: 220_000,
      downloadedPages: 25,
    });
    let [savedLive] = await database.getBooks(server.id);
    expect(savedLive).toMatchObject({
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
      downloadedBytes: 220_000,
      downloadedPages: 25,
      downloadOutdated: false,
    });

    await database.reconcileBooks(server.id, [
      { ...staleCatalogBook, pages: 25, fileSize: 220_000, remoteFileSize: 220_000 },
    ]);
    [savedLive] = await database.getBooks(server.id);
    expect(savedLive).toMatchObject({
      pages: 25,
      fileSize: 220_000,
      downloadedBytes: 220_000,
      downloadedPages: 25,
      downloadOutdated: false,
    });
    await database.saveLocalProgress(
      savedLive!,
      'epubcfi(/6/20!/4/2/1:0)',
      '//body/DocFragment[10]/body/p[1]',
      0.4,
      9,
    );
    const [livePending] = await database.getPendingSync(server.id);
    expect(JSON.parse(livePending!.payload)).toMatchObject({
      chapterId: 500,
      pageNum: 9,
      bookScrollId: '//body/p[1]',
    });
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        livePending!.bookId,
        livePending!.revision,
        livePending!.updatedAt,
      ),
    ).resolves.toEqual(livePending);

    // 2. Startup recovery preserves catalog remote_file_size and pages
    const recoveryCatalogBook = {
      ...book,
      id: 'server:51:510',
      seriesId: 51,
      chapterId: 510,
      title: 'Recovery Catalog EPUB',
      pages: 25,
      fileSize: 220_000,
      remoteFileSize: 220_000,
    };
    await database.reconcileBooks(server.id, [recoveryCatalogBook]);
    await database.markDownloaded(recoveryCatalogBook.id, 'books/server-51-510.epub', 150_000, {
      downloadedBytes: 150_000,
      downloadedPages: 10,
      preserveCatalogBaseline: true,
    });
    expect(await database.getBookById(recoveryCatalogBook.id)).toMatchObject({
      pages: 25,
      fileSize: 150_000,
      remoteFileSize: 220_000,
      downloadedBytes: 150_000,
      downloadedPages: 10,
      downloadOutdated: true,
    });

    // 3. Offline completion of 10-page book upgraded to 25 pages uploads pageNum = 25 (even before reconcileBooks if books.pages changes, and after reconcileBooks)
    const completedBook = {
      ...book,
      id: 'server:52:520',
      seriesId: 52,
      chapterId: 520,
      title: 'Completed Offline Book',
      pages: 10,
      fileSize: 150_000,
      remoteFileSize: 150_000,
    };
    await database.reconcileBooks(server.id, [completedBook]);
    await database.markDownloaded(completedBook.id, 'books/server-52-520.epub', 150_000, {
      downloadedBytes: 150_000,
      downloadedPages: 10,
    });
    await database.markBookCompleted((await database.getBookById(completedBook.id))!);
    native.database
      ?.prepare('UPDATE books SET pages=25, remote_file_size=220000 WHERE id=?')
      .run(completedBook.id);
    const completedPending = (await database.getPendingSync(server.id)).find(
      (row) => row.bookId === completedBook.id,
    )!;
    expect(JSON.parse(completedPending.payload)).toMatchObject({
      chapterId: 520,
      pageNum: 25,
      bookScrollId: null,
    });
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        completedPending.bookId,
        completedPending.revision,
        completedPending.updatedAt,
      ),
    ).resolves.toEqual(completedPending);

    // 4. In-progress 10-page book at pageNum = 4 upgraded to 25 pages uploads pageNum = 10 across in-place and lineage-remapped reconciliations
    const inProgressBook = {
      ...book,
      id: 'server:53:530',
      seriesId: 53,
      chapterId: 530,
      title: 'In Progress Offline Book',
      pages: 10,
      fileSize: 150_000,
      remoteFileSize: 150_000,
      chapterKey: 'isbn:9780000000530',
    };
    await database.reconcileBooks(server.id, [inProgressBook]);
    await database.markDownloaded(inProgressBook.id, 'books/server-53-530.epub', 150_000, {
      downloadedBytes: 150_000,
      downloadedPages: 10,
    });
    await database.saveLocalProgress(
      (await database.getBookById(inProgressBook.id))!,
      'epubcfi(/6/10!/4/2/1:0)',
      '//body/DocFragment[5]/body/p[1]',
      0.5,
      4,
    );
    // In-place upgrade 10 -> 25
    await database.reconcileBooks(server.id, [
      { ...inProgressBook, pages: 25, fileSize: 220_000, remoteFileSize: 220_000 },
    ]);
    expect(await database.getBookById(inProgressBook.id)).toMatchObject({
      pages: 25,
      pagesRead: 10,
      downloadedPages: 10,
      downloadOutdated: true,
    });
    const inPlacePending = (await database.getPendingSync(server.id)).find(
      (row) => row.bookId === inProgressBook.id,
    )!;
    expect(JSON.parse(inPlacePending.payload)).toMatchObject({
      chapterId: 530,
      pageNum: 10,
      bookScrollId: null,
    });
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        inPlacePending.bookId,
        inPlacePending.revision,
        inPlacePending.updatedAt,
      ),
    ).resolves.toEqual(inPlacePending);
    // Lineage remap at 25 pages keeps pageNum = 10 without double-scaling
    await database.reconcileBooks(server.id, [
      {
        ...inProgressBook,
        id: 'server:54:540',
        seriesId: 54,
        chapterId: 540,
        pages: 25,
        fileSize: 220_000,
        remoteFileSize: 220_000,
      },
    ]);
    const remappedSqlite = await database.getBookById('server:54:540');
    expect(remappedSqlite).toMatchObject({
      id: 'server:54:540',
      pages: 25,
      pagesRead: 10,
      downloadedPages: 10,
      downloadOutdated: true,
    });
    const remappedPending = (await database.getPendingSync(server.id)).find(
      (row) => row.bookId === 'server:54:540',
    )!;
    expect(JSON.parse(remappedPending.payload)).toMatchObject({
      seriesId: 54,
      chapterId: 540,
      pageNum: 10,
      bookScrollId: null,
    });
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        remappedPending.bookId,
        remappedPending.revision,
        remappedPending.updatedAt,
      ),
    ).resolves.toEqual(remappedPending);
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        remappedPending.bookId,
        remappedPending.revision + 1,
        remappedPending.updatedAt,
      ),
    ).resolves.toBeNull();
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        remappedPending.bookId,
        remappedPending.revision,
        '1999-01-01T00:00:00.000Z',
      ),
    ).resolves.toBeNull();
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        inProgressBook.id,
        remappedPending.revision,
        remappedPending.updatedAt,
      ),
    ).resolves.toBeNull();

    // Missing-column fallback uses 8-column routing query and rethrows non-column errors
    native.beforeQuery = (statement) => {
      if (statement.includes('books.downloaded_pages')) {
        throw new Error('NO SUCH COLUMN: books.downloaded_pages');
      }
    };
    try {
      const fallbackPending = (await database.getPendingSync(server.id)).find(
        (row) => row.bookId === remappedPending.bookId,
      )!;
      expect(JSON.parse(fallbackPending.payload)).toMatchObject({
        seriesId: 54,
        chapterId: 540,
        pageNum: 10,
        bookScrollId: null,
      });
      await expect(
        database.getActivePendingSyncItem(
          server.id,
          remappedPending.bookId,
          remappedPending.revision,
          remappedPending.updatedAt,
        ),
      ).resolves.toEqual(fallbackPending);
      await expect(
        database.getActivePendingSyncItem(
          server.id,
          remappedPending.bookId,
          remappedPending.revision + 1,
          remappedPending.updatedAt,
        ),
      ).resolves.toBeNull();

      native.beforeQuery = () => {
        throw new Error('SQLITE_BUSY: database is locked');
      };
      await expect(database.getPendingSync(server.id)).rejects.toThrow(
        'SQLITE_BUSY: database is locked',
      );
      await expect(
        database.getActivePendingSyncItem(
          server.id,
          remappedPending.bookId,
          remappedPending.revision,
          remappedPending.updatedAt,
        ),
      ).rejects.toThrow('SQLITE_BUSY: database is locked');

      native.beforeQuery = () => {
        throw 'no such column';
      };
      await expect(database.getPendingSync(server.id)).rejects.toBe('no such column');
      await expect(
        database.getActivePendingSyncItem(
          server.id,
          remappedPending.bookId,
          remappedPending.revision,
          remappedPending.updatedAt,
        ),
      ).rejects.toBe('no such column');
    } finally {
      native.beforeQuery = null;
    }

    // 5. Adopting remote progress onto an outdated copy clears kavita_xpath & server_xpath in SQLite
    const stateBefore = await database.getReadingState(remappedSqlite!.id);
    expect(
      await database.acceptRemoteProgress(
        remappedSqlite!,
        {
          libraryId: 1,
          seriesId: 54,
          volumeId: 10,
          chapterId: 540,
          pageNum: 22,
          bookScrollId: '//body/DocFragment[22]/body/p[1]',
          lastModifiedUtc: '2026-09-12T00:00:00.000Z',
        },
        stateBefore!.syncRevision!,
        stateBefore!.localUpdatedAt,
      ),
    ).toBe(true);
    const stateAfterConflict = await database.getReadingState(remappedSqlite!.id);
    expect(stateAfterConflict).toMatchObject({
      cfi: '',
      xpath: null,
      percentage: 0.88,
      pendingSync: false,
    });

    expect(
      await database.saveRemoteProgress(
        remappedSqlite!,
        {
          libraryId: 1,
          seriesId: 54,
          volumeId: 10,
          chapterId: 540,
          pageNum: 23,
          bookScrollId: '//body/DocFragment[23]/body/p[1]',
          lastModifiedUtc: '2026-09-13T00:00:00.000Z',
        },
        stateAfterConflict,
      ),
    ).toBe(true);
    expect(await database.getReadingState(remappedSqlite!.id)).toMatchObject({
      cfi: '',
      xpath: null,
      percentage: 0.92,
    });
    const rawRow = native.database
      ?.prepare('SELECT kavita_xpath, server_xpath FROM reading_state WHERE book_id=?')
      .get(remappedSqlite!.id) as { kavita_xpath: string | null; server_xpath: string | null };
    expect(rawRow).toEqual({
      kavita_xpath: null,
      server_xpath: '//body/DocFragment[23]/body/p[1]',
    });
    const versionRow = native.database?.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(versionRow.user_version).toBe(21);
  });

  it('clears SQLite server baselines and queues replacement chapter uploads on unread rescan remaps, and saves resolvedCfi on acceptRemoteProgress at schema v16', async () => {
    const database = await importDatabase();
    await database.saveServer(server);

    const initialBook = createTestBook({
      id: `${server.id}:10:101`,
      serverId: server.id,
      libraryId: 1,
      seriesId: 10,
      volumeId: 10,
      chapterId: 101,
      fileId: 901,
      pages: 100,
      pagesRead: 80,
      lastReadAt: '2026-09-05T10:00:00.000Z',
    });
    await database.reconcileBooks(server.id, [initialBook]);
    expect(
      await database.saveRemoteProgress(
        initialBook,
        {
          libraryId: 1,
          seriesId: 10,
          volumeId: 10,
          chapterId: 101,
          pageNum: 80,
          bookScrollId: '//body/DocFragment[8]/body/p[2]',
          lastModifiedUtc: '2026-09-05T10:00:00.000Z',
        },
        null,
        'epubcfi(/6/16!/4/4)',
      ),
    ).toBe(true);

    const rescannedUnread = createTestBook({
      ...initialBook,
      id: `${server.id}:10:202`,
      volumeId: 20,
      chapterId: 202,
      fileId: 901,
      pagesRead: 0,
      lastReadAt: '0001-01-01T00:00:00',
    });
    const remaps = await database.reconcileBooks(server.id, [rescannedUnread]);
    expect(remaps).toEqual(new Map([[initialBook.id, rescannedUnread.id]]));

    const remappedState = await database.getReadingState(rescannedUnread.id);
    expect(remappedState).toMatchObject({
      cfi: 'epubcfi(/6/16!/4/4)',
      xpath: '//body/DocFragment[8]/body/p[2]',
      percentage: 0.8,
      pendingSync: true,
      serverPageNum: null,
      serverXpath: null,
      serverUpdatedAt: null,
    });

    const pendingItems = (await database.getPendingSync(server.id)).filter(
      (item) => item.bookId === rescannedUnread.id,
    );
    expect(pendingItems).toHaveLength(1);
    expect(JSON.parse(pendingItems[0]!.payload)).toMatchObject({
      libraryId: 1,
      seriesId: 10,
      volumeId: 20,
      chapterId: 202,
      pageNum: 80,
      bookScrollId: '//body/DocFragment[8]/body/p[2]',
    });

    // Confirming the queued upload restores synced state on the replacement chapter
    await database.confirmSync(
      rescannedUnread.id,
      '2026-09-06T08:00:00.000Z',
      pendingItems[0]!.revision,
      pendingItems[0]!.updatedAt,
    );
    expect(await database.getReadingState(rescannedUnread.id)).toMatchObject({
      cfi: 'epubcfi(/6/16!/4/4)',
      pendingSync: false,
      serverPageNum: 80,
      serverXpath: '//body/DocFragment[8]/body/p[2]',
    });

    // Queue another local update and verify acceptRemoteProgress writes resolvedCfi in SQLite
    await database.saveLocalProgress(
      rescannedUnread,
      'epubcfi(/6/16!/4/8)',
      '//body/DocFragment[8]/body/p[4]',
      0.82,
      7,
    );
    const conflictState = await database.getReadingState(rescannedUnread.id);
    expect(
      await database.acceptRemoteProgress(
        rescannedUnread,
        {
          libraryId: 1,
          seriesId: 10,
          volumeId: 20,
          chapterId: 202,
          pageNum: 90,
          bookScrollId: '//body/DocFragment[9]/body/p[1]',
          lastModifiedUtc: '2026-09-06T09:00:00.000Z',
        },
        conflictState!.syncRevision!,
        conflictState!.localUpdatedAt,
        'epubcfi(/6/18!/4/2)',
      ),
    ).toBe(true);

    expect(await database.getReadingState(rescannedUnread.id)).toMatchObject({
      cfi: 'epubcfi(/6/18!/4/2)',
      xpath: '//body/DocFragment[9]/body/p[1]',
      percentage: 0.9,
      pendingSync: false,
      serverPageNum: 90,
      serverXpath: '//body/DocFragment[9]/body/p[1]',
    });

    const versionRow = native.database?.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(versionRow.user_version).toBe(21);
  });

  it('records pages_read = pages on native SQLite final linear page while preserving cfi and xpath in reading_state and sync_queue', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    const eightSpineBook = createTestBook({
      id: `${server.id}:21:210`,
      serverId: server.id,
      seriesId: 21,
      volumeId: 2,
      chapterId: 210,
      pages: 12,
      pagesRead: 0,
      downloadPath: 'books/eight-plus-four.epub',
      downloadStatus: 'available',
      downloadedPages: 12,
    });
    await database.reconcileBooks(server.id, [eightSpineBook]);

    // Mid-final-chapter save stays at zero-based spineIndex 7 < pages (12)
    await database.saveLocalProgress(
      eightSpineBook,
      'epubcfi(/6/16!/4/2/2:0)',
      '//body/DocFragment[8]/body/p[1]',
      7 / 8,
      7,
      'Chapter 8',
      false,
    );
    expect((await database.getBookById(eightSpineBook.id))?.pagesRead).toBe(7);

    // Final linear page sets pages_read = pages (12) even when raw spineIndex is 7 (followed by 4 linear="no" endnotes)
    const finalCfi = 'epubcfi(/6/16!/4/2/18:0)';
    const finalXPath = '//body/DocFragment[8]/body/p[9]';
    await database.saveLocalProgress(eightSpineBook, finalCfi, finalXPath, 1, 7, 'Chapter 8', true);

    const completedBook = await database.getBookById(eightSpineBook.id);
    expect(completedBook?.pagesRead).toBe(12);
    expect(await database.getReadingState(eightSpineBook.id)).toMatchObject({
      cfi: finalCfi,
      xpath: finalXPath,
      percentage: 1,
      chapterLabel: 'Chapter 8',
      pendingSync: true,
    });

    const pending = await database.getPendingSync(server.id);
    expect(pending).toHaveLength(1);
    expect(JSON.parse(pending[0]!.payload)).toMatchObject({
      chapterId: 210,
      pageNum: 12,
      bookScrollId: '//body/p[9]',
    });

    const versionRow = native.database?.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(versionRow.user_version).toBe(21);
  });

  it('falls back to 8-column routing queries across getPendingSync and getActivePendingSyncItem when SQLite lacks V8 book columns', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(
      book,
      'epubcfi(/6/8!/4/2/1:0)',
      '//body/DocFragment[4]/body/p[1]',
      0.2,
      3,
    );

    native.database?.exec('ALTER TABLE books DROP COLUMN downloaded_pages');
    native.database
      ?.prepare('UPDATE books SET series_id = 77, chapter_id = 770 WHERE id = ?')
      .run(book.id);

    const [pending] = await database.getPendingSync(server.id);
    expect(pending).toBeDefined();
    expect(JSON.parse(pending!.payload)).toMatchObject({
      libraryId: book.libraryId,
      seriesId: 77,
      volumeId: book.volumeId,
      chapterId: 770,
      pageNum: 3,
      bookScrollId: '//body/p[1]',
    });
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        pending!.bookId,
        pending!.revision,
        pending!.updatedAt,
      ),
    ).resolves.toEqual(pending);
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        pending!.bookId,
        pending!.revision + 1,
        pending!.updatedAt,
      ),
    ).resolves.toBeNull();
  });

  it('executes 2 SQLite statements when saving one highlight on 199 synced annotations and keeps unchanged rows synced', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const db = native.database!;
    const key = `readerAnnotations:${book.id}`;
    const syncedAnnotations = Array.from({ length: 199 }, (_, index) => ({
      id: `ann-${index + 1}`,
      cfi: `epubcfi(/6/${(index % 10) * 2 + 2}!/4/${index + 1})`,
      excerpt: `Synced passage ${index + 1}`,
      note: `Synced note ${index + 1}`,
      createdAt: `2026-02-01T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
      href: 'chapter-1.xhtml',
      chapter: 'Chapter 1',
      percentage: 0.25,
    }));

    const insertAnnotation = db.prepare(
      `INSERT INTO annotations
        (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
         contains_spoiler, context, chapter_title, href, percentage, excerpt, note,
         created_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, ?, ?, '//body/DocFragment[1]/body', '//body/DocFragment[1]/body', 0, 0,
               0, ?, ?, ?, ?, ?, ?, ?, '2026-02-02T00:00:00.000Z', 'synced', 4)`,
    );
    db.exec('BEGIN');
    for (const [index, item] of syncedAnnotations.entries()) {
      insertAnnotation.run(
        `${book.id}:${item.id}`,
        book.id,
        1000 + index,
        item.cfi,
        item.excerpt,
        item.chapter,
        item.href,
        item.percentage,
        item.excerpt,
        item.note,
        item.createdAt,
      );
    }
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      key,
      JSON.stringify(syncedAnnotations),
      '2026-02-02T00:00:00.000Z',
    );
    db.exec('COMMIT');

    let executedStatements: string[] = [];
    const baseAdapter = createSqliteTestAdapter(native);
    native.createAdapter = () => ({
      ...baseAdapter,
      async executeSet(tasks: Parameters<typeof baseAdapter.executeSet>[0], transaction = true) {
        executedStatements = tasks.map((task) => task.statement ?? '');
        return baseAdapter.executeSet(tasks, transaction);
      },
    });
    const reopened = await reopenDatabase(database);
    await reopened.openDatabase();

    const newHighlight = {
      id: 'ann-200',
      cfi: 'epubcfi(/6/24!/4/200)',
      excerpt: 'Brand new passage',
      note: 'Brand new note',
      createdAt: '2026-02-03T00:00:00.000Z',
      href: 'chapter-2.xhtml',
      chapter: 'Chapter 2',
      percentage: 0.5,
    };
    await reopened.setPreferences(
      new Map([[key, JSON.stringify([...syncedAnnotations, newHighlight])]]),
    );

    expect(executedStatements).toHaveLength(2);
    expect(
      native.database
        ?.prepare(
          "SELECT COUNT(*) AS count FROM annotations WHERE book_id=? AND sync_state='synced' AND sync_revision=4",
        )
        .get(book.id),
    ).toEqual({ count: 199 });
    expect(
      native.database
        ?.prepare('SELECT sync_state, sync_revision FROM annotations WHERE id=?')
        .get(`${book.id}:ann-200`),
    ).toEqual({ sync_state: 'pending_create', sync_revision: 1 });
  });

  it('updates only changed table-only synced rows and resurrects pending_delete rows on conflict', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const db = native.database!;
    const insertBookmark = db.prepare(
      `INSERT INTO bookmarks
        (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
         saved_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, ?, ?, '//body/DocFragment[1]/body', ?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    insertBookmark.run(
      `${book.id}:bm-unchanged`,
      book.id,
      501,
      'epubcfi(/6/2!/4/2)',
      'chapter-1.xhtml',
      0.2,
      'Keep synced',
      '2026-02-01T00:00:00.000Z',
      '2026-02-02T00:00:00.000Z',
      'synced',
      7,
    );
    insertBookmark.run(
      `${book.id}:bm-edited`,
      book.id,
      502,
      'epubcfi(/6/4!/4/2)',
      'chapter-2.xhtml',
      0.4,
      'Before rename',
      '2026-02-01T01:00:00.000Z',
      '2026-02-02T00:00:00.000Z',
      'synced',
      9,
    );
    insertBookmark.run(
      `${book.id}:bm-deleted`,
      book.id,
      503,
      'epubcfi(/6/6!/4/2)',
      'chapter-3.xhtml',
      0.6,
      'Deleted remotely pending',
      '2026-02-01T02:00:00.000Z',
      '2026-02-02T00:00:00.000Z',
      'pending_delete',
      11,
    );

    const key = `readerBookmarks:${book.id}`;
    const hydrated = await database.getPreferences([key]);
    const current = JSON.parse(hydrated.get(key) ?? '[]') as Array<Record<string, unknown>>;
    expect(current).toHaveLength(2);

    const next = [
      ...current.map((entry) =>
        entry.id === 'bm-edited' ? { ...entry, label: 'After rename' } : entry,
      ),
      {
        id: 'bm-deleted',
        cfi: 'epubcfi(/6/6!/4/2)',
        href: 'chapter-3.xhtml',
        percentage: 0.6,
        label: 'Deleted remotely pending',
        savedAt: '2026-02-01T02:00:00.000Z',
      },
    ];
    await database.setPreferences(new Map([[key, JSON.stringify(next)]]));

    expect(
      db
        .prepare('SELECT label, sync_state, sync_revision FROM bookmarks WHERE id=?')
        .get(`${book.id}:bm-unchanged`),
    ).toEqual({
      label: 'Keep synced',
      sync_state: 'synced',
      sync_revision: 7,
    });
    expect(
      db
        .prepare('SELECT label, sync_state, sync_revision FROM bookmarks WHERE id=?')
        .get(`${book.id}:bm-edited`),
    ).toEqual({
      label: 'After rename',
      sync_state: 'pending_update',
      sync_revision: 10,
    });
    expect(
      db
        .prepare('SELECT label, sync_state, sync_revision FROM bookmarks WHERE id=?')
        .get(`${book.id}:bm-deleted`),
    ).toEqual({
      label: 'Deleted remotely pending',
      sync_state: 'pending_update',
      sync_revision: 12,
    });
  });

  it('executes 2 SQLite statements when restoring one new annotation across a 2,000-book backup and filters missing book IDs', async () => {
    const database = await importDatabase();
    const {
      annotationsPreferenceKey,
      bookmarksPreferenceKey,
      noteMetaPreferenceKey,
      parseReadingNotesBackup,
      serializeReadingNotesBackup,
    } = await import('../reader/notes-backup');
    await database.saveServer(server);
    const db = native.database!;

    const insertBook = db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series, format,
         metadata_refreshed_at)
       VALUES (?, ?, 1, ?, 1, ?, ?, 'Author', 'Series', 'epub', '2026-02-01T00:00:00.000Z')`,
    );
    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    const insertBookmark = db.prepare(
      `INSERT INTO bookmarks
        (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
         saved_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, 1, 'epubcfi(/6/2!/4/2)', '//body/DocFragment[1]/body', 'ch1.xhtml', 0.1, 0,
               'Bookmark 1', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'synced', 2)`,
    );
    const insertAnnotation = db.prepare(
      `INSERT INTO annotations
        (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
         contains_spoiler, context, excerpt, note, created_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, 1, 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body', '//body/DocFragment[2]/body',
               1, 0, 0, 'Excerpt 1', 'Excerpt 1', 'Note 1', '2026-02-01T00:00:00.000Z',
               '2026-02-01T00:00:00.000Z', 'synced', 3)`,
    );

    const baseBm = {
      id: 'bm-1',
      cfi: 'epubcfi(/6/2!/4/2)',
      href: 'ch1.xhtml',
      percentage: 0.1,
      label: 'Bookmark 1',
      savedAt: '2026-02-01T00:00:00.000Z',
    };
    const baseAnn = {
      id: 'ann-1',
      cfi: 'epubcfi(/6/4!/4/2)',
      excerpt: 'Excerpt 1',
      note: 'Note 1',
      createdAt: '2026-02-01T00:00:00.000Z',
    };
    const backupBooks: Array<{
      bookId: string;
      title: string;
      author: string | null;
      series: string | null;
      bookmarks: (typeof baseBm)[];
      annotations: (typeof baseAnn)[];
    }> = [];

    db.exec('BEGIN');
    for (let i = 1; i <= 2000; i += 1) {
      const bookId = `${server.id}:${i}:${i}`;
      const title = `Book ${i}`;
      insertBook.run(bookId, server.id, i, i, title);
      insertBookmark.run(`${bookId}:bm-1`, bookId);
      insertAnnotation.run(`${bookId}:ann-1`, bookId);
      insertPref.run(
        bookmarksPreferenceKey(bookId),
        JSON.stringify([baseBm]),
        '2026-02-01T00:00:00.000Z',
      );
      insertPref.run(
        annotationsPreferenceKey(bookId),
        JSON.stringify([baseAnn]),
        '2026-02-01T00:00:00.000Z',
      );
      insertPref.run(
        noteMetaPreferenceKey(bookId),
        JSON.stringify({ title, author: 'Author', series: 'Series' }),
        '2026-02-01T00:00:00.000Z',
      );
      backupBooks.push({
        bookId,
        title,
        author: 'Author',
        series: 'Series',
        bookmarks: [baseBm],
        annotations:
          i === 1500
            ? [
                baseAnn,
                {
                  id: 'ann-2',
                  cfi: 'epubcfi(/6/6!/4/2)',
                  excerpt: 'Added excerpt',
                  note: 'Added note',
                  createdAt: '2026-02-02T00:00:00.000Z',
                },
              ]
            : [baseAnn],
      });
    }
    db.exec('COMMIT');

    const statementSets: string[][] = [];
    const baseAdapter = createSqliteTestAdapter(native);
    native.createAdapter = () => ({
      ...baseAdapter,
      async executeSet(tasks: Parameters<typeof baseAdapter.executeSet>[0], transaction = true) {
        statementSets.push(tasks.map((task) => task.statement ?? ''));
        return baseAdapter.executeSet(tasks, transaction);
      },
    });
    const reopened = await reopenDatabase(database);
    await reopened.openDatabase();
    statementSets.length = 0;

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(backupBooks, 'a'.repeat(64)),
    );
    await expect(reopened.restoreReadingNotesBackup(backup, server.id)).resolves.toBe(2000);
    expect(statementSets).toHaveLength(1);
    expect(statementSets[0]).toHaveLength(2);
    expect(
      native.database
        ?.prepare(
          "SELECT COUNT(*) AS count FROM annotations WHERE sync_state='synced' AND sync_revision=3",
        )
        .get(),
    ).toEqual({ count: 2000 });
    expect(
      native.database
        ?.prepare(
          "SELECT COUNT(*) AS count FROM bookmarks WHERE sync_state='synced' AND sync_revision=2",
        )
        .get(),
    ).toEqual({ count: 2000 });

    // Restoring the identical 2,000-book backup runs zero SQLite writes and returns 2000.
    statementSets.length = 0;
    await expect(reopened.restoreReadingNotesBackup(backup, server.id)).resolves.toBe(2000);
    expect(statementSets).toEqual([]);

    // Restoring notes for a book ID missing from books writes preferences without FK errors.
    const orphanBookId = `${server.id}:99999:99999`;
    const orphanBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: orphanBookId,
            title: 'Orphan Book',
            author: null,
            series: null,
            bookmarks: [baseBm],
            annotations: [baseAnn],
          },
        ],
        'a'.repeat(64),
      ),
    );
    await expect(reopened.restoreReadingNotesBackup(orphanBackup, server.id)).resolves.toBe(1);
    expect(
      native.database
        ?.prepare('SELECT value FROM preferences WHERE key=?')
        .get(annotationsPreferenceKey(orphanBookId)),
    ).toEqual({ value: JSON.stringify([baseAnn]) });
    expect(
      native.database
        ?.prepare('SELECT COUNT(*) AS count FROM annotations WHERE book_id=?')
        .get(orphanBookId),
    ).toEqual({ count: 0 });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('acknowledges conflict baselines in SQLite and rekeys or deletes unconfirmed uploads across chapter migrations', async () => {
    const database = await importDatabase();
    const unconfirmed = await import('../sync/unconfirmed-uploads');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(book, 'epubcfi(/6/2!/4/20)', '//body/p[20]', 0.2);

    const localBefore = await database.getReadingState(book.id);
    expect(localBefore).toMatchObject({
      pendingSync: true,
      serverPageNum: null,
      serverXpath: null,
      syncRevision: 1,
    });

    // Stale revision is rejected without mutating reading_state.
    await expect(
      database.acknowledgeConflictBaseline(
        book,
        {
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          pageNum: 80,
          bookScrollId: '//body/p[80]',
          lastModifiedUtc: '2026-09-07T10:05:00.000Z',
        },
        { ...localBefore!, syncRevision: 99 },
      ),
    ).resolves.toBe(false);

    await expect(
      database.acknowledgeConflictBaseline(
        book,
        {
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          pageNum: 80,
          bookScrollId: '//body/p[80]',
          lastModifiedUtc: '2026-09-07T10:05:00.000Z',
        },
        localBefore!,
      ),
    ).resolves.toBe(true);

    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/20)',
      xpath: '//body/p[20]',
      serverPageNum: 80,
      serverXpath: '//body/p[80]',
      serverUpdatedAt: '2026-09-07T10:05:00.000Z',
      pendingSync: true,
    });
    expect(await database.getPendingSync(server.id)).toHaveLength(1);

    // Record an accepted upload receipt for single-file chapter book.id ('server:1:10'), then migrate to multi-file ('server:1:10:501').
    const queued = (await database.getPendingSync(server.id))[0]!;
    await unconfirmed.recordUnconfirmedUpload(server.id, book.id, {
      status: 'accepted',
      revision: queued.revision,
      updatedAt: queued.updatedAt,
      payload: queued.payload,
      serverUpdatedAt: '2026-09-07T10:06:00.000Z',
    });

    const remapped = await database.reconcileBooks(server.id, [
      {
        ...book,
        id: 'server:1:10:501',
        fileId: 501,
        chapterEpubIndex: 0,
        multiFileChapter: true,
        syncProgress: true,
      },
    ]);
    expect(remapped.get(book.id)).toBe('server:1:10:501');
    expect(await unconfirmed.getUnconfirmedUpload(server.id, book.id)).toBeUndefined();
    expect(await unconfirmed.getUnconfirmedUpload(server.id, 'server:1:10:501')).toMatchObject({
      status: 'accepted',
      revision: queued.revision,
      updatedAt: queued.updatedAt,
    });

    // Disabling syncProgress deletes both sync_queue and the rekeyed receipt while keeping user_version at 16.
    await database.reconcileBooks(server.id, [
      {
        ...book,
        id: 'server:1:10:501',
        fileId: 501,
        chapterEpubIndex: 1,
        multiFileChapter: true,
        syncProgress: false,
      },
    ]);
    expect(await unconfirmed.getUnconfirmedUpload(server.id, 'server:1:10:501')).toBeUndefined();
    expect(await database.getPendingSync(server.id)).toEqual([]);
    const versionRow = native.database?.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(versionRow.user_version).toBe(21);
  });

  it('falls back to 8-column routing queries across getPendingSync and getActivePendingSyncItem when SQLite lacks V8 book columns', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(
      book,
      'epubcfi(/6/8!/4/2/1:0)',
      '//body/DocFragment[4]/body/p[1]',
      0.2,
      3,
    );

    native.database?.exec('ALTER TABLE books DROP COLUMN downloaded_pages');
    native.database
      ?.prepare('UPDATE books SET series_id = 77, chapter_id = 770 WHERE id = ?')
      .run(book.id);

    const [pending] = await database.getPendingSync(server.id);
    expect(pending).toBeDefined();
    expect(JSON.parse(pending!.payload)).toMatchObject({
      libraryId: book.libraryId,
      seriesId: 77,
      volumeId: book.volumeId,
      chapterId: 770,
      pageNum: 3,
      bookScrollId: '//body/p[1]',
    });
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        pending!.bookId,
        pending!.revision,
        pending!.updatedAt,
      ),
    ).resolves.toEqual(pending);
    await expect(
      database.getActivePendingSyncItem(
        server.id,
        pending!.bookId,
        pending!.revision + 1,
        pending!.updatedAt,
      ),
    ).resolves.toBeNull();
  });

  it('executes 2 SQLite statements when saving one highlight on 199 synced annotations and keeps unchanged rows synced', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const db = native.database!;
    const key = `readerAnnotations:${book.id}`;
    const syncedAnnotations = Array.from({ length: 199 }, (_, index) => ({
      id: `ann-${index + 1}`,
      cfi: `epubcfi(/6/${(index % 10) * 2 + 2}!/4/${index + 1})`,
      excerpt: `Synced passage ${index + 1}`,
      note: `Synced note ${index + 1}`,
      createdAt: `2026-02-01T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
      href: 'chapter-1.xhtml',
      chapter: 'Chapter 1',
      percentage: 0.25,
    }));

    const insertAnnotation = db.prepare(
      `INSERT INTO annotations
        (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
         contains_spoiler, context, chapter_title, href, percentage, excerpt, note,
         created_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, ?, ?, '//body/DocFragment[1]/body', '//body/DocFragment[1]/body', 0, 0,
               0, ?, ?, ?, ?, ?, ?, ?, '2026-02-02T00:00:00.000Z', 'synced', 4)`,
    );
    db.exec('BEGIN');
    for (const [index, item] of syncedAnnotations.entries()) {
      insertAnnotation.run(
        `${book.id}:${item.id}`,
        book.id,
        1000 + index,
        item.cfi,
        item.excerpt,
        item.chapter,
        item.href,
        item.percentage,
        item.excerpt,
        item.note,
        item.createdAt,
      );
    }
    db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
      key,
      JSON.stringify(syncedAnnotations),
      '2026-02-02T00:00:00.000Z',
    );
    db.exec('COMMIT');

    let executedStatements: string[] = [];
    const baseAdapter = createSqliteTestAdapter(native);
    native.createAdapter = () => ({
      ...baseAdapter,
      async executeSet(tasks: Parameters<typeof baseAdapter.executeSet>[0], transaction = true) {
        executedStatements = tasks.map((task) => task.statement ?? '');
        return baseAdapter.executeSet(tasks, transaction);
      },
    });
    const reopened = await reopenDatabase(database);
    await reopened.openDatabase();

    const newHighlight = {
      id: 'ann-200',
      cfi: 'epubcfi(/6/24!/4/200)',
      excerpt: 'Brand new passage',
      note: 'Brand new note',
      createdAt: '2026-02-03T00:00:00.000Z',
      href: 'chapter-2.xhtml',
      chapter: 'Chapter 2',
      percentage: 0.5,
    };
    await reopened.setPreferences(
      new Map([[key, JSON.stringify([...syncedAnnotations, newHighlight])]]),
    );

    expect(executedStatements).toHaveLength(2);
    expect(
      native.database
        ?.prepare(
          "SELECT COUNT(*) AS count FROM annotations WHERE book_id=? AND sync_state='synced' AND sync_revision=4",
        )
        .get(book.id),
    ).toEqual({ count: 199 });
    expect(
      native.database
        ?.prepare('SELECT sync_state, sync_revision FROM annotations WHERE id=?')
        .get(`${book.id}:ann-200`),
    ).toEqual({ sync_state: 'pending_create', sync_revision: 1 });
  });

  it('updates only changed table-only synced rows and resurrects pending_delete rows on conflict', async () => {
    const database = await importDatabase();
    await seedDatabase(database);
    const db = native.database!;
    const insertBookmark = db.prepare(
      `INSERT INTO bookmarks
        (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
         saved_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, ?, ?, '//body/DocFragment[1]/body', ?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    insertBookmark.run(
      `${book.id}:bm-unchanged`,
      book.id,
      501,
      'epubcfi(/6/2!/4/2)',
      'chapter-1.xhtml',
      0.2,
      'Keep synced',
      '2026-02-01T00:00:00.000Z',
      '2026-02-02T00:00:00.000Z',
      'synced',
      7,
    );
    insertBookmark.run(
      `${book.id}:bm-edited`,
      book.id,
      502,
      'epubcfi(/6/4!/4/2)',
      'chapter-2.xhtml',
      0.4,
      'Before rename',
      '2026-02-01T01:00:00.000Z',
      '2026-02-02T00:00:00.000Z',
      'synced',
      9,
    );
    insertBookmark.run(
      `${book.id}:bm-deleted`,
      book.id,
      503,
      'epubcfi(/6/6!/4/2)',
      'chapter-3.xhtml',
      0.6,
      'Deleted remotely pending',
      '2026-02-01T02:00:00.000Z',
      '2026-02-02T00:00:00.000Z',
      'pending_delete',
      11,
    );

    const key = `readerBookmarks:${book.id}`;
    const hydrated = await database.getPreferences([key]);
    const current = JSON.parse(hydrated.get(key) ?? '[]') as Array<Record<string, unknown>>;
    expect(current).toHaveLength(2);

    const next = [
      ...current.map((entry) =>
        entry.id === 'bm-edited' ? { ...entry, label: 'After rename' } : entry,
      ),
      {
        id: 'bm-deleted',
        cfi: 'epubcfi(/6/6!/4/2)',
        href: 'chapter-3.xhtml',
        percentage: 0.6,
        label: 'Deleted remotely pending',
        savedAt: '2026-02-01T02:00:00.000Z',
      },
    ];
    await database.setPreferences(new Map([[key, JSON.stringify(next)]]));

    expect(
      db
        .prepare('SELECT label, sync_state, sync_revision FROM bookmarks WHERE id=?')
        .get(`${book.id}:bm-unchanged`),
    ).toEqual({
      label: 'Keep synced',
      sync_state: 'synced',
      sync_revision: 7,
    });
    expect(
      db
        .prepare('SELECT label, sync_state, sync_revision FROM bookmarks WHERE id=?')
        .get(`${book.id}:bm-edited`),
    ).toEqual({
      label: 'After rename',
      sync_state: 'pending_update',
      sync_revision: 10,
    });
    expect(
      db
        .prepare('SELECT label, sync_state, sync_revision FROM bookmarks WHERE id=?')
        .get(`${book.id}:bm-deleted`),
    ).toEqual({
      label: 'Deleted remotely pending',
      sync_state: 'pending_update',
      sync_revision: 12,
    });
  });

  it('executes 2 SQLite statements when restoring one new annotation across a 2,000-book backup and filters missing book IDs', async () => {
    const database = await importDatabase();
    const {
      annotationsPreferenceKey,
      bookmarksPreferenceKey,
      noteMetaPreferenceKey,
      parseReadingNotesBackup,
      serializeReadingNotesBackup,
    } = await import('../reader/notes-backup');
    await database.saveServer(server);
    const db = native.database!;

    const insertBook = db.prepare(
      `INSERT INTO books
        (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series, format,
         metadata_refreshed_at)
       VALUES (?, ?, 1, ?, 1, ?, ?, 'Author', 'Series', 'epub', '2026-02-01T00:00:00.000Z')`,
    );
    const insertPref = db.prepare(
      'INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)',
    );
    const insertBookmark = db.prepare(
      `INSERT INTO bookmarks
        (id, book_id, remote_id, cfi, xpath, href, percentage, page_number, label,
         saved_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, 1, 'epubcfi(/6/2!/4/2)', '//body/DocFragment[1]/body', 'ch1.xhtml', 0.1, 0,
               'Bookmark 1', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'synced', 2)`,
    );
    const insertAnnotation = db.prepare(
      `INSERT INTO annotations
        (id, book_id, remote_id, cfi, xpath, ending_xpath, page_number, slot_index,
         contains_spoiler, context, excerpt, note, created_at, updated_at, sync_state, sync_revision)
       VALUES (?, ?, 1, 'epubcfi(/6/4!/4/2)', '//body/DocFragment[2]/body', '//body/DocFragment[2]/body',
               1, 0, 0, 'Excerpt 1', 'Excerpt 1', 'Note 1', '2026-02-01T00:00:00.000Z',
               '2026-02-01T00:00:00.000Z', 'synced', 3)`,
    );

    const baseBm = {
      id: 'bm-1',
      cfi: 'epubcfi(/6/2!/4/2)',
      href: 'ch1.xhtml',
      percentage: 0.1,
      label: 'Bookmark 1',
      savedAt: '2026-02-01T00:00:00.000Z',
    };
    const baseAnn = {
      id: 'ann-1',
      cfi: 'epubcfi(/6/4!/4/2)',
      excerpt: 'Excerpt 1',
      note: 'Note 1',
      createdAt: '2026-02-01T00:00:00.000Z',
    };
    const backupBooks: Array<{
      bookId: string;
      title: string;
      author: string | null;
      series: string | null;
      bookmarks: (typeof baseBm)[];
      annotations: (typeof baseAnn)[];
    }> = [];

    db.exec('BEGIN');
    for (let i = 1; i <= 2000; i += 1) {
      const bookId = `${server.id}:${i}:${i}`;
      const title = `Book ${i}`;
      insertBook.run(bookId, server.id, i, i, title);
      insertBookmark.run(`${bookId}:bm-1`, bookId);
      insertAnnotation.run(`${bookId}:ann-1`, bookId);
      insertPref.run(
        bookmarksPreferenceKey(bookId),
        JSON.stringify([baseBm]),
        '2026-02-01T00:00:00.000Z',
      );
      insertPref.run(
        annotationsPreferenceKey(bookId),
        JSON.stringify([baseAnn]),
        '2026-02-01T00:00:00.000Z',
      );
      insertPref.run(
        noteMetaPreferenceKey(bookId),
        JSON.stringify({ title, author: 'Author', series: 'Series' }),
        '2026-02-01T00:00:00.000Z',
      );
      backupBooks.push({
        bookId,
        title,
        author: 'Author',
        series: 'Series',
        bookmarks: [baseBm],
        annotations:
          i === 1500
            ? [
                baseAnn,
                {
                  id: 'ann-2',
                  cfi: 'epubcfi(/6/6!/4/2)',
                  excerpt: 'Added excerpt',
                  note: 'Added note',
                  createdAt: '2026-02-02T00:00:00.000Z',
                },
              ]
            : [baseAnn],
      });
    }
    db.exec('COMMIT');

    const statementSets: string[][] = [];
    const baseAdapter = createSqliteTestAdapter(native);
    native.createAdapter = () => ({
      ...baseAdapter,
      async executeSet(tasks: Parameters<typeof baseAdapter.executeSet>[0], transaction = true) {
        statementSets.push(tasks.map((task) => task.statement ?? ''));
        return baseAdapter.executeSet(tasks, transaction);
      },
    });
    const reopened = await reopenDatabase(database);
    await reopened.openDatabase();
    statementSets.length = 0;

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(backupBooks, 'a'.repeat(64)),
    );
    await expect(reopened.restoreReadingNotesBackup(backup, server.id)).resolves.toBe(2000);
    expect(statementSets).toHaveLength(1);
    expect(statementSets[0]).toHaveLength(2);
    expect(
      native.database
        ?.prepare(
          "SELECT COUNT(*) AS count FROM annotations WHERE sync_state='synced' AND sync_revision=3",
        )
        .get(),
    ).toEqual({ count: 2000 });
    expect(
      native.database
        ?.prepare(
          "SELECT COUNT(*) AS count FROM bookmarks WHERE sync_state='synced' AND sync_revision=2",
        )
        .get(),
    ).toEqual({ count: 2000 });

    // Restoring the identical 2,000-book backup runs zero SQLite writes and returns 2000.
    statementSets.length = 0;
    await expect(reopened.restoreReadingNotesBackup(backup, server.id)).resolves.toBe(2000);
    expect(statementSets).toEqual([]);

    // Restoring notes for a book ID missing from books writes preferences without FK errors.
    const orphanBookId = `${server.id}:99999:99999`;
    const orphanBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: orphanBookId,
            title: 'Orphan Book',
            author: null,
            series: null,
            bookmarks: [baseBm],
            annotations: [baseAnn],
          },
        ],
        'a'.repeat(64),
      ),
    );
    await expect(reopened.restoreReadingNotesBackup(orphanBackup, server.id)).resolves.toBe(1);
    expect(
      native.database
        ?.prepare('SELECT value FROM preferences WHERE key=?')
        .get(annotationsPreferenceKey(orphanBookId)),
    ).toEqual({ value: JSON.stringify([baseAnn]) });
    expect(
      native.database
        ?.prepare('SELECT COUNT(*) AS count FROM annotations WHERE book_id=?')
        .get(orphanBookId),
    ).toEqual({ count: 0 });
    expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('preserves getPendingSync and getSyncStatus across interrupted progressive batches, WAL restart, retry, and subsequent Kavita edits', async () => {
    const database = await importDatabase();
    await database.saveServer(server);

    const makeSeries = (
      id: number,
      pages = 200,
      added = '2026-09-10T00:00:00.000Z',
    ): KavitaSeries => ({
      id,
      libraryId: 1,
      name: `Series ${id}`,
      format: 3,
      pages,
      pagesRead: 0,
      created: '2026-09-01T00:00:00.000Z',
      latestReadDate: '0001-01-01T00:00:00',
      lastChapterAddedUtc: added,
    });

    const oldS1Book = createTestBook({
      id: 'server:1:10:f100',
      serverId: server.id,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      fileId: 100,
      title: 'Foundation',
      author: 'Isaac Asimov',
      series: 'Series 1',
      pages: 240,
      pagesRead: 60,
      downloadPath: 'books/foundation.epub',
      downloadStatus: 'available',
      fileSize: 120_000,
    });
    const oldS1DeletedRetained = createTestBook({
      id: 'server:1:15:f150',
      serverId: server.id,
      seriesId: 1,
      volumeId: 10,
      chapterId: 15,
      fileId: 150,
      title: 'Foundation Deleted Notes',
      author: 'Isaac Asimov',
      series: 'Series 1',
      downloadPath: 'books/foundation-notes.epub',
      downloadStatus: 'available',
      fileSize: 40_000,
    });
    const oldS1DeletedUnretained = createTestBook({
      id: 'server:1:16:f160',
      serverId: server.id,
      seriesId: 1,
      volumeId: 10,
      chapterId: 16,
      fileId: 160,
      title: 'Foundation Ephemeral',
      author: 'Isaac Asimov',
      series: 'Series 1',
    });
    const oldSeries2To8 = [2, 3, 4, 5, 6, 7, 8].map((seriesId) =>
      createTestBook({
        id: `server:${seriesId}:${seriesId * 10}:f${seriesId * 100}`,
        serverId: server.id,
        seriesId,
        volumeId: seriesId * 10,
        chapterId: seriesId * 10,
        fileId: seriesId * 100,
        title: `Series ${seriesId} Book`,
        author: 'Isaac Asimov',
        series: `Series ${seriesId}`,
      }),
    );
    const oldSeries9 = createTestBook({
      id: 'server:9:90:f900',
      serverId: server.id,
      seriesId: 9,
      volumeId: 90,
      chapterId: 90,
      fileId: 900,
      title: 'Series 9 Book',
      author: 'Isaac Asimov',
      series: 'Series 9',
    });

    await database.reconcileBooks(server.id, [
      oldS1Book,
      oldS1DeletedRetained,
      oldS1DeletedUnretained,
      ...oldSeries2To8,
      oldSeries9,
    ]);
    await database.saveLocalProgress(
      oldS1Book,
      'epubcfi(/6/6!/4/2)',
      '//body/DocFragment[3]/body/p[1]',
      0.5,
    );
    await database.setPreferences(
      new Map([
        [`readerBookmarks:${oldS1Book.id}`, '[{"id":"bm-1"}]'],
        [`readerAnnotations:${oldS1Book.id}`, '[{"id":"ann-1"}]'],
      ]),
    );

    const remoteSeries = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => makeSeries(id));
    const remoteSeriesIds = new Set(remoteSeries.map((item) => item.id));
    const batch1Ids = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
    const rescannedS1Book = {
      ...oldS1Book,
      id: 'server:1:11:f101',
      chapterId: 11,
      fileId: 101,
      pages: 260,
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none' as const,
      fileSize: 125_000,
    };

    const batchRemap = await database.reconcileBooks(
      server.id,
      [rescannedS1Book, ...oldSeries2To8],
      {
        preserveMissing: true,
        snapshotStartedAt: '2026-09-10T00:00:00.000Z',
        reconciledSeriesIds: batch1Ids,
        remoteSeriesIds,
        seriesFingerprints: remoteSeries
          .filter((item) => batch1Ids.has(item.id))
          .map((item) => toSeriesFingerprint(item)),
      },
    );
    expect(batchRemap).toEqual(new Map([[oldS1Book.id, rescannedS1Book.id]]));

    // Interrupted after Batch 1: getPendingSync and getSyncStatus surface the remapped chapter immediately
    const pendingAfterBatch1 = await database.getPendingSync(server.id);
    expect(pendingAfterBatch1).toHaveLength(1);
    expect(pendingAfterBatch1[0]?.bookId).toBe(rescannedS1Book.id);
    expect(JSON.parse(pendingAfterBatch1[0]!.payload)).toMatchObject({
      seriesId: 1,
      chapterId: 11,
    });
    await expect(database.getSyncStatus(server.id)).resolves.toMatchObject({
      pendingCount: 1,
    });
    await expect(database.getBookById(oldS1DeletedRetained.id)).resolves.toMatchObject({
      remoteAvailable: false,
    });
    await expect(database.getBookById(oldS1DeletedUnretained.id)).resolves.toBeNull();
    await expect(database.getBookById(oldSeries9.id)).resolves.toMatchObject({
      remoteAvailable: true,
    });

    // Reopen WAL SQLite database (simulated restart), verify delta skip and subsequent Kavita edit
    const reopened = await reopenDatabase(database);
    const syncState = await reopened.getSeriesSyncState(server.id);
    const delta = partitionSeriesDelta(remoteSeries, syncState);
    expect(delta.unchangedSeriesIds).toEqual(batch1Ids);
    expect(delta.seriesToFetch.map((item) => item.id)).toEqual([9]);

    const secondEditS1Book = {
      ...rescannedS1Book,
      id: 'server:1:12:f102',
      chapterId: 12,
      fileId: 102,
      pages: 280,
    };
    const editRemap = await reopened.reconcileBooks(server.id, [secondEditS1Book], {
      preserveMissing: true,
      snapshotStartedAt: '2026-09-11T00:00:00.000Z',
      reconciledSeriesIds: new Set([1]),
      remoteSeriesIds,
      seriesFingerprints: [toSeriesFingerprint(makeSeries(1, 280, '2026-09-11T00:00:00.000Z'))],
    });
    expect(editRemap).toEqual(new Map([[rescannedS1Book.id, secondEditS1Book.id]]));

    const pendingAfterSecondEdit = await reopened.getPendingSync(server.id);
    expect(pendingAfterSecondEdit).toHaveLength(1);
    expect(pendingAfterSecondEdit[0]?.bookId).toBe(secondEditS1Book.id);
    expect(JSON.parse(pendingAfterSecondEdit[0]!.payload)).toMatchObject({
      seriesId: 1,
      chapterId: 12,
    });
    await expect(reopened.getSyncStatus(server.id)).resolves.toMatchObject({
      pendingCount: 1,
    });
    const prefsAfterRestart = await reopened.getPreferences([
      `readerBookmarks:${secondEditS1Book.id}`,
      `readerAnnotations:${secondEditS1Book.id}`,
    ]);
    expect(prefsAfterRestart.get(`readerBookmarks:${secondEditS1Book.id}`)).toBe('[{"id":"bm-1"}]');
    expect(prefsAfterRestart.get(`readerAnnotations:${secondEditS1Book.id}`)).toBe(
      '[{"id":"ann-1"}]',
    );
    expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('persists v18 sync_queue conflict holds in SQLite across saves, completion, remaps, and restart, and clears atomically on resolution', async () => {
    const database = await importDatabase();
    await database.saveServer(server);
    const heldBook = createTestBook({
      id: 'server:90:900',
      serverId: server.id,
      libraryId: 1,
      seriesId: 90,
      volumeId: 90,
      chapterId: 900,
      title: 'The Left Hand of Darkness',
      pages: 100,
      pagesRead: 10,
    });
    await database.reconcileBooks(server.id, [heldBook]);
    await database.saveRemoteProgress(
      heldBook,
      {
        libraryId: 1,
        seriesId: 90,
        volumeId: 90,
        chapterId: 900,
        pageNum: 10,
        bookScrollId: '//body/p[10]',
        lastModifiedUtc: '2026-09-01T00:00:00.000Z',
      },
      null,
    );
    await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);

    const remoteConflict = {
      libraryId: 1,
      seriesId: 90,
      volumeId: 90,
      chapterId: 900,
      pageNum: 80,
      bookScrollId: '//body/p[80]',
      lastModifiedUtc: '2026-09-02T00:00:00.000Z',
    };
    const baseline = {
      pageNum: 10,
      xpath: '//body/p[10]',
      updatedAt: '2026-09-01T00:00:00.000Z',
    };

    const initialPending = (await database.getPendingSync(server.id))[0]!;
    const held = await database.markSyncConflictHold(
      heldBook.id,
      {
        remote: remoteConflict,
        baselinePageNum: baseline.pageNum,
        baselineXpath: baseline.xpath,
        baselineUpdatedAt: baseline.updatedAt,
      },
      initialPending.revision,
      initialPending.updatedAt,
    );
    expect(held).toBe(true);

    let status = await database.getSyncStatus(server.id);
    expect(status.pendingCount).toBe(1);
    expect(status.failedCount).toBe(0);
    expect(status.conflictCount).toBe(1);
    expect(status.conflicts).toEqual([
      expect.objectContaining({
        bookId: heldBook.id,
        title: heldBook.title,
        localPercentage: 0.2,
        pages: 100,
        remote: remoteConflict,
      }),
    ]);

    // Turning pages and completing the book advance revision/updated_at while preserving the hold
    const beforeSave = (await database.getPendingSync(server.id))[0]!;
    expect(beforeSave.conflictHold).toBe(true);
    await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/35)', '//body/p[35]', 0.35, 35);
    const afterPageTurn = (await database.getPendingSync(server.id))[0]!;
    expect(afterPageTurn.revision).toBeGreaterThan(beforeSave.revision);
    expect(afterPageTurn.conflictHold).toBe(true);
    expect(afterPageTurn.conflictRemoteJson).toBe(JSON.stringify(remoteConflict));
    expect(afterPageTurn.conflictBaselinePageNum).toBe(baseline.pageNum);
    expect(afterPageTurn.conflictBaselineXpath).toBe(baseline.xpath);
    expect(afterPageTurn.conflictBaselineUpdatedAt).toBe(baseline.updatedAt);

    await database.markBookCompleted(heldBook);
    const afterComplete = (await database.getPendingSync(server.id))[0]!;
    expect(afterComplete.revision).toBeGreaterThan(afterPageTurn.revision);
    expect(afterComplete.conflictHold).toBe(true);
    expect(afterComplete.conflictRemoteJson).toBe(JSON.stringify(remoteConflict));

    // Remapping via reconcileBooks and reopening SQLite preserves the conflict hold
    const remappedBook = {
      ...heldBook,
      id: 'server:90:901',
      chapterId: 901,
    };
    const remapped = await database.reconcileBooks(server.id, [remappedBook]);
    expect(remapped.get(heldBook.id)).toBe(remappedBook.id);

    const reopened = await reopenDatabase(database);
    const reopenedPending = await reopened.getPendingSync(server.id);
    expect(reopenedPending).toHaveLength(1);
    expect(reopenedPending[0]).toMatchObject({
      bookId: remappedBook.id,
      conflictHold: true,
      conflictRemoteJson: JSON.stringify(remoteConflict),
      conflictBaselinePageNum: baseline.pageNum,
      conflictBaselineXpath: baseline.xpath,
      conflictBaselineUpdatedAt: baseline.updatedAt,
    });
    expect((await reopened.getSyncStatus(server.id)).conflictCount).toBe(1);

    // acknowledgeConflictBaseline clears the hold atomically while keeping the queued upload
    const currentState = (await reopened.getReadingState(remappedBook.id))!;
    const acknowledged = await reopened.acknowledgeConflictBaseline(
      remappedBook,
      remoteConflict,
      currentState,
    );
    expect(acknowledged).toBe(true);
    status = await reopened.getSyncStatus(server.id);
    expect(status.pendingCount).toBe(1);
    expect(status.conflictCount).toBe(0);
    expect(status.conflicts).toEqual([]);
    const clearedItem = (await reopened.getPendingSync(server.id))[0]!;
    expect(clearedItem.conflictHold).toBeUndefined();

    // Re-hold and verify acceptRemoteProgress clears both the queue row and the hold
    await reopened.markSyncConflictHold(
      remappedBook.id,
      {
        remote: remoteConflict,
        baselinePageNum: 80,
        baselineXpath: '//body/p[80]',
        baselineUpdatedAt: '2026-09-02T00:00:00.000Z',
      },
      clearedItem.revision,
      clearedItem.updatedAt,
    );
    expect((await reopened.getSyncStatus(server.id)).conflictCount).toBe(1);
    await reopened.acceptRemoteProgress(
      remappedBook,
      remoteConflict,
      clearedItem.revision,
      clearedItem.updatedAt,
      'epubcfi(/6/6!/4/80)',
    );
    expect((await reopened.getSyncStatus(server.id)).conflictCount).toBe(0);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);

    // Re-queue, re-hold, and verify confirmSync clears the hold
    await reopened.saveLocalProgress(remappedBook, 'epubcfi(/6/6!/4/90)', '//body/p[90]', 0.9, 90);
    const finalItem = (await reopened.getPendingSync(server.id))[0]!;
    await reopened.markSyncConflictHold(
      remappedBook.id,
      {
        remote: remoteConflict,
        baselinePageNum: 80,
        baselineXpath: '//body/p[80]',
        baselineUpdatedAt: '2026-09-02T00:00:00.000Z',
      },
      finalItem.revision,
      finalItem.updatedAt,
    );
    await reopened.confirmSync(
      remappedBook.id,
      '2026-09-03T00:00:00.000Z',
      finalItem.revision,
      finalItem.updatedAt,
    );
    expect((await reopened.getSyncStatus(server.id)).conflictCount).toBe(0);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it.each(['//body/p[10]', ''])(
    'guards newer SQLite revisions against baseline XPath %j',
    async (xpath) => {
      const database = await importDatabase();
      await database.saveServer(server);
      const heldBook = createTestBook({
        id: 'server:91:902',
        serverId: server.id,
        libraryId: 1,
        seriesId: 91,
        volumeId: 91,
        chapterId: 902,
        title: 'SQLite Baseline Guarded Hold',
        pages: 100,
        pagesRead: 10,
      });
      await database.reconcileBooks(server.id, [heldBook]);
      await database.saveRemoteProgress(
        heldBook,
        {
          libraryId: 1,
          seriesId: 91,
          volumeId: 91,
          chapterId: 902,
          pageNum: 10,
          bookScrollId: xpath,
          lastModifiedUtc: '2026-09-01T00:00:00.000Z',
        },
        null,
      );
      await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/20)', '//body/p[20]', 0.2, 20);
      const rev1 = (await database.getPendingSync(server.id))[0]!;

      // Local edit advances revision while server baseline stays at page 10
      await database.saveLocalProgress(heldBook, 'epubcfi(/6/6!/4/21)', '//body/p[21]', 0.21, 21);
      const rev2 = (await database.getPendingSync(server.id))[0]!;
      expect(rev2.revision).toBeGreaterThan(rev1.revision);

      const remoteConflict = {
        libraryId: 1,
        seriesId: 91,
        volumeId: 91,
        chapterId: 902,
        pageNum: 80,
        bookScrollId: '//body/p[80]',
        lastModifiedUtc: '2026-09-02T00:00:00.000Z',
      };

      const appliedToNewerRev = await database.markSyncConflictHold(
        heldBook.id,
        {
          remote: remoteConflict,
          baselinePageNum: 10,
          baselineXpath: xpath || null,
          baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
        },
        rev1.revision,
        rev1.updatedAt,
      );
      expect(appliedToNewerRev).toBe(true);
      expect((await database.getSyncStatus(server.id)).conflictCount).toBe(1);
      expect((await database.getPendingSync(server.id))[0]).toMatchObject({
        revision: rev2.revision,
        conflictHold: true,
      });

      // Concurrent resolution updates reading_state.server_* so stale hold against page 10 is rejected
      const currentState = (await database.getReadingState(heldBook.id))!;
      expect(
        await database.acknowledgeConflictBaseline(heldBook, remoteConflict, currentState),
      ).toBe(true);
      expect((await database.getSyncStatus(server.id)).conflictCount).toBe(0);

      const staleHoldApplied = await database.markSyncConflictHold(
        heldBook.id,
        {
          remote: remoteConflict,
          baselinePageNum: 10,
          baselineXpath: xpath || null,
          baselineUpdatedAt: '2026-09-01T00:00:00.000Z',
        },
        rev1.revision,
        rev1.updatedAt,
      );
      expect(staleHoldApplied).toBe(false);
      expect((await database.getSyncStatus(server.id)).conflictCount).toBe(0);
      expect((await database.getPendingSync(server.id))[0]?.conflictHold).toBeUndefined();
      expect(native.database?.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    },
  );

  it('preserves local completion and clears stale sync_queue entries for mixed-format EPUB-plus-PDF chapters on native SQLite', async () => {
    const database = await importDatabase();
    await database.saveServer(server);

    const series = normalizeSeriesPage([
      {
        id: 55,
        libraryId: 1,
        format: 3,
        pages: 330,
        pagesRead: 0,
        name: 'Collected Editions',
        created: '2026-09-05T00:00:00Z',
        latestReadDate: '0001-01-01T00:00:00',
      },
    ])[0]!;
    const detail = normalizeSeriesDetail({
      volumes: [
        {
          id: 500,
          number: 1,
          minNumber: 1,
          chapters: [
            {
              id: 5001,
              volumeId: 500,
              minNumber: 1,
              sortOrder: 1,
              title: 'Volume One',
              titleName: 'Volume One',
              pages: 320,
              pagesRead: 12,
              summary: '',
              format: 3,
              lastReadingProgressUtc: '2026-09-06T10:00:00Z',
              files: [
                {
                  id: 9001,
                  format: 3,
                  bytes: 512000,
                  pages: 12,
                  extension: '.epub',
                  filePath: '/books/Collected/Volume-One-Text.epub',
                },
                {
                  id: 9002,
                  format: 4,
                  bytes: 8400000,
                  pages: 308,
                  extension: '.pdf',
                  filePath: '/books/Collected/Volume-One-Scan.pdf',
                },
              ],
            },
          ],
        },
        {
          id: 501,
          number: 2,
          minNumber: 2,
          chapters: [
            {
              id: 5002,
              volumeId: 501,
              minNumber: 2,
              sortOrder: 2,
              title: 'Volume Two',
              titleName: 'Volume Two',
              pages: 10,
              pagesRead: 0,
              summary: '',
              format: 3,
              files: [
                {
                  id: 9003,
                  format: 3,
                  bytes: 300000,
                  pages: 10,
                  extension: '.epub',
                  filePath: '/books/Collected/Volume-Two.epub',
                },
              ],
            },
          ],
        },
      ],
    });

    const mappedBooks = mapSeriesToBooks(server.id, series, detail);
    const mixedFormatEpub = mappedBooks[0]!;
    const nextVolume = mappedBooks[1]!;
    expect(mixedFormatEpub).toMatchObject({
      pages: 12,
      pagesRead: 0,
      multiFileChapter: true,
      syncProgress: false,
    });

    // Seed legacy previously-synced mixed-format state with a stale sync_queue entry
    const legacyMixedFormat = {
      ...mixedFormatEpub,
      syncProgress: true,
      remoteProgressKnown: true,
      remoteReadDateKnown: true,
    };
    await database.reconcileBooks(server.id, [legacyMixedFormat, nextVolume]);
    await database.saveLocalProgress(
      legacyMixedFormat,
      'epubcfi(/6/6!/4/2)',
      '//body/DocFragment[3]/body/p[1]',
      0.25,
      3,
    );
    expect((await database.getPendingSync(server.id)).map((item) => item.bookId)).toEqual([
      mixedFormatEpub.id,
    ]);

    // Catalog refresh clears stale sync_queue and keeps local progress
    await database.reconcileBooks(server.id, [mixedFormatEpub, nextVolume]);
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getBookById(mixedFormatEpub.id)).toMatchObject({
      pages: 12,
      pagesRead: 3,
      syncProgress: false,
    });
    expect(await database.getReadingState(mixedFormatEpub.id)).toMatchObject({
      pendingSync: false,
    });

    // Completing locally does not enqueue a sync item and survives another catalog refresh
    await database.markBookCompleted(mixedFormatEpub);
    expect(await database.getPendingSync(server.id)).toEqual([]);
    await database.reconcileBooks(server.id, mapSeriesToBooks(server.id, series, detail));

    const refreshedBooks = await database.getBooks(server.id);
    expect(refreshedBooks.find((item) => item.id === mixedFormatEpub.id)).toMatchObject({
      pages: 12,
      pagesRead: 12,
      syncProgress: false,
    });
    expect(resolveContinueReading(refreshedBooks, false)).toMatchObject({
      source: 'next-volume',
      available: true,
      book: expect.objectContaining({ id: nextVolume.id }),
    });
  });
});
