import { beforeEach, expect, it, vi } from 'vitest';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import capacitorConfig from '../../../capacitor.config';
import { createTestBook, testServer } from './fixtures/test-records';
import { migrations, STUDY_STORAGE_MIGRATION_VERSION, V12_MIGRATION_VERSION } from './schema';

const mocks = vi.hoisted(() => {
  let databaseVersion = 21;
  let nativePlatform = true;
  let platform: 'android' | 'ios' | 'web' = 'android';
  function defaultPragmaRows(statement: string): Record<string, unknown>[] {
    if (statement === 'PRAGMA journal_mode = WAL;') return [{ journal_mode: 'wal' }];
    if (statement === 'PRAGMA busy_timeout = 5000;') return [{ timeout: 5000 }];
    if (statement === 'PRAGMA wal_checkpoint(TRUNCATE);') {
      return [{ busy: 0, log: 0, checkpointed: 0 }];
    }
    if (statement === 'PRAGMA journal_mode = DELETE;') return [{ journal_mode: 'delete' }];
    return [];
  }
  const deleteDatabase = vi.fn(async () => undefined);
  const isDatabase = vi.fn(async () => ({ result: false }));
  const deleteFile = vi.fn<(options: { path: string; directory?: string }) => Promise<void>>(
    async () => undefined,
  );
  const executeSet = vi.fn<(tasks: capSQLiteSet[]) => Promise<capSQLiteChanges>>(async () => ({
    changes: { changes: 0 },
  }));
  const db = {
    close: vi.fn(async () => undefined),
    getUrl: vi.fn(async () => ({ url: 'file:///data/data/app/databases/turnleafSQLite.db' })),
    execute: vi.fn<(statements: string, transaction?: boolean) => Promise<capSQLiteChanges>>(
      async () => ({ changes: { changes: 0 } }),
    ),
    executeSet,
    getVersion: vi.fn(async () => ({ version: databaseVersion })),
    isDBOpen: vi.fn(async () => ({ result: false })),
    open: vi.fn(async () => undefined),
    query: vi.fn<
      (statement: string, values?: unknown[]) => Promise<{ values: Record<string, unknown>[] }>
    >(async (statement: string) => ({ values: defaultPragmaRows(statement) })),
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
    isDatabase,
    deleteFile,
    executeSet,
    getPlatform: () => platform,
    isNativePlatform: () => nativePlatform,
    reset() {
      databaseVersion = 21;
      nativePlatform = true;
      platform = 'android';
      vi.clearAllMocks();
      deleteDatabase.mockImplementation(async () => undefined);
      isDatabase.mockImplementation(async () => ({ result: false }));
      deleteFile.mockImplementation(async () => undefined);
      executeSet.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.close.mockImplementation(async () => undefined);
      db.execute.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.getVersion.mockImplementation(async () => ({ version: databaseVersion }));
      db.isDBOpen.mockImplementation(async () => ({ result: false }));
      db.open.mockImplementation(async () => undefined);
      db.query.mockImplementation(async (statement: string) => ({
        values: defaultPragmaRows(statement),
      }));
      db.run.mockImplementation(async () => ({ changes: { changes: 1 } }));
      sqlite.checkConnectionsConsistency.mockImplementation(async () => ({ result: true }));
      sqlite.closeConnection.mockImplementation(async () => undefined);
      sqlite.createConnection.mockImplementation(async () => db);
      sqlite.isConnection.mockImplementation(async () => ({ result: false }));
      sqlite.retrieveConnection.mockImplementation(async () => db);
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

it('uses legacy preferences as authoritative and falls back to table-only study rows', async () => {
  const { getPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const key = `readerAnnotations:${bookId}`;
  const legacyRecord = {
    id: 'ann-1',
    cfi: 'epubcfi(/6/4!/4/2)',
    excerpt: 'A passage',
    note: 'Legacy note',
    createdAt: '2026-01-05T00:00:00.000Z',
    href: 'chapter-3.xhtml',
    chapter: 'Chapter 3',
    percentage: 0.42,
    retainedClientField: 'preserved',
  };
  let preferenceValue: string | undefined;
  let tableQueryCount = 0;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT key, value FROM preferences')) {
      return {
        values: preferenceValue === undefined ? [] : [{ key, value: preferenceValue }],
      };
    }
    if (statement.startsWith('SELECT id, book_id, cfi, href, percentage, excerpt')) {
      tableQueryCount += 1;
      return {
        values: [
          {
            id: `${bookId}:ann-1`,
            book_id: bookId,
            cfi: legacyRecord.cfi,
            href: legacyRecord.href,
            percentage: legacyRecord.percentage,
            excerpt: legacyRecord.excerpt,
            note: legacyRecord.note,
            created_at: legacyRecord.createdAt,
            chapter_title: legacyRecord.chapter,
          },
        ],
      };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  const tableOnly = await getPreferences([key]);
  expect(JSON.parse(tableOnly.get(key) ?? '[]')).toEqual([
    {
      id: legacyRecord.id,
      cfi: legacyRecord.cfi,
      excerpt: legacyRecord.excerpt,
      note: legacyRecord.note,
      createdAt: legacyRecord.createdAt,
      href: legacyRecord.href,
      chapter: legacyRecord.chapter,
      percentage: legacyRecord.percentage,
    },
  ]);

  preferenceValue = JSON.stringify([legacyRecord]);
  const values = await getPreferences([key]);
  expect(JSON.parse(values.get(key) ?? '[]')).toEqual([legacyRecord]);

  preferenceValue = '[]';
  const authoritativeEmpty = await getPreferences([key]);
  expect(authoritativeEmpty.get(key)).toBe('[]');
  expect(tableQueryCount).toBe(1);
});

it('writes preferences and v11 study rows in one atomic statement set', async () => {
  const { setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const key = `readerBookmarks:${bookId}`;
  const bookmark = {
    id: 'bookmark-1',
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.25,
    label: 'Chapter 2',
    savedAt: '2026-01-05T00:00:00.000Z',
  };
  const writeOrder: string[] = [];
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT id FROM books WHERE id IN')) {
      return { values: [{ id: bookId }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });
  mocks.executeSet.mockImplementation(async () => {
    writeOrder.push('preference + study tables');
    return { changes: { changes: 1 } };
  });

  await setPreferences(new Map([[key, JSON.stringify([bookmark])]]));

  expect(writeOrder).toEqual(['preference + study tables']);
  expect(mocks.db.run).not.toHaveBeenCalled();
  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(tasks.map((task) => task.statement)).toEqual([
    expect.stringContaining('INSERT INTO preferences'),
    expect.stringContaining('INSERT INTO bookmarks'),
  ]);
  expect(tasks[0]?.values).toEqual([key, JSON.stringify([bookmark]), expect.any(String)]);
  expect(tasks[1]?.values?.slice(0, 8)).toEqual([
    `${bookId}:bookmark-1`,
    bookId,
    null,
    bookmark.cfi,
    expect.any(String),
    bookmark.href,
    bookmark.percentage,
    0,
  ]);
});

it('preserves table-only bookmarks on the first Reader edit', async () => {
  const { getPreferences, setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const key = `readerBookmarks:${bookId}`;
  const tableOnlyBookmark = {
    id: `${bookId}:table-only`,
    book_id: bookId,
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.25,
    label: 'Chapter 2',
    saved_at: '2026-01-05T00:00:00.000Z',
  };
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT id FROM books WHERE id IN')) {
      return { values: [{ id: bookId }] };
    }
    if (
      statement.startsWith(
        'SELECT id, book_id, cfi, href, percentage, label, saved_at FROM bookmarks',
      )
    ) {
      return { values: [tableOnlyBookmark] };
    }
    return { values: [] };
  });

  const hydrated = await getPreferences([key]);
  const [bookmark] = JSON.parse(hydrated.get(key) ?? '[]') as Array<Record<string, unknown>>;
  expect(bookmark).toMatchObject({ id: 'table-only', label: 'Chapter 2' });

  const edited = { ...bookmark!, label: 'Renamed chapter' };
  await setPreferences(new Map([[key, JSON.stringify([edited])]]));

  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(mocks.executeSet).toHaveBeenCalledOnce();
  expect(tasks.map((task) => task.statement)).toEqual([
    expect.stringContaining('INSERT INTO preferences'),
    expect.stringContaining('INSERT INTO bookmarks'),
  ]);
  expect(tasks[1]?.values?.[0]).toBe(tableOnlyBookmark.id);
  expect(tasks[1]?.values?.[8]).toBe('Renamed chapter');
  expect(tasks[1]?.statement).not.toContain('xpath=excluded.xpath');
  expect(tasks[1]?.statement).not.toContain('excerpt=excluded.excerpt');
});

it('deletes legacy rows in the same v11 batch without exposing them from table fallback', async () => {
  const { getPreferences, setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const key = `readerBookmarks:${bookId}`;
  const bookmark = {
    id: 'bookmark-1',
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.25,
    label: 'Chapter 2',
    savedAt: '2026-01-05T00:00:00.000Z',
  };
  let savedPreference = JSON.stringify([bookmark]);
  let tableFallbackReads = 0;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT id FROM books WHERE id IN')) {
      return { values: [{ id: bookId }] };
    }
    if (statement.startsWith('SELECT value FROM preferences')) {
      return { values: [{ value: savedPreference }] };
    }
    if (statement.startsWith('SELECT key, value FROM preferences')) {
      return { values: [{ key, value: savedPreference }] };
    }
    if (
      statement.startsWith(
        'SELECT id, book_id, cfi, href, percentage, label, saved_at FROM bookmarks',
      )
    ) {
      tableFallbackReads += 1;
      return { values: [] };
    }
    return { values: [] };
  });
  mocks.executeSet.mockImplementation(async (tasks) => {
    savedPreference = String(tasks[0]?.values?.[1] ?? '');
    return { changes: { changes: tasks.length } };
  });

  await setPreferences(new Map([[key, '[]']]));

  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(tasks.map((task) => task.statement)).toEqual([
    expect.stringContaining('INSERT INTO preferences'),
    expect.stringContaining("UPDATE bookmarks SET sync_state='pending_delete'"),
    expect.stringContaining('DELETE FROM bookmarks'),
  ]);
  expect(tasks[2]?.values).toEqual([bookId, `${bookId}:bookmark-1`]);
  expect(savedPreference).toBe('[]');
  await expect(getPreferences([key])).resolves.toEqual(new Map([[key, '[]']]));
  expect(tableFallbackReads).toBe(0);
});

it('mirrors a stale Reader write under the native lineage-resolved book id', async () => {
  const { reconcileBooks, saveServer, setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setNativePlatform(false);
  const store = stubMemoryStorage();
  const oldBook = createTestBook({ id: 'server:1:10', fileId: 42 });
  const newBook = { ...oldBook, id: 'server:1:11', chapterId: 11 };
  try {
    await saveServer(testServer);
    await reconcileBooks(testServer.id, [oldBook]);
    await reconcileBooks(testServer.id, [newBook]);

    mocks.setNativePlatform(true);
    mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
    mocks.db.query.mockImplementation(async (statement: string, values?: unknown[]) => {
      if (
        statement.startsWith('SELECT 1 FROM books WHERE id=?') ||
        statement.startsWith('SELECT id FROM books WHERE id IN')
      ) {
        return { values: values?.[0] === newBook.id ? [{ id: newBook.id }] : [] };
      }
      return { values: [] };
    });

    await setPreferences(
      new Map([
        [
          'readerBookmarks:server:1:10',
          JSON.stringify([
            {
              id: 'bookmark-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-2.xhtml',
              percentage: 0.25,
              label: 'Chapter 2',
              savedAt: '2026-01-05T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
    expect(tasks[0]?.values?.[0]).toBe(`readerBookmarks:${newBook.id}`);
    expect(tasks[1]?.values?.slice(0, 2)).toEqual([`${newBook.id}:bookmark-1`, newBook.id]);
  } finally {
    mocks.setNativePlatform(true);
    vi.unstubAllGlobals();
    store.clear();
  }
});

it('stages study preferences without emitting v11 table writes when books lacks the book id', async () => {
  const { setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:9999';
  const key = `readerBookmarks:${bookId}`;
  const bookmark = {
    id: 'bookmark-staged',
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.25,
    label: 'Staged bookmark',
    savedAt: '2026-01-05T00:00:00.000Z',
  };

  await setPreferences(new Map([[key, JSON.stringify([bookmark])]]));

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(tasks).toHaveLength(1);
  expect(tasks[0]?.statement).toContain('INSERT INTO preferences');
  expect(tasks[0]?.values).toEqual([key, JSON.stringify([bookmark]), expect.any(String)]);
});

it('leaves v11 rows untouched when a legacy preference array contains an invalid item', async () => {
  const { setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);

  await setPreferences(
    new Map([
      [
        'readerBookmarks:primary:82:1406',
        JSON.stringify([
          {
            id: 'valid',
            cfi: 'epubcfi(/6/2!/4/2)',
            href: 'chapter-2.xhtml',
            percentage: 0.25,
            label: 'Chapter 2',
            savedAt: '2026-01-05T00:00:00.000Z',
          },
          { id: 'invalid' },
        ]),
      ],
    ]),
  );

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(tasks).toHaveLength(1);
  expect(tasks[0]?.statement).toContain('INSERT INTO preferences');
});

it('diffs study preferences so saving one highlight with 199 existing annotations runs 2 statements', async () => {
  const { setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const key = `readerAnnotations:${bookId}`;
  const existingAnnotations = Array.from({ length: 199 }, (_, index) => ({
    id: `ann-${index + 1}`,
    cfi: `epubcfi(/6/${(index % 10) * 2 + 2}!/4/${index + 1})`,
    excerpt: `Passage ${index + 1}`,
    note: `Note ${index + 1}`,
    createdAt: `2026-01-05T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
  }));
  const existingRaw = JSON.stringify(existingAnnotations);
  const addedAnnotation = {
    id: 'ann-200',
    cfi: 'epubcfi(/6/22!/4/200)',
    excerpt: 'Passage 200',
    note: 'Newest note',
    createdAt: '2026-01-05T04:00:00.000Z',
  };
  const nextRaw = JSON.stringify([...existingAnnotations, addedAnnotation]);

  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT id FROM books WHERE id IN')) {
      return { values: [{ id: bookId }] };
    }
    if (statement.startsWith('SELECT value FROM preferences')) {
      return { values: [{ value: existingRaw }] };
    }
    return { values: [] };
  });

  const parseSpy = vi.spyOn(JSON, 'parse');
  try {
    await setPreferences(new Map([[key, nextRaw]]));
    expect(parseSpy).toHaveBeenCalledTimes(2);
  } finally {
    parseSpy.mockRestore();
  }

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(tasks).toHaveLength(2);
  expect(tasks[0]?.statement).toContain('INSERT INTO preferences');
  expect(tasks[1]?.statement).toContain('INSERT INTO annotations');
  expect(tasks[1]?.statement).toContain('WHERE annotations.sync_state');
  expect(tasks[1]?.values?.[0]).toBe(`${bookId}:ann-200`);
});

it('skips native SQLite writes and returns restoredBookCount when restoring an identical backup', async () => {
  const { restoreReadingNotesBackup } = await import('./database');
  const {
    annotationsPreferenceKey,
    bookmarksPreferenceKey,
    noteMetaPreferenceKey,
    parseReadingNotesBackup,
    serializeReadingNotesBackup,
  } = await import('../reader/notes-backup');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const savedBookmark = {
    id: 'bm-1',
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.25,
    label: 'Chapter 2',
    savedAt: '2026-01-05T00:00:00.000Z',
  };
  const savedAnnotation = {
    id: 'ann-1',
    cfi: 'epubcfi(/6/4!/4/2)',
    excerpt: 'Passage 1',
    note: 'Note 1',
    createdAt: '2026-01-05T00:00:00.000Z',
  };
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT key, value FROM preferences')) {
      return {
        values: [
          { key: bookmarksPreferenceKey(bookId), value: JSON.stringify([savedBookmark]) },
          { key: annotationsPreferenceKey(bookId), value: JSON.stringify([savedAnnotation]) },
          {
            key: noteMetaPreferenceKey(bookId),
            value: JSON.stringify({ title: 'Vol 3', author: 'Author', series: null }),
          },
        ],
      };
    }
    return { values: [] };
  });

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId,
          title: 'Vol 3',
          author: 'Author',
          series: null,
          bookmarks: [savedBookmark],
          annotations: [savedAnnotation],
        },
      ],
      'a'.repeat(64),
    ),
  );

  await expect(restoreReadingNotesBackup(backup, 'primary')).resolves.toBe(1);
  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.run).not.toHaveBeenCalled();
});

it('aborts native backup restores without writing when shouldCommit invalidates mid-restore', async () => {
  const { restoreReadingNotesBackup, restoreReadingNotesBackupForCatalog } =
    await import('./database');
  const { parseReadingNotesBackup, serializeReadingNotesBackup } =
    await import('../reader/notes-backup');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);
  const bookId = 'primary:82:1406';
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId,
          title: 'Vol 3',
          author: 'Author',
          series: null,
          bookmarks: [
            {
              id: 'bm-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-2.xhtml',
              percentage: 0.25,
              label: 'Chapter 2',
              savedAt: '2026-01-05T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );

  let commitAllowed = true;
  mocks.db.query.mockImplementation(async () => {
    commitAllowed = false;
    return { values: [] };
  });
  await expect(restoreReadingNotesBackup(backup, 'primary', () => commitAllowed)).resolves.toBe(0);
  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.run).not.toHaveBeenCalled();

  commitAllowed = true;
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.includes('FROM books WHERE server_id = ?')) {
      commitAllowed = false;
      return {
        values: [
          {
            id: bookId,
            library_id: 1,
            series_id: 82,
            chapter_id: 1406,
            file_id: null,
            file_name: 'vol3.epub',
            title: 'Vol 3',
            author: 'Author',
            series: null,
            chapter_key: null,
          },
        ],
      };
    }
    return { values: [] };
  });
  await expect(
    restoreReadingNotesBackupForCatalog(backup, 'primary', () => commitAllowed),
  ).resolves.toEqual({
    matchedBookCount: 0,
    stagedBookCount: 0,
    skippedBookCount: 0,
  });
  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.run).not.toHaveBeenCalled();
});

it('reconciles unchanged pendingNativePreferences revisions and preserves newer concurrent revisions after native restore', async () => {
  const { getPreferencesByPrefix, restoreReadingNotesBackup, setPreference } =
    await import('./database');
  const { bookmarksPreferenceKey, parseReadingNotesBackup, serializeReadingNotesBackup } =
    await import('../reader/notes-backup');
  await openAndClearMocks();
  mocks.setDatabaseVersion(STUDY_STORAGE_MIGRATION_VERSION);

  const bookA = 'primary:82:1406';
  const bookB = 'primary:82:1407';
  const keyA = bookmarksPreferenceKey(bookA);
  const keyB = bookmarksPreferenceKey(bookB);

  const localBookmarkA = {
    id: 'bm-local-a',
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-1.xhtml',
    percentage: 0.1,
    label: 'Local A',
    savedAt: '2026-01-01T00:00:00.000Z',
  };
  const restoredBookmarkA = {
    id: 'bm-restored-a',
    cfi: 'epubcfi(/6/4!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.2,
    label: 'Restored A',
    savedAt: '2026-01-02T00:00:00.000Z',
  };
  const localBookmarkB = {
    id: 'bm-local-b',
    cfi: 'epubcfi(/6/2!/4/2)',
    href: 'chapter-1.xhtml',
    percentage: 0.15,
    label: 'Local B',
    savedAt: '2026-01-01T00:00:00.000Z',
  };
  const restoredBookmarkB = {
    id: 'bm-restored-b',
    cfi: 'epubcfi(/6/4!/4/2)',
    href: 'chapter-2.xhtml',
    percentage: 0.3,
    label: 'Restored B',
    savedAt: '2026-01-02T00:00:00.000Z',
  };
  const newerConcurrentBookmarkB = {
    id: 'bm-concurrent-b',
    cfi: 'epubcfi(/6/6!/4/2)',
    href: 'chapter-3.xhtml',
    percentage: 0.5,
    label: 'Concurrent B',
    savedAt: '2026-01-03T00:00:00.000Z',
  };

  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: bookA,
          title: 'Book A',
          author: null,
          series: null,
          bookmarks: [restoredBookmarkA],
          annotations: [],
        },
        {
          bookId: bookB,
          title: 'Book B',
          author: null,
          series: null,
          bookmarks: [restoredBookmarkB],
          annotations: [],
        },
      ],
      'a'.repeat(64),
    ),
  );

  let queuedBeforeSnapshot = false;
  let concurrentWriteB: Promise<void> | null = null;
  let initialWriteA: Promise<void> | null = null;
  let initialWriteB: Promise<void> | null = null;
  const storedPreferences = new Map<string, string>();

  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement.startsWith('SELECT key, value FROM preferences')) {
      if (!queuedBeforeSnapshot) {
        queuedBeforeSnapshot = true;
        initialWriteA = setPreference(keyA, JSON.stringify([localBookmarkA]));
        initialWriteB = setPreference(keyB, JSON.stringify([localBookmarkB]));
      }
      return {
        values: [...storedPreferences.entries()].map(([key, value]) => ({ key, value })),
      };
    }
    return { values: [] };
  });

  mocks.executeSet.mockImplementation(async (tasks) => {
    for (const task of tasks) {
      if (task.statement?.includes('INSERT INTO preferences') && Array.isArray(task.values)) {
        for (let index = 0; index < task.values.length; index += 3) {
          storedPreferences.set(String(task.values[index]), String(task.values[index + 1]));
        }
      }
    }
    if (!concurrentWriteB) {
      concurrentWriteB = setPreference(keyB, JSON.stringify([newerConcurrentBookmarkB]));
    }
    return { changes: { changes: tasks.length } };
  });

  await expect(restoreReadingNotesBackup(backup, 'primary')).resolves.toBe(2);
  await Promise.all([initialWriteA, initialWriteB, concurrentWriteB]);

  const finalPrefs = await getPreferencesByPrefix(['readerBookmarks:primary:']);
  const finalBookmarksA = JSON.parse(finalPrefs.get(keyA) ?? '[]') as Array<{ id: string }>;
  const finalBookmarksB = JSON.parse(finalPrefs.get(keyB) ?? '[]') as Array<{ id: string }>;

  expect(finalBookmarksA.map((item) => item.id).sort()).toEqual(['bm-local-a', 'bm-restored-a']);
  expect(finalBookmarksB.map((item) => item.id)).toEqual(['bm-concurrent-b']);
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

it('clears multiple native downloads in one SQLite statement set', async () => {
  const { removeDownloads } = await import('./database');
  await openAndClearMocks();

  await removeDownloads(['primary:1:10', 'primary:1:11']);

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const [tasks] = mocks.executeSet.mock.calls[0] ?? [];
  expect(tasks).toHaveLength(6);
  expect(tasks?.map((task) => task.values?.[0])).toEqual([
    'primary:1:10',
    'primary:1:10',
    'primary:1:10',
    'primary:1:11',
    'primary:1:11',
    'primary:1:11',
  ]);
  expect(tasks?.[0]?.statement).toContain('UPDATE books SET');
  expect(tasks?.[1]?.statement).toContain('DELETE FROM preferences');
  expect(tasks?.[2]?.statement).toContain('DELETE FROM books');
});

it('purges server-scoped preferences atomically on native removeServer', async () => {
  const { removeServer } = await import('./database');
  await openAndClearMocks();

  await removeServer('primary');

  expect(mocks.db.query).toHaveBeenCalledExactlyOnceWith(
    'SELECT id FROM server_config ORDER BY last_connected_at DESC LIMIT 1',
  );
  expect(mocks.executeSet).toHaveBeenCalledOnce();
  const [tasks] = mocks.executeSet.mock.calls[0] ?? [];
  expect(tasks).toHaveLength(3);
  expect(tasks?.[0]?.statement).toContain('DELETE FROM preferences');
  expect(tasks?.[0]?.statement).toContain('ORDER BY last_connected_at DESC LIMIT 1');
  expect(tasks?.[0]?.statement).toContain('substr(key, 1, length(?)) = ?');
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
    'readerReturnStack:primary:',
    'readerReturnStack:primary:',
    'readerNoteMeta:primary:',
    'readerNoteMeta:primary:',
    'primary',
    'primary',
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

it('preserves pending global filters while removing a non-active native server', async () => {
  const { removeServer, setPreferences } = await import('./database');
  await openAndClearMocks();
  mocks.db.query.mockResolvedValueOnce({ values: [{ id: 'active-server' }] });

  let releaseRemoval!: () => void;
  const removalGate = new Promise<void>((resolve) => {
    releaseRemoval = resolve;
  });
  mocks.executeSet.mockImplementationOnce(async () => {
    await removalGate;
    return { changes: { changes: 0 } };
  });

  const removal = removeServer('old-server');
  await vi.waitFor(() => expect(mocks.executeSet).toHaveBeenCalledOnce());
  const pendingPreference = setPreferences(
    new Map([
      ['libraryAuthor', 'Ursula K. Le Guin'],
      ['readerBookmarks:old-server:1:10', '[{"cfi":"epubcfi(/6/2)"}]'],
    ]),
  );
  releaseRemoval();

  await removal;
  await pendingPreference;

  expect(mocks.db.run).toHaveBeenCalledOnce();
  const runValues = mocks.db.run.mock.calls[0]?.[1] ?? [];
  expect(runValues).toContain('libraryAuthor');
  expect(runValues).toContain('Ursula K. Le Guin');
  expect(runValues).not.toContain('readerBookmarks:old-server:1:10');
});

it('settles pending filter writes when replacing the active native server', async () => {
  const { saveServer, setPreference } = await import('./database');
  await openAndClearMocks();
  mocks.db.query.mockResolvedValueOnce({
    values: [{ id: 'old-server', credential_ref: 'old-key' }],
  });

  let releaseReplacement!: () => void;
  const replacementGate = new Promise<void>((resolve) => {
    releaseReplacement = resolve;
  });
  mocks.executeSet.mockImplementationOnce(async () => {
    await replacementGate;
    return { changes: { changes: 0 } };
  });

  const replacement = saveServer(
    { ...testServer, id: 'new-server', credentialRef: 'new-key' },
    { replaceServerId: 'old-server' },
  );
  await vi.waitFor(() => expect(mocks.executeSet).toHaveBeenCalledOnce());
  const pendingPreference = setPreference('libraryAuthor', 'Old server author');
  releaseReplacement();

  await replacement;
  await pendingPreference;

  expect(mocks.db.run).not.toHaveBeenCalled();
});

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

it('records v1-to-v11 migrations and commits v12 in one transactional executeSet', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.setDatabaseVersion(0);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.executeSet.mockClear();

  await openDatabase();

  expect(mocks.executeSet).toHaveBeenCalledOnce();
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    'PRAGMA busy_timeout = 5000;',
    "PRAGMA table_info('books');",
    "PRAGMA table_info('sync_queue');",
    "PRAGMA table_info('reading_state');",
    "PRAGMA index_list('books');",
    "PRAGMA table_info('bookmarks');",
    "PRAGMA table_info('reading_history');",
    "PRAGMA table_info('staged_reading_notes');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(21);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  const migrationCalls = mocks.db.execute.mock.calls.slice(1);
  expect(migrationCalls).toHaveLength(20);
  expect(migrationCalls.map(([, transaction]) => transaction)).toEqual(Array(20).fill(true));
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
    expect.stringContaining('CREATE TABLE IF NOT EXISTS annotations'),
    expect.stringContaining('ALTER TABLE sync_queue ADD COLUMN last_error_key'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN has_cover_image'),
    expect.stringContaining('ALTER TABLE reading_state ADD COLUMN local_synced_at'),
    expect.stringContaining('CREATE TABLE IF NOT EXISTS series_fingerprints'),
    expect.stringContaining('ALTER TABLE bookmarks ADD COLUMN chapter_title'),
    expect.stringContaining('ALTER TABLE sync_queue ADD COLUMN conflict_hold'),
    expect.stringContaining('CREATE TABLE IF NOT EXISTS staged_reading_notes'),
    expect.stringContaining('ALTER TABLE staged_reading_notes ADD COLUMN reading_state_json'),
    expect.stringContaining('ALTER TABLE books ADD COLUMN genres_json'),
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
    'PRAGMA user_version = 9;',
    'PRAGMA user_version = 10;',
    'PRAGMA user_version = 11;',
    'PRAGMA user_version = 13;',
    'PRAGMA user_version = 14;',
    'PRAGMA user_version = 15;',
    'PRAGMA user_version = 16;',
    'PRAGMA user_version = 17;',
    'PRAGMA user_version = 18;',
    'PRAGMA user_version = 19;',
    'PRAGMA user_version = 20;',
    'PRAGMA user_version = 21;',
  ]);
  const v12Tasks = mocks.executeSet.mock.calls[0]?.[0] ?? [];
  expect(v12Tasks.map((task) => task.statement)).toEqual([
    'ALTER TABLE books ADD COLUMN writers_json TEXT',
    expect.stringContaining('CREATE TABLE IF NOT EXISTS server_libraries'),
    expect.stringContaining('CREATE TABLE IF NOT EXISTS shelves'),
    expect.stringContaining('CREATE TABLE IF NOT EXISTS shelf_items'),
    expect.stringContaining('CREATE INDEX IF NOT EXISTS shelves_server_kind_idx'),
    `PRAGMA user_version = ${V12_MIGRATION_VERSION};`,
  ]);
});

it('saves secondary EPUB progress locally without inserting into sync_queue', async () => {
  const { markBookCompleted, saveLocalProgress } = await import('./database');
  await openAndClearMocks();
  const siblingBook = {
    ...book,
    id: 'server:1:10:2115',
    fileId: 2115,
    chapterEpubIndex: 1,
    multiFileChapter: true,
    syncProgress: false,
  };

  await saveLocalProgress(siblingBook, readingState.cfi, readingState.xpath, 0.5, 1);
  await markBookCompleted(siblingBook);

  expect(mocks.executeSet).toHaveBeenCalledTimes(2);
  const [progressTasks, completionTasks] = mocks.executeSet.mock.calls;
  expect(progressTasks?.[0]?.map((task) => task.statement)).toEqual([
    expect.stringContaining('pending_sync=0'),
    'DELETE FROM sync_queue WHERE book_id=?',
    expect.stringContaining('UPDATE books'),
  ]);
  expect(completionTasks?.[0]?.map((task) => task.statement)).toEqual([
    expect.stringContaining('UPDATE books'),
    expect.stringContaining('pending_sync=0'),
    'DELETE FROM sync_queue WHERE book_id=?',
  ]);
});

it('reads native series fingerprints and active series book presence behind the transaction queue', async () => {
  const { getSeriesSyncState } = await import('./database');
  await openAndClearMocks();
  mocks.db.query
    .mockResolvedValueOnce({
      values: [
        {
          series_id: 42,
          library_id: 2,
          name: 'Dune',
          format: 3,
          pages: 412,
          pages_read: 120,
          created: '2026-01-01T00:00:00Z',
          latest_read_date: '2026-02-01T00:00:00Z',
          last_chapter_added_utc: '2026-01-15T00:00:00Z',
        },
      ],
    })
    .mockResolvedValueOnce({
      values: [{ series_id: 42 }],
    });

  const syncState = await getSeriesSyncState('server');

  expect(mocks.db.query).toHaveBeenCalledTimes(2);
  expect(syncState.seriesIdsWithBooks).toEqual(new Set([42]));
  expect(syncState.fingerprints.get(42)).toEqual({
    seriesId: 42,
    libraryId: 2,
    name: 'Dune',
    format: 3,
    pages: 412,
    pagesRead: 120,
    created: '2026-01-01T00:00:00Z',
    latestReadDate: '2026-02-01T00:00:00Z',
    lastChapterAddedUtc: '2026-01-15T00:00:00Z',
  });
});

it('upgrades a v13 database with migrations v14..v16 and maps has_cover_image in getBooks and getBookById', async () => {
  const { getBookById, getBooks, openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.setDatabaseVersion(13);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.executeSet.mockClear();

  await openDatabase();

  expect(mocks.executeSet).not.toHaveBeenCalled();
  expect(mocks.db.execute).toHaveBeenCalledTimes(9);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    2,
    'ALTER TABLE books ADD COLUMN has_cover_image INTEGER;\nPRAGMA user_version = 14;',
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    3,
    expect.stringContaining('PRAGMA user_version = 15;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    4,
    expect.stringContaining('PRAGMA user_version = 16;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    5,
    expect.stringContaining('PRAGMA user_version = 17;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    6,
    expect.stringContaining('PRAGMA user_version = 18;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    7,
    expect.stringContaining('PRAGMA user_version = 19;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    8,
    expect.stringContaining('PRAGMA user_version = 20;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    9,
    expect.stringContaining('PRAGMA user_version = 21;'),
    true,
  );

  const missingCoverRow = {
    id: 'server:2:20',
    server_id: 'server',
    library_id: 1,
    series_id: 2,
    volume_id: 20,
    chapter_id: 20,
    title: 'Missing Cover',
    author: null,
    series: null,
    description_html: null,
    format: 'epub',
    pages: 100,
    pages_read: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    last_read_at: null,
    download_path: null,
    download_status: 'none',
    file_size: null,
    remote_available: 1,
    has_cover_image: 0,
  };
  mocks.db.query
    .mockResolvedValueOnce({
      values: [
        {
          id: 'server:1:10',
          server_id: 'server',
          library_id: 1,
          series_id: 1,
          volume_id: 10,
          chapter_id: 10,
          title: 'Unknown Cover',
          author: null,
          series: null,
          description_html: null,
          format: 'epub',
          pages: 100,
          pages_read: 0,
          created_at: '2026-01-01T00:00:00.000Z',
          last_read_at: null,
          download_path: null,
          download_status: 'none',
          file_size: null,
          remote_available: 1,
          has_cover_image: null,
        },
        missingCoverRow,
        {
          id: 'server:3:30',
          server_id: 'server',
          library_id: 1,
          series_id: 3,
          volume_id: 30,
          chapter_id: 30,
          title: 'Present Cover',
          author: null,
          series: null,
          description_html: null,
          format: 'epub',
          pages: 100,
          pages_read: 0,
          created_at: '2026-01-01T00:00:00.000Z',
          last_read_at: null,
          download_path: null,
          download_status: 'none',
          file_size: null,
          remote_available: 1,
          has_cover_image: 1,
        },
      ],
    })
    .mockResolvedValueOnce({ values: [missingCoverRow] });

  const rows = await getBooks('server');
  expect(rows.map((row) => [row.seriesId, row.hasCoverImage])).toEqual([
    [1, undefined],
    [2, false],
    [3, true],
  ]);
  const single = await getBookById('server:2:20');
  expect(single?.hasCoverImage).toBe(false);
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
    ["PRAGMA index_list('books');"],
    ["PRAGMA table_info('bookmarks');"],
    ["PRAGMA table_info('reading_history');"],
    ["PRAGMA table_info('staged_reading_notes');"],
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
  events.length = 0;
  mocks.db.query.mockRejectedValue(new Error('database disk image is malformed'));
  mocks.db.close.mockImplementationOnce(async () => void events.push('corrupt:close'));
  mocks.sqlite.closeConnection.mockImplementationOnce(
    async () => void events.push('corrupt:closeConnection'),
  );
  mocks.deleteFile.mockImplementation(
    async ({ path }) => void events.push(`corrupt:unlink:${path}`),
  );
  await expect(resetLocalDatabase()).resolves.toBeUndefined();
  expect(mocks.db.query.mock.calls).toEqual([['PRAGMA busy_timeout = 100;']]);
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(events).toEqual([
    'corrupt:close',
    'corrupt:closeConnection',
    'corrupt:unlink:file:///data/data/app/databases/turnleafSQLite.db-wal',
    'corrupt:unlink:file:///data/data/app/databases/turnleafSQLite.db-shm',
    'corrupt:unlink:file:///data/data/app/databases/turnleafSQLite.db-journal',
    'corrupt:unlink:file:///data/data/app/databases/backup-turnleafSQLite.db',
    'corrupt:unlink:file:///data/data/app/databases/turnleafSQLite.db',
  ]);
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

it('reconciles native SQLite legacy null file_id bridge rows into file-scoped book IDs in one transaction', async () => {
  const { getBooks, reconcileBooks } = await import('./database');
  await openAndClearMocks();
  mocks.db.query.mockResolvedValueOnce({
    values: [{ id: 'server:1:10', chapter_id: 10, file_id: 'null' }],
  });

  await reconcileBooks('server', [
    {
      ...book,
      id: 'server:1:10:2114',
      fileId: 2114,
      multiFileChapter: true,
      syncProgress: true,
    },
    {
      ...book,
      id: 'server:1:10:2115',
      fileId: 2115,
      chapterEpubIndex: 1,
      multiFileChapter: true,
      syncProgress: false,
    },
  ]);

  expect(mocks.executeSet).toHaveBeenCalledTimes(1);
  const statements = mocks.executeSet.mock.calls[0]?.[0]?.map((task) => task.statement);
  expect(statements).toEqual(
    expect.arrayContaining([
      expect.stringContaining('INSERT INTO books (id,'),
      'UPDATE reading_state SET book_id = ? WHERE book_id = ?',
      'UPDATE sync_queue SET book_id = ? WHERE book_id = ?',
      expect.stringContaining('UPDATE OR REPLACE preferences'),
    ]),
  );

  mocks.db.query.mockResolvedValueOnce({
    values: [
      {
        id: 'server:1:10:2114',
        server_id: 'server',
        library_id: 1,
        series_id: 1,
        volume_id: 10,
        chapter_id: 10,
        file_id: 'null',
        file_name: null,
        title: 'Book',
        author: null,
        series: null,
        format: 'epub',
        pages: 100,
        pages_read: 0,
        created_at: '2026-01-01T00:00:00.000Z',
        last_read_at: null,
        download_path: null,
        download_status: 'none',
        file_size: 'null',
        remote_file_size: '',
        chapter_epub_index: 0,
        multi_file_chapter: 1,
        sync_progress: 1,
        remote_available: 1,
      },
    ],
  });
  await expect(getBooks('server', { includeDescription: false })).resolves.toMatchObject([
    {
      id: 'server:1:10:2114',
      fileId: null,
      fileSize: null,
      remoteFileSize: null,
    },
  ]);
});

it('checks PRAGMA table_info before ALTER TABLE ADD COLUMN and skips already-existing columns', async () => {
  const { migrateDatabase } = await import('./database');
  mocks.setDatabaseVersion(7);
  const existingColumns = new Set([
    'id',
    'remote_file_size',
    'downloaded_bytes',
    'file_id',
    'sync_progress',
  ]);
  mocks.db.query.mockImplementation(async (statement: string) => {
    if (statement === "PRAGMA table_info('books');") {
      return { values: [...existingColumns].map((name) => ({ name })) };
    }
    return { values: [] };
  });

  await migrateDatabase(mocks.db);

  expect(mocks.db.query).toHaveBeenCalledWith("PRAGMA table_info('books');");
  expect(mocks.executeSet.mock.calls.map(([tasks]) => tasks.at(-1)?.statement)).toEqual([
    'PRAGMA user_version = 11;',
    'PRAGMA user_version = 12;',
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(12);
  const [v8Call, v9Call, v10Call, , v14Call, , v16Call] = mocks.db.execute.mock.calls;
  const [v8Statement = '', v8Tx] = v8Call ?? [];
  const [v9Statement = '', v9Tx] = v9Call ?? [];
  const [v10Statement = '', v10Tx] = v10Call ?? [];
  const [v14Statement = '', v14Tx] = v14Call ?? [];
  const [v16Statement = '', v16Tx] = v16Call ?? [];

  expect(v8Tx).toBe(true);
  expect(v8Statement).not.toContain('remote_file_size');
  expect(v8Statement).not.toContain('downloaded_bytes');
  expect(v8Statement).toContain('ALTER TABLE books ADD COLUMN downloaded_pages INTEGER;');
  expect(v8Statement).toContain('ALTER TABLE books ADD COLUMN chapter_key TEXT;');
  expect(v8Statement.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 8;');

  expect(v9Tx).toBe(true);
  expect(v9Statement).not.toContain('remote_file_size');
  expect(v9Statement).not.toContain('ADD COLUMN file_id');
  expect(v9Statement).not.toContain('ADD COLUMN sync_progress');
  expect(v9Statement).toContain('ALTER TABLE books ADD COLUMN file_name TEXT;');
  expect(v9Statement).toContain(
    'ALTER TABLE books ADD COLUMN chapter_epub_index INTEGER NOT NULL DEFAULT 0;',
  );
  expect(v9Statement).toContain(
    'ALTER TABLE books ADD COLUMN multi_file_chapter INTEGER NOT NULL DEFAULT 0;',
  );
  expect(v9Statement).toContain(
    'CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);',
  );
  expect(v9Statement.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 9;');

  expect(v10Tx).toBe(true);
  expect(v10Statement).toContain('ALTER TABLE books ADD COLUMN sort_order REAL;');
  expect(v10Statement).toContain('ALTER TABLE books ADD COLUMN min_number REAL;');
  expect(v10Statement).toContain('ALTER TABLE books ADD COLUMN volume_number REAL;');
  expect(v10Statement.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 10;');

  expect(v14Tx).toBe(true);
  expect(v14Statement).toBe(
    'ALTER TABLE books ADD COLUMN has_cover_image INTEGER;\nPRAGMA user_version = 14;',
  );

  expect(v16Tx).toBe(true);
  expect(v16Statement.trim().split('\n').at(-1)).toBe('PRAGMA user_version = 16;');
});

it('gates concurrent openDatabase, reads, and writes until resetLocalDatabase finishes deleting', async () => {
  const { getPreferences, openDatabase, resetLocalDatabase, saveLocalProgress } =
    await import('./database');
  await openDatabase();
  mocks.reset();
  mocks.setDatabaseVersion(8);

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
    return { version: 8 };
  });
  mocks.executeSet.mockImplementation(async (tasks: capSQLiteSet[]) => {
    const lastStatement = tasks.at(-1)?.statement;
    events.push(
      lastStatement === 'PRAGMA user_version = 11;'
        ? 'study-migration'
        : lastStatement === 'PRAGMA user_version = 12;'
          ? 'shelf-migration'
          : 'write',
    );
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
    "query:PRAGMA index_list('books');",
    'migrate',
    expect.stringContaining('query:SELECT key, value FROM preferences'),
    expect.stringContaining('query:SELECT id FROM books'),
    'study-migration',
    'shelf-migration',
    "query:PRAGMA table_info('sync_queue');",
    'migrate',
    'migrate',
    "query:PRAGMA table_info('reading_state');",
    'migrate',
    'migrate',
    "query:PRAGMA table_info('bookmarks');",
    "query:PRAGMA table_info('reading_history');",
    'migrate',
    'migrate',
    expect.stringContaining('query:SELECT key, value FROM preferences'),
    'query:SELECT id FROM books',
    'query:SELECT id FROM server_config',
    'migrate',
    "query:PRAGMA table_info('staged_reading_notes');",
    'migrate',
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
  mocks.setDatabaseVersion(8);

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
  expect(setupEvents.slice(-21)).toEqual([
    'query:PRAGMA busy_timeout = 5000;',
    "query:PRAGMA table_info('books');",
    'migrate:ok',
    "query:PRAGMA index_list('books');",
    'migrate:ok',
    expect.stringContaining('query:SELECT key, value FROM preferences'),
    "query:PRAGMA table_info('sync_queue');",
    'migrate:ok',
    'migrate:ok',
    "query:PRAGMA table_info('reading_state');",
    'migrate:ok',
    'migrate:ok',
    "query:PRAGMA table_info('bookmarks');",
    "query:PRAGMA table_info('reading_history');",
    'migrate:ok',
    'migrate:ok',
    expect.stringContaining('query:SELECT key, value FROM preferences'),
    'migrate:ok',
    "query:PRAGMA table_info('staged_reading_notes');",
    'migrate:ok',
    'migrate:ok',
  ]);

  await resetLocalDatabase();
  mocks.reset();
  mocks.setDatabaseVersion(8);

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
  expect(migrateEvents.slice(-21)).toEqual([
    'query:PRAGMA busy_timeout = 5000;',
    "query:PRAGMA table_info('books');",
    'migrate:ok',
    "query:PRAGMA index_list('books');",
    'migrate:ok',
    expect.stringContaining('query:SELECT key, value FROM preferences'),
    "query:PRAGMA table_info('sync_queue');",
    'migrate:ok',
    'migrate:ok',
    "query:PRAGMA table_info('reading_state');",
    'migrate:ok',
    'migrate:ok',
    "query:PRAGMA table_info('bookmarks');",
    "query:PRAGMA table_info('reading_history');",
    'migrate:ok',
    'migrate:ok',
    expect.stringContaining('query:SELECT key, value FROM preferences'),
    'migrate:ok',
    "query:PRAGMA table_info('staged_reading_notes');",
    'migrate:ok',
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
      return { version: 21 };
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
      return { version: 21 };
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
    'old:query:PRAGMA busy_timeout = 100;',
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
  expect(events.slice(7)).toEqual([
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
        return { version: 21 };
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
      return { version: 21 };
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
    'PRAGMA busy_timeout = 100;',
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
        resolveGetVersion = () => resolve({ version: 21 });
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

  expect(mocks.executeSet.mock.calls.map(([tasks]) => tasks.at(-1)?.statement)).toEqual([
    'PRAGMA user_version = 11;',
    'PRAGMA user_version = 12;',
  ]);
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    'PRAGMA busy_timeout = 5000;',
    "PRAGMA table_info('books');",
    "PRAGMA index_list('books');",
    expect.stringContaining("WHERE key LIKE 'readerAnnotations:%'"),
    "PRAGMA table_info('sync_queue');",
    "PRAGMA table_info('reading_state');",
    "PRAGMA table_info('bookmarks');",
    "PRAGMA table_info('reading_history');",
    expect.stringContaining('FROM preferences'),
    "PRAGMA table_info('staged_reading_notes');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(13);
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
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    3,
    `${migrations[8]!.statements.trim()}\nPRAGMA user_version = 9;`,
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    4,
    expect.stringContaining('ALTER TABLE books ADD COLUMN sort_order REAL;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    6,
    'ALTER TABLE books ADD COLUMN has_cover_image INTEGER;\nPRAGMA user_version = 14;',
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    7,
    expect.stringContaining('PRAGMA user_version = 15;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    8,
    expect.stringContaining('CREATE TABLE IF NOT EXISTS series_fingerprints'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    8,
    expect.stringContaining('PRAGMA user_version = 16;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    9,
    expect.stringContaining('PRAGMA user_version = 17;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    10,
    expect.stringContaining('PRAGMA user_version = 18;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    11,
    expect.stringContaining('PRAGMA user_version = 19;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    12,
    expect.stringContaining('PRAGMA user_version = 20;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    13,
    expect.stringContaining('PRAGMA user_version = 21;'),
    true,
  );
});

it('skips all ALTER TABLE ADD COLUMN statements and advances user_version when v8 through v15 columns already exist at v7', async () => {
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
        { cid: 25, name: 'file_id', type: 'INTEGER' },
        { cid: 26, name: 'file_name', type: 'TEXT' },
        { cid: 27, name: 'chapter_epub_index', type: 'INTEGER' },
        { cid: 28, name: 'multi_file_chapter', type: 'INTEGER' },
        { cid: 29, name: 'sync_progress', type: 'INTEGER' },
        { cid: 30, name: 'sort_order', type: 'REAL' },
        { cid: 31, name: 'min_number', type: 'REAL' },
        { cid: 32, name: 'volume_number', type: 'REAL' },
        { cid: 33, name: 'writers_json', type: 'TEXT' },
        { cid: 34, name: 'has_cover_image', type: 'INTEGER' },
        { cid: 35, name: 'genres_json', type: 'TEXT' },
        { cid: 36, name: 'tags_json', type: 'TEXT' },
        { cid: 37, name: 'taxonomy_synced', type: 'INTEGER' },
      ],
    })
    .mockResolvedValueOnce({
      values: [{ name: 'books_server_file_idx' }],
    })
    .mockResolvedValueOnce({
      values: [],
    })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'book_id', type: 'TEXT' },
        { cid: 8, name: 'last_error_key', type: 'TEXT' },
        { cid: 9, name: 'last_error_params', type: 'TEXT' },
        { cid: 10, name: 'conflict_hold', type: 'INTEGER' },
        { cid: 11, name: 'conflict_remote_json', type: 'TEXT' },
        { cid: 12, name: 'conflict_baseline_page_num', type: 'INTEGER' },
        { cid: 13, name: 'conflict_baseline_xpath', type: 'TEXT' },
        { cid: 14, name: 'conflict_baseline_updated_at', type: 'TEXT' },
      ],
    })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'book_id', type: 'TEXT' },
        { cid: 13, name: 'local_synced_at', type: 'TEXT' },
      ],
    })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'id', type: 'TEXT' },
        { cid: 19, name: 'chapter_title', type: 'TEXT' },
      ],
    })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'book_id', type: 'TEXT' },
        { cid: 7, name: 'chapter_title', type: 'TEXT' },
        { cid: 8, name: 'excerpt', type: 'TEXT' },
      ],
    })
    .mockResolvedValueOnce({ values: [] })
    .mockResolvedValueOnce({
      values: [
        { cid: 0, name: 'staged_id', type: 'TEXT' },
        { cid: 15, name: 'reading_state_json', type: 'TEXT' },
      ],
    });

  await openDatabase();

  expect(mocks.executeSet.mock.calls.map(([tasks]) => tasks.at(-1)?.statement)).toEqual([
    'PRAGMA user_version = 11;',
    'PRAGMA user_version = 12;',
  ]);
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    'PRAGMA busy_timeout = 5000;',
    "PRAGMA table_info('books');",
    "PRAGMA index_list('books');",
    expect.stringContaining("WHERE key LIKE 'readerAnnotations:%'"),
    "PRAGMA table_info('sync_queue');",
    "PRAGMA table_info('reading_state');",
    "PRAGMA table_info('bookmarks');",
    "PRAGMA table_info('reading_history');",
    expect.stringContaining('FROM preferences'),
    "PRAGMA table_info('staged_reading_notes');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(13);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(2, 'PRAGMA user_version = 8;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    3,
    [
      'CREATE INDEX IF NOT EXISTS books_server_file_idx ON books(server_id, file_id);',
      'PRAGMA user_version = 9;',
    ].join('\n'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(4, 'PRAGMA user_version = 10;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(5, 'PRAGMA user_version = 13;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(6, 'PRAGMA user_version = 14;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    7,
    [
      'UPDATE reading_state SET local_synced_at=synced_local_updated_at\n        WHERE local_synced_at IS NULL AND synced_local_updated_at IS NOT NULL;',
      'PRAGMA user_version = 15;',
    ].join('\n'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    8,
    expect.stringContaining('PRAGMA user_version = 16;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(9, 'PRAGMA user_version = 17;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(10, 'PRAGMA user_version = 18;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    11,
    expect.stringContaining('PRAGMA user_version = 19;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(12, 'PRAGMA user_version = 20;', true);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(13, 'PRAGMA user_version = 21;', true);
});

it('upgrades v15 to v16 transactionally and retries cleanly if the v16 execute call fails', async () => {
  const { openDatabase, resetLocalDatabase } = await import('./database');
  await resetLocalDatabase();
  mocks.setDatabaseVersion(15);
  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();
  mocks.db.execute
    .mockResolvedValueOnce({ changes: { changes: 0 } })
    .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

  await expect(openDatabase()).rejects.toThrow('SQLITE_BUSY: database is locked');
  expect(mocks.db.execute).toHaveBeenCalledTimes(2);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining('CREATE TABLE IF NOT EXISTS series_fingerprints'),
    true,
  );

  mocks.db.execute.mockClear();
  mocks.db.query.mockClear();

  await expect(openDatabase()).resolves.toBe(mocks.db);
  expect(mocks.db.query.mock.calls.map(([sql]) => sql)).toEqual([
    'PRAGMA journal_mode = WAL;',
    'PRAGMA busy_timeout = 5000;',
    "PRAGMA table_info('bookmarks');",
    "PRAGMA table_info('reading_history');",
    "PRAGMA table_info('sync_queue');",
    expect.stringContaining('FROM preferences'),
    "PRAGMA table_info('staged_reading_notes');",
    "PRAGMA table_info('books');",
  ]);
  expect(mocks.db.execute).toHaveBeenCalledTimes(7);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(1, 'PRAGMA synchronous = NORMAL;', false);
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining('PRAGMA user_version = 16;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    3,
    expect.stringContaining('PRAGMA user_version = 17;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    4,
    expect.stringContaining('PRAGMA user_version = 18;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    5,
    expect.stringContaining('PRAGMA user_version = 19;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    6,
    expect.stringContaining('PRAGMA user_version = 20;'),
    true,
  );
  expect(mocks.db.execute).toHaveBeenNthCalledWith(
    7,
    expect.stringContaining('PRAGMA user_version = 21;'),
    true,
  );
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

it('deletes a single series fingerprint on native SQLite via parameterized write', async () => {
  const { deleteSeriesFingerprint } = await import('./database');
  await deleteSeriesFingerprint('primary', 82);
  expect(mocks.db.run).toHaveBeenCalledWith(
    'DELETE FROM series_fingerprints WHERE server_id = ? AND series_id = ?',
    ['primary', 82],
  );
});

it('uses half-open key/book_id ranges and NOT EXISTS study filters in native getPreferencesByPrefix, restoreReadingNotesBackup, and getBookNoteMetadata', async () => {
  const {
    getBookNoteMetadata,
    getPreferencesByPrefix,
    openDatabase,
    resetLocalDatabase,
    restoreReadingNotesBackup,
  } = await import('./database');
  const {
    parseReadingNotesBackup,
    readingNotePreferencePrefixesForServer,
    serializeReadingNotesBackup,
  } = await import('../reader/notes-backup');
  await resetLocalDatabase();
  mocks.reset();
  await openDatabase();
  mocks.db.query.mockClear();
  mocks.executeSet.mockClear();

  const queries: Array<{ statement: string; values: unknown[] | undefined }> = [];
  mocks.db.query.mockImplementation(async (statement: string, values?: unknown[]) => {
    queries.push({ statement, values });
    if (statement.startsWith('SELECT key, value FROM preferences')) {
      return {
        values: [{ key: 'readerBookmarks:primary:1:10', value: '[]' }],
      };
    }
    if (statement.includes('FROM annotations')) {
      return {
        values: [
          {
            id: 'primary:1:11:ann-1',
            book_id: 'primary:1:11',
            cfi: 'epubcfi(/6/4!/4/2)',
            href: 'ch1.xhtml',
            percentage: 0.3,
            excerpt: 'Passage',
            note: 'Thought',
            created_at: '2026-10-01T00:00:00.000Z',
            chapter_title: 'Chapter 1',
          },
        ],
      };
    }
    if (statement.includes('FROM bookmarks')) {
      return {
        values: [
          {
            id: 'primary:1:12:bm-1',
            book_id: 'primary:1:12',
            cfi: 'epubcfi(/6/2!/4/2)',
            href: 'ch2.xhtml',
            percentage: 0.5,
            label: 'Halfway',
            saved_at: '2026-10-01T00:00:00.000Z',
          },
        ],
      };
    }
    if (statement.startsWith('SELECT id, title, author, series FROM books')) {
      return {
        values: values?.includes('primary:1:11')
          ? [
              {
                id: 'primary:1:11',
                title: 'Dune',
                author: 'Frank Herbert',
                series: null,
              },
            ]
          : [],
      };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  const prefixes = readingNotePreferencePrefixesForServer('primary');
  const prefMap = await getPreferencesByPrefix(prefixes);
  expect(prefMap.get('readerBookmarks:primary:1:10')).toBe('[]');
  expect(JSON.parse(prefMap.get('readerAnnotations:primary:1:11') ?? '[]')).toEqual([
    {
      id: 'ann-1',
      cfi: 'epubcfi(/6/4!/4/2)',
      href: 'ch1.xhtml',
      percentage: 0.3,
      excerpt: 'Passage',
      note: 'Thought',
      createdAt: '2026-10-01T00:00:00.000Z',
      chapter: 'Chapter 1',
    },
  ]);
  expect(JSON.parse(prefMap.get('readerBookmarks:primary:1:12') ?? '[]')).toEqual([
    {
      id: 'bm-1',
      cfi: 'epubcfi(/6/2!/4/2)',
      href: 'ch2.xhtml',
      percentage: 0.5,
      label: 'Halfway',
      savedAt: '2026-10-01T00:00:00.000Z',
    },
  ]);

  expect(queries[0]?.statement).not.toContain('LIKE');
  expect(queries[0]?.statement).toContain('(key >= ? AND key < ?)');
  expect(queries[0]?.values).toEqual([
    'readerBookmarks:primary:',
    'readerBookmarks:primary;',
    'readerAnnotations:primary:',
    'readerAnnotations:primary;',
    'readerNoteMeta:primary:',
    'readerNoteMeta:primary;',
  ]);
  const annotationQuery = queries.find((q) => q.statement.includes('FROM annotations'));
  expect(annotationQuery?.statement).toContain('(book_id >= ? AND book_id < ?)');
  expect(annotationQuery?.statement).toContain(
    "NOT EXISTS (SELECT 1 FROM preferences WHERE preferences.key = 'readerAnnotations:' || annotations.book_id)",
  );
  expect(annotationQuery?.values).toEqual(['primary:', 'primary;']);

  const bookmarkQuery = queries.find((q) => q.statement.includes('FROM bookmarks'));
  expect(bookmarkQuery?.statement).toContain('(book_id >= ? AND book_id < ?)');
  expect(bookmarkQuery?.statement).toContain(
    "NOT EXISTS (SELECT 1 FROM preferences WHERE preferences.key = 'readerBookmarks:' || bookmarks.book_id)",
  );
  expect(bookmarkQuery?.values).toEqual(['primary:', 'primary;']);

  // Verify restoreReadingNotesBackup scopes queries to the target server namespace
  queries.length = 0;
  const backup = parseReadingNotesBackup(
    serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:1:11',
          title: 'Dune',
          author: 'Frank Herbert',
          series: null,
          bookmarks: [
            {
              id: 'bm-restored',
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'ch4.xhtml',
              percentage: 0.75,
              label: 'Restored',
              savedAt: '2026-10-02T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      'c'.repeat(64),
    ),
  );
  await expect(restoreReadingNotesBackup(backup, 'primary')).resolves.toBe(1);
  expect(queries[0]?.values).toEqual([
    'readerBookmarks:primary:',
    'readerBookmarks:primary;',
    'readerAnnotations:primary:',
    'readerAnnotations:primary;',
    'readerNoteMeta:primary:',
    'readerNoteMeta:primary;',
  ]);

  // Verify getBookNoteMetadata selects only 4 columns and chunks parameter lists > 500
  queries.length = 0;
  await expect(getBookNoteMetadata('primary', [])).resolves.toEqual([]);
  expect(queries).toHaveLength(0);

  const manyIds = Array.from({ length: 505 }, (_, i) => `primary:1:${i + 1}`);
  const metadata = await getBookNoteMetadata('primary', manyIds);
  expect(metadata).toEqual([
    { id: 'primary:1:11', title: 'Dune', author: 'Frank Herbert', series: null },
  ]);
  expect(queries).toHaveLength(2);
  expect(queries[0]?.statement).toMatch(
    /^SELECT id, title, author, series FROM books WHERE server_id = \? AND id IN \(/,
  );
  expect(queries[0]?.statement).not.toContain('reading_state');
  expect(queries[0]?.statement).not.toContain('sync_queue');
  expect(queries[0]?.values).toHaveLength(501);
  expect(queries[1]?.values).toHaveLength(6);
});

it('restores prior cached download columns on native SQLite when markDownloaded receives preserveCatalogBaseline restore fields', async () => {
  const { markDownloaded } = await import('./database');
  await openAndClearMocks();

  mocks.db.query.mockImplementation(async (statement: string, values?: unknown[]) => {
    if (statement.startsWith('SELECT 1 FROM books WHERE id=?')) {
      return { values: [{ '1': 1, id: values?.[0] }] };
    }
    return { values: mocks.defaultPragmaRows(statement) };
  });

  await markDownloaded('primary:40:700:902', 'books/primary-40-700.file-902.dl-old.epub', 10_000, {
    preserveCatalogBaseline: true,
    fileSize: 10_000,
    downloadStatus: 'available',
    remoteFileSize: 14_000,
    pages: 12,
    downloadedBytes: 10_000,
    downloadedPages: 9,
  });

  expect(mocks.db.run).toHaveBeenCalledOnce();
  const [sql, params] = mocks.db.run.mock.calls[0]!;
  expect(sql).toContain('remote_file_size=?');
  expect(sql).toContain('downloaded_pages=?');
  expect(params).toEqual([
    'books/primary-40-700.file-902.dl-old.epub',
    'available',
    10_000,
    14_000,
    12,
    10_000,
    9,
    'primary:40:700:902',
  ]);
});
