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
  const { resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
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
  mocks.db.query.mockImplementation(async (statement: string, values?: unknown[]) => {
    if (statement.startsWith('PRAGMA ')) {
      return { values: mocks.defaultPragmaRows(statement) };
    }
    return {
      values: (values ?? [])
        .map((key) => String(key))
        .filter((key) => stored.has(key))
        .map((key) => ({ key, value: stored.get(key)! })),
    };
  });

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
  mocks.db.query.mockResolvedValueOnce({ values: [] });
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
  mocks.db.query.mockRejectedValue(new Error('database disk image is malformed'));
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.query.mock.calls).toEqual([['PRAGMA wal_checkpoint(TRUNCATE);']]);
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
});

it('waits for native close before deletion and keeps reset retryable when close fails', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await openDatabase();
  mocks.reset();

  const close = createGate();
  mocks.db.close.mockImplementationOnce(async () => {
    close.markEntered();
    await close.gate;
    throw new Error('native SQLite close failed');
  });
  mocks.db.isDBOpen.mockImplementationOnce(async () => ({ result: true }));

  const resetting = resetLocalDatabase();
  await close.entered;
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  close.fail(new Error('native SQLite close failed'));
  await expect(resetting).rejects.toThrow('Could not reset local storage');
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  mocks.db.close.mockImplementationOnce(async () => undefined);
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.close).toHaveBeenCalledTimes(2);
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
  expect(events).toEqual(['query:PRAGMA wal_checkpoint(TRUNCATE);']);

  checkpoint.release();
  await deleting.entered;

  const readWhileDeleting = getPreferences(['uiTheme']);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(mocks.db.open).not.toHaveBeenCalled();
  expect(events).toEqual([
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
  expect(events.slice(4)).toEqual([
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

it('serializes resetLocalDatabase and new-generation opens/writes through one lifecycle gate while deletion is paused', async () => {
  const { getPreferences, openDatabase, resetLocalDatabase, saveLocalProgress, setPreferences } =
    await import('./database');
  await openDatabase();
  mocks.reset();

  const events: string[] = [];
  let releaseWrite!: () => void;
  let markWriteStarted!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    markWriteStarted = resolve;
  });
  let releaseDelete!: () => void;
  let markDeleteStarted!: () => void;
  const deleteStarted = new Promise<void>((resolve) => {
    markDeleteStarted = resolve;
  });

  const makeConn = (label: string) => ({
    ...mocks.db,
    close: vi.fn(async () => void events.push(`${label}:close`)),
    execute: vi.fn<(statements: string, transaction?: boolean) => Promise<capSQLiteChanges>>(
      async (statement, transaction) => {
        events.push(`${label}:execute:${String(transaction)}:${statement}`);
        return { changes: { changes: 0 } };
      },
    ),
    executeSet: vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(async (tasks) => {
      events.push(`${label}:executeSet`);
      return { changes: { changes: tasks.length } };
    }),
    getVersion: vi.fn(async () => {
      events.push(`${label}:getVersion`);
      return { version: 8 };
    }),
    open: vi.fn(async () => void events.push(`${label}:open`)),
    query: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
    >(async (statement, values) => {
      events.push(`${label}:query:${statement}`);
      if (statement.startsWith('SELECT key, value FROM preferences')) {
        return {
          values: (values ?? []).map((key) => ({ key: String(key), value: `db:${String(key)}` })),
        };
      }
      return { values: mocks.defaultPragmaRows(statement) };
    }),
    run: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ changes: { changes: number } }>
    >(async (_statement, values) => {
      events.push(`${label}:run:${JSON.stringify(values?.filter((_, idx) => idx % 3 < 2))}`);
      return { changes: { changes: 1 } };
    }),
  });

  // Start an in-flight write on the active pre-reset connection, then trigger resetLocalDatabase
  mocks.executeSet.mockImplementationOnce(async () => {
    events.push('old:write:start');
    markWriteStarted();
    await new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    events.push('old:write:done');
    return { changes: { changes: 3 } };
  });
  mocks.db.query.mockImplementation(async (statement: string) => {
    events.push(`old:query:${statement}`);
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.db.close.mockImplementationOnce(async () => void events.push('old:close'));
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    events.push('deleteDatabase:start');
    markDeleteStarted();
    await new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    events.push('deleteDatabase:done');
  });

  const freshDb = makeConn('recreated');
  mocks.sqlite.createConnection.mockImplementation(async () => {
    events.push('recreated:createConnection');
    return freshDb;
  });

  const inFlightPreResetWrite = saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.25);
  await writeStarted;
  const resetting = resetLocalDatabase();
  await Promise.resolve();
  expect(events).toEqual(['old:write:start']);

  releaseWrite();
  await inFlightPreResetWrite;
  await deleteStarted;

  expect(events).toEqual([
    'old:write:start',
    'old:write:done',
    'old:query:PRAGMA wal_checkpoint(TRUNCATE);',
    'old:query:PRAGMA journal_mode = DELETE;',
    'old:close',
    'deleteDatabase:start',
  ]);

  // While deletion is paused, start new-generation opens, coalesced preference writes, progress writes, and reads
  let openSettled = false;
  let prefSettled = false;
  let progressSettled = false;
  let readSettled = false;

  const reopenDuringDelete = openDatabase().then((db) => {
    openSettled = true;
    return db;
  });
  const prefWrite1 = setPreferences(new Map([['uiTheme', 'fennec']])).then(() => {
    prefSettled = true;
  });
  const prefWrite2 = setPreferences(new Map([['uiMode', 'dark']]));
  const progressDuringDelete = saveLocalProgress(
    book,
    readingState.cfi,
    readingState.xpath,
    0.75,
  ).then(() => {
    progressSettled = true;
  });
  const readDuringDelete = getPreferences(['uiTheme', 'uiMode']).then((values) => {
    readSettled = true;
    return values;
  });

  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(openSettled).toBe(false);
  expect(prefSettled).toBe(false);
  expect(progressSettled).toBe(false);
  expect(readSettled).toBe(false);
  expect(mocks.sqlite.createConnection).not.toHaveBeenCalled();
  expect(freshDb.open).not.toHaveBeenCalled();
  expect(freshDb.run).not.toHaveBeenCalled();
  expect(freshDb.executeSet).not.toHaveBeenCalled();

  releaseDelete();
  const [, resolvedConn, , , readPrefs] = await Promise.all([
    resetting,
    reopenDuringDelete,
    prefWrite1,
    prefWrite2,
    readDuringDelete,
    progressDuringDelete,
  ]);

  expect(resolvedConn).toBe(freshDb);
  expect(freshDb.open).toHaveBeenCalledOnce();
  expect(freshDb.run).toHaveBeenCalledOnce();
  expect(freshDb.executeSet).toHaveBeenCalledOnce();
  expect(readPrefs).toEqual(
    new Map([
      ['uiTheme', 'db:uiTheme'],
      ['uiMode', 'db:uiMode'],
    ]),
  );
  expect(events.slice(6)).toEqual([
    'deleteDatabase:done',
    'recreated:createConnection',
    'recreated:open',
    'recreated:query:PRAGMA journal_mode = WAL;',
    'recreated:execute:false:PRAGMA synchronous = NORMAL;',
    'recreated:query:PRAGMA busy_timeout = 5000;',
    'recreated:getVersion',
    'recreated:run:["uiTheme","fennec","uiMode","dark"]',
    'recreated:executeSet',
    'recreated:query:SELECT key, value FROM preferences WHERE key IN (?, ?)',
  ]);

  // Partial startup PRAGMA failure after db.open() also cleans up openConnection and gates concurrent opens/writes
  await resetLocalDatabase();
  mocks.reset();

  let releasePartialDelete!: () => void;
  let markPartialDeleteStarted!: () => void;
  const partialDeleteStarted = new Promise<void>((resolve) => {
    markPartialDeleteStarted = resolve;
  });
  mocks.db.execute.mockImplementationOnce(async () => {
    throw new Error('pragma synchronous failed');
  });
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    markPartialDeleteStarted();
    await new Promise<void>((resolve) => {
      releasePartialDelete = resolve;
    });
  });

  await expect(openDatabase()).rejects.toThrow('pragma synchronous failed');
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledOnce();
  mocks.db.open.mockClear();
  mocks.db.close.mockClear();

  const partialReset = resetLocalDatabase();
  await partialDeleteStarted;
  expect(mocks.db.close).not.toHaveBeenCalled();

  const writeAfterPartialReset = setPreferences(new Map([['postPartialKey', 'saved']]));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(mocks.db.open).not.toHaveBeenCalled();

  releasePartialDelete();
  await Promise.all([partialReset, writeAfterPartialReset]);
  expect(mocks.db.open).toHaveBeenCalledOnce();
  expect(mocks.db.run).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('INSERT INTO preferences'),
    ['postPartialKey', 'saved', expect.any(String)],
  );

  // Direct openDatabase() retry without reset after a startup PRAGMA failure closes the partial handle immediately and opens fresh
  await resetLocalDatabase();
  mocks.reset();
  const failedOpenDb = makeConn('failed-open');
  failedOpenDb.execute.mockImplementationOnce(async () => {
    throw new Error('pragma synchronous failed without reset');
  });
  const retriedOpenDb = makeConn('retried-open');
  mocks.sqlite.createConnection
    .mockResolvedValueOnce(failedOpenDb)
    .mockResolvedValueOnce(retriedOpenDb);

  await expect(openDatabase()).rejects.toThrow('pragma synchronous failed without reset');
  expect(failedOpenDb.close).toHaveBeenCalledOnce();

  await expect(openDatabase()).resolves.toBe(retriedOpenDb);
  expect(failedOpenDb.close).toHaveBeenCalledOnce();
  expect(retriedOpenDb.open).toHaveBeenCalledOnce();
});

