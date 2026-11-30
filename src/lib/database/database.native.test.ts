import { beforeEach, expect, it, vi } from 'vitest';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import capacitorConfig from '../../../capacitor.config';
import { createTestBook, testServer } from './fixtures/test-records';

const mocks = vi.hoisted(() => {
  let databaseVersion = 8;
  const deleteDatabase = vi.fn(async () => undefined);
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
    open: vi.fn(async () => undefined),
    query: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
    >(async () => ({ values: [] })),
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
    db,
    deleteDatabase,
    executeSet,
    reset() {
      databaseVersion = 8;
      vi.clearAllMocks();
      deleteDatabase.mockImplementation(async () => undefined);
      executeSet.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.close.mockImplementation(async () => undefined);
      db.execute.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.getVersion.mockImplementation(async () => ({ version: databaseVersion }));
      db.open.mockImplementation(async () => undefined);
      db.query.mockImplementation(async () => ({ values: [] }));
      db.run.mockImplementation(async () => ({ changes: { changes: 1 } }));
      sqlite.checkConnectionsConsistency.mockImplementation(async () => ({ result: true }));
      sqlite.createConnection.mockImplementation(async () => db);
      sqlite.isConnection.mockImplementation(async () => ({ result: false }));
      sqlite.retrieveConnection.mockImplementation(async () => db);
    },
    setDatabaseVersion(version: number) {
      databaseVersion = version;
    },
    sqlite,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: mocks.deleteDatabase,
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
      return { values: [] };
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
    return { values: [] };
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
  mocks.db.open.mockClear();
  mocks.db.close.mockClear();

  const partialReset = resetLocalDatabase();
  await partialDeleteStarted;
  expect(mocks.db.close).toHaveBeenCalledOnce();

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

  // Direct openDatabase() retry without reset after a startup PRAGMA failure closes the partial handle before opening fresh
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
  expect(failedOpenDb.close).not.toHaveBeenCalled();

  await expect(openDatabase()).resolves.toBe(retriedOpenDb);
  expect(failedOpenDb.close).toHaveBeenCalledOnce();
  expect(retriedOpenDb.open).toHaveBeenCalledOnce();
});

