import { beforeEach, expect, it, vi } from 'vitest';
import type * as CapacitorSqliteModule from '@capacitor-community/sqlite';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import capacitorConfig from '../../../capacitor.config';
import { createTestBook } from './fixtures/test-records';

const mocks = vi.hoisted(() => {
  let databaseVersion = 8;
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
    executeSet,
    reset() {
      databaseVersion = 8;
      vi.clearAllMocks();
      sqlite.checkConnectionsConsistency.mockResolvedValue({ result: true });
      sqlite.createConnection.mockResolvedValue(db);
      sqlite.isConnection.mockResolvedValue({ result: false });
      sqlite.retrieveConnection.mockResolvedValue(db);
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
    deleteDatabase: vi.fn(async () => undefined),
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

it('batches removeDownloads into one native transaction with bounded SQL parameters', async () => {
  const { removeDownloads } = await import('./database');

  await removeDownloads([]);
  expect(mocks.executeSet).not.toHaveBeenCalled();

  const ids = Array.from({ length: 1_205 }, (_, index) => `server:1:${index}`);
  await removeDownloads([...ids, ids[0]!]);

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const [tasks] = mocks.executeSet.mock.calls[0] ?? [];
  expect(tasks).toHaveLength(9);
  expect(tasks?.map((task) => task.values?.length)).toEqual([
    500, 500, 500, 500, 500, 500, 205, 205, 205,
  ]);
  for (let index = 0; index < (tasks?.length ?? 0); index += 3) {
    expect(tasks?.[index]?.statement).toContain('download_path=NULL');
    expect(tasks?.[index]?.statement).toContain('file_size=remote_file_size');
    expect(tasks?.[index + 1]?.statement).toContain('DELETE FROM preferences WHERE key IN');
    expect(tasks?.[index + 2]?.statement).toContain('DELETE FROM books WHERE id IN');
  }
  for (const task of tasks ?? []) {
    expect(task.values?.length ?? 0).toBeLessThan(999);
  }
});

it('deletes reader preferences and server_config in one native transaction without per-book updates', async () => {
  const { removeServer } = await import('./database');

  await removeServer('server');

  expect(mocks.db.run).not.toHaveBeenCalled();
  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const [tasks] = mocks.executeSet.mock.calls[0] ?? [];
  expect(tasks).toEqual([
    {
      statement: expect.stringContaining('DELETE FROM preferences WHERE key IN'),
      values: ['server', 'server', 'server'],
    },
    {
      statement: 'DELETE FROM server_config WHERE id=?',
      values: ['server'],
    },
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

it('preserves the real SQLiteDBConnection receiver when resolving remapped IDs alongside current IDs in removeDownloads', async () => {
  const actualSqlite = await vi.importActual<typeof CapacitorSqliteModule>(
    '@capacitor-community/sqlite',
  );
  const queryCalls: Array<{ statement: string; values: unknown[] | undefined }> = [];
  const executeSetCalls: capSQLiteSet[][] = [];
  const initialBook = {
    ...book,
    id: 'server:42:100',
    seriesId: 42,
    chapterId: 100,
    title: 'Earthsea',
    chapterKey: 'isbn:9780547773742',
  };
  const deletedRemapBook = {
    ...book,
    id: 'server:99:900',
    seriesId: 99,
    chapterId: 900,
    title: 'Rocannon’s World',
    chapterKey: 'isbn:9780441732944',
  };
  let remappedInDb = false;
  const fakePlugin = {
    open: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    getVersion: vi.fn(async () => ({ version: 8 })),
    execute: vi.fn(async () => ({ changes: { changes: 0 } })),
    query: vi.fn(async (options: { database: string; statement: string; values?: unknown[] }) => {
      queryCalls.push({ statement: options.statement, values: options.values });
      if (options.statement.includes('SELECT id, library_id, series_id')) {
        return {
          values: [
            {
              id: 'server:42:100',
              library_id: initialBook.libraryId,
              series_id: 42,
              volume_id: initialBook.volumeId,
              chapter_id: 100,
              title: initialBook.title,
              author: initialBook.author,
              series: initialBook.series,
              pages: initialBook.pages,
              pages_read: 0,
              created_at: initialBook.createdAt,
              last_read_at: null,
              download_path: 'books/earthsea.epub',
              download_status: 'available',
              file_size: 1024,
              remote_file_size: 1024,
              downloaded_bytes: 1024,
              downloaded_pages: 100,
              chapter_key: initialBook.chapterKey,
            },
            {
              id: 'server:99:900',
              library_id: deletedRemapBook.libraryId,
              series_id: 99,
              volume_id: deletedRemapBook.volumeId,
              chapter_id: 900,
              title: deletedRemapBook.title,
              author: deletedRemapBook.author,
              series: deletedRemapBook.series,
              pages: deletedRemapBook.pages,
              pages_read: 0,
              created_at: deletedRemapBook.createdAt,
              last_read_at: null,
              download_path: null,
              download_status: 'none',
              file_size: 512,
              remote_file_size: 512,
              downloaded_bytes: null,
              downloaded_pages: null,
              chapter_key: deletedRemapBook.chapterKey,
            },
          ],
        };
      }
      if (options.statement === 'SELECT 1 FROM books WHERE id=?') {
        if (remappedInDb && options.values?.[0] === 'server:42:101') return { values: [{ 1: 1 }] };
        return { values: [] };
      }
      return { values: [{ journal_mode: 'wal' }] };
    }),
    executeSet: vi.fn(async (options: { set: capSQLiteSet[] }) => {
      executeSetCalls.push(options.set);
      return { changes: { changes: options.set.length } };
    }),
  };

  const realDbConnection = new actualSqlite.SQLiteDBConnection('turnleaf', false, fakePlugin);

  const { openDatabase, reconcileBooks, removeDownloads, resetLocalDatabase } =
    await import('./database');
  await resetLocalDatabase();
  mocks.sqlite.isConnection.mockResolvedValue({ result: true });
  mocks.sqlite.retrieveConnection.mockResolvedValue(realDbConnection as never);

  await openDatabase();
  // Populate serverLineageRemaps ('server:42:100' -> 'server:42:101', 'server:99:900' -> 'server:99:901') through realDbConnection.
  await reconcileBooks(book.serverId, [
    { ...initialBook, id: 'server:42:101', chapterId: 101 },
    { ...deletedRemapBook, id: 'server:99:901', chapterId: 901 },
  ]);
  remappedInDb = true;
  queryCalls.length = 0;
  executeSetCalls.length = 0;

  await removeDownloads(['server:42:100', 'server:99:900', 'server:1:11']);

  expect(queryCalls).toContainEqual({
    statement: 'SELECT 1 FROM books WHERE id=?',
    values: ['server:42:100'],
  });
  expect(queryCalls).toContainEqual({
    statement: 'SELECT 1 FROM books WHERE id=?',
    values: ['server:42:101'],
  });
  expect(queryCalls).toContainEqual({
    statement: 'SELECT 1 FROM books WHERE id=?',
    values: ['server:99:900'],
  });
  expect(queryCalls).toContainEqual({
    statement: 'SELECT 1 FROM books WHERE id=?',
    values: ['server:99:901'],
  });
  expect(executeSetCalls).toHaveLength(1);
  expect(executeSetCalls[0]?.[0]?.values).toEqual([
    'server:42:101',
    'server:99:900',
    'server:1:11',
  ]);
});

it('retires pre-reset connections and drains in-flight pre-reset writes racing removeDownloads and resetLocalDatabase', async () => {
  const { CapacitorSQLite } = await import('@capacitor-community/sqlite');
  const { markDownloaded, openDatabase, removeDownloads, resetLocalDatabase, saveLocalProgress } =
    await import('./database');

  // 1. Already-started pre-reset write (saveLocalProgress with spineIndex paused mid-query) racing removeDownloads + resetLocalDatabase.
  await resetLocalDatabase();
  mocks.reset();
  await openDatabase();
  mocks.executeSet.mockClear();
  mocks.db.query.mockClear();

  let enteredQuery!: () => void;
  let releaseQuery!: () => void;
  const queryEntered = new Promise<void>((resolve) => {
    enteredQuery = resolve;
  });
  const queryGate = new Promise<void>((resolve) => {
    releaseQuery = resolve;
  });

  mocks.db.query.mockImplementationOnce(async () => {
    enteredQuery();
    await queryGate;
    return { values: [] };
  });

  const postResetExecuteSet = vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(
    async () => ({ changes: { changes: 1 } }),
  );
  const postResetDb = {
    close: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ changes: { changes: 0 } })),
    executeSet: postResetExecuteSet,
    getVersion: vi.fn(async () => ({ version: 8 })),
    open: vi.fn(async () => undefined),
    query: vi.fn(async () => ({ values: [] })),
    run: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ changes: { changes: number } }>
    >(async () => ({ changes: { changes: 1 } })),
  };

  // Passing spineIndex=2 triggers db.query('SELECT pages, download_path, ... FROM books WHERE id=?') inside withNativeWrite.
  const preResetWrite = saveLocalProgress(book, readingState.cfi, readingState.xpath, 0.5, 2);
  await queryEntered;

  // Queue removeDownloads behind the in-flight write, then start resetLocalDatabase while query is still pending.
  const preResetCleanup = removeDownloads([book.id]);
  let resetFinished = false;
  const resetPromise = resetLocalDatabase().then(() => {
    resetFinished = true;
  });

  await Promise.resolve();
  expect(resetFinished).toBe(false);
  expect(CapacitorSQLite.deleteDatabase).not.toHaveBeenCalled();

  // Switch SQLiteConnection factory to serve postResetDb for epoch + 1, then release the stalled pre-reset query.
  mocks.sqlite.createConnection.mockResolvedValue(postResetDb as never);
  mocks.sqlite.retrieveConnection.mockResolvedValue(postResetDb as never);
  releaseQuery();

  await Promise.all([preResetWrite, preResetCleanup, resetPromise]);

  expect(CapacitorSQLite.deleteDatabase).toHaveBeenCalledOnce();
  // Pre-reset executeSet on retired mocks.db must have been skipped once reset retired the connection.
  expect(mocks.executeSet).not.toHaveBeenCalled();

  await markDownloaded(book.id, 'books/post-reset.epub', 2048);
  expect(postResetDb.run).toHaveBeenCalledOnce();
  expect(postResetDb.run.mock.calls[0]?.[0]).toContain('download_path=?');

  // 2. Pre-reset removeDownloads held awaiting old openDatabase, raced by resetLocalDatabase + new-epoch markDownloaded.
  await resetLocalDatabase();
  vi.mocked(CapacitorSQLite.deleteDatabase).mockClear();
  postResetDb.run.mockClear();

  let releaseStaleOpen!: () => void;
  const staleOpenEntered = new Promise<void>((resolve) => {
    mocks.sqlite.createConnection.mockImplementationOnce(async () => {
      resolve();
      await new Promise<void>((res) => {
        releaseStaleOpen = res;
      });
      return mocks.db;
    });
  });

  const staleCleanup = removeDownloads([book.id]);
  await staleOpenEntered;

  const secondReset = resetLocalDatabase();
  const postResetMark = markDownloaded(book.id, 'books/fresh-epoch.epub', 4096);
  releaseStaleOpen();

  await Promise.all([staleCleanup, secondReset, postResetMark]);

  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(postResetDb.run).toHaveBeenCalledOnce();
  expect(postResetDb.run.mock.calls[0]?.[1]?.[0]).toBe('books/fresh-epoch.epub');
});
