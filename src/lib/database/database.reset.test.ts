// @vitest-environment node

import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDiagnostics, recordDiagnostic } from '../diagnostics/log';
import { parseReadingNotesBackup, serializeReadingNotesBackup } from '../reader/notes-backup';
import { BOOT_THEME_STORAGE_KEY, clearBootThemeCache } from '../themes/themes';

const mocks = vi.hoisted(() => {
  const events: string[] = [];
  let platform: 'android' | 'ios' = 'android';
  const dataFiles = new Map<string, string>([
    ['books/primary-1-10.epub', 'PK\x03\x04epub-bytes'],
    ['turnleafSQLite.db', 'corrupt-sqlite-header'],
    ['turnleafSQLite.db-wal', 'corrupt-wal'],
  ]);
  let openShouldFail = true;

  function defaultPragmaRows(sql: string): Record<string, unknown>[] {
    const normalized = sql.trim().toLowerCase();
    if (normalized.startsWith('pragma journal_mode = wal')) {
      return [{ journal_mode: 'wal' }];
    }
    if (normalized.startsWith('pragma journal_mode = delete')) {
      return [{ journal_mode: 'delete' }];
    }
    if (normalized.startsWith('pragma wal_checkpoint')) {
      return [{ busy: 0, log: 0, checkpointed: 0 }];
    }
    if (normalized.startsWith('pragma busy_timeout')) {
      return [{ timeout: 5000 }];
    }
    return [];
  }

  const db = {
    close: vi.fn(async () => {
      events.push('db.close');
    }),
    execute: vi.fn(async (_sql = '', _transaction = true) => ({ changes: { changes: 0 } })),
    executeSet: vi.fn(async (_tasks: capSQLiteSet[] = [], _transaction = true) => ({
      changes: { changes: 0 },
    })),
    getVersion: vi.fn(async () => ({ version: 13 })),
    open: vi.fn(async () => {
      events.push('db.open');
      if (openShouldFail) {
        throw new Error('SQLiteDiskIOException: file is not a database (code 26)');
      }
    }),
    query: vi.fn(async (sql = '', _values?: unknown[]) => ({
      values: defaultPragmaRows(sql),
    })),
    run: vi.fn(async (_sql = '', _values?: unknown[]) => ({ changes: { changes: 1 } })),
  };

  const sqlite = {
    checkConnectionsConsistency: vi.fn(async () => ({ result: true })),
    createConnection: vi.fn(async () => db),
    isConnection: vi.fn(async () => ({ result: false })),
    retrieveConnection: vi.fn(async () => db),
  };

  const closeConnection = vi.fn(async () => {
    events.push('CapacitorSQLite.closeConnection');
  });

  const isDBOpen = vi.fn(async (): Promise<{ result?: boolean }> => ({ result: false }));

  const legacyDeleteDatabase = vi.fn(async () => {
    events.push('CapacitorSQLite.deleteDatabase');
    throw new Error('Legacy deleteDatabase attempted open() on corrupt file');
  });

  const markResetPending = vi.fn(async () => {
    dataFiles.set('turnleafSQLite.reset-pending', 'pending');
  });

  const getResetStatus = vi.fn(async () => ({
    pending: dataFiles.has('turnleafSQLite.reset-pending'),
  }));

  const nativeUnlinkDatabase = vi.fn(async ({ database }: { database?: string }) => {
    events.push(`SqliteReset.deleteDatabase:${database ?? 'turnleaf'}`);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      dataFiles.delete(`${database ?? 'turnleaf'}SQLite.db${suffix}`);
    }
    dataFiles.delete('turnleafSQLite.reset-pending');
    return { deletedCount: 2 };
  });

  return {
    closeConnection,
    dataFiles,
    db,
    events,
    getPlatform: () => platform,
    getResetStatus,
    isDBOpen,
    legacyDeleteDatabase,
    markResetPending,
    nativeUnlinkDatabase,
    reset() {
      events.length = 0;
      platform = 'android';
      dataFiles.clear();
      dataFiles.set('books/primary-1-10.epub', 'PK\x03\x04epub-bytes');
      dataFiles.set('turnleafSQLite.db', 'corrupt-sqlite-header');
      dataFiles.set('turnleafSQLite.db-wal', 'corrupt-wal');
      openShouldFail = true;
      vi.clearAllMocks();
      db.close.mockImplementation(async () => {
        events.push('db.close');
      });
      db.execute.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.executeSet.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.getVersion.mockImplementation(async () => ({ version: 13 }));
      db.open.mockImplementation(async () => {
        events.push('db.open');
        if (openShouldFail) {
          throw new Error('SQLiteDiskIOException: file is not a database (code 26)');
        }
      });
      db.query.mockImplementation(async (sql = '') => ({ values: defaultPragmaRows(sql) }));
      db.run.mockImplementation(async () => ({ changes: { changes: 1 } }));
      closeConnection.mockImplementation(async () => {
        events.push('CapacitorSQLite.closeConnection');
      });
      isDBOpen.mockImplementation(async () => ({ result: false }));
      markResetPending.mockImplementation(async () => {
        dataFiles.set('turnleafSQLite.reset-pending', 'pending');
      });
      getResetStatus.mockImplementation(async () => ({
        pending: dataFiles.has('turnleafSQLite.reset-pending'),
      }));
      nativeUnlinkDatabase.mockImplementation(async ({ database }: { database?: string }) => {
        events.push(`SqliteReset.deleteDatabase:${database ?? 'turnleaf'}`);
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          dataFiles.delete(`${database ?? 'turnleaf'}SQLite.db${suffix}`);
        }
        dataFiles.delete('turnleafSQLite.reset-pending');
        return { deletedCount: 2 };
      });
    },
    setOpenShouldFail(next: boolean) {
      openShouldFail = next;
    },
    setPlatform(next: 'android' | 'ios') {
      platform = next;
    },
    sqlite,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mocks.getPlatform(),
    isNativePlatform: () => true,
  },
  registerPlugin: () => ({
    deleteDatabase: mocks.nativeUnlinkDatabase,
    getResetStatus: mocks.getResetStatus,
    markResetPending: mocks.markResetPending,
  }),
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    closeConnection: mocks.closeConnection,
    deleteDatabase: mocks.legacyDeleteDatabase,
    isDBOpen: mocks.isDBOpen,
  },
  SQLiteConnection: class {
    constructor() {
      return mocks.sqlite;
    }
  },
}));

beforeEach(() => {
  mocks.reset();
});