it('drops deferred pre-reset non-preference writes racing mid-reset writes across paused deletion', async () => {
  const { reconcileBooks, resetLocalDatabase, saveLocalProgress, saveRemoteProgress, saveServer } =
    await import('./database');
  await resetLocalDatabase();
  mocks.reset();

  let markPreResetOpenEntered!: () => void;
  let releasePreResetOpen!: () => void;
  const preResetOpenEntered = new Promise<void>((resolve) => {
    markPreResetOpenEntered = resolve;
  });
  const preResetOpenGate = new Promise<void>((resolve) => {
    releasePreResetOpen = resolve;
  });

  let markDeleteEntered!: () => void;
  let releaseDelete!: () => void;
  const deleteEntered = new Promise<void>((resolve) => {
    markDeleteEntered = resolve;
  });
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });

  const makeConn = (pauseGetVersion: boolean) => ({
    ...mocks.db,
    close: vi.fn(async () => undefined),
    execute: vi.fn<(statements: string, transaction?: boolean) => Promise<capSQLiteChanges>>(
      async () => ({ changes: { changes: 0 } }),
    ),
    executeSet: vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(async (tasks) => ({
      changes: { changes: tasks.length },
    })),
    getVersion: vi.fn(async () => {
      if (pauseGetVersion) {
        markPreResetOpenEntered();
        await preResetOpenGate;
      }
      return { version: 8 };
    }),
    open: vi.fn(async () => undefined),
    query: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
    >(async () => ({ values: [] })),
    run: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ changes: { changes: number } }>
    >(async () => ({ changes: { changes: 1 } })),
  });

  const preResetDb = makeConn(true);
  const postResetDb = makeConn(false);
  mocks.sqlite.createConnection
    .mockResolvedValueOnce(preResetDb)
    .mockResolvedValueOnce(postResetDb);
  mocks.deleteDatabase.mockImplementationOnce(async () => {
    markDeleteEntered();
    await deleteGate;
  });

  const freshServer = {
    ...testServer,
    id: 'fresh-server',
    displayName: 'Fresh Mid-Reset Server',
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

  // Start pre-reset non-preference writes while initial openDatabase() is paused
  const staleRemote = {
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    pageNum: 45,
    bookScrollId: '/stale-remote',
    lastModifiedUtc: '2026-01-02T00:00:00.000Z',
  };
  const staleOps = Promise.all([
    saveServer(staleOverwriteServer),
    saveServer(staleDistinctServer),
    reconcileBooks(staleDistinctServer.id, [staleBook]),
    saveLocalProgress(staleBook, 'stale-cfi', '/stale', 0.35),
    saveRemoteProgress(staleBook, staleRemote, null),
  ]);
  await preResetOpenEntered;

  // Trigger resetLocalDatabase and queue mid-reset writes before releasing preResetOpenGate
  const resetting = resetLocalDatabase();
  const midResetOps = Promise.all([
    saveServer(freshServer),
    reconcileBooks(freshServer.id, [freshBook]),
    saveLocalProgress(freshBook, 'fresh-cfi', '/fresh', 0.7),
  ]);

  // Releasing pre-reset open must resolve stale writes immediately without looping onto postResetDb
  releasePreResetOpen();
  const [, [, , staleReconcileResult, , staleRemoteSaved]] = await Promise.all([
    deleteEntered,
    staleOps,
  ]);
  expect(staleReconcileResult).toEqual(new Map());
  expect(staleRemoteSaved).toBe(false);
  expect(preResetDb.close).toHaveBeenCalledOnce();
  expect(preResetDb.run).not.toHaveBeenCalled();
  expect(preResetDb.executeSet).not.toHaveBeenCalled();
  expect(postResetDb.open).not.toHaveBeenCalled();

  releaseDelete();
  await Promise.all([resetting, midResetOps]);

  expect(postResetDb.open).toHaveBeenCalledOnce();
  expect(postResetDb.run).toHaveBeenCalledOnce();
  expect(postResetDb.run.mock.calls[0]?.[1]?.slice(0, 3)).toEqual([
    'fresh-server',
    'Fresh Mid-Reset Server',
    'https://fresh.example.com',
  ]);
  const serializedSets = JSON.stringify(postResetDb.executeSet.mock.calls);
  expect(serializedSets).not.toContain('stale-server');
  expect(serializedSets).not.toContain('stale-cfi');
  expect(serializedSets).toContain('fresh-server:2:20');
  expect(serializedSets).toContain('fresh-cfi');

  postResetDb.executeSet.mockResolvedValueOnce({ changes: { changes: 0 } });
  expect(await saveRemoteProgress(staleBook, staleRemote, null)).toBe(false);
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
  mocks.db.query.mockImplementation(async (_statement: string, values?: unknown[]) => ({
    values: (values ?? [])
      .map((key) => String(key))
      .filter((key) => stored.has(key))
      .map((key) => ({ key, value: stored.get(key)! })),
  }));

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
  mocks.db.query.mockImplementation(async (_statement: string, values?: unknown[]) => ({
    values: (values ?? [])
      .map((key) => String(key))
      .filter((key) => stored.has(key))
      .map((key) => ({ key, value: stored.get(key)! })),
  }));

  let openAttempts = 0;
  let newerWrite: Promise<void> | undefined;
  mocks.db.open.mockImplementation(async () => {
    openAttempts += 1;
    if (openAttempts <= 6) {
      if (openAttempts === 6) {
        newerWrite = setPreferences(
          new Map([
            ['sharedKey', 'newer-value'],
            ['newerOnlyKey', 'fresh-value'],
          ]),
        );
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
  expect(newerWrite).toBeDefined();
  await expect(newerWrite).resolves.toBeUndefined();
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
    ],
  );
  expect(await getPreferences(['staleOpenKey', 'sharedKey', 'newerOnlyKey'])).toEqual(
    new Map([
      ['sharedKey', 'newer-value'],
      ['newerOnlyKey', 'fresh-value'],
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