it('holds pre-reset non-preference writes awaiting the old database across reset, deletion, and new-generation writes without restoring stale state or affecting the new connection', async () => {
  const store = stubMemoryStorage();
  try {
    const dbModule = await import('./database');
    const { BOOT_THEME_STORAGE_KEY, clearBootThemeCache } = await import('../themes/themes');
    const {
      getServer,
      markBookCompleted,
      openDatabase,
      reconcileBooks,
      resetLocalDatabase,
      saveLocalProgress,
      saveRemoteProgress,
      saveServer,
      setPreferences,
    } = dbModule;

    await resetLocalDatabase();
    mocks.reset();

    // Stateful server store per connection epoch to prove pre-reset state is wiped on deletion
    // and never restored even when CapacitorSQLite reuses the same connection wrapper or creates a new one.
    let storedServers = new Map<string, { id: string; display_name: string; base_url: string }>();

    const freshServer = {
      ...testServer,
      id: 'fresh-server',
      displayName: 'Fresh New-Generation Server',
      baseUrl: 'https://fresh.example.com',
    };
    const staleOverwriteServer = {
      ...freshServer,
      displayName: 'Stale Pre-Reset Overwrite',
      baseUrl: 'https://stale-overwrite.example.com',
    };
    const staleDistinctServer = {
      ...testServer,
      id: 'stale-server',
      displayName: 'Stale Pre-Reset Distinct',
      baseUrl: 'https://stale.example.com',
    };
    const staleBook = { ...book, id: 'stale-server:1:10', serverId: staleDistinctServer.id };
    const freshBook = { ...book, id: 'fresh-server:2:20', serverId: freshServer.id };
    const staleRemote = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 10,
      pageNum: 45,
      bookScrollId: '/stale-remote',
      lastModifiedUtc: '2026-01-02T00:00:00.000Z',
    };

    // Seed old database state before reset, then simulate cold module connection awaiting old DB open.
    storedServers.set(staleDistinctServer.id, {
      id: staleDistinctServer.id,
      display_name: 'Previously Persisted Old Server',
      base_url: staleDistinctServer.baseUrl,
    });

    const preResetConnect = createGate();
    const firstDelete = createGate();

    const makeConn = (pauseVersionGate?: ReturnType<typeof createGate>) => ({
      ...mocks.db,
      close: vi.fn(async () => undefined),
      execute: vi.fn<(statements: string, transaction?: boolean) => Promise<capSQLiteChanges>>(
        async () => ({ changes: { changes: 0 } }),
      ),
      executeSet: vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(async (tasks) => ({
        changes: { changes: tasks.length },
      })),
      getVersion: vi.fn(async () => {
        if (pauseVersionGate) {
          pauseVersionGate.markEntered();
          await pauseVersionGate.gate;
        }
        return { version: 8 };
      }),
      open: vi.fn(async () => undefined),
      query: vi.fn<
        (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
      >(async (statement) => {
        if (statement.includes('FROM server_config')) {
          return {
            values: [...storedServers.values()].map((row) => ({
              ...row,
              credential_ref: 'cred-1',
              kavita_version: '0.8.4',
              last_connected_at: '2026-01-01T00:00:00.000Z',
            })),
          };
        }
        return { values: mocks.defaultPragmaRows(statement) };
      }),
      run: vi.fn<
        (statement: string, values?: unknown[]) => Promise<{ changes: { changes: number } }>
      >(async (statement, values) => {
        if (statement.includes('INSERT INTO server_config') && Array.isArray(values)) {
          storedServers.set(String(values[0]), {
            id: String(values[0]),
            display_name: String(values[1]),
            base_url: String(values[2]),
          });
        }
        return { changes: { changes: 1 } };
      }),
    });

    const postResetDb = makeConn();
    let createCalls = 0;
    mocks.sqlite.createConnection.mockImplementation(async () => {
      createCalls += 1;
      if (createCalls === 1) {
        preResetConnect.markEntered();
        await preResetConnect.gate;
        // Return the same active postResetDb wrapper as CapacitorSQLite's shared 'turnleaf' registry
        // entry to prove the released pre-reset open/write cannot close, retire, or mutate it.
        return postResetDb;
      }
      return postResetDb;
    });
    mocks.deleteDatabase.mockImplementationOnce(async () => {
      storedServers = new Map();
      firstDelete.markEntered();
      await firstDelete.gate;
    });

    // 1. Hold pre-reset non-preference writes while they await opening the old database.
    const staleOps = Promise.all([
      saveServer(staleOverwriteServer),
      saveServer(staleDistinctServer),
      reconcileBooks(staleDistinctServer.id, [staleBook]),
      saveLocalProgress(staleBook, 'stale-cfi', '/stale', 0.35),
      markBookCompleted(staleBook),
      saveRemoteProgress(staleBook, staleRemote, null),
      setPreferences(new Map([['uiTheme', 'eink']])),
    ]);
    await preResetConnect.entered;

    // 2. Begin reset while the pre-reset writes are STILL held awaiting connection acquisition.
    const resetting = resetLocalDatabase();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();
    expect(postResetDb.open).not.toHaveBeenCalled();
    preResetConnect.release();
    await firstDelete.entered;

    // 3. Issue new-generation writes, finish deletion, and commit the new generation on postResetDb.
    const newGenOps = Promise.all([
      saveServer(freshServer),
      reconcileBooks(freshServer.id, [freshBook]),
      saveLocalProgress(freshBook, 'fresh-cfi', '/fresh', 0.7),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(postResetDb.open).not.toHaveBeenCalled();

    firstDelete.release();
    await Promise.all([resetting, newGenOps]);

    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);
    expect(postResetDb.open).toHaveBeenCalledOnce();
    expect(postResetDb.run).toHaveBeenCalledOnce();
    expect(postResetDb.run.mock.calls[0]?.[1]?.slice(0, 3)).toEqual([
      'fresh-server',
      'Fresh New-Generation Server',
      'https://fresh.example.com',
    ]);
    const serializedInitialSets = JSON.stringify(postResetDb.executeSet.mock.calls);
    expect(serializedInitialSets).toContain('fresh-server:2:20');
    expect(serializedInitialSets).toContain('fresh-cfi');

    // 4. Prove the pre-reset writes cannot restore stale state or close/retire/affect the live connection.
    postResetDb.open.mockClear();
    postResetDb.close.mockClear();
    postResetDb.run.mockClear();
    postResetDb.execute.mockClear();
    postResetDb.executeSet.mockClear();
    mocks.sqlite.closeConnection.mockClear();

    const [, , staleReconcileResult, , , staleRemoteSaved] = await staleOps;
    expect(staleReconcileResult).toEqual(new Map());
    expect(staleRemoteSaved).toBe(false);
    expect(postResetDb.open).not.toHaveBeenCalled();
    expect(postResetDb.close).not.toHaveBeenCalled();
    expect(postResetDb.run).not.toHaveBeenCalled();
    expect(postResetDb.execute).not.toHaveBeenCalled();
    expect(postResetDb.executeSet).not.toHaveBeenCalled();
    expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();

    // Prove the new connection remains healthy and active without reopening.
    expect(await getServer()).toMatchObject({
      id: 'fresh-server',
      displayName: 'Fresh New-Generation Server',
    });
    await saveLocalProgress(freshBook, 'fresh-after-release-cfi', '/fresh-after', 0.85);
    expect(postResetDb.open).not.toHaveBeenCalled();
    expect(postResetDb.executeSet).toHaveBeenCalledOnce();
    expect(JSON.stringify(postResetDb.executeSet.mock.calls)).toContain('fresh-after-release-cfi');
    expect(JSON.stringify(postResetDb.executeSet.mock.calls)).not.toContain('stale-cfi');

    postResetDb.executeSet.mockResolvedValueOnce({ changes: { changes: 0 } });
    expect(await saveRemoteProgress(staleBook, staleRemote, null)).toBe(false);

    // Phase 1b: Existing registered old database (isConnection -> true, retrieveConnection hold)
    // across reset, deletion, and new-generation writes before releasing the held old writes.
    await resetLocalDatabase();
    mocks.reset();
    storedServers = new Map([
      [
        staleDistinctServer.id,
        {
          id: staleDistinctServer.id,
          display_name: 'Registered Old Server',
          base_url: staleDistinctServer.baseUrl,
        },
      ],
    ]);

    const preResetRetrieve = createGate();
    const retrieveDelete = createGate();
    const retrievedPostResetDb = makeConn();
    let registeredInPlugin = true;
    mocks.sqlite.isConnection.mockImplementation(async () => ({ result: registeredInPlugin }));
    mocks.sqlite.retrieveConnection.mockImplementationOnce(async () => {
      preResetRetrieve.markEntered();
      await preResetRetrieve.gate;
      return retrievedPostResetDb;
    });
    mocks.sqlite.createConnection.mockImplementation(async () => {
      registeredInPlugin = true;
      return retrievedPostResetDb;
    });
    mocks.sqlite.closeConnection.mockImplementation(async () => {
      registeredInPlugin = false;
    });
    mocks.deleteDatabase.mockImplementationOnce(async () => {
      storedServers = new Map();
      retrieveDelete.markEntered();
      await retrieveDelete.gate;
    });

    const staleRetrieveOps = Promise.all([
      saveServer(staleOverwriteServer),
      saveServer(staleDistinctServer),
      reconcileBooks(staleDistinctServer.id, [staleBook]),
      saveLocalProgress(staleBook, 'retrieve-stale-cfi', '/retrieve-stale', 0.4),
      markBookCompleted(staleBook),
      saveRemoteProgress(staleBook, staleRemote, null),
    ]);
    await preResetRetrieve.entered;

    const retrieveResetting = resetLocalDatabase();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();
    preResetRetrieve.release();
    await retrieveDelete.entered;

    const retrieveNewGenOps = Promise.all([
      saveServer(freshServer),
      reconcileBooks(freshServer.id, [freshBook]),
      saveLocalProgress(freshBook, 'retrieve-fresh-cfi', '/retrieve-fresh', 0.75),
    ]);
    retrieveDelete.release();
    await Promise.all([retrieveResetting, retrieveNewGenOps]);

    retrievedPostResetDb.open.mockClear();
    retrievedPostResetDb.close.mockClear();
    retrievedPostResetDb.run.mockClear();
    retrievedPostResetDb.execute.mockClear();
    retrievedPostResetDb.executeSet.mockClear();
    mocks.sqlite.closeConnection.mockClear();

    const [, , retrieveStaleRemap, , , retrieveStaleRemote] = await staleRetrieveOps;
    expect(retrieveStaleRemap).toEqual(new Map());
    expect(retrieveStaleRemote).toBe(false);
    expect(retrievedPostResetDb.open).not.toHaveBeenCalled();
    expect(retrievedPostResetDb.close).not.toHaveBeenCalled();
    expect(retrievedPostResetDb.run).not.toHaveBeenCalled();
    expect(retrievedPostResetDb.execute).not.toHaveBeenCalled();
    expect(retrievedPostResetDb.executeSet).not.toHaveBeenCalled();
    expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
    expect(await getServer()).toMatchObject({
      id: 'fresh-server',
      displayName: 'Fresh New-Generation Server',
    });

    // Phase 2: Mid-open (post-db.open() / getVersion()) hold + shared-open resolution where reset +
    // deletion drain the partially opened handle, gate new-generation writes, and drop stale writes.
    await resetLocalDatabase();
    mocks.reset();
    storedServers = new Map([
      [
        staleDistinctServer.id,
        {
          id: staleDistinctServer.id,
          display_name: 'Seeded Before Shared Open Reset',
          base_url: staleDistinctServer.baseUrl,
        },
      ],
    ]);

    const sharedOldOpen = createGate();
    const sharedDelete = createGate();
    mocks.db.getVersion.mockImplementationOnce(async () => {
      sharedOldOpen.markEntered();
      await sharedOldOpen.gate;
      return { version: 8 };
    });
    mocks.db.run.mockImplementation(async (statement: string, values?: unknown[]) => {
      if (statement.includes('INSERT INTO server_config') && Array.isArray(values)) {
        storedServers.set(String(values[0]), {
          id: String(values[0]),
          display_name: String(values[1]),
          base_url: String(values[2]),
        });
      }
      return { changes: { changes: 1 } };
    });
    mocks.db.query.mockImplementation(async (statement: string) => {
      if (statement.includes('FROM server_config')) {
        return {
          values: [...storedServers.values()].map((row) => ({
            ...row,
            credential_ref: 'cred-1',
            kavita_version: '0.8.4',
            last_connected_at: '2026-01-01T00:00:00.000Z',
          })),
        };
      }
      return { values: mocks.defaultPragmaRows(statement) };
    });
    mocks.deleteDatabase.mockImplementationOnce(async () => {
      storedServers = new Map();
      sharedDelete.markEntered();
      await sharedDelete.gate;
    });

    // Warm open attaches to `opening` first, followed by pre-reset non-preference writes awaiting the old DB.
    const warmOldOpen = openDatabase();
    await sharedOldOpen.entered;
    const heldPreResetWrites = Promise.all([
      saveServer(staleOverwriteServer),
      saveServer(staleDistinctServer),
      reconcileBooks(staleDistinctServer.id, [staleBook]),
      saveLocalProgress(staleBook, 'shared-stale-cfi', '/shared-stale', 0.5),
      markBookCompleted(staleBook),
      saveRemoteProgress(staleBook, staleRemote, null),
    ]);

    let sharedReset!: Promise<void>;
    let sharedNewGenWrites!: Promise<[void, Map<string, string>, void]>;
    const warmOpenTriggeredReset = warmOldOpen.then(() => {
      sharedReset = resetLocalDatabase();
      sharedNewGenWrites = Promise.all([
        saveServer(freshServer),
        reconcileBooks(freshServer.id, [freshBook]),
        saveLocalProgress(freshBook, 'shared-fresh-cfi', '/shared-fresh', 0.8),
      ]);
    });

    sharedOldOpen.release();
    await warmOpenTriggeredReset;
    await sharedDelete.entered;
    const [, , sharedStaleRemap, , , sharedStaleRemote] = await heldPreResetWrites;
    expect(sharedStaleRemap).toEqual(new Map());
    expect(sharedStaleRemote).toBe(false);
    expect(mocks.db.run).not.toHaveBeenCalled();
    expect(mocks.executeSet).not.toHaveBeenCalled();

    sharedDelete.release();
    await Promise.all([sharedReset, sharedNewGenWrites]);
    expect(mocks.db.run).toHaveBeenCalledOnce();
    expect(await getServer()).toMatchObject({
      id: 'fresh-server',
      displayName: 'Fresh New-Generation Server',
    });
    expect(JSON.stringify(mocks.executeSet.mock.calls)).not.toContain('shared-stale-cfi');
    expect(JSON.stringify(mocks.executeSet.mock.calls)).toContain('shared-fresh-cfi');

    // Browser storage path (#296 parity): interleaving progress writes with removeServer / clear() / reset leaves no orphan rows.
    mocks.setNativePlatform(false);
    await saveServer(staleDistinctServer);
    await reconcileBooks(staleDistinctServer.id, [staleBook]);
    await saveLocalProgress(staleBook, 'stale-cfi', '/stale', 0.3);
    await setPreferences(new Map([['uiTheme', 'eink']]));

    await dbModule.removeServer(staleDistinctServer.id);
    clearBootThemeCache();
    await saveLocalProgress(staleBook, 'orphan-cfi', '/orphan', 0.8);
    await markBookCompleted(staleBook);
    expect(await dbModule.getReadingState(staleBook.id)).toBeNull();
    expect(await dbModule.getPendingSync(staleDistinctServer.id)).toEqual([]);
    expect(store.has(BOOT_THEME_STORAGE_KEY)).toBe(false);

    window.localStorage.clear();
    await saveLocalProgress(staleBook, 'after-clear', '/clear', 0.5);
    await saveServer(freshServer);
    await reconcileBooks(freshServer.id, [freshBook]);
    await saveLocalProgress(freshBook, 'kept-cfi', '/kept', 0.7);
    expect(await dbModule.getReadingState(staleBook.id)).toBeNull();
    expect(await dbModule.getReadingState(freshBook.id)).toMatchObject({ cfi: 'kept-cfi' });

    await resetLocalDatabase();
    expect(await getServer()).toBeNull();
    expect(await dbModule.getReadingState(freshBook.id)).toBeNull();
  } finally {
    mocks.setNativePlatform(true);
    vi.unstubAllGlobals();
  }
});

it('keeps deferred open continuations isolated across reset without mutating the current generation', async () => {
  const { resetLocalDatabase, setPreferences } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  // 1. A pre-reset deferred open holds reset deletion until it settles, closes cleanly without
  //    mutating current-generation state or running post-open SQL/migrations, and leaves no open handle.
  let resolveIsolatedPreResetOpen!: () => void;
  mocks.db.open.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        resolveIsolatedPreResetOpen = () => resolve(undefined);
      }),
  );

  const isolatedPreResetWrite = setPreferences(new Map([['isolatedStaleKey', 'stale']]));
  await vi.waitFor(() => expect(mocks.db.open).toHaveBeenCalledTimes(1));
  const isolatedReset = resetLocalDatabase();
  await isolatedPreResetWrite;
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  mocks.db.close.mockClear();
  mocks.sqlite.createConnection.mockClear();
  mocks.db.query.mockClear();
  mocks.db.execute.mockClear();
  mocks.executeSet.mockClear();
  mocks.db.run.mockClear();

  resolveIsolatedPreResetOpen();
  await isolatedReset;

  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
  expect(mocks.sqlite.createConnection).not.toHaveBeenCalled();
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA wal_checkpoint(TRUNCATE);',
    'PRAGMA journal_mode = DELETE;',
  ]);
  expect(mocks.db.execute).not.toHaveBeenCalled();
  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.run).not.toHaveBeenCalled();

  // 2. A pre-reset deferred open + paused reset deletion gates post-reset opens while keeping
  //    the current generation's scheduling flag intact so post-reset writes coalesce into one batch.
  mocks.reset();
  let resolvePreResetOpen!: () => void;
  let resolvePostResetOpen!: () => void;
  mocks.db.open
    .mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolvePreResetOpen = () => resolve(undefined);
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolvePostResetOpen = () => resolve(undefined);
        }),
    );

  const preResetWrite = setPreferences(new Map([['preResetKey', 'stale']]));
  await vi.waitFor(() => expect(mocks.db.open).toHaveBeenCalledTimes(1));
  const gatedReset = resetLocalDatabase();
  await preResetWrite;
  mocks.sqlite.createConnection.mockClear();

  const postResetWrite1 = setPreferences(new Map([['postResetKey1', 'first']]));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(mocks.sqlite.createConnection).not.toHaveBeenCalled();
  expect(mocks.db.open).toHaveBeenCalledTimes(1);

  resolvePreResetOpen();
  await gatedReset;
  await vi.waitFor(() => expect(mocks.db.open).toHaveBeenCalledTimes(2));
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(1);

  // Stale open continuation ran and postResetWrite1's open is still deferred; postResetWrite2
  // must coalesce into that same scheduled flush without starting a second open or run.
  const postResetWrite2 = setPreferences(new Map([['postResetKey2', 'second']]));
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(1);

  resolvePostResetOpen();
  await Promise.all([postResetWrite1, postResetWrite2]);

  expect(mocks.db.run).toHaveBeenCalledTimes(1);
  expect(mocks.db.run.mock.calls[0]).toEqual([
    expect.stringContaining('INSERT INTO preferences'),
    ['postResetKey1', 'first', expect.any(String), 'postResetKey2', 'second', expect.any(String)],
  ]);

  // 3. Even if startOpeningDatabase resolved to a non-null connection right before
  //    resetLocalDatabase + post-reset writes ran ahead of scheduleNativePreferenceFlush's .then
  //    continuation, the stale continuation returns without mutating the new generation's flag.
  await resetLocalDatabase();
  mocks.reset();

  let resolveGetVersion!: () => void;
  let resolveSecondPostResetOpen!: () => void;
  mocks.db.getVersion.mockImplementationOnce(
    () =>
      new Promise<{ version: number }>((resolve) => {
        resolveGetVersion = () => resolve({ version: 8 });
      }),
  );
  mocks.db.open
    .mockImplementationOnce(async () => undefined)
    .mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveSecondPostResetOpen = () => resolve(undefined);
        }),
    );

  const staleQueuedWrite = setPreferences(new Map([['staleSharedKey', 'stale']]));
  await vi.waitFor(() => expect(mocks.db.getVersion).toHaveBeenCalledTimes(1));

  let postResetAfterSharedOpen1!: Promise<void>;
  let resetDuringResolution!: Promise<void>;
  // Queue reset + post-reset write into the microtask slot immediately after startOpeningDatabase
  // resolves currentOpening (with a non-null db) and right before staleQueuedWrite's .then runs.
  resolveGetVersion();
  void Promise.resolve()
    .then(() => undefined)
    .then(() => {
      resetDuringResolution = resetLocalDatabase();
      postResetAfterSharedOpen1 = setPreferences(new Map([['afterSharedKey1', 'one']]));
    });

  await staleQueuedWrite;
  await vi.waitFor(() => expect(mocks.db.open).toHaveBeenCalledTimes(2));

  const postResetAfterSharedOpen2 = setPreferences(new Map([['afterSharedKey2', 'two']]));
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(2);

  resolveSecondPostResetOpen();
  await Promise.all([resetDuringResolution, postResetAfterSharedOpen1, postResetAfterSharedOpen2]);

  expect(mocks.db.run).toHaveBeenCalledTimes(1);
  expect(mocks.db.run.mock.calls[0]).toEqual([
    expect.stringContaining('INSERT INTO preferences'),
    ['afterSharedKey1', 'one', expect.any(String), 'afterSharedKey2', 'two', expect.any(String)],
  ]);
});

