// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ThemesModule from './lib/themes/themes';

const mocks = vi.hoisted(() => {
  const dataFiles = new Map<string, string>([
    ['books/primary-1-10.epub', 'PK\x03\x04offline-epub'],
    ['turnleafSQLite.db', 'corrupt-sqlite-bytes'],
  ]);
  let corrupt = true;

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
    close: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ changes: { changes: 0 } })),
    executeSet: vi.fn(async (tasks: Array<{ statement?: string; values?: unknown[] }> = []) => {
      for (const task of tasks) {
        if (task.statement) {
          await db.run(task.statement, task.values ?? []);
        }
      }
      return { changes: { changes: tasks.length } };
    }),
    getVersion: vi.fn(async () => ({ version: 15 })),
    open: vi.fn(async () => {
      if (corrupt) {
        throw new Error('SQLiteDatabaseCorruptException: database disk image is malformed');
      }
    }),
    query: vi.fn(
      async (sql = '', _values?: unknown[]): Promise<{ values: Record<string, unknown>[] }> => ({
        values: defaultPragmaRows(sql),
      }),
    ),
    run: vi.fn(async (_sql = '', _values?: unknown[]) => ({ changes: { changes: 1 } })),
  };

  const sqlite = {
    checkConnectionsConsistency: vi.fn(async () => ({ result: true })),
    createConnection: vi.fn(async () => db),
    isConnection: vi.fn(async () => ({ result: false })),
    retrieveConnection: vi.fn(async () => db),
  };

  const closeConnection = vi.fn(async () => undefined);
  const legacyDeleteDatabase = vi.fn(async () => {
    throw new Error('CapacitorSQLite.deleteDatabase must not be called');
  });
  const nativeUnlinkDatabase = vi.fn(async () => {
    dataFiles.delete('turnleafSQLite.db');
    dataFiles.delete('turnleafSQLite.reset-pending');
    corrupt = false;
    return { deletedCount: 1 };
  });
  const markResetPending = vi.fn(async () => {
    dataFiles.set('turnleafSQLite.reset-pending', 'pending');
  });
  const getResetStatus = vi.fn(async () => ({
    pending: dataFiles.has('turnleafSQLite.reset-pending'),
  }));
  const writeDataFile = vi.fn(async ({ path, data }: { path: string; data: string }) => {
    dataFiles.set(path, data);
    return { uri: `file:///data/${path}` };
  });
  const readDataFile = vi.fn(async ({ path }: { path: string }) => {
    const content = dataFiles.get(path);
    if (content === undefined) {
      throw new Error(`File does not exist: ${path}`);
    }
    return { data: content };
  });
  const deleteDataFile = vi.fn(async ({ path }: { path: string }) => {
    dataFiles.delete(path);
  });

  return {
    closeConnection,
    dataFiles,
    db,
    defaultPragmaRows,
    deleteDataFile,
    getResetStatus,
    legacyDeleteDatabase,
    markResetPending,
    nativeUnlinkDatabase,
    readDataFile,
    reset() {
      corrupt = true;
      dataFiles.clear();
      dataFiles.set('books/primary-1-10.epub', 'PK\x03\x04offline-epub');
      dataFiles.set('turnleafSQLite.db', 'corrupt-sqlite-bytes');
      vi.clearAllMocks();
      db.execute.mockImplementation(async () => ({ changes: { changes: 0 } }));
      db.executeSet.mockImplementation(
        async (tasks: Array<{ statement?: string; values?: unknown[] }> = []) => {
          for (const task of tasks) {
            if (task.statement) {
              await db.run(task.statement, task.values ?? []);
            }
          }
          return { changes: { changes: tasks.length } };
        },
      );
      db.getVersion.mockImplementation(async () => ({ version: 15 }));
      db.query.mockImplementation(async (sql = '') => ({ values: defaultPragmaRows(sql) }));
      db.run.mockImplementation(async () => ({ changes: { changes: 1 } }));
      writeDataFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
        dataFiles.set(path, data);
        return { uri: `file:///data/${path}` };
      });
      readDataFile.mockImplementation(async ({ path }: { path: string }) => {
        const content = dataFiles.get(path);
        if (content === undefined) {
          throw new Error(`File does not exist: ${path}`);
        }
        return { data: content };
      });
      deleteDataFile.mockImplementation(async ({ path }: { path: string }) => {
        dataFiles.delete(path);
      });
    },
    setCorrupt(value: boolean) {
      corrupt = value;
    },
    sqlite,
    writeDataFile,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => 'android',
    isNativePlatform: () => true,
  },
  registerPlugin: () => ({
    deleteDatabase: mocks.nativeUnlinkDatabase,
    getResetStatus: mocks.getResetStatus,
    markResetPending: mocks.markResetPending,
  }),
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: {
    Data: 'DATA',
    Documents: 'DOCUMENTS',
  },
  Encoding: {
    UTF8: 'utf8',
  },
  Filesystem: {
    deleteFile: mocks.deleteDataFile,
    readFile: mocks.readDataFile,
    writeFile: mocks.writeDataFile,
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    closeConnection: mocks.closeConnection,
    deleteDatabase: mocks.legacyDeleteDatabase,
  },
  SQLiteConnection: class {
    constructor() {
      return mocks.sqlite;
    }
  },
}));

