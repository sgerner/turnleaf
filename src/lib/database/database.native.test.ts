import { beforeEach, expect, it, vi } from 'vitest';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import capacitorConfig from '../../../capacitor.config';
import { createTestBook } from './fixtures/test-records';

const mocks = vi.hoisted(() => {
  let databaseVersion = 10;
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
      databaseVersion = 10;
      vi.clearAllMocks();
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
  expect(mocks.db.execute).toHaveBeenCalledTimes(11);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  const migrationCalls = mocks.db.execute.mock.calls.slice(1);
  expect(migrationCalls).toHaveLength(10);
  expect(migrationCalls.map(([, transaction]) => transaction)).toEqual(Array(10).fill(true));
  expect(migrationCalls.map(([sql]) => sql)).toEqual([
    expect.stringContaining('CREATE TABLE IF NOT EXISTS server_config'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN pages'),
    expect.stringContaining('CREATE TABLE preferences'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN remote_available'),
    expect.stringContaining('CREATE INDEX IF NOT EXISTS books_server_title_idx'),
    expect.stringContaining('ALTER TABLE sync_queue ADD COLUMN revision'),
    expect.stringContaining('ALTER TABLE reading_state ADD COLUMN sync_revision'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN remote_file_size'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN file_id'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN sort_order'),
  ]);
  const v8Statement = migrationCalls[7]?.[0] ?? '';
  const v9Statement = migrationCalls[8]?.[0] ?? '';
  const v10Statement = migrationCalls[9]?.[0] ?? '';
  expect(v8Statement.match(/ADD COLUMN remote_file_size/g)).toHaveLength(1);
  expect(v8Statement).toContain('ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;');
  expect(v8Statement).toContain('ALTER TABLE books ADD COLUMN chapter_key TEXT;');
  expect(v8Statement).not.toContain('file_id');
  expect(v9Statement).not.toContain('remote_file_size');
  expect(v9Statement).toContain('ALTER TABLE books ADD COLUMN file_id INTEGER;');
  expect(v9Statement).toContain(
    'CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);',
  );
  expect(v10Statement).toContain('ALTER TABLE books ADD COLUMN sort_order REAL;');
  expect(v10Statement).toContain('ALTER TABLE books ADD COLUMN min_number REAL;');
  expect(v10Statement).toContain('ALTER TABLE books ADD COLUMN volume_number REAL;');
  expect(migrationCalls.map(([sql]) => sql.trim().split('\n').at(-1))).toEqual([
    'PRAGMA user_version = 1;',
    'PRAGMA user_version = 2;',
    'PRAGMA user_version = 3;',
    'PRAGMA user_version = 4;',
    'PRAGMA user_version = 5;',
    'PRAGMA user_version = 6;',
    'PRAGMA user_version = 7;',
    'PRAGMA user_version = 8;',
    'PRAGMA user_version = 9;',
    'PRAGMA user_version = 10;',
  ]);
});

it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN so migrations are idempotent', async () => {
  const { migrateDatabase } = await import('./database');

  mocks.setDatabaseVersion(7);
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.includes('table_info')) {
      return {
        values: ['id', 'remote_file_size', 'file_id', 'sort_order'].map((name) => ({ name })),
      };
    }
    return { values: [] };
  });

  await migrateDatabase(mocks.db);

  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith("PRAGMA table_info('books');");
  expect(mocks.db.execute).toHaveBeenCalledTimes(3);
  const [v8Call, v9Call, v10Call] = mocks.db.execute.mock.calls;
  const [v8Sql = '', v8Transaction] = v8Call ?? [];
  expect(v8Transaction).toBe(true);
  expect(v8Sql).not.toContain('remote_file_size');
  expect(v8Sql).toContain('ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;');
  expect(v8Sql).toContain('ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;');
  expect(v8Sql).toContain('ALTER TABLE books ADD COLUMN chapter_key TEXT;');
  expect(v8Sql.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 8;');

  const [v9Sql = '', v9Transaction] = v9Call ?? [];
  expect(v9Transaction).toBe(true);
  expect(v9Sql).not.toContain('remote_file_size');
  expect(v9Sql).not.toContain('ADD COLUMN file_id');
  expect(v9Sql).toContain('ALTER TABLE books ADD COLUMN file_name TEXT;');
  expect(v9Sql).toContain(
    'ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;',
  );
  expect(v9Sql).toContain(
    'ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;',
  );
  expect(v9Sql).toContain('ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;');
  expect(v9Sql).toContain(
    'CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);',
  );
  expect(v9Sql.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 9;');

  const [v10Sql = '', v10Transaction] = v10Call ?? [];
  expect(v10Transaction).toBe(true);
  expect(v10Sql).not.toContain('sort_order');
  expect(v10Sql).toContain('ALTER TABLE books ADD COLUMN min_number REAL;');
  expect(v10Sql).toContain('ALTER TABLE books ADD COLUMN volume_number REAL;');
  expect(v10Sql.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 10;');

  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.setDatabaseVersion(9);
  mocks.db.query.mockResolvedValueOnce({
    values: ['id', 'sort_order', 'min_number', 'volume_number'].map((name) => ({ name })),
  });

  await migrateDatabase(mocks.db);

  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith("PRAGMA table_info('books');");
  expect(mocks.db.execute).toHaveBeenCalledExactlyOnceWith('PRAGMA user_version = 10;', true);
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
  expect(mocks.db.execute).toHaveBeenCalledTimes(4);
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
  expect(mocks.db.execute.mock.calls[2]?.[0]).toContain('PRAGMA user_version = 9;');
  expect(mocks.db.execute.mock.calls[3]?.[0]).toContain('PRAGMA user_version = 10;');
});

it('skips all ALTER TABLE ADD COLUMN statements for v8 and advances user_version through v10 when all v8 columns already exist at v7', async () => {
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
  expect(mocks.db.execute).toHaveBeenCalledTimes(4);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(2, 'PRAGMA user_version = 8;', true);
  expect(mocks.db.execute.mock.calls[2]?.[0]).toContain('PRAGMA user_version = 9;');
  expect(mocks.db.execute.mock.calls[3]?.[0]).toContain('PRAGMA user_version = 10;');
});

it('reconciles missing v8 and v9 predecessor columns and books_server_file_idx when upgrading existing v8 or v9 schemas', async () => {
  const { migrateDatabase } = await import('./database');
  const { migrations } = await import('./schema');

  // Predecessor #328 v8 shape: has v9 multi-file columns + remote_file_size, missing #330's remaining v8 columns
  mocks.setDatabaseVersion(8);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.db.query.mockResolvedValueOnce({
    values: [
      'id',
      'server_id',
      'remote_file_size',
      'file_id',
      'file_name',
      'chapter_epub_index',
      'multi_file_chapter',
      'sync_progress',
    ].map((name) => ({ name })),
  });

  await migrateDatabase(mocks.db);

  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith("PRAGMA table_info('books');");
  expect(mocks.db.execute).toHaveBeenCalledTimes(2);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    1,
    [
      'ALTER TABLE books ADD COLUMN downloaded_bytes INTEGER;',
      'ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;',
      'ALTER TABLE books ADD COLUMN chapter_key TEXT;',
      'CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);',
      'PRAGMA user_version = 9;',
    ].join('\n'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    2,
    `${migrations[9]!.statements.trim()}\nPRAGMA user_version = 10;`,
    true,
  );

  // Non-#328 v9 shape: has #330 v8 + v10 columns at user_version = 9, missing #328 v9 columns and index
  mocks.setDatabaseVersion(9);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.db.query.mockResolvedValueOnce({
    values: [
      'id',
      'server_id',
      'remote_file_size',
      'downloaded_bytes',
      'downloaded_pages',
      'chapter_key',
      'sort_order',
      'min_number',
      'volume_number',
    ].map((name) => ({ name })),
  });

  await migrateDatabase(mocks.db);

  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith("PRAGMA table_info('books');");
  expect(mocks.db.execute).toHaveBeenCalledExactlyOnceWith(
    [
      'ALTER TABLE books ADD COLUMN file_id INTEGER;',
      'ALTER TABLE books ADD COLUMN file_name TEXT;',
      'ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE books ADD COLUMN sync_progress INTEGER NOT NULL DEFAULT 1;',
      'CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);',
      'PRAGMA user_version = 10;',
    ].join('\n'),
    true,
  );
});

it('saves secondary EPUB progress locally without inserting into sync_queue', async () => {
  const { markBookCompleted, saveLocalProgress } = await import('./database');
  await openAndClearMocks();
  const secondaryBook = {
    ...book,
    id: 'server:1:10:2115',
    fileId: 2115,
    fileName: 'companion.epub',
    pages: 4,
    chapterEpubIndex: 1,
    multiFileChapter: true,
    syncProgress: false,
  };

  await saveLocalProgress(secondaryBook, 'epubcfi(/6/4)', '/body/p[4]', 0.5);

  const progressStatements = mocks.executeSet.mock.calls[0]?.[0]?.map((task) => task.statement);
  expect(progressStatements).toEqual([
    expect.stringContaining('pending_sync=0'),
    'DELETE FROM sync_queue WHERE book_id=?',
    expect.stringContaining('UPDATE books SET pages_read=?'),
  ]);

  mocks.executeSet.mockClear();

  await markBookCompleted(secondaryBook);

  const completionStatements = mocks.executeSet.mock.calls[0]?.[0]?.map((task) => task.statement);
  expect(completionStatements).toEqual([
    expect.stringContaining('UPDATE books SET pages_read=MAX(pages, ?)'),
    expect.stringContaining('pending_sync=0'),
    'DELETE FROM sync_queue WHERE book_id=?',
  ]);
});

it('reconciles native SQLite legacy null file_id bridge rows into file-scoped book IDs in one transaction', async () => {
  const { reconcileBooks } = await import('./database');
  await openAndClearMocks();

  mocks.db.query
    .mockResolvedValueOnce({
      values: [
        {
          id: 'server:1:10',
          series_id: 1,
          chapter_id: 10,
          file_id: null,
          file_name: null,
          chapter_epub_index: 0,
          multi_file_chapter: 0,
          sync_progress: 1,
          title: book.title,
          author: book.author,
          series: book.series,
          download_path: 'books/server-1-10.epub',
          download_status: 'available',
          file_size: 1955734,
          remote_file_size: 1955734,
          downloaded_bytes: 1955734,
          downloaded_pages: 9,
          chapter_key: 'number:1',
          pages: 9,
          pages_read: 4,
          last_read_at: '2026-09-05T00:00:00.000Z',
          remote_available: 1,
          has_reading_state: 1,
          pending_sync: 1,
          has_sync_queue: 1,
        },
      ],
    })
    .mockResolvedValueOnce({
      values: [{ name: 'id' }, { name: 'sort_order' }],
    })
    .mockResolvedValueOnce({
      values: [],
    });

  const remapped = await reconcileBooks('server', [
    {
      ...book,
      id: 'server:1:10:2114',
      fileId: 2114,
      fileName: 'vol-3-main.epub',
      title: 'Test Book (main)',
      pages: 5,
      pagesRead: 4,
      fileSize: 1955734,
      remoteFileSize: 1955734,
      chapterEpubIndex: 0,
      multiFileChapter: true,
      syncProgress: true,
      sortOrder: 1,
      minNumber: 1,
      volumeNumber: 1,
    },
    {
      ...book,
      id: 'server:1:10:2115',
      fileId: 2115,
      fileName: 'vol-3-media.epub',
      title: 'Test Book (media)',
      pages: 4,
      pagesRead: 0,
      fileSize: 2169759,
      remoteFileSize: 2169759,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
      sortOrder: 1,
      minNumber: 1,
      volumeNumber: 1,
    },
  ]);

  expect(remapped).toEqual(new Map([['server:1:10', 'server:1:10:2114']]));
  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  const statements = tasks.map((task) => task.statement);
  expect(statements).toEqual(
    expect.arrayContaining([
      expect.stringContaining('INSERT INTO books (id,'),
      'UPDATE reading_state SET book_id = ? WHERE book_id = ?',
      'UPDATE sync_queue SET book_id = ? WHERE book_id = ?',
      expect.stringContaining('UPDATE OR REPLACE preferences'),
    ]),
  );
  expect(
    tasks.some(
      (task) =>
        task.statement?.includes('INSERT INTO books (id,') &&
        task.values?.[0] === '__turnleaf_rekey__:0' &&
        task.values?.[1] === 'server:1:10',
    ),
  ).toBe(true);
  expect(
    tasks.some(
      (task) =>
        task.statement?.includes('INSERT INTO books (id,') &&
        task.values?.[0] === 'server:1:10:2114' &&
        task.values?.[1] === '__turnleaf_rekey__:0',
    ),
  ).toBe(true);
});
