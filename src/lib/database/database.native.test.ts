import { beforeEach, expect, it, vi } from 'vitest';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import capacitorConfig from '../../../capacitor.config';
import { createTestBook } from './fixtures/test-records';

const mocks = vi.hoisted(() => {
  let databaseVersion = 8;
  let platform = 'ios';
  const deleteAndroidFiles = vi.fn<(options: { database: string }) => Promise<void>>(
    async () => undefined,
  );
  const deleteFilesystemFile = vi.fn<
    (options: { path: string; directory: string }) => Promise<void>
  >(async () => undefined);
  const closeConnection = vi.fn<
    (options: { database: string; readonly: boolean }) => Promise<void>
  >(async () => undefined);
  const pluginIsDBOpen = vi.fn<
    (options: { database: string; readonly: boolean }) => Promise<{ result: boolean }>
  >(async () => ({ result: false }));
  const pluginIsConnection = vi.fn<
    (options: { database: string; readonly: boolean }) => Promise<{ result: boolean }>
  >(async () => ({ result: false }));
  const executeSet = vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(async () => ({
    changes: { changes: 0 },
  }));
  const db = {
    close: vi.fn(async () => undefined),
    execute: vi.fn<(statements: string, transaction?: boolean) => Promise<capSQLiteChanges>>(
      async () => ({ changes: { changes: 0 } }),
    ),
    executeSet,
    getVersion: vi.fn(async () => ({ version: databaseVersion })),
    isDBOpen: vi.fn(async () => ({ result: false })),
    open: vi.fn(async () => undefined),
    query: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
    >(async () => ({ values: [] })),
    rollbackTransaction: vi.fn(async () => undefined),
    run: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ changes: { changes: number } }>
    >(async () => ({ changes: { changes: 1 } })),
  };
  const sqlite = {
    checkConnectionsConsistency: vi.fn(async () => ({ result: true })),
    createConnection: vi.fn(async () => db),
    isConnection: vi.fn(async () => ({ result: false })),
    retrieveConnection: vi.fn(async () => db),
  };
  return {
    closeConnection,
    db,
    deleteAndroidFiles,
    deleteFilesystemFile,
    executeSet,
    getPlatform: () => platform,
    pluginIsConnection,
    pluginIsDBOpen,
    reset() {
      databaseVersion = 8;
      platform = 'ios';
      vi.clearAllMocks();
    },
    setDatabaseVersion(version: number) {
      databaseVersion = version;
    },
    setPlatform(nextPlatform: 'ios' | 'android') {
      platform = nextPlatform;
    },
    sqlite,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => mocks.getPlatform(),
  },
  registerPlugin: vi.fn(() => ({
    deleteDatabaseFiles: mocks.deleteAndroidFiles,
  })),
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    deleteFile: mocks.deleteFilesystemFile,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    closeConnection: mocks.closeConnection,
    deleteDatabase: vi.fn(async () => undefined),
    isConnection: mocks.pluginIsConnection,
    isDBOpen: mocks.pluginIsDBOpen,
  },
  SQLiteConnection: class {
    constructor() {
      return mocks.sqlite;
    }
  },
}));

const book = createTestBook();

const readingState = {
  cfi: 'epubcfi(/6/2)',
  xpath: '/html/body/p[1]',
  percentage: 0.4,
  localUpdatedAt: '2026-01-01T00:00:00.000Z',
  syncedLocalUpdatedAt: null,
  serverUpdatedAt: null,
  pendingSync: false,
};

beforeEach(async () => {
  mocks.reset();
  await openAndClearMocks();
  mocks.reset();
});

it('disables unused native SQLite encryption setup in capacitor.config.ts', () => {
  expect(capacitorConfig.plugins?.CapacitorSQLite).toEqual({
    androidIsEncryption: false,
    iosIsEncryption: false,
  });
});

it('enables WAL and NORMAL modes once per connection without redundant foreign_keys pragma', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  await openDatabase();
  await openDatabase();

  expect(mocks.db.open).toHaveBeenCalledOnce();
  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith('PRAGMA journal_mode = WAL;');
  expect(mocks.db.execute).toHaveBeenCalledExactlyOnceWith('PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).not.toHaveBeenCalledWith(
    expect.stringContaining('foreign_keys'),
    expect.anything(),
  );
});