vi.mock('./lib/github/releases', () => ({
  fetchLatestGithubRelease: vi.fn(async () => null),
}));

vi.mock('./lib/themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: vi.fn(async () => true),
    skeletonThemes: ['fennec', 'vintage'],
  };
});

import App from './App.svelte';

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  flushSync();
}

describe('App.svelte repairLocalData on corrupt native SQLite', () => {
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    mocks.reset();
    document.body.innerHTML = '';
    Element.prototype.animate ??= (() => {
      const anim = {
        cancel() {},
        finish() {},
        onfinish: null as (() => void) | null,
      };
      queueMicrotask(() => anim.onfinish?.());
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;
  });

  afterEach(() => {
    if (mounted) unmount(mounted);
    mounted = null;
  });

  it('resets corrupt SQLite files via SqliteReset without opening the corrupt DB and preserves downloaded EPUBs', async () => {
    const { clearDiagnostics, exportDiagnostics } = await import('./lib/diagnostics/log');
    await clearDiagnostics();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mounted = mount(App, { target: document.body });
    await settle();

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Turnleaf could not open its local data');
    expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'android' })).toContain(
      'startup endpoint=local/database detail=database-open-failed',
    );

    const resetButton = [...document.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Reset local data'),
    );
    expect(resetButton).toBeTruthy();

    mocks.db.open.mockClear();
    resetButton!.click();
    await settle();

    expect(mocks.legacyDeleteDatabase).not.toHaveBeenCalled();
    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledExactlyOnceWith({ database: 'turnleaf' });
    expect(mocks.dataFiles.has('turnleafSQLite.db')).toBe(false);
    expect(mocks.dataFiles.get('books/primary-1-10.epub')).toBe('PK\x03\x04offline-epub');
    expect(document.body.textContent).not.toContain('Turnleaf could not open its local data');
    expect(document.querySelector('#connection-error')).toBeTruthy();
  });

  it('never discards the salvaged note backup when native reset fails or when post-reset setPreferences rejects', async () => {
    const { openDatabase, resetLocalDatabase } = await import('./lib/database/database');
    const { clearDiagnostics, exportDiagnostics } = await import('./lib/diagnostics/log');
    await clearDiagnostics();
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    // Simulate an already-open native handle whose server_config table fails while
    // reading-note preferences remain readable for salvage.
    await resetLocalDatabase();
    mocks.nativeUnlinkDatabase.mockClear();
    mocks.setCorrupt(false);
    mocks.dataFiles.set('turnleafSQLite.db', 'partially-corrupt-sqlite');

    await openDatabase();

    let failPreferencesWrite = true;
    mocks.db.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM server_config')) {
        throw new Error('SQLiteCorruptException: malformed server_config page');
      }
      if (sql.includes('FROM preferences')) {
        return {
          values: [
            {
              key: 'readerBookmarks:primary:1:10',
              value: JSON.stringify([
                {
                  id: 'epubcfi(/6/2!/4/2)|ch1.xhtml',
                  cfi: 'epubcfi(/6/2!/4/2)',
                  href: 'ch1.xhtml',
                  percentage: 0.42,
                  label: 'Salvaged chapter bookmark',
                  savedAt: '2026-03-10T00:00:00.000Z',
                },
              ]),
            },
            {
              key: 'readerNoteMeta:primary:1:10',
              value: JSON.stringify({
                title: 'Left Hand of Darkness',
                author: 'Ursula K. Le Guin',
              }),
            },
          ],
        };
      }
      if (sql.includes('FROM books')) {
        return {
          values: [
            {
              id: 'primary:1:10',
              title: 'Left Hand of Darkness',
              author: 'Ursula K. Le Guin',
              series: null,
            },
          ],
        };
      }
      return { values: mocks.defaultPragmaRows(sql) };
    });
    mocks.db.run.mockImplementation(async (sql: string) => {
      if (failPreferencesWrite && sql.includes('INSERT INTO preferences')) {
        throw new Error('SQLiteFullException: disk full while restoring preferences');
      }
      return { changes: { changes: 1 } };
    });

    mounted = mount(App, { target: document.body });
    await settle();

    // 1. Failed reset: native unlink throws (e.g. file locked). Salvaged notes must stay exportable.
    mocks.nativeUnlinkDatabase.mockRejectedValueOnce(new Error('EBUSY: database file locked'));

    const findButton = (label: string) =>
      [...document.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label));

    const firstResetButton = findButton('Reset local data');
    expect(firstResetButton).toBeTruthy();
    firstResetButton!.click();
    await settle();

    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Local data could not be reset.',
    );
    expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'android' })).toContain(
      'startup endpoint=local/database detail=database-reset-failed',
    );

    const copyAfterFailedReset = findButton('Copy JSON');
    expect(copyAfterFailedReset).toBeTruthy();
    copyAfterFailedReset!.click();
    await settle();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0]?.[0] ?? '')).toContain('Salvaged chapter bookmark');

    // 2. Reset succeeds on second attempt, but post-reset setPreferences rejects (failed restore).
    // Salvaged notes must STILL stay in memory with an explicit warning, diagnostic, export, and retry.
    const secondResetButton = findButton('Reset local data');
    expect(secondResetButton).toBeTruthy();
    secondResetButton!.click();
    await settle();

    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledTimes(2);
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      'Local data was reset, but Turnleaf could not restore your saved bookmarks and notes.',
    );
    expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'android' })).toContain(
      'startup endpoint=local/database detail=notes-restore-failed',
    );

    const copyJsonButton = findButton('Copy JSON');
    expect(copyJsonButton).toBeTruthy();
    copyJsonButton!.click();
    await settle();

    expect(writeText).toHaveBeenCalledTimes(2);
    const exportedJson = String(writeText.mock.calls[1]?.[0] ?? '');
    expect(exportedJson).toContain('Salvaged chapter bookmark');
    expect(exportedJson).toContain('Left Hand of Darkness');

    // 3. Once storage write succeeds, Retry persists the salvaged notes without re-deleting the DB.
    failPreferencesWrite = false;
    mocks.db.query.mockImplementation(async (sql = '') => ({
      values: mocks.defaultPragmaRows(sql),
    }));
    const retryButton = [...document.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Retry',
    );
    expect(retryButton).toBeTruthy();
    retryButton!.click();
    await settle();

    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledTimes(2);
    expect(mocks.db.run).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO preferences'),
      expect.arrayContaining(['readerBookmarks:primary:1:10']),
    );
    expect(document.querySelector('#connection-error')).toBeTruthy();
  });

  it('salvages readable preferences before reset when schema migration fails after db.open()', async () => {
    const { resetLocalDatabase } = await import('./lib/database/database');
    const { clearDiagnostics, exportDiagnostics } = await import('./lib/diagnostics/log');
    await resetLocalDatabase();
    await clearDiagnostics();
    mocks.reset();
    mocks.setCorrupt(false);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let failMigration = true;
    mocks.db.getVersion.mockImplementation(async () => ({ version: failMigration ? 7 : 15 }));
    mocks.db.execute.mockImplementation(async (sql = '') => {
      if (failMigration && sql.includes('ALTER TABLE books ADD COLUMN chapter_key')) {
        throw new Error('SQLiteCorruptException: v8 migration failed after db.open()');
      }
      return { changes: { changes: 0 } };
    });
    mocks.db.query.mockImplementation(async (sql = '') => {
      if (sql.includes('PRAGMA table_info')) {
        return { values: [] };
      }
      if (sql.includes('FROM preferences')) {
        return {
          values: [
            {
              key: 'readerBookmarks:primary:1:10',
              value: JSON.stringify([
                {
                  id: 'epubcfi(/6/6!/4/2)|ch2.xhtml',
                  cfi: 'epubcfi(/6/6!/4/2)',
                  href: 'ch2.xhtml',
                  percentage: 0.64,
                  label: 'Migration failure bookmark',
                  savedAt: '2026-03-11T00:00:00.000Z',
                },
              ]),
            },
            {
              key: 'readerAnnotations:primary:1:10',
              value: JSON.stringify([
                {
                  id: 'mig-ann-1',
                  cfi: 'epubcfi(/6/6!/4/8)',
                  excerpt: 'Winter on Gethen.',
                  note: 'Saved before v8 migration failed',
                  createdAt: '2026-03-11T00:01:00.000Z',
                },
              ]),
            },
          ],
        };
      }
      if (sql.includes('FROM books')) {
        return {
          values: [
            {
              id: 'primary:1:10',
              title: 'Left Hand of Darkness',
              author: 'Ursula K. Le Guin',
              series: 'Hainish Cycle',
            },
          ],
        };
      }
      return { values: mocks.defaultPragmaRows(sql) };
    });

    mounted = mount(App, { target: document.body });
    await settle();

    // Salvage must have already happened BEFORE any destructive reset is triggered.
    expect(mocks.nativeUnlinkDatabase).not.toHaveBeenCalled();
    expect(mocks.dataFiles.has('turnleafSQLite.db')).toBe(true);
    expect(exportDiagnostics({ appVersion: '0.4.0', platform: 'android' })).toContain(
      'startup endpoint=local/database detail=database-open-failed',
    );

    const findButton = (label: string) =>
      [...document.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label));

    const copyBeforeReset = findButton('Copy JSON');
    expect(copyBeforeReset).toBeTruthy();
    copyBeforeReset!.click();
    await settle();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0]?.[0] ?? '')).toContain('Migration failure bookmark');
    expect(String(writeText.mock.calls[0]?.[0] ?? '')).toContain(
      'Saved before v8 migration failed',
    );

    // Resetting closes the salvageable connection, writes durable recovery first, deletes DB, and restores notes.
    mocks.nativeUnlinkDatabase.mockImplementationOnce(async () => {
      expect(mocks.dataFiles.get('salvaged-reading-notes-recovery.json')).toContain(
        'Migration failure bookmark',
      );
      mocks.dataFiles.delete('turnleafSQLite.db');
      mocks.dataFiles.delete('turnleafSQLite.reset-pending');
      failMigration = false;
      mocks.db.query.mockImplementation(async (sql = '') => ({
        values: mocks.defaultPragmaRows(sql),
      }));
      return { deletedCount: 1 };
    });

    findButton('Reset local data')!.click();
    await settle();

    expect(mocks.db.close).toHaveBeenCalled();
    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledOnce();
    expect(mocks.db.run).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO preferences'),
      expect.arrayContaining(['readerBookmarks:primary:1:10', 'readerAnnotations:primary:1:10']),
    );
    expect(mocks.dataFiles.has('salvaged-reading-notes-recovery.json')).toBe(false);
    expect(document.querySelector('#connection-error')).toBeTruthy();
  });

  it('persists durable recovery in Directory.Data across native crash/relaunch and restore failure, aborting reset if recovery write fails and replaying idempotently', async () => {
    const { openDatabase, resetLocalDatabase } = await import('./lib/database/database');
    const { clearDiagnostics } = await import('./lib/diagnostics/log');
    await resetLocalDatabase();
    await clearDiagnostics();
    mocks.reset();
    mocks.setCorrupt(false);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const persistedPrefs = new Map<string, string>([
      [
        'readerBookmarks:primary:1:10',
        JSON.stringify([
          {
            id: 'epubcfi(/6/2!/4/2)|ch1.xhtml',
            cfi: 'epubcfi(/6/2!/4/2)',
            href: 'ch1.xhtml',
            percentage: 0.42,
            label: 'Crash-safe native bookmark',
            savedAt: '2026-03-12T00:00:00.000Z',
          },
        ]),
      ],
      [
        'readerAnnotations:primary:1:10',
        JSON.stringify([
          {
            id: 'native-ann-1',
            cfi: 'epubcfi(/6/2!/4/10)',
            excerpt: 'Truth is a matter of the imagination.',
            note: 'Crash-safe native note',
            createdAt: '2026-03-12T00:01:00.000Z',
          },
        ]),
      ],
    ]);

    await openDatabase();

    let serverCorrupt = true;
    let failPreferencesRestore = true;
    mocks.db.query.mockImplementation(async (sql = '') => {
      if (serverCorrupt && sql.includes('FROM server_config')) {
        throw new Error('SQLiteCorruptException: malformed server_config');
      }
      if (sql.includes('FROM preferences')) {
        return {
          values: [...persistedPrefs.entries()].map(([key, value]) => ({ key, value })),
        };
      }
      if (sql.includes('FROM books')) {
        return {
          values: [
            {
              id: 'primary:1:10',
              title: 'Left Hand of Darkness',
              author: 'Ursula K. Le Guin',
              series: null,
            },
          ],
        };
      }
      return { values: mocks.defaultPragmaRows(sql) };
    });
    mocks.db.run.mockImplementation(async (sql = '', values: unknown[] = []) => {
      if (sql.includes('INSERT INTO preferences')) {
        if (failPreferencesRestore) {
          throw new Error('SQLiteFullException: restore write failed before app kill');
        }
        for (let i = 0; i < values.length; i += 3) {
          persistedPrefs.set(String(values[i]), String(values[i + 1]));
        }
      }
      return { changes: { changes: 1 } };
    });

    mounted = mount(App, { target: document.body });
    await settle();

    const findButton = (label: string) =>
      [...document.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label));

    // 1. If writing Directory.Data/salvaged-reading-notes-recovery.json fails, abort BEFORE unlinking SQLite.
    mocks.dataFiles.delete('salvaged-reading-notes-recovery.json');
    mocks.writeDataFile.mockImplementationOnce(async ({ path, data }) => {
      if (path === 'salvaged-reading-notes-recovery.json') {
        throw new Error('ENOSPC: no space left for durable recovery file');
      }
      mocks.dataFiles.set(path, data);
      return { uri: `file:///data/${path}` };
    });

    findButton('Reset local data')!.click();
    await settle();

    expect(mocks.nativeUnlinkDatabase).not.toHaveBeenCalled();
    expect(mocks.dataFiles.has('turnleafSQLite.db')).toBe(true);

    // 2. Allow durable recovery write, unlink SQLite (wiping persistedPrefs), and fail post-reset restore.
    mocks.nativeUnlinkDatabase.mockImplementationOnce(async () => {
      expect(mocks.dataFiles.get('salvaged-reading-notes-recovery.json')).toContain(
        'Crash-safe native bookmark',
      );
      mocks.dataFiles.delete('turnleafSQLite.db');
      mocks.dataFiles.delete('turnleafSQLite.reset-pending');
      persistedPrefs.clear();
      serverCorrupt = false;
      return { deletedCount: 1 };
    });

    findButton('Reset local data')!.click();
    await settle();

    expect(mocks.nativeUnlinkDatabase).toHaveBeenCalledOnce();
    expect(persistedPrefs.size).toBe(0);
    const durablePayload = mocks.dataFiles.get('salvaged-reading-notes-recovery.json');
    expect(durablePayload).toContain('Crash-safe native bookmark');
    expect(durablePayload).toContain('Crash-safe native note');

    // 3. Simulate app process kill and cold relaunch while restore is still failing:
    // durable recovery file must survive another failed relaunch restore!
    unmount(mounted);
    mounted = null;
    document.body.innerHTML = '';

    let unmountCold: (() => void) | null = null;
    const closeColdRelaunch = () => {
      const fn = unmountCold;
      unmountCold = null;
      fn?.();
    };
    const mountColdRelaunch = async () => {
      vi.resetModules();
      const svelte = await import('svelte');
      const { default: ColdApp } = await import('./App.svelte');
      const instance = svelte.mount(ColdApp, { target: document.body });
      unmountCold = () => svelte.unmount(instance);
      for (let i = 0; i < 12; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      svelte.flushSync();
    };

    try {
      await mountColdRelaunch();

      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Local data was reset, but Turnleaf could not restore your saved bookmarks and notes.',
      );
      expect(mocks.dataFiles.get('salvaged-reading-notes-recovery.json')).toBe(durablePayload);

      // 4. Simulate another cold relaunch once SQLite writes succeed, with deleteFile failing once
      // right after commit so we can also prove post-commit replay idempotency on a 3rd relaunch.
      closeColdRelaunch();
      document.body.innerHTML = '';
      failPreferencesRestore = false;
      mocks.deleteDataFile.mockImplementationOnce(async ({ path }) => {
        if (path === 'salvaged-reading-notes-recovery.json') {
          throw new Error('EIO: killed before deleting recovery file');
        }
        mocks.dataFiles.delete(path);
      });

      await mountColdRelaunch();

      expect(document.querySelector('#connection-error')).toBeTruthy();
      expect(JSON.parse(persistedPrefs.get('readerBookmarks:primary:1:10') ?? '[]')).toHaveLength(
        1,
      );
      expect(JSON.parse(persistedPrefs.get('readerAnnotations:primary:1:10') ?? '[]')).toHaveLength(
        1,
      );
      // Recovery file remained on disk because of the simulated crash before deleteFile completed.
      expect(mocks.dataFiles.has('salvaged-reading-notes-recovery.json')).toBe(true);

      // 5. Third cold relaunch replays the durable recovery file idempotently (zero duplicates) and deletes it.
      closeColdRelaunch();
      document.body.innerHTML = '';

      await mountColdRelaunch();

      expect(document.querySelector('#connection-error')).toBeTruthy();
      expect(mocks.dataFiles.has('salvaged-reading-notes-recovery.json')).toBe(false);
      const finalBookmarks = JSON.parse(persistedPrefs.get('readerBookmarks:primary:1:10') ?? '[]');
      const finalAnnotations = JSON.parse(
        persistedPrefs.get('readerAnnotations:primary:1:10') ?? '[]',
      );
      expect(finalBookmarks).toHaveLength(1);
      expect(finalBookmarks[0]?.label).toBe('Crash-safe native bookmark');
      expect(finalAnnotations).toHaveLength(1);
      expect(finalAnnotations[0]?.note).toBe('Crash-safe native note');
    } finally {
      closeColdRelaunch();
    }
  });
});
