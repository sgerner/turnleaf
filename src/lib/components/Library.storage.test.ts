// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import type * as NodeSqlite from 'node:sqlite';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { capSQLiteChanges, capSQLiteSet, capTask } from '@capacitor-community/sqlite';
import type * as CapacitorCoreModule from '@capacitor/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as ThemesModule from '../themes/themes';

const validEpubBytes = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));

const harness = vi.hoisted(() => {
  const { DatabaseSync: NativeDatabaseSync } = process.getBuiltinModule(
    'node:sqlite',
  ) as typeof NodeSqlite;
  let sqliteDb: DatabaseSync | null = null;
  const files = new Map<string, Uint8Array>();
  const networkListeners = new Set<
    (status: { connected: boolean; connectionType: string }) => void
  >();
  const appStateListeners = new Set<(state: { isActive: boolean }) => void>();
  let networkConnected = true;
  let readdirError: unknown = null;
  let rmdirError: unknown = null;
  let deleteFileError: unknown = null;
  let statErrorForPath: string | null = null;
  let readFileErrorForPath: string | null = null;
  let markDownloadedHook:
    | ((
        actual: typeof DatabaseModule.markDownloaded,
        bookId: string,
        path: string,
        size: number,
        baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
      ) => Promise<void>)
    | null = null;
  let renameHook:
    ((performRename: () => void, args: { from: string; to: string }) => Promise<void>) | null =
    null;
  let httpHandler: (options: { url: string; method?: string }) => Promise<{
    status: number;
    headers: Record<string, string>;
    data: unknown;
  }> = async () => ({
    status: 200,
    headers: {},
    data: [],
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

  const removeApiKeyMock = vi.fn(async () => {});
  const saveApiKeyMock = vi.fn(async () => {});

  return {
    files,
    dbConnection,
    sqlite,
    removeApiKeyMock,
    saveApiKeyMock,
    get networkConnected() {
      return networkConnected;
    },
    set networkConnected(value: boolean) {
      networkConnected = value;
      Object.defineProperty(window.navigator, 'onLine', {
        configurable: true,
        value,
      });
      for (const listener of networkListeners) {
        listener({ connected: value, connectionType: value ? 'wifi' : 'none' });
      }
    },
    setNetworkStatusSilent(value: boolean) {
      networkConnected = value;
    },
    networkListeners,
    appStateListeners,
    get readdirError() {
      return readdirError;
    },
    set readdirError(value: unknown) {
      readdirError = value;
    },
    get rmdirError() {
      return rmdirError;
    },
    set rmdirError(value: unknown) {
      rmdirError = value;
    },
    get deleteFileError() {
      return deleteFileError;
    },
    set deleteFileError(value: unknown) {
      deleteFileError = value;
    },
    get statErrorForPath() {
      return statErrorForPath;
    },
    set statErrorForPath(value: string | null) {
      statErrorForPath = value;
    },
    get readFileErrorForPath() {
      return readFileErrorForPath;
    },
    set readFileErrorForPath(value: string | null) {
      readFileErrorForPath = value;
    },
    get markDownloadedHook() {
      return markDownloadedHook;
    },
    set markDownloadedHook(value: typeof markDownloadedHook) {
      markDownloadedHook = value;
    },
    get renameHook() {
      return renameHook;
    },
    set renameHook(value: typeof renameHook) {
      renameHook = value;
    },
    get httpHandler() {
      return httpHandler;
    },
    set httpHandler(value: typeof httpHandler) {
      httpHandler = value;
    },
    resetAll() {
      closeSqlite();
      files.clear();
      networkListeners.clear();
      appStateListeners.clear();
      networkConnected = true;
      readdirError = null;
      rmdirError = null;
      deleteFileError = null;
      statErrorForPath = null;
      readFileErrorForPath = null;
      markDownloadedHook = null;
      renameHook = null;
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
      request: vi.fn((options: { url: string; method?: string }) => harness.httpHandler(options)),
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
    getStatus: vi.fn(async () => ({
      connected: harness.networkConnected,
      connectionType: harness.networkConnected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (event === 'networkStatusChange') harness.networkListeners.add(listener);
        return {
          remove: async () => {
            harness.networkListeners.delete(listener);
          },
        };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') harness.appStateListeners.add(listener);
      return {
        remove: async () => {
          harness.appStateListeners.delete(listener);
        },
      };
    }),
    exitApp: vi.fn(async () => {}),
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
    stat: vi.fn(async ({ path }: { path: string }) => {
      if (harness.statErrorForPath === path) {
        harness.statErrorForPath = null;
        throw new Error('Transient stat error');
      }
      if (path === 'books') {
        const hasBooks = [...harness.files.keys()].some((key) => key.startsWith('books/'));
        if (!hasBooks) throw { code: 'OS-PLUG-FILE-0008' };
        return { type: 'directory', size: 0, name: 'books', mtime: 0, uri: 'file://books' };
      }
      if (path.startsWith('covers/')) {
        const bytes = harness.files.get(path);
        if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
        return {
          type: 'file',
          size: bytes.byteLength,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      const bytes = harness.files.get(path);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      return {
        type: 'file',
        size: bytes.byteLength,
        name: path.split('/').pop() ?? path,
        mtime: 0,
        uri: `file://${path}`,
      };
    }),
    readFile: vi.fn(
      async ({
        path,
        offset = 0,
        length = -1,
      }: {
        path: string;
        offset?: number;
        length?: number;
      }) => {
        if (harness.readFileErrorForPath === path) {
          harness.readFileErrorForPath = null;
          throw new Error('Transient readFile error');
        }
        const bytes = harness.files.get(path);
        if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
        const slice = bytes.slice(offset, length > 0 ? offset + length : undefined);
        let binary = '';
        for (const byte of slice) binary += String.fromCharCode(byte);
        return { data: btoa(binary) };
      },
    ),
    readdir: vi.fn(async ({ path }: { path: string }) => {
      if (harness.readdirError) throw harness.readdirError;
      const prefix = `${path}/`;
      const entries = [...harness.files.entries()]
        .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(([key, bytes]) => ({
          name: key.slice(prefix.length),
          type: 'file' as const,
          size: bytes.byteLength,
          mtime: 0,
          uri: `file://${key}`,
        }));
      if (entries.length === 0) throw { code: 'OS-PLUG-FILE-0008' };
      return { files: entries };
    }),
    rmdir: vi.fn(async ({ path }: { path: string }) => {
      if (path === 'books' && harness.rmdirError) {
        throw harness.rmdirError;
      }
      const prefix = `${path}/`;
      let removedAny = false;
      for (const key of [...harness.files.keys()]) {
        if (key === path || key.startsWith(prefix)) {
          harness.files.delete(key);
          removedAny = true;
        }
      }
      if (!removedAny) throw { code: 'OS-PLUG-FILE-0008' };
    }),
    rename: vi.fn(async ({ from, to }: { from: string; to: string }) => {
      const performRename = () => {
        const bytes = harness.files.get(from);
        if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
        harness.files.set(to, bytes);
        harness.files.delete(from);
      };
      if (harness.renameHook) {
        await harness.renameHook(performRename, { from, to });
        return;
      }
      performRename();
    }),
    deleteFile: vi.fn(async ({ path }: { path: string }) => {
      if (path.startsWith('books/') && !path.endsWith('.partial') && harness.deleteFileError) {
        throw harness.deleteFileError;
      }
      if (!harness.files.has(path)) throw { code: 'OS-PLUG-FILE-0008' };
      harness.files.delete(path);
    }),
  },
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: harness.saveApiKeyMock,
  removeApiKey: harness.removeApiKeyMock,
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    markDownloaded: vi.fn(
      async (
        bookId: string,
        path: string,
        size: number,
        baseline?: { downloadedBytes?: number | null; downloadedPages?: number | null },
      ) => {
        if (harness.markDownloadedHook) {
          await harness.markDownloadedHook(actual.markDownloaded, bookId, path, size, baseline);
          return;
        }
        await actual.markDownloaded(bookId, path, size, baseline);
      },
    ),
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

import { FileTransfer } from '@capacitor/file-transfer';
import { Filesystem } from '@capacitor/filesystem';
import {
  getBooks,
  getPendingSync,
  getPreferences,
  getServer,
  markDownloaded,
  reconcileBooks,
  resetLocalDatabase,
  saveLocalProgress,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import {
  createLibraryFingerprint,
  parsePendingCleanupJournal,
  parsePendingServerIdentityGate,
  serializePendingServerIdentityGate,
  serializeServerIdentityBinding,
} from '../kavita/connection';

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

function installCatalogHttp(catalogBooks: BookRecord[]): void {
  harness.httpHandler = async ({ url }) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/Library/libraries') {
      return { status: 200, headers: {}, data: [{ id: 1, name: 'Books', type: 2 }] };
    }
    if (parsed.pathname === '/api/Series/v2') {
      return {
        status: 200,
        headers: {},
        data: catalogBooks.map((book) => ({
          id: book.seriesId,
          libraryId: book.libraryId,
          name: book.title,
          format: 3,
          pages: book.pages,
          pagesRead: book.pagesRead,
        })),
      };
    }
    if (parsed.pathname === '/api/Series/series-detail') {
      const seriesId = Number(parsed.searchParams.get('seriesId'));
      const book = catalogBooks.find((entry) => entry.seriesId === seriesId);
      if (!book) return { status: 404, headers: {}, data: {} };
      return {
        status: 200,
        headers: {},
        data: {
          volumes: [
            {
              id: book.volumeId,
              chapters: [
                {
                  id: book.chapterId,
                  volumeId: book.volumeId,
                  title: book.title,
                  titleName: book.title,
                  pages: book.pages,
                  pagesRead: book.pagesRead,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                },
              ],
            },
          ],
        },
      };
    }
    if (parsed.pathname === '/api/Series/metadata') {
      return { status: 200, headers: {}, data: { writers: [{ name: 'Ursula K. Le Guin' }] } };
    }
    return { status: 200, headers: {}, data: {} };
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

function padBytes(base: Uint8Array, totalBytes: number): Uint8Array {
  if (totalBytes <= base.byteLength) return base;
  const padded = new Uint8Array(totalBytes);
  padded.set(base, 0);
  // Keep EOCD at the end is not needed for unmatched files (unmatched files are sized via readdir without validation),
  // so padBytes is used for unmatched orphan files to give a distinct MB size.
  return padded;
}

const mountedInstances: Array<Record<string, unknown>> = [];
const containers: HTMLElement[] = [];

async function mountLibrary(
  options: {
    onServerDeleted?: () => void;
    onServerChange?: (server: ServerConfig, apiKey: string) => void;
  } = {},
) {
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
      onServerChange: options.onServerChange ?? (() => {}),
      onServerDeleted: options.onServerDeleted ?? (() => {}),
    },
  });
  mountedInstances.push(instance);
  return { target };
}

function isInertSubtree(element: HTMLElement): boolean {
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (current.inert || current.hasAttribute('inert')) return true;
  }
  return false;
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | null {
  const matches = [...root.querySelectorAll<HTMLButtonElement>('button')].filter(
    (btn) => btn.textContent?.trim() === text,
  );
  return matches.find((btn) => !isInertSubtree(btn)) ?? matches[0] ?? null;
}

function openSettings(target: HTMLElement): void {
  const settingsBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]');
  expect(settingsBtn).not.toBeNull();
  settingsBtn?.click();
  flushSync();
}

function closeSettingsDialog(target: HTMLElement): void {
  const closeBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]');
  expect(closeBtn).not.toBeNull();
  closeBtn?.click();
  flushSync();
}

function triggerOfflineDownload(target: HTMLElement, bookId: string): void {
  const article = target.querySelector<HTMLElement>(`article[data-book-id="${bookId}"]`);
  expect(article).not.toBeNull();
  const actionsBtn = article?.querySelector<HTMLButtonElement>('button[data-book-actions]');
  expect(actionsBtn).not.toBeNull();
  actionsBtn?.click();
  flushSync();

  const downloadBtn = findButton(target, 'Download for offline');
  expect(downloadBtn).not.toBeNull();
  downloadBtn?.click();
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
  vi.mocked(FileTransfer.downloadFile).mockReset();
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

describe('Library local EPUB reconciliation and server deletion gating', () => {
  it('re-adopts valid local EPUBs after resetLocalDatabase() and reconcileBooks() without re-downloading', async () => {
    const book = createCatalogBook(1, 'A Wizard of Earthsea');
    await saveServer(server);
    await reconcileBooks(server.id, [book]);

    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(localPath, validEpubBytes);
    await markDownloaded(book.id, localPath, validEpubBytes.byteLength);

    // Resetting local SQLite removes server_config and books rows, while Directory.Data/books/*.epub stays on disk.
    await resetLocalDatabase();
    expect(await getServer()).toBeNull();
    expect(harness.files.has(localPath)).toBe(true);

    // Reconnecting to the same server and syncing catalog metadata reconciles the local EPUB back into SQLite.
    await saveServer(server);
    installCatalogHttp([book]);

    const { target } = await mountLibrary();

    await vi.waitFor(async () => {
      const rows = await getBooks(server.id);
      expect(rows).toEqual([
        expect.objectContaining({
          id: book.id,
          downloadStatus: 'available',
          downloadPath: localPath,
          fileSize: validEpubBytes.byteLength,
        }),
      ]);
    });

    const epubTransfers = vi
      .mocked(FileTransfer.downloadFile)
      .mock.calls.filter(([opts]) => opts.url.includes('/api/Download/chapter'));
    expect(epubTransfers).toHaveLength(0);
    await vi.waitFor(() => {
      expect(
        target.querySelector('button[aria-label*="downloaded for offline reading"]'),
      ).not.toBeNull();
    });
  });

  it('scans Directory.Data/books on startup while offline, skipping partial files and preserving files on transient read errors', async () => {
    harness.networkConnected = false;

    const validBook = createCatalogBook(1, 'The Tombs of Atuan');
    const transientBook = createCatalogBook(2, 'The Farthest Shore');
    const corruptBook = createCatalogBook(3, 'Tehanu');
    const partialBook = createCatalogBook(4, 'Tales from Earthsea');

    await saveServer(server);
    await reconcileBooks(server.id, [validBook, transientBook, corruptBook, partialBook]);

    const validPath = `books/${validBook.id.replaceAll(':', '-')}.epub`;
    const transientPath = `books/${transientBook.id.replaceAll(':', '-')}.epub`;
    const corruptPath = `books/${corruptBook.id.replaceAll(':', '-')}.epub`;
    const partialPath = `books/${partialBook.id.replaceAll(':', '-')}.epub.partial`;

    harness.files.set(validPath, validEpubBytes);
    harness.files.set(transientPath, validEpubBytes);
    harness.files.set(corruptPath, new TextEncoder().encode('<html>not an epub archive</html>'));
    harness.files.set(partialPath, validEpubBytes);
    harness.readFileErrorForPath = transientPath;

    const { target } = await mountLibrary();

    await vi.waitFor(async () => {
      const rows = await getBooks(server.id);
      const byId = new Map(rows.map((entry) => [entry.id, entry]));
      expect(byId.get(validBook.id)).toMatchObject({
        downloadStatus: 'available',
        downloadPath: validPath,
        fileSize: validEpubBytes.byteLength,
      });
      // Corrupt .epub was deleted during validation and not adopted.
      expect(byId.get(corruptBook.id)).toMatchObject({
        downloadStatus: 'none',
        downloadPath: null,
      });
      expect(harness.files.has(corruptPath)).toBe(false);
      // Transient read error kept the valid file on disk without adopting yet.
      expect(byId.get(transientBook.id)).toMatchObject({
        downloadStatus: 'none',
        downloadPath: null,
      });
      expect(harness.files.has(transientPath)).toBe(true);
      // Partial file was cleaned up by startup cleanupInterruptedEpubDownloads / ignored by reconciliation.
      expect(byId.get(partialBook.id)).toMatchObject({
        downloadStatus: 'none',
        downloadPath: null,
      });
    });

    // Coming back online and refreshing adopts the preserved file once readFile succeeds.
    installCatalogHttp([validBook, transientBook, corruptBook, partialBook]);
    harness.networkConnected = true;
    flushSync();

    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    );
    await vi.waitFor(() => {
      expect(refreshBtn?.disabled).toBe(false);
    });
    refreshBtn?.click();

    await vi.waitFor(async () => {
      const rows = await getBooks(server.id);
      const adopted = rows.find((entry) => entry.id === transientBook.id);
      expect(adopted).toMatchObject({
        downloadStatus: 'available',
        downloadPath: transientPath,
        fileSize: validEpubBytes.byteLength,
      });
    });
  });

  it('skips an active downloadingBookId target during reconciliation', async () => {
    const activeBook = createCatalogBook(1, 'The Other Wind');
    await saveServer(server);
    await reconcileBooks(server.id, [activeBook]);
    installCatalogHttp([activeBook]);

    const transferGate = deferred<void>();
    const activePath = `books/${activeBook.id.replaceAll(':', '-')}.epub`;
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      if (!relPath.startsWith('books/')) {
        harness.files.set(relPath, new Uint8Array([1, 2, 3]));
        return {};
      }
      // Simulate file appearing on disk while downloadEpub is still in flight.
      harness.files.set(activePath, validEpubBytes);
      await transferGate.promise;
      harness.files.set(relPath, validEpubBytes);
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(
        target.querySelector(`article[data-book-id="${activeBook.id}"] button[data-book-actions]`),
      ).not.toBeNull();
    });

    // Clear readFile calls before triggering download + concurrent refresh.
    vi.mocked(Filesystem.readFile).mockClear();

    triggerOfflineDownload(target, activeBook.id);

    await vi.waitFor(() => {
      expect(harness.files.has(activePath)).toBe(true);
    });

    // Trigger catalog refresh while activeBook is still downloading.
    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    );
    await vi.waitFor(() => {
      expect(refreshBtn?.disabled).toBe(false);
    });
    refreshBtn?.click();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Reconciliation must not have inspected or adopted activePath while downloadFile is still pending.
    expect(Filesystem.readFile).not.toHaveBeenCalled();
    expect((await getBooks(server.id))[0]).toMatchObject({
      id: activeBook.id,
      downloadPath: null,
      downloadStatus: 'none',
    });

    // Finish the in-flight transfer cleanly.
    transferGate.resolve();

    await vi.waitFor(async () => {
      expect((await getBooks(server.id))[0]).toMatchObject({
        id: activeBook.id,
        downloadPath: activePath,
        downloadStatus: 'available',
      });
    });
  });

  it('displays physical Downloaded storage bytes for unmatched .epub files and clears them via Remove all downloaded books', async () => {
    harness.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    const catalogBook = createCatalogBook(1, 'The Dispossessed');
    await saveServer(server);
    await reconcileBooks(server.id, [catalogBook]);

    // Unmatched .epub from a previous server ID or server-deleted book (1.5 MB).
    harness.files.set('books/orphan-server-99-990.epub', padBytes(validEpubBytes, 1_572_864));

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { target } = await mountLibrary();
      openSettings(target);

      await vi.waitFor(() => {
        expect(target.textContent).toContain('Downloaded storage');
        expect(target.textContent).toContain('1.5 MB');
      });

      // Catalog row remains non-downloaded (sideloaded/unmatched entries are not reconstructed).
      expect(await getBooks(server.id)).toEqual([
        expect.objectContaining({
          id: catalogBook.id,
          downloadPath: null,
          downloadStatus: 'none',
        }),
      ]);

      const removeAllBtn = findButton(target, 'Remove all downloaded books');
      expect(removeAllBtn).not.toBeNull();
      expect(removeAllBtn?.disabled).toBe(false);

      removeAllBtn?.click();
      flushSync();

      expect(confirmSpy).not.toHaveBeenCalled();
      const confirmRemoveAllBtn = findButton(target, 'Remove downloads');
      expect(confirmRemoveAllBtn).not.toBeNull();
      harness.readdirError = new Error('Storage scan failed');
      confirmRemoveAllBtn?.click();
      await vi.waitFor(() => {
        expect(target.textContent).toContain('Could not clear all local book files');
      });
      expect(Filesystem.rmdir).not.toHaveBeenCalled();
      expect(harness.files.has('books/orphan-server-99-990.epub')).toBe(true);

      harness.readdirError = null;
      findButton(target, 'Remove downloads')?.click();
      flushSync();
      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledWith({
          path: 'books',
          directory: 'DATA',
          recursive: true,
        });
      });
      // Reopen settings to confirm Downloaded storage reset to 0.0 MB and button is disabled.
      openSettings(target);
      expect(target.textContent).toContain('0.0 MB');
      expect(harness.files.size).toBe(0);
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(true);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('clears newly adopted SQLite downloadPath rows when Remove all downloaded books races with a deferred markDownloaded()', async () => {
    const existingBook = createCatalogBook(1, 'The Left Hand of Darkness');
    const adoptedBook = createCatalogBook(2, 'The Lathe of Heaven');
    const existingPath = `books/${existingBook.id.replaceAll(':', '-')}.epub`;
    const adoptedPath = `books/${adoptedBook.id.replaceAll(':', '-')}.epub`;

    harness.files.set(existingPath, validEpubBytes);
    await saveServer(server);
    await reconcileBooks(server.id, [existingBook, adoptedBook]);
    await markDownloaded(existingBook.id, existingPath, validEpubBytes.byteLength);
    installCatalogHttp([existingBook, adoptedBook]);

    const { target } = await mountLibrary();
    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    );
    await vi.waitFor(() => {
      expect(refreshBtn?.disabled).toBe(false);
    });

    const enteredMarkDownloaded = deferred<void>();
    const releaseMarkDownloaded = deferred<void>();
    harness.files.set(adoptedPath, validEpubBytes);
    harness.markDownloadedHook = async (actual, bookId, path, size) => {
      enteredMarkDownloaded.resolve();
      await releaseMarkDownloaded.promise;
      await actual(bookId, path, size);
    };

    refreshBtn?.click();
    await enteredMarkDownloaded.promise;

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      openSettings(target);
      const removeAllBtn = findButton(target, 'Remove all downloaded books');
      expect(removeAllBtn?.disabled).toBe(false);

      removeAllBtn?.click();
      flushSync();
      expect(confirmSpy).not.toHaveBeenCalled();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      // Cleanup must wait for the in-flight reconciliation + deferred markDownloaded() before clearing books/.
      expect(Filesystem.rmdir).not.toHaveBeenCalled();

      releaseMarkDownloaded.resolve();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledWith({
          path: 'books',
          directory: 'DATA',
          recursive: true,
        });
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);
      const persistedRows = await getBooks(server.id);
      expect(persistedRows).toHaveLength(2);
      for (const row of persistedRows) {
        expect(row).toMatchObject({
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 4096,
          downloadedBytes: null,
          downloadedPages: null,
          downloadOutdated: false,
        });
      }

      await vi.waitFor(() => {
        expect(refreshBtn?.disabled).toBe(false);
      });
      expect(
        target.querySelector('button[aria-label*="downloaded for offline reading"]'),
      ).toBeNull();

      openSettings(target);
      expect(target.textContent).toContain('0.0 MB');
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(true);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('preserves a newly adopted file and SQLite row when deletion fails after deferred markDownloaded(), then cleans up on retry', async () => {
    const adoptedBook = createCatalogBook(1, 'The Word for World Is Forest');
    const adoptedPath = `books/${adoptedBook.id.replaceAll(':', '-')}.epub`;

    await saveServer(server);
    await reconcileBooks(server.id, [adoptedBook]);
    installCatalogHttp([adoptedBook]);

    const { target } = await mountLibrary();
    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    );
    await vi.waitFor(() => {
      expect(refreshBtn?.disabled).toBe(false);
    });

    const enteredMarkDownloaded = deferred<void>();
    const releaseMarkDownloaded = deferred<void>();
    harness.files.set(adoptedPath, validEpubBytes);
    harness.markDownloadedHook = async (actual, bookId, path, size) => {
      enteredMarkDownloaded.resolve();
      await releaseMarkDownloaded.promise;
      await actual(bookId, path, size);
    };

    refreshBtn?.click();
    await enteredMarkDownloaded.promise;

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      harness.deleteFileError = new Error('Storage locked');
      openSettings(target);
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      releaseMarkDownloaded.resolve();

      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      // Because per-file removal failed, clearDownloadedBooks() must not wipe books/, and both disk + SQLite stay intact.
      expect(Filesystem.rmdir).not.toHaveBeenCalled();
      expect(harness.files.has(adoptedPath)).toBe(true);
      expect(await getBooks(server.id)).toEqual([
        expect.objectContaining({
          id: adoptedBook.id,
          downloadPath: adoptedPath,
          downloadStatus: 'available',
          fileSize: validEpubBytes.byteLength,
        }),
      ]);

      // Retry after storage lock clears: removes both the file and the SQLite downloadPath row.
      harness.markDownloadedHook = null;
      harness.deleteFileError = null;
      openSettings(target);
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledOnce();
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });
      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);
      expect(await getBooks(server.id)).toEqual([
        expect.objectContaining({
          id: adoptedBook.id,
          downloadPath: null,
          downloadStatus: 'none',
          fileSize: 4096,
          downloadedBytes: null,
          downloadedPages: null,
          downloadOutdated: false,
        }),
      ]);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('disables Delete server, Delete now, and Remove all downloaded books while a download or cleanup is active', async () => {
    const bookOne = createCatalogBook(1, 'Rocannon’s World');
    const bookTwo = createCatalogBook(2, 'Planet of Exile');
    const bookOnePath = `books/${bookOne.id.replaceAll(':', '-')}.epub`;
    harness.files.set(bookOnePath, validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [bookOne, bookTwo]);
    await markDownloaded(bookOne.id, bookOnePath, validEpubBytes.byteLength);
    installCatalogHttp([bookOne, bookTwo]);

    const downloadGate = deferred<void>();
    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      if (!relPath.startsWith('books/')) {
        harness.files.set(relPath, new Uint8Array([1, 2, 3]));
        return {};
      }
      await downloadGate.promise;
      harness.files.set(relPath, validEpubBytes);
      return {};
    });

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(
        target.querySelector(`article[data-book-id="${bookTwo.id}"] button[data-book-actions]`),
      ).not.toBeNull();
    });

    // Open Delete server confirmation dialog first and verify Delete now is enabled when idle.
    openSettings(target);
    findButton(target, 'Delete server')?.click();
    flushSync();
    expect(findButton(target, 'Delete now')?.disabled).toBe(false);
    findButton(target, 'Cancel')?.click();
    flushSync();

    // Close settings, start downloading bookTwo, and re-open settings.
    closeSettingsDialog(target);

    triggerOfflineDownload(target, bookTwo.id);

    openSettings(target);
    expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(true);
    expect(findButton(target, 'Delete server')?.disabled).toBe(true);

    // Complete download and verify buttons re-enable, then verify cleanupInProgress disables them.
    downloadGate.resolve();
    await vi.waitFor(() => {
      expect(findButton(target, 'Delete server')?.disabled).toBe(false);
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(false);
    });

    const rmdirGate = deferred<void>();
    vi.mocked(Filesystem.rmdir).mockImplementationOnce(async () => {
      await rmdirGate.promise;
      harness.files.clear();
    });

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();
      expect(confirmSpy).not.toHaveBeenCalled();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledOnce();
      });
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(true);
      expect(findButton(target, 'Delete server')?.disabled).toBe(true);
      expect(findButton(target, 'Remove downloads')?.disabled).toBe(true);

      rmdirGate.resolve();
      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });
      openSettings(target);
      expect(target.textContent).toContain('0.0 MB');
      expect(findButton(target, 'Delete server')?.disabled).toBe(false);
      findButton(target, 'Delete server')?.click();
      flushSync();
      expect(findButton(target, 'Delete now')?.disabled).toBe(false);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('gates deleteServer() on book file removal and clearDownloadedBooks(), preserving SQLite rows on failure until retry succeeds', async () => {
    harness.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    const book = createCatalogBook(1, 'City of Illusions');
    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(localPath, validEpubBytes);
    harness.files.set('books/unmatched-leftover.epub', validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, localPath, validEpubBytes.byteLength);

    const onServerDeleted = vi.fn();
    const { target } = await mountLibrary({ onServerDeleted });

    await vi.waitFor(() => {
      expect(target.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
    });
    openSettings(target);

    // 1. Fail per-book file deletion (remove(book) fails).
    harness.deleteFileError = new Error('Storage locked');
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Could not remove City of Illusions: storage error');
    });
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    expect(onServerDeleted).not.toHaveBeenCalled();
    expect(await getServer()).toEqual(server);
    expect(await getBooks(server.id)).toHaveLength(1);

    // 2. Allow per-book deletion to succeed, but fail clearDownloadedBooks() (Filesystem.rmdir fails).
    harness.deleteFileError = null;
    harness.rmdirError = new Error('Books directory busy');
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Could not clear all local book files: storage error');
    });
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    expect(onServerDeleted).not.toHaveBeenCalled();
    expect(await getServer()).toEqual(server);
    // SQLite books row is still preserved because removeServer() was not called!
    expect(await getBooks(server.id)).toHaveLength(1);

    // 3. Clear rmdirError and retry Delete server -> succeeds and removes credentials + server_config + books.
    harness.rmdirError = null;
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(onServerDeleted).toHaveBeenCalledOnce();
    });
    expect(harness.removeApiKeyMock).toHaveBeenCalledExactlyOnceWith(server.credentialRef);
    expect(await getServer()).toBeNull();
    expect(await getBooks(server.id)).toEqual([]);
    expect(harness.files.size).toBe(0);
  });

  it('rolls back a cancelled download with deferred Filesystem.rename without letting Refresh library adopt it', async () => {
    const book = createCatalogBook(1, 'Lavinia');
    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;

    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    installCatalogHttp([book]);

    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      harness.files.set(
        relPath,
        relPath.startsWith('books/') ? validEpubBytes : new Uint8Array([1]),
      );
      return {};
    });

    const enteredPublishRename = deferred<void>();
    const releasePublishRename = deferred<void>();
    harness.renameHook = async (performRename, { from, to }) => {
      if (to === localPath && !from.endsWith('.backup.epub.partial')) {
        enteredPublishRename.resolve();
        await releasePublishRename.promise;
      }
      performRename();
    };

    try {
      const { target } = await mountLibrary();
      await vi.waitFor(() => {
        expect(
          target.querySelector(`article[data-book-id="${book.id}"] button[data-book-actions]`),
        ).not.toBeNull();
      });

      triggerOfflineDownload(target, book.id);
      await enteredPublishRename.promise;

      const bannerCancelBtn = target.querySelector<HTMLButtonElement>(
        '[data-banner="active-download"] button',
      );
      expect(bannerCancelBtn).not.toBeNull();
      bannerCancelBtn?.click();
      flushSync();
      await vi.waitFor(() => {
        expect(target.querySelector('[data-banner="active-download"]')).toBeNull();
      });

      // Refresh while the non-cancelable Filesystem.rename is still pending.
      const refreshBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh library"]',
      );
      refreshBtn?.click();
      await new Promise((resolve) => setTimeout(resolve, 25));

      releasePublishRename.resolve();

      await vi.waitFor(() => {
        expect(refreshBtn?.disabled).toBe(false);
      });
      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);
      expect(await getBooks(server.id)).toEqual([
        expect.objectContaining({
          id: book.id,
          downloadPath: null,
          downloadStatus: 'none',
        }),
      ]);
    } finally {
      releasePublishRename.resolve();
    }
  });

  it('preserves the previous offline EPUB when cancelling an Update download during deferred Filesystem.rename', async () => {
    const priorBytes = validEpubBytes;
    const commentBytes = new TextEncoder().encode('updated-edition-v2');
    const updatedBytes = new Uint8Array(priorBytes.byteLength + commentBytes.byteLength);
    updatedBytes.set(priorBytes, 0);
    updatedBytes[priorBytes.byteLength - 2] = commentBytes.byteLength & 0xff;
    updatedBytes[priorBytes.byteLength - 1] = (commentBytes.byteLength >>> 8) & 0xff;
    updatedBytes.set(commentBytes, priorBytes.byteLength);

    const book = createCatalogBook(1, 'Changing Planes');
    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(localPath, priorBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    // Baseline downloadedBytes (priorBytes.byteLength) differs from catalog file bytes (4096), marking downloadOutdated = true on refresh.
    await markDownloaded(book.id, localPath, priorBytes.byteLength, {
      downloadedBytes: priorBytes.byteLength,
      downloadedPages: book.pages,
    });
    installCatalogHttp([book]);

    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      harness.files.set(relPath, relPath.startsWith('books/') ? updatedBytes : new Uint8Array([1]));
      return {};
    });

    const enteredPublishRename = deferred<void>();
    const releasePublishRename = deferred<void>();
    harness.renameHook = async (performRename, { from, to }) => {
      if (to === localPath && !from.endsWith('.backup.epub.partial')) {
        enteredPublishRename.resolve();
        await releasePublishRename.promise;
      }
      performRename();
    };

    try {
      const { target } = await mountLibrary();
      await vi.waitFor(async () => {
        const [row] = await getBooks(server.id);
        expect(row?.downloadOutdated).toBe(true);
        expect(
          target.querySelector(`article[data-book-id="${book.id}"] button[data-book-actions]`),
        ).not.toBeNull();
      });

      const actionsBtn = target.querySelector<HTMLButtonElement>(
        `article[data-book-id="${book.id}"] button[data-book-actions]`,
      );
      expect(actionsBtn).not.toBeNull();
      actionsBtn?.click();
      flushSync();

      const updateBtn = findButton(target, 'Update download');
      expect(updateBtn).not.toBeNull();
      updateBtn?.click();
      flushSync();

      await enteredPublishRename.promise;

      const bannerCancelBtn = target.querySelector<HTMLButtonElement>(
        '[data-banner="active-download"] button',
      );
      expect(bannerCancelBtn).not.toBeNull();
      bannerCancelBtn?.click();
      flushSync();

      releasePublishRename.resolve();

      await vi.waitFor(() => {
        expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([
          localPath,
        ]);
      });
      expect(harness.files.get(localPath)).toEqual(priorBytes);
      expect(await getBooks(server.id)).toEqual([
        expect.objectContaining({
          id: book.id,
          downloadPath: localPath,
          downloadStatus: 'available',
          fileSize: priorBytes.byteLength,
          downloadedBytes: priorBytes.byteLength,
          downloadOutdated: true,
        }),
      ]);
    } finally {
      releasePublishRename.resolve();
    }
  });

  it('fences Remove all downloaded books behind a cancelled download with deferred Filesystem.rename', async () => {
    const savedBook = createCatalogBook(1, 'Four Ways to Forgiveness');
    const cancelledBook = createCatalogBook(2, 'The Telling');
    const savedPath = `books/${savedBook.id.replaceAll(':', '-')}.epub`;
    const cancelledPath = `books/${cancelledBook.id.replaceAll(':', '-')}.epub`;
    harness.files.set(savedPath, validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [savedBook, cancelledBook]);
    await markDownloaded(savedBook.id, savedPath, validEpubBytes.byteLength);
    installCatalogHttp([savedBook, cancelledBook]);

    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      harness.files.set(
        relPath,
        relPath.startsWith('books/') ? validEpubBytes : new Uint8Array([1]),
      );
      return {};
    });

    const enteredPublishRename = deferred<void>();
    const releasePublishRename = deferred<void>();
    harness.renameHook = async (performRename, { from, to }) => {
      if (to === cancelledPath && !from.endsWith('.backup.epub.partial')) {
        enteredPublishRename.resolve();
        await releasePublishRename.promise;
      }
      performRename();
    };

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { target } = await mountLibrary();
      await vi.waitFor(() => {
        expect(
          target.querySelector(
            `article[data-book-id="${cancelledBook.id}"] button[data-book-actions]`,
          ),
        ).not.toBeNull();
      });

      triggerOfflineDownload(target, cancelledBook.id);
      await enteredPublishRename.promise;

      target.querySelector<HTMLButtonElement>('[data-banner="active-download"] button')?.click();
      flushSync();

      openSettings(target);
      const removeAllBtn = findButton(target, 'Remove all downloaded books');
      expect(removeAllBtn?.disabled).toBe(false);
      removeAllBtn?.click();
      flushSync();
      expect(confirmSpy).not.toHaveBeenCalled();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      // Bulk clear must wait for the pending non-cancelable Filesystem.rename before rmdir('books').
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(Filesystem.rmdir).not.toHaveBeenCalled();

      releasePublishRename.resolve();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledWith({
          path: 'books',
          directory: 'DATA',
          recursive: true,
        });
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);
      for (const row of await getBooks(server.id)) {
        expect(row).toMatchObject({
          downloadPath: null,
          downloadStatus: 'none',
        });
      }
      openSettings(target);
      expect(target.textContent).toContain('0.0 MB');
    } finally {
      releasePublishRename.resolve();
      confirmSpy.mockRestore();
    }
  });

  it('fences Delete server behind a cancelled download with deferred Filesystem.rename so no late file survives', async () => {
    const book = createCatalogBook(1, 'Always Coming Home');
    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;

    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    installCatalogHttp([book]);

    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      harness.files.set(
        relPath,
        relPath.startsWith('books/') ? validEpubBytes : new Uint8Array([1]),
      );
      return {};
    });

    const enteredPublishRename = deferred<void>();
    const releasePublishRename = deferred<void>();
    harness.renameHook = async (performRename, { from, to }) => {
      if (to === localPath && !from.endsWith('.backup.epub.partial')) {
        enteredPublishRename.resolve();
        await releasePublishRename.promise;
      }
      performRename();
    };

    try {
      const onServerDeleted = vi.fn();
      const { target } = await mountLibrary({ onServerDeleted });
      await vi.waitFor(() => {
        expect(
          target.querySelector(`article[data-book-id="${book.id}"] button[data-book-actions]`),
        ).not.toBeNull();
      });

      triggerOfflineDownload(target, book.id);
      await enteredPublishRename.promise;

      target.querySelector<HTMLButtonElement>('[data-banner="active-download"] button')?.click();
      flushSync();

      openSettings(target);
      findButton(target, 'Delete server')?.click();
      flushSync();
      const deleteNowBtn = findButton(target, 'Delete now');
      expect(deleteNowBtn?.disabled).toBe(false);
      deleteNowBtn?.click();
      flushSync();

      // Server deletion must not wipe books/, clear credentials, or finish while Filesystem.rename is still pending.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(Filesystem.rmdir).not.toHaveBeenCalled();
      expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
      expect(onServerDeleted).not.toHaveBeenCalled();

      releasePublishRename.resolve();

      await vi.waitFor(() => {
        expect(onServerDeleted).toHaveBeenCalledOnce();
      });
      expect(Filesystem.rmdir).toHaveBeenCalledWith({
        path: 'books',
        directory: 'DATA',
        recursive: true,
      });
      expect(harness.removeApiKeyMock).toHaveBeenCalledExactlyOnceWith(server.credentialRef);
      expect(await getServer()).toBeNull();
      expect(await getBooks(server.id)).toEqual([]);
      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);
    } finally {
      releasePublishRename.resolve();
    }
  });

  it('fences Remove all downloaded books behind a cancelled replacement download with deferred markDownloaded()', async () => {
    const priorBytes = validEpubBytes;
    const commentBytes = new TextEncoder().encode('updated-edition-v3');
    const updatedBytes = new Uint8Array(priorBytes.byteLength + commentBytes.byteLength);
    updatedBytes.set(priorBytes, 0);
    updatedBytes[priorBytes.byteLength - 2] = commentBytes.byteLength & 0xff;
    updatedBytes[priorBytes.byteLength - 1] = (commentBytes.byteLength >>> 8) & 0xff;
    updatedBytes.set(commentBytes, priorBytes.byteLength);

    const book = createCatalogBook(1, 'Tehanu');
    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(localPath, priorBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, localPath, priorBytes.byteLength, {
      downloadedBytes: priorBytes.byteLength,
      downloadedPages: book.pages,
    });
    installCatalogHttp([book]);

    vi.mocked(FileTransfer.downloadFile).mockImplementation(async ({ path }) => {
      const relPath = path.replace(/^file:\/\//, '');
      harness.files.set(relPath, relPath.startsWith('books/') ? updatedBytes : new Uint8Array([1]));
      return {};
    });

    const enteredMarkDownloaded = deferred<void>();
    const releaseMarkDownloaded = deferred<void>();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    try {
      const { target } = await mountLibrary();
      await vi.waitFor(async () => {
        const [row] = await getBooks(server.id);
        expect(row?.downloadOutdated).toBe(true);
        expect(
          target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.disabled,
        ).toBe(false);
        expect(
          target.querySelector(`article[data-book-id="${book.id}"] button[data-book-actions]`),
        ).not.toBeNull();
      });

      harness.markDownloadedHook = async (actual, bookId, path, size, baseline) => {
        enteredMarkDownloaded.resolve();
        await releaseMarkDownloaded.promise;
        await actual(bookId, path, size, baseline);
      };

      const actionsBtn = target.querySelector<HTMLButtonElement>(
        `article[data-book-id="${book.id}"] button[data-book-actions]`,
      );
      expect(actionsBtn).not.toBeNull();
      actionsBtn?.click();
      flushSync();
      const updateBtn = findButton(target, 'Update download');
      expect(updateBtn).not.toBeNull();
      updateBtn?.click();
      flushSync();

      await enteredMarkDownloaded.promise;

      target.querySelector<HTMLButtonElement>('[data-banner="active-download"] button')?.click();
      flushSync();

      openSettings(target);
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();
      expect(confirmSpy).not.toHaveBeenCalled();
      findButton(target, 'Remove downloads')?.click();
      flushSync();

      // Bulk clear must wait for the unwinding post-downloadEpub markDownloaded() finalizer.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(Filesystem.rmdir).not.toHaveBeenCalled();

      releaseMarkDownloaded.resolve();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledWith({
          path: 'books',
          directory: 'DATA',
          recursive: true,
        });
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);
      expect(await getBooks(server.id)).toEqual([
        expect.objectContaining({
          id: book.id,
          downloadPath: null,
          downloadStatus: 'none',
        }),
      ]);
      openSettings(target);
      expect(target.textContent).toContain('0.0 MB');
    } finally {
      releaseMarkDownloaded.resolve();
      confirmSpy.mockRestore();
    }
  });

  it('prevents authenticated native requests across offline transition, pending progress syncs, and transient WebView online events', async () => {
    const book = createCatalogBook(1, 'The Dispossessed');
    const localPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(localPath, validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, localPath, validEpubBytes.byteLength);

    const recordedOfflineUrls: string[] = [];
    let recordingOfflineRequests = false;
    harness.httpHandler = async ({ url }) => {
      if (recordingOfflineRequests) {
        recordedOfflineUrls.push(url);
      }
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: book.seriesId,
              libraryId: book.libraryId,
              name: book.title,
              format: 3,
              pages: book.pages,
              pagesRead: book.pagesRead,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    pages: book.pages,
                    pagesRead: book.pagesRead,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 204, headers: {}, data: '' };
    };

    const { target } = await mountLibrary();
    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Dispossessed');
    });

    // Queue local reading progress right before native radios disable
    const { saveLocalProgress } = await import('../database/database');
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.35, 1);

    // Transition native transport status to disconnected BEFORE networkStatusChange / WebView offline events arrive
    harness.setNetworkStatusSilent(false);
    recordingOfflineRequests = true;

    // 1. Trigger progress sync (e.g. backgrounding / timer) BEFORE networkStatusChange fires:
    // runProgressSync must flip offline = true immediately instead of arming a reconnect /api/Series/v2 retry
    for (const listener of harness.appStateListeners) {
      listener({ isActive: false });
    }
    for (const listener of harness.networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    // 2. Simulate WebView offline + transient WebView 'online' event while native transport remains disconnected
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));

    await vi.waitFor(() => {
      expect(target.textContent).toContain('No network connection. Showing your saved library.');
    });
    // Wait past native recheck (300ms) and reconnect retry (500ms) windows
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(recordedOfflineUrls).toEqual([]);
  });

  it('serializes and scopes old-namespace EPUB and cover cleanup during server rotation without deleting new-namespace files', async () => {
    const book = createCatalogBook(1, 'The Left Hand of Darkness');
    const oldEpubPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    const oldCoverPath = `covers/${server.id}/1.img`;
    harness.files.set(oldEpubPath, validEpubBytes);
    harness.files.set(oldCoverPath, new Uint8Array([9, 8, 7]));

    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, oldEpubPath, validEpubBytes.byteLength);

    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: libraries };
      }
      if (parsed.pathname === '/api/Health') {
        return { status: 200, headers: {}, data: { version: '0.8.8' } };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 200, headers: {}, data: { id: 2, username: 'bob' } };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: book.seriesId,
              libraryId: book.libraryId,
              name: book.title,
              format: 3,
              pages: book.pages,
              pagesRead: 0,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    pages: book.pages,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Left Hand of Darkness');
    });

    // Gate deletion of the old-namespace EPUB to deterministically overlap old cleanup with the new rotated namespace
    const enteredOldDelete = deferred<void>();
    const releaseOldDelete = deferred<void>();
    const originalDeleteImpl = vi.mocked(Filesystem.deleteFile).getMockImplementation()!;
    vi.mocked(Filesystem.deleteFile).mockImplementation(async (arg) => {
      if (arg.path === oldEpubPath) {
        enteredOldDelete.resolve();
        await releaseOldDelete.promise;
      }
      return originalDeleteImpl(arg);
    });

    openSettings(target);
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'bob-api-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await enteredOldDelete.promise;
    // Cleanup is awaited via enqueueLocalReconcileWork BEFORE updateApiKey activates onServerChange / syncAndRefresh
    expect(onServerChange).not.toHaveBeenCalled();

    const committedRotatedServer = (await getServer())!;
    expect(committedRotatedServer.id).not.toBe(server.id);
    const newEpubPath = `books/${committedRotatedServer.id.replaceAll(':', '-')}-1-10.epub`;
    const newCoverPath = `covers/${committedRotatedServer.id}/1.img`;
    harness.files.set(newEpubPath, validEpubBytes);
    harness.files.set(newCoverPath, new Uint8Array([1, 2, 3]));

    releaseOldDelete.resolve();

    await vi.waitFor(() => {
      expect(onServerChange).toHaveBeenCalledOnce();
    });
    await vi.waitFor(async () => {
      const rotatedBooks = await getBooks(committedRotatedServer.id);
      expect(rotatedBooks[0]?.downloadPath).toBe(newEpubPath);
    });

    // Root-wide rmdir('books') or rmdir('covers') was never called; only old namespace files were removed
    expect(Filesystem.rmdir).not.toHaveBeenCalledWith(expect.objectContaining({ path: 'books' }));
    expect(Filesystem.rmdir).not.toHaveBeenCalledWith(expect.objectContaining({ path: 'covers' }));
    expect(harness.files.has(oldEpubPath)).toBe(false);
    expect(harness.files.has(oldCoverPath)).toBe(false);
    expect(harness.files.has(newEpubPath)).toBe(true);
    expect(harness.files.has(newCoverPath)).toBe(true);
  });

  it('fails closed without rotating namespace when reading local SQLite catalog fails during pending gate resolution', async () => {
    const book = createCatalogBook(1, 'The Tombs of Atuan');
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: serializePendingServerIdentityGate({
        serverId: server.id,
        expectedAccountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        createdAt: '2026-09-02T00:00:00.000Z',
      }),
    });
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.5, 1);
    expect((await getPendingSync(server.id)).length).toBe(1);

    const progressRequests: string[] = [];
    let failNextBooksReadInGate = false;
    const originalQueryImpl = harness.dbConnection.query.getMockImplementation()!;
    harness.dbConnection.query.mockImplementation(async (statement, values) => {
      if (failNextBooksReadInGate && statement.includes('FROM books WHERE server_id = ?')) {
        failNextBooksReadInGate = false;
        throw new Error('SQLITE_CORRUPT: failed to read local books');
      }
      return originalQueryImpl(statement, values);
    });

    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Reader/progress') {
        progressRequests.push(url);
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        // Trigger local SQLite read failure right when pending gate resolution reads persistedBooks
        failNextBooksReadInGate = true;
        return { status: 200, headers: {}, data: { id: 1, username: 'alice' } };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: book.seriesId,
              libraryId: book.libraryId,
              name: book.title,
              format: 3,
              pages: book.pages,
              pagesRead: 0,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    pages: book.pages,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });

    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Kavita library could not be refreshed.');
    });
    // Transient SQLite read failure during gate resolution must NOT rotate or wipe queued progress
    expect(onServerChange).not.toHaveBeenCalled();
    expect((await getServer())?.id).toBe(server.id);
    expect((await getBooks(server.id)).length).toBe(1);
    expect((await getPendingSync(server.id)).length).toBe(1);
    expect(progressRequests).toEqual([]);
    const prefsWhileBlocked = await getPreferences(['pendingServerIdentityGate']);
    expect(prefsWhileBlocked.get('pendingServerIdentityGate')).toContain(server.id);

    // Once transient SQLite reads recover, manual refresh clears the gate and syncs queued progress
    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Reader/progress') {
        progressRequests.push(url);
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 200, headers: {}, data: { id: 1, username: 'alice' } };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: book.seriesId,
              libraryId: book.libraryId,
              name: book.title,
              format: 3,
              pages: book.pages,
              pagesRead: 0,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    pages: book.pages,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const refreshBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    );
    expect(refreshBtn).not.toBeNull();
    refreshBtn?.click();
    flushSync();

    await vi.waitFor(async () => {
      const prefsAfterRetry = await getPreferences(['pendingServerIdentityGate']);
      expect(prefsAfterRetry.has('pendingServerIdentityGate')).toBe(false);
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect((await getBooks(server.id)).length).toBe(1);
  });

  it('keeps pendingServerIdentityGate closed without rotating or wiping saved books when transport drops mid-refresh before account verification', async () => {
    const book = createCatalogBook(1, 'A Wizard of Earthsea');
    const oldEpubPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(oldEpubPath, validEpubBytes);

    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: serializePendingServerIdentityGate({
        serverId: server.id,
        expectedAccountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        createdAt: '2026-09-02T00:00:00.000Z',
      }),
    });
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, oldEpubPath, validEpubBytes.byteLength);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/4)', '//body/p[4]', 0.45, 1);

    const progressRequests: string[] = [];
    let droppedOfflineDuringRefresh = false;

    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Reader/progress') {
        progressRequests.push(url);
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: book.seriesId,
              libraryId: book.libraryId,
              name: book.title,
              format: 3,
              pages: book.pages,
              pagesRead: 0,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        if (!droppedOfflineDuringRefresh) {
          harness.setNetworkStatusSilent(false);
          droppedOfflineDuringRefresh = true;
        }
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    pages: book.pages,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 200, headers: {}, data: { id: 1, username: 'alice' } };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });

    await vi.waitFor(() => {
      expect(droppedOfflineDuringRefresh).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(onServerChange).not.toHaveBeenCalled();
    expect((await getServer())?.id).toBe(server.id);
    const prefsWhileOffline = await getPreferences(['pendingServerIdentityGate']);
    expect(prefsWhileOffline.get('pendingServerIdentityGate')).toContain(server.id);
    expect(harness.files.has(oldEpubPath)).toBe(true);
    expect((await getPendingSync(server.id)).length).toBe(1);
    expect(progressRequests).toEqual([]);
    expect(target.textContent).not.toContain('A Wizard of Earthsea');

    harness.setNetworkStatusSilent(true);
    for (const listener of harness.networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    await vi.waitFor(async () => {
      const prefsAfterReconnect = await getPreferences(['pendingServerIdentityGate']);
      expect(prefsAfterReconnect.has('pendingServerIdentityGate')).toBe(false);
      expect(progressRequests.length).toBe(1);
      expect(await getPendingSync(server.id)).toEqual([]);
    });
    expect(target.textContent).toContain('A Wizard of Earthsea');
  });

  it('retains data across restart on ambiguous proof failures (unavailable refresh-account or incomplete catalog) and rotates only on confirmed account mismatch', async () => {
    const book = createCatalogBook(1, 'The Tombs of Atuan');
    const oldEpubPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    const foreignPath = 'books/foreign-server-9-99.epub';
    harness.files.set(oldEpubPath, validEpubBytes);
    harness.files.set(foreignPath, validEpubBytes);

    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: serializePendingServerIdentityGate({
        serverId: server.id,
        expectedAccountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        createdAt: '2026-09-02T00:00:00.000Z',
      }),
    });
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, oldEpubPath, validEpubBytes.byteLength);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/6)', '//body/p[6]', 0.6, 1);

    let accountMode: 'unavailable' | 'incomplete-catalog' | 'bob' = 'unavailable';
    const progressRequests: string[] = [];

    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Reader/progress') {
        progressRequests.push(url);
        return { status: 204, headers: {}, data: '' };
      }
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: libraries };
      }
      if (parsed.pathname === '/api/Plugin/version') {
        return { status: 200, headers: {}, data: '0.8.8' };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        if (accountMode === 'unavailable') {
          return { status: 501, headers: {}, data: {} };
        }
        if (accountMode === 'bob') {
          return { status: 200, headers: {}, data: { id: 2, username: 'bob' } };
        }
        return { status: 200, headers: {}, data: { id: 1, username: 'alice' } };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: book.seriesId,
              libraryId: book.libraryId,
              name: book.title,
              format: 3,
              pages: book.pages,
              pagesRead: 0,
            },
          ],
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        return {
          status: 200,
          headers: {},
          data: {
            specials: accountMode === 'incomplete-catalog' ? null : [],
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    pages: book.pages,
                    pagesRead: 0,
                    format: 3,
                    files: [{ id: 1, format: 3, extension: '.epub', bytes: 4096 }],
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 200, headers: {}, data: {} };
    };

    // 1. Unavailable /api/Account/refresh-account (returns null): retains data & keeps gate closed
    const onServerChange = vi.fn();
    const first = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(first.target.textContent).toContain('The Kavita library could not be refreshed.');
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(harness.files.has(oldEpubPath)).toBe(true);
    expect((await getPendingSync(server.id)).length).toBe(1);
    expect(progressRequests).toEqual([]);
    await unmount(mountedInstances.pop()!);

    // 2. Restart with partial catalog (specials: null -> incomplete: true): still retains data & keeps gate closed
    accountMode = 'incomplete-catalog';
    const second = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(second.target.textContent).toContain('Kavita returned some incomplete details.');
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(harness.files.has(oldEpubPath)).toBe(true);
    expect((await getPendingSync(server.id)).length).toBe(1);
    expect(progressRequests).toEqual([]);
    await unmount(mountedInstances.pop()!);

    // 3. Restart when confirmed different account (2:bob vs 1:alice) responds: rotates & purges old namespace only
    accountMode = 'bob';
    await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(onServerChange).toHaveBeenCalledOnce();
    });
    const [rotatedServer] = onServerChange.mock.calls[0] as [ServerConfig, string];
    expect(rotatedServer.id).not.toBe(server.id);
    await vi.waitFor(() => {
      expect(harness.files.has(oldEpubPath)).toBe(false);
    });
    expect(harness.files.has(foreignPath)).toBe(true);
    expect(await getPendingSync(server.id)).toEqual([]);
    expect(progressRequests).toEqual([]);
  });

  it('fails closed on corrupt gates/bindings without purging and never backfills serverIdentityBinding onto an unbound legacy namespace', async () => {
    const book = createCatalogBook(1, 'Tehanu');
    installCatalogHttp([book]);

    // 1. Unbound legacy namespace with existing books & progress: normal refresh must NOT backfill serverIdentityBinding
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '//body/p[2]', 0.35, 1);

    const legacyMount = await mountLibrary();
    await vi.waitFor(() => {
      expect(legacyMount.target.textContent).toContain('Tehanu');
    });
    const legacyPrefs = await getPreferences([
      'serverIdentityBinding',
      'pendingServerIdentityGate',
    ]);
    expect(legacyPrefs.has('serverIdentityBinding')).toBe(false);
    expect(legacyPrefs.has('pendingServerIdentityGate')).toBe(false);
    await unmount(mountedInstances.pop()!);

    // 2. Persisted corrupt gate ('null' or wrong serverId) blocks access without rotating or destroying saved books
    await saveServer(server, {
      pendingIdentityGate: 'null',
    });
    const onServerChange = vi.fn();
    const corruptMount = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(corruptMount.target.textContent).toContain(
        'The Kavita library could not be refreshed.',
      );
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(corruptMount.target.textContent).not.toContain('Tehanu');
    expect((await getBooks(server.id)).length).toBe(1);
    const afterCorruptPrefs = await getPreferences(['pendingServerIdentityGate']);
    expect(
      parsePendingServerIdentityGate(afterCorruptPrefs.get('pendingServerIdentityGate'), server.id)
        ?.corrupted,
    ).toBe(true);
    await unmount(mountedInstances.pop()!);

    // 3. Failed preference read during mount and gate check also fails closed without rotating or purging
    await saveServer(server, { pendingIdentityGate: null });
    let failPrefRead = true;
    const origQuery = harness.dbConnection.query.getMockImplementation()!;
    harness.dbConnection.query.mockImplementation(async (statement, values) => {
      if (failPrefRead && statement.includes('FROM preferences')) {
        throw new Error('SQLITE_IOERR: failed reading preferences');
      }
      return origQuery(statement, values);
    });
    const failedPrefMount = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(failedPrefMount.target.textContent).toContain(
        'The Kavita library could not be refreshed.',
      );
    });
    expect(onServerChange).not.toHaveBeenCalled();
    expect(failedPrefMount.target.textContent).not.toContain('Tehanu');
    failPrefRead = false;
    expect((await getBooks(server.id)).length).toBe(1);
  });

  it('journals failed namespace file cleanup on rotation and completes it on manual Retry cleanup', async () => {
    const book = createCatalogBook(1, 'The Farthest Shore');
    const oldEpubPath = `books/${book.id.replaceAll(':', '-')}.epub`;
    harness.files.set(oldEpubPath, validEpubBytes);

    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      pendingIdentityGate: serializePendingServerIdentityGate({
        serverId: server.id,
        expectedAccountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        createdAt: '2026-09-02T00:00:00.000Z',
      }),
    });
    await reconcileBooks(server.id, [book]);
    await markDownloaded(book.id, oldEpubPath, validEpubBytes.byteLength);

    // Inject file deletion failure during confirmed account-mismatch rotation
    harness.deleteFileError = new Error('EBUSY: epub file locked');
    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: libraries };
      }
      if (parsed.pathname === '/api/Plugin/version') {
        return { status: 200, headers: {}, data: '0.8.8' };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 200, headers: {}, data: { id: 2, username: 'bob' } };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return { status: 200, headers: {}, data: [] };
      }
      return { status: 200, headers: {}, data: {} };
    };

    const onServerChange = vi.fn();
    const { target } = await mountLibrary({ onServerChange });
    await vi.waitFor(() => {
      expect(onServerChange).toHaveBeenCalledOnce();
    });
    await vi.waitFor(() => {
      expect(findButton(target, 'Retry cleanup')).not.toBeNull();
    });

    // Old EPUB still on disk and durably recorded in pendingCleanupJournal
    expect(harness.files.has(oldEpubPath)).toBe(true);
    const prefsDuringFailure = await getPreferences(['pendingCleanupJournal']);
    expect(parsePendingCleanupJournal(prefsDuringFailure.get('pendingCleanupJournal'))).toEqual({
      credentialRefs: [],
      rotatedNamespaces: [{ serverId: server.id, trackedPaths: [oldEpubPath] }],
    });

    // Clear fault and click Retry cleanup -> deletes old EPUB and clears journal
    harness.deleteFileError = null;
    findButton(target, 'Retry cleanup')!.click();
    flushSync();

    await vi.waitFor(async () => {
      expect(harness.files.has(oldEpubPath)).toBe(false);
      const prefsAfterRetry = await getPreferences(['pendingCleanupJournal']);
      expect(parsePendingCleanupJournal(prefsAfterRetry.get('pendingCleanupJournal'))).toEqual({
        credentialRefs: [],
        rotatedNamespaces: [],
      });
    });
  });
});
