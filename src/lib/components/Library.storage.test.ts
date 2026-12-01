// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import type * as NodeSqlite from 'node:sqlite';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { capSQLiteChanges, capSQLiteSet, capTask } from '@capacitor-community/sqlite';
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
  let networkConnected = true;
  let readdirError: unknown = null;
  let rmdirError: unknown = null;
  let nonRecursiveRmdirError: unknown = null;
  let deleteFileError: unknown = null;
  let deleteFileErrorForPath: string | null = null;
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
  let removeDownloadsHook:
    | ((actual: typeof DatabaseModule.removeDownloads, bookIds: readonly string[]) => Promise<void>)
    | null = null;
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
    networkListeners,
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
    get nonRecursiveRmdirError() {
      return nonRecursiveRmdirError;
    },
    set nonRecursiveRmdirError(value: unknown) {
      nonRecursiveRmdirError = value;
    },
    get deleteFileError() {
      return deleteFileError;
    },
    set deleteFileError(value: unknown) {
      deleteFileError = value;
    },
    get deleteFileErrorForPath() {
      return deleteFileErrorForPath;
    },
    set deleteFileErrorForPath(value: string | null) {
      deleteFileErrorForPath = value;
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
    get removeDownloadsHook() {
      return removeDownloadsHook;
    },
    set removeDownloadsHook(value: typeof removeDownloadsHook) {
      removeDownloadsHook = value;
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
      networkConnected = true;
      readdirError = null;
      rmdirError = null;
      nonRecursiveRmdirError = null;
      deleteFileError = null;
      deleteFileErrorForPath = null;
      statErrorForPath = null;
      readFileErrorForPath = null;
      markDownloadedHook = null;
      removeDownloadsHook = null;
      vi.clearAllMocks();
    },
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    convertFileSrc: (value: string) => `web://${value}`,
  },
  CapacitorHttp: {
    request: vi.fn((options: { url: string; method?: string }) => harness.httpHandler(options)),
  },
}));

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
    addListener: vi.fn(async () => ({ remove: async () => {} })),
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
      const directFiles: Array<{
        name: string;
        type: 'file' | 'directory';
        size: number;
        mtime: number;
        uri: string;
      }> = [];
      const subdirs = new Set<string>();
      for (const [key, bytes] of harness.files.entries()) {
        if (!key.startsWith(prefix)) continue;
        const remainder = key.slice(prefix.length);
        const slashIndex = remainder.indexOf('/');
        if (slashIndex === -1) {
          directFiles.push({
            name: remainder,
            type: 'file',
            size: bytes.byteLength,
            mtime: 0,
            uri: `file://${key}`,
          });
        } else {
          const dirName = remainder.slice(0, slashIndex);
          if (dirName) subdirs.add(dirName);
        }
      }
      for (const dirName of subdirs) {
        directFiles.push({
          name: dirName,
          type: 'directory',
          size: 0,
          mtime: 0,
          uri: `file://${prefix}${dirName}`,
        });
      }
      if (directFiles.length === 0) throw { code: 'OS-PLUG-FILE-0008' };
      return { files: directFiles };
    }),
    rmdir: vi.fn(async ({ path, recursive }: { path: string; recursive?: boolean }) => {
      if (path === 'books' && recursive !== false && harness.rmdirError) {
        throw harness.rmdirError;
      }
      if (path === 'books' && recursive === false && harness.nonRecursiveRmdirError) {
        throw harness.nonRecursiveRmdirError;
      }
      const prefix = `${path}/`;
      if (recursive === false) {
        const hasChildren = [...harness.files.keys()].some((key) => key.startsWith(prefix));
        if (hasChildren) {
          throw new Error('Directory not empty');
        }
        return;
      }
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
      const bytes = harness.files.get(from);
      if (!bytes) throw { code: 'OS-PLUG-FILE-0008' };
      harness.files.set(to, bytes);
      harness.files.delete(from);
    }),
    deleteFile: vi.fn(async ({ path }: { path: string }) => {
      if (harness.deleteFileErrorForPath === path) {
        throw new Error(`Locked file: ${path}`);
      }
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
    removeDownloads: vi.fn(async (bookIds: readonly string[]) => {
      if (harness.removeDownloadsHook) {
        await harness.removeDownloadsHook(actual.removeDownloads, bookIds);
        return;
      }
      await actual.removeDownloads(bookIds);
    }),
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
  getServer,
  markDownloaded,
  reconcileBooks,
  resetLocalDatabase,
  saveLocalProgress,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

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

async function mountLibrary(options: { onServerDeleted?: () => void } = {}) {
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
      onChangeServerAddress: () => {},
      onServerDeleted: options.onServerDeleted ?? (() => {}),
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

      expect(confirmSpy).toHaveBeenCalledOnce();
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
      expect(confirmSpy).toHaveBeenCalledOnce();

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
      harness.rmdirError = new Error('Books directory busy');
      harness.deleteFileError = new Error('Storage locked');
      openSettings(target);
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();

      releaseMarkDownloaded.resolve();

      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      // Because both rmdir and fallback per-file removal failed, both disk + SQLite stay intact.
      expect(Filesystem.rmdir).toHaveBeenCalledOnce();
      expect(Filesystem.deleteFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: adoptedPath }),
      );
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
      harness.rmdirError = null;
      harness.deleteFileError = null;
      openSettings(target);
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledTimes(2);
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

    // Open Delete server confirmation prompt first to verify Delete now starts enabled when idle.
    openSettings(target);
    findButton(target, 'Delete server')?.click();
    flushSync();
    expect(findButton(target, 'Delete now')?.disabled).toBe(false);

    // Close settings (which resets confirmDeleteServer), start downloading bookTwo, and re-open settings.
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

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledOnce();
      });
      expect(findButton(target, 'Remove all downloaded books')?.disabled).toBe(true);
      expect(findButton(target, 'Delete server')?.disabled).toBe(true);

      rmdirGate.resolve();
      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });
      openSettings(target);
      expect(target.textContent).toContain('0.0 MB');
      findButton(target, 'Delete server')?.click();
      flushSync();
      expect(findButton(target, 'Delete now')?.disabled).toBe(false);

      const deleteServerGate = deferred<void>();
      vi.mocked(Filesystem.rmdir).mockImplementationOnce(async () => {
        await deleteServerGate.promise;
        throw { code: 'OS-PLUG-FILE-0008' };
      });
      findButton(target, 'Delete now')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(Filesystem.rmdir).toHaveBeenCalledTimes(2);
      });
      expect(findButton(target, 'Deleting...')?.disabled).toBe(true);
      deleteServerGate.resolve();
      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });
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

    // 1. Fail both rmdir and fallback per-file deletion -> preserves both files and SQLite rows.
    harness.rmdirError = new Error('Books directory busy');
    harness.deleteFileError = new Error('Storage locked');
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(target.textContent).toContain(
        'Could not remove 2 local downloads. Retry cleanup before deleting this server.',
      );
    });
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    expect(onServerDeleted).not.toHaveBeenCalled();
    expect(await getServer()).toEqual(server);
    expect(await getBooks(server.id)).toHaveLength(1);
    expect(harness.files.has(localPath)).toBe(true);
    expect(harness.files.has('books/unmatched-leftover.epub')).toBe(true);

    // 2. Allow tracked per-book deletion to succeed, but fail books/ directory cleanup (rmdir + readdir).
    harness.deleteFileError = null;
    harness.readdirError = new Error('Directory unreadable');
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(target.textContent).toContain(
        'Could not remove 1 local download. Retry cleanup before deleting this server.',
      );
    });
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    expect(onServerDeleted).not.toHaveBeenCalled();
    expect(await getServer()).toEqual(server);
    // SQLite books row is still preserved because removeServer() was not called!
    expect(await getBooks(server.id)).toHaveLength(1);
    expect(harness.files.has('books/unmatched-leftover.epub')).toBe(true);

    // 3. Clear rmdirError + readdirError and retry Delete server -> succeeds and removes credentials + server_config + books.
    harness.rmdirError = null;
    harness.readdirError = null;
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

  it('reconciles committed SQLite state on Remove all downloaded books without resurrecting downloadPath across mixed remoteAvailable=false rows', async () => {
    harness.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    const remoteBook = createCatalogBook(1, 'A Wizard of Earthsea');
    const retainedOffline = createCatalogBook(2, 'Tehanu');
    const unretainedOffline = createCatalogBook(3, 'Tales from Earthsea');

    const remotePath = `books/${remoteBook.id.replaceAll(':', '-')}.epub`;
    const retainedPath = `books/${retainedOffline.id.replaceAll(':', '-')}.epub`;
    const unretainedPath = `books/${unretainedOffline.id.replaceAll(':', '-')}.epub`;
    const nestedOrphanPath = 'books/nested/sub/orphan.epub';

    harness.files.set(remotePath, validEpubBytes);
    harness.files.set(retainedPath, validEpubBytes);
    harness.files.set(unretainedPath, validEpubBytes);
    harness.files.set(nestedOrphanPath, validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [remoteBook, retainedOffline, unretainedOffline]);
    await markDownloaded(remoteBook.id, remotePath, validEpubBytes.byteLength);
    await markDownloaded(retainedOffline.id, retainedPath, validEpubBytes.byteLength);
    await markDownloaded(unretainedOffline.id, unretainedPath, validEpubBytes.byteLength);

    // Save local reading progress + annotations on retainedOffline so it survives when its EPUB is removed.
    await saveLocalProgress(retainedOffline, 'epubcfi(/6/6)', '/body/p[4]', 0.5);
    await setPreference(
      `readerAnnotations:${retainedOffline.id}`,
      '[{"id":"ann-1","cfi":"epubcfi(/6/6)","text":"Tenar","note":"Offline note","createdAt":"2026-09-01T00:00:00.000Z"}]',
    );
    // Drop retainedOffline and unretainedOffline from remote catalog (both become remoteAvailable=false).
    await reconcileBooks(server.id, [remoteBook]);

    // Force recursive rmdir('books', true) to fail once so fallback cleanup walks nested subdirectories.
    harness.rmdirError = new Error('Top-level recursive rmdir unavailable');

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { target } = await mountLibrary();
      await vi.waitFor(() => {
        expect(target.querySelector(`article[data-book-id="${remoteBook.id}"]`)).not.toBeNull();
        expect(
          target.querySelector(`article[data-book-id="${retainedOffline.id}"]`),
        ).not.toBeNull();
        expect(
          target.querySelector(`article[data-book-id="${unretainedOffline.id}"]`),
        ).not.toBeNull();
      });

      openSettings(target);
      const removeAllBtn = findButton(target, 'Remove all downloaded books');
      expect(removeAllBtn?.disabled).toBe(false);
      removeAllBtn?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      // All book files including nested/sub/orphan.epub were deleted.
      expect([...harness.files.keys()].filter((key) => key.startsWith('books/'))).toEqual([]);

      // SQLite pruned unretainedOffline, retained retainedOffline (remoteAvailable=false, downloadPath=null, hasLocalData=true),
      // and cleared remoteBook.downloadPath.
      const savedRows = await getBooks(server.id);
      expect(savedRows.map((b) => b.id)).toEqual([remoteBook.id, retainedOffline.id]);
      expect(savedRows.find((b) => b.id === remoteBook.id)).toMatchObject({
        downloadPath: null,
        downloadStatus: 'none',
        remoteAvailable: true,
      });
      expect(savedRows.find((b) => b.id === retainedOffline.id)).toMatchObject({
        downloadPath: null,
        downloadStatus: 'none',
        remoteAvailable: false,
        hasLocalData: true,
        pagesRead: 60,
      });

      // UI reflects exact committed SQLite state: unretainedOffline card is gone, retainedOffline card remains,
      // and neither surviving card has a resurrected "downloaded for offline reading" badge.
      expect(target.querySelector(`article[data-book-id="${unretainedOffline.id}"]`)).toBeNull();
      expect(target.querySelector(`article[data-book-id="${retainedOffline.id}"]`)).not.toBeNull();
      expect(target.querySelector(`article[data-book-id="${remoteBook.id}"]`)).not.toBeNull();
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

  it('clears the in-memory catalog to empty when Remove all downloaded books prunes the last remoteAvailable=false row', async () => {
    harness.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    const onlyOffline = createCatalogBook(1, 'The Other Wind');
    const localPath = `books/${onlyOffline.id.replaceAll(':', '-')}.epub`;
    harness.files.set(localPath, validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [onlyOffline]);
    await markDownloaded(onlyOffline.id, localPath, validEpubBytes.byteLength);
    // Remote server removes the book; retained only by its downloaded EPUB.
    await reconcileBooks(server.id, []);

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { target } = await mountLibrary();
      await vi.waitFor(() => {
        expect(target.querySelector(`article[data-book-id="${onlyOffline.id}"]`)).not.toBeNull();
      });

      openSettings(target);
      findButton(target, 'Remove all downloaded books')?.click();
      flushSync();

      await vi.waitFor(() => {
        expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      });

      expect(await getBooks(server.id)).toEqual([]);
      expect(target.querySelector(`article[data-book-id="${onlyOffline.id}"]`)).toBeNull();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('surfaces batch removeDownloads SQLite errors and residual books/ directory failures in deleteServer() without faking committed state', async () => {
    harness.networkConnected = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    const bookA = createCatalogBook(1, 'Four Ways to Forgiveness');
    const bookB = createCatalogBook(2, 'The Telling');
    const pathA = `books/${bookA.id.replaceAll(':', '-')}.epub`;
    const pathB = `books/${bookB.id.replaceAll(':', '-')}.epub`;
    harness.files.set(pathA, validEpubBytes);
    harness.files.set(pathB, validEpubBytes);

    await saveServer(server);
    await reconcileBooks(server.id, [bookA, bookB]);
    await markDownloaded(bookA.id, pathA, validEpubBytes.byteLength);
    await markDownloaded(bookB.id, pathB, validEpubBytes.byteLength);

    const onServerDeleted = vi.fn();
    const { target } = await mountLibrary({ onServerDeleted });
    await vi.waitFor(() => {
      expect(
        target.querySelector(
          `article[data-book-id="${bookA.id}"] button[aria-label*="downloaded for offline reading"]`,
        ),
      ).not.toBeNull();
    });

    openSettings(target);

    // 1. Partial file cleanup removes pathA while pathB is locked, AND batch removeDownloads([bookA.id]) fails in SQLite.
    harness.rmdirError = new Error('Recursive rmdir busy');
    harness.deleteFileErrorForPath = pathB;
    harness.removeDownloadsHook = async () => {
      throw new Error('SQLITE_IOERR: batch cleanup failed');
    };

    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(target.textContent).toContain('SQLITE_IOERR: batch cleanup failed');
    });
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    expect(onServerDeleted).not.toHaveBeenCalled();
    // Because SQLite rolled back removeDownloads, bookA still has downloadPath in SQLite AND its UI card was NOT cleared!
    expect((await getBooks(server.id)).find((b) => b.id === bookA.id)?.downloadPath).toBe(pathA);
    expect(
      target.querySelector(
        `article[data-book-id="${bookA.id}"] button[aria-label*="downloaded for offline reading"]`,
      ),
    ).not.toBeNull();
    // cleanupInProgress reset in finally so Delete server is clickable again.
    expect(findButton(target, 'Delete server')?.disabled).toBe(false);

    // 2. Restore SQLite + unlock pathB, but fail final non-recursive rmdir('books', false) -> surfaces residual directory failure.
    harness.removeDownloadsHook = null;
    harness.deleteFileErrorForPath = null;
    harness.nonRecursiveRmdirError = new Error('EBUSY: residual directory handle');

    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(target.textContent).toContain(
        'Could not remove 1 local download. Retry cleanup before deleting this server.',
      );
    });
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    expect(onServerDeleted).not.toHaveBeenCalled();
    expect(await getServer()).toEqual(server);

    // 3. Clear residual directory failure and retry Delete server -> succeeds completely.
    harness.nonRecursiveRmdirError = null;
    harness.rmdirError = null;
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();

    await vi.waitFor(() => {
      expect(onServerDeleted).toHaveBeenCalledOnce();
    });
    expect(harness.removeApiKeyMock).toHaveBeenCalledExactlyOnceWith(server.credentialRef);
    expect(await getServer()).toBeNull();
  });

  it('gates deleteServer() against in-flight open or updateApiKey, awaits in-flight sync, and holds cleanupInProgress through credential and server removal', async () => {
    const bookOne = createCatalogBook(1, 'Gifts');
    const bookOnePath = `books/${bookOne.id.replaceAll(':', '-')}.epub`;
    harness.files.set(bookOnePath, validEpubBytes);
    await saveServer(server);
    await reconcileBooks(server.id, [bookOne]);
    await markDownloaded(bookOne.id, bookOnePath, validEpubBytes.byteLength);
    // Queue pending progress so we can control an in-flight sync upload.
    await saveLocalProgress(bookOne, 'epubcfi(/6/4)', '/body/p[2]', 0.25);

    const apiKeyValidationStarted = deferred<void>();
    const releaseApiKeyValidation = deferred<void>();
    const openProbeStarted = deferred<void>();
    const releaseOpenProbe = deferred<void>();
    const syncUploadStarted = deferred<void>();
    const releaseSyncUpload = deferred<void>();
    let gateLibrariesForApiKey = false;
    let gateOpenProbe = false;
    let gateSyncUpload = true;

    harness.httpHandler = async ({ url, method }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Reader/progress' && method === 'POST') {
        if (gateSyncUpload) {
          syncUploadStarted.resolve();
          await releaseSyncUpload.promise;
        }
        return { status: 200, headers: {}, data: {} };
      }
      if (parsed.pathname === '/api/Reader/get-progress') {
        if (gateOpenProbe) {
          openProbeStarted.resolve();
          await releaseOpenProbe.promise;
        }
        return {
          status: 200,
          headers: {},
          data: {
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            pageNum: 30,
            bookScrollId: '/body/p[2]',
          },
        };
      }
      if (parsed.pathname === '/api/Library/libraries') {
        if (gateLibrariesForApiKey) {
          apiKeyValidationStarted.resolve();
          await releaseApiKeyValidation.promise;
        }
        return { status: 200, headers: {}, data: [{ id: 1, name: 'Books', type: 2 }] };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [
            {
              id: bookOne.seriesId,
              libraryId: bookOne.libraryId,
              name: bookOne.title,
              format: 3,
              pages: bookOne.pages,
              pagesRead: 30,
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
                id: bookOne.volumeId,
                chapters: [
                  {
                    id: bookOne.chapterId,
                    volumeId: bookOne.volumeId,
                    title: bookOne.title,
                    titleName: bookOne.title,
                    pages: bookOne.pages,
                    pagesRead: 30,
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

    const onServerDeleted = vi.fn();
    const { target } = await mountLibrary({ onServerDeleted });

    // Initial mount triggers syncAndRefresh -> syncUploadStarted fires while syncWork is in flight.
    await syncUploadStarted.promise;
    gateSyncUpload = false;
    releaseSyncUpload.resolve();

    await vi.waitFor(() => {
      expect(
        target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.disabled,
      ).toBe(false);
    });

    // 1. Start updateApiKey (credential replacement) and verify Delete server is disabled while replacingApiKey is active.
    openSettings(target);
    gateLibrariesForApiKey = true;
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'next-example-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    const keyForm = keyInput!.closest('form');
    expect(keyForm).not.toBeNull();
    keyForm!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    flushSync();

    await apiKeyValidationStarted.promise;
    expect(findButton(target, 'Delete server')?.disabled).toBe(true);

    gateLibrariesForApiKey = false;
    releaseApiKeyValidation.resolve();
    await vi.waitFor(() => {
      expect(target.querySelector('button[aria-label="Close settings"]')).toBeNull();
      expect(
        target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.disabled,
      ).toBe(false);
    });

    // 2. Start opening downloaded bookOne (gated on /api/Reader/get-progress) and verify Delete server is disabled while resolvingOpenProgress is active.
    gateOpenProbe = true;
    const statGate = deferred<void>();
    vi.mocked(Filesystem.stat).mockImplementationOnce(async () => {
      await statGate.promise;
      throw new Error('Stat aborted after probe');
    });
    target
      .querySelector<HTMLButtonElement>(`article[data-book-id="${bookOne.id}"] [data-book-open]`)
      ?.click();
    await openProbeStarted.promise;

    openSettings(target);
    expect(findButton(target, 'Delete server')?.disabled).toBe(true);

    gateOpenProbe = false;
    statGate.resolve();
    releaseOpenProbe.resolve();
    await vi.waitFor(() => {
      expect(findButton(target, 'Delete server')?.disabled).toBe(false);
    });

    // 3. Queue a new sync upload in flight, start Delete server -> Delete now, and gate removeApiKey:
    // Verify deleteServer awaits in-flight syncWork before calling removeApiKey, and keeps cleanupInProgress held
    // through removeApiKey + removeServer until finally.
    closeSettingsDialog(target);
    const secondSyncStarted = deferred<void>();
    const releaseSecondSync = deferred<void>();
    let secondSyncDone = false;
    let progressUploadsDuringTeardown = 0;
    let openProbesDuringTeardown = 0;
    let inCredentialTeardown = false;
    const origHandler = harness.httpHandler;
    harness.httpHandler = async (opts) => {
      const parsed = new URL(opts.url);
      if (parsed.pathname === '/api/Reader/progress' && opts.method === 'POST') {
        if (inCredentialTeardown) {
          progressUploadsDuringTeardown += 1;
          return { status: 200, headers: {}, data: {} };
        }
        secondSyncStarted.resolve();
        await releaseSecondSync.promise;
        secondSyncDone = true;
        return { status: 200, headers: {}, data: {} };
      }
      if (parsed.pathname === '/api/Reader/get-progress' && inCredentialTeardown) {
        openProbesDuringTeardown += 1;
      }
      return origHandler(opts);
    };

    const removeApiKeyEntered = deferred<void>();
    const releaseRemoveApiKey = deferred<void>();
    harness.removeApiKeyMock.mockImplementationOnce(async () => {
      expect(secondSyncDone).toBe(true);
      inCredentialTeardown = true;
      removeApiKeyEntered.resolve();
      await releaseRemoveApiKey.promise;
    });

    target
      .querySelector<HTMLButtonElement>(
        `article[data-book-id="${bookOne.id}"] button[data-book-actions]`,
      )
      ?.click();
    flushSync();
    findButton(target, 'Mark as read')?.click();
    flushSync();
    await secondSyncStarted.promise;

    openSettings(target);
    findButton(target, 'Delete server')?.click();
    flushSync();
    findButton(target, 'Delete now')?.click();
    flushSync();

    // removeApiKey has not been called yet because secondSync is still in flight.
    expect(harness.removeApiKeyMock).not.toHaveBeenCalled();
    releaseSecondSync.resolve();

    await removeApiKeyEntered.promise;
    // While paused inside removeApiKey, cleanupInProgress AND deletingServer are still held!
    expect(findButton(target, 'Deleting...')?.disabled).toBe(true);
    expect(findButton(target, 'Save')?.disabled).toBe(true);
    expect(
      target.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')?.disabled,
    ).toBe(true);
    harness.saveApiKeyMock.mockClear();
    // Attempt credential update, book open, and reconnect sync while credential/database teardown is in progress.
    const teardownKeyInput = target.querySelector<HTMLInputElement>('#replacement-api-key');
    teardownKeyInput
      ?.closest('form')
      ?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    target
      .querySelector<HTMLButtonElement>(`article[data-book-id="${bookOne.id}"] [data-book-open]`)
      ?.click();
    window.dispatchEvent(new Event('online'));
    flushSync();
    expect(harness.saveApiKeyMock).not.toHaveBeenCalled();
    expect(openProbesDuringTeardown).toBe(0);
    expect(progressUploadsDuringTeardown).toBe(0);
    expect(await getServer()).toMatchObject({
      id: server.id,
      baseUrl: server.baseUrl,
      credentialRef: server.credentialRef,
    });

    releaseRemoveApiKey.resolve();
    await vi.waitFor(() => {
      expect(onServerDeleted).toHaveBeenCalledOnce();
    });
    expect(await getServer()).toBeNull();
  });
});