describe('native SQLite reset without opening corrupt database files', () => {
  it('deletes corrupt SQLite files via SqliteReset without calling open() and preserves downloaded EPUBs', async () => {
    const { openDatabase, resetLocalDatabase } = await import('./database');

    await expect(openDatabase()).rejects.toThrow('file is not a database');
    mocks.events.length = 0;
    mocks.db.open.mockClear();

    await resetLocalDatabase();

    expect(mocks.db.open).not.toHaveBeenCalled();
    expect(mocks.legacyDeleteDatabase).not.toHaveBeenCalled();
    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledExactlyOnceWith({ database: 'turnleaf' });
    expect(mocks.events).toEqual([
      'CapacitorSQLite.closeConnection',
      'SqliteReset.deleteDatabase:turnleaf',
    ]);
    expect(mocks.dataFiles.has('turnleafSQLite.db')).toBe(false);
    expect(mocks.dataFiles.has('turnleafSQLite.db-wal')).toBe(false);
    expect(mocks.dataFiles.get('books/primary-1-10.epub')).toBe('PK\x03\x04epub-bytes');

    mocks.setOpenShouldFail(false);
    await expect(openDatabase()).resolves.toBe(mocks.db);
  });

  it('serializes queued writes, WAL checkpoint, journal-mode revert, close, and native file deletion', async () => {
    const { openDatabase, resetLocalDatabase, setPreference } = await import('./database');
    mocks.setOpenShouldFail(false);
    await openDatabase();
    mocks.events.length = 0;

    let releaseWrite!: () => void;
    mocks.db.run.mockImplementationOnce(async () => {
      mocks.events.push('queuedWrite:start');
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      mocks.events.push('queuedWrite:done');
      return { changes: { changes: 1 } };
    });
    mocks.db.query.mockImplementation(async (sql: string) => {
      if (sql === 'PRAGMA wal_checkpoint(TRUNCATE);' || sql === 'PRAGMA journal_mode = DELETE;') {
        mocks.events.push(`db.query:${sql}`);
      }
      return {
        values: [{ busy: 0, log: 0, checkpointed: 0, journal_mode: 'delete' }],
      };
    });

    const writePromise = setPreference('uiTheme', 'vintage');
    await vi.waitFor(() => {
      expect(mocks.events).toContain('queuedWrite:start');
    });

    const resetPromise = resetLocalDatabase();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.events).toEqual(['queuedWrite:start']);

    releaseWrite();
    await Promise.all([writePromise, resetPromise]);

    expect(mocks.events).toEqual([
      'queuedWrite:start',
      'queuedWrite:done',
      'db.query:PRAGMA wal_checkpoint(TRUNCATE);',
      'db.query:PRAGMA journal_mode = DELETE;',
      'db.close',
      'CapacitorSQLite.closeConnection',
      'SqliteReset.deleteDatabase:turnleaf',
    ]);
  });

  it('blocks concurrent openDatabase and writes until native deletion finishes', async () => {
    const { openDatabase, resetLocalDatabase, saveServer } = await import('./database');
    mocks.setOpenShouldFail(false);
    await openDatabase();
    mocks.events.length = 0;
    mocks.sqlite.createConnection.mockClear();
    mocks.sqlite.retrieveConnection.mockClear();
    mocks.db.open.mockClear();
    mocks.db.execute.mockImplementation(async () => ({ changes: { changes: 0 } }));

    let finishUnlink!: () => void;
    mocks.nativeUnlinkDatabase.mockImplementationOnce(
      async ({ database }: { database?: string }) => {
        mocks.events.push(`SqliteReset.deleteDatabase:start:${database ?? 'turnleaf'}`);
        await new Promise<void>((resolve) => {
          finishUnlink = resolve;
        });
        mocks.events.push(`SqliteReset.deleteDatabase:done:${database ?? 'turnleaf'}`);
        return { deletedCount: 1 };
      },
    );

    const resetPromise = resetLocalDatabase();
    await vi.waitFor(() => {
      expect(mocks.events).toContain('SqliteReset.deleteDatabase:start:turnleaf');
    });

    // Trigger multiple concurrent openDatabase() and saveServer() callers while native unlink is in progress.
    let concurrentOpenSettled = false;
    const concurrentOpenA = openDatabase().then((handle) => {
      concurrentOpenSettled = true;
      return handle;
    });
    const concurrentOpenB = openDatabase();
    const concurrentWrite = saveServer({
      id: 'primary',
      displayName: 'Home Kavita',
      baseUrl: 'https://books.example.com',
      credentialRef: 'turnleaf_api_key_primary',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-03-10T00:00:00.000Z',
    });

    await new Promise((resolve) => setTimeout(resolve, 15));

    // No connection creation, retrieval, or db.open() may occur before native deletion completes.
    expect(concurrentOpenSettled).toBe(false);
    expect(mocks.sqlite.createConnection).not.toHaveBeenCalled();
    expect(mocks.sqlite.retrieveConnection).not.toHaveBeenCalled();
    expect(mocks.db.open).not.toHaveBeenCalled();

    finishUnlink();
    await Promise.all([resetPromise, concurrentOpenA, concurrentOpenB, concurrentWrite]);

    expect(concurrentOpenSettled).toBe(true);
    expect(mocks.events).toEqual([
      'db.close',
      'CapacitorSQLite.closeConnection',
      'SqliteReset.deleteDatabase:start:turnleaf',
      'SqliteReset.deleteDatabase:done:turnleaf',
      'db.open',
    ]);
  });

  describe('real SQLite interleaving of writes with clear() and resetLocalDatabase()', () => {
    let tempDir = '';
    let sqlitePath = '';
    let activeSqlite: DatabaseSync | null = null;
    let sqliteRegistered = false;
    const storageMap = new Map<string, string>();
    const fakeLocalStorage = {
      clear: () => storageMap.clear(),
      getItem: (key: string) => storageMap.get(key) ?? null,
      key: (index: number) => [...storageMap.keys()][index] ?? null,
      get length() {
        return storageMap.size;
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
      setItem: (key: string, value: string) => {
        storageMap.set(key, value);
      },
    };

    function createSqliteFileAdapter() {
      const handle = {
        close: vi.fn(async () => {
          mocks.events.push('sqlite.close');
          activeSqlite?.close();
          activeSqlite = null;
          sqliteRegistered = false;
        }),
        execute: vi.fn(async (statement: string, transaction = true) => {
          const database = activeSqlite;
          if (!database) throw new Error('SQLite handle is closed');
          if (!transaction) {
            database.exec(statement);
            return { changes: { changes: 0 } };
          }
          database.exec('BEGIN');
          try {
            database.exec(statement);
            database.exec('COMMIT');
            return { changes: { changes: 0 } };
          } catch (error) {
            database.exec('ROLLBACK');
            throw error;
          }
        }),
        executeSet: vi.fn(async (tasks: capSQLiteSet[], transaction = true) => {
          const database = activeSqlite;
          if (!database) throw new Error('SQLite handle is closed');
          if (transaction) database.exec('BEGIN');
          try {
            for (const task of tasks) {
              if (!task.statement || !Array.isArray(task.values)) {
                throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
              }
              database.prepare(task.statement).run(...(task.values as SQLInputValue[]));
            }
            if (transaction) database.exec('COMMIT');
            return { changes: { changes: tasks.length } };
          } catch (error) {
            if (transaction) database.exec('ROLLBACK');
            throw error;
          }
        }),
        getVersion: vi.fn(async () => {
          const row = activeSqlite?.prepare('PRAGMA user_version').get() as
            { user_version?: number } | undefined;
          return { version: Number(row?.user_version ?? 0) };
        }),
        open: vi.fn(async () => {
          mocks.events.push('sqlite.open');
          if (!activeSqlite) {
            activeSqlite = new DatabaseSync(sqlitePath);
            activeSqlite.exec('PRAGMA journal_mode = WAL;');
          }
          sqliteRegistered = true;
        }),
        query: vi.fn(async (statement: string, values: unknown[] = []) => {
          const rows = activeSqlite?.prepare(statement).all(...(values as SQLInputValue[])) as
            Record<string, unknown>[] | undefined;
          return { values: rows ?? [] };
        }),
        run: vi.fn(async (statement: string, values: unknown[] = []) => {
          const result = activeSqlite?.prepare(statement).run(...(values as SQLInputValue[]));
          return { changes: { changes: Number(result?.changes ?? 0) } };
        }),
      };
      return handle;
    }

    beforeEach(() => {
      vi.resetModules();
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { localStorage: fakeLocalStorage },
      });
      fakeLocalStorage.clear();
      tempDir = mkdtempSync(join(tmpdir(), 'turnleaf-sqlite-reset-'));
      sqlitePath = join(tempDir, 'turnleafSQLite.db');
      activeSqlite = null;
      sqliteRegistered = false;

      let currentAdapter = createSqliteFileAdapter();
      mocks.sqlite.isConnection.mockImplementation(async () => ({ result: sqliteRegistered }));
      mocks.sqlite.retrieveConnection.mockImplementation(async () => currentAdapter as never);
      mocks.sqlite.createConnection.mockImplementation(async () => {
        currentAdapter = createSqliteFileAdapter();
        return currentAdapter as never;
      });
      mocks.closeConnection.mockImplementation(async () => {
        mocks.events.push('CapacitorSQLite.closeConnection');
        if (activeSqlite) {
          activeSqlite.close();
          activeSqlite = null;
        }
        sqliteRegistered = false;
      });
      mocks.markResetPending.mockImplementation(async () => {
        writeFileSync(join(tempDir, 'turnleafSQLite.reset-pending'), 'pending');
      });
      mocks.getResetStatus.mockImplementation(async () => ({
        pending: existsSync(join(tempDir, 'turnleafSQLite.reset-pending')),
      }));
      mocks.nativeUnlinkDatabase.mockImplementation(async ({ database }: { database?: string }) => {
        const target = database ?? 'turnleaf';
        mocks.events.push(`SqliteReset.deleteDatabase:${target}`);
        let deletedCount = 0;
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          const candidate = join(tempDir, `${target}SQLite.db${suffix}`);
          if (existsSync(candidate)) {
            rmSync(candidate, { force: true });
            deletedCount += 1;
          }
        }
        rmSync(join(tempDir, 'turnleafSQLite.reset-pending'), { force: true });
        return { deletedCount };
      });
    });

    afterEach(() => {
      try {
        activeSqlite?.close();
      } catch {
        // Ignore already-closed test handles.
      }
      activeSqlite = null;
      Reflect.deleteProperty(globalThis, 'window');
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('interleaves writes with clear() and resetLocalDatabase() so no stale row survives and nothing post-reset is lost', async () => {
      const {
        getBooks,
        getPendingSync,
        getPreferencesByPrefix,
        getReadingState,
        getServer,
        reconcileBooks,
        removeServer,
        resetLocalDatabase,
        restoreReadingNotesBackup,
        saveLocalProgress,
        saveServer,
        setPreferences,
      } = await import('./database');

      const staleServer = {
        id: 'stale-server',
        displayName: 'Stale Kavita',
        baseUrl: 'https://stale.example.com',
        credentialRef: 'turnleaf_api_key_stale',
        kavitaVersion: '0.8.3',
        lastConnectedAt: '2026-03-01T00:00:00.000Z',
      };
      const staleBook = {
        id: 'stale-server:1:99',
        serverId: staleServer.id,
        libraryId: 1,
        seriesId: 1,
        volumeId: 99,
        chapterId: 99,
        title: 'Stale Book',
        author: 'Stale Author',
        series: null,
        descriptionHtml: null,
        format: 'epub',
        pages: 200,
        pagesRead: 0,
        createdAt: '2026-03-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      };

      const freshServer = {
        id: 'fresh-server',
        displayName: 'Fresh Kavita',
        baseUrl: 'https://fresh.example.com',
        credentialRef: 'turnleaf_api_key_fresh',
        kavitaVersion: '0.8.4',
        lastConnectedAt: '2026-03-15T00:00:00.000Z',
      };
      const freshBook = {
        ...staleBook,
        id: 'fresh-server:2:10',
        serverId: freshServer.id,
        libraryId: 2,
        seriesId: 2,
        volumeId: 10,
        chapterId: 10,
        title: 'Fresh Book',
        author: 'Fresh Author',
        pages: 120,
      };

      await saveServer(staleServer);
      await reconcileBooks(staleServer.id, [staleBook]);
      await saveLocalProgress(staleBook, 'epubcfi(/6/2!/4/2:0)', '/stale/start', 0.25);
      await setPreferences(
        new Map([
          ['uiTheme', 'vintage'],
          [
            `readerBookmarks:${staleBook.id}`,
            JSON.stringify([
              {
                id: 'stale-bm',
                cfi: 'epubcfi(/6/2!/4/2:0)',
                href: 'ch1.xhtml',
                percentage: 0.25,
                label: 'Stale bookmark',
                savedAt: '2026-03-01T00:00:00.000Z',
              },
            ]),
          ],
        ]),
      );
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/database',
        detail: 'pre-reset-event',
      });
      expect(window.localStorage.getItem(BOOT_THEME_STORAGE_KEY)).toContain('vintage');

      const staleBackup = parseReadingNotesBackup(
        serializeReadingNotesBackup([
          {
            bookId: 'stale-server:1:100',
            title: 'Stale Backup Book',
            author: null,
            series: null,
            bookmarks: [
              {
                id: 'stale-backup-bm',
                cfi: 'epubcfi(/6/4!/4/2:0)',
                href: 'ch2.xhtml',
                percentage: 0.5,
                label: 'Stale restored bookmark',
                savedAt: '2026-03-02T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ]),
      );
      const freshBackup = parseReadingNotesBackup(
        serializeReadingNotesBackup([
          {
            bookId: 'fresh-server:2:20',
            title: 'Fresh Restored Book',
            author: 'Fresh Author',
            series: 'Fresh Series',
            bookmarks: [
              {
                id: 'fresh-backup-bm',
                cfi: 'epubcfi(/6/8!/4/2:0)',
                href: 'ch4.xhtml',
                percentage: 0.8,
                label: 'Fresh restored bookmark',
                savedAt: '2026-03-16T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'fresh-backup-note',
                cfi: 'epubcfi(/6/8!/4/4:0)',
                excerpt: 'Fresh excerpt',
                note: 'Fresh note',
                createdAt: '2026-03-16T00:00:00.000Z',
              },
            ],
          },
        ]),
      );

      let releaseUnlink!: () => void;
      const originalUnlink = mocks.nativeUnlinkDatabase.getMockImplementation()!;
      mocks.nativeUnlinkDatabase.mockImplementationOnce(async (args) => {
        await new Promise<void>((resolve) => {
          releaseUnlink = resolve;
        });
        return originalUnlink(args);
      });

      // Kick off pre-reset writes, clear() calls, and resetLocalDatabase() back-to-back.
      const staleProgressWrite = saveLocalProgress(
        staleBook,
        'epubcfi(/6/6!/4/2:0)',
        '/stale/late',
        0.9,
      );
      const stalePreferenceWrite = setPreferences(
        new Map([
          ['uiTheme', 'vintage'],
          [`readerAnnotations:${staleBook.id}`, '[{"id":"late-stale"}]'],
        ]),
      );
      const staleRestoreWrite = restoreReadingNotesBackup(staleBackup);
      const staleRemoveServer = removeServer(staleServer.id);

      window.localStorage.clear();
      clearBootThemeCache();
      const diagnosticsClear = clearDiagnostics();
      const resetTask = resetLocalDatabase();

      await vi.waitFor(() => {
        expect(releaseUnlink).toBeTypeOf('function');
      });

      // Interleave post-reset writes while native SQLite unlink is still in flight.
      const postServerWrite = saveServer(freshServer);
      const postBooksWrite = reconcileBooks(freshServer.id, [freshBook]);
      const postProgressWrite = saveLocalProgress(
        freshBook,
        'epubcfi(/6/10!/4/2:0)',
        '/fresh/pos',
        0.75,
      );
      const postPreferenceWrite = setPreferences(
        new Map([
          ['uiTheme', 'fennec'],
          [
            `readerBookmarks:${freshBook.id}`,
            JSON.stringify([
              {
                id: 'fresh-live-bm',
                cfi: 'epubcfi(/6/10!/4/2:0)',
                href: 'ch5.xhtml',
                percentage: 0.75,
                label: 'Fresh live bookmark',
                savedAt: '2026-03-16T01:00:00.000Z',
              },
            ]),
          ],
        ]),
      );
      const postRestoreWrite = restoreReadingNotesBackup(freshBackup);

      releaseUnlink();
      await Promise.all([
        staleProgressWrite,
        stalePreferenceWrite,
        staleRestoreWrite,
        staleRemoveServer,
        diagnosticsClear,
        resetTask,
        postServerWrite,
        postBooksWrite,
        postProgressWrite,
        postPreferenceWrite,
        postRestoreWrite,
      ]);

      // Verify via database APIs: zero stale rows survived, and every post-reset write persisted.
      await expect(getServer()).resolves.toEqual(freshServer);
      await expect(getBooks(staleServer.id)).resolves.toEqual([]);
      const persistedBooks = await getBooks(freshServer.id);
      expect(persistedBooks).toHaveLength(1);
      expect(persistedBooks[0]).toMatchObject({
        id: freshBook.id,
        pagesRead: 90,
      });

      await expect(getReadingState(staleBook.id)).resolves.toBeNull();
      await expect(getReadingState(freshBook.id)).resolves.toMatchObject({
        cfi: 'epubcfi(/6/10!/4/2:0)',
        xpath: '/fresh/pos',
        percentage: 0.75,
        pendingSync: true,
      });
      await expect(getPendingSync(staleServer.id)).resolves.toEqual([]);
      const pendingSync = await getPendingSync(freshServer.id);
      expect(pendingSync).toHaveLength(1);
      expect(pendingSync[0]?.bookId).toBe(freshBook.id);

      const notePrefs = await getPreferencesByPrefix([
        'readerBookmarks:',
        'readerAnnotations:',
        'readerNoteMeta:',
      ]);
      expect([...notePrefs.keys()].some((key) => key.includes('stale-server'))).toBe(false);
      expect(notePrefs.get(`readerBookmarks:${freshBook.id}`)).toContain('Fresh live bookmark');
      expect(notePrefs.get('readerBookmarks:fresh-server:2:20')).toContain(
        'Fresh restored bookmark',
      );
      expect(notePrefs.get('readerAnnotations:fresh-server:2:20')).toContain('Fresh note');
      expect(window.localStorage.getItem(BOOT_THEME_STORAGE_KEY)).toContain('fennec');

      // Reopen the SQLite file directly from disk to prove on-disk persistence and absence of stale rows.
      activeSqlite?.close();
      activeSqlite = null;
      const diskInspector = new DatabaseSync(sqlitePath);
      try {
        const serversOnDisk = diskInspector.prepare('SELECT id FROM server_config').all();
        expect(serversOnDisk).toEqual([{ id: freshServer.id }]);
        const booksOnDisk = diskInspector.prepare('SELECT id, pages_read FROM books').all();
        expect(booksOnDisk).toEqual([{ id: freshBook.id, pages_read: 90 }]);
        const stalePrefsOnDisk = diskInspector
          .prepare("SELECT key FROM preferences WHERE key LIKE '%stale-server%'")
          .all();
        expect(stalePrefsOnDisk).toEqual([]);
      } finally {
        diskInspector.close();
      }
    });

    it('salvages readable preferences and metadata before reset when migration fails after opening a v7 SQLite database', async () => {
      // Seed a real v7 SQLite file on disk with readable preferences and book metadata.
      const seedDb = new DatabaseSync(sqlitePath);
      try {
        seedDb.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE server_config (
            id TEXT PRIMARY KEY NOT NULL,
            display_name TEXT NOT NULL,
            base_url TEXT NOT NULL,
            credential_ref TEXT NOT NULL,
            kavita_version TEXT,
            last_connected_at TEXT NOT NULL
          );
          CREATE TABLE books (
            id TEXT PRIMARY KEY NOT NULL,
            server_id TEXT NOT NULL,
            library_id INTEGER NOT NULL,
            series_id INTEGER NOT NULL,
            volume_id INTEGER NOT NULL,
            chapter_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            author TEXT,
            series TEXT,
            description_html TEXT,
            cover_path TEXT,
            format TEXT NOT NULL,
            metadata_refreshed_at TEXT NOT NULL,
            download_path TEXT,
            download_status TEXT NOT NULL DEFAULT 'none',
            file_size INTEGER,
            pages INTEGER NOT NULL DEFAULT 0,
            pages_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT '',
            last_read_at TEXT,
            remote_available INTEGER NOT NULL DEFAULT 1
          );
          CREATE TABLE preferences (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          PRAGMA user_version = 7;
        `);
        seedDb
          .prepare(
            `INSERT INTO server_config (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
             VALUES ('srv', 'Home', 'https://books.example.com', 'ref', '0.8.4', '2026-03-01T00:00:00.000Z')`,
          )
          .run();
        seedDb
          .prepare(
            `INSERT INTO books (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, series, format, metadata_refreshed_at)
             VALUES ('srv:1:10', 'srv', 1, 1, 10, 10, 'The Dispossessed', 'Ursula K. Le Guin', 'Hainish Cycle', 'epub', '2026-03-01T00:00:00.000Z')`,
          )
          .run();
        seedDb.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)').run(
          'readerBookmarks:srv:1:10',
          JSON.stringify([
            {
              id: 'epubcfi(/6/2!/4/2)|ch1.xhtml',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.3,
              label: 'Wall at Anarres port',
              savedAt: '2026-03-01T00:00:00.000Z',
            },
          ]),
          '2026-03-01T00:00:00.000Z',
        );
      } finally {
        seedDb.close();
      }

      let failV8Migration = true;
      mocks.sqlite.createConnection.mockImplementation(async () => {
        const adapter = createSqliteFileAdapter();
        const rawExecute = adapter.execute;
        adapter.execute = vi.fn(async (statement: string, transaction = true) => {
          if (failV8Migration && statement.includes('ALTER TABLE books ADD COLUMN chapter_key')) {
            throw new Error('SQLiteCorruptException: v8 migration failed');
          }
          return rawExecute(statement, transaction);
        });
        return adapter as never;
      });

      const { openDatabase, resetLocalDatabase, salvageOpenReadingNotePreferences } =
        await import('./database');

      await expect(openDatabase()).rejects.toThrow('v8 migration failed');
      expect(existsSync(sqlitePath)).toBe(true);
      expect(mocks.nativeUnlinkDatabase).not.toHaveBeenCalled();

      const salvaged = await salvageOpenReadingNotePreferences();
      expect(salvaged).not.toBeNull();
      expect(salvaged?.preferences.get('readerBookmarks:srv:1:10')).toContain(
        'Wall at Anarres port',
      );
      expect(salvaged?.books).toEqual([
        {
          id: 'srv:1:10',
          title: 'The Dispossessed',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
        },
      ]);
      // Prove salvage completed before any destructive reset unlinked the SQLite file.
      expect(existsSync(sqlitePath)).toBe(true);
      expect(mocks.nativeUnlinkDatabase).not.toHaveBeenCalled();

      // Startup failure cleanup closed the handle after capturing salvaged notes.
      expect(mocks.events).toContain('sqlite.close');
      mocks.events.length = 0;
      failV8Migration = false;
      await resetLocalDatabase();

      expect(mocks.events).toEqual([
        'CapacitorSQLite.closeConnection',
        'SqliteReset.deleteDatabase:turnleaf',
      ]);
      expect(existsSync(sqlitePath)).toBe(false);
    });

    it('rechecks resetEpoch immediately after a deferred SELECT in restoreReadingNotesBackup so concurrent reset returns 0 and issues no restore write', async () => {
      const {
        openDatabase,
        resetLocalDatabase,
        restoreReadingNotesBackup,
        getPreferencesByPrefix,
      } = await import('./database');

      const backup = parseReadingNotesBackup(
        serializeReadingNotesBackup([
          {
            bookId: 'srv:1:55',
            title: 'Deferred Select Book',
            author: 'Author',
            series: null,
            bookmarks: [
              {
                id: 'epubcfi(/6/4!/4/2)|ch1.xhtml',
                cfi: 'epubcfi(/6/4!/4/2)',
                href: 'ch1.xhtml',
                percentage: 0.5,
                label: 'Deferred bookmark',
                savedAt: '2026-03-20T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ]),
      );

      const handle = await openDatabase();
      let releaseDeferredSelect!: () => void;
      let selectEntered = false;
      const restoreWriteStatements: string[] = [];

      const rawQuery = handle.query;
      handle.query = vi.fn(async (statement: string, values: unknown[] = []) => {
        if (!selectEntered && statement.includes('SELECT key, value FROM preferences')) {
          selectEntered = true;
          const snapshot = await rawQuery(statement, values);
          await new Promise<void>((resolve) => {
            releaseDeferredSelect = resolve;
          });
          return snapshot;
        }
        return rawQuery(statement, values);
      }) as typeof handle.query;
      const rawRun = handle.run;
      handle.run = vi.fn(async (statement: string, values: unknown[] = []) => {
        if (statement.includes('INSERT INTO preferences')) {
          restoreWriteStatements.push(statement);
        }
        return rawRun(statement, values);
      }) as typeof handle.run;

      const restorePromise = restoreReadingNotesBackup(backup);
      await vi.waitFor(() => {
        expect(releaseDeferredSelect).toBeTypeOf('function');
      });

      const resetPromise = resetLocalDatabase();
      releaseDeferredSelect();

      const [restoredCount] = await Promise.all([restorePromise, resetPromise]);
      expect(restoredCount).toBe(0);
      expect(restoreWriteStatements).toEqual([]);

      const prefsAfterReset = await getPreferencesByPrefix(['readerBookmarks:']);
      expect(prefsAfterReset.size).toBe(0);
    });

    it('shares resetEpoch with saveLocalProgress shouldCommit guards so invalidated or concurrent-reset progress writes never commit', async () => {
      const {
        getReadingState,
        getResetEpoch,
        openDatabase,
        reconcileBooks,
        resetLocalDatabase,
        saveLocalProgress,
        saveServer,
      } = await import('./database');

      const server = {
        id: 'epoch-srv',
        displayName: 'Epoch Kavita',
        baseUrl: 'https://epoch.example.com',
        credentialRef: 'ref',
        kavitaVersion: '0.8.4',
        lastConnectedAt: '2026-03-20T00:00:00.000Z',
      };
      const book = {
        id: 'epoch-srv:1:7',
        serverId: server.id,
        libraryId: 1,
        seriesId: 1,
        volumeId: 7,
        chapterId: 7,
        title: 'Epoch Book',
        author: 'Author',
        series: null,
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 0,
        createdAt: '2026-03-20T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: 'books/epoch.epub',
        downloadStatus: 'available',
        fileSize: 1024,
      };

      await saveServer(server);
      await reconcileBooks(server.id, [book]);
      const epochBefore = getResetEpoch();

      const handle = await openDatabase();
      let allowCommit = true;
      let releasePagesSelect!: () => void;
      const rawQuery = handle.query;
      let interceptedOnce = false;
      handle.query = vi.fn(async (statement: string, values: unknown[] = []) => {
        const res = await rawQuery(statement, values);
        if (!interceptedOnce) {
          interceptedOnce = true;
          await new Promise<void>((resolve) => {
            releasePagesSelect = resolve;
          });
        }
        return res;
      }) as typeof handle.query;

      const writePromise = saveLocalProgress(book, 'epubcfi(/6/2!/4/2)', '/p[1]', 0.5, 1, {
        shouldCommit: () => allowCommit,
      });
      await vi.waitFor(() => {
        expect(releasePagesSelect).toBeTypeOf('function');
      });

      allowCommit = false;
      releasePagesSelect();
      await writePromise;

      await expect(getReadingState(book.id)).resolves.toBeNull();

      await resetLocalDatabase();
      expect(getResetEpoch()).toBeGreaterThan(epochBefore);
    });

    it('reads table-only v11+ study rows in getPreferencesByPrefix and syncs existing books on restoreReadingNotesBackup', async () => {
      const {
        getPreferencesByPrefix,
        openDatabase,
        reconcileBooks,
        restoreReadingNotesBackup,
        saveServer,
      } = await import('./database');

      const server = {
        id: 'study-srv',
        displayName: 'Study Kavita',
        baseUrl: 'https://study.example.com',
        credentialRef: 'ref',
        kavitaVersion: '0.8.8',
        lastConnectedAt: '2026-04-01T00:00:00.000Z',
      };
      const syncedBook = {
        id: 'study-srv:1:10',
        serverId: server.id,
        libraryId: 1,
        seriesId: 1,
        volumeId: 10,
        chapterId: 10,
        title: 'Synced Study Book',
        author: 'Author',
        series: null,
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 0,
        createdAt: '2026-04-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: null,
      };

      await saveServer(server);
      await reconcileBooks(server.id, [syncedBook]);
      await openDatabase();

      // Seed table-only annotation & bookmark rows directly in SQLite (no preferences rows yet).
      activeSqlite!
        .prepare(
          `INSERT INTO bookmarks (id, book_id, cfi, xpath, href, percentage, page_number, label, saved_at, updated_at, sync_state)
           VALUES (?, ?, 'epubcfi(/6/2!/4/2)', '//body', 'ch1.xhtml', 0.2, 1, 'Table-only bookmark', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', 'synced')`,
        )
        .run(`${syncedBook.id}:tbl-bm`, syncedBook.id);
      activeSqlite!
        .prepare(
          `INSERT INTO annotations (id, book_id, cfi, xpath, ending_xpath, page_number, excerpt, note, created_at, updated_at, sync_state)
           VALUES (?, ?, 'epubcfi(/6/2!/4/4)', '//body', '//body', 1, 'Table excerpt', 'Table-only note', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', 'synced')`,
        )
        .run(`${syncedBook.id}:tbl-ann`, syncedBook.id);

      const exportedPrefs = await getPreferencesByPrefix([
        'readerBookmarks:',
        'readerAnnotations:',
      ]);
      expect(exportedPrefs.get(`readerBookmarks:${syncedBook.id}`)).toContain(
        'Table-only bookmark',
      );
      expect(exportedPrefs.get(`readerAnnotations:${syncedBook.id}`)).toContain('Table-only note');

      // Restore backup containing both the existing syncedBook and an unsynced future book ID.
      const backup = parseReadingNotesBackup(
        serializeReadingNotesBackup([
          {
            bookId: syncedBook.id,
            title: syncedBook.title,
            author: syncedBook.author,
            series: null,
            bookmarks: [
              {
                id: 'restored-bm',
                cfi: 'epubcfi(/6/4!/4/2)',
                href: 'ch2.xhtml',
                percentage: 0.5,
                label: 'Restored bookmark',
                savedAt: '2026-04-02T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'restored-ann',
                cfi: 'epubcfi(/6/4!/4/8)',
                excerpt: 'Restored excerpt',
                note: 'Restored note',
                createdAt: '2026-04-02T00:00:00.000Z',
              },
            ],
          },
          {
            bookId: 'study-srv:1:999',
            title: 'Unsynced Restored Book',
            author: 'Future Author',
            series: null,
            bookmarks: [
              {
                id: 'future-bm',
                cfi: 'epubcfi(/6/6!/4/2)',
                href: 'ch3.xhtml',
                percentage: 0.75,
                label: 'Future bookmark',
                savedAt: '2026-04-02T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ]),
      );

      const count = await restoreReadingNotesBackup(backup);
      expect(count).toBe(2);

      // Existing table-only records + restored records are merged in both preferences and study tables!
      const bookmarkRows = activeSqlite!
        .prepare('SELECT id, label FROM bookmarks WHERE book_id = ? ORDER BY id')
        .all(syncedBook.id);
      expect(bookmarkRows).toEqual([
        { id: `${syncedBook.id}:restored-bm`, label: 'Restored bookmark' },
        { id: `${syncedBook.id}:tbl-bm`, label: 'Table-only bookmark' },
      ]);
      const annotationRows = activeSqlite!
        .prepare('SELECT id, note FROM annotations WHERE book_id = ? ORDER BY id')
        .all(syncedBook.id);
      expect(annotationRows).toEqual([
        { id: `${syncedBook.id}:restored-ann`, note: 'Restored note' },
        { id: `${syncedBook.id}:tbl-ann`, note: 'Table-only note' },
      ]);
      // Unsynced book notes are safely stored in preferences without violating foreign keys.
      expect(activeSqlite!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const postRestorePrefs = await getPreferencesByPrefix(['readerBookmarks:']);
      expect(postRestorePrefs.get('readerBookmarks:study-srv:1:999')).toContain('Future bookmark');
    });
  });

  describe.each(['android', 'ios'] as const)(
    'fail-closed close/sidecar handling and relaunch recovery (%s)',
    (platform) => {
      let sandboxDir = '';
      let dbDir = '';
      let epubPath = '';
      let sqlitePath = '';
      let activeSqlite: DatabaseSync | null = null;
      let sqliteRegistered = false;
      let failHandleClose = false;
      let failCloseConnection = false;
      let forceDbStillOpen = false;
      let failSidecarDeleteSuffix: string | null = null;

      const ALLOWED_DB_FILES = [
        'turnleafSQLite.db',
        'turnleafSQLite.db-wal',
        'turnleafSQLite.db-shm',
        'turnleafSQLite.db-journal',
      ] as const;
      const SIDECAR_ORDER = [
        'turnleafSQLite.db-shm',
        'turnleafSQLite.db-journal',
        'turnleafSQLite.db-wal',
      ] as const;

      function rollbackStagedFiles() {
        for (const fileName of ALLOWED_DB_FILES) {
          const live = join(dbDir, fileName);
          const staged = `${live}.reset-staged`;
          if (existsSync(staged) && !existsSync(live)) {
            renameSync(staged, live);
          }
        }
      }

      function isPendingOnDisk(): boolean {
        if (existsSync(join(dbDir, 'turnleafSQLite.reset-pending'))) return true;
        return ALLOWED_DB_FILES.some((fileName) =>
          existsSync(join(dbDir, `${fileName}.reset-staged`)),
        );
      }

      function makePlatformSqliteAdapter() {
        return {
          close: vi.fn(async () => {
            if (failHandleClose) {
              throw new Error(
                `${platform}: SQLiteBUSY unable to close due to unfinalized statements`,
              );
            }
            activeSqlite?.close();
            activeSqlite = null;
            sqliteRegistered = false;
          }),
          execute: vi.fn(async (statement: string, transaction = true) => {
            if (!activeSqlite) throw new Error('SQLite handle is closed');
            if (!transaction) {
              activeSqlite.exec(statement);
              return { changes: { changes: 0 } };
            }
            activeSqlite.exec('BEGIN');
            try {
              activeSqlite.exec(statement);
              activeSqlite.exec('COMMIT');
              return { changes: { changes: 0 } };
            } catch (error) {
              activeSqlite.exec('ROLLBACK');
              throw error;
            }
          }),
          executeSet: vi.fn(async (tasks: capSQLiteSet[], transaction = true) => {
            if (!activeSqlite) throw new Error('SQLite handle is closed');
            if (transaction) activeSqlite.exec('BEGIN');
            try {
              for (const task of tasks) {
                activeSqlite
                  .prepare(task.statement!)
                  .run(...((task.values ?? []) as SQLInputValue[]));
              }
              if (transaction) activeSqlite.exec('COMMIT');
              return { changes: { changes: tasks.length } };
            } catch (error) {
              if (transaction) activeSqlite.exec('ROLLBACK');
              throw error;
            }
          }),
          getVersion: vi.fn(async () => {
            const row = activeSqlite?.prepare('PRAGMA user_version').get() as
              { user_version?: number } | undefined;
            return { version: Number(row?.user_version ?? 0) };
          }),
          open: vi.fn(async () => {
            if (!activeSqlite) {
              activeSqlite = new DatabaseSync(sqlitePath);
              activeSqlite.exec('PRAGMA journal_mode = WAL;');
            }
            sqliteRegistered = true;
          }),
          query: vi.fn(async (statement: string, values: unknown[] = []) => {
            const rows = activeSqlite?.prepare(statement).all(...(values as SQLInputValue[])) as
              Record<string, unknown>[] | undefined;
            return { values: rows ?? [] };
          }),
          run: vi.fn(async (statement: string, values: unknown[] = []) => {
            const result = activeSqlite?.prepare(statement).run(...(values as SQLInputValue[]));
            return { changes: { changes: Number(result?.changes ?? 0) } };
          }),
        };
      }

      function bindPlatformMocks() {
        mocks.setPlatform(platform);
        let currentAdapter = makePlatformSqliteAdapter();
        mocks.sqlite.isConnection.mockImplementation(async () => ({ result: sqliteRegistered }));
        mocks.sqlite.retrieveConnection.mockImplementation(async () => currentAdapter as never);
        mocks.sqlite.createConnection.mockImplementation(async () => {
          currentAdapter = makePlatformSqliteAdapter();
          return currentAdapter as never;
        });
        mocks.closeConnection.mockImplementation(async () => {
          if (failCloseConnection) {
            throw new Error(`${platform}: closeConnection failed on native handle`);
          }
          if (!forceDbStillOpen && activeSqlite) {
            activeSqlite.close();
            activeSqlite = null;
            sqliteRegistered = false;
          }
          if (!sqliteRegistered && platform === 'android') {
            throw new Error('No available connection for database turnleafSQLite.db');
          }
        });
        mocks.isDBOpen.mockImplementation(async () => {
          if (forceDbStillOpen || activeSqlite !== null) {
            return { result: true };
          }
          throw new Error(
            platform === 'android'
              ? 'isDBOpen: No available connection for database turnleafSQLite.db'
              : 'isDBOpen: Connection to turnleafSQLite.db not available',
          );
        });
        mocks.markResetPending.mockImplementation(async () => {
          writeFileSync(join(dbDir, 'turnleafSQLite.reset-pending'), 'pending\n');
        });
        mocks.getResetStatus.mockImplementation(async () => ({
          pending: isPendingOnDisk(),
        }));
        mocks.nativeUnlinkDatabase.mockImplementation(async () => {
          mocks.events.push(`SqliteReset.deleteDatabase:${platform}`);
          writeFileSync(join(dbDir, 'turnleafSQLite.reset-pending'), 'pending\n');

          for (const fileName of ALLOWED_DB_FILES) {
            const live = join(dbDir, fileName);
            const staged = `${live}.reset-staged`;
            if (existsSync(live)) {
              rmSync(staged, { force: true });
              renameSync(live, staged);
            }
          }

          let committedDataDeleted = false;
          for (const fileName of [...SIDECAR_ORDER, 'turnleafSQLite.db'] as const) {
            const staged = join(dbDir, `${fileName}.reset-staged`);
            if (!existsSync(staged)) continue;
            if (failSidecarDeleteSuffix && fileName.endsWith(failSidecarDeleteSuffix)) {
              if (!committedDataDeleted) {
                rollbackStagedFiles();
              }
              throw new Error(`${platform}: Could not delete ${fileName}.`);
            }
            rmSync(staged, { force: true });
            if (fileName.endsWith('-wal') || fileName.endsWith('-journal')) {
              committedDataDeleted = true;
            }
          }

          rmSync(join(dbDir, 'turnleafSQLite.reset-pending'), { force: true });
          return { deletedCount: 1 };
        });
      }

      beforeEach(() => {
        vi.resetModules();
        mocks.reset();
        failHandleClose = false;
        failCloseConnection = false;
        forceDbStillOpen = false;
        failSidecarDeleteSuffix = null;
        activeSqlite = null;
        sqliteRegistered = false;

        sandboxDir = mkdtempSync(join(tmpdir(), `turnleaf-${platform}-reset-`));
        dbDir =
          platform === 'android' ? join(sandboxDir, 'databases') : join(sandboxDir, 'Documents');
        const booksDir =
          platform === 'android'
            ? join(sandboxDir, 'files', 'books')
            : join(sandboxDir, 'Documents', 'books');
        rmSync(dbDir, { recursive: true, force: true });
        writeFileSync(join(sandboxDir, '.keep'), '');
        mkdirSyncSafe(dbDir);
        mkdirSyncSafe(booksDir);
        epubPath = join(booksDir, 'primary-1-10.epub');
        writeFileSync(epubPath, 'PK\x03\x04epub-content');
        sqlitePath = join(dbDir, 'turnleafSQLite.db');
        bindPlatformMocks();
      });

      afterEach(() => {
        try {
          activeSqlite?.close();
        } catch {
          // Ignore already-closed test handles.
        }
        activeSqlite = null;
        if (sandboxDir) {
          rmSync(sandboxDir, { recursive: true, force: true });
        }
      });

      function mkdirSyncSafe(target: string) {
        mkdirSync(target, { recursive: true });
      }

      it('fails closed on unconfirmed close without unlinking the live database, blocks opens/writes, and recovers on relaunch', async () => {
        const dbModule = await import('./database');
        await dbModule.setPreference('uiTheme', 'vintage');
        expect(existsSync(sqlitePath)).toBe(true);
        mocks.events.length = 0;

        // 1. handle.close() rejects: must fail closed and NEVER call SqliteReset.deleteDatabase.
        failHandleClose = true;
        await expect(dbModule.resetLocalDatabase()).rejects.toThrow('unable to close');
        expect(mocks.nativeUnlinkDatabase).not.toHaveBeenCalled();
        expect(existsSync(sqlitePath)).toBe(true);
        await expect(dbModule.isResetRecoveryPending()).resolves.toBe(true);

        // Opens and writes in the current session must fail closed while reset recovery is pending.
        await expect(dbModule.openDatabase()).rejects.toBeInstanceOf(
          dbModule.ResetRecoveryPendingError,
        );
        await expect(dbModule.setPreference('uiTheme', 'fennec')).rejects.toBeInstanceOf(
          dbModule.ResetRecoveryPendingError,
        );
        await expect(
          dbModule.saveServer({
            id: 'blocked-srv',
            displayName: 'Blocked',
            baseUrl: 'https://blocked.example.com',
            credentialRef: 'ref',
            kavitaVersion: '0.8.4',
            lastConnectedAt: '2026-03-20T00:00:00.000Z',
          }),
        ).rejects.toBeInstanceOf(dbModule.ResetRecoveryPendingError);

        // 2. handle.close() succeeds on retry, but native isDBOpen reports the handle remained open:
        // must STILL fail closed without calling SqliteReset.deleteDatabase!
        failHandleClose = false;
        forceDbStillOpen = true;
        await expect(dbModule.resetLocalDatabase()).rejects.toThrow(
          'Native SQLite connection remained open after close',
        );
        expect(mocks.nativeUnlinkDatabase).not.toHaveBeenCalled();
        expect(existsSync(sqlitePath)).toBe(true);

        // Verify original data in SQLite was completely preserved on disk.
        activeSqlite?.close();
        activeSqlite = null;
        sqliteRegistered = false;
        forceDbStillOpen = false;
        const inspector = new DatabaseSync(sqlitePath);
        try {
          const rows = inspector.prepare("SELECT value FROM preferences WHERE key='uiTheme'").all();
          expect(rows).toEqual([{ value: 'vintage' }]);
        } finally {
          inspector.close();
        }

        // 3. Simulate app relaunch (fresh module state against persisted reset-pending marker):
        // opens and writes remain blocked until resetLocalDatabase() completes cleanly.
        vi.resetModules();
        bindPlatformMocks();
        const relaunchedDb = await import('./database');

        await expect(relaunchedDb.openDatabase()).rejects.toBeInstanceOf(
          relaunchedDb.ResetRecoveryPendingError,
        );
        await expect(relaunchedDb.setPreference('uiTheme', 'fennec')).rejects.toBeInstanceOf(
          relaunchedDb.ResetRecoveryPendingError,
        );

        await relaunchedDb.resetLocalDatabase();
        await expect(relaunchedDb.isResetRecoveryPending()).resolves.toBe(false);
        expect(existsSync(sqlitePath)).toBe(false);
        expect(existsSync(epubPath)).toBe(true);

        await relaunchedDb.setPreference('uiTheme', 'fennec');
        const prefs = await relaunchedDb.getPreferences(['uiTheme']);
        expect(prefs.get('uiTheme')).toBe('fennec');
      });

      it('rolls back staged main DB on sidecar unlink failure, blocks opens/writes while reset recovery is pending, and recovers on relaunch', async () => {
        const dbModule = await import('./database');
        await dbModule.setPreference('uiTheme', 'vintage');
        // Close the seed connection and leave live WAL/SHM sidecars alongside turnleafSQLite.db
        // (matching a corrupt/startup reset or skipped journal_mode revert where sidecars remain on disk).
        activeSqlite?.close();
        activeSqlite = null;
        sqliteRegistered = false;
        vi.resetModules();
        bindPlatformMocks();
        const resetCandidateDb = await import('./database');
        writeFileSync(join(dbDir, 'turnleafSQLite.db-wal'), 'live-wal-frames');
        writeFileSync(join(dbDir, 'turnleafSQLite.db-shm'), 'live-shm-index');

        failSidecarDeleteSuffix = '-wal';
        await expect(resetCandidateDb.resetLocalDatabase()).rejects.toThrow(
          'Could not delete turnleafSQLite.db-wal',
        );

        // Main DB and WAL sidecar must BOTH still exist at their live paths (no partial deletion!),
        // and reset-pending must remain active on disk.
        expect(existsSync(sqlitePath)).toBe(true);
        expect(existsSync(join(dbDir, 'turnleafSQLite.db-wal'))).toBe(true);
        expect(isPendingOnDisk()).toBe(true);

        const backup = parseReadingNotesBackup(
          serializeReadingNotesBackup([
            {
              bookId: 'srv:1:9',
              title: 'Blocked Restore',
              author: null,
              series: null,
              bookmarks: [
                {
                  id: 'epubcfi(/6/2!/4/2)|ch1.xhtml',
                  cfi: 'epubcfi(/6/2!/4/2)',
                  href: 'ch1.xhtml',
                  percentage: 0.2,
                  label: 'Blocked',
                  savedAt: '2026-03-20T00:00:00.000Z',
                },
              ],
              annotations: [],
            },
          ]),
        );

        await expect(resetCandidateDb.openDatabase()).rejects.toBeInstanceOf(
          resetCandidateDb.ResetRecoveryPendingError,
        );
        await expect(resetCandidateDb.setPreference('uiTheme', 'fennec')).rejects.toBeInstanceOf(
          resetCandidateDb.ResetRecoveryPendingError,
        );
        await expect(resetCandidateDb.restoreReadingNotesBackup(backup)).rejects.toBeInstanceOf(
          resetCandidateDb.ResetRecoveryPendingError,
        );

        // Simulate app kill + relaunch while reset recovery is still pending on disk.
        vi.resetModules();
        bindPlatformMocks();
        const relaunchedDb = await import('./database');

        await expect(relaunchedDb.openDatabase()).rejects.toBeInstanceOf(
          relaunchedDb.ResetRecoveryPendingError,
        );
        await expect(relaunchedDb.setPreference('uiTheme', 'fennec')).rejects.toBeInstanceOf(
          relaunchedDb.ResetRecoveryPendingError,
        );

        // Clear the sidecar fault and complete recovery reset on relaunch.
        failSidecarDeleteSuffix = null;
        await relaunchedDb.resetLocalDatabase();

        expect(existsSync(sqlitePath)).toBe(false);
        expect(existsSync(join(dbDir, 'turnleafSQLite.db-wal'))).toBe(false);
        expect(existsSync(join(dbDir, 'turnleafSQLite.db-shm'))).toBe(false);
        expect(isPendingOnDisk()).toBe(false);
        expect(existsSync(epubPath)).toBe(true);

        await relaunchedDb.setPreference('uiTheme', 'fennec');
        const prefs = await relaunchedDb.getPreferences(['uiTheme']);
        expect(prefs.get('uiTheme')).toBe('fennec');
      });
    },
  );
});
