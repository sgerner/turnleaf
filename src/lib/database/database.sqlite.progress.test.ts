// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KavitaClient } from '../kavita/client';
import { mapSeriesToBooks } from '../kavita/mapper';
import { normalizeSeriesDetail, normalizeSeriesPage } from '../kavita/normalization';
import { createSqliteTestAdapter } from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';

const native = vi.hoisted(() => ({
  databasePath: '',
  database: null as DatabaseSync | null,
  isOpen: false,
  failTransactionAt: null as number | null,
  failStatementMatching: null as string | null,
  onTransactionTask: null as ((index: number) => void | Promise<void>) | null,
  onDeleteDatabase: null as (() => void | Promise<void>) | null,
  createAdapter: null as (() => unknown) | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: async () => {
      await native.onDeleteDatabase?.();
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      rmSync(native.databasePath, { force: true });
      rmSync(`${native.databasePath}-wal`, { force: true });
      rmSync(`${native.databasePath}-shm`, { force: true });
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: true };
    }

    async isConnection(): Promise<{ result: boolean }> {
      return { result: native.isOpen };
    }

    async retrieveConnection(): Promise<unknown> {
      return native.createAdapter?.();
    }

    async createConnection(): Promise<unknown> {
      return native.createAdapter?.();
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
    native.databasePath = join(directory, 'turnleaf.sqlite');
    native.database = null;
    native.isOpen = false;
    native.failTransactionAt = null;
    native.failStatementMatching = null;
    native.onTransactionTask = null;
    native.onDeleteDatabase = null;
  });

  afterEach(() => {
    if (native.database) native.database.close();
    native.database = null;
    native.isOpen = false;
    native.failTransactionAt = null;
    native.failStatementMatching = null;
    native.onTransactionTask = null;
    native.onDeleteDatabase = null;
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

  it('persists server_page_num and server_xpath on sync and preserves baseline across local saves', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    const { chooseOpenProgress } = await import('../sync/conflict');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(
      book,
      'epubcfi(/6/4!/4/2/1:0)',
      '//body/DocFragment[2]/body/p[1]',
      0.25,
    );

    const saveProgress = vi.fn().mockResolvedValue(undefined);
    await flushProgress({ saveProgress } as never, server.id);

    const rawRow = native.database
      ?.prepare(
        'SELECT server_page_num, server_xpath, pending_sync FROM reading_state WHERE book_id=?',
      )
      .get(book.id);
    expect(rawRow).toEqual({
      server_page_num: 25,
      server_xpath: '//body/DocFragment[2]/body/p[1]',
      pending_sync: 0,
    });

    const synced = await database.getReadingState(book.id);
    expect(synced).toMatchObject({
      xpath: '//body/DocFragment[2]/body/p[1]',
      serverPageNum: 25,
      serverXPath: '//body/DocFragment[2]/body/p[1]',
      pendingSync: false,
    });

    await database.saveLocalProgress(
      book,
      'epubcfi(/6/6!/4/2/1:0)',
      '//body/DocFragment[3]/body/p[4]',
      0.5,
    );
    const advanced = await database.getReadingState(book.id);
    expect(advanced).toMatchObject({
      cfi: 'epubcfi(/6/6!/4/2/1:0)',
      xpath: '//body/DocFragment[3]/body/p[4]',
      serverPageNum: 25,
      serverXPath: '//body/DocFragment[2]/body/p[1]',
      pendingSync: true,
    });

    expect(
      chooseOpenProgress(
        advanced,
        { pageNum: 25, bookScrollId: '//body/DocFragment[2]/body/p[1]' },
        book.pages,
        false,
      ),
    ).toBe('local');
    expect(
      chooseOpenProgress(
        advanced,
        { pageNum: 60, bookScrollId: '//body/DocFragment[6]/body/p[2]' },
        book.pages,
        false,
      ),
    ).toBe('conflict');
  });

  it('reconciles same-chapter pageNum changes on SQLite for both synced backward moves and pending edits', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    const { chooseOpenProgress } = await import('../sync/conflict');
    const chapterXPath = '//body/DocFragment[2]/body/p[1]';
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);

    await database.saveLocalProgress(book, 'epubcfi(/6/4!/4/2/1:0)', chapterXPath, 0.4);
    await flushProgress({ saveProgress: vi.fn().mockResolvedValue(undefined) } as never, server.id);

    const synced = await database.getReadingState(book.id);
    expect(synced).toMatchObject({
      xpath: chapterXPath,
      serverPageNum: 40,
      serverXPath: chapterXPath,
      pendingSync: false,
    });
    expect(
      chooseOpenProgress(synced, { pageNum: 15, bookScrollId: chapterXPath }, book.pages, false),
    ).toBe('remote');
    expect(
      chooseOpenProgress(synced, { pageNum: 55, bookScrollId: chapterXPath }, book.pages, false),
    ).toBe('remote');

    await database.saveLocalProgress(book, 'epubcfi(/6/4!/4/2/8:0)', chapterXPath, 0.45);
    const pending = await database.getReadingState(book.id);
    expect(
      chooseOpenProgress(pending, { pageNum: 55, bookScrollId: chapterXPath }, book.pages, false),
    ).toBe('conflict');
    expect(
      chooseOpenProgress(pending, { pageNum: 15, bookScrollId: chapterXPath }, book.pages, true),
    ).toBe('conflict');
  });

  it('records acknowledged server baseline when an older upload succeeds after a newer local save, avoiding false conflict if follow-up upload fails', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    const { chooseOpenProgress } = await import('../sync/conflict');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);

    await database.saveLocalProgress(
      book,
      'epubcfi(/6/4!/4/2/1:0)',
      '//body/DocFragment[1]/body/p[1]',
      0.1,
    );

    let releaseFirstUpload!: () => void;
    const firstUploadGate = new Promise<void>((resolve) => {
      releaseFirstUpload = resolve;
    });
    let notifyFirstUploadStarted!: () => void;
    const firstUploadStarted = new Promise<void>((resolve) => {
      notifyFirstUploadStarted = resolve;
    });

    const saveProgress = vi
      .fn()
      .mockImplementationOnce(async () => {
        notifyFirstUploadStarted();
        return firstUploadGate;
      })
      .mockRejectedValueOnce(new Error('offline before second upload'));

    const flush = flushProgress({ saveProgress } as never, server.id);
    await firstUploadStarted;

    await database.saveLocalProgress(
      book,
      'epubcfi(/6/6!/4/2/1:0)',
      '//body/DocFragment[2]/body/p[3]',
      0.25,
    );
    releaseFirstUpload();
    await expect(flush).rejects.toThrow('1 reading progress item failed to sync.');

    const stateAfterPartialFlush = await database.getReadingState(book.id);
    expect(stateAfterPartialFlush).toMatchObject({
      cfi: 'epubcfi(/6/6!/4/2/1:0)',
      xpath: '//body/DocFragment[2]/body/p[3]',
      serverPageNum: 10,
      serverXPath: '//body/DocFragment[1]/body/p[1]',
      pendingSync: true,
    });
    expect(
      chooseOpenProgress(
        stateAfterPartialFlush,
        { pageNum: 10, bookScrollId: '//body/DocFragment[1]/body/p[1]' },
        book.pages,
        false,
      ),
    ).toBe('local');
  });

  it('prevents a stale confirmSync from overwriting a newer server baseline adopted via acceptRemoteProgress', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-02T00:00:01.000Z'));
      const database = await importDatabase();
      await database.saveServer(server);
      await database.reconcileBooks(server.id, [book]);

      await database.saveLocalProgress(
        book,
        'epubcfi(/6/4!/4/2/1:0)',
        '//body/DocFragment[1]/body/p[1]',
        0.1,
      );
      const firstPending = (await database.getPendingSync(server.id))[0]!;

      vi.setSystemTime(new Date('2026-01-02T00:00:05.000Z'));
      const accepted = await database.acceptRemoteProgress(
        book,
        {
          libraryId: book.libraryId,
          seriesId: book.seriesId,
          volumeId: book.volumeId,
          chapterId: book.chapterId,
          pageNum: 70,
          bookScrollId: '//body/DocFragment[7]/body/p[2]',
          lastModifiedUtc: '2026-01-02T00:00:04.000Z',
        },
        firstPending.revision,
        firstPending.updatedAt,
      );
      expect(accepted).toBe(true);

      vi.setSystemTime(new Date('2026-01-02T00:00:06.000Z'));
      await database.saveLocalProgress(
        book,
        'epubcfi(/6/14!/4/2/4:0)',
        '//body/DocFragment[7]/body/p[8]',
        0.74,
      );

      await database.confirmSync(
        book.id,
        '2026-01-02T00:00:02.000Z',
        firstPending.revision,
        firstPending.updatedAt,
        { pageNum: 10, bookScrollId: '//body/DocFragment[1]/body/p[1]' },
      );

      expect(await database.getReadingState(book.id)).toMatchObject({
        cfi: 'epubcfi(/6/14!/4/2/4:0)',
        xpath: '//body/DocFragment[7]/body/p[8]',
        serverPageNum: 70,
        serverXPath: '//body/DocFragment[7]/body/p[2]',
        pendingSync: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes synced reading_state rows on zero-pagesRead catalog refresh while preserving pending offline rows', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    const pendingBook = { ...book, id: 'server:1:11', chapterId: 11 };
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book, pendingBook]);

    await database.saveLocalProgress(book, 'synced-cfi', '//body/DocFragment[2]/body/p[1]', 0.3);
    await flushProgress({ saveProgress: vi.fn().mockResolvedValue(undefined) } as never, server.id);
    await database.saveLocalProgress(
      pendingBook,
      'offline-cfi',
      '//body/DocFragment[4]/body/p[2]',
      0.4,
    );

    await database.reconcileBooks(server.id, [
      { ...book, pagesRead: 0, remoteProgressKnown: true },
      { ...pendingBook, pagesRead: 0, remoteProgressKnown: true },
    ]);

    expect(await database.getReadingState(book.id)).toBeNull();
    expect(
      (await database.getBooks(server.id)).find((item) => item.id === book.id)?.pagesRead,
    ).toBe(0);
    expect(await database.getReadingState(pendingBook.id)).toMatchObject({
      cfi: 'offline-cfi',
      pendingSync: true,
    });
    expect(await database.getPendingSync(server.id)).toMatchObject([{ bookId: pendingBook.id }]);
  });

  it('stores percentage 1 when adopting remote completion and returns local on subsequent reopen', async () => {
    const database = await importDatabase();
    const { chooseOpenProgress } = await import('../sync/conflict');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);

    const completedRemote = {
      libraryId: book.libraryId,
      seriesId: book.seriesId,
      volumeId: book.volumeId,
      chapterId: book.chapterId,
      pageNum: book.pages,
      bookScrollId: '//body/DocFragment[10]/body/p[8]',
      lastModifiedUtc: '2026-01-03T00:00:00.000Z',
    };

    expect(await database.saveRemoteProgress(book, completedRemote, null)).toBe(true);
    const saved = await database.getReadingState(book.id);
    expect(saved).toMatchObject({
      percentage: 1,
      serverPageNum: book.pages,
      serverXPath: completedRemote.bookScrollId,
      pendingSync: false,
    });
    expect(chooseOpenProgress(saved, completedRemote, book.pages, true)).toBe('local');
    expect(chooseOpenProgress(saved, completedRemote, book.pages, false)).toBe('local');

    await database.saveLocalProgress(book, 'partial-cfi', '//body/DocFragment[3]/body/p[1]', 0.3);
    const pending = await database.getReadingState(book.id);
    expect(
      await database.acceptRemoteProgress(
        book,
        completedRemote,
        pending!.syncRevision!,
        pending!.localUpdatedAt,
      ),
    ).toBe(true);
    const accepted = await database.getReadingState(book.id);
    expect(accepted).toMatchObject({
      percentage: 1,
      serverPageNum: book.pages,
      serverXPath: completedRemote.bookScrollId,
      pendingSync: false,
    });
    expect(chooseOpenProgress(accepted, completedRemote, book.pages, true)).toBe('local');
  });

  it('keeps legacy synced baselines unknown across open and catalog progress advances, detects same-XPath page moves, and bootstraps verified baselines without changing user_version', async () => {
    const updatedAt = '2026-01-01T00:00:00.000Z';
    const chapterXPath = '//body/DocFragment[2]/body/section[1]';
    native.database = new DatabaseSync(native.databasePath);
    native.database.exec(`
      CREATE TABLE books (
        id TEXT PRIMARY KEY NOT NULL,
        server_id TEXT NOT NULL,
        library_id INTEGER NOT NULL DEFAULT 1,
        series_id INTEGER NOT NULL DEFAULT 1,
        volume_id INTEGER NOT NULL DEFAULT 10,
        chapter_id INTEGER NOT NULL DEFAULT 10,
        title TEXT NOT NULL DEFAULT 'Book',
        author TEXT,
        series TEXT,
        description_html TEXT,
        cover_path TEXT,
        format TEXT NOT NULL DEFAULT 'epub',
        metadata_refreshed_at TEXT NOT NULL DEFAULT '${updatedAt}',
        download_path TEXT,
        download_status TEXT NOT NULL DEFAULT 'none',
        file_size INTEGER,
        pages INTEGER NOT NULL DEFAULT 100,
        pages_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '${updatedAt}',
        last_read_at TEXT,
        remote_available INTEGER NOT NULL DEFAULT 1,
        remote_file_size INTEGER,
        downloaded_bytes INTEGER,
        downloaded_pages INTEGER,
        chapter_key TEXT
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
        pending_sync INTEGER NOT NULL DEFAULT 0,
        sync_revision INTEGER NOT NULL DEFAULT 0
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
      CREATE TABLE preferences (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO books(id,server_id,chapter_id,pages,pages_read,last_read_at)
        VALUES ('server:1:10','server',10,100,20,'${updatedAt}'),
               ('server:1:11','server',11,100,60,'${updatedAt}'),
               ('server:1:12','server',12,100,20,'${updatedAt}');
      INSERT INTO reading_state(
        book_id,cfi,kavita_xpath,percentage,local_updated_at,synced_local_updated_at,server_updated_at,pending_sync,sync_revision
      ) VALUES
        ('server:1:10','stale-page-20-cfi','${chapterXPath}',0.2,'${updatedAt}','${updatedAt}','${updatedAt}',0,2),
        ('server:1:11','pending-cfi','//body/DocFragment[6]/body/p[1]',0.6,'${updatedAt}',NULL,NULL,1,1),
        ('server:1:12','matching-page-20-cfi','${chapterXPath}',0.2,'${updatedAt}','${updatedAt}','${updatedAt}',0,2);
      INSERT INTO sync_queue(book_id,payload_json,created_at,updated_at,revision)
        VALUES ('server:1:11','{"pageNum":60}','${updatedAt}','${updatedAt}',1);
      PRAGMA user_version = 8;
    `);

    const database = await importDatabase();
    const { chooseOpenProgress } = await import('../sync/conflict');
    expect(native.database?.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });

    // Unknown baselines remain null on open (never fabricated from books.pages_read).
    expect(await database.getReadingState('server:1:10')).toMatchObject({
      cfi: 'stale-page-20-cfi',
      xpath: chapterXPath,
      percentage: 0.2,
      serverPageNum: null,
      serverXPath: null,
      pendingSync: false,
    });
    expect(await database.getReadingState('server:1:11')).toMatchObject({
      cfi: 'pending-cfi',
      serverPageNum: null,
      serverXPath: null,
      pendingSync: true,
    });

    // Catalog refresh advances pages_read to 40 before the book is opened; baseline must stay unknown.
    const movedBook = { ...book, id: 'server:1:10', chapterId: 10, pages: 100, pagesRead: 40 };
    const matchingBook = { ...book, id: 'server:1:12', chapterId: 12, pages: 100, pagesRead: 20 };
    await database.reconcileBooks('server', [
      movedBook,
      { ...book, id: 'server:1:11', chapterId: 11, pages: 100, pagesRead: 60 },
      matchingBook,
    ]);

    const reopened = await reopenDatabase(database);
    const legacyMoved = await reopened.getReadingState('server:1:10');
    expect(legacyMoved).toMatchObject({
      cfi: 'stale-page-20-cfi',
      serverPageNum: null,
      serverXPath: null,
      pendingSync: false,
    });

    // Opening against remote page 40 at the same XPath detects the page move and clears the stale CFI.
    const remoteAt40 = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 40,
      bookScrollId: chapterXPath,
      lastModifiedUtc: '2026-01-02T00:00:00.000Z',
    };
    expect(chooseOpenProgress(legacyMoved, remoteAt40, 100, true)).toBe('remote');
    expect(await reopened.saveRemoteProgress(movedBook, remoteAt40, legacyMoved)).toBe(true);
    const adopted40 = await reopened.getReadingState('server:1:10');
    expect(adopted40).toMatchObject({
      cfi: '',
      xpath: chapterXPath,
      percentage: 0.4,
      serverPageNum: 40,
      serverXPath: chapterXPath,
      pendingSync: false,
    });

    // Matching legacy synced row keeps its CFI and bootstraps a verified baseline, enabling forward/backward same-XPath detection.
    const legacyMatching = await reopened.getReadingState('server:1:12');
    const remoteAt20 = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 12,
      pageNum: 20,
      bookScrollId: chapterXPath,
      lastModifiedUtc: updatedAt,
    };
    expect(chooseOpenProgress(legacyMatching, remoteAt20, 100, true)).toBe('local');
    expect(await reopened.bootstrapReadingBaseline(matchingBook, remoteAt20, legacyMatching!)).toBe(
      true,
    );
    const bootstrapped = await reopened.getReadingState('server:1:12');
    expect(bootstrapped).toMatchObject({
      cfi: 'matching-page-20-cfi',
      xpath: chapterXPath,
      percentage: 0.2,
      serverPageNum: 20,
      serverXPath: chapterXPath,
      pendingSync: false,
    });
    expect(
      chooseOpenProgress(bootstrapped, { pageNum: 55, bookScrollId: chapterXPath }, 100, true),
    ).toBe('remote');
    expect(
      chooseOpenProgress(bootstrapped, { pageNum: 8, bookScrollId: chapterXPath }, 100, true),
    ).toBe('remote');
  });

  it('interleaves progress and baseline writes with removeServer and resetLocalDatabase so no stale row survives and nothing post-reset is lost', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    const staleBook = { ...book, id: 'server:1:10', chapterId: 10, title: 'Stale book' };
    const rebornBook = { ...book, id: 'server:1:11', chapterId: 11, title: 'Reborn book' };
    const freshBook = { ...book, id: 'server:1:12', chapterId: 12, title: 'Fresh book' };

    await database.saveServer(server);
    await database.reconcileBooks(server.id, [staleBook, rebornBook]);
    await database.saveLocalProgress(staleBook, 'stale-cfi-0', '//body/p[1]', 0.15);

    // Interleave removeServer (server clear) with local, completion, and remote progress writes.
    await Promise.all([
      database.removeServer(server.id),
      database.saveLocalProgress(staleBook, 'orphan-cfi', '//body/p[2]', 0.25),
      database.markBookCompleted(staleBook),
      database.saveRemoteProgress(
        staleBook,
        {
          libraryId: 1,
          seriesId: 1,
          volumeId: 10,
          chapterId: 10,
          pageNum: 30,
          bookScrollId: '//body/p[3]',
        },
        null,
      ),
    ]);

    expect(await database.getServer()).toBeNull();
    expect(await database.getBooks(server.id)).toEqual([]);
    expect(await database.getReadingState(staleBook.id)).toBeNull();
    expect(await database.getPendingSync(server.id)).toEqual([]);

    // Seed pre-reset state and hold an in-flight progress upload across resetLocalDatabase().
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [staleBook, rebornBook]);
    await database.saveLocalProgress(rebornBook, 'pre-reset-cfi', '//body/p[1]', 0.1);
    const preResetPending = (await database.getPendingSync(server.id))[0]!;

    let notifyStaleUploadStarted!: () => void;
    const staleUploadStarted = new Promise<void>((resolve) => {
      notifyStaleUploadStarted = resolve;
    });
    let releaseStaleUpload!: () => void;
    const staleUploadGate = new Promise<void>((resolve) => {
      releaseStaleUpload = resolve;
    });
    const staleUpload = flushProgress(
      {
        saveProgress: vi.fn(async () => {
          notifyStaleUploadStarted();
          return staleUploadGate;
        }),
      } as never,
      server.id,
    );
    await staleUploadStarted;

    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let notifyDeleting!: () => void;
    const deletingStarted = new Promise<void>((resolve) => {
      notifyDeleting = resolve;
    });
    native.onDeleteDatabase = async () => {
      native.onDeleteDatabase = null;
      notifyDeleting();
      await deleteGate;
    };

    // Start pre-reset writes, trigger resetLocalDatabase(), and queue post-reset writes while deleteDatabase is in flight.
    const preResetLocal = database.saveLocalProgress(
      staleBook,
      'stale-cfi-pre-reset',
      '//body/p[9]',
      0.9,
    );
    const preResetComplete = database.markBookCompleted(staleBook);
    const resetTask = database.resetLocalDatabase();
    await deletingStarted;

    await new Promise((resolve) => setTimeout(resolve, 5));
    const postResetServer = database.saveServer(server);
    const postResetCatalog = database.reconcileBooks(server.id, [rebornBook, freshBook]);
    const postResetReborn1 = database.saveLocalProgress(
      rebornBook,
      'reborn-cfi-1',
      '//body/DocFragment[2]/body/p[2]',
      0.3,
    );
    const postResetReborn2 = database.saveLocalProgress(
      rebornBook,
      'reborn-cfi-2',
      '//body/DocFragment[2]/body/p[6]',
      0.45,
    );
    const postResetFresh = database.saveLocalProgress(
      freshBook,
      'fresh-cfi-1',
      '//body/DocFragment[4]/body/p[1]',
      0.6,
    );

    releaseDelete();
    await Promise.all([
      preResetLocal,
      preResetComplete,
      resetTask,
      postResetServer,
      postResetCatalog,
      postResetReborn1,
      postResetReborn2,
      postResetFresh,
    ]);

    // Release the pre-reset upload and also verify direct stale confirmSync cannot poison post-reset revision 2.
    releaseStaleUpload();
    await staleUpload;
    await database.confirmSync(
      rebornBook.id,
      '2026-01-02T00:00:10.000Z',
      preResetPending.revision,
      preResetPending.updatedAt,
      { pageNum: 10, bookScrollId: '//body/p[1]' },
    );

    expect(await database.getReadingState(staleBook.id)).toBeNull();
    expect((await database.getBooks(server.id)).map((item) => item.id).sort()).toEqual([
      rebornBook.id,
      freshBook.id,
    ]);
    expect(await database.getReadingState(rebornBook.id)).toMatchObject({
      cfi: 'reborn-cfi-2',
      xpath: '//body/DocFragment[2]/body/p[6]',
      percentage: 0.45,
      serverPageNum: null,
      serverXPath: null,
      pendingSync: true,
      syncRevision: 2,
    });
    expect(await database.getReadingState(freshBook.id)).toMatchObject({
      cfi: 'fresh-cfi-1',
      xpath: '//body/DocFragment[4]/body/p[1]',
      percentage: 0.6,
      serverPageNum: null,
      serverXPath: null,
      pendingSync: true,
      syncRevision: 1,
    });
    expect(
      native.database?.prepare('SELECT book_id FROM reading_state ORDER BY book_id').all(),
    ).toEqual([{ book_id: rebornBook.id }, { book_id: freshBook.id }]);
    expect(
      native.database?.prepare('SELECT book_id FROM sync_queue ORDER BY book_id').all(),
    ).toEqual([{ book_id: rebornBook.id }, { book_id: freshBook.id }]);

    // Flushing post-reset queue persists exact post-reset baselines without losing anything.
    await flushProgress({ saveProgress: vi.fn().mockResolvedValue(undefined) } as never, server.id);
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getReadingState(rebornBook.id)).toMatchObject({
      cfi: 'reborn-cfi-2',
      serverPageNum: 45,
      serverXPath: '//body/DocFragment[2]/body/p[6]',
      pendingSync: false,
    });
    expect(await database.getReadingState(freshBook.id)).toMatchObject({
      cfi: 'fresh-cfi-1',
      serverPageNum: 60,
      serverXPath: '//body/DocFragment[4]/body/p[1]',
      pendingSync: false,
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

  it('resets server_page_num to 0 when a synced book is remapped onto an unread replacement chapter ID', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    const { chooseOpenProgress } = await import('../sync/conflict');
    await database.saveServer(server);
    const initial = {
      ...book,
      id: 'server:42:100',
      seriesId: 42,
      chapterId: 100,
      title: 'Earthsea',
      chapterKey: 'isbn:9780547773742',
    };
    await database.reconcileBooks(server.id, [initial]);
    await database.saveLocalProgress(
      initial,
      'epubcfi(/6/6!/4/2)',
      '//body/DocFragment[3]/body/p[4]',
      0.35,
    );
    await flushProgress({ saveProgress: vi.fn().mockResolvedValue(undefined) } as never, server.id);

    const remapped = await database.reconcileBooks(server.id, [
      { ...initial, id: 'server:42:101', chapterId: 101, pagesRead: 0, lastReadAt: null },
    ]);
    expect(remapped).toEqual(new Map([['server:42:100', 'server:42:101']]));

    const reopened = await reopenDatabase(database);
    const migrated = await reopened.getReadingState('server:42:101');
    expect(migrated).toMatchObject({
      cfi: 'epubcfi(/6/6!/4/2)',
      serverPageNum: 0,
      serverXPath: null,
      pendingSync: false,
    });
    expect(chooseOpenProgress(migrated, { pageNum: 0, bookScrollId: null }, 100, true)).toBe(
      'local',
    );
  });

  it('reconciles late old upload A after SQLite reset/reconnect so the server remains at acknowledged upload B', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(book, 'cfi-a', '//body/DocFragment[1]/body/p[2]', 0.1);

    const serverProgress = new Map<number, { pageNum: number; bookScrollId: string | null }>();
    let notifyAHeld!: () => void;
    const aHeld = new Promise<void>((resolve) => {
      notifyAHeld = resolve;
    });
    let releaseACommit!: () => void;
    const aCommitGate = new Promise<void>((resolve) => {
      releaseACommit = resolve;
    });

    const clientA = {
      baseUrl: server.baseUrl,
      saveProgress: vi.fn(
        async (progress: { chapterId: number; pageNum: number; bookScrollId?: string | null }) => {
          notifyAHeld();
          await aCommitGate;
          serverProgress.set(progress.chapterId, {
            pageNum: progress.pageNum,
            bookScrollId: progress.bookScrollId ?? null,
          });
        },
      ),
    } as unknown as KavitaClient;

    const flushA = flushProgress(clientA, server.id);
    await aHeld;
    expect(serverProgress.has(book.chapterId)).toBe(false);

    await database.resetLocalDatabase();
    await database.saveServer(server);
    await database.reconcileBooks(server.id, [book]);
    await database.saveLocalProgress(book, 'cfi-b', '//body/DocFragment[4]/body/p[8]', 0.45);

    const clientB = {
      baseUrl: server.baseUrl,
      saveProgress: vi.fn(
        async (progress: { chapterId: number; pageNum: number; bookScrollId?: string | null }) => {
          serverProgress.set(progress.chapterId, {
            pageNum: progress.pageNum,
            bookScrollId: progress.bookScrollId ?? null,
          });
        },
      ),
    } as unknown as KavitaClient;

    await flushProgress(clientB, server.id);
    expect(serverProgress.get(book.chapterId)).toEqual({
      pageNum: 45,
      bookScrollId: '//body/DocFragment[4]/body/p[8]',
    });

    releaseACommit();
    await flushA;

    expect(serverProgress.get(book.chapterId)).toEqual({
      pageNum: 45,
      bookScrollId: '//body/DocFragment[4]/body/p[8]',
    });
    expect(await database.getPendingSync(server.id)).toEqual([]);
    expect(await database.getReadingState(book.id)).toMatchObject({
      cfi: 'cfi-b',
      pendingSync: false,
      serverPageNum: 45,
      serverXPath: '//body/DocFragment[4]/body/p[8]',
    });
  });

  it('preserves SQLite reading_state when catalog pages_read is 0 with a nonempty XPath across normal and remapped refreshes while clearing genuine unread resets', async () => {
    const database = await importDatabase();
    const { flushProgress } = await import('../sync/sync');
    await database.saveServer(server);

    const pageZeroBook = {
      ...book,
      id: 'server:1:20',
      chapterId: 20,
      pages: 100,
      pagesRead: 0,
      lastReadAt: '2026-01-01T00:00:00.000Z',
    };
    const remappedPageZeroBook = {
      ...book,
      id: 'server:2:30',
      seriesId: 2,
      chapterId: 30,
      title: 'Page Zero Remapped',
      chapterKey: 'isbn:9780000000030',
      pages: 100,
      pagesRead: 0,
      lastReadAt: '2026-01-01T00:00:00.000Z',
    };
    const resetFromMidBook = {
      ...book,
      id: 'server:3:40',
      seriesId: 3,
      chapterId: 40,
      pages: 100,
      pagesRead: 35,
      lastReadAt: '2026-01-01T00:00:00.000Z',
    };

    await database.reconcileBooks(server.id, [
      pageZeroBook,
      remappedPageZeroBook,
      resetFromMidBook,
    ]);
    await database.saveLocalProgress(
      pageZeroBook,
      'epubcfi(/6/2!/4/2/6:0)',
      '//body/DocFragment[1]/body/p[3]',
      0.003,
    );
    await database.saveLocalProgress(
      remappedPageZeroBook,
      'epubcfi(/6/2!/4/2/8:0)',
      '//body/DocFragment[1]/body/p[4]',
      0.004,
    );
    await database.saveLocalProgress(
      resetFromMidBook,
      'epubcfi(/6/6!/4/2/2:0)',
      '//body/DocFragment[3]/body/p[2]',
      0.35,
    );
    await flushProgress({ saveProgress: vi.fn().mockResolvedValue(undefined) } as never, server.id);

    // Refresh catalog with pagesRead = 0 for all three (including a chapterId remap with lastReadAt set).
    const remapped = await database.reconcileBooks(server.id, [
      { ...pageZeroBook, pagesRead: 0, lastReadAt: '2026-01-02T00:00:00.000Z' },
      {
        ...remappedPageZeroBook,
        id: 'server:2:31',
        chapterId: 31,
        pagesRead: 0,
        lastReadAt: '2026-01-02T00:00:00.000Z',
      },
      { ...resetFromMidBook, pagesRead: 0, lastReadAt: null },
    ]);
    expect(remapped).toEqual(new Map([['server:2:30', 'server:2:31']]));

    expect(await database.getReadingState(pageZeroBook.id)).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/2/6:0)',
      xpath: '//body/DocFragment[1]/body/p[3]',
      serverPageNum: 0,
      serverXPath: '//body/DocFragment[1]/body/p[3]',
      pendingSync: false,
    });
    expect(await database.getReadingState('server:2:31')).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/2/8:0)',
      xpath: '//body/DocFragment[1]/body/p[4]',
      serverPageNum: 0,
      serverXPath: '//body/DocFragment[1]/body/p[4]',
      pendingSync: false,
    });
    // Mid-book row whose server_page_num was 35 is cleared when Kavita reports pagesRead = 0.
    expect(await database.getReadingState(resetFromMidBook.id)).toBeNull();
  });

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