it('drops exhausted open-retry revisions before subsequent reads and unrelated writes', async () => {
  const { getPreferences, resetLocalDatabase, setPreferences } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  const stored = new Map<string, string>([
    ['keepKey', 'baseline'],
    ['overwrittenKey', 'committed-old'],
  ]);
  mocks.db.run.mockImplementation(async (_statement: string, values?: unknown[]) => {
    if (Array.isArray(values)) {
      for (let index = 0; index < values.length; index += 3) {
        stored.set(String(values[index]), String(values[index + 1]));
      }
    }
    return { changes: { changes: 1 } };
  });
  mocks.db.query.mockImplementation(async (statement: string, values?: unknown[]) => {
    if (statement.startsWith('PRAGMA ')) {
      return { values: mocks.defaultPragmaRows(statement) };
    }
    return {
      values: (values ?? [])
        .map((key) => String(key))
        .filter((key) => stored.has(key))
        .map((key) => ({ key, value: stored.get(key)! })),
    };
  });

  let openAttempts = 0;
  mocks.db.open.mockImplementation(async () => {
    openAttempts += 1;
    if (openAttempts <= 6) {
      throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { errcode: 5 });
    }
  });

  await expect(
    setPreferences(
      new Map([
        ['overwrittenKey', 'rejected-new'],
        ['exhaustedOpenKey', 'rejected-only'],
      ]),
    ),
  ).rejects.toThrow(/sqlite_busy|database is locked/i);
  expect(openAttempts).toBe(6);

  // Subsequent read opens the database and must not see rejected pending revisions
  expect(await getPreferences(['keepKey', 'overwrittenKey', 'exhaustedOpenKey'])).toEqual(
    new Map([
      ['keepKey', 'baseline'],
      ['overwrittenKey', 'committed-old'],
    ]),
  );

  // Unrelated later write must commit only its own key, not rejected entries from open exhaustion
  await setPreferences(new Map([['unrelatedKey', 'committed-later']]));

  expect(mocks.db.run).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('INSERT INTO preferences'),
    ['unrelatedKey', 'committed-later', expect.any(String)],
  );
  expect(
    await getPreferences(['keepKey', 'overwrittenKey', 'exhaustedOpenKey', 'unrelatedKey']),
  ).toEqual(
    new Map([
      ['keepKey', 'baseline'],
      ['overwrittenKey', 'committed-old'],
      ['unrelatedKey', 'committed-later'],
    ]),
  );
});

