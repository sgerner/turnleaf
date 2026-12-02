// @vitest-environment node

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KavitaClient } from '../kavita/client';
import { mapSeriesToBooks } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';
import { createSqliteTestAdapter } from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';

const native = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios',
  enforceNativePluginContracts: false,
  hasRegisteredConnection: false,
  createConnectionCalls: 0,
  retrieveConnectionCalls: 0,
  closeConnectionCalls: 0,
  deleteDatabaseCalls: 0,
  overrideIsDatabaseResult: null as boolean | null,
  failCloseAttempts: 0,
  failCloseConnectionAttempts: 0,
  failDeleteDatabaseAttempts: 0,
  failDeleteFileAttemptsBySuffix: new Map<string, number>(),
  deletedFilesystemTargets: [] as string[],
  databasePath: '',
  database: null as DatabaseSync | null,
  isOpen: false,
  failPragmaContains: null as string | null,
  failTransactionAt: null as number | null,
  failStatementMatching: null as string | null,
  onTransactionTask: null as ((index: number) => void | Promise<void>) | null,
  onOpenDatabase: null as ((database: DatabaseSync) => void | Promise<void>) | null,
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
      let targetPath: string;
      if (directory === undefined && path.startsWith('file://')) {
        targetPath = path.slice('file://'.length);
      } else if (directory === 'DOCUMENTS') {
        if (path === 'backup-turnleafSQLite.db') {
          targetPath = join(
            dirname(native.databasePath),
            `backup-${basename(native.databasePath)}`,
          );
        } else if (path.startsWith('turnleafSQLite.db')) {
          const suffix = path.slice('turnleafSQLite.db'.length);
          targetPath = `${native.databasePath}${suffix}`;
        } else {
          targetPath = path;
        }
      } else {
        throw new Error(
          `Unexpected deleteFile options directory=${String(directory)} path=${path}`,
        );
      }
      if (
        native.enforceNativePluginContracts &&
        (native.isOpen || native.database !== null || native.hasRegisteredConnection)
      ) {
        throw new Error(
          `Contract violation: direct file unlink attempted for '${targetPath}' while native SQLite handle or connection remained live`,
        );
      }
      native.deletedFilesystemTargets.push(path);
      for (const [suffix, remaining] of native.failDeleteFileAttemptsBySuffix.entries()) {
        if (targetPath.endsWith(suffix) && remaining > 0) {
          native.failDeleteFileAttemptsBySuffix.set(suffix, remaining - 1);
          throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${targetPath}'`), {
            code: 'EBUSY',
          });
        }
      }
      if (!existsSync(targetPath)) {
        throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
      }
      rmSync(targetPath, { force: true });
    },
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    isDatabase: async () => ({
      result: native.overrideIsDatabaseResult ?? existsSync(native.databasePath),
    }),
    deleteDatabase: async () => {
      native.deleteDatabaseCalls += 1;
      if (native.enforceNativePluginContracts && !native.hasRegisteredConnection) {
        throw new Error(
          native.platform === 'ios'
            ? 'Connection to turnleaf not available'
            : 'No available connection for database turnleaf',
        );
      }
      if (
        native.enforceNativePluginContracts &&
        existsSync(native.databasePath) &&
        !native.isOpen
      ) {
        if (native.platform === 'android') {
          // Matches Database.java:1050 (`if (_file.exists() && !_isOpen) { open(); }`)
          try {
            await (native.createAdapter!() as { open: () => Promise<void> }).open();
          } catch (error) {
            throw new Error(
              `Failed in deleteDB ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
        } else {
          // Matches CapacitorSQLite.swift:1031-1051 (`UtilsSQLCipher.getDatabaseState` -> `SELECT count(*) FROM sqlite_master;`, else `try mDb.open()`)
          let unencryptedValid: boolean;
          let probe: DatabaseSync | null = null;
          try {
            probe = new DatabaseSync(native.databasePath);
            probe.exec('SELECT count(*) FROM sqlite_master;');
            unencryptedValid = true;
          } catch {
            unencryptedValid = false;
          } finally {
            try {
              probe?.close();
            } catch {
              // Ignore close error on probe.
            }
          }
          if (!unencryptedValid) {
            await (native.createAdapter!() as { open: () => Promise<void> }).open();
          }
        }
      }
      if (native.failDeleteDatabaseAttempts > 0) {
        native.failDeleteDatabaseAttempts -= 1;
        throw new Error('Failed in deleteDB Failed in deleteDB ');
      }
      await native.beforeDeleteDatabase?.();
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      rmSync(native.databasePath, { force: true });
      if (!native.enforceNativePluginContracts || native.platform === 'android') {
        for (const suffix of ['-wal', '-shm', '-journal']) {
          rmSync(`${native.databasePath}${suffix}`, { force: true });
        }
      }
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection };
    }

    async isConnection(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection };
    }

    async retrieveConnection(): Promise<unknown> {
      if (!native.hasRegisteredConnection) {
        throw new Error('Connection turnleaf does not exist');
      }
      native.retrieveConnectionCalls += 1;
      return native.createAdapter?.();
    }

    async createConnection(): Promise<unknown> {
      if (native.enforceNativePluginContracts && native.hasRegisteredConnection) {
        throw new Error('Connection turnleaf already exists');
      }
      native.createConnectionCalls += 1;
      native.hasRegisteredConnection = true;
      return native.createAdapter?.();
    }

    async closeConnection(): Promise<void> {
      native.closeConnectionCalls += 1;
      if (native.enforceNativePluginContracts) {
        if (native.failCloseConnectionAttempts > 0) {
          native.failCloseConnectionAttempts -= 1;
          throw new Error('Failed in closeConnection: native handle busy');
        }
        if (!native.hasRegisteredConnection) {
          if (native.platform === 'android') {
            throw new Error('No available connection for database turnleaf');
          }
          return;
        }
        if (native.isOpen || native.database !== null) {
          await (native.createAdapter!() as { close: () => Promise<void> }).close();
        }
        native.hasRegisteredConnection = false;
        return;
      }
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

function applyNativeOpenContract(database: DatabaseSync): void {
  if (!native.enforceNativePluginContracts) return;
  if (native.platform === 'ios') {
    // Matches UtilsSQLCipher.swift:184-208 (`checkDB`: `SELECT count(*) FROM sqlite_master;`) + Database.swift:171-175
    try {
      database.exec('SELECT count(*) FROM sqlite_master;');
    } catch (error) {
      throw new Error('Failed in openOrCreateDatabase Cannot open the DB', { cause: error });
    }
    try {
      database.exec('PRAGMA foreign_keys = ON;');
      database.prepare('PRAGMA user_version').get();
    } catch (error) {
      throw new Error(
        `Failed in getVersion ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return;
  }
  // Matches Database.java:284-304 (`_db.setForeignKeyConstraintsEnabled(true)` + `_db.getVersion()`)
  try {
    database.exec('PRAGMA foreign_keys = ON;');
    database.prepare('PRAGMA user_version').get();
  } catch (error) {
    throw new Error(
      `Error in creating the database ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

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
    native.deleteDatabaseCalls = 0;
    native.overrideIsDatabaseResult = null;
    native.failCloseAttempts = 0;
    native.failCloseConnectionAttempts = 0;
    native.failDeleteDatabaseAttempts = 0;
    native.failDeleteFileAttemptsBySuffix.clear();
    native.deletedFilesystemTargets = [];
    native.databasePath = join(directory, 'turnleaf.sqlite');
    native.database = null;
    native.isOpen = false;
    native.failPragmaContains = null;
    native.failTransactionAt = null;
    native.failStatementMatching = null;
    native.onTransactionTask = null;
    native.onOpenDatabase = applyNativeOpenContract;
    native.beforeOpenDatabase = null;
    native.beforeDeleteDatabase = null;
  });

  afterEach(() => {
    if (native.database) native.database.close();
    native.database = null;
    native.isOpen = false;
    native.hasRegisteredConnection = false;
    native.enforceNativePluginContracts = false;
    native.platform = 'android';
    native.deleteDatabaseCalls = 0;
    native.overrideIsDatabaseResult = null;
    native.failCloseAttempts = 0;
    native.failCloseConnectionAttempts = 0;
    native.failDeleteDatabaseAttempts = 0;
    native.failDeleteFileAttemptsBySuffix.clear();
    native.deletedFilesystemTargets = [];
    native.failPragmaContains = null;
    native.failTransactionAt = null;
    native.failStatementMatching = null;
    native.onTransactionTask = null;
    native.onOpenDatabase = null;
    native.beforeOpenDatabase = null;
    native.beforeDeleteDatabase = null;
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

    expect(await database.saveRemoteProgress(book, remote, null)).toBe(true);
    const reopened = await reopenDatabase(database);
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
    await seedDatabase(database);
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
    const database = await importDatabase();
    await seedDatabase(database);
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

  it('passes PRAGMA foreign_key_check with zero errors and user_version = 8 across Migration 8, failed writes, and confirmSync reopen', async () => {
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

    expect(versionRow?.user_version).toBe(8);
    expect(fkErrors).toEqual([]);
    expect(await reopened.getPendingSync(server.id)).toEqual([]);
    expect(await reopened.getReadingState('server:43:102')).toMatchObject({
      cfi: 'epubcfi(/6/4)',
      pendingSync: false,
    });
  });

  it('serializes reads behind reconcileBooks so mid-transaction remote_available=0 is hidden', async () => {
    const database = await importDatabase();
    await seedDatabase(database);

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

    await database.reconcileBooks(server.id, [{ ...book, title: 'Refreshed during sync' }]);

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

  function pauseNextHook(key: 'beforeDeleteDatabase' | 'beforeOpenDatabase') {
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
      bookScrollId: '//body/DocFragment[7]/body/p[3]',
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
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
  });

  it('upgrades a populated v7 SQLite file (including pre-existing remote_file_size) idempotently to v8 during openDatabase and syncs remapped progress', async () => {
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
        pageNum: 90,
        bookScrollId: '/body/p[9]',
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
    ]);

    const rawRow = native.database
      ?.prepare(
        `SELECT remote_file_size, downloaded_bytes, downloaded_pages, chapter_key
         FROM books WHERE id='server:42:101'`,
      )
      .get();
    expect(rawRow).toEqual({
      remote_file_size: 260000,
      downloaded_bytes: 220000,
      downloaded_pages: 200,
      chapter_key: 'isbn:9780547773742',
    });
    const versionRow = native.database?.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(versionRow.user_version).toBe(8);
    expect(native.database?.prepare('PRAGMA foreign_key_check').all() ?? []).toEqual([]);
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

    // Step 3: In-process retry completes v7 -> v8 on a fresh connection and preserves all populated state across reopen.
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
    expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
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
    expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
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

    // Unseeded book never existed in books table.
    const missingBook = { ...book, id: 'server:99:999', seriesId: 99, chapterId: 999 };
    expect(await database.saveRemoteProgress(missingBook, remote, null)).toBe(false);
    expect(await database.getReadingState(missingBook.id)).toBeNull();

    // Seeded book deleted via reconcileBooks([]) (no local data retained) or removeServer().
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

  it('refuses consecutive warm, queued, and cold resetLocalDatabase calls without unlinking main DB while a file-backed SQLite reader holds its WAL snapshot, then succeeds once released', async () => {
    native.enforceNativePluginContracts = true;
    const database = await importDatabase();
    await seedDatabase(database);
    expect(existsSync(native.databasePath)).toBe(true);
    expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

    // Hold a real SQLite read snapshot on an older WAL frame, then commit a newer WAL frame so
    // PRAGMA wal_checkpoint(TRUNCATE) genuinely returns busy=1 in C SQLite.
    const reader = new DatabaseSync(native.databasePath, { timeout: 0 });
    let coldDatabase: Awaited<ReturnType<typeof importDatabase>>;
    try {
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT COUNT(*) AS count FROM books').get()).toEqual({ count: 1 });

      await database.saveLocalProgress(book, 'uncheckpointed-cfi', '/uncheckpointed', 0.85);

      // 1. Two consecutive warm sequential resets while the same reader holds its snapshot.
      await expect(database.resetLocalDatabase()).rejects.toThrow(
        /Could not reset local storage:.*(WAL checkpoint busy|journal_mode=DELETE|locked)/,
      );
      expect(native.isOpen).toBe(true);
      expect(native.hasRegisteredConnection).toBe(true);
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

      await expect(database.resetLocalDatabase()).rejects.toThrow(
        /Could not reset local storage:.*(WAL checkpoint busy|journal_mode=DELETE|locked)/,
      );
      expect(native.isOpen).toBe(true);
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

      // 2. Two concurrently queued resets while the same reader still holds its snapshot.
      const queuedResets = await Promise.allSettled([
        database.resetLocalDatabase(),
        database.resetLocalDatabase(),
      ]);
      expect(queuedResets).toEqual([
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringMatching(/WAL checkpoint busy|journal_mode=DELETE|locked/),
          }),
        }),
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringMatching(/WAL checkpoint busy|journal_mode=DELETE|locked/),
          }),
        }),
      ]);
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);

      // 3. Simulate cold JS module restart while the external reader STILL holds its WAL snapshot on disk.
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      native.hasRegisteredConnection = false;
      coldDatabase = await importDatabase();

      await expect(coldDatabase.resetLocalDatabase()).rejects.toThrow(
        /Could not reset local storage:.*(WAL checkpoint busy|journal_mode=DELETE|locked)/,
      );
      await expect(coldDatabase.resetLocalDatabase()).rejects.toThrow(
        /Could not reset local storage:.*(WAL checkpoint busy|journal_mode=DELETE|locked)/,
      );
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      expect(reader.prepare('SELECT COUNT(*) AS count FROM books').get()).toEqual({ count: 1 });
    } finally {
      try {
        reader.exec('ROLLBACK');
      } catch {
        // Already ended.
      }
      reader.close();
    }

    // Reopen, verify uncheckpointed WAL commit survived every refused reset intact, then reset cleanly.
    expect(await coldDatabase.getReadingState(book.id)).toMatchObject({
      cfi: 'uncheckpointed-cfi',
      percentage: 0.85,
      pendingSync: true,
    });
    await expect(coldDatabase.resetLocalDatabase()).resolves.toBeUndefined();
    expect(readdirSync(directory)).toEqual([]);
  }, 15_000);

  it.each(['android', 'ios'] as const)(
    'upgrades populated v6 storage to v8 and recovers from open-level corruption, locked-file retries, and crashed-WAL sidecars on %s',
    async (platform) => {
      native.platform = platform;
      native.enforceNativePluginContracts = true;
      const { migrations } = await import('./schema');
      const ts = '2026-09-01T00:00:00.000Z';
      const backupPath = join(
        dirname(native.databasePath),
        `backup-${basename(native.databasePath)}`,
      );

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

      // 1. Populated v6 -> v8 upgrade in WAL mode + active reset with transient plugin delete lock retry & orphaned backup file.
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
      expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      writeFileSync(backupPath, 'interrupted-plugin-upgrade-backup');
      native.failDeleteDatabaseAttempts = 1;

      await database.resetLocalDatabase();
      expect(readdirSync(directory)).toEqual([]);
      expect(native.hasRegisteredConnection).toBe(false);

      // 2. Open-level header corruption when RW_turnleaf is unregistered + orphaned -wal/-shm/-journal/backup- + transient EBUSY file locks.
      writeFileSync(native.databasePath, 'corrupt-or-crashed-db');
      writeFileSync(`${native.databasePath}-wal`, 'orphaned-wal-frames');
      writeFileSync(`${native.databasePath}-shm`, 'orphaned-shm-index');
      writeFileSync(`${native.databasePath}-journal`, 'orphaned-rollback-journal');
      writeFileSync(backupPath, 'orphaned-backup-db');
      native.deletedFilesystemTargets = [];
      native.deleteDatabaseCalls = 0;
      native.failDeleteFileAttemptsBySuffix.set('turnleaf.sqlite', 2);
      native.failDeleteFileAttemptsBySuffix.set('-wal', 1);

      await expect(database.openDatabase()).rejects.toThrow(
        platform === 'ios'
          ? 'Failed in openOrCreateDatabase Cannot open the DB'
          : 'Error in creating the database',
      );
      expect(native.hasRegisteredConnection).toBe(false);

      await database.resetLocalDatabase();
      expect(readdirSync(directory)).toEqual([]);
      expect(native.hasRegisteredConnection).toBe(false);
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(new Set(native.deletedFilesystemTargets)).toEqual(
        new Set([
          `file://${native.databasePath}`,
          `file://${native.databasePath}-wal`,
          `file://${native.databasePath}-shm`,
          `file://${native.databasePath}-journal`,
          `file://${backupPath}`,
        ]),
      );

      // 3. Valid SQLite header with corrupted sqlite_master B-tree page (SQLITE_CORRUPT) blocking Database.open & Database.deleteDB.
      const schemaSeed = new DatabaseSync(native.databasePath);
      schemaSeed.exec('PRAGMA journal_mode = WAL;');
      schemaSeed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);');
      schemaSeed.prepare('INSERT INTO t (body) VALUES (?)').run('x'.repeat(2048));
      schemaSeed.exec('PRAGMA wal_checkpoint(PASSIVE);');
      schemaSeed.close();
      const rawBytes = Buffer.from(readFileSync(native.databasePath));
      expect(rawBytes.subarray(0, 16).toString('utf8')).toBe('SQLite format 3\0');
      rawBytes.fill(0xff, 100, Math.min(rawBytes.length, 2048));
      writeFileSync(native.databasePath, rawBytes);
      writeFileSync(`${native.databasePath}-wal`, 'stale-wal-after-corruption');
      writeFileSync(`${native.databasePath}-shm`, 'stale-shm-after-corruption');

      // Persistent EBUSY lock surfaces cleanly, then succeeds once lock clears.
      native.failDeleteFileAttemptsBySuffix.set('turnleaf.sqlite', 5);
      await expect(database.resetLocalDatabase()).rejects.toThrow(/EBUSY/);
      expect(existsSync(native.databasePath)).toBe(true);
      native.failDeleteFileAttemptsBySuffix.clear();

      await database.resetLocalDatabase();
      expect(readdirSync(directory)).toEqual([]);
      expect(native.hasRegisteredConnection).toBe(false);

      // 4. Reopen after corruption recovery creates a clean v8 WAL database ready for writes.
      await database.saveServer(server);
      expect(await database.getServer()).toEqual(server);
      expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
      expect(native.database?.prepare('PRAGMA journal_mode').get()).toEqual({
        journal_mode: 'wal',
      });
    },
  );

  it.each(['android', 'ios'] as const)(
    'requires confirmed native close before direct corrupt-file unlink on %s with injected close failure, retry, and sidecar cleanup',
    async (platform) => {
      native.platform = platform;
      native.enforceNativePluginContracts = true;
      const backupPath = join(directory, `backup-${basename(native.databasePath)}`);

      const database = await importDatabase();
      await seedDatabase(database);
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      expect(existsSync(`${native.databasePath}-shm`)).toBe(true);
      writeFileSync(`${native.databasePath}-journal`, 'stale-rollback-journal');
      writeFileSync(backupPath, 'interrupted-plugin-backup');

      // 1. Warm corrupt activeDb: persistent native close failure blocks unlink; retry confirms close and cleans .db + all sidecars.
      const baseOnOpen = native.onOpenDatabase;
      const corruptCheckpointOnce = vi.fn();
      const activeDb = native.database!;
      const origPrepare = activeDb.prepare.bind(activeDb);
      vi.spyOn(activeDb, 'prepare').mockImplementation(((sql: string) => {
        if (sql.includes('wal_checkpoint') && corruptCheckpointOnce.mock.calls.length === 0) {
          corruptCheckpointOnce();
          throw new Error('SQLITE_CORRUPT: database disk image is malformed');
        }
        return origPrepare(sql);
      }) as typeof activeDb.prepare);

      native.deletedFilesystemTargets = [];
      native.deleteDatabaseCalls = 0;
      native.failCloseAttempts = 5;

      await expect(database.resetLocalDatabase()).rejects.toThrow('Failed in database close');
      expect(native.deletedFilesystemTargets).toEqual([]);
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(native.isOpen).toBe(true);
      expect(native.database).not.toBeNull();
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      expect(existsSync(backupPath)).toBe(true);

      // Transient close + closeConnection failures recover on retry, confirm handle + registry closed, then unlink all companions.
      native.failCloseAttempts = 2;
      native.failCloseConnectionAttempts = 1;
      await database.resetLocalDatabase();
      expect(native.isOpen).toBe(false);
      expect(native.database).toBeNull();
      expect(native.hasRegisteredConnection).toBe(false);
      expect(native.deleteDatabaseCalls).toBe(0);
      expect(readdirSync(directory)).toEqual([]);
      expect(new Set(native.deletedFilesystemTargets)).toEqual(
        new Set([
          `file://${native.databasePath}`,
          `file://${native.databasePath}-wal`,
          `file://${native.databasePath}-shm`,
          `file://${native.databasePath}-journal`,
          `file://${backupPath}`,
        ]),
      );

      // 2. Cold probeDb open-level corruption leaving a native handle live: close failure blocks unlink; retry closes & cleans sidecars.
      writeFileSync(native.databasePath, 'corrupt-or-crashed-db');
      writeFileSync(`${native.databasePath}-wal`, 'orphaned-wal-frames');
      writeFileSync(`${native.databasePath}-shm`, 'orphaned-shm-index');
      writeFileSync(`${native.databasePath}-journal`, 'orphaned-rollback-journal');
      writeFileSync(backupPath, 'orphaned-backup-db');
      native.onOpenDatabase = baseOnOpen;
      native.deletedFilesystemTargets = [];
      native.deleteDatabaseCalls = 0;
      native.failCloseAttempts = 5;

      await expect(database.resetLocalDatabase()).rejects.toThrow('Failed in database close');
      expect(native.deletedFilesystemTargets).toEqual([]);
      expect(native.isOpen).toBe(true);
      expect(native.hasRegisteredConnection).toBe(true);
      expect(existsSync(native.databasePath)).toBe(true);
      expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
      expect(existsSync(backupPath)).toBe(true);

      native.failCloseAttempts = 1;
      native.failCloseConnectionAttempts = 1;
      await database.resetLocalDatabase();
      expect(native.isOpen).toBe(false);
      expect(native.database).toBeNull();
      expect(native.hasRegisteredConnection).toBe(false);
      expect(readdirSync(directory)).toEqual([]);

      // 3. deleteDatabaseViaPluginWithRetry / deleteNativeDatabaseFiles corrupt reopen fallback: close failure blocks unlink; retry closes & cleans sidecars.
      writeFileSync(native.databasePath, 'corrupt-during-plugin-delete');
      writeFileSync(`${native.databasePath}-wal`, 'plugin-delete-orphaned-wal');
      writeFileSync(`${native.databasePath}-shm`, 'plugin-delete-orphaned-shm');
      writeFileSync(`${native.databasePath}-journal`, 'plugin-delete-orphaned-journal');
      writeFileSync(backupPath, 'plugin-delete-orphaned-backup');
      native.overrideIsDatabaseResult = false;
      native.deletedFilesystemTargets = [];
      native.deleteDatabaseCalls = 0;
      native.failCloseAttempts = 5;

      await expect(database.resetLocalDatabase()).rejects.toThrow('Failed in database close');
      expect(native.deleteDatabaseCalls).toBe(2);
      expect(native.deletedFilesystemTargets).toEqual([]);
      expect(native.isOpen).toBe(true);
      expect(native.hasRegisteredConnection).toBe(true);
      expect(existsSync(native.databasePath)).toBe(true);
      if (platform === 'android') {
        expect(existsSync(`${native.databasePath}-wal`)).toBe(true);
        expect(existsSync(`${native.databasePath}-shm`)).toBe(true);
      }
      expect(existsSync(backupPath)).toBe(true);

      for (const suffix of ['-wal', '-shm', '-journal']) {
        if (!existsSync(`${native.databasePath}${suffix}`)) {
          writeFileSync(`${native.databasePath}${suffix}`, `plugin-delete-orphaned${suffix}`);
        }
      }
      native.overrideIsDatabaseResult = null;
      native.failCloseAttempts = 1;
      native.failCloseConnectionAttempts = 1;
      await database.resetLocalDatabase();
      expect(native.isOpen).toBe(false);
      expect(native.database).toBeNull();
      expect(native.hasRegisteredConnection).toBe(false);
      expect(readdirSync(directory)).toEqual([]);
      expect(new Set(native.deletedFilesystemTargets)).toEqual(
        new Set([
          `file://${native.databasePath}`,
          `file://${native.databasePath}-wal`,
          `file://${native.databasePath}-shm`,
          `file://${native.databasePath}-journal`,
          `file://${backupPath}`,
        ]),
      );

      // 4. Reopen after confirmed-close corruption recovery produces a healthy v8 WAL database.
      await database.saveServer(server);
      expect(await database.getServer()).toEqual(server);
      expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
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
});