it('reads several preferences with one native query', async () => {
  const { getPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.db.query.mockResolvedValueOnce({ values: [{ key: 'uiTheme', value: 'eink' }] });

  const values = await getPreferences(['uiTheme', 'uiMode']);

  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith(
    'SELECT key, value FROM preferences WHERE key IN (?, ?)',
    ['uiTheme', 'uiMode'],
  );
  expect(values.get('uiTheme')).toBe('eink');
  expect(values.has('uiMode')).toBe(false);
});

it('round-trips library filter preferences through native SQLite upserts and batched reads', async () => {
  const { getPreferences, setPreference } = await import('./database');
  const stored = new Map<string, string>();
  mocks.db.run.mockImplementation(async (_statement: string, values?: unknown[]) => {
    if (Array.isArray(values)) {
      for (let index = 0; index < values.length; index += 3) {
        stored.set(String(values[index]), String(values[index + 1]));
      }
    }
    return { changes: { changes: 1 } };
  });
  mocks.db.query.mockImplementation(async (_statement: string, values?: unknown[]) => ({
    values: (values ?? [])
      .map((key) => String(key))
      .filter((key) => stored.has(key))
      .map((key) => ({ key, value: stored.get(key)! })),
  }));

  const initial = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(initial.size).toBe(0);

  await setPreference('libraryDownloadedOnly', 'true');
  await setPreference('libraryHideCompleted', 'false');

  const saved = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(mocks.db.query).toHaveBeenLastCalledWith(
    'SELECT key, value FROM preferences WHERE key IN (?, ?)',
    ['libraryDownloadedOnly', 'libraryHideCompleted'],
  );
  expect(saved.get('libraryDownloadedOnly')).toBe('true');
  expect(saved.get('libraryHideCompleted')).toBe('false');

  await setPreference('libraryDownloadedOnly', 'false');
  await setPreference('libraryHideCompleted', 'false');

  const reset = await getPreferences(['libraryDownloadedOnly', 'libraryHideCompleted']);
  expect(reset.get('libraryDownloadedOnly')).toBe('false');
  expect(reset.get('libraryHideCompleted')).toBe('false');
});

it('groups progress, queue, and book updates into one native executeSet batch', async () => {
  const { saveLocalProgress } = await import('./database');

  await saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.4, 2);

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const [tasks] = mocks.executeSet.mock.calls[0] ?? [];
  expect(tasks).toHaveLength(3);
  expect(tasks?.every((task) => Array.isArray(task.values))).toBe(true);
  expect(tasks?.map((task) => task.statement)).toEqual([
    expect.stringContaining('INSERT INTO reading_state'),
    expect.stringContaining('INSERT INTO sync_queue'),
    expect.stringContaining('UPDATE books'),
  ]);
});

it('serializes concurrent native progress transactions', async () => {
  let activeTransactions = 0;
  let peakTransactions = 0;
  mocks.executeSet.mockImplementation(async () => {
    activeTransactions += 1;
    peakTransactions = Math.max(peakTransactions, activeTransactions);
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeTransactions -= 1;
    return { changes: { changes: 0 } };
  });

  const { saveLocalProgress } = await import('./database');
  await Promise.all([
    saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.4),
    saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.5),
  ]);

  expect(peakTransactions).toBe(1);
  expect(mocks.executeSet).toHaveBeenCalledTimes(2);
});

it('serializes direct native writes with transactions', async () => {
  let activeWrites = 0;
  let peakWrites = 0;
  const delay = async (): Promise<void> => {
    activeWrites += 1;
    peakWrites = Math.max(peakWrites, activeWrites);
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeWrites -= 1;
  };
  mocks.executeSet.mockImplementation(async () => {
    await delay();
    return { changes: { changes: 0 } };
  });
  mocks.db.run.mockImplementation(async () => {
    await delay();
    return { changes: { changes: 0 } };
  });

  const { markSyncFailure, saveLocalProgress } = await import('./database');
  await Promise.all([
    saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.4),
    markSyncFailure(book.id, 'offline', 1, readingState.localUpdatedAt),
  ]);

  expect(peakWrites).toBe(1);
});

it('serializes public native reads behind transactions and direct writes', async () => {
  let activeOperations = 0;
  let peakOperations = 0;
  const order: string[] = [];
  const track = async <T>(label: string, result: T): Promise<T> => {
    activeOperations += 1;
    peakOperations = Math.max(peakOperations, activeOperations);
    order.push(`${label}:start`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(`${label}:end`);
    activeOperations -= 1;
    return result;
  };
  mocks.executeSet.mockImplementation(async () =>
    track('transaction', { changes: { changes: 0 } }),
  );
  mocks.db.run.mockImplementation(async () => track('run', { changes: { changes: 0 } }));
  mocks.db.query.mockImplementation(async () =>
    track('query', { values: [] as Record<string, unknown>[] }),
  );

  const {
    getBookById,
    getBooks,
    getPendingSync,
    getPreferences,
    getReadingState,
    getServer,
    getSyncStatus,
    markSyncFailure,
    saveLocalProgress,
  } = await import('./database');
  await openAndClearMocks();
  await Promise.all([
    saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.4),
    getServer(),
    getBooks(book.serverId),
    getBookById(book.id),
    getReadingState(book.id),
    getPendingSync(book.serverId),
    getSyncStatus(book.serverId),
    getPreferences(['uiTheme']),
    markSyncFailure(book.id, 'offline', 1, readingState.localUpdatedAt),
  ]);

  expect(peakOperations).toBe(1);
  expect(order).toEqual([
    'transaction:start',
    'transaction:end',
    'query:start',
    'query:end',
    'query:start',
    'query:end',
    'query:start',
    'query:end',
    'query:start',
    'query:end',
    'query:start',
    'query:end',
    'query:start',
    'query:end',
    'query:start',
    'query:end',
    'run:start',
    'run:end',
  ]);
});