it('removes only failed revisions and reschedules newer entries on open retry exhaustion', async () => {
  const { getPreferences, resetLocalDatabase, setPreferences } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  const stored = new Map<string, string>();
  mocks.db.run.mockImplementation(async (_statement: string, values?: unknown[]) => {
    if (Array.isArray(values)) {
      for (let index = 0; index < values.length; index += 3) {
        stored.set(String(values[index]), String(values[index + 1]));
      }
    }
    return { changes: { changes: 1 } };
  });
  mocks.db.query.mockImplementation(async (statement: string, values?: unknown[]) => {
    if (statement.startsWith('PRAGMA ')) {
      return { values: mocks.defaultPragmaRows(statement) };
    }
    return {
      values: (values ?? [])
        .map((key) => String(key))
        .filter((key) => stored.has(key))
        .map((key) => ({ key, value: stored.get(key)! })),
    };
  });

  let openAttempts = 0;
  let midRetryNewerWrite: Promise<void> | undefined;
  let terminalNewerWrite: Promise<void> | undefined;
  mocks.db.open.mockImplementation(async () => {
    openAttempts += 1;
    if (openAttempts <= 6) {
      if (openAttempts === 4) {
        midRetryNewerWrite = setPreferences(
          new Map([
            ['sharedKey', 'newer-value'],
            ['newerOnlyKey', 'fresh-value'],
          ]),
        );
      }
      if (openAttempts === 6) {
        terminalNewerWrite = setPreferences(new Map([['terminalNewerKey', 'latest-value']]));
      }
      throw Object.assign(new Error('SQLITE_LOCKED: database table is locked'), { errcode: 6 });
    }
  });

  const exhaustedOpenWrite = setPreferences(
    new Map([
      ['staleOpenKey', 'dropped-value'],
      ['sharedKey', 'stale-rejected-value'],
    ]),
  );

  await expect(exhaustedOpenWrite).rejects.toThrow(/sqlite_locked|locked/i);
  expect(midRetryNewerWrite).toBeDefined();
  expect(terminalNewerWrite).toBeDefined();
  await expect(midRetryNewerWrite).resolves.toBeUndefined();
  await expect(terminalNewerWrite).resolves.toBeUndefined();
  expect(openAttempts).toBe(7);

  expect(mocks.db.run).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('INSERT INTO preferences'),
    [
      'sharedKey',
      'newer-value',
      expect.any(String),
      'newerOnlyKey',
      'fresh-value',
      expect.any(String),
      'terminalNewerKey',
      'latest-value',
      expect.any(String),
    ],
  );
  expect(
    await getPreferences(['staleOpenKey', 'sharedKey', 'newerOnlyKey', 'terminalNewerKey']),
  ).toEqual(
    new Map([
      ['sharedKey', 'newer-value'],
      ['newerOnlyKey', 'fresh-value'],
      ['terminalNewerKey', 'latest-value'],
    ]),
  );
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

  const makeAttemptDb = (label: string, failStep?: 'wal' | 'wal-empty' | 'busy' | 'migrate') => ({
    ...mocks.db,
    label,
    close: vi.fn(async () => undefined),
    open: vi.fn(async () => undefined),
    getVersion: vi.fn(async () => ({ version: 7 })),
    query: vi.fn(async (statement: string) => {
      if (failStep === 'wal' && statement === 'PRAGMA journal_mode = WAL;') {
        return { values: [{ journal_mode: 'delete' }] };
      }
      if (failStep === 'wal-empty' && statement === 'PRAGMA journal_mode = WAL;') {
        return { values: [] };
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
  const walEmptyDb = makeAttemptDb('wal-empty', 'wal-empty');
  const busyFailedDb = makeAttemptDb('busy-failed', 'busy');
  const migrateFailedDb = makeAttemptDb('migrate-failed', 'migrate');
  const healthyDb = makeAttemptDb('healthy');

  mocks.sqlite.createConnection
    .mockResolvedValueOnce(walRefusedDb)
    .mockResolvedValueOnce(walEmptyDb)
    .mockResolvedValueOnce(busyFailedDb)
    .mockResolvedValueOnce(migrateFailedDb)
    .mockResolvedValueOnce(healthyDb);

  await expect(openDatabase()).rejects.toThrow('SQLite refused WAL journal mode');
  expect(walRefusedDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(1);

  await expect(openDatabase()).rejects.toThrow(
    'SQLite refused WAL journal mode (journal_mode=unknown).',
  );
  expect(walEmptyDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(2);

  await expect(openDatabase()).rejects.toThrow('busy_timeout failed');
  expect(busyFailedDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(3);

  await expect(openDatabase()).rejects.toThrow('migration v8 failed');
  expect(migrateFailedDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledTimes(4);

  const resolved = await openDatabase();
  expect(resolved).toBe(healthyDb);
  expect(healthyDb.close).not.toHaveBeenCalled();
  expect(await openDatabase()).toBe(healthyDb);
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(5);
});

it('retains failed-startup handles and blocks reset deletion until retry closes them', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  mocks.db.query.mockImplementation(async (statement: string) =>
    statement === 'PRAGMA journal_mode = WAL;'
      ? { values: [{ journal_mode: 'delete' }] }
      : { values: mocks.defaultPragmaRows(statement) },
  );
  mocks.db.close
    .mockRejectedValueOnce(new Error('native close failed during startup'))
    .mockRejectedValueOnce(new Error('native close failed during reset'));
  mocks.db.isDBOpen.mockResolvedValueOnce({ result: true }).mockResolvedValueOnce({ result: true });

  await expect(openDatabase()).rejects.toThrow('SQLite refused WAL journal mode');
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  await expect(resetLocalDatabase()).rejects.toThrow('Could not reset local storage');
  expect(mocks.db.close).toHaveBeenCalledTimes(2);
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.close).toHaveBeenCalledTimes(3);
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
});

it('retries verified startup cleanup on a later open without deleting local data', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  const recoveryEvents: string[] = [];
  const failedStartupDb = {
    ...mocks.db,
    close: vi.fn(async () => undefined),
    isDBOpen: vi.fn(async () => ({ result: false })),
    open: vi.fn(async () => undefined),
    query: vi.fn(async (statement: string) =>
      statement === 'PRAGMA journal_mode = WAL;'
        ? { values: [{ journal_mode: 'delete' }] }
        : { values: mocks.defaultPragmaRows(statement) },
    ),
  };
  failedStartupDb.close
    .mockImplementationOnce(async () => {
      recoveryEvents.push('startup-close');
      throw new Error('temporary native close failure');
    })
    .mockImplementationOnce(async () => {
      recoveryEvents.push('retry-close');
    });
  failedStartupDb.isDBOpen
    .mockImplementationOnce(async () => {
      recoveryEvents.push('startup-is-open');
      return { result: true };
    })
    .mockImplementationOnce(async () => {
      recoveryEvents.push('retry-is-closed');
      return { result: false };
    });

  const recoveredDb = {
    ...mocks.db,
    close: vi.fn(async () => undefined),
    open: vi.fn(async () => undefined),
    query: vi.fn(async (statement: string) => ({ values: mocks.defaultPragmaRows(statement) })),
  };
  recoveredDb.open.mockImplementationOnce(async () => {
    recoveryEvents.push('recovered-open');
  });
  mocks.sqlite.closeConnection.mockImplementationOnce(async () => {
    recoveryEvents.push('registry-close');
  });
  mocks.sqlite.createConnection
    .mockImplementationOnce(async () => {
      recoveryEvents.push('create-failed-startup');
      return failedStartupDb;
    })
    .mockImplementationOnce(async () => {
      recoveryEvents.push('create-recovered');
      return recoveredDb;
    });

  await expect(openDatabase()).rejects.toThrow('SQLite refused WAL journal mode');
  expect(failedStartupDb.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(recoveryEvents).toEqual(['create-failed-startup', 'startup-close', 'startup-is-open']);

  await expect(openDatabase()).resolves.toBe(recoveredDb);
  expect(failedStartupDb.close).toHaveBeenCalledTimes(2);
  expect(failedStartupDb.isDBOpen).toHaveBeenCalledTimes(2);
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(recoveredDb.open).toHaveBeenCalledOnce();
  expect(recoveryEvents).toEqual([
    'create-failed-startup',
    'startup-close',
    'startup-is-open',
    'retry-close',
    'retry-is-closed',
    'registry-close',
    'create-recovered',
    'recovered-open',
  ]);
});

it('verifies stale-open closure and retries it on a later open without deleting local data', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  await openDatabase();
  mocks.db.query.mockImplementation(async (statement: string) =>
    statement === 'PRAGMA wal_checkpoint(TRUNCATE);'
      ? { values: [{ busy: 1, log: 1, checkpointed: 0 }] }
      : { values: mocks.defaultPragmaRows(statement) },
  );
  await expect(resetLocalDatabase()).rejects.toThrow('Could not reset local storage');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  const staleOpen = mocks.db;
  staleOpen.query.mockImplementation(async (statement: string) => ({
    values: mocks.defaultPragmaRows(statement),
  }));
  staleOpen.close.mockRejectedValueOnce(new Error('temporary stale close failure'));
  staleOpen.isDBOpen
    .mockResolvedValueOnce({ result: false })
    .mockResolvedValueOnce({ result: true });

  let replacementIsRegistered = true;
  mocks.sqlite.closeConnection.mockImplementation(async () => {
    replacementIsRegistered = false;
  });
  const recoveredDb = {
    ...mocks.db,
    close: vi.fn(async () => undefined),
    isDBOpen: vi.fn(async () => ({ result: false })),
    open: vi.fn(async () => {
      if (!replacementIsRegistered) {
        throw new Error('SQLite registry slot was removed before replacement open');
      }
      return undefined;
    }),
    query: vi.fn(async (statement: string) => ({ values: mocks.defaultPragmaRows(statement) })),
  };
  const createConnectionCallsBeforeStaleRetry = mocks.sqlite.createConnection.mock.calls.length;
  mocks.sqlite.createConnection.mockImplementation(async () => {
    replacementIsRegistered = true;
    return recoveredDb;
  });

  await expect(openDatabase()).rejects.toThrow('temporary stale close failure');
  expect(staleOpen.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.createConnection).toHaveBeenCalledTimes(
    createConnectionCallsBeforeStaleRetry,
  );
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  await expect(openDatabase()).resolves.toBe(recoveredDb);
  expect(staleOpen.close).toHaveBeenCalledTimes(2);
  expect(recoveredDb.open).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
});

it('verifies checkpoint busy status, refused journal_mode transitions, missing native connections, and iOS sidecar cleanup on reset', async () => {
  const { openDatabase, resetLocalDatabase, saveLocalProgress } = await import('./database');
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

  // 2. Persistent checkpoint busy refuses repeated resets before unlinking the main database file,
  //    keeps the handle + registry open with busy_timeout = 5000 restored, and succeeds once released.
  await openDatabase();
  mocks.reset();
  let readerHoldingLock = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (readerHoldingLock && statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      return { values: [{ busy: 1, log: 3, checkpointed: 0 }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await expect(resetLocalDatabase()).rejects.toThrow('WAL checkpoint busy or incomplete');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.db.query).toHaveBeenLastCalledWith('PRAGMA busy_timeout = 5000;');
  mocks.db.isDBOpen.mockResolvedValue({ result: true });

  let releaseHeldWalQuery!: () => void;
  let markHeldWalQuery!: () => void;
  const heldWalQueryEntered = new Promise<void>((resolve) => {
    markHeldWalQuery = resolve;
  });
  let holdWalQuery = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (holdWalQuery && statement === 'PRAGMA journal_mode = WAL;') {
      holdWalQuery = false;
      await new Promise<void>((resolve) => {
        releaseHeldWalQuery = resolve;
        markHeldWalQuery();
      });
    }
    if (readerHoldingLock && statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      return { values: [{ busy: 1, log: 3, checkpointed: 0 }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });
  const staleBetweenRefusedResets = saveLocalProgress(book, 'stale-between', '/stale', 0.91);
  await heldWalQueryEntered;

  const repeatedReset = resetLocalDatabase();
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
  releaseHeldWalQuery();
  await expect(repeatedReset).rejects.toThrow('WAL checkpoint busy or incomplete');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.db.query).toHaveBeenLastCalledWith('PRAGMA busy_timeout = 5000;');

  releaseHeldWalQuery();
  await staleBetweenRefusedResets;
  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.open).not.toHaveBeenCalled();

  readerHoldingLock = false;
  mocks.db.isDBOpen.mockResolvedValueOnce({ result: false });
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.sqlite.closeConnection).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();

  // 3. Persistent refused or missing journal_mode=DELETE transition also aborts repeated resets before deleteDatabase.
  await openDatabase();
  mocks.reset();
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA journal_mode = DELETE;') {
      return { values: [{ journal_mode: 'wal' }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await expect(resetLocalDatabase()).rejects.toThrow('SQLite refused journal_mode=DELETE');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.db.query).toHaveBeenLastCalledWith('PRAGMA busy_timeout = 5000;');

  await expect(resetLocalDatabase()).rejects.toThrow('SQLite refused journal_mode=DELETE');
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  mocks.db.isDBOpen.mockResolvedValue({ result: true });
  await openDatabase();
  expect(mocks.db.open).not.toHaveBeenCalled();
  mocks.reset();
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === 'PRAGMA journal_mode = DELETE;') {
      return { values: [] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await expect(resetLocalDatabase()).rejects.toThrow(
    'SQLite refused journal_mode=DELETE transition (journal_mode=unknown).',
  );
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.sqlite.closeConnection).not.toHaveBeenCalled();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();

  // 4. Already-closed Android _db handle returning empty selectSQL values=[] proceeds cleanly to deleteDatabase.
  await openDatabase();
  mocks.reset();
  mocks.db.query.mockResolvedValueOnce({ values: [] });
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.close).toHaveBeenCalledOnce();
  expect(mocks.deleteDatabase).toHaveBeenCalledOnce();

  // 5. Cold-boot / post-close iOS reset registers missing RW_turnleaf connection and removes -wal/-shm/-journal sidecars.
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
    mocks.setNativePlatform(true);
    vi.unstubAllGlobals();
  }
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
    let remainingCloseFailures = 6;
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

    // Calling openDatabase() while the corrupt handle remains unclosed must retry close verification rather than reusing it.
    await expect(openDatabase()).rejects.toThrow('Failed in close');
    expect(mocks.deleteFile).not.toHaveBeenCalled();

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
