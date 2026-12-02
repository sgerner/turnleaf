import { beforeEach, expect, it, vi } from 'vitest';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import capacitorConfig from '../../../capacitor.config';
import { createTestBook, testServer } from './fixtures/test-records';

const mocks = vi.hoisted(() => {
  let databaseVersion = 8;
  let databaseFileExists = false;
  let dbUrl = '';
  let nativePlatform = true;
  let platform: 'android' | 'ios' | 'web' = 'android';
  function defaultPragmaRows(statement: string): Record<string, unknown>[] {
    if (statement === 'PRAGMA journal_mode = WAL;') return [{ journal_mode: 'wal' }];
    if (statement === 'PRAGMA busy_timeout = 5000;') return [{ timeout: 5000 }];
    if (statement === 'PRAGMA busy_timeout = 100;') return [{ timeout: 100 }];
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      return [{ busy: 0, log: 0, checkpointed: 0 }];
    }
    if (statement === 'PRAGMA journal_mode = DELETE;') return [{ journal_mode: 'delete' }];
    return [];
  }
  const deleteDatabase = vi.fn(async () => undefined);
  const isDatabase = vi.fn(async () => ({ result: databaseFileExists }));
  const deleteFile = vi.fn<(options: { path: string; directory?: string }) => Promise<void>>(
    async () => undefined,
  );
  const executeSet = vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(async () => ({
    changes: { changes: 0 },
  }));
  const db = {
    close: vi.fn(async () => undefined),
    execute: vi.fn<(statements: string, transaction?: boolean) => Promise<capSQLiteChanges>>(
      async () => ({ changes: { changes: 0 } }),
    ),
    executeSet,
    getUrl: vi.fn(async () => ({ url: dbUrl })),
    getVersion: vi.fn(async () => ({ version: databaseVersion })),
    isDBOpen: vi.fn(async () => ({ result: false })),
    open: vi.fn(async () => undefined),
    query: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
    >(async (statement: string) => ({ values: defaultPragmaRows(statement) })),
    rollbackTransaction: vi.fn<() => Promise<capSQLiteChanges>>(async () => ({
      changes: { changes: 0 },
    })),
    run: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ changes: { changes: number } }>
    >(async () => ({ changes: { changes: 1 } })),
  };
  const sqlite = {
    checkConnectionsConsistency: vi.fn(async () => ({ result: true })),
    closeConnection: vi.fn(async () => undefined),
    createConnection: vi.fn(async () => db),
    isConnection: vi.fn(async () => ({ result: false })),
    retrieveConnection: vi.fn(async () => db),
  };
  return {
    db,
    defaultPragmaRows,
    deleteDatabase,
    deleteFile,
    executeSet,
    getPlatform: () => platform,
    isDatabase,
    isNativePlatform: () => nativePlatform,
    reset() {
      databaseVersion = 8;
      databaseFileExists = false;
      dbUrl = '';
      nativePlatform = true;
      platform = 'android';
      vi.clearAllMocks();
      deleteDatabase.mockImplementation(async () => undefined);
      isDatabase.mockImplementation(async () => ({ result: databaseFileExists }));
      deleteFile.mockImplementation(async () => undefined);
      executeSet.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.close.mockImplementation(async () => undefined);
      db.execute.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.getUrl.mockImplementation(async () => ({ url: dbUrl }));
      db.getVersion.mockImplementation(async () => ({ version: databaseVersion }));
      db.isDBOpen.mockImplementation(async () => ({ result: false }));
      db.open.mockImplementation(async () => undefined);
      db.query.mockImplementation(async (statement: string) => ({
        values: defaultPragmaRows(statement),
      }));
      db.rollbackTransaction.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.run.mockImplementation(async () => ({ changes: { changes: 1 } }));
      sqlite.checkConnectionsConsistency.mockImplementation(async () => ({ result: true }));
      sqlite.closeConnection.mockImplementation(async () => undefined);
      sqlite.createConnection.mockImplementation(async () => db);
      sqlite.isConnection.mockImplementation(async () => ({ result: false }));
      sqlite.retrieveConnection.mockImplementation(async () => db);
    },
    setDatabaseFileExists(value: boolean) {
      databaseFileExists = value;
    },
    setDatabaseUrl(value: string) {
      dbUrl = value;
    },
    setDatabaseVersion(version: number) {
      databaseVersion = version;
    },
    setNativePlatform(value: boolean) {
      nativePlatform = value;
      if (!value) platform = 'web';
      else if (platform === 'web') platform = 'android';
    },
    setPlatform(value: 'android' | 'ios' | 'web') {
      platform = value;
    },
    sqlite,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mocks.getPlatform(),
    isNativePlatform: () => mocks.isNativePlatform(),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: {
    Data: 'DATA',
    Documents: 'DOCUMENTS',
  },
  Filesystem: {
    deleteFile: mocks.deleteFile,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: mocks.deleteDatabase,
    isDatabase: mocks.isDatabase,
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

it('enables WAL, NORMAL, and busy_timeout modes once per connection without redundant foreign_keys pragma', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  await openDatabase();
  await openDatabase();

  expect(mocks.db.open).toHaveBeenCalledOnce();
  expect(mocks.db.query.mock.calls).toEqual([
    ['PRAGMA journal_mode = WAL;'],
    ['PRAGMA busy_timeout = 5000;'],
  ]);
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
    'PRAGMA busy_timeout = 5000;',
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

function createGate() {
  let markEntered!: () => void;
  let release!: () => void;
  let fail!: (error: Error) => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { entered, fail, gate, markEntered, release };
}

function stubMemoryStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => void store.delete(key),
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
  return store;
}

it('configures WAL, synchronous mode, and busy timeout outside transactions before migrations', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();
  mocks.setDatabaseVersion(0);

  const events: string[] = [];
  mocks.db.open.mockImplementationOnce(async () => void events.push('open'));
  mocks.db.query.mockImplementation(async (statement: string) => {
    events.push(`query:${statement}`);
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.execute.mockImplementation(async (statement: string, transaction?: boolean) => {
    events.push(transaction ? 'migrate' : `execute:${String(transaction)}:${statement}`);
    return { changes: { changes: 0 } };
  });
  mocks.db.getVersion.mockImplementationOnce(async () => {
    events.push('getVersion');
    return { version: 0 };
  });

  await openDatabase();

  expect(mocks.db.query.mock.calls).toEqual([
    ['PRAGMA journal_mode = WAL;'],
    ['PRAGMA busy_timeout = 5000;'],
    ["PRAGMA table_info('books');"],
    ["PRAGMA table_info('sync_queue');"],
    ["PRAGMA table_info('reading_state');"],
  ]);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(events.slice(0, 6)).toEqual([
    'open',
    'query:PRAGMA journal_mode = WAL;',
    'execute:false:PRAGMA synchronous = NORMAL;',
    'query:PRAGMA busy_timeout = 5000;',
    'getVersion',
    'migrate',
  ]);
});

it('drains queued writes and reverts WAL mode before closing and deleting on reset, even when cleanup queries fail', async () => {
  const { openDatabase, resetLocalDatabase, saveLocalProgress } = await import('./database');
  await openDatabase();
  mocks.reset();

  const events: string[] = [];
  const write = createGate();
  mocks.executeSet.mockImplementationOnce(async () => {
    events.push('write:start');
    write.markEntered();
    await write.gate;
    events.push('write:done');
    return { changes: { changes: 3 } };
  });
  mocks.db.query.mockImplementation(async (statement: string) => {
    events.push(`query:${statement}`);
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.close.mockImplementationOnce(async () => void events.push('close'));
  mocks.deleteDatabase.mockImplementationOnce(async () => void events.push('deleteDatabase'));

  const pendingWrite = saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.4);
  await write.entered;
  const resetting = resetLocalDatabase();
  await Promise.resolve();
  expect(events).toEqual(['write:start']);

  write.release();
  await Promise.all([pendingWrite, resetting]);

  expect(events).toEqual([
    'write:start',
    'write:done',
    'query:PRAGMA busy_timeout = 100;',
    'query:PRAGMA wal_checkpoint(TRUNCATE);',
    'query:PRAGMA journal_mode = DELETE;',
    'close',
    'deleteDatabase',
  ]);
  expect(mocks.deleteDatabase).toHaveBeenCalledExactlyOnceWith({
    database: 'turnleaf',
    readonly: false,
  });

  await openDatabase();
  mocks.reset();
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      throw new Error('database disk image is malformed');
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.query.mock.calls).toEqual([
    ['PRAGMA busy_timeout = 100;'],
    ['PRAGMA wal_checkpoint(TRUNCATE);'],
  ]);
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
});

it('mirrors native SQLite theme and mode preferences to browser localStorage and clears on reset', async () => {
  const store = stubMemoryStorage();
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

it('gates concurrent openDatabase, reads, and writes until resetLocalDatabase finishes deleting', async () => {
  const { getPreferences, openDatabase, resetLocalDatabase, saveLocalProgress } =
    await import('./database');
  await openDatabase();
  mocks.reset();
  mocks.setDatabaseVersion(7);

  const events: string[] = [];
  const checkpoint = createGate();
  const deleting = createGate();

  mocks.sqlite.createConnection.mockImplementation(async () => {
    events.push('createConnection');
    return mocks.db;
  });
  mocks.db.open.mockImplementation(async () => void events.push('open'));
  mocks.db.query.mockImplementation(async (statement: string) => {
    events.push(`query:${statement}`);
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      checkpoint.markEntered();
      await checkpoint.gate;
    }
    if (statement.startsWith('SELECT key, value FROM preferences')) {
      return { values: [{ key: 'uiTheme', value: 'eink' }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.execute.mockImplementation(async (statement: string, transaction?: boolean) => {
    events.push(transaction ? 'migrate' : `execute:${String(transaction)}:${statement}`);
    return { changes: { changes: 0 } };
  });
  mocks.db.getVersion.mockImplementation(async () => {
    events.push('getVersion');
    return { version: 7 };
  });
  mocks.executeSet.mockImplementation(async (tasks: capSQLiteSet[]) => {
    events.push('write');
    return { changes: { changes: tasks.length } };
  });
  mocks.db.close.mockImplementationOnce(async () => void events.push('close'));
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    events.push('deleteDatabase:start');
    deleting.markEntered();
    await deleting.gate;
    events.push('deleteDatabase:done');
  });

  const resetting = resetLocalDatabase();
  await checkpoint.entered;

  const reopenedWhileCheckpointing = openDatabase();
  const savedWhileCheckpointing = saveLocalProgress(
    book,
    readingState.cfi,
    readingState.xpath,
    0.5,
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(events).toEqual([
    'query:PRAGMA busy_timeout = 100;',
    'query:PRAGMA wal_checkpoint(TRUNCATE);',
  ]);

  checkpoint.release();
  await deleting.entered;

  const readWhileDeleting = getPreferences(['uiTheme']);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(mocks.db.open).not.toHaveBeenCalled();
  expect(events).toEqual([
    'query:PRAGMA busy_timeout = 100;',
    'query:PRAGMA wal_checkpoint(TRUNCATE);',
    'query:PRAGMA journal_mode = DELETE;',
    'close',
    'deleteDatabase:start',
  ]);

  deleting.release();
  const [, , prefs] = await Promise.all([
    resetting,
    Promise.all([reopenedWhileCheckpointing, savedWhileCheckpointing]),
    readWhileDeleting,
  ]);

  expect(prefs.get('uiTheme')).toBe('eink');
  expect(events.slice(5)).toEqual([
    'deleteDatabase:done',
    'createConnection',
    'open',
    'query:PRAGMA journal_mode = WAL;',
    'execute:false:PRAGMA synchronous = NORMAL;',
    'query:PRAGMA busy_timeout = 5000;',
    'getVersion',
    "query:PRAGMA table_info('books');",
    'migrate',
    'write',
    'query:SELECT key, value FROM preferences WHERE key IN (?)',
  ]);
});

it('cleans up partially opened connections and avoids returning deleted handles across reset', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  // Case 1: Startup PRAGMA rejects after db.open(); failed open immediately closes partial handle and clears registry, then reset gates a second open.
  const pragmaEvents: string[] = [];
  const pragmaDelete = createGate();
  mocks.db.open.mockImplementation(async () => void pragmaEvents.push('open'));
  mocks.db.query.mockImplementation(async (statement: string) => {
    pragmaEvents.push(`query:${statement}`);
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.execute
    .mockImplementationOnce(async (statement: string) => {
      pragmaEvents.push(`execute:fail:${statement}`);
      throw new Error('pragma synchronous failed');
    })
    .mockImplementation(async (statement: string) => {
      pragmaEvents.push(`execute:${statement}`);
      return { changes: { changes: 0 } };
    });
  mocks.db.close.mockImplementationOnce(async () => void pragmaEvents.push('close'));
  mocks.sqlite.closeConnection.mockImplementationOnce(
    async () => void pragmaEvents.push('closeConnection'),
  );
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    pragmaEvents.push('deleteDatabase:start');
    pragmaDelete.markEntered();
    await pragmaDelete.gate;
    pragmaEvents.push('deleteDatabase:done');
  });

  await expect(openDatabase()).rejects.toThrow('pragma synchronous failed');
  expect(pragmaEvents).toEqual([
    'open',
    'query:PRAGMA journal_mode = WAL;',
    'execute:fail:PRAGMA synchronous = NORMAL;',
    'close',
    'closeConnection',
  ]);
  const pragmaReset = resetLocalDatabase();
  await pragmaDelete.entered;
  const secondOpen = openDatabase();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(pragmaEvents.slice(-3)).toEqual(['close', 'closeConnection', 'deleteDatabase:start']);
  pragmaDelete.release();
  await Promise.all([pragmaReset, secondOpen]);
  expect(pragmaEvents.slice(6)).toEqual([
    'deleteDatabase:done',
    'open',
    'query:PRAGMA journal_mode = WAL;',
    'execute:PRAGMA synchronous = NORMAL;',
    'query:PRAGMA busy_timeout = 5000;',
  ]);

  // Case 2: Migration setup (PRAGMA table_info) or execution rejects while resetLocalDatabase() and openDatabase() wait.
  await resetLocalDatabase();
  mocks.reset();
  mocks.setDatabaseVersion(7);

  const setupEvents: string[] = [];
  const setupQuery = createGate();
  const setupDelete = createGate();
  let tableInfoAttempts = 0;
  mocks.db.open.mockImplementation(async () => void setupEvents.push('open'));
  mocks.db.query.mockImplementation(async (statement: string) => {
    setupEvents.push(`query:${statement}`);
    if (statement === "PRAGMA table_info('books');") {
      tableInfoAttempts += 1;
      if (tableInfoAttempts === 1) {
        setupQuery.markEntered();
        await setupQuery.gate;
      }
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.execute.mockImplementation(async (statement: string, transaction?: boolean) => {
    setupEvents.push(transaction ? 'migrate:ok' : `execute:${statement}`);
    return { changes: { changes: 0 } };
  });
  mocks.db.close.mockImplementationOnce(async () => void setupEvents.push('close'));
  mocks.sqlite.closeConnection.mockImplementationOnce(
    async () => void setupEvents.push('closeConnection'),
  );
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    setupEvents.push('deleteDatabase:start');
    setupDelete.markEntered();
    await setupDelete.gate;
    setupEvents.push('deleteDatabase:done');
  });

  const failingSetupOpen = openDatabase();
  await setupQuery.entered;
  const setupReset = resetLocalDatabase();
  const gatedAfterSetupOpen = openDatabase();
  setupQuery.fail(new Error('table_info setup failed'));
  await expect(failingSetupOpen).rejects.toThrow('table_info setup failed');
  await setupDelete.entered;
  expect(setupEvents.slice(-3)).toEqual(['close', 'closeConnection', 'deleteDatabase:start']);
  setupDelete.release();
  await Promise.all([setupReset, gatedAfterSetupOpen]);
  expect(setupEvents.slice(-3)).toEqual([
    'query:PRAGMA busy_timeout = 5000;',
    "query:PRAGMA table_info('books');",
    'migrate:ok',
  ]);

  await resetLocalDatabase();
  mocks.reset();
  mocks.setDatabaseVersion(7);

  const migrateEvents: string[] = [];
  const migration = createGate();
  const migrateDelete = createGate();
  let migrateAttempts = 0;
  mocks.db.open.mockImplementation(async () => void migrateEvents.push('open'));
  mocks.db.query.mockImplementation(async (statement: string) => {
    migrateEvents.push(`query:${statement}`);
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.execute.mockImplementation(async (statement: string, transaction?: boolean) => {
    if (!transaction) {
      migrateEvents.push(`execute:${statement}`);
      return { changes: { changes: 0 } };
    }
    migrateAttempts += 1;
    if (migrateAttempts === 1) {
      migrateEvents.push('migrate:fail:start');
      migration.markEntered();
      await migration.gate;
      return { changes: { changes: 0 } };
    }
    migrateEvents.push('migrate:ok');
    return { changes: { changes: 2 } };
  });
  mocks.db.close.mockImplementationOnce(async () => void migrateEvents.push('close'));
  mocks.sqlite.closeConnection.mockImplementationOnce(
    async () => void migrateEvents.push('closeConnection'),
  );
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    migrateEvents.push('deleteDatabase:start');
    migrateDelete.markEntered();
    await migrateDelete.gate;
    migrateEvents.push('deleteDatabase:done');
  });

  const failingOpen = openDatabase();
  await migration.entered;
  const concurrentReset = resetLocalDatabase();
  const gatedOpen = openDatabase();
  migration.fail(new Error('migration 8 failed'));
  await expect(failingOpen).rejects.toThrow('migration 8 failed');
  await migrateDelete.entered;
  expect(migrateEvents.slice(-3)).toEqual(['close', 'closeConnection', 'deleteDatabase:start']);
  migrateDelete.release();
  await Promise.all([concurrentReset, gatedOpen]);
  expect(migrateEvents.slice(-3)).toEqual([
    'query:PRAGMA busy_timeout = 5000;',
    "query:PRAGMA table_info('books');",
    'migrate:ok',
  ]);

  // Case 3: In-flight openDatabase() that resolves as reset begins reopens instead of returning deleted handle.
  await resetLocalDatabase();
  mocks.reset();
  const firstVersion = createGate();
  const handleDelete = createGate();
  const makeDb = (onVersion?: () => Promise<void>) => ({
    ...mocks.db,
    close: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ changes: { changes: 0 } })),
    executeSet: vi.fn(async (tasks: capSQLiteSet[]) => ({ changes: { changes: tasks.length } })),
    getVersion: vi.fn(async () => {
      await onVersion?.();
      return { version: 8 };
    }),
    open: vi.fn(async () => undefined),
    query: vi.fn(async (statement: string) => ({ values: mocks.defaultPragmaRows(statement) })),
    run: vi.fn(async () => ({ changes: { changes: 1 } })),
  });
  const firstDb = makeDb(async () => {
    firstVersion.markEntered();
    await firstVersion.gate;
  });
  const secondDb = makeDb();
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    handleDelete.markEntered();
    await handleDelete.gate;
  });
  mocks.sqlite.createConnection.mockResolvedValueOnce(firstDb).mockResolvedValueOnce(secondDb);

  const inFlightOpen = openDatabase();
  await firstVersion.entered;
  const handleReset = resetLocalDatabase();
  firstVersion.release();
  await handleDelete.entered;
  expect(firstDb.close).toHaveBeenCalledOnce();
  expect(secondDb.open).not.toHaveBeenCalled();
  handleDelete.release();
  const [, resolvedDb] = await Promise.all([handleReset, inFlightOpen]);
  expect(resolvedDb).toBe(secondDb);
});

it('drops superseded pre-reset writes and orphan post-clear progress while preserving post-reset writes', async () => {
  const store = stubMemoryStorage();
  try {
    const dbModule = await import('./database');
    const { BOOT_THEME_STORAGE_KEY, clearBootThemeCache } = await import('../themes/themes');
    await dbModule.resetLocalDatabase();
    mocks.reset();

    const firstOpen = createGate();
    const firstDelete = createGate();
    const makeConn = (pauseOpen?: boolean) => ({
      ...mocks.db,
      close: vi.fn(async () => undefined),
      execute: vi.fn(async () => ({ changes: { changes: 0 } })),
      executeSet: vi.fn(async (tasks: capSQLiteSet[]) => ({
        changes: { changes: tasks.length },
      })),
      getVersion: vi.fn(async () => {
        if (pauseOpen) {
          firstOpen.markEntered();
          await firstOpen.gate;
        }
        return { version: 8 };
      }),
      open: vi.fn(async () => undefined),
      query: vi.fn(async (statement: string) => ({ values: mocks.defaultPragmaRows(statement) })),
      run: vi.fn(async (_statement: string, _values?: unknown[]) => ({
        changes: { changes: 1 },
      })),
    });
    const preResetDb = makeConn(true);
    const postResetDb = makeConn(false);
    mocks.sqlite.createConnection
      .mockResolvedValueOnce(preResetDb)
      .mockResolvedValueOnce(postResetDb);
    mocks.deleteDatabase.mockImplementationOnce(async () => {
      firstDelete.markEntered();
      await firstDelete.gate;
    });

    const staleServer = {
      ...testServer,
      id: 'stale-server',
      displayName: 'Stale',
      baseUrl: 'https://stale.example.com',
      credentialRef: 'cred-stale',
    };
    const freshServer = { ...staleServer, id: 'fresh-server', displayName: 'Fresh' };
    const freshBook = { ...book, id: 'fresh-server:1:10', serverId: freshServer.id };

    const staleOps = Promise.all([
      dbModule.saveServer(staleServer),
      dbModule.saveLocalProgress(book, 'stale-cfi', '/stale', 0.4),
      dbModule.setPreferences(new Map([['uiTheme', 'eink']])),
    ]);
    await firstOpen.entered;

    const resetAndFreshOps = Promise.all([
      dbModule.resetLocalDatabase(),
      dbModule.saveServer(freshServer),
      dbModule.reconcileBooks(freshServer.id, [freshBook]),
      dbModule.saveLocalProgress(freshBook, 'fresh-cfi', '/fresh', 0.6),
    ]);
    firstOpen.release();
    await firstDelete.entered;
    firstDelete.release();
    await Promise.all([staleOps, resetAndFreshOps]);

    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
    expect(postResetDb.run).toHaveBeenCalledOnce();
    expect(postResetDb.run.mock.calls[0]?.[1]?.[0]).toBe('fresh-server');
    expect(JSON.stringify(postResetDb.executeSet.mock.calls)).not.toContain('stale-cfi');
    expect(JSON.stringify(postResetDb.executeSet.mock.calls)).toContain('fresh-cfi');

    // Browser storage path: interleaving progress writes with clear() / removeServer / reset leaves no orphan rows.
    mocks.setNativePlatform(false);
    const staleBook = { ...book, serverId: staleServer.id };
    await dbModule.saveServer(staleServer);
    await dbModule.reconcileBooks(staleServer.id, [staleBook]);
    await dbModule.saveLocalProgress(staleBook, 'stale-cfi', '/stale', 0.3);
    await dbModule.setPreferences(new Map([['uiTheme', 'eink']]));

    await dbModule.removeServer(staleServer.id);
    clearBootThemeCache();
    await dbModule.saveLocalProgress(staleBook, 'orphan-cfi', '/orphan', 0.8);
    await dbModule.markBookCompleted(staleBook);
    expect(await dbModule.getReadingState(book.id)).toBeNull();
    expect(await dbModule.getPendingSync(staleServer.id)).toEqual([]);
    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);

    window.localStorage.clear();
    await dbModule.saveLocalProgress(staleBook, 'after-clear', '/clear', 0.5);
    await dbModule.saveServer(freshServer);
    await dbModule.reconcileBooks(freshServer.id, [freshBook]);
    await dbModule.saveLocalProgress(freshBook, 'kept-cfi', '/kept', 0.7);
    expect(await dbModule.getReadingState(book.id)).toBeNull();
    expect(await dbModule.getReadingState(freshBook.id)).toMatchObject({ cfi: 'kept-cfi' });

    await dbModule.resetLocalDatabase();
    expect(await dbModule.getServer()).toBeNull();
    expect(await dbModule.getReadingState(freshBook.id)).toBeNull();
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
    .mockResolvedValueOnce({ values: [{ timeout: 5000 }] })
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
    'PRAGMA busy_timeout = 5000;',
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
    .mockResolvedValueOnce({ values: [{ timeout: 5000 }] })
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
    'PRAGMA busy_timeout = 5000;',
    "PRAGMA table_info('books');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(2);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(2, 'PRAGMA user_version = 8;', true);
});

it('returns false from native saveRemoteProgress when the target book has vanished and zero rows are written', async () => {
  const { saveRemoteProgress } = await import('./database');
  await openAndClearMocks();

  const remote = {
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    pageNum: 42,
    bookScrollId: '/vanished',
    lastModifiedUtc: '2026-01-02T00:00:00.000Z',
  };

  mocks.db.query.mockResolvedValue({ values: [] });
  mocks.executeSet.mockResolvedValueOnce({ changes: { changes: 0 } });
  await expect(saveRemoteProgress(book, remote, null)).resolves.toBe(false);

  mocks.executeSet.mockResolvedValueOnce({ changes: { changes: 2 } });
  await expect(saveRemoteProgress(book, remote, null)).resolves.toBe(true);
});

it('cleans up failed startup handles deterministically without reset and succeeds on subsequent retry', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  const makeAttemptDb = (label: string, failStep?: 'wal' | 'busy' | 'migrate') => ({
    ...mocks.db,
    label,
    close: vi.fn(async () => undefined),
    open: vi.fn(async () => undefined),
    getVersion: vi.fn(async () => ({ version: 7 })),
    query: vi.fn(async (statement: string) => {
      if (failStep === 'wal' && statement === 'PRAGMA journal_mode = WAL;') {
        return { values: [{ journal_mode: 'delete' }] };
      }
      if (failStep === 'busy' && statement === 'PRAGMA busy_timeout = 5000;') {
        throw new Error('busy_timeout failed');
      }
      return { values: mocks.defaultPragmaRows(statement) };
    }),
    execute: vi.fn(async (_statement: string, transaction?: boolean) => {
      if (failStep === 'migrate' && transaction) {
        throw new Error('migration v8 failed');
      }
      return { changes: { changes: 0 } };
    }),
  });

  const walRefusedDb = makeAttemptDb('wal-refused', 'wal');
  const busyFailedDb = makeAttemptDb('busy-failed', 'busy');
  const migrateFailedDb = makeAttemptDb('migrate-failed', 'migrate');
  const healthyDb = makeAttemptDb('healthy');

  mocks.sqlite.createConnection
    .mockResolvedValueOnce(walRefusedDb)
    .mockResolvedValueOnce(busyFailedDb)
    .mockResolvedValueOnce(migrateFailedDb)
    .mockResolvedValueOnce(healthyDb);

  await expect(openDatabase()).rejects.toThrow('SQLite refused WAL journal mode');
  expect(walRefusedDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(1);

  await expect(openDatabase()).rejects.toThrow('busy_timeout failed');
  expect(busyFailedDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(2);

  await expect(openDatabase()).rejects.toThrow('migration v8 failed');
  expect(migrateFailedDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(3);

  const resolved = await openDatabase();
  expect(resolved).toBe(healthyDb);
  expect(healthyDb.close).not.toHaveBeenCalled();
  expect(await openDatabase()).toBe(healthyDb);
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(4);
});

it('verifies checkpoint busy status, refused journal_mode transitions, missing native connections, and iOS sidecar cleanup on reset', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  // 1. Transient busy checkpoint followed by transient refused journal_mode recovers on retry.
  await openDatabase();
  mocks.reset();
  let checkpointCalls = 0;
  let deleteModeCalls = 0;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      checkpointCalls += 1;
      return checkpointCalls === 1
        ? { values: [{ busy: 1, log: 4, checkpointed: 2 }] }
        : { values: [{ busy: 0, log: 4, checkpointed: 4 }] };
    }
    if (statement === 'PRAGMA journal_mode = DELETE;') {
      deleteModeCalls += 1;
      return deleteModeCalls === 1
        ? { values: [{ journal_mode: 'wal' }] }
        : { values: [{ journal_mode: 'delete' }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(checkpointCalls).toBe(3);
  expect(deleteModeCalls).toBe(2);
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();

  // 2. Persistent checkpoint busy preserves handle + refusal state across consecutive resets without unlinking.
  await openDatabase();
  mocks.reset();
  let readerPinned = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      return readerPinned
        ? { values: [{ busy: 1, log: 3, checkpointed: 0 }] }
        : { values: [{ busy: 0, log: 3, checkpointed: 3 }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await expect(resetLocalDatabase()).rejects.toThrow('WAL checkpoint busy or incomplete');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  await expect(resetLocalDatabase()).rejects.toThrow('WAL checkpoint busy or incomplete');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  readerPinned = false;
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();

  // 3. Persistent refused journal_mode=DELETE transition also preserves handle across repeated resets before deleteDatabase.
  await openDatabase();
  mocks.reset();
  let refuseDeleteMode = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA journal_mode = DELETE;') {
      return refuseDeleteMode
        ? { values: [{ journal_mode: 'wal' }] }
        : { values: [{ journal_mode: 'delete' }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  const queuedRefusals = await Promise.allSettled([resetLocalDatabase(), resetLocalDatabase()]);
  expect(queuedRefusals).toEqual([
    expect.objectContaining({
      status: 'rejected',
      reason: expect.objectContaining({
        message: expect.stringContaining('SQLite refused journal_mode=DELETE'),
      }),
    }),
    expect.objectContaining({
      status: 'rejected',
      reason: expect.objectContaining({
        message: expect.stringContaining('SQLite refused journal_mode=DELETE'),
      }),
    }),
  ]);
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  refuseDeleteMode = false;
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();

  // 4. Already-closed Android _db handle returning empty selectSQL values=[] probes on-disk DB when present before deleteDatabase.
  await openDatabase();
  mocks.reset();
  mocks.setDatabaseFileExists(true);
  let emptyFirstQuery = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);' && emptyFirstQuery) {
      emptyFirstQuery = false;
      return { values: [] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.open).toHaveBeenCalledOnce();
  expect(mocks.db.close).toHaveBeenCalledTimes(2);
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();

  // 5. Cold-boot / post-close iOS reset registers missing RW_turnleaf connection and removes -wal/-shm/-journal/backup- sidecars.
  mocks.reset();
  mocks.setPlatform('ios');
  mocks.deleteDatabase
    .mockRejectedValueOnce(new Error('Connection to turnleaf not available'))
    .mockResolvedValueOnce(undefined);
  mocks.deleteFile.mockImplementation(async ({ path }) => {
    if (path === 'turnleafSQLite.db-journal') {
      throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
    }
  });

  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.sqlite.createConnection).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledTimes(2);
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledOnce();
  expect(mocks.deleteFile.mock.calls).toEqual([
    [{ path: 'turnleafSQLite.db-wal', directory: 'DOCUMENTS' }],
    [{ path: 'turnleafSQLite.db-shm', directory: 'DOCUMENTS' }],
    [{ path: 'turnleafSQLite.db-journal', directory: 'DOCUMENTS' }],
    [{ path: 'backup-turnleafSQLite.db', directory: 'DOCUMENTS' }],
  ]);
});

it('verifies cold-reset WAL locks and recovers from Android/iOS open-level corruption with locked-file retries and sidecar cleanup', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  // 1. Cold reset with an existing on-disk DB probes WAL transition and refuses consecutive resets while reader is pinned.
  mocks.setDatabaseFileExists(true);
  mocks.setDatabaseUrl('file:///data/user/0/com.turnleaf.app/databases/turnleafSQLite.db');
  let coldPinned = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      return coldPinned
        ? { values: [{ busy: 1, log: 2, checkpointed: 1 }] }
        : { values: [{ busy: 0, log: 2, checkpointed: 2 }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await expect(resetLocalDatabase()).rejects.toThrow('WAL checkpoint busy or incomplete');
  await expect(resetLocalDatabase()).rejects.toThrow('WAL checkpoint busy or incomplete');
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.deleteFile).not.toHaveBeenCalled();

  coldPinned = false;
  let transientPluginLocks = 2;
  mocks.deleteDatabase.mockImplementation(async () => {
    if (transientPluginLocks > 0) {
      transientPluginLocks -= 1;
      throw new Error('Failed in deleteDB Failed in deleteDB ');
    }
  });
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.deleteDatabase).toHaveBeenCalledTimes(3);

  // 2. Open-level corruption on Android and iOS bypasses Database.deleteDB's reopen trap, retries locked unlinks, and cleans all sidecars.
  for (const [platform, dbUrl, openError] of [
    [
      'android',
      'file:///data/user/0/com.turnleaf.app/databases/turnleafSQLite.db',
      'Error in creating the database file is not a database (code 26 SQLITE_NOTADB)',
    ],
    [
      'ios',
      'file:///var/mobile/Containers/Data/Application/APP/Documents/turnleafSQLite.db',
      'Failed in openOrCreateDatabase Cannot open the DB',
    ],
  ] as const) {
    mocks.reset();
    mocks.setPlatform(platform);
    mocks.setDatabaseFileExists(true);
    mocks.setDatabaseUrl(dbUrl);
    mocks.db.open.mockRejectedValue(new Error(openError));
    mocks.deleteDatabase.mockRejectedValue(new Error(`Failed in deleteDB ${openError}`));

    const transientLockCounts = new Map<string, number>([
      [dbUrl, 2],
      [`${dbUrl}-wal`, 1],
    ]);
    mocks.deleteFile.mockImplementation(async ({ path }) => {
      const remaining = transientLockCounts.get(path) ?? 0;
      if (remaining > 0) {
        transientLockCounts.set(path, remaining - 1);
        throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${path}'`), {
          code: 'EBUSY',
        });
      }
      if (path.endsWith('-journal')) {
        throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
      }
    });

    await expect(openDatabase()).rejects.toThrow(openError);
    await expect(resetLocalDatabase()).resolves.toBeUndefined();
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();

    const parentUrl = dbUrl.slice(0, dbUrl.lastIndexOf('/'));
    expect(new Set(mocks.deleteFile.mock.calls.map(([arg]) => arg.path))).toEqual(
      new Set([
        dbUrl,
        `${dbUrl}-wal`,
        `${dbUrl}-shm`,
        `${dbUrl}-journal`,
        `${parentUrl}/backup-turnleafSQLite.db`,
      ]),
    );
    expect(mocks.deleteFile.mock.calls.filter(([arg]) => arg.path === dbUrl)).toHaveLength(3);
    expect(mocks.deleteFile.mock.calls.filter(([arg]) => arg.path === `${dbUrl}-wal`)).toHaveLength(
      2,
    );
  }

  // 3. Persistent locked file errors surface deterministically after bounded retries.
  mocks.reset();
  mocks.setPlatform('android');
  mocks.setDatabaseFileExists(true);
  mocks.setDatabaseUrl('file:///data/user/0/com.turnleaf.app/databases/turnleafSQLite.db');
  mocks.db.open.mockRejectedValue(new Error('SQLITE_CORRUPT: database disk image is malformed'));
  mocks.deleteFile.mockRejectedValue(
    Object.assign(new Error('EBUSY: permanently locked'), { code: 'EBUSY' }),
  );
  await expect(resetLocalDatabase()).rejects.toThrow('EBUSY: permanently locked');
  expect(mocks.deleteFile).toHaveBeenCalledTimes(3);
});

it('requires confirmed native close before direct corrupt-database unlink across Android and iOS with close retry and sidecar cleanup', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  for (const [platform, dbUrl, openError] of [
    [
      'android',
      'file:///data/user/0/com.turnleaf.app/databases/turnleafSQLite.db',
      'Error in creating the database file is not a database (code 26 SQLITE_NOTADB)',
    ],
    [
      'ios',
      'file:///var/mobile/Containers/Data/Application/APP/Documents/turnleafSQLite.db',
      'Failed in openOrCreateDatabase Cannot open the DB',
    ],
  ] as const) {
    const parentUrl = dbUrl.slice(0, dbUrl.lastIndexOf('/'));
    const expectedCompanionTargets = new Set([
      dbUrl,
      `${dbUrl}-wal`,
      `${dbUrl}-shm`,
      `${dbUrl}-journal`,
      `${parentUrl}/backup-turnleafSQLite.db`,
    ]);

    // 1. Warm corrupt activeDb: persistent close failure and unconfirmed isDBOpen block unlink; retry confirms close & cleans sidecars.
    mocks.reset();
    mocks.setPlatform(platform);
    mocks.setDatabaseFileExists(true);
    mocks.setDatabaseUrl(dbUrl);

    let handleOpen = false;
    let registered = false;
    let inTransaction = platform === 'android';
    let remainingCloseFailures = 5;
    let remainingCloseConnFailures = 0;

    mocks.sqlite.createConnection.mockImplementation(async () => {
      registered = true;
      return mocks.db;
    });
    mocks.sqlite.isConnection.mockImplementation(async () => ({ result: registered }));
    mocks.sqlite.checkConnectionsConsistency.mockImplementation(async () => ({
      result: registered,
    }));
    mocks.db.open.mockImplementation(async () => {
      handleOpen = true;
    });
    mocks.db.isDBOpen.mockImplementation(async () => ({ result: handleOpen }));
    mocks.db.rollbackTransaction.mockImplementation(async () => {
      inTransaction = false;
      return { changes: { changes: 0 } };
    });
    mocks.db.close.mockImplementation(async () => {
      if (inTransaction) {
        throw new Error('Close: database turnleaf failed to close still in transaction');
      }
      if (remainingCloseFailures > 0) {
        remainingCloseFailures -= 1;
        throw new Error('Failed in close : Error: closing the database rc: 5');
      }
      handleOpen = false;
    });
    mocks.sqlite.closeConnection.mockImplementation(async () => {
      if (remainingCloseConnFailures > 0) {
        remainingCloseConnFailures -= 1;
        throw new Error('CloseConnection: Failed in close : database busy');
      }
      if (handleOpen) {
        await mocks.db.close();
      }
      registered = false;
    });
    mocks.deleteFile.mockImplementation(async ({ path }) => {
      if (handleOpen || registered) {
        throw new Error(`Unlink attempted while handle live for ${path}`);
      }
    });

    await openDatabase();
    mocks.db.query.mockImplementation(async (statement: string) => {
      if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
        throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      }
      return { values: mocks.defaultPragmaRows(statement) };
    });

    await expect(resetLocalDatabase()).rejects.toThrow('Failed in close');
    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();
    if (platform === 'android') {
      expect(mocks.db.rollbackTransaction).toHaveBeenCalledOnce();
    }

    // Even if close() resolves without throwing, isDBOpen() remaining true still blocks direct unlink.
    mocks.db.close.mockImplementationOnce(async () => undefined);
    mocks.db.close.mockImplementationOnce(async () => undefined);
    mocks.db.close.mockImplementationOnce(async () => undefined);
    await expect(resetLocalDatabase()).rejects.toThrow(
      'Native SQLite connection remained open after close().',
    );
    expect(mocks.deleteFile).not.toHaveBeenCalled();

    // Transient close + closeConnection failures succeed on retry and unlink .db + all sidecars only after close is confirmed.
    remainingCloseFailures = 2;
    remainingCloseConnFailures = 1;
    await expect(resetLocalDatabase()).resolves.toBeUndefined();
    expect(handleOpen).toBe(false);
    expect(registered).toBe(false);
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();
    expect(new Set(mocks.deleteFile.mock.calls.map(([arg]) => arg.path))).toEqual(
      expectedCompanionTargets,
    );

    // 2. Cold probeDb open-level corruption: persistent close failure blocks unlink; retry confirms close & cleans sidecars.
    mocks.reset();
    mocks.setPlatform(platform);
    mocks.setDatabaseFileExists(true);
    mocks.setDatabaseUrl(dbUrl);
    handleOpen = false;
    registered = false;
    remainingCloseFailures = 5;
    remainingCloseConnFailures = 5;

    mocks.sqlite.createConnection.mockImplementation(async () => {
      registered = true;
      return mocks.db;
    });
    mocks.sqlite.isConnection.mockImplementation(async () => ({ result: registered }));
    mocks.sqlite.checkConnectionsConsistency.mockImplementation(async () => ({
      result: registered,
    }));
    mocks.db.open.mockImplementation(async () => {
      handleOpen = true;
      throw new Error(openError);
    });
    mocks.db.isDBOpen.mockImplementation(async () => ({ result: handleOpen }));
    mocks.db.close.mockImplementation(async () => {
      if (remainingCloseFailures > 0) {
        remainingCloseFailures -= 1;
        throw new Error('Failed in database close: unable to close due to unfinalized statements');
      }
      handleOpen = false;
    });
    mocks.sqlite.closeConnection.mockImplementation(async () => {
      if (remainingCloseConnFailures > 0) {
        remainingCloseConnFailures -= 1;
        throw new Error('Failed in closeConnection: native handle busy');
      }
      if (handleOpen) {
        await mocks.db.close();
      }
      registered = false;
    });
    mocks.deleteFile.mockImplementation(async ({ path }) => {
      if (handleOpen || registered) {
        throw new Error(`Unlink attempted while handle live for ${path}`);
      }
    });

    await expect(resetLocalDatabase()).rejects.toThrow('Failed in database close');
    expect(mocks.deleteFile).not.toHaveBeenCalled();

    remainingCloseFailures = 1;
    remainingCloseConnFailures = 1;
    await expect(resetLocalDatabase()).resolves.toBeUndefined();
    expect(handleOpen).toBe(false);
    expect(registered).toBe(false);
    expect(new Set(mocks.deleteFile.mock.calls.map(([arg]) => arg.path))).toEqual(
      expectedCompanionTargets,
    );

    // 3. deleteDatabaseViaPluginWithRetry corruption fallback: persistent close failure blocks unlink; retry confirms close & cleans sidecars.
    mocks.reset();
    mocks.setPlatform(platform);
    mocks.setDatabaseFileExists(false);
    mocks.setDatabaseUrl(platform === 'ios' ? '' : dbUrl);
    handleOpen = false;
    registered = false;
    remainingCloseFailures = 5;
    remainingCloseConnFailures = 0;

    mocks.sqlite.createConnection.mockImplementation(async () => {
      registered = true;
      return mocks.db;
    });
    mocks.sqlite.isConnection.mockImplementation(async () => ({ result: registered }));
    mocks.sqlite.checkConnectionsConsistency.mockImplementation(async () => ({
      result: registered,
    }));
    mocks.db.isDBOpen.mockImplementation(async () => ({ result: handleOpen }));
    mocks.db.close.mockImplementation(async () => {
      if (remainingCloseFailures > 0) {
        remainingCloseFailures -= 1;
        throw new Error('Failed in database close: handle still busy');
      }
      handleOpen = false;
    });
    mocks.sqlite.closeConnection.mockImplementation(async () => {
      if (handleOpen) {
        await mocks.db.close();
      }
      registered = false;
    });
    mocks.deleteDatabase.mockImplementation(async () => {
      if (!registered) {
        throw new Error(
          platform === 'ios'
            ? 'Connection to turnleaf not available'
            : 'No available connection for database turnleaf',
        );
      }
      handleOpen = true;
      throw new Error(`Failed in deleteDB ${openError}`);
    });
    mocks.deleteFile.mockImplementation(async ({ path }) => {
      if (handleOpen || registered) {
        throw new Error(`Unlink attempted while handle live for ${path}`);
      }
    });

    await expect(resetLocalDatabase()).rejects.toThrow('Failed in database close');
    expect(mocks.deleteFile).not.toHaveBeenCalled();

    remainingCloseFailures = 1;
    await expect(resetLocalDatabase()).resolves.toBeUndefined();
    expect(handleOpen).toBe(false);
    expect(registered).toBe(false);
    if (platform === 'ios') {
      expect(mocks.deleteFile.mock.calls).toEqual([
        [{ path: 'turnleafSQLite.db', directory: 'DOCUMENTS' }],
        [{ path: 'turnleafSQLite.db-wal', directory: 'DOCUMENTS' }],
        [{ path: 'turnleafSQLite.db-shm', directory: 'DOCUMENTS' }],
        [{ path: 'turnleafSQLite.db-journal', directory: 'DOCUMENTS' }],
        [{ path: 'backup-turnleafSQLite.db', directory: 'DOCUMENTS' }],
      ]);
    } else {
      expect(new Set(mocks.deleteFile.mock.calls.map(([arg]) => arg.path))).toEqual(
        expectedCompanionTargets,
      );
    }
  }
});