it('recovers nativeTransactionQueue after a rejected native query', async () => {
  const { getPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.db.query
    .mockRejectedValueOnce(new Error('sqlite busy'))
    .mockResolvedValueOnce({ values: [{ key: 'uiTheme', value: 'eink' }] });

  await expect(getPreferences(['uiTheme'])).rejects.toThrow('sqlite busy');
  await expect(getPreferences(['uiTheme'])).resolves.toEqual(new Map([['uiTheme', 'eink']]));
});

it('keeps internal queries unqueued inside saveRemoteProgress and acceptRemoteProgress', async () => {
  const events: string[] = [];
  const { acceptRemoteProgress, markSyncFailure, saveRemoteProgress } = await import('./database');
  await openAndClearMocks();

  mocks.db.query.mockImplementation(async (statement: string) => {
    events.push(`query:${statement.includes('sync_queue') ? 'queue' : 'reading'}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
    return { values: [] as Record<string, unknown>[] };
  });
  mocks.executeSet.mockImplementation(async (set: capSQLiteSet[]) => {
    expect(set.every((item) => Array.isArray(item.values))).toBe(true);
    events.push('transaction:start');
    await new Promise((resolve) => setTimeout(resolve, 5));
    events.push('transaction:end');
    return { changes: { changes: 1 } };
  });
  mocks.db.run.mockImplementation(async () => {
    events.push('run');
    return { changes: { changes: 1 } };
  });

  const remote = {
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    pageNum: 50,
    bookScrollId: '/remote',
    lastModifiedUtc: '2026-01-02T00:00:00.000Z',
  };

  expect(await saveRemoteProgress(book, remote, null)).toBe(true);
  expect(events).toEqual(['query:reading', 'query:queue', 'transaction:start', 'transaction:end']);

  events.length = 0;
  await Promise.all([
    acceptRemoteProgress(book, remote, 1, readingState.localUpdatedAt),
    markSyncFailure(book.id, 'offline', 1, readingState.localUpdatedAt),
  ]);
  expect(events).toEqual(['transaction:start', 'transaction:end', 'query:reading', 'run']);
});

async function openAndClearMocks(): Promise<void> {
  const { openDatabase } = await import('./database');
  await openDatabase();
  vi.clearAllMocks();
}

it('queries single books by id and skips redundant server-scoped title sorting', async () => {
  const { getBookById, getBooks } = await import('./database');
  await openAndClearMocks();

  const row = {
    id: book.id,
    server_id: book.serverId,
    library_id: book.libraryId,
    series_id: book.seriesId,
    volume_id: book.volumeId,
    chapter_id: book.chapterId,
    title: book.title,
    author: 'Ursula K. Le Guin',
    series: 'Hainish Cycle',
    cover_path: 's1-v10-c10.cvs--rev1',
    format: book.format,
    pages: book.pages,
    pages_read: 12,
    created_at: book.createdAt,
    last_read_at: '2026-01-02T00:00:00.000Z',
    download_path: 'books/server-1-10.epub',
    download_status: 'available',
    file_size: 4096,
    remote_available: 1,
  };
  mocks.db.query.mockResolvedValueOnce({ values: [row] }).mockResolvedValueOnce({ values: [row] });

  const allBooks = await getBooks(book.serverId, { includeDescription: false });
  const singleBook = await getBookById(book.id, { includeDescription: false });
  const missingBook = await getBookById('missing', { includeDescription: false });

  expect(mocks.db.query.mock.calls[0]?.[0]).not.toContain('ORDER BY title');
  expect(mocks.db.query.mock.calls[0]?.[0]).toContain('cover_path');
  expect(mocks.db.query.mock.calls[1]?.[0]).toContain('cover_path');
  expect(mocks.db.query.mock.calls[0]).toEqual([
    expect.stringContaining('FROM books WHERE server_id = ?'),
    [book.serverId],
  ]);
  expect(mocks.db.query.mock.calls[1]).toEqual([
    expect.stringContaining('FROM books WHERE id = ? LIMIT 1'),
    [book.id],
  ]);
  expect(allBooks).toEqual([singleBook]);
  expect(singleBook).toMatchObject({
    id: book.id,
    coverKey: 's1-v10-c10.cvs--rev1',
    downloadPath: 'books/server-1-10.epub',
    pagesRead: 12,
    descriptionHtml: null,
  });
  expect(missingBook).toBeNull();
});

it('keeps a failed native progress transaction atomic', async () => {
  const persisted = { book: false, readingState: false, syncQueue: false };
  mocks.executeSet.mockImplementationOnce(async (tasks: capSQLiteSet[]) => {
    const before = { ...persisted };
    try {
      tasks.forEach((task, index) => {
        if (index === 1) throw new Error('queue write failed');
        if (task.statement?.includes('reading_state')) persisted.readingState = true;
        if (task.statement?.includes('books')) persisted.book = true;
        if (task.statement?.includes('sync_queue')) persisted.syncQueue = true;
      });
    } catch (error) {
      Object.assign(persisted, before);
      throw error;
    }
    return { changes: { changes: tasks.length } };
  });

  const { saveLocalProgress } = await import('./database');
  await expect(saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.4)).rejects.toThrow(
    'queue write failed',
  );

  expect(persisted).toEqual({ book: false, readingState: false, syncQueue: false });
  expect(mocks.executeSet).toHaveBeenCalledOnce();
});

it('groups completion, reconciliation, and acknowledgement writes into single executeSet batches', async () => {
  const { confirmSync, markBookCompleted, reconcileBooksInTransaction } =
    await import('./database');
  await openAndClearMocks();

  await markBookCompleted(book);
  await reconcileBooksInTransaction(mocks.db, book.serverId, [book], '2026-01-02T00:00:00.000Z');
  await confirmSync(book.id, '2026-01-02T00:00:00.000Z', 1, readingState.localUpdatedAt);

  expect(mocks.executeSet).toHaveBeenCalledTimes(3);
  const [completionTasks, reconcileTasks, acknowledgementTasks] = mocks.executeSet.mock.calls;
  expect(completionTasks?.[0]).toHaveLength(3);
  expect(reconcileTasks?.[0]).toHaveLength(4);
  expect(acknowledgementTasks?.[0]).toHaveLength(2);
  expect(
    [completionTasks?.[0], reconcileTasks?.[0], acknowledgementTasks?.[0]].every((set) =>
      set?.every((task) => Array.isArray(task.values)),
    ),
  ).toBe(true);
  expect(acknowledgementTasks?.[0]?.map((task) => task.statement)).toEqual([
    expect.stringContaining('UPDATE reading_state'),
    expect.stringContaining('DELETE FROM sync_queue'),
  ]);
});

it('records each migration and its user version in one transactional execute call', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.setDatabaseVersion(0);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.executeSet.mockClear();

  await openDatabase();

  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    "PRAGMA table_info('books');",
    "PRAGMA table_info('sync_queue');",
    "PRAGMA table_info('reading_state');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(9);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  const migrationCalls = mocks.db.execute.mock.calls.slice(1);
  expect(migrationCalls).toHaveLength(8);
  expect(migrationCalls.map(([, transaction]) => transaction)).toEqual(Array(8).fill(true));
  expect(migrationCalls.map(([sql]) => sql)).toEqual([
    expect.stringContaining('CREATE TABLE IF NOT EXISTS server_config'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN pages'),
    expect.stringContaining('CREATE TABLE preferences'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN remote_available'),
    expect.stringContaining('CREATE INDEX IF NOT EXISTS books_server_title_idx'),
    expect.stringContaining('ALTER TABLE sync_queue ADD COLUMN revision'),
    expect.stringContaining('ALTER TABLE reading_state ADD COLUMN sync_revision'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN remote_file_size'),
  ]);
  expect(migrationCalls.map(([sql]) => sql.trim().split('\n').at(-1))).toEqual([
    'PRAGMA user_version = 1;',
    'PRAGMA user_version = 2;',
    'PRAGMA user_version = 3;',
    'PRAGMA user_version = 4;',
    'PRAGMA user_version = 5;',
    'PRAGMA user_version = 6;',
    'PRAGMA user_version = 7;',
    'PRAGMA user_version = 8;',
  ]);
});

it('mirrors native SQLite theme and mode preferences to browser localStorage and clears on reset', async () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  vi.stubGlobal('window', { localStorage: mockStorage });
  try {
    const { resetLocalDatabase, setPreferences } = await import('./database');
    const { BOOT_THEME_STORAGE_KEY } = await import('../themes/themes');

    await setPreferences(
      new Map([
        ['uiTheme', 'eink'],
        ['uiMode', 'light'],
      ]),
    );

    expect(JSON.parse(store.get(BOOT_THEME_STORAGE_KEY) ?? '{}')).toEqual({
      theme: 'eink',
      mode: 'light',
      rootBgLight: 'oklch(1 0 0)',
      rootBgDark: 'oklch(0 0 0)',
      surfaceLight: 'oklch(1 0 0)',
      surfaceDark: 'oklch(0 0 0)',
    });

    await resetLocalDatabase();
    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('closes any active handle and clears cached connection state before plugin deletion', async () => {
  const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();
  await openDatabase();
  const order: string[] = [];
  mocks.db.close.mockImplementationOnce(async () => {
    order.push('db.close');
  });
  vi.mocked(CapacitorSQLite.deleteDatabase).mockImplementationOnce(async () => {
    order.push('plugin.deleteDatabase');
  });
  mocks.closeConnection.mockImplementationOnce(async () => {
    order.push('plugin.closeConnection');
  });

  await resetLocalDatabase();
  await openDatabase();

  expect(order).toEqual(['db.close', 'plugin.deleteDatabase', 'plugin.closeConnection']);
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(2);
});

it('unlinks turnleafSQLite.db and sidecars in Directory.Data on iOS when CapacitorSQLite.deleteDatabase throws No available connection', async () => {
  const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
  const { resetLocalDatabase } = await import('./database');
  mocks.setPlatform('ios');
  vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
    new Error('No available connection for database turnleaf'),
  );
  mocks.deleteFilesystemFile.mockImplementation(async ({ path }) => {
    if (path.endsWith('-shm') || path.endsWith('-journal')) {
      throw { code: 'OS-PLUG-FILE-0008' };
    }
  });

  await expect(resetLocalDatabase()).resolves.toBeUndefined();

  expect(mocks.deleteFilesystemFile.mock.calls.map(([arg]) => arg)).toEqual([
    { path: 'turnleafSQLite.db', directory: 'DATA' },
    { path: 'turnleafSQLite.db-wal', directory: 'DATA' },
    { path: 'turnleafSQLite.db-shm', directory: 'DATA' },
    { path: 'turnleafSQLite.db-journal', directory: 'DATA' },
  ]);
  expect(mocks.deleteAndroidFiles).not.toHaveBeenCalled();
  expect(mocks.closeConnection).toHaveBeenCalledWith({ database: 'turnleaf', readonly: false });
});

it('unlinks turnleafSQLite.db and sidecars via the Android bridge helper when CapacitorSQLite.deleteDatabase fails on a corrupted file', async () => {
  const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();
  mocks.setPlatform('android');
  mocks.db.open.mockRejectedValueOnce(
    new Error('SQLiteDatabaseCorruptException: file is not a database'),
  );
  await expect(openDatabase()).rejects.toThrow('file is not a database');

  vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
    new Error('DeleteDB: SQLiteDatabaseCorruptException: file is not a database'),
  );
  mocks.closeConnection.mockRejectedValueOnce(new Error('No available connection'));

  await expect(resetLocalDatabase()).resolves.toBeUndefined();

  expect(mocks.deleteAndroidFiles).toHaveBeenCalledExactlyOnceWith({ database: 'turnleaf' });
  expect(mocks.deleteFilesystemFile).not.toHaveBeenCalled();
  expect(mocks.closeConnection).toHaveBeenCalledWith({ database: 'turnleaf', readonly: false });

  await expect(openDatabase()).resolves.toBe(mocks.db);
});

it('surfaces an error when both CapacitorSQLite.deleteDatabase and fallback file unlinking fail', async () => {
  const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
  const { resetLocalDatabase } = await import('./database');
  mocks.setPlatform('android');
  vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
    new Error('No available connection'),
  );
  mocks.deleteAndroidFiles.mockRejectedValueOnce(new Error('Could not unlink turnleafSQLite.db'));

  await expect(resetLocalDatabase()).rejects.toThrow(
    'Could not reset local storage: Error: Could not unlink turnleafSQLite.db',
  );
});

it('purges server-scoped preferences and server_config atomically on native removeServer', async () => {
  const { removeServer } = await import('./database');
  await openAndClearMocks();

  await removeServer('primary');

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const [tasks] = mocks.executeSet.mock.calls[0] ?? [];
  expect(tasks).toHaveLength(3);
  expect(tasks?.[0]?.statement).toContain('DELETE FROM preferences');
  expect(tasks?.[0]?.values).toEqual([
    'libraryAuthor',
    'librarySeries',
    'primary',
    'readerBookmarks:primary:',
    'readerBookmarks:primary:',
    'readerAnnotations:primary:',
    'readerAnnotations:primary:',
    'readerHistory:primary:',
    'readerHistory:primary:',
    'primary',
    'primary',
    'primary',
  ]);
  expect(tasks?.[1]).toEqual({
    statement: 'DELETE FROM server_config WHERE id=?',
    values: ['primary'],
  });
  expect(tasks?.[2]).toEqual({
    statement: 'DELETE FROM preferences WHERE key IN (?, ?)',
    values: ['serverIdentityBinding', 'pendingServerIdentityGate'],
  });
});

it('unlinks iOS WAL, SHM, and journal sidecars even when CapacitorSQLite.deleteDatabase succeeds', async () => {
  const { resetLocalDatabase } = await import('./database');
  mocks.setPlatform('ios');
  mocks.deleteFilesystemFile.mockClear();

  await resetLocalDatabase();

  expect(mocks.deleteFilesystemFile.mock.calls.map(([arg]) => arg)).toEqual([
    { path: 'turnleafSQLite.db-wal', directory: 'DATA' },
    { path: 'turnleafSQLite.db-shm', directory: 'DATA' },
    { path: 'turnleafSQLite.db-journal', directory: 'DATA' },
  ]);
});

it('fences pre-reset held opens and writes and serializes mid-reset opens and writes behind resetLocalDatabase', async () => {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  });
  try {
    const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
    const { BOOT_THEME_STORAGE_KEY } = await import('../themes/themes');
    const { openDatabase, resetLocalDatabase, setPreference } = await import('./database');

    await resetLocalDatabase();
    mocks.reset();

    // 1. Hold openDatabase after db.open() (during WAL pragma) while reset and mid-reset write arrive
    const events: string[] = [];
    let releaseWalPragma!: () => void;
    const enteredWalPragma = new Promise<void>((resolve) => {
      mocks.db.query.mockImplementationOnce(async (sql: string) => {
        events.push(`stale:${sql}`);
        resolve();
        await new Promise<void>((done) => {
          releaseWalPragma = done;
        });
        return { values: [{ journal_mode: 'wal' }] };
      });
    });
    mocks.db.open.mockImplementation(async () => {
      events.push('db.open');
    });
    mocks.db.close.mockImplementation(async () => {
      events.push('db.close');
    });
    vi.mocked(CapacitorSQLite.deleteDatabase).mockImplementationOnce(async () => {
      events.push('plugin.deleteDatabase');
    });
    mocks.db.run.mockImplementation(async (_sql: string, values?: unknown[]) => {
      events.push(`db.run:${String(values?.[0])}=${String(values?.[1])}`);
      return { changes: { changes: 1 } };
    });

    const preResetThemeWrite = setPreference('uiTheme', 'eink');
    await enteredWalPragma;

    const resetDuringOpen = resetLocalDatabase();
    const midResetWrite = setPreference('afterReset', 'ok');
    await Promise.resolve();
    expect(events).toEqual(['db.open', 'stale:PRAGMA journal_mode = WAL;']);

    releaseWalPragma();
    await expect(preResetThemeWrite).rejects.toThrow('Local database connection was reset.');
    await resetDuringOpen;
    await midResetWrite;

    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
    expect(events).toEqual([
      'db.open',
      'stale:PRAGMA journal_mode = WAL;',
      'db.close',
      'plugin.deleteDatabase',
      'db.open',
      'db.run:afterReset=ok',
    ]);

    // 2. Hold an active native write on an established connection while reset and mid-reset open arrive
    events.length = 0;
    let releaseHeldWrite!: () => void;
    const enteredHeldWrite = new Promise<void>((resolve) => {
      mocks.db.run.mockImplementationOnce(async (_sql: string, values?: unknown[]) => {
        events.push(`held-write:start:${String(values?.[0])}`);
        resolve();
        await new Promise<void>((done) => {
          releaseHeldWrite = done;
        });
        events.push(`held-write:end:${String(values?.[0])}`);
        return { changes: { changes: 1 } };
      });
    });
    vi.mocked(CapacitorSQLite.deleteDatabase).mockImplementationOnce(async () => {
      events.push('plugin.deleteDatabase');
    });

    const heldWrite = setPreference('uiTheme', 'sepia');
    await enteredHeldWrite;
    const queuedPreResetWrite = setPreference('staleQueued', 'drop');
    const resetDuringWrite = resetLocalDatabase();
    const midResetOpen = openDatabase();

    await Promise.resolve();
    expect(events).toEqual(['held-write:start:uiTheme']);

    releaseHeldWrite();
    await heldWrite;
    await expect(queuedPreResetWrite).rejects.toThrow('Local database connection was reset.');
    await resetDuringWrite;
    await expect(midResetOpen).resolves.toBe(mocks.db);

    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
    expect(events).toEqual([
      'held-write:start:uiTheme',
      'held-write:end:uiTheme',
      'db.close',
      'plugin.deleteDatabase',
      'db.open',
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('requires verified native closure before unlinking, blocks overlapping opens, and retries after rollback or close recovery', async () => {
  const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
  const { openDatabase, resetLocalDatabase } = await import('./database');

  await resetLocalDatabase();
  mocks.reset();
  mocks.setPlatform('android');
  await openDatabase();
  vi.clearAllMocks();

  // 1. Handle close failure prevents plugin deletion and file unlinking, and blocks overlapping openDatabase()
  mocks.db.close
    .mockRejectedValueOnce(new Error('SQLITE_BUSY: unfinalized statements'))
    .mockRejectedValueOnce(new Error('SQLITE_BUSY: still held'));
  await expect(resetLocalDatabase()).rejects.toThrow('SQLITE_BUSY: unfinalized statements');
  expect(CapacitorSQLite.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.deleteAndroidFiles).not.toHaveBeenCalled();

  await expect(openDatabase()).rejects.toThrow('SQLITE_BUSY: still held');
  expect(mocks.sqlite.createConnection).not.toHaveBeenCalled();
  expect(mocks.db.open).not.toHaveBeenCalled();

  // 2. Handle reporting still open after close() also blocks deletion
  mocks.db.isDBOpen.mockResolvedValueOnce({ result: true });
  await expect(resetLocalDatabase()).rejects.toThrow(
    'Native SQLite handle remained open after close.',
  );
  expect(CapacitorSQLite.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.deleteAndroidFiles).not.toHaveBeenCalled();

  // 3. Android "still in transaction" rolls back and retries close(), but unverified plugin registry/open state still blocks fallback unlink
  mocks.db.close
    .mockRejectedValueOnce(new Error('Close: database turnleaf failed to close still in transaction'))
    .mockResolvedValueOnce(undefined);
  vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
    new Error('DeleteDB: SQLiteDatabaseCorruptException'),
  );
  mocks.pluginIsDBOpen.mockResolvedValueOnce({ result: true });

  await expect(resetLocalDatabase()).rejects.toThrow('Native SQLite database turnleaf remained open.');
  expect(mocks.db.rollbackTransaction).toHaveBeenCalledOnce();
  expect(mocks.deleteAndroidFiles).not.toHaveBeenCalled();

  // 4. Registered connection remaining in plugin dictionary also blocks fallback unlink
  vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
    new Error('DeleteDB: SQLiteDatabaseCorruptException'),
  );
  mocks.pluginIsConnection.mockResolvedValueOnce({ result: true });
  await expect(resetLocalDatabase()).rejects.toThrow(
    'Native SQLite connection turnleaf remained registered.',
  );
  expect(mocks.deleteAndroidFiles).not.toHaveBeenCalled();

  // 5. Once native closure is verified, fallback unlink and subsequent open succeed cleanly
  vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
    new Error('No available connection for database turnleaf'),
  );
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.deleteAndroidFiles).toHaveBeenCalledExactlyOnceWith({ database: 'turnleaf' });
  await expect(openDatabase()).resolves.toBe(mocks.db);
});

it('completes interrupted partial deletion on cold restart before opening SQLite on iOS and Android', async () => {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  });
  try {
    // --- iOS partial deletion & cold restart ---
    mocks.reset();
    mocks.setPlatform('ios');
    const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
    const iosDb = await import('./database');
    await iosDb.openDatabase();
    vi.clearAllMocks();

    vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
      new Error('No available connection for database turnleaf'),
    );
    mocks.deleteFilesystemFile.mockImplementation(async ({ path }) => {
      if (path === 'turnleafSQLite.db-wal') {
        throw new Error('IOS_IO_ERR: could not unlink WAL');
      }
    });

    await expect(iosDb.resetLocalDatabase()).rejects.toThrow('IOS_IO_ERR: could not unlink WAL');
    expect(store.get('turnleaf_pending_db_reset_v1')).toBe('turnleaf');

    // Simulate cold restart (fresh module state with durable localStorage marker intact)
    vi.resetModules();
    const restartedIosDb = await import('./database');

    // While WAL unlink still fails, openDatabase() refuses to open the half-deleted DB
    await expect(restartedIosDb.openDatabase()).rejects.toThrow('IOS_IO_ERR: could not unlink WAL');
    expect(mocks.sqlite.createConnection).not.toHaveBeenCalled();
    expect(mocks.db.open).not.toHaveBeenCalled();
    expect(store.get('turnleaf_pending_db_reset_v1')).toBe('turnleaf');

    // Once WAL unlink succeeds, openDatabase() purges all sidecars BEFORE createConnection/db.open
    const iosRestartEvents: string[] = [];
    mocks.closeConnection.mockImplementationOnce(async () => {
      iosRestartEvents.push('plugin.closeConnection');
    });
    mocks.deleteFilesystemFile.mockImplementation(async ({ path }) => {
      iosRestartEvents.push(`unlink:${path}`);
    });
    mocks.sqlite.createConnection.mockImplementationOnce(async () => {
      iosRestartEvents.push('sqlite.createConnection');
      return mocks.db;
    });
    mocks.db.open.mockImplementationOnce(async () => {
      iosRestartEvents.push('db.open');
    });

    await expect(restartedIosDb.openDatabase()).resolves.toBe(mocks.db);
    expect(store.has('turnleaf_pending_db_reset_v1')).toBe(false);
    expect(iosRestartEvents).toEqual([
      'plugin.closeConnection',
      'unlink:turnleafSQLite.db',
      'unlink:turnleafSQLite.db-wal',
      'unlink:turnleafSQLite.db-shm',
      'unlink:turnleafSQLite.db-journal',
      'sqlite.createConnection',
      'db.open',
    ]);

    // --- Android partial deletion & cold restart ---
    vi.clearAllMocks();
    mocks.setPlatform('android');
    vi.mocked(CapacitorSQLite.deleteDatabase).mockRejectedValueOnce(
      new Error('No available connection for database turnleaf'),
    );
    mocks.deleteAndroidFiles.mockRejectedValueOnce(
      new Error('ANDROID_IO_ERR: could not unlink turnleafSQLite.db-wal'),
    );

    await expect(restartedIosDb.resetLocalDatabase()).rejects.toThrow(
      'ANDROID_IO_ERR: could not unlink turnleafSQLite.db-wal',
    );
    expect(store.get('turnleaf_pending_db_reset_v1')).toBe('turnleaf');

    vi.resetModules();
    const restartedAndroidDb = await import('./database');
    const androidRestartEvents: string[] = [];
    mocks.closeConnection.mockImplementationOnce(async () => {
      androidRestartEvents.push('plugin.closeConnection');
    });
    mocks.deleteAndroidFiles.mockImplementationOnce(async ({ database }) => {
      androidRestartEvents.push(`android.unlink:${database}`);
    });
    mocks.sqlite.createConnection.mockImplementationOnce(async () => {
      androidRestartEvents.push('sqlite.createConnection');
      return mocks.db;
    });
    mocks.db.open.mockImplementationOnce(async () => {
      androidRestartEvents.push('db.open');
    });

    await expect(restartedAndroidDb.openDatabase()).resolves.toBe(mocks.db);
    expect(store.has('turnleaf_pending_db_reset_v1')).toBe(false);
    expect(mocks.deleteFilesystemFile).not.toHaveBeenCalled();
    expect(androidRestartEvents).toEqual([
      'plugin.closeConnection',
      'android.unlink:turnleaf',
      'sqlite.createConnection',
      'db.open',
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN and skips pre-existing v8 columns when upgrading from v7', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.setDatabaseVersion(7);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.executeSet.mockClear();
  mocks.db.query
    .mockResolvedValueOnce({ values: [{ journal_mode: 'wal' }] })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'id', type: 'TEXT' },
        { cid: 21, name: 'remote_file_size', type: 'INTEGER' },
        { cid: 22, name: 'downloaded_bytes', type: 'INTEGER' },
      ],
    });

  await openDatabase();

  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    "PRAGMA table_info('books');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(2);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    2,
    [
      'ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;',
      'ALTER TABLE books ADD COLUMN chapter_key TEXT;',
      'PRAGMA user_version = 8;',
    ].join('\n'),
    true,
  );
});

it('skips all ALTER TABLE ADD COLUMN statements and advances user_version when all v8 columns already exist at v7', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.setDatabaseVersion(7);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.executeSet.mockClear();
  mocks.db.query
    .mockResolvedValueOnce({ values: [{ journal_mode: 'wal' }] })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'id', type: 'TEXT' },
        { cid: 21, name: 'remote_file_size', type: 'INTEGER' },
        { cid: 22, name: 'downloaded_bytes', type: 'INTEGER' },
        { cid: 23, name: 'downloaded_pages', type: 'INTEGER' },
        { cid: 24, name: 'chapter_key', type: 'TEXT' },
      ],
    });

  await openDatabase();

  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    "PRAGMA table_info('books');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(2);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(2, 'PRAGMA user_version = 8;', true);
});
