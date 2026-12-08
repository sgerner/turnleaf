// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import type * as NodeSqlite from 'node:sqlite';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { capSQLiteChanges, capSQLiteSet, capTask } from '@capacitor-community/sqlite';
import type * as CapacitorCoreModule from '@capacitor/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as ThemesModule from '../themes/themes';

const harness = vi.hoisted(() => {
  const { DatabaseSync: NativeDatabaseSync } = process.getBuiltinModule(
    'node:sqlite',
  ) as typeof NodeSqlite;
  let sqliteDb: DatabaseSync | null = null;
  let httpHandler: (options: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
  }) => Promise<{
    status: number;
    headers: Record<string, string>;
    data: unknown;
  }> = async () => ({
    status: 503,
    headers: {},
    data: {},
  });

  function ensureSqlite(): DatabaseSync {
    if (!sqliteDb) {
      sqliteDb = new NativeDatabaseSync(':memory:');
    }
    return sqliteDb;
  }

  function closeSqlite(): void {
    if (sqliteDb) {
      try {
        sqliteDb.close();
      } catch {
        // Ignore already-closed database in test teardown.
      }
      sqliteDb = null;
    }
  }

  const dbConnection = {
    isDBOpen: vi.fn(async () => ({ result: sqliteDb !== null })),
    open: vi.fn(async () => {
      ensureSqlite();
    }),
    close: vi.fn(async () => {
      closeSqlite();
    }),
    getVersion: vi.fn(async () => {
      const db = ensureSqlite();
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      return { version: Number(row?.user_version ?? 0) };
    }),
    execute: vi.fn(async (statement: string, transaction = true) => {
      const db = ensureSqlite();
      if (!transaction) {
        db.exec(statement);
        return { changes: { changes: 0 } };
      }
      db.exec('BEGIN');
      try {
        db.exec(statement);
        db.exec('COMMIT');
        return { changes: { changes: 0 } };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }),
    beginTransaction: vi.fn(async (): Promise<capSQLiteChanges> => {
      ensureSqlite().exec('BEGIN');
      return { changes: { changes: 0 } };
    }),
    commitTransaction: vi.fn(async (): Promise<capSQLiteChanges> => {
      ensureSqlite().exec('COMMIT');
      return { changes: { changes: 0 } };
    }),
    rollbackTransaction: vi.fn(async (): Promise<capSQLiteChanges> => {
      ensureSqlite().exec('ROLLBACK');
      return { changes: { changes: 0 } };
    }),
    run: vi.fn(async (statement: string, values: unknown[] = []) => {
      const result = ensureSqlite()
        .prepare(statement)
        .run(...(values as SQLInputValue[]));
      return { changes: { changes: Number(result.changes ?? 0) } };
    }),
    query: vi.fn(async (statement: string, values: unknown[] = []) => {
      const rows = ensureSqlite()
        .prepare(statement)
        .all(...(values as SQLInputValue[])) as Record<string, unknown>[];
      return { values: rows };
    }),
    executeSet: vi.fn(
      async (tasks: capSQLiteSet[], transaction = true): Promise<capSQLiteChanges> => {
        const db = ensureSqlite();
        if (transaction) db.exec('BEGIN');
        try {
          for (const task of tasks) {
            if (!task.statement || !Array.isArray(task.values)) {
              throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
            }
            if (task.values.length > 0) {
              db.prepare(task.statement).run(...(task.values as SQLInputValue[]));
            } else {
              db.exec(task.statement);
            }
          }
          if (transaction) db.exec('COMMIT');
          return { changes: { changes: tasks.length } };
        } catch (error) {
          if (transaction) db.exec('ROLLBACK');
          throw error;
        }
      },
    ),
    executeTransaction: vi.fn(async (tasks: capTask[]): Promise<capSQLiteChanges> => {
      const db = ensureSqlite();
      db.exec('BEGIN');
      try {
        for (const task of tasks) {
          if (task.values && task.values.length > 0) {
            db.prepare(task.statement).run(...(task.values as SQLInputValue[]));
          } else {
            db.exec(task.statement);
          }
        }
        db.exec('COMMIT');
        return { changes: { changes: tasks.length } };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }),
  };

  const sqlite = {
    closeConnection: vi.fn(async () => {
      closeSqlite();
    }),
    checkConnectionsConsistency: vi.fn(async () => ({ result: false })),
    isConnection: vi.fn(async () => ({ result: false })),
    retrieveConnection: vi.fn(async () => dbConnection),
    createConnection: vi.fn(async () => dbConnection),
  };

  return {
    dbConnection,
    sqlite,
    get httpHandler() {
      return httpHandler;
    },
    set httpHandler(value: typeof httpHandler) {
      httpHandler = value;
    },
    resetAll() {
      closeSqlite();
      httpHandler = async () => ({ status: 503, headers: {}, data: {} });
      vi.clearAllMocks();
    },
  };
});

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      convertFileSrc: (value: string) => `web://${value}`,
    },
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      request: vi.fn(
        (options: { url: string; method?: string; headers?: Record<string, string> }) =>
          harness.httpHandler(options),
      ),
    },
  };
});

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: vi.fn(async () => {
      await harness.dbConnection.close();
    }),
  },
  SQLiteConnection: class {
    constructor() {
      return harness.sqlite;
    }
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: vi.fn(async () => ({})),
    cancelTransfer: vi.fn(async () => {}),
    exportMarkdown: vi.fn(),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/file-transfer', () => ({
  FileTransfer: {
    downloadFile: vi.fn(),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    mkdir: vi.fn(async () => {}),
    getUri: vi.fn(async ({ path }: { path: string }) => ({ uri: `file://${path}` })),
    stat: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    readFile: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    writeFile: vi.fn(async ({ path }: { path: string }) => ({ uri: `file://${path}` })),
    readdir: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    rmdir: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    rename: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
  },
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

import { Filesystem } from '@capacitor/filesystem';
import {
  getPreferences,
  reconcileBooks,
  resetLocalDatabase,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  NOTES_BACKUP_VERSION,
  parseReadingNotesBackup,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Home Library',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

function createCatalogBook(chapterId: number, title: string): BookRecord {
  return {
    id: `${server.id}:${chapterId}:${chapterId * 10}`,
    serverId: server.id,
    libraryId: 1,
    seriesId: chapterId,
    volumeId: chapterId,
    chapterId: chapterId * 10,
    title,
    author: 'Ursula K. Le Guin',
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 120,
    pagesRead: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 4096,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];

async function mountLibrary() {
  const Library = (await import('./Library.svelte')).default;
  const target = document.createElement('div');
  target.className = 'app-stage';
  document.body.appendChild(target);
  containers.push(target);

  const instance = mount(Library, {
    target,
    props: {
      server,
      apiKey: 'secret-key',
      theme: 'fennec',
      mode: 'dark',
      onThemeChange: () => {},
      onModeChange: () => {},
      onApiKeyChange: () => {},
      onServerChange: () => {},
      onServerDeleted: () => {},
    },
  });
  mountedInstances.push(instance);
  return { target };
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | null {
  return (
    [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === text,
    ) ?? null
  );
}

function openSettings(target: HTMLElement): void {
  const settingsBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]');
  expect(settingsBtn).not.toBeNull();
  settingsBtn?.click();
  flushSync();
}

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    Element.prototype.animate = (() => {
      const anim = {
        currentTime: 0,
        playState: 'running',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {
          anim.playState = 'idle';
        },
        finish() {
          anim.playState = 'finished';
        },
      };
      queueMicrotask(() => {
        if (anim.playState !== 'idle') {
          anim.playState = 'finished';
          anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
        }
      });
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;
  }
}

beforeEach(async () => {
  await resetLocalDatabase().catch(() => {});
  harness.resetAll();
  ensureElementAnimate();
  vi.stubGlobal('Blob', NodeBlob);
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: true,
  });
});

afterEach(async () => {
  while (mountedInstances.length > 0) {
    const instance = mountedInstances.pop();
    if (instance) await unmount(instance);
  }
  while (containers.length > 0) {
    containers.pop()?.remove();
  }
  vi.unstubAllGlobals();
});

describe('Library notes backup hydrated metadata reuse and v2 import preservation', () => {
  it('reuses hydrated books during notes backup export, fetches 4-column metadata only during cold start, and preserves v2 JSON restore', async () => {
    const book = {
      ...createCatalogBook(1, 'A Wizard of Earthsea'),
      series: 'Earthsea Cycle',
    };
    const bookmark = {
      id: 'bm-earthsea',
      cfi: 'epubcfi(/6/4!/4/2)',
      href: 'chapter-1.xhtml',
      percentage: 0.25,
      label: 'Roke Island',
      savedAt: '2026-10-01T00:00:00.000Z',
    };
    const importedAnnotation = {
      id: 'ann-earthsea',
      cfi: 'epubcfi(/6/6!/4/2)',
      href: 'chapter-2.xhtml',
      percentage: 0.5,
      excerpt: 'Only in silence the word.',
      note: 'Opening epigraph',
      createdAt: '2026-10-02T00:00:00.000Z',
    };
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await setPreference(bookmarksPreferenceKey(book.id), JSON.stringify([bookmark]));

    let copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedText = text;
        }),
      },
    });

    // 1. Hydrated steady-state export does not query books table or LIKE predicates
    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('A Wizard of Earthsea');
    });

    const steadyQueries: string[] = [];
    const baseQuery = harness.dbConnection.query.getMockImplementation()!;
    harness.dbConnection.query.mockImplementation(async (statement, values) => {
      steadyQueries.push(statement);
      return baseQuery(statement, values);
    });

    openSettings(target);
    findButton(target, 'Copy JSON backup')!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(copiedText).not.toBe('');
    });
    expect(steadyQueries.some((sql) => sql.includes('FROM books'))).toBe(false);
    expect(steadyQueries.some((sql) => sql.includes('LIKE'))).toBe(false);
    const steadyBackup = parseReadingNotesBackup(copiedText);
    expect(steadyBackup.version).toBe(NOTES_BACKUP_VERSION);
    expect(steadyBackup.books).toEqual([
      {
        bookId: book.id,
        title: 'A Wizard of Earthsea',
        author: 'Ursula K. Le Guin',
        series: 'Earthsea Cycle',
        libraryId: 1,
        seriesId: 1,
        chapterId: 10,
        bookmarks: [bookmark],
        annotations: [],
      },
    ]);

    // 2. Restoring a version 2 JSON backup via file input preserves existing bookmarks, merges annotations, and avoids LIKE queries
    steadyQueries.length = 0;
    const v2RestorePayload = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [importedAnnotation],
        },
      ],
      steadyBackup.serverFingerprint,
      '2026-10-02T00:00:00.000Z',
    );
    const fileInput = target.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).not.toBeNull();
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [
        {
          name: 'notes-v2.json',
          text: async () => v2RestorePayload,
        },
      ],
    });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    await vi.waitFor(async () => {
      const savedPrefs = await getPreferences([
        bookmarksPreferenceKey(book.id),
        annotationsPreferenceKey(book.id),
      ]);
      expect(JSON.parse(savedPrefs.get(bookmarksPreferenceKey(book.id)) ?? '[]')).toEqual([
        bookmark,
      ]);
      expect(JSON.parse(savedPrefs.get(annotationsPreferenceKey(book.id)) ?? '[]')).toEqual([
        importedAnnotation,
      ]);
    });
    expect(steadyQueries.some((sql) => sql.includes('LIKE'))).toBe(false);
    // Restore reuses hydrated books and updates hasLocalData in memory with zero full-catalog FROM books re-reads
    expect(
      steadyQueries.some(
        (sql) =>
          sql.includes('FROM books') &&
          !sql.includes('SELECT id FROM books WHERE server_id = ? AND id IN ('),
      ),
    ).toBe(false);
    expect(
      steadyQueries.some((sql) =>
        sql.includes('SELECT id FROM books WHERE server_id = ? AND id IN ('),
      ),
    ).toBe(true);
    await unmount(mountedInstances.pop()!);

    // 3. Startup export reuses seededBooks while download reconciliation is in flight,
    //    and fetches 4-column metadata by ID only for candidate books absent from component state.
    const unhydratedBook = {
      ...createCatalogBook(2, 'The Tombs of Atuan'),
      series: 'Earthsea Cycle',
    };
    const holdReaddir = deferred<{ files: Array<{ name: string; type: 'file' }> }>();
    const origReaddir = Filesystem.readdir as unknown as ReturnType<typeof vi.fn>;
    const baseReaddir = origReaddir.getMockImplementation()!;
    origReaddir.mockImplementationOnce(() => holdReaddir.promise);

    const startupBookQueries: Array<{ statement: string; values: unknown[] | undefined }> = [];
    harness.dbConnection.query.mockImplementation(async (statement, values) => {
      if (statement.includes('FROM books') && !statement.includes('writers_json')) {
        startupBookQueries.push({ statement, values });
      }
      return baseQuery(statement, values);
    });

    copiedText = '';
    const coldMount = await mountLibrary();
    await vi.waitFor(() => {
      expect(origReaddir).toHaveBeenCalled();
    });
    await reconcileBooks(server.id, [book, unhydratedBook]);
    await setPreference(bookmarksPreferenceKey(unhydratedBook.id), JSON.stringify([bookmark]));
    startupBookQueries.length = 0;

    openSettings(coldMount.target);
    findButton(coldMount.target, 'Copy JSON backup')!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(copiedText).not.toBe('');
    });
    expect(startupBookQueries).toHaveLength(1);
    expect(startupBookQueries[0]?.statement).toBe(
      'SELECT id, title, author, series FROM books WHERE server_id = ? AND id IN (?)',
    );
    expect(startupBookQueries[0]?.values).toEqual([server.id, unhydratedBook.id]);
    expect(parseReadingNotesBackup(copiedText).books.map((item) => item.title)).toEqual([
      'A Wizard of Earthsea',
      'The Tombs of Atuan',
    ]);

    origReaddir.mockImplementation(baseReaddir);
    holdReaddir.resolve({ files: [] });
    await unmount(mountedInstances.pop()!);
  });
});
